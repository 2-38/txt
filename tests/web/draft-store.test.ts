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
        delete: (key: string[]) => { work = () => void this.records.delete(key[2]!); return request; },
        getAll: () => { work = () => [...this.records.values()]; return request; },
        getAllKeys: () => {
          work = () => [...this.records.values()].map(({ accountId, documentId, tabId }) => [accountId, documentId, tabId]);
          return request;
        },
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

  it("spec: a page that comes back writes and deletes nothing under its old name while that is in doubt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The name was given to a duplicated tab in the meantime; every other one is free.
    vi.stubGlobal("navigator", { locks: { request: (name: string, { signal }: { signal: AbortSignal }, hold: () => Promise<void>) =>
      name === "txt-tab:first"
        ? new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); })
        : hold() } });
    const page = await openPage();
    const theirs = { tabId: "first", draftId: "theirs" } as DraftRecord;
    const theirsShared = { tabId: "shared:first", draftId: "theirs too" } as DraftRecord;
    for (const record of [theirs, theirsShared]) device.records.set(record.tabId, record);
    const claimed = page.claimTab();
    const work = Promise.all([
      page.saveDraft(draftOf("mine")), page.saveDraft({ ...draftOf("mine, shared"), scope: "shared:" }),
      page.clearDraft(SHEET), page.clearDraft({ ...SHEET, scope: "shared:" }),
    ]);
    await vi.advanceTimersByTimeAsync(1_500);
    await Promise.all([claimed, work]);
    expect(device.records.get("first")).toBe(theirs);
    expect(device.records.get("shared:first")).toBe(theirsShared);

    await page.saveDraft({ ...draftOf("mine, shared"), scope: "shared:" });
    expect(page.tabId()).not.toBe("first");
    expect((await page.loadDraft({ ...SHEET, scope: "shared:" }))?.documentJson).toBe("mine, shared");
    expect(device.records.get("shared:first")).toBe(theirsShared);
  });

  describe("a lock in the meantime", () => {
    /** A key as the page holds it: the lock ends it. `copies`: what was made of it. */
    const keyOfPage = () => {
      const key = SHEET.vaultKey.slice();
      const copies: Uint8Array[] = [];
      key.slice = (...range) => {
        const copy = Uint8Array.prototype.slice.apply(key, range) as Uint8Array<ArrayBuffer>;
        copies.push(copy);
        return copy;
      };
      return { key, copies, lock: () => { key.fill(0); } };
    };
    const isGone = (copies: Uint8Array[]): boolean => copies.every((copy) => copy.every((byte) => byte === 0));

    it("spec: a draft that is being written opens again with the key of its owner", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.stubGlobal("navigator", { locks: { request: (name: string, { signal }: { signal: AbortSignal }, hold: () => Promise<void>) =>
        name === "txt-tab:first"
          ? new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); })
          : hold() } });
      const page = await openPage();
      const claimed = page.claimTab(); // takes a moment
      const { key, copies, lock } = keyOfPage();
      const written = page.saveDraft({ ...draftOf("text"), vaultKey: key });
      lock();
      await vi.advanceTimersByTimeAsync(1_500);
      await Promise.all([claimed, written]);
      expect((await page.loadDraft(SHEET))?.documentJson).toBe("text");
      expect(isGone(copies)).toBe(true);
    });

    it("spec: a draft that is being read is opened, and stays on the device", async () => {
      const page = await openPage();
      await page.saveDraft(draftOf("text"));
      for (const read of [
        async (vaultKey: Uint8Array) => (await page.loadDraft({ ...SHEET, vaultKey }))?.documentJson,
        async (vaultKey: Uint8Array) => (await page.loadLeftDrafts({ ...SHEET, vaultKey, scope: "" }))[0]?.documentJson,
      ]) {
        const { key, copies, lock } = keyOfPage();
        const text = read(key);
        lock();
        expect(await text).toBe("text");
        expect(copies).toHaveLength(1);
        expect(isGone(copies)).toBe(true);
        expect(device.records.size).toBe(1);
        inTab("second"); // the first one is closed
        const record = device.records.get("first")!;
        device.records.set("first", { ...record, savedAt: record.savedAt - 61_000 });
      }
    });

    it("spec: once it is locked nothing is written, and what is there stays as it is", async () => {
      const page = await openPage();
      await page.saveDraft(draftOf("text"));
      const before = device.records.get("first");
      const { key, lock } = keyOfPage();
      lock();
      await expect(page.saveDraft({ ...draftOf("late"), vaultKey: key })).rejects.toThrow("locked");
      await expect(page.loadDraft({ ...SHEET, vaultKey: key })).rejects.toThrow("locked");
      await expect(page.loadLeftDrafts({ ...SHEET, vaultKey: key, scope: "" })).rejects.toThrow("locked");
      expect(device.records.get("first")).toBe(before);
    });

    it("spec: no copy of the key outlives a device that fails, and the page goes on with its own", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const page = await openPage();
      await page.saveDraft(draftOf("text"));
      device.hangs = "open";
      const { key, copies } = keyOfPage();
      const failed = Promise.allSettled([
        page.loadDraft({ ...SHEET, vaultKey: key }), page.loadLeftDrafts({ ...SHEET, vaultKey: key, scope: "" }),
      ]);
      await vi.advanceTimersByTimeAsync(11_000);
      expect((await failed).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
      expect(copies).toHaveLength(2);
      expect(isGone(copies)).toBe(true);
      device.hangs = null;
      expect((await page.loadDraft({ ...SHEET, vaultKey: key }))?.documentJson).toBe("text");
    });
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

  it("spec: tells which sheets have words of tabs on this device: one of them may have been deleted", async () => {
    const { draftedDocuments, saveDraft } = await openPage();
    expect(await draftedDocuments(SHEET.accountId)).toEqual([]);
    await saveDraft({ ...draftOf("mine") });
    await saveDraft({ ...draftOf("as a guest"), documentId: "33333333-3333-4333-8333-333333333333", scope: "shared:" });
    await saveDraft({ ...draftOf("no sheet yet"), documentId: "44444444-4444-4444-8444-444444444444", sceneId: "blank:1" });
    expect(await draftedDocuments(SHEET.accountId)).toEqual([SHEET.documentId]);
  });
});
