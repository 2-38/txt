import { expect, it } from "vitest";
import { createSheetLink, MAX_LINK_TEXT_BYTES, openSheetLink } from "../../packages/protocol/src/sheet-link.ts";
import {
  openShareURL, prepareShareURL, sharedPath, signedShareHeaders, verifyShareRequest,
} from "../../packages/protocol/src/sheet-share.ts";
import { fromBase64Url } from "../../packages/protocol/src/base64url.ts";

it("round trips a maximum-size Unicode import and authenticates its ciphertext", async () => {
  const text = "あ".repeat(1365) + "\n";
  expect(new TextEncoder().encode(text)).toHaveLength(MAX_LINK_TEXT_BYTES);
  const url = new URL(await createSheetLink("https://txt.2-38.com", text));
  expect(url.pathname + url.search).toMatch(/^\/sheet\/[a-f0-9-]{36}$/);
  expect(url.hash).not.toContain("あ");
  expect(await openSheetLink(url.hash)).toBe(text);
  const separator = url.hash.lastIndexOf(".") + 1;
  const changed = url.hash.slice(0, separator)
    + (url.hash[separator] === "A" ? "B" : "A") + url.hash.slice(separator + 1);
  await expect(openSheetLink(changed)).rejects.toThrow();
  await expect(createSheetLink(url.origin, text + "a")).rejects.toThrow(RangeError);
});

it("binds a share signature to its method, resource, digest, range, and time", async () => {
  const root = new Uint8Array(32).fill(7);
  const link = await prepareShareURL("https://txt.2-38.com", root);
  const parsed = await openShareURL(new URL(link.url).hash);
  expect(parsed.root).toEqual(root);
  expect(link.id).toBe(parsed.share.id);
  const path = sharedPath(parsed.share);
  const headers = await signedShareHeaders(parsed.share, "PUT", path, new Headers({
    "if-match": '"original"', range: "bytes=0-5",
  }), "{}");
  const url = "https://txt.2-38.com" + path;
  const publicKey = new Uint8Array(fromBase64Url(link.publicKey)).buffer;
  const request = new Request(url, { method: "PUT", headers });
  const now = Date.now();
  expect(await verifyShareRequest(request, publicKey, now)).toBe(true);
  expect(await verifyShareRequest(request, publicKey, now + 121000)).toBe(false);
  expect(await verifyShareRequest(new Request(url, { headers }), publicKey, now)).toBe(false);
  expect(await verifyShareRequest(new Request(url + "/other", { method: "PUT", headers }), publicKey, now)).toBe(false);
  for (const name of ["if-match", "x-txt-share-body", "range"]) {
    const changed = new Headers(headers);
    changed.set(name, "other");
    expect(await verifyShareRequest(new Request(url, { method: "PUT", headers: changed }), publicKey, now)).toBe(false);
  }
});
