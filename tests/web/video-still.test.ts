/** What a picture of a video asks the Service Worker for before any element does (spec §11.6). */
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchIndex } from "../../apps/web/src/app/video-still.ts";

/** A file of boxes; only their heads and the bytes asked for are ever made. */
function serve(boxes: [type: string, size: number, wide?: boolean][]): string[] {
  const asked: string[] = [];
  const total = boxes.reduce((sum, [, size]) => sum + size, 0);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("/_local/media/m?still");
    const range = new Headers(init.headers).get("range")!;
    asked.push(range.slice("bytes=".length));
    const [from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!.slice(1).map(Number) as [number, number];
    if (from >= total) return new Response(null, { status: 416 });
    const body = new Uint8Array(Math.min(to + 1, total) - from);
    let at = 0;
    for (const [type, size, wide] of boxes) {
      if (at === from) {
        const view = new DataView(body.buffer);
        view.setUint32(0, wide ? 1 : size);
        new TextEncoder().encodeInto(type, body.subarray(4));
        if (wide) view.setBigUint64(8, BigInt(size));
      }
      at += size;
    }
    return new Response(body, { status: 206 });
  });
  return asked;
}
const index = (signal = new AbortController().signal) => fetchIndex("/_local/media/m?still", signal);

afterEach(() => vi.unstubAllGlobals());

describe("spec: the index of a video is fetched before its picture is asked for", () => {
  it("finds the index at the end of an iPhone recording, past a film of any length", async () => {
    const asked = serve([["ftyp", 20], ["wide", 8], ["mdat", 6_000_000_000, true], ["moov", 700_000]]);
    expect(await index()).toBe(true);
    expect(asked).toEqual(["0-15", "20-35", "28-43", "6000000028-6000000043", "6000000028-6000700027"]);
  });

  it("reads nothing beyond the index when it is at the front", async () => {
    const asked = serve([["ftyp", 32], ["moov", 30_000], ["mdat", 5_000_000]]);
    expect(await index()).toBe(true);
    expect(asked).toEqual(["0-15", "32-47", "32-30031"]);
  });

  it("leaves other formats and broken files to the element", async () => {
    let asked = serve([["\x1f\x43\xb6\x75", 900_000]]);
    expect(await index()).toBe(true);
    expect(asked).toEqual(["0-15"]);
    asked = serve([["ftyp", 20], ["mdat", 0]]);
    expect(await index()).toBe(true);
    asked = serve([["ftyp", 20], ["mdat", 4000]]);
    expect(await index()).toBe(true);
    expect(asked.at(-1)).toBe("4020-4035");
    asked = serve([["ftyp", 20], ...Array.from({ length: 100 }, (): [string, number] => ["free", 8])]);
    expect(await index()).toBe(true);
    expect(asked.length).toBeLessThan(10);
  });

  it("does not pay for a picture whose index alone is many megabytes", async () => {
    const asked = serve([["ftyp", 20], ["mdat", 4000], ["moov", 9_000_000]]);
    expect(await index()).toBe(false);
    expect(asked.at(-1)).toBe("4020-4035");
  });

  it("says when the file cannot be read just now", async () => {
    vi.stubGlobal("fetch", async () => new Response("not found", { status: 404 }));
    await expect(index()).rejects.toThrow();
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({ start: (c) => c.error(new Error("line")) }), { status: 206 }));
    await expect(index()).rejects.toThrow();
  });
});
