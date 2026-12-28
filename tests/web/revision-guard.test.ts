/**
 * Rollback detection (spec §10.4): a device never silently accepts a copy of
 * the document that is older than one it has already opened. The mark is the
 * AEAD-bound `encryptedRevision`, never a counter the server merely reports.
 */
import { describe, expect, it } from "vitest";

import { forgetMark, hasOpenedSheet, RevisionGuard } from "../../apps/web/src/app/revision-guard.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

const DOC = "22222222-2222-4222-8222-222222222222";

describe("RevisionGuard", () => {
  it("spec: accepts anything on a device that has opened nothing", () => {
    const guard = new RevisionGuard(DOC, memoryStorage());
    expect(guard.current()).toBeNull();
    expect(guard.accepts(0)).toBe(true);
  });

  it("spec: refuses an older revision, and accepts the same or a newer one", () => {
    const guard = new RevisionGuard(DOC, memoryStorage());
    guard.record(17);
    expect.soft(guard.accepts(16)).toBe(false);
    expect.soft(guard.accepts(0)).toBe(false);
    expect.soft(guard.accepts(17)).toBe(true);
    expect(guard.accepts(18)).toBe(true);
  });

  it("spec: tells a rollback from a response that merely arrived late", () => {
    const guard = new RevisionGuard(DOC, memoryStorage());
    guard.record(5);
    const knownWhenSent = guard.current();
    guard.record(7); // this device saved twice while the read was in flight
    // The read answers with revision 6: older than now, not older than then.
    expect.soft(guard.accepts(6)).toBe(false);
    expect.soft(guard.accepts(6, knownWhenSent)).toBe(true);
    // Revision 4 is older than anything known when the read was sent.
    expect(guard.accepts(4, knownWhenSent)).toBe(false);
  });

  it("spec: the mark never moves backwards and survives a reload", () => {
    const storage = memoryStorage();
    const guard = new RevisionGuard(DOC, storage);
    guard.record(9);
    guard.record(4);
    expect(storage.data.get(`txt.seen.${DOC}`)).toBe("9");
    expect(new RevisionGuard(DOC, storage).accepts(8)).toBe(false);
    // Another document on the same device is tracked separately.
    expect(new RevisionGuard("other", storage).accepts(0)).toBe(true);
  });

  it("spec: a rejected lock request still records the newest revision across a reload", async () => {
    const storage = memoryStorage();
    const guard = new RevisionGuard(DOC, storage, {
      request: async () => { throw new Error("Locks unavailable"); },
    });
    guard.record(9);
    expect(guard.accepts(8)).toBe(false);
    await Promise.resolve();
    const reopened = new RevisionGuard(DOC, storage);
    expect(reopened.current()).toBe(9);
    expect(reopened.accepts(8)).toBe(false);
  });

  it("spec: only an explicit reset lowers the mark", () => {
    const storage = memoryStorage();
    const guard = new RevisionGuard(DOC, storage);
    guard.record(9);
    guard.reset(3);
    expect(guard.accepts(3)).toBe(true);
    expect(storage.data.get(`txt.seen.${DOC}`)).toBe("3");
  });

  it("spec: still guards the open page when storage is unavailable or corrupt", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    const guard = new RevisionGuard(DOC, broken);
    guard.record(5);
    expect.soft(guard.accepts(4)).toBe(false);
    expect.soft(new RevisionGuard(DOC, null).accepts(0)).toBe(true);
    expect(new RevisionGuard(DOC, memoryStorage({ [`txt.seen.${DOC}`]: "1:9" })).accepts(0)).toBe(true);
  });

  it("spec: a page that is behind cannot lower the mark another page raised", () => {
    const storage = memoryStorage();
    const pageA = new RevisionGuard(DOC, storage);
    const pageB = new RevisionGuard(DOC, storage);
    pageA.record(5);
    pageB.record(5);
    pageA.record(10); // this tab saved several times
    pageB.record(6); // the other tab finally processes an older answer
    expect.soft(storage.data.get(`txt.seen.${DOC}`)).toBe("10");
    // Every page of the device, and any page opened later, judges by the
    // newest copy the device has opened.
    expect.soft(pageB.current()).toBe(10);
    expect.soft(pageB.accepts(8)).toBe(false);
    expect(new RevisionGuard(DOC, storage).accepts(8)).toBe(false);
  });

  it("spec: two pages raising the mark at the same moment cannot leave the smaller number", async () => {
    // Web Locks as the browser provides them: one holder at a time, in order.
    let tail: Promise<unknown> = Promise.resolve();
    const locks = {
      request: (_name: string, callback: () => void | Promise<void>) => {
        const run = tail.then(() => callback());
        tail = run.catch(() => undefined);
        return run;
      },
    };
    // A store where another page's write lands between this page's read and
    // its write unless the two are serialised.
    const data = new Map<string, string>();
    let beforeNextWrite: (() => void) | null = null;
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        const interleave = beforeNextWrite;
        beforeNextWrite = null;
        interleave?.();
        data.set(key, value);
      },
    };
    const pageA = new RevisionGuard(DOC, storage, locks);
    const pageB = new RevisionGuard(DOC, storage, locks);
    pageA.record(5);
    await tail;
    // B decides to store 6 having read 5; before B's write lands, A stores 10.
    beforeNextWrite = () => { pageA.record(10); };
    pageB.record(6);
    await tail;
    await tail;
    expect(data.get(`txt.seen.${DOC}`)).toBe("10");
    expect(new RevisionGuard(DOC, storage, locks).accepts(8)).toBe(false);
  });

  it("spec: an explicit reset holds at once, even when the store cannot be written", () => {
    const failing = {
      getItem: () => "10",
      setItem: () => { throw new Error("quota"); },
    };
    const guard = new RevisionGuard(DOC, failing);
    expect(guard.accepts(3)).toBe(false);
    guard.reset(3);
    expect(guard.accepts(3)).toBe(true);
  });

  it("spec: a mark this page wrote can always be read back", () => {
    const storage = memoryStorage();
    new RevisionGuard(DOC, storage).record(Number.MAX_SAFE_INTEGER);
    expect(new RevisionGuard(DOC, storage).current()).toBe(Number.MAX_SAFE_INTEGER);
    // Anything that is not a safe integer is treated as no mark at all.
    expect(new RevisionGuard(DOC, memoryStorage({ [`txt.seen.${DOC}`]: "99999999999999999" })).current()).toBeNull();
  });

  it("spec: a raise that was still waiting for the lock does not undo a later explicit reset", async () => {
    // A lock that is granted only when the test says so.
    const waiting: Array<() => void> = [];
    const locks = {
      request: (_name: string, callback: () => void | Promise<void>) =>
        new Promise<void>((resolve) => { waiting.push(() => { void callback(); resolve(); }); }),
    };
    const storage = memoryStorage();
    const pageA = new RevisionGuard(DOC, storage, locks);
    const pageB = new RevisionGuard(DOC, storage, locks);
    pageA.record(5);
    waiting.shift()!();
    pageA.record(10); // queued, not yet granted
    pageB.reset(3); // the user chose to open the older copy
    expect(pageB.accepts(3)).toBe(true);
    for (const grant of waiting.splice(0)) grant(); // the old raise is granted only now
    await Promise.resolve();
    expect(storage.data.get(`txt.seen.${DOC}`)).toBe("3");
    // The page that reset keeps working from the copy it opened.
    pageB.record(4);
    for (const grant of waiting.splice(0)) grant();
    expect(pageB.accepts(5)).toBe(true);
    expect(storage.data.get(`txt.seen.${DOC}`)).toBe("4");
  });

  it("spec: a raise still waiting for the lock does not undo a reset to a copy above the old stored mark", () => {
    const waiting: Array<() => void> = [];
    const locks = {
      request: (_name: string, callback: () => void | Promise<void>) =>
        new Promise<void>((resolve) => { waiting.push(() => { void callback(); resolve(); }); }),
    };
    const storage = memoryStorage();
    const page = new RevisionGuard(DOC, storage, locks);
    page.record(5);
    waiting.shift()!();
    page.record(10); // queued, not yet granted; the store still says 5
    page.reset(7); // the user chose to open r7: lower than 10, higher than 5
    for (const grant of waiting.splice(0)) grant();
    expect.soft(storage.data.get(`txt.seen.${DOC}`)).toBe("7");
    expect(page.accepts(7)).toBe(true);
  });

  it("spec: a raise that could not be stored does not blind the page to another tab's mark", () => {
    const data = new Map<string, string>();
    let failing = true;
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failing) throw new Error("quota");
        data.set(key, value);
      },
    };
    const page = new RevisionGuard(DOC, storage);
    page.record(7); // cannot be stored; the page itself still remembers it
    expect.soft(page.accepts(6)).toBe(false);
    failing = false;
    data.set(`txt.seen.${DOC}`, "12"); // another tab opened r12
    expect.soft(page.accepts(10)).toBe(false);
    page.record(13);
    expect(data.get(`txt.seen.${DOC}`)).toBe("13");
  });
});

describe("who has been here before (spec §4.6)", () => {
  const storage = (initial: Record<string, string>) => {
    const data = new Map(Object.entries(initial));
    return {
      get length() { return data.size; },
      key: (index: number) => [...data.keys()][index] ?? null,
      removeItem: (key: string) => { data.delete(key); },
    };
  };

  it("knows a browser in which a sheet has been opened", () => {
    expect(hasOpenedSheet(storage({ "txt.lang": "ja", [`txt.seen.${DOC}`]: "3" }))).toBe(true);
  });

  it("does not take a guest of a shared sheet, or anything else, for its owner", () => {
    expect(hasOpenedSheet(storage({ "txt.lang": "ja", "txt.seen.shared:abc": "3" }))).toBe(false);
    expect(hasOpenedSheet(storage({}))).toBe(false);
  });

  it("knows nothing where storage is blocked", () => {
    expect(hasOpenedSheet(null)).toBe(false);
    expect(hasOpenedSheet({ get length(): number { throw new Error("blocked"); }, key: () => null })).toBe(false);
  });

  it("forgets the sheets of a deleted account and no others", () => {
    const own = storage({ [`txt.seen.${DOC}`]: "3", "txt.seen.other": "1" });
    forgetMark(DOC, own);
    expect(own.length).toBe(1);
    forgetMark("other", own);
    expect(hasOpenedSheet(own)).toBe(false);
    expect(() => forgetMark(DOC, null)).not.toThrow();
  });
});
