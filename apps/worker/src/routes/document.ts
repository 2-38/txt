/**
 * Document routes (spec §10, §12.2).
 *
 * GET  /api/v1/document — returns ciphertext + metadata. An unchanged request
 *      (matching ETag) returns 304 without reading the BLOB.
 * PUT  /api/v1/document — conditional CAS update; success returns only the new
 *      ETag, revision, mutationId and updatedAt.
 */

import { Hono } from "hono";
import { importSharePublicKey, shareBodyDigest, verifyShareRequest } from "../../../../packages/protocol/src/sheet-share.ts";
import type { ShareMode } from "../../../../packages/protocol/src/sheet-share.ts";

import type { AppBindings, AppContext } from "../context.ts";
import { requireAuth } from "../context.ts";
import { assertWriteRequestAllowed, touchSession } from "../auth/sessions.ts";
import { badRequest, conflict, notFound, preconditionFailed, preconditionRequired, scopeRequired, unprocessable } from "../errors.ts";
import {
  applyDocumentUpdate,
  decodeBase64Url,
  MAX_CIPHERTEXT_BYTES,
  encodeBase64Url,
  etagFor,
  loadDocument,
  loadDocumentMeta,
  normalizeEtag,
  parseDocumentUpdate,
  UUID_RE,
} from "../document/store.ts";
import type { DocumentRow } from "../document/store.ts";
import { nowMs, readBoundedBody, readJson } from "../util.ts";

import { serveCipher } from "../media/store.ts";

const routes = new Hono<AppBindings>();

/** The reader of GET /document: an active Web cookie session. */
async function resolveDocumentReader(c: AppContext, sheetId?: string): Promise<{ accountId: string }> {
  const auth = await requireAuth(c);
  if (auth.scope === "pending" || (sheetId !== undefined && auth.scope !== "active")) {
    throw badRequest("document is not available before bootstrap completes");
  }
  await touchSession(c.env, auth);
  return { accountId: auth.accountId };
}

routes.get("/document", (c) => getDocument(c));
routes.get("/sheets/:id", (c) => getDocument(c, c.req.param("id")));

async function getDocument(c: AppContext, sheetId?: string, shared?: AuthorizedShare) {
  const { accountId } = shared ?? await resolveDocumentReader(c, sheetId);

  const ifNoneMatch = c.req.header("if-none-match");
  const meta = await loadDocumentMeta(c.env, accountId, sheetId);
  if (!meta) {
    // The server never generates an empty document on the client's behalf.
    return c.json({ error: { code: "NOT_FOUND", message: "document not found" } }, 404);
  }

  const etag = etagFor(meta);
  if (ifNoneMatch && normalizeEtag(ifNoneMatch) === etag) {
    c.header("etag", etag);
    c.header("cache-control", "private, no-store");
    return c.body(null, 304);
  }

  const row = await loadDocument(c.env, accountId, sheetId);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "document not found" } }, 404);
  }

  // The reference list is informational: clients derive the references from
  // the document they decrypt. It is read after the row, so a save landing in
  // between can put it one revision ahead of the body.
  const references = await c.env.DB.prepare(
    `SELECT media_id FROM ${sheetId === undefined ? "document_media" : "sheet_media"} WHERE document_id = ?1 ORDER BY media_id`,
  )
    .bind(row.id)
    .all<{ media_id: string }>();

  // The ETag sent with a body is the one of the row that body came from. A
  // save can land between the conditional check above and this read; naming
  // the older revision next to the newer copy would make the client's next
  // save fail with 412 against the very copy it is editing.
  c.header("etag", etagFor(row));
  c.header("cache-control", "private, no-store");
  c.header("x-txt-document-id", row.id);
  return c.json(documentResponse(row, references.results.map(({ media_id }) => media_id), shared?.mode));
}

function documentResponse(row: Omit<DocumentRow, "last_payload_hash32">, referencedMediaIds: string[], mode?: ShareMode) {
  return {
    accountId: row.account_id,
    documentId: row.id,
    syncEpoch: row.sync_epoch,
    revision: row.revision,
    encryptedRevision: row.encrypted_revision,
    formatVersion: row.format_version,
    keyVersion: row.key_version,
    mutationId: row.mutation_id,
    nonce: encodeBase64Url(row.nonce),
    ciphertext: encodeBase64Url(row.ciphertext),
    referencedMediaIds,
    updatedAt: row.updated_at,
    ...(mode ? { shareMode: mode } : {}),
  };
}

/**
 * The CAS contract of PUT /document: If-Match required, encryptedRevision
 * checked against the stored revision, mutationId idempotency, and the
 * 412/409/422 separation in `applyDocumentUpdate`.
 */
async function applyDocumentPut(
  c: AppContext, accountId: string, sheetId?: string, request = c.req.raw, editShare?: { id: string; publicKey: ArrayBuffer },
  restoreMutationId?: string,
) {
  const ifMatch = c.req.header("if-match");
  if (!ifMatch) throw preconditionRequired("If-Match is required");

  const row = await loadDocument(c.env, accountId, sheetId);
  if (!row) {
    return c.json({ error: { code: "NOT_FOUND", message: "document not found" } }, 404);
  }
  if (normalizeEtag(ifMatch) !== etagFor(row)) {
    return c.json(
      { error: { code: "PRECONDITION_FAILED", message: "stale ETag" } },
      412,
    );
  }

  const parsed = await parseDocumentUpdate(request, accountId, row.id);
  const now = nowMs();
  const result = await applyDocumentUpdate(c.env, {
    accountId,
    documentId: row.id,
    row,
    parsed,
    now,
    sheet: sheetId !== undefined,
    editShare,
    restoreMutationId,
  });

  const nextEtag = `"d-${row.id}-e-${row.sync_epoch}-r${result.revision}"`;
  c.header("etag", nextEtag);
  return c.json({
    etag: nextEtag,
    revision: result.revision,
    mutationId: parsed.update.mutationId,
    updatedAt: result.updatedAt,
  });
}

routes.put("/document", (c) => putDocument(c));
routes.put("/sheets/:id", (c) => putDocument(c, c.req.param("id")));

async function activeWriter(c: AppContext) {
  const auth = await requireAuth(c);
  assertWriteRequestAllowed(c.req.raw, auth.via, c.env);
  if (auth.scope !== "active") {
    throw badRequest("active session required");
  }
  return auth.accountId;
}

async function putDocument(c: AppContext, sheetId?: string) {
  return applyDocumentPut(c, await activeWriter(c), sheetId);
}

const MAX_SHEETS = 8;

routes.get("/sheets", async (c) => {
  const { accountId } = await resolveDocumentReader(c, "");
  const rows = await c.env.DB.prepare(
    `SELECT s.id, s.hidden, r.id IS NOT NULL AS hasRecovery
       FROM sheets s LEFT JOIN sheet_recovery r ON r.id = s.id
      WHERE s.account_id = ?1 ORDER BY s.created_at, s.id`,
  ).bind(accountId).all<{ id: string; hidden: number; hasRecovery: number }>();
  return c.json({ sheets: rows.results.map(({ id, hidden, hasRecovery }) => ({ id, hidden: hidden === 1, hasRecovery: hasRecovery === 1 })), limit: MAX_SHEETS });
});

routes.post("/sheets/:id", async (c) => {
  const accountId = await activeWriter(c);
  const id = c.req.param("id");
  if (!UUID_RE.test(id) || id !== id.toLowerCase()) throw unprocessable("invalid sheet ID");
  const { update, payloadHash } = await parseDocumentUpdate(c.req.raw, accountId, id);
  if (update.encryptedRevision !== 0 || update.referencedMediaIds.length > 0) {
    throw unprocessable("invalid initial sheet");
  }
  const result = await c.env.DB.prepare(
    `INSERT INTO sheets
       (id, account_id, format_version, key_version, mutation_id, nonce, ciphertext,
        last_payload_hash32, updated_at, created_at)
     SELECT ?1, d.account_id, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9
       FROM documents d JOIN accounts a ON a.id = d.account_id
      WHERE d.account_id = ?2 AND a.status = 'active'
        AND d.format_version = ?3 AND d.key_version = ?4
        AND NOT EXISTS (SELECT 1 FROM documents WHERE id = ?1)
        AND (SELECT COUNT(*) FROM sheets WHERE account_id = ?2) < ?10
     ON CONFLICT(id) DO NOTHING`,
  ).bind(id, accountId, update.formatVersion, update.keyVersion, update.mutationId,
    update.nonce, update.ciphertext, payloadHash, nowMs(), MAX_SHEETS).run();
  if (result.meta.changes === 1) return c.json({ id }, 201);

  // Also no change: the sheet was deleted since (trigger deleted_sheet_stays_deleted).
  const existing = await c.env.DB.prepare(
    "SELECT revision, last_payload_hash32 FROM sheets WHERE id = ?1 AND account_id = ?2",
  ).bind(id, accountId).first<{ revision: number; last_payload_hash32: ArrayBuffer }>();
  if (existing?.revision === 0 &&
      encodeBase64Url(existing.last_payload_hash32) === encodeBase64Url(payloadHash)) {
    return c.json({ id });
  }
  const count = await c.env.DB.prepare("SELECT COUNT(*) AS total FROM sheets WHERE account_id = ?1")
    .bind(accountId).first<{ total: number }>();
  if ((count?.total ?? 0) >= MAX_SHEETS) throw conflict("sheet limit reached", "SHEET_LIMIT");
  throw conflict("sheet could not be created");
});

routes.patch("/sheets/:id", async (c) => {
  const accountId = await activeWriter(c);
  const { hidden } = await readJson<{ hidden?: unknown }>(c.req.raw, 1024);
  if (typeof hidden !== "boolean") throw unprocessable("hidden must be a boolean");
  const result = await c.env.DB.prepare(
    `UPDATE sheets SET hidden = ?3 WHERE id = ?1 AND account_id = ?2`,
  ).bind(c.req.param("id"), accountId, hidden ? 1 : 0).run();
  if (result.meta.changes !== 1) throw notFound("sheet not found");
  return c.json({ ok: true });
});

/**
 * Deletes one extra sheet (spec §21): the version its owner looked at, and no
 * later one. Every statement asks for that very version, so a save that came
 * first leaves all of it as it is.
 */
routes.delete("/sheets/:id", async (c) => {
  const accountId = await activeWriter(c);
  const ifMatch = c.req.header("if-match");
  if (!ifMatch) throw preconditionRequired("If-Match is required");
  const sheet = await loadDocumentMeta(c.env, accountId, c.req.param("id"));
  if (!sheet) throw notFound("sheet not found");
  if (normalizeEtag(ifMatch) !== etagFor(sheet)) throw preconditionFailed("sheet changed");

  const seen = `EXISTS (SELECT 1 FROM sheets
     WHERE id = ?1 AND account_id = ?2 AND sync_epoch = ?3 AND revision = ?4)`;
  const statement = (sql: string, ...more: unknown[]): D1PreparedStatement =>
    c.env.DB.prepare(sql).bind(sheet.id, accountId, sheet.sync_epoch, sheet.revision, ...more);
  const results = await c.env.DB.batch([
    // The references first: while one is there, a trigger refuses to let go of the attachment.
    statement(`DELETE FROM sheet_media WHERE document_id = ?1 AND ${seen}`),
    statement(`DELETE FROM sheet_recovery_media WHERE document_id = ?1 AND ${seen}`),
    // The rows of the attachments outlive the sheet, which would take them
    // along: only they lead to the objects in R2 and to the quota they use.
    // Without a sheet they belong to no document, not to main either (triggers
    // deleted_sheet_media_*), and the usual collection ends them after its
    // grace period (spec §11.8).
    statement(`INSERT INTO deleted_sheet_media (media_id) SELECT id FROM media WHERE sheet_id = ?1 AND ${seen}`),
    statement(
      `UPDATE media
          SET sheet_id = NULL,
              unreferenced_at = CASE WHEN state = 'ready' THEN COALESCE(unreferenced_at, ?5) ELSE unreferenced_at END
        WHERE sheet_id = ?1 AND ${seen}`,
      nowMs(),
    ),
    // The request that made it may still arrive once more: a trigger on
    // `sheets` refuses the id from now on.
    statement(
      `INSERT INTO deleted_sheets (id, account_id)
       SELECT id, account_id FROM sheets
        WHERE id = ?1 AND account_id = ?2 AND sync_epoch = ?3 AND revision = ?4`,
    ),
    // Its links and its restore point go with the row.
    statement(
      `DELETE FROM sheets WHERE id = ?1 AND account_id = ?2 AND sync_epoch = ?3 AND revision = ?4 RETURNING id`,
    ),
  ]);
  if (results.at(-1)?.results.length !== 1) {
    if (await loadDocumentMeta(c.env, accountId, sheet.id)) throw preconditionFailed("sheet changed");
    throw notFound("sheet not found");
  }
  return c.json({ ok: true });
});

type AuthorizedShare = { accountId: string; sheetId: string; mode: ShareMode; publicKey: ArrayBuffer };

async function authorizeShare(c: AppContext, id: string): Promise<AuthorizedShare> {
  if (c.req.header("authorization") !== undefined) throw notFound("share not found");
  const row = await c.env.DB.prepare(
    `SELECT d.account_id AS accountId, s.sheet_id AS sheetId, s.mode, s.public_key
       FROM sheet_shares s JOIN sheets d ON s.sheet_id = d.id JOIN accounts a ON a.id = d.account_id
      WHERE s.id = ?1 AND a.status = 'active'`,
  ).bind(id).first<Omit<AuthorizedShare, "publicKey"> & { public_key: ArrayBuffer }>();
  if (!row) throw notFound("share not found");
  const publicKey = new Uint8Array(row.public_key).buffer;
  if (!await verifyShareRequest(c.req.raw, publicKey, nowMs())) throw notFound("share not found");
  return { accountId: row.accountId, sheetId: row.sheetId, mode: row.mode, publicKey };
}

routes.get("/sheets/:id/shares", async (c) => {
  const { accountId } = await resolveDocumentReader(c, "");
  const sheet = await loadDocumentMeta(c.env, accountId, c.req.param("id"));
  if (!sheet) throw notFound("sheet not found");
  const [rows, ends] = await c.env.DB.batch([
    c.env.DB.prepare("SELECT id, mode FROM sheet_shares WHERE sheet_id = ?1").bind(sheet.id),
    c.env.DB.prepare(`SELECT read_shares_ended AS "read", edit_shares_ended AS "edit" FROM sheets WHERE id = ?1`).bind(sheet.id),
  ]) as [D1Result<{ id: string; mode: ShareMode }>, D1Result<Record<ShareMode, number>>];
  if (!ends.results[0]) throw notFound("sheet not found");
  // The ids tell an owner whose answer was lost whether a link was made. They open nothing: the key is in the link.
  return c.json({ modes: rows.results.map(({ mode }) => mode), ids: rows.results.map(({ id }) => id), ended: ends.results[0] });
});

routes.get("/sheets/:id/recovery", async (c) => {
  const sheetId = c.req.param("id");
  const { accountId } = await resolveDocumentReader(c, sheetId);
  const [rows, references] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT r.*, d.sync_epoch AS current_epoch, d.revision AS current_revision
         FROM sheet_recovery r JOIN sheets d ON d.id = r.id
        WHERE r.id = ?1 AND r.account_id = ?2`,
    ).bind(sheetId, accountId),
    c.env.DB.prepare(
      `SELECT m.media_id FROM sheet_recovery_media m JOIN sheet_recovery r ON r.id = m.document_id
        WHERE r.id = ?1 AND r.account_id = ?2 ORDER BY m.media_id`,
    ).bind(sheetId, accountId),
  ]);
  const row = rows?.results[0] as (Omit<DocumentRow, "last_payload_hash32"> & {
    current_epoch: number; current_revision: number;
  }) | undefined;
  if (!row) throw notFound("sheet recovery point not found");
  return c.json({
    document: documentResponse(row, ((references?.results ?? []) as { media_id: string }[]).map(({ media_id }) => media_id)),
    currentEtag: etagFor({ id: row.id, sync_epoch: row.current_epoch, revision: row.current_revision }),
    nextRevision: row.current_revision + 1,
  });
});

routes.put("/sheets/:id/recovery", async (c) => {
  const accountId = await activeWriter(c);
  const mutation = c.req.header("x-txt-recovery-mutation");
  if (!mutation || !UUID_RE.test(mutation)) throw unprocessable("recovery mutation required");
  return applyDocumentPut(c, accountId, c.req.param("id"), c.req.raw, undefined, mutation);
});

routes.put("/sheets/:id/shares/:mode", async (c) => {
  const accountId = await activeWriter(c);
  // `replaces`: the link of this kind that the owner knows of, or null. A
  // request that arrives late must not end one that was made after it was sent.
  // `ended`: with null, how many of this kind had been ended by then. There may
  // be none again, and a late request must not undo that.
  // Pages of earlier versions do not say.
  const { id, publicKey, replaces, ended } = await readJson<{ id?: unknown; publicKey?: unknown; replaces?: unknown; ended?: unknown }>(c.req.raw, 1024);
  const mode = c.req.param("mode");
  if ((mode !== "read" && mode !== "edit") || typeof id !== "string" || !UUID_RE.test(id) || id !== id.toLowerCase()) {
    throw unprocessable("invalid share");
  }
  if (replaces !== undefined && replaces !== null && (typeof replaces !== "string" || !UUID_RE.test(replaces))) {
    throw unprocessable("invalid share to replace");
  }
  if (replaces === null && !(Number.isSafeInteger(ended) && (ended as number) >= 0)) {
    throw unprocessable("number of ended shares required");
  }
  const key = decodeBase64Url(publicKey, "publicKey", 65);
  try {
    await importSharePublicKey(key);
  } catch {
    throw unprocessable("invalid share public key");
  }
  const sheetId = c.req.param("id");
  // The same request may arrive twice. Its link is there then, and nothing is
  // done again: also not when the sheet, or what can be put back, has changed.
  // The id alone does not make it the same one.
  const isMade = async (): Promise<boolean> => await c.env.DB.prepare(
    `SELECT 1 FROM sheet_shares s JOIN sheets d ON d.id = s.sheet_id
      WHERE s.id = ?1 AND s.sheet_id = ?2 AND s.mode = ?3 AND s.public_key = ?4 AND d.account_id = ?5`,
  ).bind(id, sheetId, mode, key, accountId).first() !== null;
  if (await isMade()) return c.json({ ok: true });
  const verified = mode === "edit" ? await loadDocumentMeta(c.env, accountId, sheetId) : null;
  if (mode === "edit") {
    const etag = c.req.header("if-match");
    if (!etag) throw preconditionRequired("verified sheet ETag is required");
    if (!verified) throw notFound("sheet not found");
    if (normalizeEtag(etag) !== etagFor(verified)) throw preconditionFailed("sheet changed");
  }
  const publish = c.env.DB.prepare(
    `INSERT INTO sheet_shares (id, sheet_id, mode, public_key)
     SELECT ?1, d.id, ?4, ?5 FROM sheets d JOIN accounts a ON a.id = d.account_id
      WHERE d.id = ?2 AND a.id = ?3 AND a.status = 'active'
        AND (?6 IS NULL OR (d.revision = ?6 AND d.sync_epoch = ?7 AND NOT EXISTS (
          SELECT 1 FROM sheet_media sm JOIN media m ON m.id = sm.media_id
           WHERE sm.document_id = d.id AND (m.state <> 'ready' OR m.sheet_id IS NOT d.id)
        )))
        AND NOT EXISTS (SELECT 1 FROM sheet_shares s WHERE s.id = ?1)
        AND (?8 = 0 OR (SELECT s.id FROM sheet_shares s WHERE s.sheet_id = d.id AND s.mode = ?4) IS ?9)
        AND (?10 IS NULL OR d.${mode}_shares_ended = ?10)
     ON CONFLICT(sheet_id, mode) DO UPDATE SET id = excluded.id, public_key = excluded.public_key`,
  ).bind(id, sheetId, accountId, mode, key, verified?.revision ?? null, verified?.sync_epoch ?? null,
    replaces === undefined ? 0 : 1, replaces ?? null, replaces === null ? ended : null);
  if (verified) {
    // Each checkpoint write is gated by the same revision and the newly
    // published key. A concurrent edit invalidates the entire operation.
    const guard = `EXISTS (SELECT 1 FROM sheets d JOIN accounts a ON a.id = d.account_id
          JOIN sheet_shares s ON s.sheet_id = d.id
         WHERE d.id = ?1 AND d.account_id = ?2 AND d.revision = ?3 AND d.sync_epoch = ?4
           AND a.status = 'active' AND s.id = ?5 AND s.public_key = ?6 AND s.mode = 'edit')`;
    const params = [sheetId, accountId, verified.revision, verified.sync_epoch, id, key];
    const results = await c.env.DB.batch([
      publish,
      c.env.DB.prepare(
        `UPDATE media SET unreferenced_at = ?7
          WHERE id IN (SELECT media_id FROM sheet_recovery_media WHERE document_id = ?1)
            AND id NOT IN (SELECT media_id FROM sheet_media WHERE document_id = ?1) AND ${guard}`,
      ).bind(...params, nowMs()),
      c.env.DB.prepare(`DELETE FROM sheet_recovery WHERE id = ?1 AND ${guard}`).bind(...params),
      c.env.DB.prepare(
        `INSERT INTO sheet_recovery
         SELECT id, account_id, sync_epoch, revision, encrypted_revision, format_version, key_version,
                mutation_id, nonce, ciphertext, updated_at
           FROM sheets WHERE id = ?1 AND ${guard}`,
      ).bind(...params),
      c.env.DB.prepare(
        `INSERT INTO sheet_recovery_media
         SELECT document_id, media_id FROM sheet_media WHERE document_id = ?1 AND ${guard}`,
      ).bind(...params),
    ]);
    if (results[0]?.meta.changes !== 1 && !await isMade()) throw preconditionFailed("sheet or its links changed");
  } else if ((await publish.run()).meta.changes !== 1 && !await isMade()) {
    if (await loadDocumentMeta(c.env, accountId, sheetId)) throw preconditionFailed("links changed");
    throw notFound("sheet not found");
  }
  return c.json({ ok: true });
});

routes.delete("/sheets/:id/shares/:mode", async (c) => {
  const accountId = await activeWriter(c);
  // `link`: the one the owner turns off. A request that arrives late must not
  // end one that was made after it was sent. Pages of earlier versions do not say.
  const link = c.req.query("link");
  if (link !== undefined && !UUID_RE.test(link)) throw unprocessable("invalid share");
  const owned = "mode = ?3 AND sheet_id IN (SELECT id FROM sheets WHERE id = ?1 AND account_id = ?2)";
  const params = [c.req.param("id"), accountId, c.req.param("mode")];
  await c.env.DB.prepare(`DELETE FROM sheet_shares WHERE ${owned} AND (?4 IS NULL OR id = ?4)`)
    .bind(...params, link ?? null).run();
  if (link !== undefined && await c.env.DB.prepare(`SELECT 1 FROM sheet_shares WHERE ${owned}`).bind(...params).first()) {
    throw preconditionFailed("links changed");
  }
  return c.json({ ok: true });
});

routes.get("/shared-sheets/:id", async (c) => {
  const share = await authorizeShare(c, c.req.param("id"));
  return getDocument(c, share.sheetId, share);
});

routes.put("/shared-sheets/:id", async (c) => {
  const id = c.req.param("id");
  const share = await authorizeShare(c, id);
  if (share.mode !== "edit") throw scopeRequired();
  assertWriteRequestAllowed(c.req.raw, "cookie", c.env);
  const bytes = await readBoundedBody(c.req.raw, MAX_CIPHERTEXT_BYTES);
  if (await shareBodyDigest(bytes) !== c.req.header("x-txt-share-body")) throw scopeRequired();
  const signed = new Request(c.req.url, { method: "PUT", body: bytes, headers: c.req.raw.headers });
  return applyDocumentPut(c, share.accountId, share.sheetId, signed, { id, publicKey: share.publicKey });
});

routes.on(["GET", "HEAD"], "/shared-sheets/:id/media/:mediaId", async (c) => {
  const share = await authorizeShare(c, c.req.param("id"));
  const media = await c.env.DB.prepare(
    `SELECT m.* FROM media m JOIN sheet_media r ON r.media_id = m.id AND r.document_id = m.sheet_id
      WHERE m.id = ?1 AND m.sheet_id = ?2 AND m.account_id = ?3 AND m.state = 'ready'`,
  ).bind(c.req.param("mediaId"), share.sheetId, share.accountId).first<Parameters<typeof serveCipher>[1]["media"]>();
  if (!media) throw notFound("media not found");
  return serveCipher(c.env, { media, request: c.req.raw });
});

export const documentRoutes = routes;
