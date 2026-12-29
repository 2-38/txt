/**
 * The names of the extra sheets are the first lines of what the user wrote:
 * plain text, kept in memory only and wiped with the key (spec §21). And a
 * sheet that is still blank is used again instead of making a new one — but
 * never on a guess: someone who holds a link to it would read what is written
 * next.
 */
import { describe, expect, it, vi } from "vitest";

import { SheetNames } from "../../apps/web/src/app/sheet-names.ts";
import type { SheetContent } from "../../packages/protocol/src/archive.ts";
import type { DocumentResponse } from "../../apps/web/src/app/api.ts";
import type { UnlockedVault } from "../../apps/web/src/app/vault.ts";

const vault = (accountId = "account-a"): UnlockedVault =>
  ({ accountId, vaultKey: new Uint8Array(32), credentialId: "", keyVersion: 1 });

interface FakeSheet {
  id: string;
  text: string;
  hidden?: boolean;
  hasRecovery?: boolean;
  modes?: string[];
}

function harness(sheets: FakeSheet[]) {
  const requests: string[] = [];
  const changes: Array<string | undefined> = [];
  let failing: string | null = null;
  let held: { what: string; until: Promise<void> } | null = null;
  let running = 0;
  let mostRunning = 0;
  let readersOpen = 0;
  let mostReaders = 0;
  let describing = 0;
  let readersHeld = false;
  const guard = async (what: string): Promise<void> => {
    requests.push(what);
    running += 1;
    mostRunning = Math.max(mostRunning, running);
    await (held && what.startsWith(held.what) ? held.until : new Promise((resolve) => queueMicrotask(() => resolve(undefined))));
    running -= 1;
    if (failing !== null && what.startsWith(failing)) throw new TypeError("offline");
  };
  const names = new SheetNames({
    api: {
      sheets: async () => {
        await guard("list");
        return { sheets: sheets.map(({ id, hidden, hasRecovery }) => ({ id, hidden: !!hidden, hasRecovery: !!hasRecovery })), limit: 8 };
      },
      document: async (etag?: string, id?: string) => {
        await guard(`read:${id}${etag ? `:${etag}` : ""}`);
        const sheet = sheets.find((entry) => entry.id === id)!;
        const current = `"${sheet.text}"`;
        if (etag === current) return { notModified: true, etag };
        return { notModified: false, etag: current, data: { documentId: id, accountId: "account-a", ciphertext: sheet.text } as DocumentResponse };
      },
      listShareModes: async (id: string) => {
        await guard(`shares:${id}`);
        return { modes: (sheets.find((entry) => entry.id === id)?.modes ?? []) as never[], ids: [] };
      },
    },
    openReader: () => {
      readersOpen += 1;
      mostReaders = Math.max(mostReaders, readersOpen);
      let end!: (reason: Error) => void;
      const ended = new Promise<never>((_resolve, reject) => { end = reject; });
      ended.catch(() => undefined);
      return {
        describe: async (data): Promise<SheetContent> => {
          describing += 1;
          if (readersHeld) await ended; // a worker that is ended gives no answer, only an error
          if (data.ciphertext === "broken") throw new Error("decrypt failed");
          return { preview: data.ciphertext.trim().split("\n")[0]!, more: data.ciphertext.trim().split("\n").slice(1).join(" "), hasMedia: false, blank: data.ciphertext === "" };
        },
        close: () => { readersOpen -= 1; end(new Error("locked")); },
      };
    },
    onChange: (id) => { changes.push(id); },
  });
  return {
    names, requests, changes, sheets,
    fail: (what: string | null): void => { failing = what; },
    /** Requests that begin with `what` wait until the function that comes back is called. */
    holdRequests(what = ""): () => void {
      let release!: () => void;
      held = { what, until: new Promise<void>((resolve) => { release = () => { held = null; resolve(); }; }) };
      return release;
    },
    mostRunning: () => mostRunning,
    readers: () => ({ open: readersOpen, most: mostReaders }),
    /** From here on a reader answers only by being closed. */
    holdReaders: (): void => { readersHeld = true; },
    describing: () => describing,
  };
}

describe("the names of the extra sheets", () => {
  it("spec: sheets that go by the same name are counted, oldest first, hidden and blank ones too", async () => {
    const h = harness([
      { id: "a", text: "買い物\nりんご" }, { id: "b", text: "" }, { id: "c", text: "買い物\u200b", hidden: true },
      { id: "d", text: "読みたい本" }, { id: "e", text: "", hidden: true }, { id: "f", text: "買い物\nねじ" },
    ]);
    h.names.open(vault());
    expect(h.names.twin("a")).toBeNull();
    await h.names.refresh();
    const twins = () => h.names.entries.map(({ id }) => { const twin = h.names.twin(id); return twin && `${twin.number}/${twin.total}`; });
    expect(twins()).toEqual(["1/3", "1/2", "2/3", null, "2/2", "3/3"]);
    expect([h.names.moreOf("a"), h.names.moreOf("f"), h.names.moreOf("b")]).toEqual(["りんご", "ねじ", ""]);
    h.names.remove("a");
    expect(twins()).toEqual(["1/2", "1/2", null, "2/2", "2/2"]);
    h.names.wipe();
    expect(h.names.moreOf("f")).toBe("");
  });

  it("spec: one reader for all of them, the visible ones first", async () => {
    const h = harness([{ id: "a", text: "遠足の持ち物\n水筒" }, { id: "b", text: "", hidden: true }, { id: "c", text: "読みたい本" }]);
    h.names.open(vault());
    await h.names.refresh();
    expect(h.names.entries.map(({ id }) => id)).toEqual(["a", "b", "c"]); // the server's order: oldest first
    expect(h.requests).toEqual(["list", "read:a", "read:c", "read:b"]);
    expect(h.names.nameOf("a")).toBe("遠足の持ち物");
    expect(h.names.nameOf("b")).toBe("白紙のシート");
    expect(h.names.isBlank("b")).toBe(true);
    expect(h.readers()).toEqual({ open: 0, most: 1 });
  });

  it("spec: at most four are fetched at the same time", async () => {
    const h = harness(Array.from({ length: 8 }, (_, index) => ({ id: `s${index}`, text: `題 ${index}` })));
    h.names.open(vault());
    const release = h.holdRequests("read:");
    const done = h.names.refresh();
    await vi.waitFor(() => expect(h.requests).toHaveLength(5));
    release();
    await done;
    expect(h.mostRunning()).toBe(4);
    expect(h.names.entries.map(({ id }) => h.names.nameOf(id))).toEqual(h.sheets.map(({ text }) => text));
    expect(h.readers()).toEqual({ open: 0, most: 1 });
  });

  it("spec: signs that turn the direction of writing do not reach the bar or the list", async () => {
    const h = harness([{ id: "a", text: "\u202eあいう\u202c" }, { id: "b", text: "\u2067" }]);
    h.names.open(vault());
    await h.names.refresh();
    expect(h.names.nameOf("a")).toBe("あいう");
    expect(h.names.nameOf("b")).toBe("白紙のシート");
  });

  it("spec: back on the page the list is asked for again, not at every glance, and only new names are read", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(10_000);
    try {
      const h = harness([{ id: "a", text: "遠足" }]);
      h.names.lookAgain();
      expect(h.requests).toEqual([]); // nobody is logged in
      h.names.open(vault());
      await h.names.refresh();
      h.requests.length = 0;
      h.sheets.push({ id: "b", text: "本" }); // on another device
      h.names.lookAgain();
      expect(h.requests).toEqual([]);
      now.mockReturnValue(14_000);
      h.names.lookAgain();
      await h.names.refresh(true);
      expect(h.requests).toEqual(["list", "read:b"]);
      expect(h.names.nameOf("b")).toBe("本");
    } finally {
      now.mockRestore();
    }
  });

  it("spec: a name that is not read yet is unknown, and one that cannot be read has a number", async () => {
    const h = harness([{ id: "a", text: "broken" }, { id: "b", text: "読みたい本" }]);
    h.names.open(vault());
    const release = h.holdRequests();
    const done = h.names.refresh();
    expect(h.names.listed).toBe(false);
    release();
    await done;
    expect(h.names.listed).toBe(true);
    expect(h.names.nameOf("a")).toBe("追加シート 1");
    expect(h.names.isBlank("a")).toBe(false);
    expect(h.names.nameOf("b")).toBe("読みたい本");
    expect(h.names.nameOf("nobody")).toBeNull();
  });

  it("a second look asks only for what has changed", async () => {
    const h = harness([{ id: "a", text: "遠足" }, { id: "b", text: "本" }]);
    h.names.open(vault());
    await h.names.refresh();
    h.requests.length = 0;
    h.sheets[1]!.text = "読んだ本";
    await h.names.refresh();
    expect(h.requests).toEqual(["list", 'read:a:"遠足"', 'read:b:"本"']);
    expect(h.names.nameOf("b")).toBe("読んだ本");
  });

  it("spec: a lock wipes every name, and an answer that was on its way brings none back", async () => {
    const h = harness([{ id: "a", text: "遠足の持ち物" }]);
    h.names.open(vault());
    await h.names.refresh();
    expect(h.names.nameOf("a")).toBe("遠足の持ち物");
    const release = h.holdRequests();
    const late = h.names.refresh();
    h.names.wipe();
    expect(h.names.entries).toEqual([]);
    expect(h.names.nameOf("a")).toBeNull();
    release();
    await late;
    expect(h.names.entries).toEqual([]);
    expect(h.names.nameOf("a")).toBeNull();
    expect(JSON.stringify(h.names)).not.toContain("遠足");
    expect(h.readers().open).toBe(0);
  });

  it("spec: another account does not see the names of the one before; a switch of sheets keeps them", async () => {
    const h = harness([{ id: "a", text: "遠足の持ち物" }]);
    h.names.open(vault());
    await h.names.refresh();
    h.names.open(vault()); // the same account, another sheet
    expect(h.names.nameOf("a")).toBe("遠足の持ち物");
    h.names.open(vault("account-b"));
    expect(h.names.nameOf("a")).toBeNull();
    expect(h.names.listed).toBe(false);
  });

  it("what the open sheet says about itself is not overwritten by a read that was on its way", async () => {
    const h = harness([{ id: "a", text: "古い題" }]);
    h.names.open(vault());
    const done = h.names.refresh();
    const release = h.holdRequests(); // the list is through, the sheet is on its way
    await vi.waitFor(() => expect(h.requests).toContain("read:a"));
    h.names.note("a", { preview: "いまの題", more: "", hasMedia: false, blank: false });
    release();
    await done;
    expect(h.names.nameOf("a")).toBe("いまの題");
  });

  it("a sheet made while the list was being asked for does not disappear from it", async () => {
    const h = harness([{ id: "a", text: "遠足" }]);
    h.names.open(vault());
    const release = h.holdRequests();
    const done = h.names.refresh();
    h.names.add("new");
    h.sheets.push({ id: "new", text: "" });
    release();
    await done;
    expect(h.names.entries.map(({ id }) => id)).toEqual(["a", "new"]);
  });

  it("spec: a list that could not be had is asked for again after 30 seconds, without a message", async () => {
    vi.useFakeTimers();
    try {
      const h = harness([{ id: "a", text: "遠足" }]);
      h.names.open(vault());
      h.fail("list");
      await h.names.refresh();
      expect(h.names.listed).toBe(false);
      h.fail(null);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.names.listed).toBe(true);
      expect(h.names.nameOf("a")).toBe("遠足");
      h.requests.length = 0;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.requests).toEqual([]); // known: nobody keeps asking
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("using a blank sheet again", () => {
  it("spec: a sheet that is still blank, visible, unshared and without a restore point is used again", async () => {
    const h = harness([{ id: "a", text: "遠足" }, { id: "b", text: "" }]);
    h.names.open(vault());
    await h.names.refresh();
    expect(await h.names.findBlank()).toBe("b");
  });

  it.each([
    ["has a share link", { modes: ["read"] }],
    ["has a restore point", { hasRecovery: true }],
    ["is hidden", { hidden: true }],
  ])("spec: one that %s is not used", async (_case, extra) => {
    const h = harness([{ id: "b", text: "", ...extra }]);
    h.names.open(vault());
    await h.names.refresh();
    expect(await h.names.findBlank()).toBeUndefined();
  });

  it("spec: it is read again first — another device may have written into it or shared it", async () => {
    const h = harness([{ id: "b", text: "" }, { id: "c", text: "" }]);
    h.names.open(vault());
    await h.names.refresh();
    h.sheets[0]!.text = "別の端末で書いた";
    h.sheets[1]!.hasRecovery = true;
    expect(await h.names.findBlank()).toBeUndefined();
  });

  it("spec: a request that fails is a doubt: that sheet is left alone", async () => {
    const h = harness([{ id: "b", text: "" }, { id: "c", text: "" }]);
    h.names.open(vault());
    await h.names.refresh();
    h.fail("shares:b");
    expect(await h.names.findBlank()).toBe("c");
    h.fail("shares:");
    expect(await h.names.findBlank()).toBeUndefined();
  });

  it("spec: it takes the first one that fits and does not wait for the other names", async () => {
    const h = harness([{ id: "a", text: "" }, { id: "b", text: "本" }]);
    h.names.open(vault());
    const release = h.holdRequests("read:b");
    const reading = h.names.refresh();
    expect(await h.names.findBlank()).toBe("a");
    release();
    await reading;
  });

  it("spec: names that take long are waited for only a moment, unless all sheets are in use", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const some = harness([{ id: "a", text: "" }]);
      some.names.open(vault());
      const release = some.holdRequests("read:");
      let found: string | undefined | null = null;
      void some.names.findBlank().then((id) => { found = id; });
      await vi.advanceTimersByTimeAsync(900);
      expect(found).toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      expect(found).toBeUndefined(); // a new sheet is made
      release();

      const full = harness(Array.from({ length: 8 }, (_, index) => ({ id: `s${index}`, text: index === 7 ? "" : "本" })));
      full.names.open(vault());
      const releaseAll = full.holdRequests("read:");
      found = null;
      void full.names.findBlank().then((id) => { found = id; });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(found).toBeNull(); // the server would only refuse a new one
      releaseAll();
      await vi.advanceTimersByTimeAsync(0);
      expect(found).toBe("s7");
    } finally {
      vi.useRealTimers();
    }
  });

  it("spec: it says where a blank sheet is that may not be used", async () => {
    const full = async (blank: Partial<FakeSheet>): Promise<"shared" | "hidden" | undefined> => {
      const h = harness([{ id: "a", text: "本" }, { id: "b", text: "", ...blank }]);
      h.names.open(vault());
      await h.names.refresh();
      await h.names.findBlank();
      return h.names.blankLeft;
    };
    expect(await full({ modes: ["read"] })).toBe("shared");
    expect(await full({ hasRecovery: true })).toBe("shared");
    expect(await full({ hidden: true })).toBe("hidden");
    expect(await full({ text: "書いた" })).toBeUndefined();
  });

  it.each([
    ["the open sheet", (names: SheetNames) => names.isUnused("b")],
    ["a sheet to use again", (names: SheetNames) => names.findBlank()],
  ])("spec: a lock closes at once also the reader that looks whether %s is blank, and the question ends", async (_case, ask) => {
    const h = harness([{ id: "b", text: "" }]);
    h.names.open(vault());
    await h.names.refresh();
    h.holdReaders();
    const read = h.describing();
    const answer = ask(h.names);
    await vi.waitFor(() => expect(h.describing()).toBe(read + 1));
    expect(h.readers().open).toBe(1);
    h.names.wipe();
    expect(h.readers().open).toBe(0);
    expect(await answer).toBeUndefined();
    expect(h.readers().open).toBe(0);
  });

  it("spec: a lock ends the wait for names that would have named a blank sheet", async () => {
    const h = harness(Array.from({ length: 8 }, (_, index) => ({ id: `s${index}`, text: "本" })));
    h.names.open(vault());
    const release = h.holdRequests("read:");
    const answer = h.names.findBlank();
    await vi.waitFor(() => expect(h.requests).toContain("read:s0"));
    h.names.wipe();
    // The line may stay silent for long; nobody waits for it any more.
    expect(await Promise.race([answer, new Promise((resolve) => setTimeout(resolve, 200, "still waiting"))])).toBeUndefined();
    release();
  });

  it("the sheet that is open is not offered", async () => {
    const h = harness([{ id: "b", text: "" }]);
    h.names.open(vault());
    await h.names.refresh();
    expect(await h.names.findBlank("b")).toBeUndefined();
    expect(await h.names.isUnused("b")).toBe(true);
    h.fail("shares:");
    expect(await h.names.isUnused("b")).toBeUndefined(); // nobody could be asked: not a no
  });

  it("spec: a deleted sheet makes room at once, and a list from before does not bring it back", async () => {
    const h = harness([{ id: "a", text: "first" }, { id: "b", text: "second" }]);
    h.names.open(vault());
    await h.names.refresh();
    const release = h.holdRequests("list");
    const looking = h.names.refresh();
    h.names.remove("a");
    expect(h.names.entries.map(({ id }) => id)).toEqual(["b"]);
    expect(h.names.nameOf("a")).toBeNull();
    h.sheets.splice(0, 1);
    release();
    await looking;
    expect(h.names.entries.map(({ id }) => id)).toEqual(["b"]);
    expect(h.names.nameOf("b")).toBe("second");
  });

  it("spec: the name of a sheet that another device deleted is not kept", async () => {
    const h = harness([{ id: "a", text: "first" }, { id: "b", text: "second" }]);
    h.names.open(vault());
    await h.names.refresh();
    h.sheets.splice(0, 1);
    await h.names.refresh(true);
    expect(h.names.nameOf("a")).toBeNull();
  });
});
