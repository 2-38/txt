/**
 * Deleting a sheet (spec §21): what is said about it is what the server
 * holds. An answer that was lost, and a server of the version before, which
 * knows no such request, are settled with the list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentModel } from "../../packages/protocol/src/document.ts";
import { ApiRequestError, api } from "../../apps/web/src/app/api.ts";
import { RemovalInDoubt, sendRemoval } from "../../apps/web/src/app/sheet-removal.ts";
import { ShareLinks } from "../../apps/web/src/app/share-links.ts";
import { RevisionGuard } from "../../apps/web/src/app/revision-guard.ts";
import { SyncEngine } from "../../apps/web/src/app/sync.ts";

const refused = (status: number) => () => Promise.reject(new ApiRequestError(status, "X", "x"));
const lost = () => Promise.reject(new TypeError("Failed to fetch"));
const listOf = (...ids: string[]) => async () => ({ sheets: ids.map((id) => ({ id })) });

describe("sending the deletion of a sheet", () => {
  it.each([
    ["answered", async () => ({ ok: true }), lost, "removed"],
    ["the sheet has changed since", refused(412), lost, "changed"],
    ["deleted before, here or elsewhere", refused(404), listOf("b"), "missing"],
    ["the answer was lost after it was done", lost, listOf("b"), "missing"],
    ["the server failed after it was done", refused(503), listOf(), "missing"],
  ] as const)("spec: %s", async (_, send, list, outcome) => {
    expect(await sendRemoval("a", send, list, { wait: 0 })).toBe(outcome);
  });

  it.each([
    ["it may still arrive", lost, listOf("a", "b"), "シートを削除できたか、まだ確認できません。あとから削除されることがあります。"],
    ["the server failed over it", refused(503), listOf("a"), "シートを削除できたか、まだ確認できません。あとから削除されることがあります。"],
    ["a server of the version before does not know it", refused(404), listOf("a"), "シートを削除できませんでした。もう一度お試しください。"],
    ["nobody can tell", lost, lost, "シートを削除できたか、まだ確認できません。あとから削除されることがあります。"],
    ["nobody can tell after a 404", refused(404), lost, "シートを削除できたか、まだ確認できません。あとから削除されることがあります。"],
  ] as const)("spec: never claims it is gone when %s", async (_, send, list, message) => {
    await expect(sendRemoval("a", send, list, { wait: 0 })).rejects.toThrow(message);
  });

  it.each([
    ["an older server", refused(404)], ["an expired session", refused(401)], ["silence", lost],
  ] as const)("spec: a refusal of the second request does not settle the first one: %s", async (_, send) => {
    await expect(sendRemoval("a", send, listOf("a"), { isAgain: true, wait: 0 })).rejects.toBeInstanceOf(RemovalInDoubt);
  });

  it("spec: a changed sheet settles it: a late request for the old version does nothing either", async () => {
    expect(await sendRemoval("a", refused(412), listOf("a"), { isAgain: true, wait: 0 })).toBe("changed");
    expect(await sendRemoval("a", refused(404), listOf("b"), { isAgain: true, wait: 0 })).toBe("missing");
  });

  it("spec: a clear refusal is passed on, and nobody is asked", async () => {
    const list = vi.fn(listOf("a"));
    await expect(sendRemoval("a", refused(401), list, { wait: 0 })).rejects.toMatchObject({ status: 401 });
    expect(list).not.toHaveBeenCalled();
  });
});

describe("the open sheet was deleted elsewhere", () => {
  const SHEET = "11111111-1111-4111-8111-111111111111";
  const docOf = (text: string): DocumentModel =>
    ({ schemaVersion: 1, blocks: [{ id: "22222222-2222-4222-8222-222222222222", type: "text", text }], media: {} });

  beforeEach(() => {
    vi.useFakeTimers();
    const target = { addEventListener: () => undefined, removeEventListener: () => undefined };
    vi.stubGlobal("window", {
      ...target,
      setTimeout: (handler: () => void, ms: number) => setTimeout(handler, ms),
      clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    });
    vi.stubGlobal("document", { hidden: false, ...target });
    vi.stubGlobal("BroadcastChannel", undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function open(sheetId: string | undefined) {
    const page = { text: "synced" };
    const gone = vi.fn();
    const states: string[] = [];
    vi.spyOn(api, "document").mockImplementation(refused(404));
    const put = vi.spyOn(api, "putDocument").mockImplementation(refused(404));
    const engine = new SyncEngine({
      bridge: { lastDroppedMediaIds: [], encryptDocument: async () => ({ nonce: "n", ciphertext: "c" }) } as never,
      callbacks: {
        getDocument: () => docOf(page.text),
        applyRemote: () => undefined,
        onState: (state) => { states.push(state); },
        onConflict: async () => "use-remote",
        isSafePoint: () => true,
        onGone: gone,
      },
      accountId: "a", documentId: SHEET, sheetId, keyVersion: 1, vaultKey: new Uint8Array(32),
      baseEtag: `"d-${SHEET}-e-1-r5"`, baseRevision: 5, revisions: new RevisionGuard(SHEET, null),
    });
    engine.start();
    return { engine, page, gone, states, put };
  }

  it("spec: the page is told by a look for changes, again and again until it leaves", async () => {
    const { engine, gone } = open(SHEET);
    await vi.advanceTimersByTimeAsync(2_600);
    expect(gone).toHaveBeenCalledTimes(1);
    expect(engine.isUnsent).toBe(false);
    await vi.advanceTimersByTimeAsync(2_600);
    expect(gone).toHaveBeenCalledTimes(2);
    engine.stop();
  });

  it("spec: words that were never sent count as such, and are not called offline", async () => {
    const { engine, page, gone, states, put } = open(SHEET);
    page.text = "written too late";
    engine.noteCommittedChange();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(put).toHaveBeenCalledTimes(1);
    expect(gone).toHaveBeenCalled();
    expect(engine.isUnsent).toBe(true);
    expect(states).not.toContain("offline");
    engine.stop();
  });

  it("spec: words that were taken back while their save is unanswered count as unsent, too", async () => {
    const { engine, page, put } = open(SHEET);
    let lose = (): void => undefined;
    put.mockImplementation(() => new Promise((_, reject) => { lose = () => reject(new TypeError("Failed to fetch")); }));
    page.text = "sent, and perhaps stored";
    engine.noteCommittedChange();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(put).toHaveBeenCalledTimes(1);
    page.text = "synced";
    engine.noteCommittedChange();
    expect(engine.isUnsent).toBe(true);
    lose();
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.isUnsent).toBe(true);
    engine.stop();
  });

  it("main is never taken for a deleted sheet", async () => {
    const { engine, gone } = open(undefined);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(gone).not.toHaveBeenCalled();
    engine.stop();
  });
});

describe("the links of a sheet that may be deleted", () => {
  it("spec: a link that was made and not shown yet is given up, unless the deletion was refused (§21, §22)", async () => {
    const links = new ShareLinks();
    const made = await links.publish("sheet-a", "read", async () => ({ id: "read" }));
    const remove = (send: () => Promise<unknown>) => links.end("sheet-a", ["read", "edit"], () =>
      sendRemoval("sheet-a", send, async () => ({ sheets: [{ id: "sheet-a" }] }), { wait: 0 })).catch((error: unknown) => error);
    const refused = new ApiRequestError(400, "BAD_REQUEST", "refused");
    expect(await remove(async () => { throw refused; })).toBe(refused);
    expect(links.works("sheet-a", "read", made!)).toBe(true);
    expect(await remove(async () => { throw new TypeError("Failed to fetch"); })).toBeInstanceOf(RemovalInDoubt);
    expect(links.works("sheet-a", "read", made!)).toBe(false);
  });
});
