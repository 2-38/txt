import { fromBase64Url, toBase64Url } from "./base64url.ts";
import { sha256 } from "./crypto.ts";

export type ShareMode = "read" | "edit";
export type SheetShare = { id: string; signingKey: CryptoKey };
/**
 * The same capability as text, for the Service Worker: iOS Safari silently
 * drops a message to a worker that carries a CryptoKey.
 */
export type SheetShareSecret = { id: string; secret: string };

const ALGORITHM = { name: "ECDSA", namedCurve: "P-256" };
const SIGN = { name: "ECDSA", hash: "SHA-256" };

export async function prepareShareURL(origin: string, root: Uint8Array): Promise<{
  id: string; url: string; publicKey: string;
}> {
  const pair = await crypto.subtle.generateKey(ALGORITHM, true, ["sign", "verify"]) as CryptoKeyPair;
  const id = crypto.randomUUID();
  const secret = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
  try {
    const url = new URL(`/sheet/${id}`, origin);
    url.hash = `share-v1=${id}.${toBase64Url(root)}.${toBase64Url(secret)}`;
    return { id, url: url.href, publicKey: toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer)) };
  } finally {
    secret.fill(0);
  }
}

export async function importShare({ id, secret: text }: SheetShareSecret): Promise<SheetShare> {
  const secret = new Uint8Array(fromBase64Url(text));
  try {
    return { id, signingKey: await crypto.subtle.importKey("pkcs8", secret, ALGORITHM, false, ["sign"]) };
  } finally {
    secret.fill(0);
  }
}

export async function openShareURL(hash: string): Promise<{
  share: SheetShare; secret: SheetShareSecret; root: Uint8Array;
}> {
  const match = /^#share-v1=([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{100,240})$/.exec(hash);
  if (!match) throw new Error("invalid share link");
  const secret = { id: match[1]!, secret: match[3]! };
  return { share: await importShare(secret), secret, root: fromBase64Url(match[2]!) };
}

export function sharedPath(share: SheetShare, mediaId?: string): string {
  const path = `/api/v1/shared-sheets/${encodeURIComponent(share.id)}`;
  return mediaId === undefined ? path : `${path}/media/${encodeURIComponent(mediaId)}`;
}

export async function shareBodyDigest(body: Uint8Array): Promise<string> {
  return toBase64Url(await sha256(body));
}

function signedMessage(method: string, path: string, headers: Headers): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify([
    "txt/v1/sheet-request", method, path, headers.get("x-txt-share-time"),
    headers.get("x-txt-share-body"), headers.get("if-match"),
    headers.get("if-none-match"), headers.get("range"), headers.get("if-range"),
  ]));
}

export async function signedShareHeaders(
  share: SheetShare, method: string, path: string, headers: Headers, body?: string,
): Promise<Headers> {
  headers.set("x-txt-share-time", String(Date.now()));
  if (body !== undefined) headers.set("x-txt-share-body", await shareBodyDigest(new TextEncoder().encode(body)));
  const signature = await crypto.subtle.sign(SIGN, share.signingKey, signedMessage(method, path, headers));
  headers.set("x-txt-share-signature", toBase64Url(new Uint8Array(signature)));
  return headers;
}

export function importSharePublicKey(raw: ArrayBuffer): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, ALGORITHM, false, ["verify"]);
}

export async function verifyShareRequest(request: Request, publicKey: ArrayBuffer, now: number): Promise<boolean> {
  const headers = request.headers;
  const time = headers.get("x-txt-share-time") ?? "";
  const signature = headers.get("x-txt-share-signature") ?? "";
  if (!/^\d{13}$/.test(time) || Math.abs(now - Number(time)) > 120000 || !/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    return false;
  }
  try {
    return await crypto.subtle.verify(
      SIGN, await importSharePublicKey(publicKey), new Uint8Array(fromBase64Url(signature)),
      signedMessage(request.method, new URL(request.url).pathname, headers),
    );
  } catch {
    return false;
  }
}
