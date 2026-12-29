/**
 * The picture a video shows before it is played (spec §11.6).
 *
 * iOS Safari draws nothing for a player with preload=none, and a player that
 * is told to load reads the whole file. So the player is left alone: a second,
 * short-lived element, never part of the page, reads just enough for one
 * picture, which becomes the player's poster.
 */

export interface VideoStill {
  width: number;
  height: number;
  picture: Blob | null;
}

/**
 * Seconds to look at. Clips often fade in from black; the first picture that
 * is not black wins. The first look is just past the start: for the very start
 * iOS Safari buffers seconds of the film, for any later point one picture.
 */
const LOOK_AT = [0.1, 1, 3];
const TIMEOUT_MS = 20_000;
/** On a busy machine Chromium says it has moved to a place a moment before it can draw it. */
const DRAWS_WITHIN_MS = 500;
/** So long the Service Worker may take to say what it has read. */
const ANSWER_MS = 1_000;
/** A file that was read and gave no picture is asked once more, not for ever. */
const MAX_BLANKS = 2;
/** Films of many hours carry a larger index; a picture is not worth that much data. */
const MAX_INDEX_BYTES = 5 * 1024 * 1024;

/**
 * Has the Service Worker fetch what a picture needs before an element asks for
 * it: the start of the file and, in an MP4 or MOV, the index (`moov`), which
 * recorders write at the end. Safari judges the line by the first answers; on
 * one slower than the film it would hold back a picture it already has until
 * it has read seconds of the film, or for good. False when a picture would
 * cost too much; rejects when the file cannot be read just now.
 */
export async function fetchIndex(src: string, signal: AbortSignal): Promise<boolean> {
  const read = async (from: number, bytes: number): Promise<DataView | null> => {
    const response = await fetch(src, { headers: { range: `bytes=${from}-${from + bytes - 1}` }, signal });
    if (response.status === 416) return null; // past the end
    if (!response.ok) throw new Error(`media ${response.status}`);
    return new DataView(await response.arrayBuffer());
  };
  // An MP4 or MOV is a row of boxes: a size, a four-letter type, the content.
  for (let at = 0, boxes = 0; boxes < 8; boxes++) {
    const head = await read(at, 16);
    if (!head || head.byteLength < 16) return true;
    const type = String.fromCharCode(...new Uint8Array(head.buffer, 4, 4));
    if (at === 0 && type !== "ftyp") return true;
    const size = head.getUint32(0) === 1 ? Number(head.getBigUint64(8)) : head.getUint32(0);
    if (type === "moov") {
      if (size > MAX_INDEX_BYTES) return false;
      await read(at, size);
      return true;
    }
    if (size < 8) return true;
    at += size;
  }
  return true;
}

/** The element has said nothing at all, as against an error of its own. */
class Late extends Error {}

function next(video: HTMLVideoElement, event: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const listening = new AbortController();
    const settle = (done: () => void) => () => { listening.abort(); clearTimeout(timer); done(); };
    const fail = settle(() => reject(new Error(`no ${event}`)));
    const timer = setTimeout(settle(() => reject(new Late(`no ${event} in time`))), TIMEOUT_MS);
    video.addEventListener(event, settle(resolve), { signal: listening.signal });
    video.addEventListener("error", fail, { signal: listening.signal });
    signal.addEventListener("abort", fail, { signal: listening.signal });
    if (signal.aborted) fail();
  });
}

/** "nothing": no pixel was drawn at all, which is not a black picture. */
function look(picture: HTMLCanvasElement): "nothing" | "black" | "picture" {
  const small = document.createElement("canvas");
  small.width = small.height = 16;
  const context = small.getContext("2d")!;
  context.drawImage(picture, 0, 0, 16, 16);
  const { data } = context.getImageData(0, 0, 16, 16);
  if (data.every((value) => value === 0)) return "nothing";
  return data.every((value, index) => index % 4 === 3 || value < 32) ? "black" : "picture";
}

/**
 * Rejects when there is no picture, with the reason: a file without one, or
 * one that could not be read on. `onSize` hears the size as soon as it is
 * known, also when no picture follows.
 */
export async function takeVideoStill(
  src: string,
  maxWidth: number,
  signal: AbortSignal,
  onSize: (still: VideoStill) => void,
): Promise<VideoStill> {
  const video = document.createElement("video");
  const canvas = document.createElement("canvas");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  try {
    const known = next(video, "loadedmetadata", signal);
    video.src = src;
    await known;
    const { videoWidth: width, videoHeight: height } = video;
    if (!width || !height) throw new Error("no picture in this file");
    onSize({ width, height, picture: null });
    const scale = Math.min(1, maxWidth / width);
    let drawn = false;
    try {
      for (const second of LOOK_AT) {
        if (drawn && second >= video.duration) break;
        // iOS decodes a picture for a seek, not for loading alone.
        const reached = next(video, "seeked", signal);
        video.currentTime = second;
        await reached;
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        const until = performance.now() + DRAWS_WITHIN_MS;
        let seen: ReturnType<typeof look>;
        for (;;) {
          canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
          seen = look(canvas);
          if (seen !== "nothing" || performance.now() >= until || signal.aborted) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        drawn = true;
        if (seen === "picture") break;
      }
    } catch (error) {
      if (!drawn) throw error; // what was drawn so far is still worth showing
    }
    const picture = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.8));
    return { width, height, picture };
  } finally {
    // Ends the transfer and frees the decoder and the pixels now, not at some later collection.
    video.removeAttribute("src");
    video.load();
    canvas.width = canvas.height = 0;
  }
}

interface Watched {
  near: boolean;
  /** Failures in a row; each makes the pause before the next attempt longer. */
  misses: number;
  /** When the next attempt may start (`Date.now()`). */
  due: number;
  /** How often the file was read and gave no picture. */
  blanks: number;
  /** How often the line was alive and too slow, since the last sign that this may have changed. */
  slow: number;
  show: (still: VideoStill) => void;
}

/**
 * Takes the pictures of the videos near the screen: one at a time, the one
 * nearest its middle first, only while the editor is at rest, and never while
 * the line is needed for something the reader has started.
 */
export class VideoStills {
  private readonly watched = new Map<HTMLVideoElement, Watched>();
  private readonly atRest: () => boolean;
  private busy = false;
  private attempt: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const state = this.watched.get(entry.target as HTMLVideoElement);
      if (!state) continue;
      if (entry.isIntersecting && !state.near) renew(state);
      state.near = entry.isIntersecting;
    }
    void this.run();
  }, { rootMargin: "100% 0px" }); // the read-ahead images have

  constructor(atRest: () => boolean) {
    this.atRest = atRest;
    const run = (): void => void this.run();
    window.addEventListener("online", () => this.retry());
    document.addEventListener("visibilitychange", () => this.retry());
    document.addEventListener("play", () => { if (startedMedia()) this.attempt?.abort(); }, true);
    for (const event of ["playing", "pause", "ended", "error"]) document.addEventListener(event, run, true);
  }

  watch(player: HTMLVideoElement, show: (still: VideoStill) => void): void {
    this.watched.set(player, { near: false, misses: 0, due: 0, blanks: 0, slow: 0, show });
    this.observer.observe(player);
  }

  /** Something changed that may let a failed attempt succeed now. */
  retry(): void {
    for (const [player, state] of this.watched) {
      if (player.isConnected) renew(state);
      else this.forget(player);
    }
    void this.run();
  }

  private forget(player: HTMLVideoElement): void {
    this.watched.delete(player);
    this.observer.unobserve(player);
  }

  /** True once the editor may be touched (spec §9.1), false when the node is gone by then. */
  async mayShow(node: Node): Promise<boolean> {
    while (node.isConnected && !this.atRest()) await new Promise((resolve) => setTimeout(resolve, 50));
    return node.isConnected;
  }

  /** The players near the screen that lack a picture and could load one, the nearest to its middle first. */
  private wanting(): [HTMLVideoElement, Watched][] {
    const offset = (player: HTMLVideoElement): number => {
      const { top, bottom } = player.getBoundingClientRect();
      return Math.abs(top + bottom - window.innerHeight);
    };
    return [...this.watched]
      .filter(([player, { near }]) => near && player.hasAttribute("src") && player.readyState < 2)
      .sort(([a], [b]) => offset(a) - offset(b));
  }

  private async run(): Promise<void> {
    if (this.busy || document.hidden || savesData()) return;
    this.busy = true;
    try {
      while (!startedMedia()) {
        const [player, state] = this.wanting().find(([, { due }]) => due <= Date.now()) ?? [];
        if (!player || !state) break;
        if (!await this.mayShow(player)) { this.forget(player); continue; }
        // Waiting for the editor may have outlasted the source, or this player's need.
        const src = player.getAttribute("src");
        if (src && !startedMedia()) await this.take(player, state, `${src}?still`);
      }
    } finally {
      this.busy = false;
    }
    clearTimeout(this.timer);
    const due = Math.min(...this.wanting().map(([, state]) => state.due));
    if (due < Infinity && !startedMedia()) this.timer = setTimeout(() => void this.run(), Math.max(0, due - Date.now()));
  }

  private async take(player: HTMLVideoElement, state: Watched, src: string): Promise<void> {
    const { signal } = this.attempt = new AbortController();
    const show = async (still: VideoStill): Promise<void> => {
      if (await this.mayShow(player)) state.show(still);
    };
    const width = Math.ceil(player.clientWidth * window.devicePixelRatio);
    const readable = await fetchIndex(src, signal).catch(() => null);
    let late = false;
    const still = readable
      ? await takeVideoStill(src, width, signal, (size) => void show(size)).catch((error) => { late = error instanceof Late; })
      : undefined;
    this.attempt = null;
    const missing = endReading(player);
    if (still?.picture) {
      await show(still);
      this.forget(player);
    } else if (!signal.aborted) {
      const lost = readable === null ? "failed" : readable ? await missing : undefined;
      // An element with an error of its own did not wait for more: it is the file.
      if (lost === "arriving" && late) state.slow += 1;
      else if (lost !== "failed") state.blanks += readable ? 1 : MAX_BLANKS;
      state.misses += 1;
      state.due = Math.max(state.blanks, state.slow) < MAX_BLANKS
        ? Date.now() + Math.min(30_000, 1000 * 2 ** state.misses) : Infinity;
    }
  }
}

/**
 * Ends the reading for a picture (iOS Safari often reads on for an element
 * that is gone) and asks what of it has not arrived. The element cannot tell:
 * a lost line is one error in Safari, another in Chromium, or no word at all,
 * just as a film it cannot show. No answer counts as not read.
 */
function endReading(player: HTMLVideoElement): Promise<"arriving" | "failed" | undefined> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const answer = (missing?: "arriving" | "failed"): void => { clearTimeout(timer); port1.close(); resolve(missing); };
    const timer = setTimeout(answer, ANSWER_MS, "failed");
    port1.onmessage = ({ data }: MessageEvent) => answer(data.missing);
    navigator.serviceWorker?.controller?.postMessage({
      type: "txt-still-done", mediaId: player.dataset.swMedia, playing: !player.paused,
    }, [port2]);
  });
}

function renew(state: Watched): void {
  if (state.blanks >= MAX_BLANKS) return;
  state.slow = 0;
  state.misses = 0;
  state.due = 0;
}

/** A film is running, or a sound has been started and is not heard yet. */
function startedMedia(): boolean {
  return [...document.querySelectorAll<HTMLMediaElement>("video, audio")].some((player) =>
    !player.paused && !player.ended && !player.error && (player instanceof HTMLVideoElement || player.readyState < 3));
}

/** The reader asked for less data; the frame then says enough. */
function savesData(): boolean {
  return (navigator as { connection?: { saveData?: boolean } }).connection?.saveData === true
    || window.matchMedia("(prefers-reduced-data: reduce)").matches;
}
