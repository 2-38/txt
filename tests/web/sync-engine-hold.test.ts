/**
 * Words that are typed before it is known which sheet they belong to (spec
 * §21): the plus puts the caret on a sheet that is blank, and only then the
 * page learns whether someone holds a link to it. Until then the sheet stays
 * what it was at the tap — for the server, for its draft on this device, and
 * for a copy that arrives from elsewhere.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentModel } from "../../packages/protocol/src/document.ts";

/** What this device holds, by the name it is kept under; `failing`: it cannot store anything. */
const device = vi.hoisted(() => ({ drafts: new Map<string, string>(), failing: false, slow: new Map<string, Promise<void>>() }));
vi.mock("../../apps/web/src/app/drafts.ts", () => ({
  saveDraft: async (draft: { documentId: string; sceneId?: string; plaintextDocument: string }) => {
    if (device.failing) throw new Error("quota");
    await device.slow.get(draft.documentId);
    const { blocks } = JSON.parse(draft.plaintextDocument) as DocumentModel;
    device.drafts.set(`${draft.documentId}/${draft.sceneId ?? "tab"}`, (blocks[0] as { text: string }).text);
  },
  clearDraft: async (draft: { documentId: string; sceneId?: string }) => {
    device.drafts.delete(`${draft.documentId}/${draft.sceneId ?? "tab"}`);
  },
}));

const { api, ApiRequestError } = await import("../../apps/web/src/app/api.ts");
const { RevisionGuard } = await import("../../apps/web/src/app/revision-guard.ts");
const { SyncEngine } = await import("../../apps/web/src/app/sync.ts");

const SHEET = "11111111-1111-4111-8111-111111111111";
const MAIN = "33333333-3333-4333-8333-333333333333";
const PLACE = { documentId: MAIN, sceneId: "blank:tab" };
const WORDS = `${MAIN}/blank:tab`;
const OWN = `${SHEET}/tab`;
const etag = (revision: number): string => `"d-${SHEET}-e-1-r${revision}"`;
const docOf = (text: string): DocumentModel =>
  ({ schemaVersion: 1, blocks: [{ id: "22222222-2222-4222-8222-222222222222", type: "text", text }], media: {} });
const textOf = (document: DocumentModel): string => (document.blocks[0] as { text: string }).text;
const serverCopy = (revision: number, text: string) => ({
  data: {
    accountId: "a", documentId: SHEET, syncEpoch: 1, revision, encryptedRevision: revision,
    formatVersion: 1, keyVersion: 1, mutationId: "m", nonce: "n", ciphertext: text, referencedMediaIds: [], updatedAt: 0,
  },
  etag: etag(revision),
  notModified: false,
});

function start(options: { text: string; base?: string }) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const on = (name: string, handler: (event: unknown) => void): void => {
    listeners.set(name, (listeners.get(name) ?? new Set()).add(handler));
  };
  const off = (name: string, handler: (event: unknown) => void): void => { listeners.get(name)?.delete(handler); };
  vi.stubGlobal("window", {
    setTimeout: (handler: () => void, ms: number) => setTimeout(handler, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    addEventListener: on, removeEventListener: off,
  });
  vi.stubGlobal("document", { hidden: false, addEventListener: on, removeEventListener: off });
  vi.stubGlobal("BroadcastChannel", undefined);

  const page = { text: options.text, safe: true };
  const states: string[] = [];
  const applied: string[] = [];
  const conflicts: Array<{ local: string; remote: string }> = [];
  /** What the server was sent, in order. */
  const sent: string[] = [];
  const server = { revision: 5, text: options.base ?? options.text, down: false };
  vi.spyOn(api, "document").mockImplementation(async (known?: string) => {
    if (server.down) throw new TypeError("Failed to fetch");
    return known === etag(server.revision) ? { notModified: true } : serverCopy(server.revision, server.text);
  });
  vi.spyOn(api, "putDocument").mockImplementation(async (payload, against) => {
    if (server.down) throw new TypeError("Failed to fetch");
    if (against !== etag(server.revision)) throw new ApiRequestError(412, "PRECONDITION_FAILED", "changed");
    server.revision += 1;
    server.text = payload.ciphertext as string;
    sent.push(server.text);
    return { etag: etag(server.revision), revision: server.revision, mutationId: "x", updatedAt: 0 };
  });
  const revisions = new RevisionGuard(SHEET, null);
  revisions.record(server.revision);
  const engine = new SyncEngine({
    bridge: {
      lastDroppedMediaIds: [],
      decryptDocument: async (input: { ciphertext: string }) => docOf(input.ciphertext),
      encryptDocument: async (input: { document: DocumentModel }) => ({ nonce: "n", ciphertext: textOf(input.document) }),
    } as never,
    callbacks: {
      getDocument: () => docOf(page.text),
      applyRemote: (remote) => { page.text = textOf(remote); applied.push(page.text); },
      onState: (state) => { states.push(state); },
      onConflict: async ({ local, remote }) => {
        conflicts.push({ local: textOf(local), remote: textOf(remote) });
        return "use-remote";
      },
      isSafePoint: () => page.safe,
    },
    accountId: "a", documentId: SHEET, keyVersion: 1, vaultKey: new Uint8Array(32),
    baseEtag: etag(server.revision), baseRevision: server.revision,
    baseDocument: docOf(server.text), revisions,
  });
  engine.start();
  return {
    engine, page, states, applied, conflicts, sent, server,
    type(text: string) { page.text = text; engine.noteCommittedChange(); },
    /** Whether the browser would ask before the page is closed. */
    asksBeforeLeaving(): boolean {
      let asked = false;
      for (const handler of listeners.get("beforeunload") ?? []) handler({ preventDefault: () => { asked = true; } });
      return asked;
    },
  };
}

describe("words without a sheet", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    device.drafts.clear();
    device.failing = false;
    device.slow.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("spec: they are neither sent nor kept as a draft of the sheet, however long the answer takes", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("secret");
    await vi.advanceTimersByTimeAsync(60_000);
    await h.engine.saveNow();
    expect(await h.engine.saveBeforeSwitch()).toBe(true); // the sheet itself is in sync
    expect(h.sent).toEqual([]);
    expect(h.server.text).toBe("");
    expect([...device.drafts]).toEqual([[WORDS, "secret"]]);
    expect(h.engine.held && textOf(h.engine.held)).toBe("");
    // They are on this device only, and that is what the page says.
    expect(h.states.at(-1)).toBe("local-only");
    h.engine.stop();
  });

  it("spec: a sheet that was emptied is saved empty, whatever is typed before that save", async () => {
    const h = start({ text: "for everyone" });
    h.type("");
    h.engine.hold(PLACE);
    const saved = h.engine.saveBeforeSwitch();
    h.type("secret");
    expect(await saved).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toEqual([""]);
    expect([...device.drafts]).toEqual([[WORDS, "secret"]]);
    expect(h.states.at(-1)).toBe("local-only"); // not "saved": the words are not
    h.engine.stop();
  });

  it("spec: a save that is on its way when the plus is tapped is followed by the empty sheet only", async () => {
    const h = start({ text: "" });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const put = vi.mocked(api.putDocument).getMockImplementation()!;
    vi.mocked(api.putDocument).mockImplementationOnce(async (...args) => { await released; return put(...args); });
    h.type("for everyone");
    await vi.advanceTimersByTimeAsync(400);
    h.type("");
    h.engine.hold(PLACE);
    const saved = h.engine.saveBeforeSwitch();
    h.type("secret");
    release();
    expect(await saved).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.sent).toEqual(["for everyone", ""]);
    h.engine.stop();
  });

  it("spec: once the sheet may be used, they are its own: sent, and no longer kept under the other name", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("a new page");
    await vi.advanceTimersByTimeAsync(300);
    await h.engine.release();
    expect([...device.drafts]).toEqual([[OWN, "a new page"]]); // never without a copy on this device
    expect(h.engine.held).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.sent).toEqual(["a new page"]);
    expect(device.drafts.size).toBe(0);
    h.engine.stop();
  });

  it("spec: whoever goes on typing at that moment leaves no second copy behind, to be offered at the next visit", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("a new");
    await vi.advanceTimersByTimeAsync(300);
    expect([...device.drafts]).toEqual([[WORDS, "a new"]]);
    const released = h.engine.release();
    h.type("a new page"); // while the sheet's own draft is being written
    await released;
    expect(device.drafts.has(WORDS)).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.sent).toEqual(["a new page"]);
    expect(device.drafts.size).toBe(0);
    h.engine.stop();
  });

  it("spec: another sheet that takes them over leaves no second copy either, and keeps it while it cannot store its own", async () => {
    const old = start({ text: "" });
    old.engine.hold(PLACE);
    old.type("moves");
    await vi.advanceTimersByTimeAsync(300);
    old.engine.stop();
    const next = start({ text: "moves", base: "" });
    next.engine.noteCommittedChange();
    device.failing = true;
    await next.engine.takeWords(old.engine);
    expect([...device.drafts]).toEqual([[WORDS, "moves"]]);
    device.failing = false;
    const taken = next.engine.takeWords(old.engine);
    next.type("moves on");
    await taken;
    expect([...device.drafts.keys()]).toEqual([OWN]);
    next.engine.stop();
  });

  it("spec: a second copy that could not be dropped at once goes when the sheet has stored or sent the words", async () => {
    for (const later of ["stored", "sent"]) {
      const h = start({ text: "" });
      h.engine.hold(PLACE);
      h.type("a new page");
      await vi.advanceTimersByTimeAsync(300);
      expect([...device.drafts]).toEqual([[WORDS, "a new page"]]);
      device.failing = true;
      h.server.down = later === "stored";
      await h.engine.release();
      expect([...device.drafts]).toEqual([[WORDS, "a new page"]]); // the only one there is
      device.failing = later === "sent";
      if (later === "stored") expect(await h.engine.persistDraftNow()).toBe(true);
      else await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(0);
      expect([...device.drafts.keys()], later).toEqual(later === "stored" ? [OWN] : []);
      h.engine.stop();
      device.drafts.clear();
      device.failing = false;
    }
  });

  it("spec: words typed after another tap on the plus are not dropped with the ones before them", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("first");
    await vi.advanceTimersByTimeAsync(300);
    device.failing = true;
    h.server.down = true;
    await h.engine.release();
    device.failing = false;
    h.type("");
    h.engine.hold(PLACE);
    await vi.advanceTimersByTimeAsync(300);
    expect(device.drafts.has(WORDS)).toBe(false);
    h.type("second");
    await vi.advanceTimersByTimeAsync(300);
    await h.engine.persistDraftNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(device.drafts.get(WORDS)).toBe("second");
    h.engine.stop();
  });

  it("spec: words that are safe on the server do not hold up the closing of the page, though this device could not store them", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    device.failing = true;
    h.type("a new page");
    await vi.advanceTimersByTimeAsync(300);
    expect(h.asksBeforeLeaving()).toBe(true);
    await h.engine.release();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.sent).toEqual(["a new page"]);
    expect(h.asksBeforeLeaving()).toBe(false);
    h.engine.stop();
  });

  it("spec: a word that is still being composed is not sent when the sheet is found to be free", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.page.text = "みなt";
    h.page.safe = false;
    h.engine.noteComposingChange();
    await h.engine.release();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.sent).toEqual([]);
    h.page.safe = true;
    h.type("港");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sent).toEqual(["港"]);
    h.engine.stop();
  });

  it("spec: nothing was typed: nothing is sent, and nothing is kept", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    await h.engine.release();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.sent).toEqual([]);
    expect(device.drafts.size).toBe(0);
    h.engine.stop();
  });

  it("spec: a copy from elsewhere does not replace them; it is asked about once they are this sheet's", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("mine");
    h.server.revision += 1;
    h.server.text = "a guest was here";
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.applied).toEqual([]);
    expect(h.page.text).toBe("mine");
    await h.engine.release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sent).toEqual([]); // no copy is written over unseen
    expect(h.conflicts).toEqual([{ local: "mine", remote: "a guest was here" }]);
    h.engine.stop();
  });

  it("spec: a question about the emptied sheet shows that sheet and not the words, and no answer replaces them", async () => {
    const h = start({ text: "for everyone" });
    h.type("");
    h.engine.hold(PLACE);
    h.server.revision += 1;
    h.server.text = "a guest was here";
    h.type("secret");
    await h.engine.saveBeforeSwitch();
    expect(h.conflicts).toEqual([{ local: "", remote: "a guest was here" }]);
    expect(h.page.text).toBe("secret");
    expect(h.sent).toEqual([]);
    expect(h.server.text).toBe("a guest was here");
    h.engine.stop();
  });

  it("spec: the lock stores them like any draft, and says when it could not", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("before the lock");
    expect(h.asksBeforeLeaving()).toBe(true); // not on the device yet
    expect(await h.engine.persistDraftNow()).toBe(true);
    expect([...device.drafts]).toEqual([[WORDS, "before the lock"]]);
    expect(h.asksBeforeLeaving()).toBe(false);
    device.failing = true;
    h.type("before the lock, longer");
    expect(await h.engine.persistDraftNow()).toBe(false);
    expect(h.asksBeforeLeaving()).toBe(true);
    h.engine.stop();
  });

  it("spec: typed on while the draft of the sheet is still being written, they are not taken for stored", async () => {
    const h = start({ text: "sheet" });
    let written!: () => void;
    device.slow.set(SHEET, new Promise((resolve) => { written = resolve; }));
    h.type("sheet, changed");
    h.engine.hold(PLACE);
    h.type("A");
    const isStored = h.engine.persistDraftNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(device.drafts.get(WORDS)).toBe("A");
    h.type("AB");
    written();
    expect(await isStored).toBe(false);
    expect(h.engine.refused).toBe(false);
    expect(await h.engine.persistDraftNow()).toBe(true);
    expect(device.drafts.get(WORDS)).toBe("AB");
    h.engine.stop();
  });

  it("spec: thrown away in another tab, they are stored again before they leave this page", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("still on this page");
    await vi.advanceTimersByTimeAsync(300);
    device.drafts.delete(WORDS); // offered there too, and refused
    expect(await h.engine.persistDraftNow()).toBe(true); // a lock, a switch, a closed page
    expect([...device.drafts]).toEqual([[WORDS, "still on this page"]]);
    h.engine.stop();
  });

  it("spec: taken over by another sheet, they are forgotten here, also when a write was still under way", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("moves on");
    void h.engine.persistDraftNow();
    h.engine.stop();
    await h.engine.forgetWords();
    expect(device.drafts.size).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(device.drafts.size).toBe(0);
    expect(h.sent).toEqual([]);
  });

  it("spec: words that were deleted again leave nothing behind", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("no");
    await vi.advanceTimersByTimeAsync(300);
    h.type("");
    await vi.advanceTimersByTimeAsync(300);
    expect(device.drafts.size).toBe(0);
    expect(h.states.at(-1)).toBe("idle");
    h.engine.stop();
  });

  it("spec: a second tap does not make the words the content of the sheet", async () => {
    const h = start({ text: "" });
    h.engine.hold(PLACE);
    h.type("secret");
    h.engine.hold(PLACE);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.engine.held && textOf(h.engine.held)).toBe("");
    expect(h.sent).toEqual([]);
    h.engine.stop();
  });

  it("spec: an engine that starts under words already on the page knows that the server does not have them", async () => {
    const h = start({ text: "typed before", base: "" });
    h.engine.noteCommittedChange();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sent).toEqual(["typed before"]);
    h.engine.stop();
  });
});
