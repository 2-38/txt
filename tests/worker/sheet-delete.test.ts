/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * Deleting one extra sheet (spec §21): exactly the one that was looked at, and
 * nothing of what others hold. Its attachments leave R2 and the quota as well.
 */

import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { openShareURL, prepareShareURL, sharedPath, signedShareHeaders } from "../../packages/protocol/src/sheet-share.ts";
import { encodeBase64Url } from "../../apps/worker/src/document/store.ts";
import { runMaintenance } from "../../apps/worker/src/maintenance.ts";
import type { Env } from "../../apps/worker/src/types.ts";

const BASE = "https://txt.2-38.com";
const ENV = env as unknown as Env;
const DB = ENV.DB;

const random = (length: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(length));
const random64 = (length: number): string => encodeBase64Url(random(length));

function body(revision = 0, referencedMediaIds: string[] = []) {
  return {
    formatVersion: 1, keyVersion: 1, encryptedRevision: revision, mutationId: crypto.randomUUID(),
    nonce: random64(12), ciphertext: random64(64), referencedMediaIds,
  };
}

async function account() {
  const accountId = crypto.randomUUID();
  const mainId = crypto.randomUUID();
  const token = random64(32);
  const now = Date.now();
  await DB.batch([
    DB.prepare(`INSERT INTO accounts (id, user_handle, display_label, status, auth_epoch, created_at, activated_at)
      VALUES (?1, ?2, 'txt', 'active', 1, ?3, ?3)`).bind(accountId, random(32).buffer, now),
    DB.prepare(`INSERT INTO sessions (token_hash32, sid, account_id, client_kind, scope, auth_epoch, created_at, absolute_expires_at, idle_expires_at)
      VALUES (?1, ?2, ?3, 'web', 'active', 1, ?4, ?5, ?5)`)
      .bind(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)), crypto.randomUUID(), accountId, now, now + 86_400_000),
    DB.prepare(`INSERT INTO storage_usage (account_id, used_bytes, reserved_bytes, limit_bytes) VALUES (?1, 0, 0, 10737418240)`).bind(accountId),
    DB.prepare(`INSERT INTO documents (id, account_id, sync_epoch, revision, encrypted_revision, format_version, key_version, mutation_id, nonce, ciphertext, last_payload_hash32, updated_at)
      VALUES (?1, ?2, 1, 0, 0, 1, 1, ?3, ?4, ?5, ?6, ?7)`)
      .bind(mainId, accountId, crypto.randomUUID(), random(12).buffer, random(64).buffer, random(32).buffer, now),
  ]);
  const headers = { origin: BASE, "content-type": "application/json", "x-txt-request": "1", cookie: `__Host-txt_session=${token}` };
  const call = (method: string, path: string, json?: unknown, extra: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}/api/v1${path}`, { method, headers: { ...headers, ...extra }, body: json === undefined ? undefined : JSON.stringify(json) });
  const etagOf = async (path: string) => (await call("GET", path)).headers.get("etag")!;
  const save = async (path: string, revision: number, media: string[] = []) => {
    expect((await call("PUT", path, body(revision, media), { "if-match": await etagOf(path) })).status).toBe(200);
  };
  const begin = async (sheet?: string, bytes = 256) => {
    const started = await call("POST", `/media/uploads${sheet ? `?sheet=${sheet}` : ""}`, {
      clientUploadId: crypto.randomUUID(), cipherBytes: bytes, cryptoFormat: 1, chunkBytes: 1_048_592,
    });
    expect(started.status).toBe(201);
    return ((await started.json()) as { mediaId: string }).mediaId;
  };
  const finish = async (id: string, bytes = 256) => {
    const part = await SELF.fetch(`${BASE}/api/v1/media/uploads/${id}/parts/1`, {
      method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body: random(bytes),
    });
    expect(part.status).toBe(200);
    expect((await call("POST", `/media/uploads/${id}/complete`, {})).status).toBe(200);
  };
  return {
    accountId, headers, call, etagOf, save, begin, finish,
    upload: async (sheet?: string) => { const id = await begin(sheet); await finish(id); return id; },
    sheet: async () => {
      const id = crypto.randomUUID();
      expect((await call("POST", `/sheets/${id}`, body())).status).toBe(201);
      return id;
    },
    remove: async (id: string, etag?: string) => call("DELETE", `/sheets/${id}`, undefined, { "if-match": etag ?? await etagOf(`/sheets/${id}`) }),
    list: async () => ((await (await call("GET", "/sheets")).json()) as { sheets: Array<{ id: string }> }).sheets.map(({ id }) => id),
    used: () => DB.prepare("SELECT used_bytes, reserved_bytes FROM storage_usage WHERE account_id = ?1").bind(accountId)
      .first<{ used_bytes: number; reserved_bytes: number }>(),
  };
}

type Owner = Awaited<ReturnType<typeof account>>;

/** Makes a link: `state` is what the page knew of the links of the kind. */
async function publish(owner: Owner, sheet: string, mode: "read" | "edit", state: object = {}, etag?: string) {
  const link = await prepareShareURL(BASE, new Uint8Array(32));
  const { status } = await owner.call("PUT", `/sheets/${sheet}/shares/${mode}`, { id: link.id, publicKey: link.publicKey, ...state },
    { "if-match": etag ?? await owner.etagOf(`/sheets/${sheet}`) });
  return { ...link, status };
}

/** A request as someone with the link sends it. */
async function asGuest(url: string, method = "GET", headers: Record<string, string> = {}): Promise<number> {
  const { share } = await openShareURL(new URL(url).hash);
  const path = sharedPath(share);
  return (await SELF.fetch(`${BASE}${path}`, { method, headers: await signedShareHeaders(share, method, path, new Headers(headers)) })).status;
}

const mediaRow = (id: string) => DB.prepare("SELECT state, sheet_id, object_key, unreferenced_at FROM media WHERE id = ?1").bind(id)
  .first<{ state: string; sheet_id: string | null; object_key: string; unreferenced_at: number | null }>();
const count = async (table: string, column: string, id: string) =>
  (await DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?1`).bind(id).first<{ n: number }>())!.n;

describe("deleting one extra sheet", () => {
  it.each([false, true])("spec: removes the chosen one only, hidden or not, and makes room for another (hidden: %s)", async (hidden) => {
    const owner = await account();
    const sheets: string[] = [];
    for (let n = 0; n < 8; n++) sheets.push(await owner.sheet());
    const [chosen, ...others] = sheets as [string, ...string[]];
    await owner.save(`/sheets/${others[0]}`, 1);
    if (hidden) expect((await owner.call("PATCH", `/sheets/${chosen}`, { hidden: true })).status).toBe(200);
    const next = crypto.randomUUID();
    expect((await owner.call("POST", `/sheets/${next}`, body())).status).toBe(409);
    const before = await owner.etagOf(`/sheets/${others[0]}`);

    const answer = await owner.remove(chosen);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });
    expect((await owner.list()).sort()).toEqual([...others].sort());
    expect((await owner.call("GET", `/sheets/${chosen}`)).status).toBe(404);
    expect(await owner.etagOf(`/sheets/${others[0]}`)).toBe(before);
    expect((await owner.call("GET", "/document")).status).toBe(200);
    expect((await owner.call("POST", `/sheets/${next}`, body())).status).toBe(201);
  });

  it("spec: an old request does not delete what was written since, and the same one twice does no harm", async () => {
    const owner = await account();
    const id = await owner.sheet();
    const other = await owner.sheet();
    const seen = await owner.etagOf(`/sheets/${id}`);
    expect((await owner.call("DELETE", `/sheets/${id}`)).status).toBe(428);
    await owner.save(`/sheets/${id}`, 1);
    expect((await owner.remove(id, seen)).status).toBe(412);
    expect(await (await owner.call("GET", `/sheets/${id}`)).json()).toMatchObject({ revision: 1 });

    const now = await owner.etagOf(`/sheets/${id}`);
    const twice = await Promise.all([owner.remove(id, `W/${now}`), owner.remove(id, now)]);
    expect(twice.map(({ status }) => status).sort()).toEqual([200, 404]);
    expect((await owner.remove(id, now)).status).toBe(404);
    expect(await owner.list()).toEqual([other]);
  });

  it("spec: a save and a deletion at the same moment: one of them wins, and the other is told", async () => {
    const owner = await account();
    for (let round = 0; round < 5; round++) {
      const id = await owner.sheet();
      const etag = await owner.etagOf(`/sheets/${id}`);
      const [removed, saved] = await Promise.all([
        owner.remove(id, etag),
        owner.call("PUT", `/sheets/${id}`, body(1), { "if-match": etag }),
      ]);
      if (removed.status === 200) {
        expect([404, 412]).toContain(saved.status);
        expect((await owner.call("GET", `/sheets/${id}`)).status).toBe(404);
      } else {
        expect([removed.status, saved.status]).toEqual([412, 200]);
        expect(await (await owner.call("GET", `/sheets/${id}`)).json()).toMatchObject({ revision: 1 });
        expect((await owner.remove(id)).status).toBe(200);
      }
    }
  });

  it("spec: neither main, nor another person's sheet, nor a guest, nor a request without our marker", async () => {
    const owner = await account();
    const stranger = await account();
    const id = await owner.sheet();
    const etag = await owner.etagOf(`/sheets/${id}`);
    const { documentId } = (await (await owner.call("GET", "/document")).json()) as { documentId: string };
    expect((await owner.remove(documentId, await owner.etagOf("/document"))).status).toBe(404);
    expect((await owner.call("DELETE", "/document", undefined, { "if-match": await owner.etagOf("/document") })).status).toBe(404);
    expect((await stranger.remove(id, etag)).status).toBe(404);
    expect((await SELF.fetch(`${BASE}/api/v1/sheets/${id}`, { method: "DELETE", headers: { origin: BASE, "x-txt-request": "1", "if-match": etag } })).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/api/v1/sheets/${id}`, { method: "DELETE", headers: { origin: BASE, cookie: owner.headers.cookie, "if-match": etag } })).status).toBe(403);
    const link = await prepareShareURL(BASE, new Uint8Array(32));
    expect((await owner.call("PUT", `/sheets/${id}/shares/edit`, { id: link.id, publicKey: link.publicKey }, { "if-match": etag })).status).toBe(200);
    expect(await asGuest(link.url)).toBe(200);
    expect(await asGuest(link.url, "DELETE", { origin: BASE, "x-txt-request": "1", "if-match": etag })).toBe(404);
    expect(await owner.list()).toEqual([id]);
    expect((await owner.call("GET", "/document")).status).toBe(200);
  });

  it("spec: its links and its restore point go with it", async () => {
    const owner = await account();
    const [id, kept] = [await owner.sheet(), await owner.sheet()];
    const links = [];
    for (const [sheet, mode] of [[id, "read"], [id, "edit"], [kept, "read"]] as const) {
      const link = await prepareShareURL(BASE, new Uint8Array(32));
      expect((await owner.call("PUT", `/sheets/${sheet}/shares/${mode}`, { id: link.id, publicKey: link.publicKey }, { "if-match": await owner.etagOf(`/sheets/${sheet}`) })).status).toBe(200);
      expect(await asGuest(link.url)).toBe(200);
      links.push(link);
    }
    expect((await owner.remove(id)).status).toBe(200);
    expect(await Promise.all(links.map(({ url }) => asGuest(url)))).toEqual([404, 404, 200]);
    expect(await count("sheet_shares", "sheet_id", id)).toBe(0);
    expect(await count("sheet_recovery", "id", id)).toBe(0);
  });

  it("spec: its attachments are refused at once, then leave the storage and the quota; those of others stay", async () => {
    const owner = await account();
    const [id, other] = [await owner.sheet(), await owner.sheet()];
    const mine = await owner.upload(id);
    const checkpointed = await owner.upload(id);
    await owner.save(`/sheets/${id}`, 1, [checkpointed]);
    const link = await prepareShareURL(BASE, new Uint8Array(32));
    expect((await owner.call("PUT", `/sheets/${id}/shares/edit`, { id: link.id, publicKey: link.publicKey }, { "if-match": await owner.etagOf(`/sheets/${id}`) })).status).toBe(200);
    await owner.save(`/sheets/${id}`, 2, [mine]); // the other one is in the restore point only
    const others = await owner.upload(other);
    await owner.save(`/sheets/${other}`, 1, [others]);
    const archived = await owner.upload();
    await owner.save("/document", 1, [archived]);
    expect((await owner.call("POST", "/archives", {
      archiveId: crypto.randomUUID(), formatVersion: 1, keyVersion: 1, sourceRevision: 1,
      metaNonce: random64(12), metaCiphertext: random64(64), bodyNonce: random64(12), bodyCiphertext: random64(128),
      referencedMediaIds: [archived],
      nextDocument: { mutationId: crypto.randomUUID(), encryptedRevision: 2, nonce: random64(12), ciphertext: random64(64) },
    }, { "if-match": await owner.etagOf("/document") })).status).toBe(201);
    const cipher = async (media: string) => (await owner.call("GET", `/media/${media}/cipher`)).status;
    expect(await cipher(mine)).toBe(200);
    const objects = await Promise.all([mine, checkpointed].map(async (media) => (await mediaRow(media))!.object_key));

    expect((await owner.remove(id)).status).toBe(200);
    expect(await Promise.all([mine, checkpointed, others, archived].map(cipher))).toEqual([404, 404, 200, 200]);
    // The row stays until the object is gone: it is all that leads to it.
    for (const media of [mine, checkpointed]) {
      const row = (await mediaRow(media))!;
      expect(row).toMatchObject({ state: "ready", sheet_id: null });
      expect(row.unreferenced_at).toBeGreaterThan(0);
    }
    expect((await owner.used())!.used_bytes).toBe(4 * 256);
    // Main saves meanwhile; nothing of this becomes its own.
    await owner.save("/document", 3);

    await DB.prepare("UPDATE media SET unreferenced_at = 1 WHERE unreferenced_at IS NOT NULL").run();
    await runMaintenance(ENV);
    for (const media of [mine, checkpointed]) expect(await mediaRow(media)).toBeNull();
    for (const object of objects) expect(await ENV.MEDIA.head(object)).toBeNull();
    for (const media of [others, archived]) expect(await ENV.MEDIA.head((await mediaRow(media))!.object_key)).not.toBeNull();
    expect(await owner.used()).toEqual({ used_bytes: 2 * 256, reserved_bytes: 0 });
  });

  it("spec: its attachments never become those of main or of a backup, whatever is asked for", async () => {
    const owner = await account();
    const [id, other] = [await owner.sheet(), await owner.sheet()];
    const [ready, late, own] = [await owner.upload(id), await owner.begin(id), await owner.upload()];
    await owner.save(`/sheets/${id}`, 1, [ready]);
    const stale = await owner.etagOf("/document");
    expect((await owner.remove(id)).status).toBe(200);
    await owner.finish(late);
    for (const media of [ready, late]) {
      const since = (await mediaRow(media))!.unreferenced_at;
      expect(since).toBeGreaterThan(0);
      const put = (path: string, etag: string) => owner.call("PUT", path, body(1, [media]), { "if-match": etag });
      expect((await put("/document", stale)).status).toBe(422);
      expect((await put(`/sheets/${other}`, await owner.etagOf(`/sheets/${other}`))).status).toBe(422);
      const archiveId = crypto.randomUUID();
      expect((await owner.call("POST", "/archives", {
        archiveId, formatVersion: 1, keyVersion: 1, sourceRevision: 0,
        metaNonce: random64(12), metaCiphertext: random64(64), bodyNonce: random64(12), bodyCiphertext: random64(128),
        referencedMediaIds: [media],
        nextDocument: { mutationId: crypto.randomUUID(), encryptedRevision: 1, nonce: random64(12), ciphertext: random64(64) },
      }, { "if-match": stale })).status).toBe(422);
      expect(await count("document_archives", "id", archiveId)).toBe(0);
      // A Worker of the version before does not look: D1 refuses.
      const main = (await DB.prepare("SELECT id FROM documents WHERE account_id = ?1").bind(owner.accountId).first<{ id: string }>())!.id;
      await expect(DB.prepare("INSERT INTO document_media (document_id, media_id) VALUES (?1, ?2)").bind(main, media).run()).rejects.toThrow("deleted sheet");
      await expect(DB.prepare("INSERT OR IGNORE INTO archive_media (archive_id, document_id, media_id) VALUES (?1, ?2, ?3)").bind(archiveId, main, media).run()).rejects.toThrow("deleted sheet");
      expect((await owner.call("GET", `/media/${media}/cipher`)).status).toBe(404);
      expect((await mediaRow(media))!.unreferenced_at).toBe(since);
    }
    expect(await owner.etagOf("/document")).toBe(stale);
    await owner.save("/document", 1, [own]); // what is main's own stays welcome

    await DB.prepare("UPDATE media SET unreferenced_at = 1 WHERE unreferenced_at IS NOT NULL").run();
    await runMaintenance(ENV);
    for (const media of [ready, late]) {
      expect(await mediaRow(media)).toBeNull();
      expect(await count("deleted_sheet_media", "media_id", media)).toBe(0);
    }
    expect(await owner.used()).toEqual({ used_bytes: 256, reserved_bytes: 0 });
  });

  it("spec: an attachment that R2 does not give up at first leaves with a later clean-up, and is counted once", async () => {
    const owner = await account();
    const [id, other] = [await owner.sheet(), await owner.sheet()];
    const [media, late, kept, main, archived] = [await owner.upload(id), await owner.upload(id), await owner.upload(other), await owner.upload(), await owner.upload()];
    await owner.save(`/sheets/${id}`, 1, [media, late]);
    await owner.save(`/sheets/${other}`, 1, [kept]);
    await owner.save("/document", 1, [archived]);
    expect((await owner.call("POST", "/archives", {
      archiveId: crypto.randomUUID(), formatVersion: 1, keyVersion: 1, sourceRevision: 1,
      metaNonce: random64(12), metaCiphertext: random64(64), bodyNonce: random64(12), bodyCiphertext: random64(128),
      referencedMediaIds: [archived],
      nextDocument: { mutationId: crypto.randomUUID(), encryptedRevision: 2, nonce: random64(12), ciphertext: random64(64) },
    }, { "if-match": await owner.etagOf("/document") })).status).toBe(201);
    await owner.save("/document", 3, [main]);
    const object = (await mediaRow(media))!.object_key;
    expect((await owner.remove(id)).status).toBe(200);
    // One is due; the other one was let go only now, and has its 24 hours.
    await DB.prepare("UPDATE media SET unreferenced_at = 1 WHERE id = ?1").bind(media).run();
    const others = async () => (await DB.prepare("SELECT * FROM media WHERE account_id = ?1 AND id <> ?2 ORDER BY id").bind(owner.accountId, media).all()).results;
    const before = await others();
    let isDown = true;
    const MEDIA = new Proxy(ENV.MEDIA, { get(target, key) {
      if (key === "delete" && isDown) return async () => { throw new Error("injected R2 failure"); };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const cleanUp = () => runMaintenance({ ...ENV, MEDIA });
    for (let n = 0; n < 2; n++) {
      await cleanUp();
      expect(await mediaRow(media)).toMatchObject({ state: "deleting" });
      expect(await owner.used()).toEqual({ used_bytes: 5 * 256, reserved_bytes: 0 });
    }
    isDown = false;
    await Promise.all([cleanUp(), cleanUp(), cleanUp()]);
    await cleanUp();
    expect(await mediaRow(media)).toBeNull();
    expect(await ENV.MEDIA.head(object)).toBeNull();
    expect(await count("deleted_sheet_media", "media_id", media)).toBe(0);
    expect(await owner.used()).toEqual({ used_bytes: 4 * 256, reserved_bytes: 0 });
    expect(await others()).toEqual(before);
    for (const id of [kept, main, archived]) expect((await owner.call("GET", `/media/${id}/cipher`)).status).toBe(200);
  });

  it("spec: an upload that is under way neither keeps the sheet nor leaks its place", async () => {
    const owner = await account();
    const id = await owner.sheet();
    const [late, abandoned] = [await owner.begin(id), await owner.begin(id)];
    expect((await owner.remove(id)).status).toBe(200);
    expect((await owner.call("POST", `/media/uploads?sheet=${id}`, {
      clientUploadId: crypto.randomUUID(), cipherBytes: 256, cryptoFormat: 1, chunkBytes: 1_048_592,
    })).status).toBe(404);
    await owner.finish(late);
    await DB.prepare("UPDATE media SET unreferenced_at = 1 WHERE id = ?1").bind(late).run();
    await DB.prepare("UPDATE media SET expires_at = 1 WHERE id = ?1").bind(abandoned).run();
    await runMaintenance(ENV);
    expect(await mediaRow(late)).toBeNull();
    expect(await mediaRow(abandoned)).toBeNull();
    expect(await owner.used()).toEqual({ used_bytes: 0, reserved_bytes: 0 });
  });

  it("spec: an upload whose start was not answered is found again after the deletion, and only that one", async () => {
    const owner = await account();
    const [chosen, kept] = [await owner.sheet(), await owner.sheet()];
    const start = (sheet: string | undefined, clientUploadId: string, who = owner) =>
      who.call("POST", `/media/uploads${sheet ? `?sheet=${sheet}` : ""}`, { clientUploadId, cipherBytes: 256, cryptoFormat: 1, chunkBytes: 1_048_592 });
    const [lost, elsewhere] = [crypto.randomUUID(), crypto.randomUUID()];
    const { mediaId } = await (await start(chosen, lost)).json() as { mediaId: string };
    const other = await (await start(kept, elsewhere)).json() as { mediaId: string };
    const used = await owner.upload(kept);
    await owner.save(`/sheets/${kept}`, 1, [used]);
    expect((await owner.remove(chosen)).status).toBe(200);
    expect((await owner.used())!.reserved_bytes).toBe(512);

    // Nothing new begins for it, and nobody else learns of it.
    expect((await start(chosen, crypto.randomUUID())).status).toBe(404);
    expect((await start(crypto.randomUUID(), lost)).status).toBe(404);
    const stranger = await account();
    expect((await start(chosen, lost, stranger)).status).toBe(404);
    expect(await count("media", "account_id", stranger.accountId)).toBe(0);
    expect((await stranger.used())!.reserved_bytes).toBe(0);
    expect(await count("media", "account_id", owner.accountId)).toBe(3);
    expect((await owner.used())!.reserved_bytes).toBe(512);

    // The same request finds it; without the sheet in the answer the page does not go on with it.
    const again = await start(chosen, lost);
    expect(again.status).toBe(200);
    const answer = await again.json() as Record<string, unknown>;
    expect(answer).toMatchObject({ mediaId, replayed: true });
    expect(answer).not.toHaveProperty("sheetId");
    expect(await (await owner.call("DELETE", `/media/uploads/${mediaId}`)).json()).toEqual({ ok: true, released: true });
    expect(await mediaRow(mediaId)).toBeNull();
    expect((await start(chosen, lost)).status).toBe(404);

    expect((await owner.used())!.reserved_bytes).toBe(256);
    expect(await mediaRow(other.mediaId)).toMatchObject({ state: "uploading", sheet_id: kept });
    expect(await mediaRow(used)).toMatchObject({ state: "ready", sheet_id: kept, unreferenced_at: null });
    expect((await owner.call("GET", `/media/${used}/cipher`)).status).toBe(200);
  });
  it("spec: a refused deletion changes nothing", async () => {
    const owner = await account();
    const id = await owner.sheet();
    const stale = await owner.etagOf(`/sheets/${id}`);
    const media = await owner.upload(id);
    await owner.save(`/sheets/${id}`, 1, [media]);
    const link = await prepareShareURL(BASE, new Uint8Array(32));
    expect((await owner.call("PUT", `/sheets/${id}/shares/edit`, { id: link.id, publicKey: link.publicKey }, { "if-match": await owner.etagOf(`/sheets/${id}`) })).status).toBe(200);
    expect((await owner.remove(id, stale)).status).toBe(412);
    expect(await mediaRow(media)).toMatchObject({ sheet_id: id, unreferenced_at: null });
    expect(await count("sheet_media", "document_id", id)).toBe(1);
    expect(await count("sheet_shares", "sheet_id", id)).toBe(1);
    expect(await count("sheet_recovery", "id", id)).toBe(1);
  });
});

describe("a creation that arrives after the deletion (spec §21)", () => {
  it("spec: does not bring the sheet back, however often it comes, also after a save", async () => {
    const owner = await account();
    const other = await owner.sheet();
    const [id, first] = [crypto.randomUUID(), body()];
    // Sent, not answered, and sent again: only the second one arrives in time.
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(201);
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(200);
    await owner.save(`/sheets/${id}`, 1);
    expect((await owner.remove(id)).status).toBe(200);
    for (const late of [first, first, body()]) expect((await owner.call("POST", `/sheets/${id}`, late)).status).toBe(409);
    expect(await owner.list()).toEqual([other]);
    expect((await owner.call("GET", `/sheets/${id}`)).status).toBe(404);
  });

  it("spec: whichever of the two comes first, the sheet is gone in the end", async () => {
    const owner = await account();
    for (let n = 0; n < 5; n++) {
      const [id, first] = [crypto.randomUUID(), body()];
      expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(201);
      const etag = await owner.etagOf(`/sheets/${id}`);
      const [late, removed] = await Promise.all([owner.call("POST", `/sheets/${id}`, first), owner.remove(id, etag)]);
      expect(removed.status).toBe(200);
      expect([200, 409]).toContain(late.status);
      expect(await owner.list()).toEqual([]);
    }
  });

  it("spec: with eight in use, the place that was freed is for a new sheet and not for the old one", async () => {
    const owner = await account();
    const [id, first] = [crypto.randomUUID(), body()];
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(201);
    const others: string[] = [];
    for (let n = 0; n < 7; n++) others.push(await owner.sheet());
    expect((await owner.remove(id)).status).toBe(200);
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(409);
    others.push(await owner.sheet()); // the same words may be on it: only the id is another one
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(409);
    expect((await owner.list()).sort()).toEqual(others.sort());
  });

  it("spec: a creation that fails for another reason is not held against its id", async () => {
    const owner = await account();
    for (let n = 0; n < 8; n++) await owner.sheet();
    const [id, first] = [crypto.randomUUID(), body()];
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(409);
    expect((await owner.remove((await owner.list())[0]!)).status).toBe(200);
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(201);
  });

  it("spec: a deletion that was refused leaves no trace", async () => {
    const owner = await account();
    const [id, first] = [crypto.randomUUID(), body()];
    expect((await owner.call("POST", `/sheets/${id}`, first)).status).toBe(201);
    const seen = await owner.etagOf(`/sheets/${id}`);
    await owner.save(`/sheets/${id}`, 1);
    expect((await owner.remove(id, seen)).status).toBe(412);
    expect(await count("deleted_sheets", "account_id", owner.accountId)).toBe(0);
    expect(await owner.list()).toEqual([id]);
  });

  it("spec: only the two ids are kept, and they go with the account", async () => {
    const owner = await account();
    const id = await owner.sheet();
    expect((await owner.remove(id)).status).toBe(200);
    expect(await DB.prepare("SELECT * FROM deleted_sheets WHERE id = ?1").bind(id).first()).toEqual({ id, account_id: owner.accountId });
    await owner.sheet(); // another one that goes with the account
    await DB.prepare("UPDATE accounts SET status = 'deleting' WHERE id = ?1").bind(owner.accountId).run();
    await runMaintenance(ENV);
    expect(await count("accounts", "id", owner.accountId)).toBe(0);
    expect(await count("deleted_sheets", "account_id", owner.accountId)).toBe(0);
  });
});

describe("links that are counted when they end, and sheets that stay deleted", () => {
  const ENDS = "0008_share_ends.sql";
  const DELETED = "0009_deleted_sheets.sql";
  const rows = async (table: string) => (await DB.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()).results;
  const links = async (owner: Owner, sheet: string) => (await owner.call("GET", `/sheets/${sheet}/shares`)).json();

  it.each([true, false])("spec: a late link brings back neither the sheet nor its sharing, and other sheets keep theirs (links there: %s)", async (shared) => {
    const [owner, stranger] = [await account(), await account()];
    const [id, kept, theirs] = [await owner.sheet(), await owner.sheet(), await stranger.sheet()];
    // On the sheet that stays, one was turned off before, and there are two now.
    expect((await publish(owner, kept, "read", { replaces: null, ended: 0 })).status).toBe(200);
    expect((await owner.call("DELETE", `/sheets/${kept}/shares/read`)).status).toBe(200);
    const alive = [
      await publish(owner, kept, "read", { replaces: null, ended: 1 }), await publish(owner, kept, "edit", { replaces: null, ended: 0 }),
      await publish(stranger, theirs, "edit", { replaces: null, ended: 0 }),
    ];
    expect(alive.map(({ status }) => status)).toEqual([200, 200, 200]);
    const gone = shared ? [await publish(owner, id, "read", { replaces: null, ended: 0 }), await publish(owner, id, "edit", { replaces: null, ended: 0 })] : [];
    const etag = await owner.etagOf(`/sheets/${id}`);
    const others = async () => (await DB.prepare("SELECT * FROM sheets WHERE id <> ?1 ORDER BY id").bind(id).all()).results;
    const before = [await others(), await links(owner, kept), await links(stranger, theirs)];

    expect((await owner.remove(id)).status).toBe(200);
    for (const mode of ["read", "edit"] as const) {
      for (const state of [{ replaces: null, ended: 0 }, { replaces: null, ended: 1 }, { replaces: gone[0]?.id ?? crypto.randomUUID() }, {}]) {
        expect((await publish(owner, id, mode, state, etag)).status).toBe(404);
      }
      // There is none to turn off: that is fine, and changes nothing.
      expect((await owner.call("DELETE", `/sheets/${id}/shares/${mode}`)).status).toBe(200);
    }
    expect((await owner.call("POST", `/sheets/${id}`, body())).status).toBe(409);
    expect((await publish(owner, id, "read", { replaces: null, ended: 0 }, etag)).status).toBe(404);
    for (const [table, column] of [["sheets", "id"], ["sheet_shares", "sheet_id"], ["sheet_recovery", "id"]] as const) {
      expect(await count(table, column, id)).toBe(0);
    }
    expect(await Promise.all(gone.map(({ url }) => asGuest(url)))).toEqual(gone.map(() => 404));
    expect(await Promise.all(alive.map(({ url }) => asGuest(url)))).toEqual([200, 200, 200]);
    expect([await others(), await links(owner, kept), await links(stranger, theirs)]).toEqual(before);
    expect(await links(owner, kept)).toMatchObject({ ended: { read: 1, edit: 0 } });
  });

  it("spec: a link and the deletion at the same moment: whichever comes first, nothing is left", async () => {
    const owner = await account();
    for (const mode of ["read", "edit", "read", "edit"] as const) {
      const id = await owner.sheet();
      const etag = await owner.etagOf(`/sheets/${id}`);
      const [link, removed] = await Promise.all([publish(owner, id, mode, { replaces: null, ended: 0 }, etag), owner.remove(id, etag)]);
      expect(removed.status).toBe(200);
      expect([200, 404, 412]).toContain(link.status);
      expect(await asGuest(link.url)).toBe(404);
      expect(await count("sheet_shares", "sheet_id", id)).toBe(0);
      expect(await owner.list()).toEqual([]);
    }
  });

  it("spec: a refused deletion ends no link and counts none", async () => {
    const owner = await account();
    const id = await owner.sheet();
    const stale = await owner.etagOf(`/sheets/${id}`);
    const made = [await publish(owner, id, "read", { replaces: null, ended: 0 }), await publish(owner, id, "edit", { replaces: null, ended: 0 })];
    await owner.save(`/sheets/${id}`, 1);
    expect((await owner.remove(id, stale)).status).toBe(412);
    expect(await Promise.all(made.map(({ url }) => asGuest(url)))).toEqual([200, 200]);
    expect(await links(owner, id)).toMatchObject({ ended: { read: 0, edit: 0 } });
    // The next link of the kind is not refused either.
    expect((await publish(owner, id, "read", { replaces: made[0]!.id })).status).toBe(200);
  });

  it("spec: the two migrations, one after the other, leave what is there as it is", async () => {
    const all = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS;
    const numbers = all.map(({ name }) => name.slice(0, 4));
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(all.map(({ name }) => name).slice(-2)).toEqual([ENDS, DELETED]);

    const run = (queries: string[]) => DB.batch(queries.map((sql) => DB.prepare(sql)));
    const schema = async () => (await DB.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '%d1_%' AND name NOT LIKE '%_cf_%' ORDER BY name").all<{ type: string; name: string; sql: string }>()).results;
    const now = await schema();
    // As it was before the two.
    await run(["DROP TRIGGER deleted_sheet_stays_deleted", "DROP TABLE deleted_sheets",
      "DROP TRIGGER deleted_sheet_media_not_in_main", "DROP TRIGGER deleted_sheet_media_not_in_archive", "DROP TABLE deleted_sheet_media", "DROP TRIGGER count_share_ends",
      "ALTER TABLE sheets DROP COLUMN read_shares_ended", "ALTER TABLE sheets DROP COLUMN edit_shares_ended"]);
    const owner = await account();
    const [id, other] = [await owner.sheet(), await owner.sheet()];
    const media = await owner.upload(id);
    await owner.save(`/sheets/${id}`, 1, [media]);
    const link = await prepareShareURL(BASE, new Uint8Array(32));
    const key = Uint8Array.from(atob(link.publicKey.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
    await DB.prepare("INSERT INTO sheet_shares (id, sheet_id, mode, public_key) VALUES (?1, ?2, 'read', ?3)").bind(link.id, id, key.buffer).run();
    const tables = (await schema()).filter(({ type }) => type === "table").map(({ name }) => name);
    expect(tables).toEqual(expect.arrayContaining(["accounts", "documents", "media", "sheet_media", "sheet_recovery", "sheet_shares", "sheets"]));
    const everything = async () => Object.fromEntries(await Promise.all(tables.map(async (table) => [table, await rows(table)] as const)));
    const before = await everything();
    expect(before.sheet_shares!.length).toBeGreaterThan(0);

    for (const name of [ENDS, DELETED]) {
      await run(all.find((migration) => migration.name === name)!.queries);
      const after = await everything();
      expect({ ...after, sheets: [] }).toEqual({ ...before, sheets: [] });
      expect(after.sheets).toEqual(before.sheets!.map((row) => ({ ...row, read_shares_ended: 0, edit_shares_ended: 0 })));
    }
    expect((await schema()).map(({ name }) => name)).toEqual(now.map(({ name }) => name));
    expect(await rows("deleted_sheets")).toEqual([]);
    expect((await DB.prepare("SELECT * FROM deleted_sheet_media").all()).results).toEqual([]);
    expect(await asGuest(link.url)).toBe(200);
    // And both do what they are for.
    expect((await owner.call("DELETE", `/sheets/${id}/shares/read`)).status).toBe(200);
    expect(await links(owner, id)).toMatchObject({ ids: [], ended: { read: 1, edit: 0 } });
    expect((await owner.remove(id)).status).toBe(200);
    expect((await owner.call("POST", `/sheets/${id}`, body())).status).toBe(409);
    expect(await owner.list()).toEqual([other]);
  });
});
