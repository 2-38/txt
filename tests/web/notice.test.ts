/** What ended while nobody waited for it is told where it can be read, and to nobody else (spec §21). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tellUntilRead } from "../../apps/web/src/app/notice.ts";

const READING_MS = 3_000;

/** A page with one place for words: `covered` by a question, and `words` that go when what they stood in is closed. */
function page() {
  const at = { covered: false, words: "", here: true, told: 0, over: false };
  const place = {
    isHere: () => at.here,
    isFree: () => !at.covered && (at.words === "" || at.words === "notice"),
    tell: () => { at.words = "notice"; at.told += 1; },
    isInSight: () => !at.covered && at.words === "notice",
    withdraw: () => { if (at.words === "notice") at.words = ""; },
  };
  void tellUntilRead(place, READING_MS).then(() => { at.over = true; });
  return at;
}

describe("a notice nobody waits for", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("spec: is told once when it can be read in peace", async () => {
    const at = page();
    await vi.advanceTimersByTimeAsync(10 * READING_MS);
    expect(at).toMatchObject({ told: 1, over: true });
  });

  it("is not told again when the words go by themselves after that time", async () => {
    const at = page();
    await vi.advanceTimersByTimeAsync(READING_MS);
    at.words = "";
    await vi.advanceTimersByTimeAsync(READING_MS);
    expect(at).toMatchObject({ told: 1, over: true });
  });

  // The link and its notice go for a question, which is answered before or after any moment one might look at.
  it.each([50, 100, 550, 950, 1_000, 1_050, 2_900])("spec: is told again when a question took its place after %i ms", async (after) => {
    for (const answered of [400, 450, 600, 950, 1_000, 1_050, 5_000]) {
      const at = page();
      await vi.advanceTimersByTimeAsync(after);
      Object.assign(at, { covered: true, words: "" });
      await vi.advanceTimersByTimeAsync(answered);
      expect(at.told).toBe(1);
      at.covered = false; // the link is back at once, without the notice
      await vi.advanceTimersByTimeAsync(50);
      expect(at).toMatchObject({ told: 2, words: "notice", over: false });
      await vi.advanceTimersByTimeAsync(READING_MS + 50);
      expect(at).toMatchObject({ told: 2, over: true });
    }
  });

  it("spec: is told again when what it stood in was closed and opened between two looks", async () => {
    const at = page();
    await vi.advanceTimersByTimeAsync(510);
    at.words = "";
    await vi.advanceTimersByTimeAsync(50);
    expect(at).toMatchObject({ told: 2, words: "notice" });
  });

  it("does not take the place of other words, which could not be read then", async () => {
    const at = page();
    await vi.advanceTimersByTimeAsync(200);
    at.words = "something else";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(at).toMatchObject({ told: 1, words: "something else" });
    at.words = "";
    await vi.advanceTimersByTimeAsync(50);
    expect(at).toMatchObject({ told: 2, words: "notice" });
  });

  it("spec: is not told again once it is no longer true, and leaves the words that say so", async () => {
    const at = page();
    await vi.advanceTimersByTimeAsync(1_000);
    Object.assign(at, { here: false, words: "what came of it" });
    await vi.advanceTimersByTimeAsync(50);
    expect(at).toMatchObject({ told: 1, words: "what came of it", over: true });
    at.words = "";
    await vi.advanceTimersByTimeAsync(2 * READING_MS);
    expect(at).toMatchObject({ told: 1, words: "" });
  });

  it.each(["while it stands there", "while a question covers it", "before it could be told"])("spec: goes with a lock %s, and is not told to whoever comes next", async (when) => {
    const at = page();
    if (when !== "while it stands there") at.covered = true;
    if (when !== "before it could be told") at.words = "notice";
    await vi.advanceTimersByTimeAsync(200);
    const { told } = at;
    at.here = false;
    await vi.advanceTimersByTimeAsync(50);
    at.covered = false;
    await vi.advanceTimersByTimeAsync(READING_MS);
    expect(at).toMatchObject({ told, words: "", over: true });
  });
});
