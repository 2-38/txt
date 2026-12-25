/**
 * SyncEngine archive-and-blank-reset & sync_epoch tracking tests (spec §10.4, §10.5).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentModel } from "../../packages/protocol/src/document.ts";

const draftStore = vi.hoisted(() => ({ saved: [] as string[], cleared: 0 }));
vi.mock("../../apps/web/src/app/drafts.ts", () => ({
  saveDraft: async (draft: { plaintextDocument: string }) => { draftStore.saved.push(draft.plaintextDocument); },
  clearDraft: async () => { draftStore.cleared += 1; },
}));

const { api, ApiRequestError } = await import("../../apps/web/src/app/api.ts");
const { RevisionGuard } = await import("../../apps/web/src/app/revision-guard.ts");
const { SyncEngine } = await import("../../apps/web/src/app/sync.ts");

const DOC_ID = "11111111-1111-4111-8111-111111111111";
const BLOCK = "22222222-2222-4222-8222-222222222222";
const etag = (epoch: number, revision: number): string => `"d-${DOC_ID}-e-${epoch}-r${revision}"`;
const docOf = (text: string): DocumentModel => ({
  schemaVersion: 1,
  blocks: [{ id: BLOCK, type: "text", text }],
  media: {},
});
const serverCopy = (epoch: number, revision: number, text: string) => ({
  data: {
    accountId: "a",
    documentId: DOC_ID,
    syncEpoch: epoch,
    revision,
    encryptedRevision: revision,
    formatVersion: 1,
    keyVersion: 1,
    mutationId: crypto.randomUUID(),
    nonce: "n",
    ciphertext: `${revision}:${text}`,
    referencedMediaIds: [],
    updatedAt: 0,
  },
  etag: etag(epoch, revision),
  notModified: false,
});

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

function makeHarness(options: {
  epoch: number;
  revision: number;
  text: string;
  onConflict?: (details: { local: DocumentModel; remote: DocumentModel; archivedReset?: boolean }) => Promise<"keep-local" | "use-remote">;
}) {
  const listeners = new Map<string, Array<() => void>>();
  const on = (name: string, handler: () => void): void => {
    listeners.set(name, [...(listeners.get(name) ?? []), handler]);
  };
  vi.stubGlobal("window", {
    setTimeout: (handler: () => void, ms: number) => setTimeout(handler, ms),
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    addEventListener: on,
    removeEventListener: () => undefined,
  });
  vi.stubGlobal("document", { hidden: false, addEventListener: on, removeEventListener: () => undefined });
  vi.stubGlobal("BroadcastChannel", undefined);

  const editor = { text: options.text };
  const applied: Array<{ text: string; archivedReset?: boolean }> = [];
  const conflicts: Array<{ archivedReset?: boolean }> = [];
  const storage = memoryStorage();
  const revisions = new RevisionGuard(DOC_ID, storage);
  revisions.record(options.revision);

  const engine = new SyncEngine({
    bridge: {
      lastDroppedMediaIds: [],
      decryptDocument: async (input: { ciphertext: string; encryptedRevision: number }) => {
        const [sealedAt, ...rest] = input.ciphertext.split(":");
        if (Number(sealedAt) !== input.encryptedRevision) throw new Error("decrypt failed");
        return docOf(rest.join(":"));
      },
      encryptDocument: async (input: { document: DocumentModel; encryptedRevision: number }) => ({
        nonce: "n",
        ciphertext: `${input.encryptedRevision}:${(input.document.blocks[0] as { text: string }).text}`,
      }),
    } as never,
    callbacks: {
      getDocument: () => docOf(editor.text),
      applyRemote: (remote, info) => {
        editor.text = (remote.blocks[0] as { text: string }).text;
        applied.push({ text: editor.text, archivedReset: info?.archivedReset });
      },
      onState: () => undefined,
      onConflict: async (details) => {
        conflicts.push({ archivedReset: details.archivedReset });
        return options.onConflict ? options.onConflict(details) : "keep-local";
      },
      isSafePoint: () => true,
    },
    accountId: "a",
    documentId: DOC_ID,
    keyVersion: 1,
    vaultKey: new Uint8Array(32),
    baseEtag: etag(options.epoch, options.revision),
    baseSyncEpoch: options.epoch,
    baseRevision: options.revision,
    revisions,
  });
  engine.start();

  return {
    engine,
    editor,
    applied,
    conflicts,
    revisions,
    focus() {
      for (const handler of listeners.get("focus") ?? []) handler();
    },
    type(text: string) {
      editor.text = text;
      engine.noteCommittedChange();
    },
  };
}

describe("SyncEngine archive-reset & sync_epoch handling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    draftStore.saved.length = 0;
    draftStore.cleared = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("clean tab automatically adopts a remote blank reset when sync_epoch increases", async () => {
    const h = makeHarness({ epoch: 1, revision: 3, text: "old sheet" });
    vi.spyOn(api, "document").mockResolvedValueOnce(serverCopy(2, 4, ""));

    h.focus();
    await vi.advanceTimersByTimeAsync(10);

    expect(h.applied).toEqual([{ text: "", archivedReset: true }]);
    expect(h.editor.text).toBe("");
    expect(h.revisions.current()).toBe(4);
    h.engine.stop();
  });

  it("dirty tab receives 412 with archivedReset=true and writes unsaved edits when user picks keep-local", async () => {
    const h = makeHarness({
      epoch: 1,
      revision: 3,
      text: "old sheet",
      onConflict: async () => "keep-local",
    });
    const putSpy = vi
      .spyOn(api, "putDocument")
      .mockRejectedValueOnce(new ApiRequestError(412, "PRECONDITION_FAILED", "stale ETag"))
      .mockResolvedValueOnce({
        etag: etag(2, 5),
        revision: 5,
        mutationId: "m5",
        updatedAt: 1,
      });
    vi.spyOn(api, "document").mockResolvedValueOnce(serverCopy(2, 4, ""));

    h.type("unsaved note");
    await vi.advanceTimersByTimeAsync(1000);

    expect(h.conflicts).toEqual([{ archivedReset: true }]);
    expect(putSpy).toHaveBeenCalledTimes(2);
    expect(putSpy.mock.calls[1]?.[1]).toBe(etag(2, 4));
    expect(h.revisions.current()).toBe(5);
    h.engine.stop();
  });

  it("dirty tab discards unsaved edits and adopts blank sheet when user picks use-remote on archivedReset", async () => {
    const h = makeHarness({
      epoch: 1,
      revision: 3,
      text: "old sheet",
      onConflict: async () => "use-remote",
    });
    vi.spyOn(api, "putDocument").mockRejectedValueOnce(
      new ApiRequestError(412, "PRECONDITION_FAILED", "stale ETag"),
    );
    vi.spyOn(api, "document").mockResolvedValueOnce(serverCopy(2, 4, ""));

    h.type("discard me");
    await vi.advanceTimersByTimeAsync(500);

    expect(h.conflicts).toEqual([{ archivedReset: true }]);
    expect(h.applied).toEqual([{ text: "", archivedReset: true }]);
    expect(h.editor.text).toBe("");
    expect(draftStore.cleared).toBeGreaterThanOrEqual(1);
    h.engine.stop();
  });

  it("archiveAndReset updates base ETag/epoch/revision, records RevisionGuard, and clears drafts", async () => {
    const h = makeHarness({ epoch: 1, revision: 3, text: "to archive" });
    const empty = docOf("");

    const outcome = await h.engine.archiveAndReset(async (ctx) => {
      expect(ctx.etag).toBe(etag(1, 3));
      expect(ctx.syncEpoch).toBe(1);
      expect(ctx.revision).toBe(3);
      return {
        etag: `W/${etag(2, 4)}`,
        syncEpoch: 2,
        revision: 4,
        mutationId: "m4",
        expectedMutationId: "m4",
        emptyDocument: empty,
      };
    });

    expect(outcome).toBe("ok");
    expect(h.revisions.current()).toBe(4);
    expect(draftStore.cleared).toBeGreaterThanOrEqual(1);

    // Subsequent edit saves cleanly against the new epoch-2 ETag at revision 5.
    const putSpy = vi.spyOn(api, "putDocument").mockResolvedValueOnce({
      etag: etag(2, 5),
      revision: 5,
      mutationId: "m5",
      updatedAt: 2,
    });
    h.type("fresh start");
    await vi.advanceTimersByTimeAsync(500);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0]?.[1]).toBe(etag(2, 4));
    h.engine.stop();
  });

  it("preserves local edits made while archiveAndReset is in flight instead of wiping them", async () => {
    const h = makeHarness({ epoch: 1, revision: 3, text: "archived text" });
    const empty = docOf("");
    const putSpy = vi.spyOn(api, "putDocument").mockResolvedValueOnce({
      etag: etag(2, 5),
      revision: 5,
      mutationId: "m5",
      updatedAt: 2,
    });

    const outcome = await h.engine.archiveAndReset(async () => {
      // Simulate an edit arriving while the archive request is in flight.
      h.type("typed while archiving");
      return {
        etag: etag(2, 4),
        syncEpoch: 2,
        revision: 4,
        mutationId: "m4",
        expectedMutationId: "m4",
        emptyDocument: empty,
      };
    });

    expect(outcome).toBe("edited-during-archive");
    expect(draftStore.cleared).toBe(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0]?.[1]).toBe(etag(2, 4));
    h.engine.stop();
  });

  it("does not rewind base or blank editor when a concurrent poll already applied a newer revision", async () => {
    const h = makeHarness({ epoch: 1, revision: 3, text: "old" });
    const empty = docOf("");
    vi.spyOn(api, "document").mockResolvedValueOnce(serverCopy(2, 5, "from tab B"));

    const outcome = await h.engine.archiveAndReset(async () => {
      // Poll lands and applies r5 from Tab B before our r4 response returns.
      h.focus();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      return {
        etag: etag(2, 4),
        syncEpoch: 2,
        revision: 4,
        mutationId: "m4",
        expectedMutationId: "m4",
        emptyDocument: empty,
      };
    });

    expect(outcome).toBe("superseded");
    expect(h.editor.text).toBe("from tab B");
    expect(h.revisions.current()).toBe(5);
    h.engine.stop();
  });

  it("refreshes unconditionally instead of pairing emptyDocument with a later mutation's ETag on replay", async () => {
    const h = makeHarness({ epoch: 1, revision: 3, text: "old" });
    const empty = docOf("");
    const docSpy = vi.spyOn(api, "document").mockResolvedValueOnce(serverCopy(2, 5, "tab B edit"));

    const outcome = await h.engine.archiveAndReset(async () => ({
      etag: etag(2, 5),
      syncEpoch: 2,
      revision: 5,
      mutationId: "m5-from-tab-b",
      expectedMutationId: "m4-mine",
      emptyDocument: empty,
    }));

    expect(outcome).toBe("superseded");
    expect(docSpy).toHaveBeenCalledTimes(1);
    expect(h.editor.text).toBe("tab B edit");
    h.engine.stop();
  });
});
