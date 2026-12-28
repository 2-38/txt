/**
 * Small helpers shared by routes: random IDs, hashing, time, and JSON body
 * parsing with size limits (spec §12.2, §14).
 */

import { ApiError, badRequest } from "./errors.ts";

export function nowMs(): number {
  return Date.now();
}

export function uuid(): string {
  return crypto.randomUUID();
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return new Uint8Array(digest);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] as number;
    const b1 = i + 1 < bytes.byteLength ? (bytes[i + 1] as number) : undefined;
    const b2 = i + 2 < bytes.byteLength ? (bytes[i + 2] as number) : undefined;
    out += ALPHABET[b0 >> 2];
    out += ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    if (b1 === undefined) break;
    out += ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    if (b2 === undefined) break;
    out += ALPHABET[b2 & 0x3f];
  }
  return out;
}

/** Constant-time-ish hex comparison for stored hashes. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Reads a JSON request body with a hard byte limit. Throws 400 on malformed
 * JSON, 413 when the body exceeds the limit (including for streaming bodies,
 * where Content-Length is not reliable).
 */
export async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && Number(contentLength) > maxBytes) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "request body too large");
  }
  // Content-Length is only an early rejection hint. Bound actual stream reads
  // before buffering, including missing or forged length headers.
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength > maxBytes - length) {
          await reader.cancel().catch(() => undefined);
          throw new ApiError(413, "PAYLOAD_TOO_LARGE", "request body too large");
        }
        bytes.set(value, length);
        length += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  return bytes.subarray(0, length);
}

export async function readJson<T = Record<string, unknown>>(
  request: Request,
  maxBytes: number,
): Promise<T> {
  const bytes = await readBoundedBody(request, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw badRequest("body must be valid JSON");
  }
  // Every endpoint takes a JSON object; handlers index into it directly.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw badRequest("body must be a JSON object");
  }
  return parsed as T;
}

export function requireString(
  value: unknown,
  field: string,
  maxLength = 512,
): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw badRequest(`field ${field} is invalid`);
  }
  return value;
}

export function requireInt(value: unknown, field: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw badRequest(`field ${field} is invalid`);
  }
  return value;
}
