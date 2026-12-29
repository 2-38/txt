/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * Worker integration tests for read-only past backups & blank reset
 * (spec §6.3, §11.5, §11.8, §12.1, §12.2).
 */

import { SELF, createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { prepareShareURL } from "../../packages/protocol/src/sheet-share.ts";
import { applyDocumentUpdate, encodeBase64Url, loadDocument, parseDocumentUpdate } from "../../apps/worker/src/document/store.ts";
import { runMaintenance } from "../../apps/worker/src/maintenance.ts";
import type { Env } from "../../apps/worker/src/types.ts";

const BASE = "https://txt.2-38.com";
const TEST_ENV = env as unknown as Env;

function b64url(bytes: Uint8Array | ArrayBuffer): string {
  return encodeBase64Url(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

function randomB64(length: number): string {
  return b64url(crypto.getRandomValues(new Uint8Array(length)));
}

const webHeaders = {
  origin: BASE,
  "content-type": "application/json",
  "x-txt-request": "1",
};

interface TestAccount {
  accountId: string;
  documentId: string;
  cookie: string;
}

/** Seeds an active account, session, storage_usage, and initial document directly in D1. */
async function seedActiveAccount(options: { revision?: number; syncEpoch?: number } = {}): Promise<TestAccount> {
  const accountId = crypto.randomUUID();
  const documentId = crypto.randomUUID();
  const sid = crypto.randomUUID();
  const token = randomB64(32);
  const tokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const now = Date.now();
  const syncEpoch = options.syncEpoch ?? 1;
  const revision = options.revision ?? 0;
  const mutationId = crypto.randomUUID();

  await TEST_ENV.DB.batch([
    TEST_ENV.DB.prepare(
      `INSERT INTO accounts (id, user_handle, display_label, status, auth_epoch, created_at, activated_at)
       VALUES (?1, ?2, ?3, 'active', 1, ?4, ?4)`,
    ).bind(accountId, crypto.getRandomValues(new Uint8Array(32)).buffer, `txt-${accountId.slice(0, 6)}`, now),
    TEST_ENV.DB.prepare(
      `INSERT INTO sessions (token_hash32, sid, account_id, client_kind, scope, auth_epoch, created_at, absolute_expires_at, idle_expires_at, stepup_at)
       VALUES (?1, ?2, ?3, 'web', 'active', 1, ?4, ?5, ?5, ?4)`,
    ).bind(tokenHash, sid, accountId, now, now + 86_400_000),
    TEST_ENV.DB.prepare(
      `INSERT INTO storage_usage (account_id, used_bytes, reserved_bytes, limit_bytes)
       VALUES (?1, 0, 0, 10737418240)`,
    ).bind(accountId),
    TEST_ENV.DB.prepare(
      `INSERT INTO documents (id, account_id, sync_epoch, revision, encrypted_revision, format_version, key_version, mutation_id, nonce, ciphertext, last_payload_hash32, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?4, 1, 1, ?5, ?6, ?7, ?8, ?9)`,
    ).bind(
      documentId,
      accountId,
      syncEpoch,
      revision,
      mutationId,
      crypto.getRandomValues(new Uint8Array(12)).buffer,
      crypto.getRandomValues(new Uint8Array(64)).buffer,
      crypto.getRandomValues(new Uint8Array(32)).buffer,
      now,
    ),
  ]);

  return {
    accountId,
    documentId,
    cookie: `__Host-txt_session=${token}`,
  };
}

/** Uploads a small encrypted media object to ready state via the real HTTP API. */
async function uploadReadyMedia(account: TestAccount, cipherBytes = 256, sheetId?: string): Promise<string> {
  const startRes = await SELF.fetch(`${BASE}/api/v1/media/uploads${sheetId ? `?sheet=${sheetId}` : ""}`, {
    method: "POST",
    headers: { ...webHeaders, cookie: account.cookie },
    body: JSON.stringify({
      clientUploadId: crypto.randomUUID(),
      cipherBytes,
      cryptoFormat: 1,
      chunkBytes: 1_048_592,
    }),
  });
  expect(startRes.status).toBe(201);
  const started = (await startRes.json()) as { mediaId: string };

  const partRes = await SELF.fetch(`${BASE}/api/v1/media/uploads/${started.mediaId}/parts/1`, {
    method: "PUT",
    headers: {
      origin: BASE,
      "content-type": "application/octet-stream",
      "x-txt-request": "1",
      cookie: account.cookie,
    },
    body: crypto.getRandomValues(new Uint8Array(cipherBytes)),
  });
  expect(partRes.status).toBe(200);

  const completeRes = await SELF.fetch(`${BASE}/api/v1/media/uploads/${started.mediaId}/complete`, {
    method: "POST",
    headers: { ...webHeaders, cookie: account.cookie },
    body: JSON.stringify({}),
  });
  expect(completeRes.status).toBe(200);
  return started.mediaId;
}

function archiveCreatePayload(overrides: Record<string, unknown> = {}) {
  return {
    archiveId: crypto.randomUUID(),
    formatVersion: 1,
    keyVersion: 1,
    sourceRevision: 0,
    metaNonce: randomB64(12),
    metaCiphertext: randomB64(64),
    bodyNonce: randomB64(12),
    bodyCiphertext: randomB64(128),
    referencedMediaIds: [] as string[],
    nextDocument: {
      mutationId: crypto.randomUUID(),
      encryptedRevision: 1,
      nonce: randomB64(12),
      ciphertext: randomB64(64),
    },
    ...overrides,
  };
}

describe("read-only archives API", () => {
  it("atomically creates an archive, bumps sync_epoch and revision, lists metadata, fetches detail with 304, and rejects PUT/PATCH", async () => {
    const account = await seedActiveAccount();
    const initialEtag = `"d-${account.documentId}-e-1-r0"`;
    const payload = archiveCreatePayload();

    const createRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": initialEtag, cookie: account.cookie },
      body: JSON.stringify(payload),
    });
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("cache-control")).toBe("private, no-store");
    const expectedNewEtag = `"d-${account.documentId}-e-2-r1"`;
    expect(createRes.headers.get("etag")).toBe(expectedNewEtag);

    const created = (await createRes.json()) as {
      archive: { archiveId: string; sourceSyncEpoch: number; sourceRevision: number; bodyBytes: number };
      document: { etag: string; syncEpoch: number; revision: number; mutationId: string };
    };
    expect(created.archive.archiveId).toBe(payload.archiveId);
    expect(created.archive.sourceSyncEpoch).toBe(1);
    expect(created.archive.sourceRevision).toBe(0);
    expect(created.archive.bodyBytes).toBe(128);
    expect(created.document.etag).toBe(expectedNewEtag);
    expect(created.document.syncEpoch).toBe(2);
    expect(created.document.revision).toBe(1);

    // Live document now reports syncEpoch=2, revision=1, same documentId.
    const docRes = await SELF.fetch(`${BASE}/api/v1/document`, {
      headers: { cookie: account.cookie },
    });
    expect(docRes.status).toBe(200);
    const doc = (await docRes.json()) as { documentId: string; syncEpoch: number; revision: number };
    expect(doc.documentId).toBe(account.documentId);
    expect(doc.syncEpoch).toBe(2);
    expect(doc.revision).toBe(1);

    // List returns lightweight metadata ONLY (no bodyCiphertext / bodyNonce).
    const listRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      headers: { cookie: account.cookie },
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toBe("private, no-store");
    const list = (await listRes.json()) as {
      archives: Array<Record<string, unknown>>;
      storage: { usedBytes: number; reservedBytes: number; limitBytes: number };
      limits: { maxArchives: number; maxTotalBodyBytes: number; totalBodyBytes: number };
    };
    expect(list.archives).toHaveLength(1);
    expect(list.archives[0]?.archiveId).toBe(payload.archiveId);
    expect(list.archives[0]?.bodyCiphertext).toBeUndefined();
    expect(list.archives[0]?.bodyNonce).toBeUndefined();
    expect(list.limits.maxArchives).toBe(100);
    expect(list.limits.totalBodyBytes).toBe(128);

    // Detail returns full record + ETag, and conditional GET returns 304.
    const detailRes = await SELF.fetch(`${BASE}/api/v1/archives/${payload.archiveId}`, {
      headers: { cookie: account.cookie },
    });
    expect(detailRes.status).toBe(200);
    const archiveEtag = detailRes.headers.get("etag")!;
    expect(archiveEtag).toBe(`"a-${payload.archiveId}"`);
    const detail = (await detailRes.json()) as {
      archiveId: string;
      bodyNonce: string;
      bodyCiphertext: string;
      referencedMediaIds: string[];
    };
    expect(detail.bodyNonce).toBe(payload.bodyNonce);
    expect(detail.bodyCiphertext).toBe(payload.bodyCiphertext);
    expect(detail.referencedMediaIds).toEqual([]);

    const notModRes = await SELF.fetch(`${BASE}/api/v1/archives/${payload.archiveId}`, {
      headers: { cookie: account.cookie, "if-none-match": `W/${archiveEtag}` },
    });
    expect(notModRes.status).toBe(304);

    // RFC 9110 §13.1.2: comma-separated If-None-Match list and wildcard `*` also return 304.
    const listNotMod = await SELF.fetch(`${BASE}/api/v1/archives/${payload.archiveId}`, {
      headers: { cookie: account.cookie, "if-none-match": `"other", ${archiveEtag}` },
    });
    expect(listNotMod.status).toBe(304);
    const wildcardNotMod = await SELF.fetch(`${BASE}/api/v1/archives/${payload.archiveId}`, {
      headers: { cookie: account.cookie, "if-none-match": "*" },
    });
    expect(wildcardNotMod.status).toBe(304);
    const missingWildcard = await SELF.fetch(`${BASE}/api/v1/archives/${crypto.randomUUID()}`, {
      headers: { cookie: account.cookie, "if-none-match": "*" },
    });
    expect(missingWildcard.status).toBe(404);

    // Immutability: PUT and PATCH are not allowed (404).
    const putRes = await SELF.fetch(`${BASE}/api/v1/archives/${payload.archiveId}`, {
      method: "PUT",
      headers: { ...webHeaders, cookie: account.cookie },
      body: JSON.stringify({}),
    });
    expect(putRes.status).toBe(404);
    const patchRes = await SELF.fetch(`${BASE}/api/v1/archives/${payload.archiveId}`, {
      method: "PATCH",
      headers: { ...webHeaders, cookie: account.cookie },
      body: JSON.stringify({}),
    });
    expect(patchRes.status).toBe(404);
  });

  it("handles idempotent retry with 200 and conflicting archiveId reuse with 409", async () => {
    const account = await seedActiveAccount();
    const initialEtag = `"d-${account.documentId}-e-1-r0"`;
    const payload = archiveCreatePayload();

    const first = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": initialEtag, cookie: account.cookie },
      body: JSON.stringify(payload),
    });
    expect(first.status).toBe(201);

    // Exact replay with original pre-reset If-Match returns 200 and does NOT bump epoch/revision again.
    const replay = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": initialEtag, cookie: account.cookie },
      body: JSON.stringify(payload),
    });
    expect(replay.status).toBe(200);
    const replayedBody = (await replay.json()) as {
      document: { syncEpoch: number; revision: number };
    };
    expect(replayedBody.document.syncEpoch).toBe(2);
    expect(replayedBody.document.revision).toBe(1);

    // Same archiveId with modified bodyCiphertext returns 409 ARCHIVE_CONFLICT.
    const conflictRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-2-r1"`, cookie: account.cookie },
      body: JSON.stringify({ ...payload, bodyCiphertext: randomB64(128) }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictJson = (await conflictRes.json()) as { error: { code: string } };
    expect(conflictJson.error.code).toBe("ARCHIVE_CONFLICT");

    // Concurrent race: two different archiveIds sharing nextDocument.mutationId at the same source revision.
    const raceAccount = await seedActiveAccount();
    const sharedMutationId = crypto.randomUUID();
    const raceEtag = `"d-${raceAccount.documentId}-e-1-r0"`;
    const raceA = archiveCreatePayload({
      nextDocument: {
        mutationId: sharedMutationId,
        encryptedRevision: 1,
        nonce: randomB64(12),
        ciphertext: randomB64(64),
      },
    });
    const raceB = archiveCreatePayload({
      nextDocument: {
        mutationId: sharedMutationId,
        encryptedRevision: 1,
        nonce: randomB64(12),
        ciphertext: randomB64(64),
      },
    });
    const [resA, resB] = await Promise.all([
      SELF.fetch(`${BASE}/api/v1/archives`, {
        method: "POST",
        headers: { ...webHeaders, "if-match": raceEtag, cookie: raceAccount.cookie },
        body: JSON.stringify(raceA),
      }),
      SELF.fetch(`${BASE}/api/v1/archives`, {
        method: "POST",
        headers: { ...webHeaders, "if-match": raceEtag, cookie: raceAccount.cookie },
        body: JSON.stringify(raceB),
      }),
    ]);
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 412]);
    const raceCount = await TEST_ENV.DB.prepare(
      `SELECT COUNT(*) AS n FROM document_archives WHERE account_id = ?1`,
    )
      .bind(raceAccount.accountId)
      .first<{ n: number }>();
    expect(raceCount?.n).toBe(1);
  });

  it("rejects stale ETag (412), empty/tag-only ciphertext (422), oversized metadata (413), and unready media (422) without partial updates", async () => {
    const account = await seedActiveAccount();
    const validEtag = `"d-${account.documentId}-e-1-r0"`;

    // Stale ETag -> 412
    const staleRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-1-r99"`, cookie: account.cookie },
      body: JSON.stringify(archiveCreatePayload()),
    });
    expect(staleRes.status).toBe(412);

    // Empty/tag-only bodyCiphertext (<= 16 bytes) -> 422
    const emptyBodyRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": validEtag, cookie: account.cookie },
      body: JSON.stringify(archiveCreatePayload({ bodyCiphertext: randomB64(16) })),
    });
    expect(emptyBodyRes.status).toBe(422);

    // Oversized metaCiphertext (> 4096 bytes) -> 413
    const bigMetaRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": validEtag, cookie: account.cookie },
      body: JSON.stringify(archiveCreatePayload({ metaCiphertext: randomB64(4097) })),
    });
    expect(bigMetaRes.status).toBe(413);

    // Unready media (upload started, not completed) -> 422
    const pendingUploadRes = await SELF.fetch(`${BASE}/api/v1/media/uploads`, {
      method: "POST",
      headers: { ...webHeaders, cookie: account.cookie },
      body: JSON.stringify({
        clientUploadId: crypto.randomUUID(),
        cipherBytes: 256,
        cryptoFormat: 1,
        chunkBytes: 1_048_592,
      }),
    });
    const pending = (await pendingUploadRes.json()) as { mediaId: string };
    const unreadyRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": validEtag, cookie: account.cookie },
      body: JSON.stringify(archiveCreatePayload({ referencedMediaIds: [pending.mediaId] })),
    });
    expect(unreadyRes.status).toBe(422);

    // Verify zero partial updates occurred: still sync_epoch=1, revision=0, 0 archives.
    const doc = await TEST_ENV.DB.prepare(`SELECT sync_epoch, revision FROM documents WHERE id = ?1`)
      .bind(account.documentId)
      .first<{ sync_epoch: number; revision: number }>();
    expect(doc).toEqual({ sync_epoch: 1, revision: 0 });
    const count = await TEST_ENV.DB.prepare(`SELECT COUNT(*) AS n FROM document_archives WHERE account_id = ?1`)
      .bind(account.accountId)
      .first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it("enforces per-account archive count and total body_bytes limits (413)", async () => {
    const account = await seedActiveAccount();
    const now = Date.now();
    // Seed 100 lightweight archive rows directly to test the 100-archive cap.
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 100; i++) {
      stmts.push(
        TEST_ENV.DB.prepare(
          `INSERT INTO document_archives
             (id, account_id, document_id, source_sync_epoch, source_revision,
              format_version, key_version, meta_nonce, meta_ciphertext,
              body_nonce, body_ciphertext, body_bytes, payload_hash32, created_at)
           VALUES (?1, ?2, ?3, 1, ?4, 1, 1, ?5, ?6, ?5, ?6, 64, ?7, ?8)`,
        ).bind(
          crypto.randomUUID(),
          account.accountId,
          account.documentId,
          i,
          new Uint8Array(12).buffer,
          new Uint8Array(64).buffer,
          new Uint8Array(32).buffer,
          now + i,
        ),
      );
    }
    await TEST_ENV.DB.batch(stmts);

    const overCountRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-1-r0"`, cookie: account.cookie },
      body: JSON.stringify(archiveCreatePayload()),
    });
    expect(overCountRes.status).toBe(413);

    // Test total body_bytes limit (50 MiB).
    const account2 = await seedActiveAccount();
    await TEST_ENV.DB.prepare(
      `INSERT INTO document_archives
         (id, account_id, document_id, source_sync_epoch, source_revision,
          format_version, key_version, meta_nonce, meta_ciphertext,
          body_nonce, body_ciphertext, body_bytes, payload_hash32, created_at)
       VALUES (?1, ?2, ?3, 1, 0, 1, 1, ?4, ?5, ?4, ?5, ?6, ?7, ?8)`,
    )
      .bind(
        crypto.randomUUID(),
        account2.accountId,
        account2.documentId,
        new Uint8Array(12).buffer,
        new Uint8Array(64).buffer,
        50 * 1024 * 1024 - 64,
        new Uint8Array(32).buffer,
        now,
      )
      .run();

    const overBytesRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${account2.documentId}-e-1-r0"`, cookie: account2.cookie },
      body: JSON.stringify(archiveCreatePayload({ bodyCiphertext: randomB64(128) })),
    });
    expect(overBytesRes.status).toBe(413);
  });

  it("protects archived media from GC, serves it via Range, preserves shared media across archives, and GCs only after the last archive is deleted", async () => {
    const account = await seedActiveAccount();
    const mediaId = await uploadReadyMedia(account, 512);

    // Attach media to live doc (revision 1).
    const putRes = await SELF.fetch(`${BASE}/api/v1/document`, {
      method: "PUT",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-1-r0"`, cookie: account.cookie },
      body: JSON.stringify({
        mutationId: crypto.randomUUID(),
        formatVersion: 1,
        keyVersion: 1,
        encryptedRevision: 1,
        nonce: randomB64(12),
        ciphertext: randomB64(96),
        referencedMediaIds: [mediaId],
      }),
    });
    expect(putRes.status).toBe(200);

    // Archive #1 freezes mediaId and resets live doc to empty (sync_epoch=2, revision=2).
    const arch1 = archiveCreatePayload({
      sourceRevision: 1,
      referencedMediaIds: [mediaId],
      nextDocument: {
        mutationId: crypto.randomUUID(),
        encryptedRevision: 2,
        nonce: randomB64(12),
        ciphertext: randomB64(64),
      },
    });
    const arch1Res = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-1-r1"`, cookie: account.cookie },
      body: JSON.stringify(arch1),
    });
    expect(arch1Res.status).toBe(201);

    // document_media is empty, archive_media has mediaId, media.unreferenced_at IS NULL.
    const mediaRow = await TEST_ENV.DB.prepare(`SELECT state, unreferenced_at, object_key FROM media WHERE id = ?1`)
      .bind(mediaId)
      .first<{ state: string; unreferenced_at: number | null; object_key: string }>();
    expect(mediaRow?.state).toBe("ready");
    expect(mediaRow?.unreferenced_at).toBeNull();

    // Subsequent PUT to empty/new live doc without mediaId must STILL keep media.unreferenced_at NULL!
    const put2Res = await SELF.fetch(`${BASE}/api/v1/document`, {
      method: "PUT",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-2-r2"`, cookie: account.cookie },
      body: JSON.stringify({
        mutationId: crypto.randomUUID(),
        formatVersion: 1,
        keyVersion: 1,
        encryptedRevision: 3,
        nonce: randomB64(12),
        ciphertext: randomB64(96),
        referencedMediaIds: [],
      }),
    });
    expect(put2Res.status).toBe(200);
    const mediaAfterPut = await TEST_ENV.DB.prepare(`SELECT unreferenced_at FROM media WHERE id = ?1`)
      .bind(mediaId)
      .first<{ unreferenced_at: number | null }>();
    expect(mediaAfterPut?.unreferenced_at).toBeNull();

    // Archived media is still deliverable via GET /cipher with Range (206).
    const cipherRes = await SELF.fetch(`${BASE}/api/v1/media/${mediaId}/cipher`, {
      headers: { cookie: account.cookie, range: "bytes=0-127" },
    });
    expect(cipherRes.status).toBe(206);
    expect((await cipherRes.arrayBuffer()).byteLength).toBe(128);

    // Archive #2 ALSO references the same mediaId (shared media across two archives).
    const arch2 = archiveCreatePayload({
      sourceRevision: 3,
      referencedMediaIds: [mediaId],
      nextDocument: {
        mutationId: crypto.randomUUID(),
        encryptedRevision: 4,
        nonce: randomB64(12),
        ciphertext: randomB64(64),
      },
    });
    const arch2Res = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-2-r3"`, cookie: account.cookie },
      body: JSON.stringify(arch2),
    });
    expect(arch2Res.status).toBe(201);

    // Cron maintenance must NOT delete archived media (even if unreferenced_at were tampered/stale).
    await runMaintenance(TEST_ENV);
    expect(await TEST_ENV.MEDIA.head(mediaRow!.object_key)).not.toBeNull();

    // Delete Archive #1: mediaId is still referenced by Archive #2 -> stays live!
    const del1 = await SELF.fetch(`${BASE}/api/v1/archives/${arch1.archiveId}`, {
      method: "DELETE",
      headers: { ...webHeaders, cookie: account.cookie },
    });
    expect(del1.status).toBe(200);
    const mediaAfterDel1 = await TEST_ENV.DB.prepare(`SELECT unreferenced_at FROM media WHERE id = ?1`)
      .bind(mediaId)
      .first<{ unreferenced_at: number | null }>();
    expect(mediaAfterDel1?.unreferenced_at).toBeNull();
    const cipherStillOk = await SELF.fetch(`${BASE}/api/v1/media/${mediaId}/cipher`, {
      headers: { cookie: account.cookie },
    });
    expect(cipherStillOk.status).toBe(200);

    // Delete Archive #2 (last reference): unreferenced_at is set and cipher delivery immediately 404s.
    const del2 = await SELF.fetch(`${BASE}/api/v1/archives/${arch2.archiveId}`, {
      method: "DELETE",
      headers: { ...webHeaders, cookie: account.cookie },
    });
    expect(del2.status).toBe(200);
    const mediaAfterDel2 = await TEST_ENV.DB.prepare(`SELECT unreferenced_at FROM media WHERE id = ?1`)
      .bind(mediaId)
      .first<{ unreferenced_at: number | null }>();
    expect(mediaAfterDel2?.unreferenced_at).not.toBeNull();

    const cipherGone = await SELF.fetch(`${BASE}/api/v1/media/${mediaId}/cipher`, {
      headers: { cookie: account.cookie },
    });
    expect(cipherGone.status).toBe(404);

    // Backdate unreferenced_at past the 24h grace window and run Cron GC -> R2 + D1 cleaned, quota freed.
    await TEST_ENV.DB.prepare(`UPDATE media SET unreferenced_at = ?2 WHERE id = ?1`)
      .bind(mediaId, Date.now() - 25 * 3600 * 1000)
      .run();
    await runMaintenance(TEST_ENV);

    expect(await TEST_ENV.MEDIA.head(mediaRow!.object_key)).toBeNull();
    const deletedRow = await TEST_ENV.DB.prepare(`SELECT id FROM media WHERE id = ?1`)
      .bind(mediaId)
      .first();
    expect(deletedRow).toBeNull();
    const usage = await TEST_ENV.DB.prepare(`SELECT used_bytes FROM storage_usage WHERE account_id = ?1`)
      .bind(account.accountId)
      .first<{ used_bytes: number }>();
    expect(usage?.used_bytes).toBe(0);
  });

  it("cleans up document_archives, archive_media, media, and R2 objects on account deletion", async () => {
    const account = await seedActiveAccount();
    const mediaId = await uploadReadyMedia(account, 256);
    const mediaRow = await TEST_ENV.DB.prepare(`SELECT object_key FROM media WHERE id = ?1`)
      .bind(mediaId)
      .first<{ object_key: string }>();

    const arch = archiveCreatePayload({ referencedMediaIds: [mediaId] });
    const createRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${account.documentId}-e-1-r0"`, cookie: account.cookie },
      body: JSON.stringify(arch),
    });
    expect(createRes.status).toBe(201);

    const delAccount = await SELF.fetch(`${BASE}/api/v1/account`, {
      method: "DELETE",
      headers: { ...webHeaders, cookie: account.cookie },
      body: JSON.stringify({ confirm: "DELETE", operationId: crypto.randomUUID() }),
    });
    expect(delAccount.status).toBe(202);

    const ctx = createExecutionContext();
    await runMaintenance(TEST_ENV);
    void ctx;

    expect(await TEST_ENV.MEDIA.head(mediaRow!.object_key)).toBeNull();
    const remainingArchives = await TEST_ENV.DB.prepare(
      `SELECT COUNT(*) AS n FROM document_archives WHERE account_id = ?1`,
    )
      .bind(account.accountId)
      .first<{ n: number }>();
    expect(remainingArchives?.n).toBe(0);
    const remainingRefs = await TEST_ENV.DB.prepare(
      `SELECT COUNT(*) AS n FROM archive_media WHERE archive_id = ?1`,
    )
      .bind(arch.archiveId)
      .first<{ n: number }>();
    expect(remainingRefs?.n).toBe(0);
    const remainingAccount = await TEST_ENV.DB.prepare(`SELECT id FROM accounts WHERE id = ?1`)
      .bind(account.accountId)
      .first();
    expect(remainingAccount).toBeNull();
  });

  it("isolates archives across accounts and enforces auth, CSRF, Origin, and Content-Type", async () => {
    const alice = await seedActiveAccount();
    const bob = await seedActiveAccount();
    const mediaId = await uploadReadyMedia(alice, 256);
    const arch = archiveCreatePayload({ referencedMediaIds: [mediaId] });

    const createRes = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${alice.documentId}-e-1-r0"`, cookie: alice.cookie },
      body: JSON.stringify(arch),
    });
    expect(createRes.status).toBe(201);

    // Bob cannot view, delete, or read media of Alice's archive (404).
    const bobGet = await SELF.fetch(`${BASE}/api/v1/archives/${arch.archiveId}`, {
      headers: { cookie: bob.cookie },
    });
    expect(bobGet.status).toBe(404);

    const bobDel = await SELF.fetch(`${BASE}/api/v1/archives/${arch.archiveId}`, {
      method: "DELETE",
      headers: { ...webHeaders, cookie: bob.cookie },
    });
    expect(bobDel.status).toBe(404);

    const bobMedia = await SELF.fetch(`${BASE}/api/v1/media/${mediaId}/cipher`, {
      headers: { cookie: bob.cookie },
    });
    expect(bobMedia.status).toBe(404);

    // Bob cannot reuse Alice's archiveId (409).
    const bobReuse = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, "if-match": `"d-${bob.documentId}-e-1-r0"`, cookie: bob.cookie },
      body: JSON.stringify(archiveCreatePayload({ archiveId: arch.archiveId })),
    });
    expect(bobReuse.status).toBe(409);

    // Unauthenticated -> 401 with private, no-store.
    const unauth = await SELF.fetch(`${BASE}/api/v1/archives`);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("private, no-store");

    // Missing CSRF header -> 403.
    const noCsrf = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json", cookie: bob.cookie },
      body: JSON.stringify(archiveCreatePayload()),
    });
    expect(noCsrf.status).toBe(403);

    // Foreign origin -> 403.
    const foreignOrigin = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { ...webHeaders, origin: "https://evil.example", cookie: bob.cookie },
      body: JSON.stringify(archiveCreatePayload()),
    });
    expect(foreignOrigin.status).toBe(403);

    // Bad content-type -> 400.
    const badCt = await SELF.fetch(`${BASE}/api/v1/archives`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "text/plain", "x-txt-request": "1", cookie: bob.cookie },
      body: "{}",
    });
    expect(badCt.status).toBe(400);
  });
});

describe("additional sheets and existing archive isolation", () => {
  function documentBody(revision = 0, referencedMediaIds: string[] = []) {
    return {
      formatVersion: 1, keyVersion: 1, encryptedRevision: revision, mutationId: crypto.randomUUID(),
      nonce: randomB64(12), ciphertext: randomB64(64), referencedMediaIds,
    };
  }

  it("enforces the account sheet limit atomically and keeps the original document endpoint", async () => {
    const owner = await seedActiveAccount();
    const stranger = await seedActiveAccount();
    const sheetIds = Array.from({ length: 9 }, () => crypto.randomUUID());
    const payloads = sheetIds.map(() => documentBody());
    const created = await Promise.all(sheetIds.map((id, index) => SELF.fetch(`${BASE}/api/v1/sheets/${id}`, {
      method: "POST",
      headers: { ...webHeaders, cookie: owner.cookie },
      body: JSON.stringify(payloads[index]),
    })));
    expect(created.filter(({ status }) => status === 201)).toHaveLength(8);
    expect(created.filter(({ status }) => status === 409)).toHaveLength(1);
    const index = created.findIndex(({ status }) => status === 201);
    const sheet = `${BASE}/api/v1/sheets/${sheetIds[index]}`;
    const replay = await SELF.fetch(sheet, {
      method: "POST", headers: { ...webHeaders, cookie: owner.cookie },
      body: JSON.stringify(payloads[index]),
    });
    expect(replay.status).toBe(200);
    expect((await SELF.fetch(sheet, { headers: { cookie: stranger.cookie } })).status).toBe(404);
    expect((await SELF.fetch(sheet, {
      method: "PATCH", headers: { ...webHeaders, cookie: stranger.cookie }, body: '{"hidden":true}',
    })).status).toBe(404);
    const original = await SELF.fetch(`${BASE}/api/v1/document`, { headers: { cookie: owner.cookie } });
    expect(await original.json()).toMatchObject({ documentId: owner.documentId, revision: 0 });
  });

  it("rejects a main attachment reference in an extra sheet owned by the same account", async () => {
    const owner = await seedActiveAccount();
    const mainMedia = await uploadReadyMedia(owner);
    const id = crypto.randomUUID();
    const url = `${BASE}/api/v1/sheets/${id}`;
    const headers = { ...webHeaders, cookie: owner.cookie };
    expect((await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const original = await SELF.fetch(url, { headers });
    const result = await SELF.fetch(url, {
      method: "PUT", headers: { ...headers, "if-match": original.headers.get("etag")! },
      body: JSON.stringify(documentBody(1, [mainMedia])),
    });
    expect(result.status).toBe(422);
    const readback = await SELF.fetch(url, { headers });
    expect(await readback.json()).toMatchObject({ revision: 0, referencedMediaIds: [] });
  });

  it("preserves checkpoint-only media through scheduled collection after successive saves", async () => {
    const owner = await seedActiveAccount();
    const sheetId = crypto.randomUUID();
    const url = `${BASE}/api/v1/sheets/${sheetId}`;
    const headers = { ...webHeaders, cookie: owner.cookie };
    expect((await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const mediaId = await uploadReadyMedia(owner, 256, sheetId);
    let current = await SELF.fetch(url, { headers });
    const update = async (revision: number, ids: string[]) => {
      const result = await SELF.fetch(url, {
        method: "PUT", headers: { ...headers, "if-match": current.headers.get("etag")! },
        body: JSON.stringify(documentBody(revision, ids)),
      });
      expect(result.status).toBe(200);
      current = await SELF.fetch(url, { headers });
    };
    await update(1, [mediaId]);
    const { id, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
    const share = await SELF.fetch(url + "/shares/edit", {
      method: "PUT", headers: { ...headers, "if-match": current.headers.get("etag")! },
      body: JSON.stringify({ id, publicKey }),
    });
    expect(share.status).toBe(200);
    await update(2, []);
    await update(3, []);
    await TEST_ENV.DB.prepare("UPDATE media SET unreferenced_at = 1 WHERE id = ?1").bind(mediaId).run();
    await runMaintenance(TEST_ENV);
    const media = await TEST_ENV.DB.prepare("SELECT state, object_key FROM media WHERE id = ?1")
      .bind(mediaId).first<{ state: string; object_key: string }>();
    expect(media?.state).toBe("ready");
    expect(await TEST_ENV.MEDIA.head(media!.object_key)).not.toBeNull();
    const recovery = await SELF.fetch(url + "/recovery", { headers });
    expect(await recovery.json()).toMatchObject({ document: { revision: 1, referencedMediaIds: [mediaId] } });
  });

  it("spec: tells the owner, and nobody else, which links there are: that is how a lost answer is made up for", async () => {
    const owner = await seedActiveAccount();
    const stranger = await seedActiveAccount();
    const url = `${BASE}/api/v1/sheets/${crypto.randomUUID()}`;
    const headers = { ...webHeaders, cookie: owner.cookie };
    expect((await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const list = async (cookie: string) => SELF.fetch(`${url}/shares`, { headers: { cookie } });
    expect(await (await list(owner.cookie)).json()).toEqual({ modes: [], ids: [], ended: { read: 0, edit: 0 } });
    const links = [await prepareShareURL(BASE, new Uint8Array(32)), await prepareShareURL(BASE, new Uint8Array(32))];
    for (const { id, publicKey } of links) {
      expect((await SELF.fetch(`${url}/shares/read`, { method: "PUT", headers, body: JSON.stringify({ id, publicKey }) })).status).toBe(200);
      // The one before it is gone.
      expect(await (await list(owner.cookie)).json()).toEqual({ modes: ["read"], ids: [id], ended: { read: 0, edit: 0 } });
    }
    expect((await list(stranger.cookie)).status).toBe(404);
  });

  it.each(["read", "edit"] as const)("spec: the same request once more finds its link made, and changes nothing (%s)", async (mode) => {
    const owner = await seedActiveAccount();
    const headers = { ...webHeaders, cookie: owner.cookie };
    const [url, elsewhere] = [`${BASE}/api/v1/sheets/${crypto.randomUUID()}`, `${BASE}/api/v1/sheets/${crypto.randomUUID()}`];
    for (const sheet of [url!, elsewhere!]) {
      expect((await SELF.fetch(sheet, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    }
    const etagOf = async (sheet: string) => (await SELF.fetch(sheet, { headers })).headers.get("etag")!;
    const put = async (link: object, { sheet = url!, as = mode, etag = "" } = {}) => (await SELF.fetch(`${sheet}/shares/${as}`, {
      method: "PUT", headers: { ...headers, "if-match": etag || await etagOf(sheet) }, body: JSON.stringify(link),
    })).status;
    const links = async (sheet = url!) => (await SELF.fetch(`${sheet}/shares`, { headers })).json();
    const fresh = async () => {
      const { id, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
      return { id, publicKey };
    };
    const sentWith = await etagOf(url!);
    const request = { ...await fresh(), replaces: null, ended: 0 };
    expect(await Promise.all([put(request, { etag: sentWith }), put(request, { etag: sentWith })])).toEqual([200, 200]);
    // Also when the sheet has gone on since; what can be put back stays what it was.
    expect((await SELF.fetch(url!, {
      method: "PUT", headers: { ...headers, "if-match": sentWith }, body: JSON.stringify(documentBody(1)),
    })).status).toBe(200);
    expect(await put(request, { etag: sentWith })).toBe(200);
    expect(await links()).toEqual({ modes: [mode], ids: [request.id], ended: { read: 0, edit: 0 } });
    const recovery = await SELF.fetch(`${url}/recovery`, { headers });
    expect(recovery.status).toBe(mode === "edit" ? 200 : 404);
    if (mode === "edit") expect(await recovery.json()).toMatchObject({ document: { revision: 0 } });

    // The id alone does not make it the same request.
    const { publicKey } = await fresh();
    for (const replaces of [null, request.id, undefined]) expect(await put({ id: request.id, publicKey, replaces, ended: 0 })).toBe(412);
    expect(await put(request, { as: mode === "edit" ? "read" : "edit" })).toBe(412);
    expect(await put(request, { sheet: elsewhere! })).toBe(412);
    expect(await links()).toEqual({ modes: [mode], ids: [request.id], ended: { read: 0, edit: 0 } });
    expect(await links(elsewhere!)).toEqual({ modes: [], ids: [], ended: { read: 0, edit: 0 } });

    // Another link has taken its place: that one stays.
    const next = { ...await fresh(), replaces: request.id };
    expect(await put(next)).toBe(200);
    expect(await put(request)).toBe(412);
    expect(await links()).toEqual({ modes: [mode], ids: [next.id], ended: { read: 0, edit: 0 } });
  });

  it.each(["read", "edit"])("spec: a link on its way does not end one that was made after it was sent (%s)", async (mode) => {
    const owner = await seedActiveAccount();
    const url = `${BASE}/api/v1/sheets/${crypto.randomUUID()}`;
    const headers = { ...webHeaders, cookie: owner.cookie };
    expect((await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const etag = (await SELF.fetch(url, { headers })).headers.get("etag")!;
    const make = async (replaces: unknown): Promise<{ id: string; status: number }> => {
      const { id, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
      const { status } = await SELF.fetch(`${url}/shares/${mode}`, {
        method: "PUT", headers: { ...headers, "if-match": etag }, body: JSON.stringify({ id, publicKey, replaces, ...(replaces === null ? { ended: 0 } : {}) }),
      });
      return { id, status };
    };
    const ids = async () => ((await (await SELF.fetch(`${url}/shares`, { headers })).json()) as { ids: string[] }).ids;
    const first = await make(null);
    expect(first.status).toBe(200);
    expect((await make(null)).status).toBe(412); // sent when there was none
    const second = await make(first.id);
    expect(second.status).toBe(200);
    expect((await make(first.id)).status).toBe(412);
    expect(await ids()).toEqual([second.id]);
    expect((await make("no id")).status).toBe(422);
    // Turned off meanwhile: it stays off.
    expect((await SELF.fetch(`${url}/shares/${mode}`, { method: "DELETE", headers })).status).toBe(200);
    expect((await make(second.id)).status).toBe(412);
    expect(await ids()).toEqual([]);
    // Pages from before this rule say nothing about it.
    expect((await make(undefined)).status).toBe(200);
    expect((await make(undefined)).status).toBe(200);
  });

  it.each(["read", "edit"] as const)("spec: a link that arrives late does not undo that links were turned off since, or the sheet put back (%s)", async (mode) => {
    const owner = await seedActiveAccount();
    const headers = { ...webHeaders, cookie: owner.cookie };
    const [url, elsewhere] = [`${BASE}/api/v1/sheets/${crypto.randomUUID()}`, `${BASE}/api/v1/sheets/${crypto.randomUUID()}`];
    for (const sheet of [url!, elsewhere!]) {
      expect((await SELF.fetch(sheet, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    }
    const etagOf = async () => (await SELF.fetch(url!, { headers })).headers.get("etag")!;
    const links = async (sheet = url!) => (await (await SELF.fetch(`${sheet}/shares`, { headers })).json()) as { ids: string[]; ended: Record<"read" | "edit", number> };
    const other = mode === "read" ? "edit" : "read";
    const fresh = async (state: object) => {
      const { id, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
      return { id, publicKey, ...state };
    };
    const put = async (link: object, as: string = mode, etag = "") => (await SELF.fetch(`${url}/shares/${as}`, {
      method: "PUT", headers: { ...headers, "if-match": etag || await etagOf() }, body: JSON.stringify(link),
    })).status;
    const off = async (query = "") => (await SELF.fetch(`${url}/shares/${mode}${query}`, { method: "DELETE", headers })).status;

    // Sent when there was none. Another one is made and turned off before it arrives.
    const late = await fresh({ replaces: null, ended: 0 });
    const next = await fresh({ replaces: null, ended: 0 });
    expect(await put(next)).toBe(200);
    expect(await off(`?link=${next.id}`)).toBe(200);
    expect(await links()).toMatchObject({ ids: [], ended: { [mode]: 1, [other]: 0 } });
    expect(await put(late)).toBe(412);
    expect(await put(next)).toBe(412); // the one that was turned off, once more
    expect((await links()).ids).toEqual([]);
    // What is asked for now is made. Turning off what is off already ends nothing.
    expect(await off()).toBe(200);
    const now = await fresh({ replaces: null, ended: 1 });
    expect(await put(now)).toBe(200);
    // Replacing is not ending: the id of the one before says enough.
    const replaced = await fresh({ replaces: now.id });
    expect(await put(replaced)).toBe(200);
    expect(await links()).toMatchObject({ ids: [replaced.id], ended: { [mode]: 1, [other]: 0 } });

    // Pages from before this rule turn it off without a name: that counts as well.
    expect(await off()).toBe(200);
    expect(await links()).toMatchObject({ ids: [], ended: { [mode]: 2, [other]: 0 } });
    expect(await put(await fresh({ replaces: null, ended: 1 }))).toBe(412);

    // The other kind is not concerned by any of this.
    expect(await put(await fresh({ replaces: null, ended: 0 }), other)).toBe(200);
    expect((await SELF.fetch(`${url}/shares/${other}`, { method: "DELETE", headers })).status).toBe(200);
    expect(await links()).toMatchObject({ ids: [], ended: { [mode]: 2, [other]: 1 } });
    expect(await put(await fresh({ replaces: null, ended: 2 }))).toBe(200);
    expect(await put(await fresh({ replaces: null, ended: 1 }), other)).toBe(200);

    // Putting the sheet back ends the links of both kinds.
    const before = await links();
    const { document } = await (await SELF.fetch(`${url}/recovery`, { headers })).json() as { document: { mutationId: string } };
    expect((await SELF.fetch(`${url}/recovery`, {
      method: "PUT", headers: { ...headers, "if-match": await etagOf(), "x-txt-recovery-mutation": document.mutationId }, body: JSON.stringify(documentBody(1)),
    })).status).toBe(200);
    const after = await links();
    expect(after.ids).toEqual([]);
    expect(after.ended).toEqual({ read: before.ended.read + 1, edit: before.ended.edit + 1 });
    for (const kind of ["read", "edit"] as const) expect(await put(await fresh({ replaces: null, ended: before.ended[kind] }), kind)).toBe(412);
    expect((await links()).ids).toEqual([]);

    // It has to be said, and concerns this sheet only.
    for (const ended of [undefined, null, "1", 1.5, -1]) expect(await put(await fresh({ replaces: null, ended }))).toBe(422);
    expect(await links(elsewhere!)).toMatchObject({ ids: [], ended: { read: 0, edit: 0 } });
  });

  it.each(["edit", "read", "", "read edit"])("spec: once the sheet was put back, no link of either kind that was asked for before is made (links then: %s)", async (then) => {
    const there = then.split(" ").filter(Boolean);
    const owner = await seedActiveAccount();
    const headers = { ...webHeaders, cookie: owner.cookie };
    const [url, elsewhere] = [1, 2].map(() => `${BASE}/api/v1/sheets/${crypto.randomUUID()}`);
    for (const sheet of [url!, elsewhere!]) expect((await SELF.fetch(sheet, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const etagOf = async (sheet = url!) => (await SELF.fetch(sheet, { headers })).headers.get("etag")!;
    const links = async (sheet = url!) => (await (await SELF.fetch(`${sheet}/shares`, { headers })).json()) as { modes: string[]; ended: Record<"read" | "edit", number> };
    const put = async (mode: string, ended: number, sheet = url!) => {
      const { id, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
      return (await SELF.fetch(`${sheet}/shares/${mode}`, {
        method: "PUT", headers: { ...headers, "if-match": await etagOf(sheet) }, body: JSON.stringify({ id, publicKey, replaces: null, ended }),
      })).status;
    };
    const off = async (mode: string) => expect((await SELF.fetch(`${url}/shares/${mode}`, { method: "DELETE", headers })).status).toBe(200);
    // There is something to put back once an edit link was made.
    expect(await put("edit", 0)).toBe(200);
    if (!there.includes("edit")) await off("edit");
    if (there.includes("read")) expect(await put("read", 0)).toBe(200);
    expect((await links()).modes.sort()).toEqual([...there].sort());
    const { ended: before } = await links();
    const { document } = await (await SELF.fetch(`${url}/recovery`, { headers })).json() as { document: { mutationId: string } };
    const restoring = { method: "PUT", headers: { ...headers, "if-match": await etagOf(), "x-txt-recovery-mutation": document.mutationId }, body: JSON.stringify(documentBody(1)) };

    // One that is refused ends nothing.
    expect((await SELF.fetch(`${url}/recovery`, { ...restoring, headers: { ...restoring.headers, "x-txt-recovery-mutation": crypto.randomUUID() } })).status).toBe(412);
    expect((await links()).ended).toEqual(before);
    expect((await links()).modes.sort()).toEqual([...there].sort());

    expect((await SELF.fetch(`${url}/recovery`, restoring)).status).toBe(200);
    const after = { read: before.read + 1, edit: before.edit + 1 };
    expect(await links()).toEqual({ modes: [], ids: [], ended: after });
    for (const kind of ["read", "edit"] as const) expect(await put(kind, before[kind])).toBe(412);
    expect((await links()).modes).toEqual([]);
    // What is asked for from now on is made, and the other sheet has nothing to do with it.
    for (const kind of ["read", "edit"] as const) {
      expect(await put(kind, after[kind])).toBe(200);
      expect(await put(kind, 0, elsewhere)).toBe(200);
    }
    // Turning one off concerns its kind only.
    await off("read");
    expect(await links()).toMatchObject({ modes: ["edit"], ended: { read: after.read + 1, edit: after.edit } });
    expect(await links(elsewhere)).toMatchObject({ ended: { read: 0, edit: 0 } });
  });

  it("spec: of two equal requests to put a sheet back, only the one that did it ends links", async () => {
    const owner = await seedActiveAccount();
    const headers = { ...webHeaders, cookie: owner.cookie };
    const sheetId = crypto.randomUUID();
    const url = `${BASE}/api/v1/sheets/${sheetId}`;
    expect((await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const links = async () => (await (await SELF.fetch(`${url}/shares`, { headers })).json()) as { ids: string[]; ended: Record<"read" | "edit", number> };
    const publish = async (mode: string, ended: number) => {
      const { id, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
      const etag = (await SELF.fetch(url, { headers })).headers.get("etag")!;
      expect((await SELF.fetch(`${url}/shares/${mode}`, {
        method: "PUT", headers: { ...headers, "if-match": etag }, body: JSON.stringify({ id, publicKey, replaces: null, ended }),
      })).status).toBe(200);
      return id;
    };
    await publish("edit", 0);
    const { document } = await (await SELF.fetch(`${url}/recovery`, { headers })).json() as { document: { mutationId: string } };
    // Both have read the sheet before either writes.
    const row = (await loadDocument(TEST_ENV, owner.accountId, sheetId))!;
    const parsed = await parseDocumentUpdate(new Request(url, { method: "PUT", headers, body: JSON.stringify(documentBody(1)) }), owner.accountId, sheetId);
    const restore = () => applyDocumentUpdate(TEST_ENV, {
      accountId: owner.accountId, documentId: sheetId, row, parsed, now: Date.now(), sheet: true, restoreMutationId: document.mutationId,
    });
    expect(await restore()).toMatchObject({ revision: 1 });
    expect(await links()).toMatchObject({ ids: [], ended: { read: 1, edit: 1 } });
    const made = [await publish("read", 1), await publish("edit", 1)].sort();
    await expect(restore()).rejects.toMatchObject({ status: 412 });
    const after = await links();
    expect(after.ids.sort()).toEqual(made);
    expect(after.ended).toEqual({ read: 1, edit: 1 });
  });

  it("spec: links and what can be put back stay as they were when their ends begin to be counted", async () => {
    const owner = await seedActiveAccount();
    const id = crypto.randomUUID();
    const url = `${BASE}/api/v1/sheets/${id}`;
    const headers = { ...webHeaders, cookie: owner.cookie };
    expect((await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const etag = (await SELF.fetch(url, { headers })).headers.get("etag")!;
    for (const mode of ["read", "edit"]) {
      const { id: link, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
      expect((await SELF.fetch(`${url}/shares/${mode}`, {
        method: "PUT", headers: { ...headers, "if-match": etag }, body: JSON.stringify({ id: link, publicKey }),
      })).status).toBe(200);
    }
    const all = async () => Promise.all([["sheets", "id"], ["sheet_shares", "sheet_id"], ["sheet_recovery", "id"]].map(async ([table, key]) =>
      (await TEST_ENV.DB.prepare(`SELECT * FROM ${table} WHERE ${key} = ?1 ORDER BY id`).bind(id).all()).results));
    // As it was before, and back again: the way out, and the way in with rows there.
    const migration = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS.find(({ name }) => name === "0008_share_ends.sql")!;
    const before = await all();
    expect(before.map((rows) => rows.length)).toEqual([1, 2, 1]);
    await TEST_ENV.DB.batch(["DROP TRIGGER count_share_ends", "ALTER TABLE sheets DROP COLUMN read_shares_ended", "ALTER TABLE sheets DROP COLUMN edit_shares_ended"].map((sql) => TEST_ENV.DB.prepare(sql)));
    expect(Object.keys((await all())[0]![0]!)).not.toContain("read_shares_ended");
    await TEST_ENV.DB.batch(migration.queries.map((sql) => TEST_ENV.DB.prepare(sql)));
    expect(await all()).toEqual(before);
    // An account goes with its sheets and links.
    await TEST_ENV.DB.prepare("DELETE FROM sheets WHERE id = ?1").bind(id).run();
    expect((await TEST_ENV.DB.prepare("SELECT id FROM sheet_shares WHERE sheet_id = ?1").bind(id).all()).results).toEqual([]);
  });

  it.each(["read", "edit"])("spec: turning a link off that arrives late does not end a newer one (%s)", async (mode) => {
    const [owner, stranger] = [await seedActiveAccount(), await seedActiveAccount()];
    const url = `${BASE}/api/v1/sheets/${crypto.randomUUID()}`;
    const headers = { ...webHeaders, cookie: owner.cookie };
    expect((await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(documentBody()) })).status).toBe(201);
    const etag = (await SELF.fetch(url, { headers })).headers.get("etag")!;
    const make = async (as = mode): Promise<string> => {
      const { id, publicKey } = await prepareShareURL(BASE, new Uint8Array(32));
      expect((await SELF.fetch(`${url}/shares/${as}`, {
        method: "PUT", headers: { ...headers, "if-match": etag }, body: JSON.stringify({ id, publicKey }),
      })).status).toBe(200);
      return id;
    };
    const end = async (query = "", cookie = owner.cookie) =>
      (await SELF.fetch(`${url}/shares/${mode}${query}`, { method: "DELETE", headers: { ...webHeaders, cookie } })).status;
    const ids = async () => ((await (await SELF.fetch(`${url}/shares`, { headers })).json()) as { ids: string[] }).ids.sort();
    const other = await make(mode === "read" ? "edit" : "read");
    const first = await make();
    const second = await make();
    expect(await end(`?link=${first}`)).toBe(412); // it says that a link is still there
    expect(await end(`?link=${other}`)).toBe(412); // of the other kind
    expect(await end("?link=none")).toBe(422);
    expect(await end("?link=")).toBe(422);
    await end(`?link=${second}`, stranger.cookie);
    expect(await ids()).toEqual([other, second].sort());
    expect(await end(`?link=${second}`)).toBe(200);
    expect(await end(`?link=${second}`)).toBe(200); // sent twice
    expect(await ids()).toEqual([other]);
    // Pages from before this rule do not name it.
    await make();
    expect(await end()).toBe(200);
    expect(await ids()).toEqual([other]);
  });
});
