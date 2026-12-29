import { sharedPath, signedShareHeaders } from "../../../../packages/protocol/src/sheet-share.ts";
import type { SheetShare } from "../../../../packages/protocol/src/sheet-share.ts";
/**
 * Media transfer (spec §11).
 *
 * Upload order: reserve capacity -> encrypt chunk by chunk in the crypto
 * worker -> upload parts -> complete -> insert at the tracked position on an
 * IME safe point -> CAS save (only then is it visible to other devices).
 *
 * The original file is read in bounded slices: a 10GB video is never loaded
 * fully into memory for encryption.
 */

import { CHUNK_PLAIN_BYTES } from "../../../../packages/protocol/src/crypto.ts";
import { toBase64Url } from "../../../../packages/protocol/src/base64url.ts";
import { randomBytes } from "../../../../packages/protocol/src/crypto.ts";
import { mediaCipherLength } from "../../../../packages/protocol/src/crypto.ts";
import { MEDIA_SIZE_LIMITS } from "../../../../packages/protocol/src/media-limits.ts";
import type { MediaInfo, MediaKind } from "../../../../packages/protocol/src/document.ts";
import { api, ApiRequestError, fetchOrGiveUp } from "./api.ts";
import { t } from "./i18n.ts";
import type { CryptoBridge } from "./crypto-bridge.ts";
import { mediaKindForType, renderableMime } from "./media-types.ts";

const SIZE_LIMITS: Record<MediaKind, number> = MEDIA_SIZE_LIMITS;

export const PART_BYTES = 8_388_736; // 8 chunks (spec §11.1)

export class MediaRejectedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "MediaRejectedError";
    this.reason = reason;
  }
}

/** Classifies a file and enforces per-kind limits and MIME checks (§11.1). */
export function classify(file: File): MediaKind {
  const kind = mediaKindForType(file.type);
  if (kind === "image") {
    if (file.size > SIZE_LIMITS.image) throw new MediaRejectedError(t("画像は100MBまでです。"));
    return "image";
  }
  if (kind === "video") {
    if (file.size > SIZE_LIMITS.video) throw new MediaRejectedError(t("動画は10GBまでです。"));
    return "video";
  }
  if (kind === "audio") {
    if (file.size > SIZE_LIMITS.audio) throw new MediaRejectedError(t("音声は100MiBまでです。"));
    return "audio";
  }
  // SVG, HTML, PDF, executables and everything else are refused in the UI.
  throw new MediaRejectedError(t("この形式のファイルは添付できません。"));
}

/** Encrypts one chunk and returns its ciphertext. */
async function encryptChunk(options: {
  bridge: CryptoBridge;
  documentId: string;
  mediaId: string;
  fileKey: string;
  noncePrefix: string;
  totalPlainBytes: number;
  index: number;
  plaintext: Uint8Array;
}): Promise<Uint8Array> {
  return options.bridge.encryptChunk({
    documentId: options.documentId,
    mediaId: options.mediaId,
    fileKey: options.fileKey,
    noncePrefix: options.noncePrefix,
    cryptoFormat: 1,
    totalPlainBytes: options.totalPlainBytes,
    index: options.index,
    plaintext: options.plaintext,
  });
}

export interface UploadResult {
  mediaId: string;
  info: MediaInfo;
}

/** Wait cooperatively: abort also prevents status polls and cleanup is handled by uploadFile. */
async function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

const isTransient = (error: unknown): boolean => error instanceof TypeError ||
  (error instanceof ApiRequestError && (error.status === 408 || error.status === 429 || error.status >= 500));

interface UploadStatus {
  state: string;
  acceptedParts: Array<{ partNumber: number; bytes: number }>;
}

async function uploadStatus(mediaId: string, signal?: AbortSignal): Promise<UploadStatus> {
  const response = await fetchOrGiveUp(`/api/v1/media/uploads/${encodeURIComponent(mediaId)}`, {
    method: "GET", credentials: "same-origin", signal,
  });
  signal?.throwIfAborted();
  if (!response.ok) {
    const body = await response.json().catch(() => null) as {
      error?: { code?: unknown; message?: unknown };
    } | null;
    throw new ApiRequestError(response.status,
      typeof body?.error?.code === "string" ? body.error.code : "HTTP_ERROR",
      typeof body?.error?.message === "string" ? body.error.message : "upload status failed");
  }
  return await response.json() as UploadStatus;
}

const noLongerActive = (): ApiRequestError => new ApiRequestError(409, "UPLOAD_CANCELLED", "upload is no longer active");

/** So long the server may take to prepare an upload, or to put it together, before it counts as failed. */
const SETTLE_MS = 120_000;

/** Looks at an upload until it has left the state it is only passing through; then what became of it. */
async function stateAfter(passing: string, mediaId: string, signal: AbortSignal): Promise<string> {
  const deadline = Date.now() + SETTLE_MS;
  for (let looks = 0; ; looks++) {
    await retryDelay(Math.min(1000 * 2 ** Math.min(looks, 3), 5000), signal);
    let failure: unknown = new ApiRequestError(409, "UPLOAD_CONFLICT", `upload is still ${passing}`);
    try {
      const { state } = await uploadStatus(mediaId, signal);
      if (state !== passing) return state;
    } catch (error) {
      signal.throwIfAborted();
      if (!isTransient(error)) throw error;
      failure = error;
    }
    if (Date.now() >= deadline) throw failure;
  }
}

/**
 * Every part is there. Without an answer, or while an earlier request is still
 * at work, the server is asked what became of the upload: it may be complete,
 * and must not be sent all over again.
 */
async function completeUpload(mediaId: string, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  for (;;) {
    try {
      await api.completeUpload(mediaId);
      return;
    } catch (error) {
      signal.throwIfAborted();
      const isAtWork = error instanceof ApiRequestError && error.status === 409 &&
        (error.code === "COMPLETE_BUSY" || error.code === "CONFLICT");
      if (!(isTransient(error) || isAtWork) || Date.now() >= deadline) throw error;
    }
    const state = await stateAfter("completing", mediaId, signal);
    if (state === "ready") return;
    if (state !== "uploading") throw noLongerActive();
  }
}

/** Retry only the already-encrypted, idempotent part; never regenerate a nonce. */
async function uploadPart(mediaId: string, part: number, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
  let transientFailures = 0;
  let busyRetries = 0;
  let busyDeadline = 0;
  for (;;) {
    signal.throwIfAborted();
    try {
      await api.uploadPart(mediaId, part, bytes, signal);
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ApiRequestError && error.status === 409 && error.code === "PART_BUSY") {
        // A response-lost request can retain the server's 60-second lease.
        // Give it one lease plus a small margin, with a separate bounded budget.
        if (busyDeadline === 0) busyDeadline = Date.now() + 65_000;
        const remaining = busyDeadline - Date.now();
        if (busyRetries >= 16 || remaining <= 0) throw error;
        await retryDelay(Math.min(1000 * 2 ** Math.min(busyRetries++, 3), 5000, remaining), signal);
        // Poll failures share the part's transient budget; retry the GET, not encryption or PUT.
        let status: UploadStatus;
        for (;;) {
          signal.throwIfAborted();
          if (Date.now() >= busyDeadline) throw error;
          try {
            status = await uploadStatus(mediaId, signal);
            break;
          } catch (pollError) {
            signal.throwIfAborted();
            if (!isTransient(pollError) || transientFailures >= 2) throw pollError;
            await retryDelay(1000 * ++transientFailures, signal);
          }
        }
        if (!["creating", "uploading", "completing", "ready"].includes(status.state)) {
          throw noLongerActive();
        }
        if (status.acceptedParts.some((accepted) => accepted.partNumber === part && accepted.bytes === bytes.byteLength)) return;
        if (status.state !== "creating" && status.state !== "uploading") {
          throw new ApiRequestError(409, "UPLOAD_CONFLICT", "upload no longer accepts parts");
        }
        continue;
      }
      if (!isTransient(error) || transientFailures >= 2) throw error;
      await retryDelay(1000 * ++transientFailures, signal);
    }
  }
}

type UploadRequest = Parameters<typeof api.startUpload>;

/** An upload that is given up: the server may still hold room for it. No name, type or key is in it. */
interface HeldRoom {
  accountId: string;
  request: UploadRequest;
  /** Unknown while its start has not been answered. */
  mediaId?: string;
  /** While the server is being asked for it. */
  returning?: Promise<void>;
}
const heldRoom = new Set<HeldRoom>();

/**
 * Without an answer the room for the file may be taken all the same. Asked for
 * again under the same id the server gives the same upload: also when it was
 * stopped meanwhile, because only then can it be given back.
 */
async function startUpload(accountId: string, request: UploadRequest): ReturnType<typeof api.startUpload> {
  for (let failures = 0; ;) {
    try {
      return await api.startUpload(...request);
    } catch (error) {
      if (!isTransient(error)) throw error;
      if (failures >= 2) {
        heldRoom.add({ accountId, request });
        throw error;
      }
      const wait = 1000 * ++failures;
      await new Promise((resolve) => { setTimeout(resolve, wait); });
    }
  }
}

/** Whether the server holds no room for an upload any more, as far as it says so. */
async function isReleased(mediaId: string): Promise<boolean> {
  try {
    const { released } = await api.cancelUpload(mediaId);
    if (released !== undefined) return released;
  } catch (error) {
    if (!(error instanceof ApiRequestError)) return false;
    if (error.status !== 409) return error.status === 404;
  }
  // Cancelled, says a server of the version before; or it cannot be: what is it then?
  try {
    return (await uploadStatus(mediaId)).state === "ready";
  } catch (error) {
    return error instanceof ApiRequestError && error.status === 404;
  }
}

/** Whether the room of one upload is given back. */
async function askForRoom(held: HeldRoom): Promise<boolean> {
  if (held.mediaId === undefined) {
    try {
      held.mediaId = (await api.startUpload(...held.request)).mediaId;
    } catch (error) {
      // Refused: there is none. Without an answer, or a session, nobody knows.
      return error instanceof ApiRequestError && !isTransient(error) && error.status !== 401 && error.status !== 403;
    }
  }
  return isReleased(held.mediaId);
}

/** Remembered until the server has given it back, for the next file. Who asks meanwhile waits for the same answer. */
function giveBack(held: HeldRoom): Promise<void> {
  heldRoom.add(held);
  held.returning ??= askForRoom(held).then((isFree) => {
    held.returning = undefined;
    if (isFree) heldRoom.delete(held);
  });
  return held.returning;
}

/**
 * Uploads one file. Progress is reported per part; cancellation is cooperative
 * and the caller removes the placeholder afterwards.
 */
export async function uploadFile(options: {
  file: File;
  kind: MediaKind;
  accountId: string;
  documentId: string;
  sheetId?: string;
  bridge: CryptoBridge;
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
  onStarted: (mediaId: string) => void;
}): Promise<UploadResult> {
  const { file, kind, accountId, documentId, bridge } = options;
  if (file.size === 0) throw new MediaRejectedError(t("空のファイルは添付できません。"));

  const cipherBytes = mediaCipherLength(file.size);
  const chunkCount = Math.ceil(file.size / CHUNK_PLAIN_BYTES);
  const fileKeyBytes = randomBytes(32);
  const noncePrefix = randomBytes(8);
  const fileKey = toBase64Url(fileKeyBytes);

  // Before more room is asked for. Another account is asked for nothing of this one.
  const held = [...heldRoom].filter((room) => room.accountId === accountId);
  if (held.length > 0) {
    await Promise.all(held.map(giveBack));
    options.signal.throwIfAborted();
  }
  const request: UploadRequest = [{
    clientUploadId: crypto.randomUUID(),
    cipherBytes,
    cryptoFormat: 1,
    chunkBytes: CHUNK_PLAIN_BYTES + 16,
  }, options.sheetId];
  const start = await startUpload(accountId, request);
  if (options.sheetId !== undefined && start.sheetId !== options.sheetId) {
    await giveBack({ accountId, request, mediaId: start.mediaId });
    throw new Error(t("文書が更新されました。添付をやり直してください。"));
  }
  options.onStarted(start.mediaId);

  const partCount = start.partCount;
  let uploadedParts = 0;

  try {
    // An earlier request of this one may still be at work: no part is taken before it is done.
    if (start.state === "creating" && await stateAfter("creating", start.mediaId, options.signal) !== "uploading") {
      throw noLongerActive();
    }
    for (let partIndex = 0; partIndex < partCount; partIndex++) {
      if (options.signal.aborted) throw new DOMException("aborted", "AbortError");
      const startByte = partIndex * PART_BYTES;
      const endByte = Math.min(startByte + PART_BYTES, cipherBytes);

      // Build the part as the concatenation of its chunk ciphertexts.
      const partBuffer = new Uint8Array(endByte - startByte);
      let partOffset = 0;
      const firstChunk = Math.floor(startByte / (CHUNK_PLAIN_BYTES + 16));
      const lastChunk = Math.ceil(endByte / (CHUNK_PLAIN_BYTES + 16));

      for (let chunkIndex = firstChunk; chunkIndex < lastChunk; chunkIndex++) {
        const plainStart = chunkIndex * CHUNK_PLAIN_BYTES;
        const plainEnd = Math.min(plainStart + CHUNK_PLAIN_BYTES, file.size);
        const plaintext = new Uint8Array(
          await file.slice(plainStart, plainEnd).arrayBuffer(),
        );
        const ciphertext = await encryptChunk({
          bridge,
          documentId,
          mediaId: start.mediaId,
          fileKey,
          noncePrefix: toBase64Url(noncePrefix),
          totalPlainBytes: file.size,
          index: chunkIndex,
          plaintext,
        });
        partBuffer.set(ciphertext, partOffset);
        partOffset += ciphertext.byteLength;
      }

      const expected = endByte - startByte;
      if (partOffset !== expected) {
        throw new Error(t("暗号化したパートの長さが一致しません。"));
      }
      await uploadPart(start.mediaId, partIndex + 1, partBuffer, options.signal);
      uploadedParts += 1;
      options.onProgress(uploadedParts / partCount);
    }

    await completeUpload(start.mediaId, options.signal);

    const info: MediaInfo = {
      kind,
      name: file.name,
      mime: file.type,
      plainBytes: file.size,
      cryptoFormat: 1,
      chunkBytes: CHUNK_PLAIN_BYTES,
      chunkCount,
      noncePrefix: toBase64Url(noncePrefix),
      fileKey,
    };
    return { mediaId: start.mediaId, info };
  } catch (error) {
    // Both cancellation and terminal transfer failures must release the reservation.
    await giveBack({ accountId, request, mediaId: start.mediaId });
    throw error;
  }
}

/** Fetches and decrypts a full media object (small images only, spec §11.6). */
export async function fetchDecrypted(options: {
  mediaId: string;
  info: MediaInfo;
  documentId: string;
  bridge: CryptoBridge;
  share?: SheetShare;
}): Promise<Blob> {
  const { mediaId, info, documentId, bridge } = options;
  const path = options.share ? sharedPath(options.share, mediaId) : `/api/v1/media/${encodeURIComponent(mediaId)}/cipher`;
  const response = await fetchOrGiveUp(path, {
    headers: options.share ? await signedShareHeaders(options.share, "GET", path, new Headers()) : undefined,
    credentials: options.share ? "omit" : "same-origin",
  });
  if (!response.ok) throw new Error(t("メディアを取得できません。"));
  const ciphertext = new Uint8Array(await response.arrayBuffer());
  const chunkCount = info.chunkCount;
  const plaintext = new Uint8Array(info.plainBytes);
  let cipherOffset = 0;
  let plainOffset = 0;
  for (let index = 0; index < chunkCount; index++) {
    const cipherLength =
      index === chunkCount - 1
        ? ciphertext.byteLength - cipherOffset
        : CHUNK_PLAIN_BYTES + 16;
    const chunkCipher = ciphertext.subarray(cipherOffset, cipherOffset + cipherLength);
    const chunkPlain = await bridge.decryptChunk({
      documentId,
      mediaId,
      fileKey: info.fileKey,
      noncePrefix: info.noncePrefix,
      cryptoFormat: info.cryptoFormat,
      totalPlainBytes: info.plainBytes,
      chunkPlainBytes: chunkCipher.byteLength - 16,
      index,
      ciphertext: chunkCipher,
    });
    plaintext.set(chunkPlain, plainOffset);
    plainOffset += chunkPlain.byteLength;
    cipherOffset += cipherLength;
  }
  return new Blob([plaintext as unknown as BlobPart], { type: renderableMime(info.mime) });
}

/**
 * The overall Blob-based fallback is only allowed below 20MiB (spec §11.6);
 * larger media must go through the Service Worker stream.
 */
export const BLOB_FALLBACK_MAX_BYTES = 20 * 1024 * 1024;
