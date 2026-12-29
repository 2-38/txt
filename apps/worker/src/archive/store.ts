/**
 * Read-only archive storage (spec §6.3, §11.5, §11.8, §12.1, §12.2).
 *
 * Freezing the current sheet into a read-only backup and resetting the live
 * sheet to blank happen in a single atomic D1 batch:
 * - `documents` increments both `sync_epoch` (+1) and `revision` (+1) while
 *   keeping `documentId` unchanged so existing encrypted media chunks remain
 *   decryptable zero-copy without re-encryption or R2 copies.
 * - Every subsequent batch statement is guarded by the CAS having applied.
 * - Live media is unified across `document_media` OR `archive_media`.
 * - No PUT/PATCH exists: archives are strictly immutable once created.
 */

import {
  MAX_ARCHIVE_BODY_CIPHERTEXT_BYTES,
  MAX_ARCHIVE_META_CIPHERTEXT_BYTES,
  MAX_ARCHIVES_PER_ACCOUNT,
  MAX_ARCHIVE_TOTAL_BODY_BYTES,
} from "../../../../packages/protocol/src/archive.ts";
import { TAG_BYTES } from "../../../../packages/protocol/src/crypto.ts";
import { MAX_MEDIA } from "../../../../packages/protocol/src/document.ts";
import { encode, uuidToBytes } from "../../../../packages/protocol/src/encode.ts";
import type { Env } from "../types.ts";
import {
  badRequest,
  conflict,
  notFound,
  payloadTooLarge,
  preconditionFailed,
  unprocessable,
} from "../errors.ts";
import { readJson, requireInt, requireString, sha256 } from "../util.ts";
import {
  decodeBase64Url,
  encodeBase64Url,
  etagFor,
  loadDocument,
  normalizeEtag,
} from "../document/store.ts";
import type { DocumentRow } from "../document/store.ts";
import { derivePayloadHash } from "../document/payload-hash.ts";

const MAX_ARCHIVE_REQUEST_BYTES = 2_097_152; // 2MiB JSON request budget
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export interface ArchiveSummaryRow {
  id: string;
  account_id: string;
  document_id: string;
  source_sync_epoch: number;
  source_revision: number;
  format_version: number;
  key_version: number;
  meta_nonce: ArrayBuffer;
  meta_ciphertext: ArrayBuffer;
  body_bytes: number;
  created_at: number;
}

export interface ArchiveFullRow extends ArchiveSummaryRow {
  body_nonce: ArrayBuffer;
  body_ciphertext: ArrayBuffer;
  payload_hash32: ArrayBuffer;
}

export interface ArchiveSummaryDto {
  archiveId: string;
  documentId: string;
  sourceSyncEpoch: number;
  sourceRevision: number;
  formatVersion: number;
  keyVersion: number;
  metaNonce: string;
  metaCiphertext: string;
  bodyBytes: number;
  createdAt: number;
}

export interface ArchiveDetailDto extends ArchiveSummaryDto {
  accountId: string;
  bodyNonce: string;
  bodyCiphertext: string;
  referencedMediaIds: string[];
}

export interface ArchiveCreateInput {
  archiveId: string;
  formatVersion: number;
  keyVersion: number;
  sourceRevision: number;
  metaNonce: ArrayBuffer;
  metaCiphertext: ArrayBuffer;
  bodyNonce: ArrayBuffer;
  bodyCiphertext: ArrayBuffer;
  referencedMediaIds: string[];
  nextDocument: {
    mutationId: string;
    encryptedRevision: number;
    nonce: ArrayBuffer;
    ciphertext: ArrayBuffer;
  };
}

export interface ParsedArchiveCreate {
  input: ArchiveCreateInput;
  payloadHash: ArrayBuffer;
  nextDocPayloadHash: ArrayBuffer;
}

export function archiveEtagFor(archiveId: string): string {
  return `"a-${archiveId}"`;
}

export function isValidUuid(id: string): boolean {
  return UUID_RE.test(id);
}

function toSummaryDto(row: ArchiveSummaryRow): ArchiveSummaryDto {
  return {
    archiveId: row.id,
    documentId: row.document_id,
    sourceSyncEpoch: row.source_sync_epoch,
    sourceRevision: row.source_revision,
    formatVersion: row.format_version,
    keyVersion: row.key_version,
    metaNonce: encodeBase64Url(row.meta_nonce),
    metaCiphertext: encodeBase64Url(row.meta_ciphertext),
    bodyBytes: row.body_bytes,
    createdAt: row.created_at,
  };
}

function arrayBufferEqual(a: ArrayBuffer | Uint8Array, b: ArrayBuffer | Uint8Array): boolean {
  const left = a instanceof Uint8Array ? a : new Uint8Array(a);
  const right = b instanceof Uint8Array ? b : new Uint8Array(b);
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) diff |= (left[i] as number) ^ (right[i] as number);
  return diff === 0;
}

/** Deterministic payload hash for POST /api/v1/archives idempotency. */
async function deriveArchivePayloadHash(
  accountId: string,
  documentId: string,
  input: ArchiveCreateInput,
): Promise<ArrayBuffer> {
  const referenceBytes = encode(...input.referencedMediaIds.map((id) => uuidToBytes(id)));
  const material = encode(
    "txt/v1/archive-payload",
    uuidToBytes(accountId),
    uuidToBytes(documentId),
    uuidToBytes(input.archiveId),
    input.formatVersion,
    input.keyVersion,
    input.sourceRevision,
    new Uint8Array(input.metaNonce),
    new Uint8Array(input.metaCiphertext),
    new Uint8Array(input.bodyNonce),
    new Uint8Array(input.bodyCiphertext),
    referenceBytes,
    uuidToBytes(input.nextDocument.mutationId),
    input.nextDocument.encryptedRevision,
    new Uint8Array(input.nextDocument.nonce),
    new Uint8Array(input.nextDocument.ciphertext),
  );
  const digest = await sha256(material);
  return digest.buffer as ArrayBuffer;
}

/** Parses and validates a POST /api/v1/archives request body. */
export async function parseArchiveCreate(
  request: Request,
  accountId: string,
  documentId: string,
): Promise<ParsedArchiveCreate> {
  const body = await readJson<Record<string, unknown>>(request, MAX_ARCHIVE_REQUEST_BYTES);
  const archiveId = requireString(body.archiveId, "archiveId", 64);
  if (!UUID_RE.test(archiveId)) {
    throw unprocessable("archiveId must be a UUID");
  }
  const formatVersion = requireInt(body.formatVersion, "formatVersion", 255);
  const keyVersion = requireInt(body.keyVersion, "keyVersion", 255);
  const sourceRevision = requireInt(body.sourceRevision, "sourceRevision");

  const metaNonce = decodeBase64Url(body.metaNonce, "metaNonce", 12);
  const metaCiphertext = decodeBase64Url(body.metaCiphertext, "metaCiphertext");
  if (metaCiphertext.byteLength <= TAG_BYTES) {
    throw unprocessable("metaCiphertext must not be empty");
  }
  if (metaCiphertext.byteLength > MAX_ARCHIVE_META_CIPHERTEXT_BYTES) {
    throw payloadTooLarge("metaCiphertext exceeds maximum size");
  }

  const bodyNonce = decodeBase64Url(body.bodyNonce, "bodyNonce", 12);
  const bodyCiphertext = decodeBase64Url(body.bodyCiphertext, "bodyCiphertext");
  if (bodyCiphertext.byteLength <= TAG_BYTES) {
    throw unprocessable("bodyCiphertext must not be empty");
  }
  if (bodyCiphertext.byteLength > MAX_ARCHIVE_BODY_CIPHERTEXT_BYTES) {
    throw payloadTooLarge("bodyCiphertext exceeds maximum size");
  }

  const referencedRaw = body.referencedMediaIds;
  if (!Array.isArray(referencedRaw)) {
    throw unprocessable("referencedMediaIds must be an array");
  }
  if (referencedRaw.length > MAX_MEDIA) {
    throw unprocessable("referencedMediaIds has too many entries");
  }
  const referencedMediaIds: string[] = [];
  for (const value of referencedRaw) {
    if (typeof value !== "string" || !UUID_RE.test(value)) {
      throw unprocessable("referencedMediaIds contains an invalid id");
    }
    referencedMediaIds.push(value);
  }
  const sorted = [...referencedMediaIds].sort();
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1]) {
      throw unprocessable("referencedMediaIds must not contain duplicates");
    }
  }
  if (referencedMediaIds.join("\0") !== sorted.join("\0")) {
    throw unprocessable("referencedMediaIds must be sorted");
  }

  const nextRaw = body.nextDocument;
  if (typeof nextRaw !== "object" || nextRaw === null || Array.isArray(nextRaw)) {
    throw badRequest("field nextDocument must be an object");
  }
  const nextObj = nextRaw as Record<string, unknown>;
  const nextMutationId = requireString(nextObj.mutationId, "nextDocument.mutationId", 64);
  if (!UUID_RE.test(nextMutationId)) {
    throw unprocessable("nextDocument.mutationId must be a UUID");
  }
  const nextEncryptedRevision = requireInt(
    nextObj.encryptedRevision,
    "nextDocument.encryptedRevision",
  );
  const nextNonce = decodeBase64Url(nextObj.nonce, "nextDocument.nonce", 12);
  const nextCiphertext = decodeBase64Url(nextObj.ciphertext, "nextDocument.ciphertext");
  if (nextCiphertext.byteLength <= TAG_BYTES) {
    throw unprocessable("nextDocument.ciphertext must not be empty");
  }
  if (nextCiphertext.byteLength > MAX_ARCHIVE_BODY_CIPHERTEXT_BYTES) {
    throw payloadTooLarge("nextDocument.ciphertext exceeds maximum size");
  }

  const input: ArchiveCreateInput = {
    archiveId,
    formatVersion,
    keyVersion,
    sourceRevision,
    metaNonce,
    metaCiphertext,
    bodyNonce,
    bodyCiphertext,
    referencedMediaIds,
    nextDocument: {
      mutationId: nextMutationId,
      encryptedRevision: nextEncryptedRevision,
      nonce: nextNonce,
      ciphertext: nextCiphertext,
    },
  };

  const payloadHash = await deriveArchivePayloadHash(accountId, documentId, input);
  const nextDocPayloadHash = await derivePayloadHash({
    accountId,
    documentId,
    update: {
      mutationId: nextMutationId,
      formatVersion,
      keyVersion,
      encryptedRevision: nextEncryptedRevision,
      nonce: nextNonce,
      ciphertext: nextCiphertext,
      referencedMediaIds: [],
    },
  });

  return { input, payloadHash, nextDocPayloadHash };
}

export interface ArchiveCreateResult {
  replayed: boolean;
  archive: ArchiveSummaryDto;
  document: {
    etag: string;
    syncEpoch: number;
    revision: number;
    mutationId: string;
    updatedAt: number;
  };
}

/**
 * Atomically freezes the current sheet into `document_archives` + `archive_media`
 * and resets `documents` to the new blank document (`sync_epoch + 1`, `revision + 1`).
 */
export async function createArchiveAndReset(
  env: Env,
  options: {
    accountId: string;
    row: DocumentRow;
    ifMatch: string;
    parsed: ParsedArchiveCreate;
    now: number;
  },
): Promise<ArchiveCreateResult> {
  const { accountId, row, parsed, now } = options;
  const { input, payloadHash, nextDocPayloadHash } = parsed;
  const normalizedIfMatch = normalizeEtag(options.ifMatch);

  // 1. Idempotency check BEFORE stale-ETag rejection: a network-dropped retry
  //    carries the pre-reset If-Match after the live document already moved.
  const existing = await env.DB.prepare(
    `SELECT id, account_id, document_id, source_sync_epoch, source_revision,
            format_version, key_version, meta_nonce, meta_ciphertext,
            body_bytes, payload_hash32, created_at
       FROM document_archives WHERE id = ?1`,
  )
    .bind(input.archiveId)
    .first<ArchiveSummaryRow & { payload_hash32: ArrayBuffer }>();

  if (existing) {
    if (existing.account_id !== accountId) {
      throw conflict("archiveId is already in use", "ARCHIVE_CONFLICT");
    }
    if (!arrayBufferEqual(payloadHash, existing.payload_hash32)) {
      throw conflict("archiveId reused with a different payload", "ARCHIVE_CONFLICT");
    }
    const sourceEtag = etagFor({
      id: existing.document_id,
      sync_epoch: existing.source_sync_epoch,
      revision: existing.source_revision,
    });
    const currentEtag = etagFor(row);
    if (normalizedIfMatch !== sourceEtag && normalizedIfMatch !== currentEtag) {
      throw preconditionFailed("stale ETag");
    }
    return {
      replayed: true,
      archive: toSummaryDto(existing),
      document: {
        etag: currentEtag,
        syncEpoch: row.sync_epoch,
        revision: row.revision,
        mutationId: row.mutation_id,
        updatedAt: row.updated_at,
      },
    };
  }

  // 2. Preconditions and format checks.
  if (normalizedIfMatch !== etagFor(row)) {
    throw preconditionFailed("stale ETag");
  }
  if (input.formatVersion !== row.format_version || input.keyVersion !== row.key_version) {
    throw unprocessable("formatVersion/keyVersion do not match the stored document");
  }
  if (input.sourceRevision !== row.revision || input.sourceRevision !== row.encrypted_revision) {
    throw preconditionFailed("sourceRevision does not match the current revision");
  }
  if (input.nextDocument.encryptedRevision !== row.revision + 1) {
    throw preconditionFailed("encryptedRevision must equal the current revision + 1");
  }
  if (input.nextDocument.mutationId === row.mutation_id) {
    throw conflict("mutationId reused with a different payload", "MUTATION_CONFLICT");
  }

  const bodyBytes = input.bodyCiphertext.byteLength;
  const refCount = input.referencedMediaIds.length;
  const idsJson = JSON.stringify(input.referencedMediaIds);

  // Diagnostic pre-checks for clear error codes; atomicity is enforced in the
  // CAS statement below.
  const stats = await env.DB.prepare(
    `SELECT COUNT(*) AS count, COALESCE(SUM(body_bytes), 0) AS total_bytes
       FROM document_archives WHERE account_id = ?1`,
  )
    .bind(accountId)
    .first<{ count: number; total_bytes: number }>();
  if ((stats?.count ?? 0) >= MAX_ARCHIVES_PER_ACCOUNT) {
    throw payloadTooLarge("maximum archive count reached");
  }
  if ((stats?.total_bytes ?? 0) + bodyBytes > MAX_ARCHIVE_TOTAL_BODY_BYTES) {
    throw payloadTooLarge("archive storage limit exceeded");
  }

  if (refCount > 0) {
    const pre = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM json_each(?1) j
         JOIN media m ON m.id = j.value
        WHERE m.document_id = ?2 AND m.sheet_id IS NULL AND m.account_id = ?3 AND m.state = 'ready'
          AND NOT EXISTS (SELECT 1 FROM deleted_sheet_media WHERE media_id = m.id)`,
    )
      .bind(idsJson, row.id, accountId)
      .first<{ n: number }>();
    if ((pre?.n ?? 0) !== refCount) {
      throw unprocessable("referencedMediaIds contains media that is not ready or not owned");
    }
  }

  // 3. Single atomic D1 transaction: CAS-update documents first, then guard
  //    every following statement by BOTH the CAS post-state AND this archive's
  //    unique (document_id, source_sync_epoch, source_revision) + payload_hash32
  //    so a raced request whose UPDATE matched 0 rows can never insert a second
  //    archive or mutate media references.
  const nextSyncEpoch = row.sync_epoch + 1;
  const nextRevision = row.revision + 1;
  const casGuard = `EXISTS (SELECT 1 FROM documents d
     WHERE d.id = ?1 AND d.sync_epoch = ?2 AND d.revision = ?3 AND d.mutation_id = ?4)`;
  const archiveOwnedGuard = `EXISTS (SELECT 1 FROM document_archives a
     WHERE a.id = ?5 AND a.account_id = ?6 AND a.document_id = ?1
       AND a.source_sync_epoch = ?7 AND a.source_revision = ?8
       AND a.payload_hash32 = ?9)`;

  const statements: D1PreparedStatement[] = [];
  statements.push(
    env.DB.prepare(
      `UPDATE documents
          SET sync_epoch = ?6, revision = ?7, encrypted_revision = ?8, mutation_id = ?9,
              nonce = ?10, ciphertext = ?11, last_payload_hash32 = ?12, updated_at = ?13
        WHERE id = ?1 AND account_id = ?2 AND sync_epoch = ?3 AND revision = ?4 AND mutation_id = ?5
          AND NOT EXISTS (SELECT 1 FROM document_archives WHERE id = ?14)
          AND NOT EXISTS (SELECT 1 FROM document_archives
                           WHERE document_id = ?1 AND source_sync_epoch = ?3 AND source_revision = ?4)
          AND (SELECT COUNT(*) FROM document_archives WHERE account_id = ?2) < ?15
          AND (SELECT COALESCE(SUM(body_bytes), 0) FROM document_archives WHERE account_id = ?2) + ?16 <= ?17
          AND (?18 = 0 OR (SELECT COUNT(*) FROM json_each(?19) j
                             JOIN media m ON m.id = j.value
                            WHERE m.document_id = ?1 AND m.sheet_id IS NULL AND m.account_id = ?2
                              AND m.state = 'ready') = ?18)`,
    ).bind(
      row.id,
      accountId,
      row.sync_epoch,
      row.revision,
      row.mutation_id,
      nextSyncEpoch,
      nextRevision,
      input.nextDocument.encryptedRevision,
      input.nextDocument.mutationId,
      input.nextDocument.nonce,
      input.nextDocument.ciphertext,
      nextDocPayloadHash,
      now,
      input.archiveId,
      MAX_ARCHIVES_PER_ACCOUNT,
      bodyBytes,
      MAX_ARCHIVE_TOTAL_BODY_BYTES,
      refCount,
      idsJson,
    ),
  );

  statements.push(
    env.DB.prepare(
      `INSERT INTO document_archives
         (id, account_id, document_id, source_sync_epoch, source_revision,
          format_version, key_version, meta_nonce, meta_ciphertext,
          body_nonce, body_ciphertext, body_bytes, payload_hash32, created_at)
       SELECT ?5, ?6, ?1, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17
        WHERE ${casGuard}
          AND NOT EXISTS (SELECT 1 FROM document_archives WHERE id = ?5)
          AND NOT EXISTS (SELECT 1 FROM document_archives
                           WHERE document_id = ?1 AND source_sync_epoch = ?7 AND source_revision = ?8)`,
    ).bind(
      row.id,
      nextSyncEpoch,
      nextRevision,
      input.nextDocument.mutationId,
      input.archiveId,
      accountId,
      row.sync_epoch,
      row.revision,
      input.formatVersion,
      input.keyVersion,
      input.metaNonce,
      input.metaCiphertext,
      input.bodyNonce,
      input.bodyCiphertext,
      bodyBytes,
      payloadHash,
      now,
    ),
  );

  if (refCount > 0) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO archive_media (archive_id, document_id, media_id)
         SELECT ?5, ?1, j.value FROM json_each(?10) j
          WHERE ${casGuard}
            AND ${archiveOwnedGuard}
            AND EXISTS (SELECT 1 FROM media m
                         WHERE m.id = j.value AND m.document_id = ?1 AND m.sheet_id IS NULL
                           AND m.account_id = ?6 AND m.state = 'ready')`,
      ).bind(
        row.id,
        nextSyncEpoch,
        nextRevision,
        input.nextDocument.mutationId,
        input.archiveId,
        accountId,
        row.sync_epoch,
        row.revision,
        payloadHash,
        idsJson,
      ),
    );
  }

  statements.push(
    env.DB.prepare(
      `DELETE FROM document_media
        WHERE document_id = ?1 AND ${casGuard} AND ${archiveOwnedGuard}`,
    ).bind(
      row.id,
      nextSyncEpoch,
      nextRevision,
      input.nextDocument.mutationId,
      input.archiveId,
      accountId,
      row.sync_epoch,
      row.revision,
      payloadHash,
    ),
  );

  statements.push(
    env.DB.prepare(
      `UPDATE media SET unreferenced_at = COALESCE(unreferenced_at, ?10)
        WHERE document_id = ?1 AND sheet_id IS NULL AND state = 'ready' AND ${casGuard} AND ${archiveOwnedGuard}
          AND id NOT IN (SELECT media_id FROM document_media WHERE document_id = ?1)
          AND id NOT IN (SELECT media_id FROM archive_media WHERE document_id = ?1)`,
    ).bind(
      row.id,
      nextSyncEpoch,
      nextRevision,
      input.nextDocument.mutationId,
      input.archiveId,
      accountId,
      row.sync_epoch,
      row.revision,
      payloadHash,
      now,
    ),
  );

  statements.push(
    env.DB.prepare(
      `UPDATE media SET unreferenced_at = NULL
        WHERE document_id = ?1 AND sheet_id IS NULL AND ${casGuard} AND ${archiveOwnedGuard}
          AND (id IN (SELECT media_id FROM document_media WHERE document_id = ?1)
            OR id IN (SELECT media_id FROM archive_media WHERE document_id = ?1))`,
    ).bind(
      row.id,
      nextSyncEpoch,
      nextRevision,
      input.nextDocument.mutationId,
      input.archiveId,
      accountId,
      row.sync_epoch,
      row.revision,
      payloadHash,
    ),
  );

  const results = await env.DB.batch(statements);
  const casChanges = results[0]?.meta.changes ?? 0;
  if (casChanges !== 1) {
    // Disambiguate why the atomic CAS declined to update.
    const raced = await env.DB.prepare(
      `SELECT id, account_id, document_id, source_sync_epoch, source_revision,
              format_version, key_version, meta_nonce, meta_ciphertext,
              body_bytes, payload_hash32, created_at
         FROM document_archives WHERE id = ?1`,
    )
      .bind(input.archiveId)
      .first<ArchiveSummaryRow & { payload_hash32: ArrayBuffer }>();
    if (raced) {
      if (raced.account_id === accountId && arrayBufferEqual(payloadHash, raced.payload_hash32)) {
        const latest = await loadDocument(env, accountId);
        if (latest) {
          return {
            replayed: true,
            archive: toSummaryDto(raced),
            document: {
              etag: etagFor(latest),
              syncEpoch: latest.sync_epoch,
              revision: latest.revision,
              mutationId: latest.mutation_id,
              updatedAt: latest.updated_at,
            },
          };
        }
      }
      throw conflict("archiveId is already in use", "ARCHIVE_CONFLICT");
    }

    const latestStats = await env.DB.prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(body_bytes), 0) AS total_bytes
         FROM document_archives WHERE account_id = ?1`,
    )
      .bind(accountId)
      .first<{ count: number; total_bytes: number }>();
    if ((latestStats?.count ?? 0) >= MAX_ARCHIVES_PER_ACCOUNT) {
      throw payloadTooLarge("maximum archive count reached");
    }
    if ((latestStats?.total_bytes ?? 0) + bodyBytes > MAX_ARCHIVE_TOTAL_BODY_BYTES) {
      throw payloadTooLarge("archive storage limit exceeded");
    }

    if (refCount > 0) {
      const readyNow = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM json_each(?1) j
           JOIN media m ON m.id = j.value
          WHERE m.document_id = ?2 AND m.sheet_id IS NULL AND m.account_id = ?3 AND m.state = 'ready'`,
      )
        .bind(idsJson, row.id, accountId)
        .first<{ n: number }>();
      if ((readyNow?.n ?? 0) !== refCount) {
        throw unprocessable("referencedMediaIds contains media that is not ready or not owned");
      }
    }

    throw preconditionFailed("document changed while archiving");
  }

  const nextEtag = etagFor({ id: row.id, sync_epoch: nextSyncEpoch, revision: nextRevision });
  return {
    replayed: false,
    archive: {
      archiveId: input.archiveId,
      documentId: row.id,
      sourceSyncEpoch: row.sync_epoch,
      sourceRevision: row.revision,
      formatVersion: input.formatVersion,
      keyVersion: input.keyVersion,
      metaNonce: encodeBase64Url(input.metaNonce),
      metaCiphertext: encodeBase64Url(input.metaCiphertext),
      bodyBytes,
      createdAt: now,
    },
    document: {
      etag: nextEtag,
      syncEpoch: nextSyncEpoch,
      revision: nextRevision,
      mutationId: input.nextDocument.mutationId,
      updatedAt: now,
    },
  };
}

/** Lists archive lightweight metadata (no body ciphertext) and storage usage. */
export async function listArchives(
  env: Env,
  accountId: string,
): Promise<{
  archives: ArchiveSummaryDto[];
  storage: { usedBytes: number; reservedBytes: number; limitBytes: number };
  limits: { maxArchives: number; maxTotalBodyBytes: number; totalBodyBytes: number };
}> {
  const [rows, usage] = await Promise.all([
    env.DB.prepare(
      `SELECT id, account_id, document_id, source_sync_epoch, source_revision,
              format_version, key_version, meta_nonce, meta_ciphertext,
              body_bytes, created_at
         FROM document_archives
        WHERE account_id = ?1
        ORDER BY created_at DESC, id DESC`,
    )
      .bind(accountId)
      .all<ArchiveSummaryRow>(),
    env.DB.prepare(
      `SELECT used_bytes, reserved_bytes, limit_bytes
         FROM storage_usage WHERE account_id = ?1`,
    )
      .bind(accountId)
      .first<{ used_bytes: number; reserved_bytes: number; limit_bytes: number }>(),
  ]);

  const list = (rows.results ?? []).map(toSummaryDto);
  const totalBodyBytes = list.reduce((sum, item) => sum + item.bodyBytes, 0);
  const defaultLimit = Number(env.ACCOUNT_LIMIT_BYTES) || 10_737_418_240;

  return {
    archives: list,
    storage: {
      usedBytes: usage?.used_bytes ?? 0,
      reservedBytes: usage?.reserved_bytes ?? 0,
      limitBytes: usage?.limit_bytes ?? defaultLimit,
    },
    limits: {
      maxArchives: MAX_ARCHIVES_PER_ACCOUNT,
      maxTotalBodyBytes: MAX_ARCHIVE_TOTAL_BODY_BYTES,
      totalBodyBytes,
    },
  };
}

/** Checks existence of an archive for conditional GET (304) without loading blobs. */
export async function archiveExistsForAccount(
  env: Env,
  accountId: string,
  archiveId: string,
): Promise<boolean> {
  if (!UUID_RE.test(archiveId)) return false;
  const row = await env.DB.prepare(
    `SELECT 1 FROM document_archives WHERE id = ?1 AND account_id = ?2`,
  )
    .bind(archiveId, accountId)
    .first();
  return row !== null;
}

/** Loads one complete archive record with its referenced media IDs. */
export async function getArchiveDetail(
  env: Env,
  accountId: string,
  archiveId: string,
): Promise<ArchiveDetailDto> {
  if (!UUID_RE.test(archiveId)) throw notFound("archive not found");
  const row = await env.DB.prepare(
    `SELECT id, account_id, document_id, source_sync_epoch, source_revision,
            format_version, key_version, meta_nonce, meta_ciphertext,
            body_nonce, body_ciphertext, body_bytes, payload_hash32, created_at
       FROM document_archives
      WHERE id = ?1 AND account_id = ?2`,
  )
    .bind(archiveId, accountId)
    .first<ArchiveFullRow>();
  if (!row) throw notFound("archive not found");

  const refs = await env.DB.prepare(
    `SELECT media_id FROM archive_media WHERE archive_id = ?1 ORDER BY media_id`,
  )
    .bind(row.id)
    .all<{ media_id: string }>();

  return {
    ...toSummaryDto(row),
    accountId: row.account_id,
    bodyNonce: encodeBase64Url(row.body_nonce),
    bodyCiphertext: encodeBase64Url(row.body_ciphertext),
    referencedMediaIds: (refs.results ?? []).map((entry) => entry.media_id),
  };
}

/**
 * Deletes an archive and marks any media no longer referenced by either
 * `document_media` or any remaining `archive_media` as unreferenced (for 24h GC).
 */
export async function deleteArchive(
  env: Env,
  options: { accountId: string; archiveId: string; now: number },
): Promise<void> {
  if (!UUID_RE.test(options.archiveId)) throw notFound("archive not found");
  const target = await env.DB.prepare(
    `SELECT id, document_id FROM document_archives WHERE id = ?1 AND account_id = ?2`,
  )
    .bind(options.archiveId, options.accountId)
    .first<{ id: string; document_id: string }>();
  if (!target) throw notFound("archive not found");

  const results = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM archive_media
        WHERE archive_id = ?1
          AND EXISTS (SELECT 1 FROM document_archives WHERE id = ?1 AND account_id = ?2)`,
    ).bind(target.id, options.accountId),
    env.DB.prepare(
      `DELETE FROM document_archives WHERE id = ?1 AND account_id = ?2`,
    ).bind(target.id, options.accountId),
    env.DB.prepare(
      `UPDATE media SET unreferenced_at = COALESCE(unreferenced_at, ?3)
        WHERE document_id = ?1 AND sheet_id IS NULL AND account_id = ?2 AND state = 'ready'
          AND id NOT IN (SELECT media_id FROM document_media WHERE document_id = ?1)
          AND id NOT IN (SELECT media_id FROM archive_media WHERE document_id = ?1)`,
    ).bind(target.document_id, options.accountId, options.now),
  ]);

  if ((results[1]?.meta.changes ?? 0) !== 1) {
    throw notFound("archive not found");
  }
}
