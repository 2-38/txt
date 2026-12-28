/** What a picture of a video asks the Service Worker for before any element does (spec §11.6). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VideoStills, fetchIndex } from "../../apps/web/src/app/video-still.ts";
import type { VideoStill } from "../../apps/web/src/app/video-still.ts";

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

/**
 * What an element does with the film after its size is known, and what the
 * Service Worker says about the bytes: only the two together tell a file
 * without a picture from one that could not be read this time.
 */
interface Film { does: "picture" | "error" | "silence"; missing?: "failed" | "arriving" | "no answer" }

describe("spec: a video without a picture yet", () => {
  let film: Film;
  let attempts: number;
  let shown: VideoStill[];
  let win: EventTarget;

  /** Lets `seconds` pass, with the messages that go back and forth meanwhile. */
  const pass = async (seconds: number): Promise<void> => {
    for (let at = 0; at < seconds * 10; at++) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    [film, attempts, shown, win] = [{ does: "picture" }, 0, [], new EventTarget()];
    class Player extends EventTarget {
      dataset = { swMedia: "m" };
      isConnected = true;
      paused = true;
      readyState = 0;
      clientWidth = 160;
      getAttribute = (): string => "/_local/media/m";
      hasAttribute = (): boolean => true;
      getBoundingClientRect = () => ({ top: 0, bottom: 90 });
    }
    class Reading extends EventTarget {
      videoWidth = 160;
      videoHeight = 90;
      duration = 6;
      set src(_url: string) { attempts += 1; setTimeout(() => this.dispatchEvent(new Event("loadedmetadata")), 1); }
      set currentTime(_second: number) {
        if (film.does !== "silence") setTimeout(() => this.dispatchEvent(new Event(film.does === "picture" ? "seeked" : "error")), 1);
      }
      removeAttribute(): void {}
      load(): void {}
    }
    const picture = {
      getContext: () => ({ drawImage: () => undefined, getImageData: () => ({ data: new Uint8ClampedArray(4).fill(200) }) }),
      toBlob: (done: (blob: Blob) => void) => done(new Blob(["picture"])),
    };
    const page = Object.assign(new EventTarget(), {
      hidden: false, querySelectorAll: () => [],
      createElement: (tag: string) => (tag === "video" ? new Reading() : { ...picture }),
    });
    vi.stubGlobal("document", page);
    vi.stubGlobal("window", Object.assign(win, { innerHeight: 800, devicePixelRatio: 1, matchMedia: () => ({ matches: false }) }));
    let near!: (entries: object[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: typeof near) { near = callback; }
      observe(): void {}
      unobserve(): void {}
    });
    vi.stubGlobal("navigator", { serviceWorker: { controller: {
      postMessage: (_message: unknown, ports: MessagePort[] = []) => {
        if (film.missing !== "no answer") ports[0]?.postMessage({ type: "txt-still-read", missing: film.missing });
      },
    } } });
    vi.stubGlobal("fetch", async () => new Response(new Uint8Array(16), { status: 206 }));

    const stills = new VideoStills(() => true);
    const player = new Player();
    stills.watch(player as unknown as HTMLVideoElement, (still) => shown.push(still));
    film = { does: "error", missing: "failed" };
    near([{ target: player, isIntersecting: true }]);
  });
  afterEach(() => vi.useRealTimers());

  it.each<Film>([
    { does: "error", missing: "failed" },
    { does: "silence", missing: "failed" },
    { does: "error", missing: "no answer" }, // the worker of the version before
  ])("is asked for again for as long as the line is to blame, and keeps its size: $does, $missing", async (broken) => {
    film = broken;
    await pass(120);
    expect(attempts).toBeGreaterThan(3);
    expect(shown.length).toBeGreaterThan(0);
    for (const still of shown) expect(still).toEqual({ width: 160, height: 90, picture: null });
    film = { does: "picture" };
    const before = attempts;
    win.dispatchEvent(new Event("online"));
    await pass(25);
    expect(attempts).toBe(before + 1);
    expect(shown.at(-1)!.picture).toBeInstanceOf(Blob);
  });

  it.each<Film>([
    { does: "error" },
    { does: "silence" },
    { does: "error", missing: "arriving" }, // refused before it had all been read
  ])("is asked twice and never again when the file was read and has none: $does, $missing", async (empty) => {
    film = empty;
    await pass(120);
    expect(attempts).toBe(2);
    win.dispatchEvent(new Event("online"));
    await pass(60);
    expect(attempts).toBe(2);
  });

  it("does not keep a slow line busy for ever, but is asked for again when that may have changed", async () => {
    film = { does: "silence", missing: "arriving" };
    await pass(200);
    expect(attempts).toBe(2);
    film = { does: "picture" };
    win.dispatchEvent(new Event("online"));
    await pass(5);
    expect(shown.at(-1)!.picture).toBeInstanceOf(Blob);
  });
});
