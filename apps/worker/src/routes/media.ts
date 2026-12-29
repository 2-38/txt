/**
 * Media routes (spec §11, §12.2).
 *
 * Uploads reserve capacity, accept ciphertext parts, and complete to `ready`.
 * Delivery (`GET/HEAD /media/:id/cipher`) serves only ready objects currently
 * referenced by the owner's document, always with correct Range semantics.
 */

import { Hono } from "hono";

import type { AppBindings } from "../context.ts";
import { requireAuth } from "../context.ts";
import { assertWriteRequestAllowed } from "../auth/sessions.ts";
import { conflict, notFound, payloadTooLarge, preconditionFailed } from "../errors.ts";
import { nowMs } from "../util.ts";
import { normalizeEtag } from "../document/store.ts";
import {
  acceptPart,
  cancelUpload,
  completeUpload,
  loadParts,
  loadUpload,
  NORMAL_PART_BYTES,
  serveCipher,
  startUpload,
} from "../media/store.ts";

const routes = new Hono<AppBindings>();

async function activeDocumentId(c: Parameters<typeof requireAuth>[0]): Promise<string> {
  const auth = await requireAuth(c);
  if (auth.scope !== "active") throw conflict("active session required");
  const row = await c.env.DB.prepare(`SELECT id FROM documents WHERE account_id = ?1`)
    .bind(auth.accountId)
    .first<{ id: string }>();
  if (!row) throw notFound("document not found");
  return row.id;
}

/** POST /api/v1/media/uploads — reserve capacity and start a multipart upload. */
routes.post("/uploads", async (c) => {
  const auth = await requireAuth(c);
  assertWriteRequestAllowed(c.req.raw, auth.via, c.env);
  const documentId = await activeDocumentId(c);
  const sheetId = c.req.query("sheet");
  let isDeleted = false;
  if (sheetId !== undefined) {
    const sheet = await c.env.DB.prepare("SELECT id FROM sheets WHERE id = ?1 AND account_id = ?2")
      .bind(sheetId, auth.accountId).first();
    if (!sheet) {
      // The start of an upload may have gone unanswered before its sheet was
      // deleted. Asked for again it is found, so that it can be cancelled.
      isDeleted = await c.env.DB.prepare("SELECT 1 FROM deleted_sheets WHERE id = ?1 AND account_id = ?2")
        .bind(sheetId, auth.accountId).first() !== null;
      if (!isDeleted) throw notFound("sheet not found");
    }
  }
  const { media, partCount, replayed } = await startUpload(c.env, {
    request: c.req.raw,
    accountId: auth.accountId,
    documentId,
    sheetId,
    isDeleted,
    now: nowMs(),
  });
  return c.json(
    {
      mediaId: media.id,
      state: media.state,
      partCount,
      partBytes: NORMAL_PART_BYTES,
      cipherBytes: media.cipher_bytes,
      replayed,
      // It belongs to no sheet any more: a page that misses its own here gives the upload up.
      ...(sheetId === undefined || isDeleted ? {} : { sheetId }),
    },
    replayed ? 200 : 201,
  );
});

/** GET /api/v1/media/uploads/:id — upload state plus accepted parts. */
routes.get("/uploads/:id", async (c) => {
  const auth = await requireAuth(c);
  const media = await loadUpload(c.env, c.req.param("id"), auth.accountId);
  const parts = await loadParts(c.env, media.id);
  return c.json({
    mediaId: media.id,
    state: media.state,
    cipherBytes: media.cipher_bytes,
    partCount: Math.ceil(media.cipher_bytes / NORMAL_PART_BYTES),
    acceptedParts: parts
      .filter((part) => part.state === "accepted")
      .map((part) => ({ partNumber: part.part_number, bytes: part.bytes })),
  });
});

/** Read at most one ciphertext part; neither absent nor forged length headers are trusted. */
async function readPartBody(request: Request): Promise<ArrayBuffer> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > NORMAL_PART_BYTES) {
    throw payloadTooLarge("part body exceeds the maximum part size");
  }
  if (!request.body) return new ArrayBuffer(0);

  const reader = request.body.getReader();
  const bytes = new Uint8Array(NORMAL_PART_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > NORMAL_PART_BYTES - length) {
        await reader.cancel().catch(() => undefined);
        throw payloadTooLarge("part body exceeds the maximum part size");
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return length === NORMAL_PART_BYTES ? bytes.buffer : bytes.buffer.slice(0, length);
}

/** PUT /api/v1/media/uploads/:id/parts/:partNumber — one ciphertext part. */
routes.put("/uploads/:id/parts/:partNumber", async (c) => {
  const auth = await requireAuth(c);
  assertWriteRequestAllowed(c.req.raw, auth.via, c.env);
  const media = await loadUpload(c.env, c.req.param("id"), auth.accountId);
  const partNumberRaw = c.req.param("partNumber");
  const partNumber = /^[1-9]\d*$/.test(partNumberRaw) ? Number(partNumberRaw) : Number.NaN;
  if (!Number.isSafeInteger(partNumber) || partNumber < 1) {
    return c.json({ error: { code: "BAD_REQUEST", message: "invalid part number" } }, 400);
  }
  const body = await readPartBody(c.req.raw);
  const part = await acceptPart(c.env, { media, partNumber, body, now: nowMs() });
  return c.json({
    partNumber: part.part_number,
    bytes: part.bytes,
    state: part.state,
  });
});

/** POST /api/v1/media/uploads/:id/complete — verify all parts and go ready. */
routes.post("/uploads/:id/complete", async (c) => {
  const auth = await requireAuth(c);
  assertWriteRequestAllowed(c.req.raw, auth.via, c.env);
  const media = await loadUpload(c.env, c.req.param("id"), auth.accountId);
  const updated = await completeUpload(c.env, { media, now: nowMs() });
  return c.json({
    mediaId: updated.id,
    state: updated.state,
    cipherBytes: updated.cipher_bytes,
  });
});

/** DELETE /api/v1/media/uploads/:id — cancels an unfinished transfer. */
routes.delete("/uploads/:id", async (c) => {
  const auth = await requireAuth(c);
  assertWriteRequestAllowed(c.req.raw, auth.via, c.env);
  const media = await loadUpload(c.env, c.req.param("id"), auth.accountId);
  const { released } = await cancelUpload(c.env, { media, now: nowMs() });
  return c.json({ ok: true, released });
});

/**
 * GET/HEAD /api/v1/media/:id/cipher — ciphertext with Range support.
 * Only ready objects referenced by the caller's live document or any of their
 * read-only archives are served.
 */
routes.on(["GET", "HEAD"], "/:id/cipher", async (c) => {
  const auth = await requireAuth(c);
  if (auth.scope !== "active") throw notFound("media not found");

  const row = await c.env.DB.prepare(
    `SELECT m.*, d.id AS doc_id FROM media m
       JOIN documents d ON d.id = m.document_id
      WHERE m.id = ?1 AND d.account_id = ?2 AND m.state = 'ready'
        AND (EXISTS (SELECT 1 FROM document_media dm
                      WHERE dm.document_id = d.id AND dm.media_id = m.id)
          OR EXISTS (SELECT 1 FROM sheet_media sm
                      WHERE sm.document_id = m.sheet_id AND sm.media_id = m.id)
          OR EXISTS (SELECT 1 FROM archive_media am
                      WHERE am.document_id = d.id AND am.media_id = m.id))`,
  )
    .bind(c.req.param("id"), auth.accountId)
    .first<Parameters<typeof serveCipher>[1]["media"]>();
  if (!row) throw notFound("media not found");

  const ifMatch = c.req.header("if-match");
  if (ifMatch && normalizeEtag(ifMatch) !== `"m-${row.id}"`) {
    throw preconditionFailed("stale media ETag");
  }

  return serveCipher(c.env, { media: row, request: c.req.raw });
});

export const mediaRoutes = routes;
