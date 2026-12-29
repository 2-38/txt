/**
 * The name a tab holds while its text is on the page (spec §10.6). Whose name
 * is free has no page any more; two open tabs never have the same one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Web Locks as far as they are used here; one for all "tabs" of the test. */
class Locks {
  readonly held = new Map<string, () => void>();
  private waiting: Array<{ name: string; start: () => void }> = [];

  request(name: string, { signal }: { signal: AbortSignal }, hold: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = (): void => {
        this.held.set(name, () => undefined);
        void hold().then(() => {
          this.held.delete(name);
          resolve();
          const next = this.waiting.findIndex((entry) => entry.name === name);
          if (next >= 0) this.waiting.splice(next, 1)[0]!.start();
        });
      };
      if (!this.held.has(name)) { start(); return; }
      const entry = { name, start };
      this.waiting.push(entry);
      signal.addEventListener("abort", () => {
        if (!this.waiting.includes(entry)) return; // it is held by now
        this.waiting = this.waiting.filter((other) => other !== entry);
        reject(signal.reason);
      });
    });
  }
}

type Drafts = typeof import("../../apps/web/src/app/drafts.ts");

/** A page of its own: the module is loaded anew, the browser is the same. */
async function openTab(storage: Map<string, string>): Promise<Drafts & { inTab<T>(work: () => T): T }> {
  vi.resetModules();
  const drafts = await import("../../apps/web/src/app/drafts.ts");
  const inTab = <T>(work: () => T): T => {
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    });
    return work();
  };
  return { ...drafts, inTab };
}

describe("claimTab", () => {
  let locks: Locks;
  beforeEach(() => {
    vi.useFakeTimers();
    locks = new Locks();
    vi.stubGlobal("navigator", { locks });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const names = (): string[] => [...locks.held.keys()];

  it("spec: a name is held while the text is on the page, and free after the lock", async () => {
    const storage = new Map<string, string>();
    const tab = await openTab(storage);
    await tab.inTab(() => Promise.all([tab.claimTab(), tab.claimTab()])); // twice does not wait for itself
    const name = tab.inTab(() => tab.tabId());
    expect(names()).toEqual([`txt-tab:${name}`]);
    tab.releaseTab();
    await vi.advanceTimersByTimeAsync(0);
    expect(names()).toEqual([]);
    await tab.inTab(() => tab.claimTab());
    expect(names()).toEqual([`txt-tab:${name}`]); // the same tab, the same drafts
  });

  it("spec: a duplicated tab, which comes with a copy of the name, gets one of its own", async () => {
    const storage = new Map<string, string>();
    const first = await openTab(storage);
    await first.inTab(() => first.claimTab());
    const name = first.inTab(() => first.tabId());

    const copy = new Map(storage);
    const second = await openTab(copy);
    const claimed = second.inTab(() => second.claimTab());
    await vi.advanceTimersByTimeAsync(1_500);
    await claimed;
    expect(second.inTab(() => second.tabId())).not.toBe(name);
    expect(first.inTab(() => first.tabId())).toBe(name);
    expect(names()).toHaveLength(2);
  });

  it("spec: a reload keeps the name, though the page before it is slow to go", async () => {
    const storage = new Map<string, string>();
    const before = await openTab(storage);
    await before.inTab(() => before.claimTab());
    const name = before.inTab(() => before.tabId());

    const after = await openTab(storage);
    const claimed = after.inTab(() => after.claimTab());
    await vi.advanceTimersByTimeAsync(300);
    before.releaseTab();
    await vi.advanceTimersByTimeAsync(0);
    await claimed;
    expect(after.inTab(() => after.tabId())).toBe(name);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(names()).toEqual([`txt-tab:${name}`]);
  });

  it("spec: where the browser keeps nothing for a page, the page still has a name, and one only", async () => {
    vi.stubGlobal("sessionStorage", undefined);
    vi.resetModules();
    const tab = await import("../../apps/web/src/app/drafts.ts");
    const refuse = (): never => { throw new DOMException("blocked", "SecurityError"); };
    for (const storage of [{ getItem: refuse, setItem: refuse }, { getItem: () => null, setItem: refuse }]) {
      vi.stubGlobal("sessionStorage", storage);
      await tab.claimTab();
      const name = tab.tabId();
      expect(tab.tabId()).toBe(name);
      expect(names()).toEqual([`txt-tab:${name}`]);
      await tab.claimTab(true);
      expect(tab.tabId()).not.toBe(name);
    }
  });

  it("spec: a browser without such names, or one that refuses them, holds nothing up", async () => {
    for (const none of [{}, { locks: { request: () => Promise.reject(new DOMException("no", "SecurityError")) } }]) {
      vi.stubGlobal("navigator", none);
      const tab = await openTab(new Map());
      const name = tab.inTab(() => tab.tabId());
      await tab.inTab(() => tab.claimTab());
      expect(tab.inTab(() => tab.tabId())).toBe(name);
    }
  });
});
