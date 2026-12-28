/**
 * Service Worker (spec §11.6).
 *
 * Serves large encrypted media through the virtual `/_local/media/:id` URL: the
 * standard player's plaintext Range requests are converted into the ciphertext
 * chunks needed, decrypted in the client, and only the requested plaintext
 * slice is returned. The server never serves plaintext on this path — direct
 * requests to `/_local/` are 404/no-store (enforced by the Worker).
 *
 * The page hands over only the per-file keys of the media in the open
 * document and, on a shared page, the link's signing key — never the VaultKey
 * or a sheet's root key. Keys and decrypted Response bodies live only in
 * memory. Nothing is persisted to Cache Storage or the HTTP cache. Each
 * unlocked editing surface has its own session bound via MessageChannel + a
 * real clientId handshake.
 */

/// <reference lib="webworker" />

import {
  CHUNK_PLAIN_BYTES,
  aesGcmDecrypt,
  mediaChunkAad,
  mediaChunkNonce,
} from "../../../../packages/protocol/src/crypto.ts";
import { fromBase64Url } from "../../../../packages/protocol/src/base64url.ts";
import { renderableMime } from "./media-types.ts";

declare const self: ServiceWorkerGlobalScope;

const CIPHER_CHUNK_BYTES = CHUNK_PLAIN_BYTES + 16;

interface MediaInfo {
  kind: string;
  name: string;
  mime: string;
  plainBytes: number;
  cryptoFormat: number;
  chunkBytes: number;
  chunkCount: number;
  noncePrefix: string;
  fileKey: string;
}

import { importShare, sharedPath, signedShareHeaders } from "../../../../packages/protocol/src/sheet-share.ts";
import type { SheetShare, SheetShareSecret } from "../../../../packages/protocol/src/sheet-share.ts";

interface SessionKeys {
  accountId: string;
  documentId: string;
  share?: Promise<SheetShare>;
  media: Map<string, MediaInfo>;
  generation: number;
  ownerClientId: string;
  lifetime: AbortController;
  /** Chunks fetched for pictures, decrypted or still arriving, oldest first. */
  stillChunks: Map<string, StillChunk>;
  /** The picture being taken of a video: its open streams, how many chunks they had fetched, and those not here yet. */
  stills: Map<string, { end: AbortController; fetched: number; missing: Map<number, "arriving" | "failed"> }>;
}

interface StillChunk {
  bytes: Promise<Uint8Array>;
  load: AbortController;
  /** The line did not bring it. */
  lost: boolean;
}

interface Handshake {
  type: "txt-handshake";
  sessionGeneration: number;
  accountId: string;
  documentId: string;
  /** A page still running the previous build sends the key itself. */
  share?: SheetShareSecret | SheetShare;
  media: Record<string, MediaInfo>;
}

const sessions = new Map<string, SessionKeys>();

/**
 * Sessions live only in this worker's memory, and a browser stops an idle
 * worker and starts it again whenever it likes — with that memory empty and
 * without telling the page (the controller object does not change). Only the
 * worker can notice, so it asks: a page that still has its vault open answers
 * with a fresh handshake (spec §11.6). The message carries nothing.
 */
const NEED_HANDSHAKE = { type: "txt-need-handshake" } as const;

async function requestHandshake(clientId: string): Promise<void> {
  const client = await self.clients.get(clientId);
  client?.postMessage(NEED_HANDSHAKE);
}

function clearSession(clientId: string): void {
  const previous = sessions.get(clientId);
  sessions.delete(clientId);
  // Error paused streams as well as aborting fetches already in progress.
  previous?.lifetime.abort();
}

self.addEventListener("install", () => {
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  const data = event.data as Record<string, unknown>;
  const clientId = event.source && "id" in event.source ? (event.source as Client).id : "";
  if (!clientId) return;
  if (data?.type === "txt-handshake") {
    const handshake = data as unknown as Handshake;
    const nextSession: SessionKeys = {
      accountId: handshake.accountId,
      documentId: handshake.documentId,
      share: handshake.share && ("secret" in handshake.share
        ? importShare(handshake.share) : Promise.resolve(handshake.share)),
      media: new Map(Object.entries(handshake.media)),
      generation: handshake.sessionGeneration,
      ownerClientId: clientId,
      lifetime: new AbortController(),
      stillChunks: new Map(),
      stills: new Map(),
    };
    // A key that cannot be imported fails the media requests that need it.
    nextSession.share?.catch(() => undefined);
    // Generations are page-local. Replace only this client's session, revoking
    // its old streams even if the generation number is reused.
    clearSession(clientId);
    sessions.set(clientId, nextSession);
    event.ports[0]?.postMessage({ type: "txt-ready", sessionGeneration: handshake.sessionGeneration });
    return;
  }
  if (data?.type === "txt-lock") {
    clearSession(clientId);
    return;
  }
  const session = sessions.get(clientId);
  if (data?.type === "txt-still-done") {
    // The page has its picture, or needs the line for a film: read no further.
    const mediaId = String(data.mediaId);
    const still = session?.stills.get(mediaId);
    // Only here is it known whether a file without a picture was read at all. Without a session it was not.
    const missing = still ? [...still.missing.values()] : ["failed"];
    event.ports[0]?.postMessage({ type: "txt-still-read", missing: missing.find((what) => what === "failed") ?? missing[0] });
    still?.end.abort();
    session?.stills.delete(mediaId);
    // The film that is starting waits for the very chunk its picture had asked for.
    if (!data.playing) for (const [id, { load }] of session?.stillChunks ?? []) if (mediaOf(id) === mediaId) load.abort();
    return;
  }
  if (data?.type === "txt-media-update") {
    if (!session) {
      // Restarted since the handshake (see NEED_HANDSHAKE). The reply on the
      // channel ends this one request without a timeout; the message to the
      // client is what makes the page start a new handshake — after a
      // restart its first message may well be an update, not a media request.
      event.ports[0]?.postMessage(NEED_HANDSHAKE);
      (event.source as Client).postMessage(NEED_HANDSHAKE);
      return;
    }
    if (session.ownerClientId !== clientId) return;
    if (data.sessionGeneration !== undefined && data.sessionGeneration !== session.generation) return;
    session.media = new Map(Object.entries((data.media ?? {}) as Record<string, MediaInfo>));
    for (const id of session.stillChunks.keys()) if (!session.media.has(mediaOf(id))) dropStillChunk(session, id);
    event.ports[0]?.postMessage({ type: "txt-ready", sessionGeneration: session.generation });
  }
});

const VIRTUAL_PREFIX = "/_local/media/";

/**
 * `?still` marks the requests for the picture of a video (spec §11.6). iOS
 * Safari asks for the same first bytes several times and then reads on to the
 * end of the file, faster than it notices that it has enough. So these
 * requests share a few decrypted chunks, reading on from one chunk to the next
 * goes at a walking pace, and a picture that needs more than STILL_LIMIT
 * chunks is given up. A line that is silent for STILL_IDLE_MS counts as gone.
 * The player's own requests know none of this; they only use a chunk that is
 * already here, and not without a line: a film that can start but not go on
 * would stand still with nothing to say why.
 */
const STILL_CHUNKS = 4;
const STILL_PACE_MS = 500;
const STILL_LIMIT = 8;
const STILL_IDLE_MS = 8000;

const mediaOf = (chunkId: string): string => chunkId.slice(0, chunkId.lastIndexOf("/"));

function dropStillChunk(owner: SessionKeys, chunkId: string): void {
  owner.stillChunks.get(chunkId)?.load.abort();
  owner.stillChunks.delete(chunkId);
}

/** Fetches one chunk for a picture. It has its own lifetime, because a film being started may share it. */
function fetchStillChunk(owner: SessionKeys, info: MediaInfo, mediaId: string, index: number): StillChunk {
  const still = owner.stills.get(mediaId)!;
  if (++still.fetched > STILL_LIMIT) throw new Error("picture out of reach");
  const chunkId = `${mediaId}/${index}`;
  const load = new AbortController();
  const stop = (): void => load.abort();
  owner.lifetime.signal.addEventListener("abort", stop, { once: true });
  let idle: ReturnType<typeof setTimeout> | undefined;
  const alive = (): void => {
    clearTimeout(idle);
    if (load.signal.aborted) throw new Error("media session ended");
    idle = setTimeout(stop, STILL_IDLE_MS);
  };
  const bytes = fetchChunk(owner, info, mediaId, index, load.signal, alive).finally(() => {
    clearTimeout(idle);
    owner.lifetime.signal.removeEventListener("abort", stop);
  });
  const chunk: StillChunk = { bytes, load, lost: false };
  owner.stillChunks.set(chunkId, chunk);
  bytes.catch((error: unknown) => {
    // A chunk that arrived and is not genuine stays refused; the next attempt must not fetch it again.
    const forged = error instanceof DOMException && error.name === "OperationError";
    if (forged || owner.stillChunks.get(chunkId) !== chunk) return;
    owner.stillChunks.delete(chunkId);
    chunk.lost = true;
  });
  if (owner.stillChunks.size > STILL_CHUNKS) dropStillChunk(owner, owner.stillChunks.keys().next().value!);
  return chunk;
}

/** For a picture: one that is here or on its way already, also from the attempt before, or else a new one. */
function stillChunk(owner: SessionKeys, info: MediaInfo, mediaId: string, index: number): Promise<Uint8Array> {
  const chunk = owner.stillChunks.get(`${mediaId}/${index}`) ?? fetchStillChunk(owner, info, mediaId, index);
  const { missing } = owner.stills.get(mediaId)!;
  if (!missing.has(index)) missing.set(index, "arriving");
  chunk.bytes.then(() => missing.delete(index), () => {
    if (chunk.lost) missing.set(index, "failed");
    else missing.delete(index);
  });
  return chunk.bytes;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(VIRTUAL_PREFIX)) return;
  if (url.origin !== self.location.origin) return;
  event.respondWith(handleMediaRequest(event));
});

async function handleMediaRequest(event: FetchEvent): Promise<Response> {
  const url = new URL(event.request.url);
  const mediaId = url.pathname.slice(VIRTUAL_PREFIX.length).split("/")[0] ?? "";
  if (!event.clientId) {
    return noStore(new Response("forbidden", { status: 403 }));
  }
  const owner = sessions.get(event.clientId);
  if (!owner) {
    event.waitUntil(requestHandshake(event.clientId).catch(() => undefined));
    return noStore(new Response("locked", { status: 423 }));
  }
  if (event.clientId !== owner.ownerClientId) {
    return noStore(new Response("forbidden", { status: 403 }));
  }
  const info = owner.media.get(mediaId);
  if (!info) {
    return noStore(new Response("not found", { status: 404 }));
  }

  const totalPlain = info.plainBytes;
  const rangeHeader = event.request.headers.get("range");
  let start = 0;
  let end = totalPlain - 1;
  let isRange = false;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const [, startRaw, endRaw] = match as unknown as [string, string, string];
      if (startRaw === "" && endRaw !== "") {
        const suffix = Number(endRaw);
        if (Number.isFinite(suffix) && suffix > 0) {
          start = Math.max(0, totalPlain - suffix);
          isRange = true;
        }
      } else if (startRaw !== "") {
        start = Number(startRaw);
        if (endRaw !== "") end = Math.min(Number(endRaw), totalPlain - 1);
        isRange = true;
      }
    }
  }
  if (start >= totalPlain || start < 0 || end < start) {
    return noStore(
      new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${totalPlain}` },
      }),
    );
  }

  try {
    const headers = new Headers({
      // The stored type is data, not a decision: only the accepted media
      // types are announced, and the response can never act as a document.
      "content-type": renderableMime(info.mime),
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "content-length": String(end - start + 1),
    });
    if (isRange) headers.set("content-range", `bytes ${start}-${end}/${totalPlain}`);
    // HEAD is metadata-only: do not fetch ciphertext or even construct a
    // decryption stream. GET headers likewise do not wait for upstream I/O.
    const body = event.request.method === "HEAD" ? null
      : streamPlainSlice(owner, event.clientId, event.request.signal, { ...info }, mediaId, start, end, url.search === "?still");
    return new Response(body, { status: isRange ? 206 : 200, headers });
  } catch {
    return noStore(new Response("invalid media", { status: 500 }));
  }
}

/** One authenticated chunk per pull, with no plaintext read-ahead queue. */
function streamPlainSlice(
  owner: SessionKeys,
  clientId: string,
  requestSignal: AbortSignal,
  info: MediaInfo,
  mediaId: string,
  start: number,
  end: number,
  still: boolean,
): ReadableStream<Uint8Array> {
  const generation = owner.generation;
  const lastChunk = Math.floor(end / CHUNK_PLAIN_BYTES);
  let index = Math.floor(start / CHUNK_PLAIN_BYTES);
  let active = true;
  let output: ReadableStreamDefaultController<Uint8Array>;
  const transfer = new AbortController();
  if (still && !owner.stills.has(mediaId)) owner.stills.set(mediaId, { end: new AbortController(), fetched: 0, missing: new Map() });
  const revoked = [owner.lifetime.signal, requestSignal, ...still ? [owner.stills.get(mediaId)!.end.signal] : []];
  const assertActive = (): void => {
    if (!active || sessions.get(clientId) !== owner || owner.generation !== generation ||
      owner.ownerClientId !== clientId || owner.lifetime.signal.aborted || transfer.signal.aborted) {
      throw new Error("media session ended");
    }
  };
  const detach = (): void => {
    for (const signal of revoked) signal.removeEventListener("abort", invalidate);
  };
  const fail = (error: unknown): void => {
    if (!active) return;
    active = false;
    detach();
    output.error(error);
    transfer.abort();
  };
  // Also for a picture's stream that is no longer needed: one that merely ended short, iOS Safari asks for again.
  const invalidate = (): void => fail(new Error("media session ended"));

  return new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      for (const signal of revoked) signal.addEventListener("abort", invalidate, { once: true });
      if (revoked.some((signal) => signal.aborted)) invalidate();
    },
    async pull(controller) {
      try {
        assertActive();
        const plainStart = index * CHUNK_PLAIN_BYTES;
        const chunkPlainBytes = Math.min(CHUNK_PLAIN_BYTES, info.plainBytes - plainStart);
        const kept = (at: number) => owner.stillChunks.get(`${mediaId}/${at}`)?.bytes;
        if (still && !kept(index) && kept(index - 1)) {
          await new Promise((resolve) => setTimeout(resolve, STILL_PACE_MS));
          assertActive();
        }
        const shared = still
          ? await stillChunk(owner, info, mediaId, index)
          : navigator.onLine === false ? undefined : await kept(index)?.catch(() => undefined);
        assertActive();
        const plaintext = shared ?? await fetchChunk(owner, info, mediaId, index, transfer.signal, assertActive);
        assertActive();
        const part = plaintext.subarray(
          Math.max(start - plainStart, 0),
          Math.min(end - plainStart + 1, chunkPlainBytes),
        );
        // A consumer may take over the buffer it is given; a kept chunk stays ours.
        controller.enqueue(shared ? part.slice() : part);
        index++;
        if (index > lastChunk) {
          active = false;
          detach();
          controller.close();
        }
      } catch (error) {
        fail(error);
      }
    },
    cancel() {
      if (!active) return;
      active = false;
      detach();
      transfer.abort();
    },
    // Default streams prefetch one chunk even with no reader. Zero means
    // every encrypted-chunk fetch needs actual downstream demand.
  }, { highWaterMark: 0 });
}

/** One chunk, fetched and verified. No part of it is released before its entire GCM tag verifies. */
async function fetchChunk(
  owner: SessionKeys,
  info: MediaInfo,
  mediaId: string,
  index: number,
  signal: AbortSignal,
  assertActive: () => void,
): Promise<Uint8Array> {
  const ciphertext = await readCipherChunk(info, mediaId, index, signal, assertActive, await owner.share);
  assertActive();
  // Capture the owning session, never another client's keys, for the AAD.
  const aad = mediaChunkAad(
    info.cryptoFormat, owner.accountId, owner.documentId, mediaId,
    index, info.plainBytes, Math.min(CHUNK_PLAIN_BYTES, info.plainBytes - index * CHUNK_PLAIN_BYTES),
  );
  return aesGcmDecrypt(fromBase64Url(info.fileKey), mediaChunkNonce(fromBase64Url(info.noncePrefix), index), ciphertext, aad);
}

/** Reject whole-object responses before reading; bound actual bytes as well. */
async function readCipherChunk(
  info: MediaInfo,
  mediaId: string,
  index: number,
  signal: AbortSignal,
  assertActive: () => void,
  share?: SheetShare,
): Promise<Uint8Array> {
  const expectedBytes = Math.min(CHUNK_PLAIN_BYTES, info.plainBytes - index * CHUNK_PLAIN_BYTES) + 16;
  const cipherStart = index * CIPHER_CHUNK_BYTES;
  const cipherEnd = cipherStart + expectedBytes - 1;
  const cipherTotal = info.plainBytes + info.chunkCount * 16;
  const path = share ? sharedPath(share, mediaId) : `/api/v1/media/${encodeURIComponent(mediaId)}/cipher`;
  const headers = new Headers({ range: `bytes=${cipherStart}-${cipherEnd}` });
  if (share) await signedShareHeaders(share, "GET", path, headers);
  assertActive();
  const response = await fetch(path, {
    headers,
    credentials: share ? "omit" : "same-origin",
    cache: "no-store",
    signal,
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancelBody = (): void => {
    // Do not let an uncooperative source delay revocation or cancellation.
    void (reader ? reader.cancel() : response.body?.cancel())?.catch(() => {});
  };
  try {
    // A fetch implementation can resolve after abort; discard that body too.
    assertActive();
    const contentLength = response.headers.get("content-length");
    if (response.status !== 206 ||
      response.headers.get("content-range") !== `bytes ${cipherStart}-${cipherEnd}/${cipherTotal}` ||
      (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) !== expectedBytes)) ||
      !response.body) {
      throw new Error("invalid ciphertext range response");
    }
    reader = response.body.getReader();
    signal.addEventListener("abort", cancelBody, { once: true });
    const ciphertext = new Uint8Array(expectedBytes);
    let received = 0;
    while (true) {
      assertActive();
      const { done, value } = await reader.read();
      assertActive();
      if (done) break;
      // Check before copying; Content-Length is not an allocation guarantee.
      if (value.byteLength > expectedBytes - received) throw new Error("oversized ciphertext chunk");
      ciphertext.set(value, received);
      received += value.byteLength;
    }
    // Even an exactly sized body needs EOF verification before decryption.
    if (received !== expectedBytes) throw new Error("truncated ciphertext chunk");
    return ciphertext;
  } catch (error) {
    cancelBody();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancelBody);
    reader?.releaseLock();
  }
}

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, headers });
}

export {};
