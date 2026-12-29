/**
 * The encrypted drafts on the device (spec §10.6): each can be opened again,
 * a tab that nobody can see is not taken for a closed one, and a device that
 * never answers counts as one that refuses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DraftRecord } from "../../apps/web/src/app/drafts.ts";

type Request = { result?: unknown; error?: unknown; onsuccess?: () => void; onerror?: () => void };

/** IndexedDB as far as it is used here. */
class Device {
  readonly records = new Map<string, DraftRecord>();
  hangs: "open" | "transaction" | null = null;
  private stuck: Array<() => void> = [];

  open(): Request {
    const request: Request = { result: { transaction: () => this.transaction(), close: () => undefined } };
    this.answer("open", () => request.onsuccess?.());
    return request;
  }

  /** What hung goes on after all. */
  wake(): void {
    this.hangs = null;
    for (const go of this.stuck.splice(0)) go();
  }

  private answer(step: "open" | "transaction", go: () => void): void {
    if (this.hangs === step) this.stuck.push(go);
    else queueMicrotask(go);
  }

  private transaction() {
    let work = (): unknown => undefined;
    let isAborted = false;
    const request: Request = {};
    const transaction = {
      error: null, oncomplete: () => undefined, onabort: () => undefined,
      abort: () => { isAborted = true; queueMicrotask(() => transaction.onabort()); },
      objectStore: () => ({
        put: (record: DraftRecord) => { work = () => void this.records.set(record.tabId, record); return request; },
        get: (key: string[]) => { work = () => this.records.get(key[2]!); return request; },
        getAll: () => { work = () => [...this.records.values()]; return request; },
      }),
    };
    this.answer("transaction", () => {
      if (isAborted) return;
      request.result = work();
      transaction.oncomplete();
    });
    return transaction;
  }
}

const SHEET = { vaultKey: new Uint8Array(32).fill(7), accountId: "11111111-1111-4111-8111-111111111111", documentId: "22222222-2222-4222-8222-222222222222", keyVersion: 1 };
const draftOf = (plaintextDocument: string) => ({ ...SHEET, plaintextDocument, baseEtag: null, mutationIds: [] as string[], provisional: false });

describe("drafts on the device", () => {
  let device: Device;
  const openPage = async () => {
    vi.resetModules();
    return import("../../apps/web/src/app/drafts.ts");
  };
  const inTab = (name: string): void => {
    const storage = new Map([["txt-tab-id", name]]);
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    });
  };
  beforeEach(() => {
    device = new Device();
    vi.stubGlobal("indexedDB", device);
    vi.stubGlobal("IDBKeyRange", { bound: () => undefined });
    vi.stubGlobal("navigator", {});
    inTab("first");
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("spec: a draft can be opened though its tab got another name while it was written", async () => {
    const page = await openPage();
    const written = page.saveDraft(draftOf("text"));
    await page.claimTab(true); // a tab that comes back and finds its name taken
    await written;
    expect((await page.loadDraft({ ...SHEET, sceneId: "first" }))?.documentJson).toBe("text");
  });

  it("spec: an open tab that could not hold its name is never surely gone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // The names are not given out in time, yet the browser says which are held: none.
    vi.stubGlobal("navigator", { locks: {
      request: (_name: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }),
      query: () => Promise.resolve({ held: [], pending: [] }),
    } });
    const page = await openPage();
    const claimed = page.claimTab();
    await vi.advanceTimersByTimeAsync(3_000);
    await claimed;
    await page.saveDraft(draftOf("still being written"));

    inTab("second");
    const left = () => page.loadLeftDrafts({ ...SHEET, scope: "" });
    expect(await left()).toEqual([]);
    vi.setSystemTime(Date.now() + 61_000);
    expect(await left()).toMatchObject([{ documentJson: "still being written", gone: false }]);
  });

  it("spec: a draft names every save that is unanswered, and one of an earlier version the one it knew", async () => {
    const page = await openPage();
    await page.saveDraft({ ...draftOf("text"), mutationIds: ["one", "two"] });
    expect((await page.loadDraft(SHEET))?.mutationIds).toEqual(["one", "two"]);
    const record = device.records.get("first")!;
    expect(record.mutationId).toBe("two"); // what a tab with the earlier version looks at

    const { mutationIds: _, ...earlier } = record;
    device.records.set("first", earlier);
    expect((await page.loadDraft(SHEET))?.mutationIds).toEqual(["two"]);
    device.records.set("first", { ...earlier, mutationId: null });
    expect((await page.loadDraft(SHEET))?.mutationIds).toEqual([]);
  });

  it.each(["open", "transaction"] as const)("spec: a device that never answers refuses, and writes nothing late (%s)", async (step) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const page = await openPage();
    device.hangs = step;
    let outcome = "waiting";
    void page.saveDraft(draftOf("old")).then(() => { outcome = "stored"; }, () => { outcome = "refused"; });
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
      expect(outcome).toBe("refused");
    }, { timeout: 1_000 });

    device.hangs = null;
    await page.saveDraft(draftOf("new"));
    device.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect((await page.loadDraft(SHEET))?.documentJson).toBe("new");
  });
});
