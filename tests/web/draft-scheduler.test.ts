/**
 * Draft persistence scheduling (spec §9.8, §10.6): snapshots are coalesced
 * instead of being taken per keystroke, writes never overlap, and a write that
 * was superseded can never land after a newer write or after a clear.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DraftScheduler } from "../../apps/web/src/app/draft-scheduler.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => { resolve = accept; });
  return { promise, resolve };
}

describe("DraftScheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("spec: a burst of changes takes one snapshot, of the latest content", async () => {
    let content = "";
    const written: string[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => { const snapshot = content; return async () => { written.push(snapshot); }; },
      clear: async () => undefined,
    });
    for (const next of ["a", "ab", "abc", "abcd"]) {
      content = next;
      scheduler.noteChange();
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(written).toEqual(["abcd"]);
  });

  it("spec: continuous typing still persists at least once per window", async () => {
    let content = "";
    const written: string[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => { const snapshot = content; return async () => { written.push(snapshot); }; },
      clear: async () => undefined,
    });
    for (let index = 0; index < 20; index++) {
      content += "x";
      scheduler.noteChange();
      await vi.advanceTimersByTimeAsync(50);
    }
    // 1 s of typing every 50 ms: a trailing-only debounce would have written nothing.
    expect(written.length).toBeGreaterThanOrEqual(4);
    expect(written.length).toBeLessThanOrEqual(6);
  });

  it("spec: flush persists immediately and writes never overlap or go backwards", async () => {
    let content = "one";
    const gates = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    const finished: string[] = [];
    let active = 0;
    let maxActive = 0;
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => {
        const snapshot = content;
        const gate = gates[started.length]!;
        return async () => {
          started.push(snapshot);
          active += 1;
          maxActive = Math.max(maxActive, active);
          await gate.promise;
          active -= 1;
          finished.push(snapshot);
        };
      },
      clear: async () => undefined,
    });
    scheduler.noteChange();
    const first = scheduler.flush();
    await Promise.resolve();
    expect(started).toEqual(["one"]);

    // Two more changes arrive while the first write is still in flight: only
    // the newest is worth writing.
    content = "two";
    scheduler.noteChange();
    void scheduler.flush();
    content = "three";
    scheduler.noteChange();
    const last = scheduler.flush();
    await Promise.resolve();
    expect(started).toEqual(["one"]);

    gates[0]!.resolve();
    gates[1]!.resolve();
    gates[2]!.resolve();
    await first;
    await last;
    expect(finished).toEqual(["one", "three"]);
    expect(maxActive).toBe(1);
  });

  it("keeps navigation protection until the newest draft commits", async () => {
    const first = deferred();
    const second = deferred();
    const durability = vi.fn();
    const capture = vi.fn()
      .mockReturnValueOnce(() => first.promise)
      .mockReturnValueOnce(() => second.promise);
    const scheduler = new DraftScheduler({
      delayMs: 200, capture, clear: async () => undefined, onDurable: durability,
    });
    scheduler.noteChange();
    const stored = scheduler.flush();
    await Promise.resolve();
    scheduler.noteChange();
    first.resolve();
    await stored;
    expect(durability.mock.calls).toEqual([[false], [false]]);
    const latest = scheduler.flush();
    second.resolve();
    await latest;
    expect(durability.mock.calls).toEqual([[false], [false], [true]]);
  });

  it("spec: a clear cancels the pending snapshot and lands after the write in flight", async () => {
    const gate = deferred();
    const log: string[] = [];
    let content = "draft";
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => { const snapshot = content; return async () => { await gate.promise; log.push(`write:${snapshot}`); }; },
      clear: async () => { log.push("clear"); },
    });
    scheduler.noteChange();
    void scheduler.flush();
    await Promise.resolve();

    content = "newer";
    scheduler.noteChange();
    const cleared = scheduler.clear();
    gate.resolve();
    await cleared;
    await vi.advanceTimersByTimeAsync(1000);
    // The stale write finishes first, the clear is last, and the change that
    // the clear superseded is never written afterwards.
    expect(log).toEqual(["write:draft", "clear"]);
  });

  it("spec: cancel drops an uncaptured change but not a snapshot already taken", async () => {
    let content = "kept";
    const written: string[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => { const snapshot = content; return async () => { written.push(snapshot); }; },
      clear: async () => undefined,
    });
    scheduler.noteChange();
    const flushed = scheduler.flush();
    // The document is replaced (lock): a later snapshot would be of the wrong content.
    content = "";
    scheduler.noteChange();
    scheduler.cancel();
    await flushed;
    await vi.advanceTimersByTimeAsync(1000);
    expect(written).toEqual(["kept"]);
  });

  it("spec: a flush with nothing to write does not stop later writes or clears", async () => {
    const log: string[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => async () => { log.push("write"); },
      clear: async () => { log.push("clear"); },
    });
    // A clean page going to the background flushes with nothing pending.
    await scheduler.flush();
    scheduler.noteChange();
    await scheduler.flush();
    await scheduler.clear();
    expect(log).toEqual(["write", "clear"]);
  });

  it("continues to a pending clear when a write throws before returning a promise", async () => {
    const log: string[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => () => {
        log.push("write");
        void scheduler.clear();
        throw new Error("storage unavailable");
      },
      clear: async () => { log.push("clear"); },
    });
    scheduler.noteChange();
    await scheduler.flush();
    expect(log).toEqual(["write", "clear"]);
  });

  it("spec: a failed write does not stop later writes", async () => {
    const written: string[] = [];
    let fail = true;
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => async () => {
        if (fail) { fail = false; throw new Error("quota"); }
        written.push("ok");
      },
      clear: async () => undefined,
    });
    scheduler.noteChange();
    await scheduler.flush();
    scheduler.noteChange();
    await scheduler.flush();
    expect(written).toEqual(["ok"]);
  });

  it("spec: a flush tells whether the device holds the text, and tries again what it could not store (§6.4)", async () => {
    let content = "only here";
    let full = true;
    const written: string[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => {
        const snapshot = content;
        return async () => {
          if (full) throw new Error("quota");
          written.push(snapshot);
        };
      },
      clear: async () => undefined,
    });
    expect(await scheduler.flush()).toBe(true); // nothing to store
    scheduler.noteChange();
    expect(await scheduler.flush()).toBe(false);
    // Nothing was typed since, but the text is still only on the screen.
    expect(await scheduler.flush()).toBe(false);
    full = false;
    content = "only here, and more";
    expect(await scheduler.flush()).toBe(true);
    expect(await scheduler.flush()).toBe(true);
    expect(written).toEqual(["only here, and more"]);
  });

  it("spec: a flush does not claim the text is stored when more was typed while it was being written (§6.4)", async () => {
    let content = "first";
    const gate = deferred();
    const written: string[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => { const snapshot = content; return async () => { await gate.promise; written.push(snapshot); }; },
      clear: async () => undefined,
    });
    scheduler.noteChange();
    const flushed = scheduler.flush();
    await Promise.resolve();
    content = "first, and more";
    scheduler.noteChange();
    gate.resolve();
    expect(await flushed).toBe(false);
    expect(written).toEqual(["first"]);
    expect(await scheduler.flush()).toBe(true);
    expect(written).toEqual(["first", "first, and more"]);
  });

  it("spec: what the server holds is not taken for unstored text while its draft is still being deleted (§6.4)", async () => {
    const capture = vi.fn(() => async () => { throw new Error("quota"); });
    const deleted = deferred();
    const scheduler = new DraftScheduler({ delayMs: 200, capture, clear: () => deleted.promise });
    scheduler.noteChange();
    expect(await scheduler.flush()).toBe(false);
    // The save went through after all; logging out follows at once.
    void scheduler.clear();
    const flushed = scheduler.flush();
    deleted.resolve();
    expect(await flushed).toBe(true);
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("does not store again what the server holds, or what has left the page, after a failed write", async () => {
    const capture = vi.fn(() => async () => { throw new Error("quota"); });
    const scheduler = new DraftScheduler({
      delayMs: 200, capture, clear: async () => { throw new Error("quota"); },
    });
    scheduler.noteChange();
    await scheduler.flush();
    await scheduler.clear();
    expect(await scheduler.flush()).toBe(true);
    scheduler.noteChange();
    await scheduler.flush();
    scheduler.cancel();
    expect(await scheduler.flush()).toBe(true);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("spec: what the device refused is tried again though nobody types, and both are reported", async () => {
    let isFull = true;
    const written: string[] = [];
    const refused: boolean[] = [];
    const scheduler = new DraftScheduler({
      delayMs: 200,
      capture: () => async () => { if (isFull) throw new Error("quota"); written.push("text"); },
      clear: async () => undefined,
      onRefused: (value) => refused.push(value),
    });
    scheduler.noteChange();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(refused).toEqual([true]); // once, not with every try
    expect(scheduler.refused).toBe(true);
    isFull = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(written).toEqual(["text"]);
    expect(refused).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(written).toHaveLength(1);
  });

  it("spec: a text that has left the page is not written later under a name that is no longer its own", async () => {
    const capture = vi.fn(() => async () => { throw new Error("quota"); });
    const scheduler = new DraftScheduler({ delayMs: 200, capture, clear: async () => undefined });
    scheduler.noteChange();
    await vi.advanceTimersByTimeAsync(300);
    scheduler.cancel();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
