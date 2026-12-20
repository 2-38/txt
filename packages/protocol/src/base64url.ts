/**
 * Padding-free base64url helpers (spec §6.3).
 *
 * The wire format never carries `=` padding. Binary JSON fields use base64url.
 * Prefer native conversion for large ciphertexts. Keep the JS path for
 * older browsers and Workers without the typed-array base64 methods.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const LOOKUP = new Map<string, number>();
for (let i = 0; i < ALPHABET.length; i++) LOOKUP.set(ALPHABET[i] as string, i);

export function toBase64Url(bytes: Uint8Array): string {
  const view = bytes as Uint8Array & {
    toBase64?: (options: { alphabet: "base64url"; omitPadding: boolean }) => string;
  };
  if (view.toBase64) return view.toBase64({ alphabet: "base64url", omitPadding: true });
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

export function fromBase64Url(input: string): Uint8Array {
  if (typeof input !== "string") throw new TypeError("fromBase64Url: not a string");
  if (input.length === 0) return new Uint8Array(0);
  if (/[^A-Za-z0-9_-]/.test(input)) {
    throw new TypeError("fromBase64Url: invalid character");
  }
  const remainder = input.length % 4;
  if (remainder === 1) throw new TypeError("fromBase64Url: invalid length");
  // Validate first: native decoding also accepts whitespace and padding.
  const arrays = Uint8Array as typeof Uint8Array & {
    fromBase64?: (text: string, options: { alphabet: "base64url" }) => Uint8Array;
  };
  if (arrays.fromBase64) return arrays.fromBase64(input, { alphabet: "base64url" });
  const out = new Uint8Array(Math.floor(input.length * 3 / 4));
  let offset = 0;
  for (let i = 0; i < input.length; i += 4) {
    const c0 = LOOKUP.get(input[i] as string) as number;
    const c1 = i + 1 < input.length ? LOOKUP.get(input[i + 1] as string) : undefined;
    const c2 = i + 2 < input.length ? LOOKUP.get(input[i + 2] as string) : undefined;
    const c3 = i + 3 < input.length ? LOOKUP.get(input[i + 3] as string) : undefined;
    if (c1 === undefined) throw new TypeError("fromBase64Url: invalid length");
    out[offset++] = (c0 << 2) | (c1 >> 4);
    if (c2 === undefined) break;
    out[offset++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    if (c3 === undefined) break;
    out[offset++] = ((c2 & 0x03) << 6) | c3;
  }
  return out;
}
