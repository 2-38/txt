/**
 * Self-contained bearer link for a text snapshot. The fragment never reaches
 * the HTTP server. Its holder gets both the ciphertext and its one-time key.
 * This key is independent of every account, sheet and attachment key.
 */
import { fromBase64Url, toBase64Url } from "./base64url.ts";

const PREFIX = "#sheet-v1=";
export const MAX_LINK_TEXT_BYTES = 4096;
const aad = new TextEncoder().encode("txt sheet-link v1");

export async function createSheetLink(origin: string, text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  if (body.length === 0 || body.length > MAX_LINK_TEXT_BYTES) throw new RangeError("invalid sheet link size");
  const key = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  try {
    const imported = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, imported, body);
    return new URL(`/sheet/${crypto.randomUUID()}`, origin).href + PREFIX
      + [key, nonce, new Uint8Array(ciphertext)].map(toBase64Url).join(".");
  } finally {
    key.fill(0);
  }
}

export function isSheetLink(hash: string): boolean {
  return hash.startsWith(PREFIX);
}

export async function openSheetLink(hash: string): Promise<string> {
  if (!isSheetLink(hash) || hash.length > 5600) throw new Error("invalid sheet link");
  const parts = hash.slice(PREFIX.length).split(".");
  if (parts.length !== 3) throw new Error("invalid sheet link");
  const [key, nonce, ciphertext] = parts.map(fromBase64Url);
  if (!key || key.length !== 32 || !nonce || nonce.length !== 12 || !ciphertext
    || ciphertext.length <= 16 || ciphertext.length > MAX_LINK_TEXT_BYTES + 16) {
    throw new Error("invalid sheet link");
  }
  try {
    const imported = await crypto.subtle.importKey("raw", new Uint8Array(key), "AES-GCM", false, ["decrypt"]);
    const body = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: new Uint8Array(nonce), additionalData: aad,
    }, imported, new Uint8Array(ciphertext));
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } finally {
    key.fill(0);
  }
}
