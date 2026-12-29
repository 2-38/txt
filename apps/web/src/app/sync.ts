/**
 * Sync engine (spec §10).
 *
 * Separate states rather than a single dirty flag: editGeneration,
 * committedGeneration, inFlightSave.
 *
 * - 700ms debounce after the last committed change; at most 5s of continuous
 *   committed input before sending (IME safe points take priority, §9.6).
 * - Conditional GET: every 5s while interacting, every 30s after 60s idle,
 *   stopped when hidden, resumed on focus/visibility/online.
 * - 412 keeps the unsaved content, fetches and decrypts the latest, and either
 *   declares equality (normalized model) or shows both for manual resolution.
 * - Retries use 1/2/4s... up to 30s with jitter, respecting 429 Retry-After.
 *   Auth failures and decrypt failures do not loop forever.
 */

import {
  DocumentFormatError,
  MAX_DOCUMENT_JSON_BYTES,
  serializeDocument,
  validateDocument,
} from "../../../../packages/protocol/src/document.ts";
import type { DocumentModel, MediaInfo } from "../../../../packages/protocol/src/document.ts";
import { isEmptyDocumentModel } from "../../../../packages/protocol/src/archive.ts";
import { ApiRequestError, api } from "./api.ts";
import type { DocumentResponse } from "./api.ts";
import type { SheetShare } from "../../../../packages/protocol/src/sheet-share.ts";
import type { CryptoBridge } from "./crypto-bridge.ts";
import { DraftScheduler } from "./draft-scheduler.ts";
import type { RevisionGuard } from "./revision-guard.ts";
import { saveDraft, clearDraft } from "./drafts.ts";
import { t } from "./i18n.ts";

export type SyncState =
  | "idle"
  | "saving"
  | "saved"
  | "local-only"
  | "offline"
  /** Not sent, and this device does not keep it either. */
  | "unstored"
  | "conflict"
  | "auth-expired"
  | "decrypt-failed";

export interface SyncCallbacks {
  getDocument: () => DocumentModel;
  applyRemote: (document: DocumentModel, info?: { archivedReset?: boolean }) => void;
  onState: (state: SyncState, detail?: string) => void;
  onConflict: (details: {
    local: DocumentModel;
    remote: DocumentModel;
    archivedReset?: boolean;
  }) => Promise<"keep-local" | "use-remote">;
  isSafePoint: () => boolean;
  /** The server has this extra sheet no more. Told again with every look for changes, until the page leaves it. */
  onGone?: () => void;
}

/**
 * Sync timings (spec §10.2).
 *
 * Tuned for a seamless feel: a short debounce after the last committed input,
 * a tighter continuous-typing ceiling, and a fast foreground poll. All of them
 * still defer to the IME safe point, which is what keeps input correct — the
 * numbers below trade a little more traffic for noticeably lower latency.
 */
const DEBOUNCE_MS = 300;
const MAX_WAIT_MS = 2000;
const ACTIVE_POLL_MS = 2500;
const IDLE_POLL_MS = 15000;
const IDLE_AFTER_MS = 60000;
const FIRST_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;
/**
 * Coalescing window of the encrypted local draft (spec §9.8): the document is
 * serialised and encrypted at most once per window, not once per keystroke.
 */
const DRAFT_WINDOW_MS = 200;

/** The sheet's JSON is over the limit (spec §11.1). */
class DocumentTooLargeError extends Error {
  constructor() {
    super("document exceeds the size limit");
    this.name = "DocumentTooLargeError";
  }
}

const TOO_LARGE_NOTICE = (): string =>
  t("本文が上限（1MiB）を超えているため保存できません。内容は端末に保持しています。");

/** Shown for as long as a page refuses a rolled-back server copy (§10.4). */
const ROLLBACK_NOTICE = (): string =>
  t("サーバーの内容が以前の版に戻されています。適用していません。この画面の内容は端末に退避しました。再読み込みして確認してください。");

/**
 * What to say while the text is neither sent nor on this device (spec §4.6),
 * with the reason if there is one. A notice that speaks of a copy on the
 * device would not be true then.
 */
function unstoredNotice(detail?: string): string | undefined {
  if (!detail) return undefined;
  const reason = detail === TOO_LARGE_NOTICE() ? t("本文が上限（1MiB）を超えているため保存できません。")
    : detail === ROLLBACK_NOTICE() ? t("サーバーの内容が以前の版に戻されています。適用していません。") : detail;
  return t("{reason}文はこの画面にしかありません。閉じないでください。", { reason });
}

/** Same-browser tab notifications: metadata only, never keys or content. */
const CHANNEL_NAME = "txt-document";
const CHANGE_MESSAGE = "document-changed";

export class SyncEngine {
  private readonly bridge: CryptoBridge;
  private readonly callbacks: SyncCallbacks;
  private readonly accountId: string;
  private readonly documentId: string;
  private readonly keyVersion: number;
  private readonly vaultKey: Uint8Array;

  private baseEtag: string | null = null;
  private baseSyncEpoch = 1;
  /**
   * The encryptedRevision of the copy at the base: the number this page
   * decrypted or sealed itself. The server's own `revision` counter is not
   * authenticated and is never used to build the next save.
   */
  private baseRevision = -1;
  private syncingPromise: Promise<void> | null = null;
  private editGeneration = 0;
  private committedGeneration = 0;
  private inFlight: {
    generation: number;
    mutationId: string;
    encryptedRevision: number;
    document: DocumentModel;
    payload: SavePayload;
  } | null = null;
  /**
   * The content at the current base: what the server holds as far as this
   * page knows. Comparing against it tells a real local change from a
   * "change" that changed nothing (a cancelled composition, Cmd+S).
   */
  private baseDocument: DocumentModel;
  /**
   * Mutation ids of saves that were sent but never confirmed. If the server
   * later shows one of them as its current copy, that copy is this page's own
   * earlier save — its answer was lost — and not somebody else's edit.
   */
  private readonly unconfirmed = new Set<string>();
  /**
   * How many PUTs those ids stand for. A re-send repeats an id, so the set
   * alone cannot tell "one save, refused" from "sent twice: the first attempt
   * may be stored, the second was refused".
   */
  private unconfirmedSends = 0;
  private debounceTimer: number | null = null;
  private maxWaitTimer: number | null = null;
  private pollTimer: number | null = null;
  private retryTimer: number | null = null;
  /** As long as this is the first one, no save has failed since the last that went through. */
  private backoffMs = FIRST_BACKOFF_MS;
  private lastInteraction = Date.now();
  private stopped = false;
  private readonly sheetId?: string;
  private readonly share?: SheetShare;
  private readonly draftScope?: "shared:";
  private syncing = false;
  private dirty = false;
  private channel: BroadcastChannel | null = null;
  private readonly drafts: DraftScheduler;
  /** What is on the page, also while that is not this sheet's (`hold`). */
  private readonly onPage: () => DocumentModel;
  private heldDocument: DocumentModel | null = null;
  /** The draft of the words that have no sheet yet, under a name of their own. */
  private words: DraftScheduler | null = null;
  private wordsAt = Number.NEGATIVE_INFINITY;
  /** Who still keeps a draft of words that are this sheet's by now. */
  private secondCopy: { forgetWords(): Promise<void> } | null = null;
  /** The last thing that was reported, before anything was read into it. */
  private told: { state: SyncState; detail?: string } | null = null;
  /** Drafts whose latest snapshot is not on the device yet. */
  private readonly unstored = new Set<"sheet" | "words">();
  private readonly revisions: RevisionGuard;
  private rollbackRefused = false;
  /**
   * Set while the base ETag is one taken over from a local draft: it names a
   * copy this page never opened, so `baseRevision` (still the revision of the
   * copy that was loaded) says nothing about it. Recognised by the pair, so
   * it stops applying by itself as soon as any path adopts a real base.
   */
  private unopenedBase: { etag: string; revision: number } | null = null;
  private refusedGeneration = -1;
  private forceSave = false;

  constructor(options: {
    bridge: CryptoBridge;
    callbacks: SyncCallbacks;
    accountId: string;
    documentId: string;
    sheetId?: string;
    share?: SheetShare;
    draftScope?: "shared:";
    keyVersion: number;
    vaultKey: Uint8Array;
    /** Base revision/ETag of the document already loaded into the editor. */
    baseEtag?: string | null;
    baseSyncEpoch?: number;
    baseRevision?: number;
    /** The content at that base, when the page shows something else already. */
    baseDocument?: DocumentModel;
    /** Highest revision this device has seen (rollback detection, §10.4). */
    revisions: RevisionGuard;
  }) {
    this.revisions = options.revisions;
    this.bridge = options.bridge;
    // Once a rolled-back copy has been refused, that is the only thing this
    // page reports: no later status (a pending "idle" timer, an offline
    // event, a failing save) may paint over the warning.
    const report = options.callbacks.onState;
    this.onPage = options.callbacks.getDocument;
    this.callbacks = {
      ...options.callbacks,
      getDocument: () => this.heldDocument ?? this.onPage(),
      onState: (state, detail) => {
        this.told = { state, detail };
        const { refused } = this;
        // The sheet is in sync; the words on the page are on this device only.
        if ((state === "idle" || state === "saved") && this.holdsWords()) [state, detail] = ["local-only", undefined];
        if (this.rollbackRefused) report("decrypt-failed", refused ? unstoredNotice(ROLLBACK_NOTICE()) : ROLLBACK_NOTICE());
        else if (!refused) report(state, detail);
        else if (state === "auth-expired" || state === "decrypt-failed") report(state, unstoredNotice(detail));
        else if (state !== "local-only" && state !== "offline" && state !== "saving") report(state, detail);
        // It is on its way for the first time: no reason for alarm yet, and none to speak of this device.
        else if (state !== "offline" && !detail && this.isOnItsWay()) report("saving");
        else report("unstored", unstoredNotice(detail));
      },
    };
    this.baseDocument = snapshotOf(options.baseDocument ?? options.callbacks.getDocument());
    this.accountId = options.accountId;
    this.documentId = options.documentId;
    this.sheetId = options.sheetId;
    this.share = options.share;
    this.draftScope = options.draftScope;
    this.keyVersion = options.keyVersion;
    this.vaultKey = options.vaultKey;
    this.baseEtag = options.baseEtag ?? null;
    this.baseSyncEpoch = options.baseSyncEpoch ?? 1;
    this.baseRevision = options.baseRevision ?? -1;
    this.drafts = new DraftScheduler({
      delayMs: DRAFT_WINDOW_MS,
      capture: () => this.captureDraft(),
      onDurable: (durable) => {
        this.protectPendingDraft("sheet", !durable);
        if (durable) void this.dropSecondCopy();
      },
      onRefused: this.tellAgain,
      // Dropped once the server holds the same content: keeping it would make
      // every reload ask "未確定の入力が残っています" for saved text (§10.6).
      clear: () => clearDraft({ accountId: this.accountId, documentId: this.documentId, scope: this.draftScope }),
    });
  }

  start(): void {
    // Polling may start long after construction (the unsynced-draft question
    // comes first): measure idleness from now, not from then.
    this.lastInteraction = Date.now();
    this.schedulePoll();
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("focus", this.onFocus);
    window.addEventListener("online", this.onFocus);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("pagehide", this.onPageHide);
    this.startChannel();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    // Call persistDraftNow() first when the pending draft must be kept.
    this.drafts.cancel();
    this.words?.cancel();
    this.protectPendingDraft("sheet", false);
    this.protectPendingDraft("words", false);
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("focus", this.onFocus);
    window.removeEventListener("online", this.onFocus);
    window.removeEventListener("offline", this.onOffline);
    window.removeEventListener("pagehide", this.onPageHide);
    this.channel?.close();
    this.channel = null;
  }

  /** The device did not take the text the last time: it may be on the screen only. */
  get refused(): boolean {
    return this.drafts.refused || this.words?.refused === true;
  }

  /**
   * Writes the encrypted local draft now instead of at the end of the
   * coalescing window (lock, page hidden). False: the device could not store
   * it, and the text is only on the screen.
   */
  async persistDraftNow(): Promise<boolean> {
    // Written anew in any case: another tab is offered them too, and may have thrown them away.
    if (this.holdsWords()) this.words?.noteChange();
    await Promise.all([this.drafts.flush(), this.words?.flush()]);
    // Asked now: what was typed while the slower of the two was written is in neither.
    return this.drafts.isStored && (this.words?.isStored ?? true);
  }

  /* ---------------------------------------------------------------- */
  /* Words that have no sheet yet (spec §21)                            */
  /* ---------------------------------------------------------------- */

  /**
   * From this moment on, what is typed may belong to another sheet. This one
   * stays what it is now: that is saved, compared and kept as its draft, and
   * nothing is put on the page. The words are stored on this device under
   * `place`, so that no draft of this sheet ever brings them into it.
   */
  hold(place: { documentId: string; sceneId: string }): void {
    if (this.heldDocument) return;
    void this.dropSecondCopy(); // the page is blank: those words were deleted
    this.heldDocument = snapshotOf(this.callbacks.getDocument());
    this.wordsAt = Number.NEGATIVE_INFINITY;
    void this.drafts.flush(); // written before: still this sheet's
    const clear = (): Promise<void> => clearDraft({ accountId: this.accountId, ...place });
    // One for all times: a write never lands after a later one.
    this.words ??= new DraftScheduler({
      delayMs: DRAFT_WINDOW_MS,
      capture: () => this.holdsWords() ? this.captureDraft(place) : clear,
      onDurable: (durable) => this.protectPendingDraft("words", !durable),
      onRefused: this.tellAgain,
      clear,
    });
  }

  /** This sheet as it was when it was held; null: what is on the page is this sheet's. */
  get held(): DocumentModel | null {
    return this.heldDocument;
  }

  /** For how long nothing has been typed or deleted there (ms); without end if nothing ever was. */
  get wordsRest(): number {
    return Date.now() - this.wordsAt;
  }

  /** The words are this sheet's after all, and go the way of all others. */
  async release(): Promise<void> {
    if (!this.heldDocument) return;
    const typed = !normalizedEqual(this.onPage(), this.heldDocument);
    this.heldDocument = null;
    if (typed) this.noteCommittedChange();
    await this.takeWords(this);
  }

  /** The words that `from` kept are this sheet's now. At every moment one of the two drafts holds them. */
  async takeWords(from: { forgetWords(): Promise<void> }): Promise<void> {
    this.secondCopy = from;
    if (await this.drafts.store()) await this.dropSecondCopy();
  }

  /** This sheet's own draft, or the server, has the words now. */
  private async dropSecondCopy(): Promise<void> {
    const from = this.secondCopy;
    this.secondCopy = null;
    await from?.forgetWords();
  }

  /** Another copy of the words is safe. Also after `stop()`. */
  async forgetWords(): Promise<void> {
    await this.words?.clear();
  }

  /** Whether the device keeps the text has changed, and with it what is true about it. */
  private tellAgain = (): void => {
    if (!this.told || (this.stopped && !this.rollbackRefused)) return;
    const { state, detail } = this.told;
    const isDone = state === "idle" || state === "saved";
    if (!isDone || this.holdsWords() || this.rollbackRefused) this.callbacks.onState(state, detail);
  };

  /** Being sent for the first time, or about to be: not while a composition holds it up. */
  private isOnItsWay(): boolean {
    return this.backoffMs === FIRST_BACKOFF_MS && !this.holdsWords() && (this.syncing || this.mayBeSent());
  }

  private holdsWords(): boolean {
    return this.heldDocument !== null && !isEmptyDocumentModel(this.onPage());
  }

  /** What was held has settled long ago; otherwise a word may still be composed (spec §9.6). */
  private mayBeSent(): boolean {
    return this.heldDocument !== null || this.callbacks.isSafePoint();
  }

  /** Never under words of another sheet, and never under a composition (spec §9.7). */
  private mayBeReplaced(): boolean {
    return this.heldDocument === null && this.callbacks.isSafePoint();
  }

  /**
   * Same-browser notifications (spec §10.5). Only that the document changed is
   * broadcast — never keys or content; receivers re-fetch from the API. A
   * missing notification is harmless because polling still converges.
   */
  private startChannel(): void {
    if (typeof BroadcastChannel === "undefined") return;
    try {
      this.channel = new BroadcastChannel(`${CHANNEL_NAME}:${this.documentId}`);
      this.channel.addEventListener("message", (event) => {
        if (event.data !== CHANGE_MESSAGE) return;
        // Another tab saved: fetch immediately instead of waiting for the poll.
        void this.refreshRemote();
      });
    } catch {
      this.channel = null; // private mode or unsupported: polling covers it
    }
  }

  private announceChange(): void {
    try {
      this.channel?.postMessage(CHANGE_MESSAGE);
    } catch {
      // A failed announcement never affects the save itself.
    }
  }

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer !== null) {
      window.clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    this.clearPollTimer();
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * Marks a committed local change (called from the editor).
   *
   * `force` is for a save that must happen although the visible content is
   * what the server already has — the repair of a stored document whose
   * metadata was inconsistent (spec §8).
   */
  noteCommittedChange(options: { force?: boolean } = {}): void {
    if (this.heldDocument && this.words && !options.force) {
      this.lastInteraction = this.wordsAt = Date.now();
      this.words.noteChange();
      this.callbacks.onState(this.holdsWords() ? "local-only" : "idle");
      return;
    }
    if (options.force) this.forceSave = true;
    this.editGeneration += 1;
    this.committedGeneration = this.editGeneration;
    this.dirty = true;
    this.lastInteraction = Date.now();
    this.drafts.noteChange();
    if (this.rollbackRefused) {
      // Saving will not resume on this page: keep saying so instead of the
      // ordinary "not synced yet" label, while the draft keeps the text safe.
      this.callbacks.onState("decrypt-failed", ROLLBACK_NOTICE());
      return;
    }
    this.callbacks.onState("local-only");
    this.scheduleSave();
  }

  /** Marks an uncommitted change (composing) — never synced (§9.6). */
  noteComposingChange(): void {
    this.editGeneration += 1;
  }

  /** Save now (Cmd/Ctrl+S): only at a safe point, never forcing IME commit. */
  async saveNow(): Promise<void> {
    if (!this.mayBeSent()) return;
    await this.flush();
  }

  /* ---------------------------------------------------------------- */
  /* Saving                                                            */
  /* ---------------------------------------------------------------- */

  /** The version of the server that this page has seen last. */
  get etag(): string | null {
    return this.baseEtag;
  }

  /**
   * Whether the page holds something that the server was not seen to hold. While
   * a save is unanswered the server may have that one: going back to the old
   * base is a change as well (see `unconfirmed`).
   */
  get isUnsent(): boolean {
    return this.dirty && (this.unconfirmed.size > 0 || !normalizedEqual(this.callbacks.getDocument(), this.baseDocument));
  }

  /** Whether an attachment stands on the page that the server was not seen to have in the sheet. */
  get hasUnsentMedia(): boolean {
    const sent = new Set(this.baseDocument.blocks.map((block) => (block.type === "media" ? block.mediaId : null)));
    return this.isUnsent && this.callbacks.getDocument().blocks.some((block) => block.type === "media" && !sent.has(block.mediaId));
  }

  /** An owner's extra sheet can be deleted, here or on another device (spec §21). */
  private isGone(error: unknown): boolean {
    return this.sheetId !== undefined && !this.share && error instanceof ApiRequestError && error.status === 404;
  }

  private documentRouteArgs(): [sheetId?: string, share?: SheetShare] {
    if (this.share) return [undefined, this.share];
    return this.sheetId === undefined ? [] : [this.sheetId];
  }

  async saveBeforeSwitch(): Promise<boolean> {
    await this.syncingPromise;
    await this.saveNow();
    return !this.syncing && !this.dirty && !this.stopped && this.mayBeSent();
  }

  private scheduleSave(): void {
    // Stopped (locked, or a rollback was refused): work that was in flight may
    // still finish, but it starts nothing new.
    if (this.stopped) return;
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      void this.flush();
    }, DEBOUNCE_MS);
    if (this.maxWaitTimer === null) {
      this.maxWaitTimer = window.setTimeout(() => {
        this.maxWaitTimer = null;
        void this.flush();
      }, MAX_WAIT_MS);
    }
  }

  private async flush(): Promise<void> {
    if (this.stopped || this.syncing) return;
    if (!this.dirty) return;
    if (!this.mayBeSent()) {
      // Still composing: defer; the composition state change will re-trigger.
      this.tellAgain();
      return;
    }
    // This exact content was refused for a reason a retry cannot cure (too
    // large, invalid): wait for the next edit instead of sending it again.
    if (this.refusedGeneration === this.committedGeneration) return;
    if (!this.forceSave && this.unconfirmed.size === 0 && normalizedEqual(this.callbacks.getDocument(), this.baseDocument)) {
      // "Changed" without a change (a cancelled composition, a save request
      // on an untouched sheet): there is nothing to send, and treating the
      // page as dirty would keep a newer remote version from being applied.
      this.dirty = false;
      this.discardDraft();
      this.callbacks.onState("idle");
      return;
    }
    this.syncing = true;
    const run = this.pushOnce().finally(() => {
      this.syncing = false;
      if (this.syncingPromise === run) this.syncingPromise = null;
    });
    this.syncingPromise = run;
    await run;
  }

  /**
   * Runs an atomic archive-and-blank-reset serialized against normal saves so
   * no debounced PUT races with POST /api/v1/archives.
   *
   * Returns:
   * - `"ok"`: archive committed and caller should swap editor to `emptyDocument`.
   * - `"edited-during-archive"`: archive committed, but local edits landed while
   *   in flight; base advanced to blank and local edits/draft are preserved to save.
   * - `"superseded"`: archive committed, but another device already wrote a newer
   *   revision; base is kept/refreshed from the server without blanking the editor.
   * - `"conflict"` / `"stopped"` / `"offline"`.
   */
  async archiveAndReset(
    perform: (context: {
      etag: string;
      syncEpoch: number;
      revision: number;
      document: DocumentModel;
    }) => Promise<{
      etag: string;
      syncEpoch: number;
      revision: number;
      mutationId: string;
      expectedMutationId: string;
      emptyDocument: DocumentModel;
    }>,
  ): Promise<"ok" | "edited-during-archive" | "superseded" | "conflict" | "stopped" | "offline"> {
    if (this.stopped || this.rollbackRefused) return "stopped";
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer !== null) {
      window.clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    while (this.syncingPromise) {
      await this.syncingPromise;
    }
    if (this.stopped || this.rollbackRefused) return "stopped";

    this.syncing = true;
    const run = (async (): Promise<
      "ok" | "edited-during-archive" | "superseded" | "conflict" | "stopped" | "offline"
    > => {
      if (this.baseEtag === null) {
        await this.refreshRemote({ force: true });
        if (this.stopped || this.rollbackRefused) return "stopped";
        if (this.baseEtag === null) {
          this.callbacks.onState("offline", t("サーバーに接続できません。"));
          return "offline";
        }
      }
      const baseWhenSent = this.baseEtag;
      const generationAtStart = this.editGeneration;
      const currentDoc = snapshotOf(this.callbacks.getDocument());
      try {
        const result = await perform({
          etag: baseWhenSent,
          syncEpoch: this.baseSyncEpoch,
          revision: this.baseRevision,
          document: currentDoc,
        });
        if (this.stopped) return "stopped";
        this.revisions.record(result.revision);

        // Case A: A concurrent poll already advanced the base past what we sent
        // (e.g. another tab saved r5 while our r4 reset response was in flight).
        // Keep that newer base and do NOT blank out the editor.
        if (this.baseEtag !== baseWhenSent) {
          this.announceChange();
          if (this.dirty) this.scheduleSave();
          return "superseded";
        }

        // Case B: Idempotent replay returned a newer mutation saved by another
        // device after our blank reset landed. Never pair emptyDocument with
        // that later ETag; fetch the real latest copy unconditionally instead.
        if (result.mutationId !== result.expectedMutationId) {
          const editedWhileInFlight = this.editGeneration !== generationAtStart;
          this.inFlight = null;
          this.forgetUnconfirmed();
          if (!editedWhileInFlight) {
            this.dirty = false;
            this.forceSave = false;
            await this.drafts.clear();
          }
          this.announceChange();
          await this.refreshRemote({ force: true });
          if (this.dirty) this.scheduleSave();
          return "superseded";
        }

        // Normal case: our blank reset is the current server copy.
        this.baseEtag = result.etag.replace(/^W\//, "");
        this.baseSyncEpoch = result.syncEpoch;
        this.baseRevision = result.revision;
        this.baseDocument = snapshotOf(result.emptyDocument);
        this.unopenedBase = null;
        this.inFlight = null;
        this.refusedGeneration = -1;
        this.backoffMs = FIRST_BACKOFF_MS;
        this.forgetUnconfirmed();

        // Case C: Local edits or attachments arrived while POST /archives was
        // in flight. Keep them dirty and schedule a save onto the new blank base
        // rather than discarding them.
        if (this.editGeneration !== generationAtStart) {
          this.dirty = true;
          this.forceSave = false;
          this.announceChange();
          this.scheduleSave();
          return "edited-during-archive";
        }

        this.dirty = false;
        this.forceSave = false;
        await this.drafts.clear();
        this.announceChange();
        return "ok";
      } catch (error) {
        if (this.stopped) return "stopped";
        if (error instanceof ApiRequestError && error.status === 412) {
          this.dirty = true;
          await this.resolvePrecondition();
          return "conflict";
        }
        if (this.dirty) this.scheduleSave();
        throw error;
      }
    })();
    const settled = run.then(() => undefined, () => undefined);
    this.syncingPromise = settled;
    try {
      return await run;
    } finally {
      this.syncing = false;
      if (this.syncingPromise === settled) this.syncingPromise = null;
    }
  }

  private async pushOnce(): Promise<void> {
    if (this.baseEtag === null) {
      // No base yet: fetch first so the CAS cannot silently overwrite.
      await this.refreshRemote({ force: true });
      if (this.baseEtag === null) {
        this.callbacks.onState("offline", t("サーバーに接続できません。"));
        this.scheduleRetry();
        return;
      }
    }
    const generation = this.committedGeneration;
    const encryptedRevision = this.baseRevision + 1;
    // A retry of the same content against the same base re-sends the very
    // same bytes under the same mutationId (spec §10.3). Anything else is a
    // new save. (If the first attempt did reach the server, the retry is
    // refused with 412 — the base moved to our own save — and
    // resolvePrecondition recognises that copy as ours.)
    const resend =
      this.inFlight?.generation === generation && this.inFlight.encryptedRevision === encryptedRevision
        ? this.inFlight
        : null;
    const mutationId = resend?.mutationId ?? crypto.randomUUID();
    // What is sealed, and what becomes the base if the save is stored, is the
    // document as it is now — not whatever the shared object holds later.
    const document = resend?.document ?? snapshotOf(this.callbacks.getDocument());
    let payload: SavePayload;
    try {
      payload = resend?.payload ?? (await this.buildPayload({ document, mutationId, encryptedRevision }));
    } catch (error) {
      // A sheet that cannot be sent (invalid, too large) is reported like any
      // other failed save; the text stays in the editor and in the draft.
      await this.handleSaveError(error as Error, generation);
      return;
    }
    // Stopped while the payload was being built: nothing more is sent.
    if (this.stopped) return;
    if (this.baseRevision + 1 !== encryptedRevision || !this.dirty) {
      // A read moved the base while the payload was being encrypted. What was
      // built is sealed for a revision that is no longer next: start over
      // from the base the page holds now, if anything is still unsaved.
      if (this.dirty) this.scheduleSave();
      return;
    }
    this.inFlight = { generation, mutationId, encryptedRevision, document, payload };

    this.callbacks.onState("saving");
    // The draft names it as well: another tab may have to know this save for ours (§10.6).
    if (!this.unconfirmed.has(mutationId)) this.drafts.noteDetail();
    this.unconfirmed.add(mutationId);
    this.unconfirmedSends += 1;
    const sentAgainst = this.baseEtag;
    const knownWhenSent = this.revisions.current();
    try {
      const result = await api.putDocument(
        {
          mutationId,
          formatVersion: payload.formatVersion,
          keyVersion: payload.keyVersion,
          encryptedRevision,
          nonce: payload.nonce,
          ciphertext: payload.ciphertext,
          referencedMediaIds: payload.referencedMediaIds,
        },
        sentAgainst,
        ...this.documentRouteArgs(),
      );
      if (this.stopped) {
        // The page stopped while this save was in flight — a read refused a
        // rollback, or the vault was locked. This answer must not report
        // "saved", move the base, touch the draft or judge anything: what is
        // on screen is no longer this session's document (§10.4). After a
        // lock, an acknowledged save still counts as a copy this device has
        // sealed.
        if (!this.rollbackRefused && (knownWhenSent === null || encryptedRevision > knownWhenSent)) {
          this.revisions.record(encryptedRevision);
        }
        return;
      }
      if (knownWhenSent !== null && encryptedRevision <= knownWhenSent) {
        // The server accepted a revision this device had already seen
        // surpassed (another tab opened a newer copy). An honest server
        // refuses that with 412; accepting it means it went back (§10.4).
        this.refuseRollback();
        return;
      }
      // This device sealed that revision itself: it is the newest it knows.
      this.revisions.record(encryptedRevision);
      this.backoffMs = FIRST_BACKOFF_MS;
      if (this.baseEtag !== sentAgainst) {
        // A read moved the base while this save was in flight. Because the
        // save succeeded against the old base, the base held now is this very
        // save or a copy stored after it: keep it. Going back to the answer's
        // base would make the page forget what it has since applied.
        this.inFlight = null;
        if (this.dirty) this.scheduleSave();
        else this.callbacks.onState("idle");
        return;
      }
      this.baseEtag = result.etag;
      this.baseRevision = encryptedRevision;
      this.baseDocument = document;
      this.forceSave = false;
      this.forgetUnconfirmed();
      // "Still unsynced" needs a change that is really pending: a read may
      // have found the server and the screen equal while this save was in
      // flight, in which case a later generation number alone means nothing.
      const stillUnsynced = this.dirty && this.committedGeneration !== generation;
      this.callbacks.onState(stillUnsynced ? "saving" : "saved");
      if (stillUnsynced) {
        this.scheduleSave();
      } else {
        this.dirty = false;
        // The server now holds this content: the local draft is no longer a
        // recovery source and must not trigger a confirmation on next load.
        this.discardDraft();
        // Tell other tabs in this browser to fetch now instead of waiting for
        // their next poll (spec §10.5).
        this.announceChange();
        this.callbacks.onState("saved");
        window.setTimeout(() => {
          if (!this.dirty) this.callbacks.onState("idle");
        }, 2000);
      }
    } catch (error) {
      if (this.stopped) return;
      if (this.baseEtag !== sentAgainst || !this.dirty) {
        // While this save was in flight a read moved the base (and perhaps
        // found the server already holding what is on screen). Whatever the
        // server said about the old base no longer matters: there is nothing
        // to ask the user and nothing to report as failed. Save again from
        // the base the page holds now, if anything is still unsaved.
        this.inFlight = null;
        if (this.dirty) this.scheduleSave();
        else this.callbacks.onState("idle");
        return;
      }
      await this.handleSaveError(error as Error, generation);
    }
  }

  private async buildPayload(options: {
    document: DocumentModel;
    mutationId: string;
    encryptedRevision: number;
  }): Promise<SavePayload> {
    // Last line of defence: a document that fails validation must never be
    // uploaded, because every client — including ones that cannot repair it —
    // would refuse to open it afterwards (spec §8).
    const issues = validateDocument(options.document);
    if (issues.length > 0) {
      throw new DocumentFormatError("document failed validation before save", issues);
    }
    const json = serializeDocument(options.document);
    // The size limit is checked here, before anything is encrypted or sent:
    // the server would refuse it anyway, and retrying cannot help (§9.6).
    if (new TextEncoder().encode(json).byteLength > MAX_DOCUMENT_JSON_BYTES) {
      throw new DocumentTooLargeError();
    }
    const { nonce, ciphertext } = await this.bridge.encryptDocument({
      mutationId: options.mutationId,
      encryptedRevision: options.encryptedRevision,
      formatVersion: 1,
      keyVersion: this.keyVersion,
      document: options.document,
      documentJson: json,
    });
    const referencedMediaIds = sortedMediaIds(options.document);
    return {
      mutationId: options.mutationId,
      formatVersion: 1,
      keyVersion: this.keyVersion,
      nonce,
      ciphertext,
      referencedMediaIds,
      documentJson: json,
      media: options.document.media,
    };
  }

  /**
   * The server holds what is on screen, or the user chose to give the local
   * copy up: the draft is no longer a recovery source. Never once the page
   * has stopped, whatever a request that was still in flight reports later:
   * after a refused rollback the draft may be the only copy of the newer
   * text, and after a lock the next session may already be writing its own
   * draft under the same key. (A draft left behind that equals the server
   * copy is dropped without a question when the sheet is next opened.)
   */
  private discardDraft(): void {
    if (this.stopped) return;
    void this.drafts.clear();
  }

  /** Every outstanding save is accounted for (confirmed, or left behind by a newer base). */
  private forgetUnconfirmed(): void {
    this.unconfirmed.clear();
    this.unconfirmedSends = 0;
  }

  /**
   * Content that was refused for a reason a retry cannot cure is not sent
   * again — but an edit made while that save was in flight is new content,
   * and its own timers may already have fired while the engine was busy.
   */
  private refuse(generation: number, detail: string): void {
    this.refusedGeneration = generation;
    this.callbacks.onState("local-only", detail);
    if (this.committedGeneration !== generation) this.scheduleSave();
  }

  private async handleSaveError(error: Error, generation: number): Promise<void> {
    if (error instanceof ApiRequestError) {
      if (this.share && error.status === 404) {
        this.callbacks.onState("auth-expired", t("共有リンクを確認してください。"));
        return;
      }
      if (this.isGone(error)) {
        // Sending it again cannot help. The words stay here and in the draft
        // until the page has found out and leaves.
        this.callbacks.onState("local-only");
        this.callbacks.onGone?.();
        return;
      }
      if (error.status === 401) {
        this.callbacks.onState("auth-expired", t("再ログインが必要です。"));
        return; // no infinite retry on 401
      }
      if (error.status === 412) {
        await this.resolvePrecondition();
        return;
      }
      if (error.status === 409) {
        // Mutation conflict: the payload changed under the same id. Send a new
        // mutation id on the next attempt.
        this.inFlight = null;
        this.backoffMs = FIRST_BACKOFF_MS;
        this.scheduleRetry();
        this.callbacks.onState("local-only"); // not on its way any more
        return;
      }
      if (error.status === 422) {
        // Reference or integrity violation: keep the input, stop auto-retry.
        this.refuse(generation, t("参照の整合性が取れないため保存できません。"));
        return;
      }
      if (error.status === 413) {
        this.refuse(generation, TOO_LARGE_NOTICE());
        return; // the same bytes would be refused again
      }
      if (error.status === 429) {
        const retryAfter = 5000;
        this.backoffMs = Math.max(this.backoffMs, retryAfter);
        this.scheduleRetry();
        this.callbacks.onState("local-only");
        return;
      }
    }
    // Decrypt failures and unknown formats are not network failures (§10.6).
    if ((error as Error).message?.includes("decrypt")) {
      this.callbacks.onState("decrypt-failed", t("内容を開けません。データは変更していません。"));
      return;
    }
    if (error instanceof DocumentTooLargeError) {
      // The input is kept as it is — never truncated — and saving resumes by
      // itself once the sheet is back under the limit (spec §4.6, §9.6).
      this.refuse(generation, TOO_LARGE_NOTICE());
      return;
    }
    if (error instanceof DocumentFormatError) {
      // Refusing to save keeps the other devices readable; the local copy is
      // preserved and a retry cannot help until the model is repaired.
      this.refuse(generation, t("本文の整合性が取れないため保存できません。"));
      return;
    }
    this.callbacks.onState("offline");
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer !== null) return;
    const jitter = Math.random() * 0.3 + 0.85;
    const delay = Math.min(this.backoffMs * jitter, MAX_BACKOFF_MS);
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delay);
  }

  /** 412 handling (spec §10.4): compare, then either converge or ask. */
  private async resolvePrecondition(): Promise<void> {
    this.inFlight = null;
    const refusedAgainst = this.baseEtag;
    const knownWhenSent = this.revisions.current();
    let remote: { data?: DocumentResponse; etag?: string; notModified: boolean };
    try {
      remote = await (this.share ? api.document(undefined, undefined, this.share) : this.sheetId ? api.document(undefined, this.sheetId) : api.document());
    } catch {
      this.scheduleRetry();
      return;
    }
    // Stopped while the read was in flight (a refused rollback, a lock):
    // nothing further.
    if (this.stopped) return;
    if (remote.notModified || !remote.data) {
      // An unconditional read always carries the copy; without one there is
      // nothing to compare with, so nothing is adopted as a base unseen.
      this.scheduleRetry();
      return;
    }
    let remoteDocument: DocumentModel;
    try {
      remoteDocument = await this.bridge.decryptDocument({
        mutationId: remote.data.mutationId,
        encryptedRevision: remote.data.encryptedRevision,
        formatVersion: remote.data.formatVersion,
        keyVersion: remote.data.keyVersion,
        nonce: remote.data.nonce,
        ciphertext: remote.data.ciphertext,
      });
    } catch {
      // The copy that blocks the save cannot be opened. Nothing is changed and
      // nothing is retried blindly; the text stays here and in the draft.
      this.callbacks.onState("decrypt-failed", t("内容を開けません。データは変更していません。"));
      return;
    }
    if (this.stopped) return;
    const freshness = this.judgeRevision(remote.data.encryptedRevision, knownWhenSent);
    if (freshness === "rollback") {
      this.refuseRollback();
      return;
    }
    if (freshness === "stale") {
      // A newer copy was processed while this read was in flight: try again
      // from that one.
      this.scheduleRetry();
      return;
    }
    if (this.baseEtag !== refusedAgainst || !this.dirty) {
      // While this read was in flight an ordinary read already dealt with
      // the newer copy (moved the base, perhaps found everything saved). The
      // refusal is settled; whatever is still unsaved goes out from the base
      // the page holds now.
      if (this.dirty) this.scheduleSave();
      return;
    }
    // The mutationId is part of the key derivation and of the AAD, so a copy
    // that decrypted under it really is that mutation.
    const ownSave = this.unconfirmed.has(remote.data.mutationId);
    // More than the save that was just refused is unaccounted for: an earlier
    // one may be stored underneath the copy the server shows now.
    const earlierSaveOutstanding = this.unconfirmedSends > 1;
    this.forgetUnconfirmed();

    const local = this.callbacks.getDocument();
    const archivedReset = remote.data.syncEpoch > this.baseSyncEpoch;
    // Equality is decided on the normalized common model, never on ciphertext
    // bytes (randomized nonces would differ even for identical content).
    if (normalizedEqual(local, remoteDocument)) {
      this.baseEtag = remote.etag ?? this.baseEtag;
      this.baseSyncEpoch = remote.data.syncEpoch;
      this.baseRevision = remote.data.encryptedRevision;
      this.baseDocument = snapshotOf(remoteDocument);
      this.dirty = false;
      this.forceSave = false;
      this.discardDraft();
      this.callbacks.onState("saved");
      return;
    }
    if (ownSave) {
      // The server's copy is this page's own earlier save, whose answer was
      // lost; what is on screen simply continues from it. Save on top of it —
      // there is no other writer to ask the user about.
      this.baseEtag = remote.etag ?? this.baseEtag;
      this.baseSyncEpoch = remote.data.syncEpoch;
      this.baseRevision = remote.data.encryptedRevision;
      this.baseDocument = snapshotOf(remoteDocument);
      this.scheduleSave();
      return;
    }
    if (!earlierSaveOutstanding && normalizedEqual(local, this.baseDocument)) {
      // Marked dirty without a real change (a cancelled composition, a save
      // request): there is nothing of the user's to weigh against the newer
      // copy, so it is taken like any other remote version — at a safe point,
      // by the ordinary poll. (With an earlier save unaccounted for, going
      // back to the base may be the user undoing that save: ask instead.)
      this.dirty = false;
      this.forceSave = false;
      this.discardDraft();
      this.callbacks.onState("idle");
      void this.refreshRemote();
      return;
    }

    this.callbacks.onState("conflict", t("競合があります。"));
    const decision = await this.callbacks.onConflict({ local, remote: remoteDocument, archivedReset });
    // The page stopped while the question was open — it was locked, or a read
    // refused a rollback. It no longer syncs: no answer replaces the screen
    // or gives the draft up.
    if (this.stopped) return;
    if (this.baseEtag !== refusedAgainst || !this.dirty) {
      // The question can stay open for a long time, and reads go on behind
      // it. One of them has moved the base (by finding the server and the
      // screen equal): the conflict the question was about is gone, and the
      // copy it showed is outdated. Applying that copy now would put an old
      // version on screen and move the base backwards.
      if (decision === "use-remote" && this.dirty && this.mayBeReplaced()) {
        // Something changed locally after that read — an upload that was
        // still running inserted its block behind the question. The user
        // chose the server's copy over the local one, so the copy at the
        // current base goes on screen. Clearing `dirty` alone would leave
        // content that is neither saved nor known to be unsaved.
        this.dirty = false;
        this.forceSave = false;
        // Cleared before the apply, which may itself start a (repair) save.
        this.discardDraft();
        // The app takes the object it is given as its own state: it gets the
        // copy the base was, and the engine keeps a fresh one.
        const serverCopy = this.baseDocument;
        this.baseDocument = snapshotOf(serverCopy);
        this.callbacks.applyRemote(serverCopy);
      }
      if (this.dirty) {
        // Kept on purpose — or a composition is under way, and the editor
        // must not be replaced now. Either way what is on screen continues
        // from the current base, so it is saved from there; with the base up
        // to date there is no conflict left to ask about.
        this.scheduleSave();
        return;
      }
      if (decision === "use-remote") {
        // The screen holds the copy at the base; take anything newer the
        // usual way.
        this.callbacks.onState("idle");
        void this.refreshRemote();
      }
      return;
    }
    if (decision === "use-remote") {
      const baseBeforeAnswer = this.baseEtag;
      const syncEpochBeforeAnswer = this.baseSyncEpoch;
      const revisionBeforeAnswer = this.baseRevision;
      const documentBeforeAnswer = this.baseDocument;
      this.baseEtag = remote.etag ?? null;
      this.baseSyncEpoch = remote.data.syncEpoch;
      this.baseRevision = remote.data.encryptedRevision;
      this.baseDocument = snapshotOf(remoteDocument);
      this.dirty = false;
      this.forceSave = false;
      // The local copy was discarded on purpose: it must not be offered back.
      // Cleared before the apply, which may itself start a new (repair) save.
      this.discardDraft();
      if (!this.mayBeReplaced()) {
        // A composition is under way: the editor must not be touched now, so
        // the choice cannot be carried out. The base goes back to where it
        // was. When the composition ends the app reports a change (it may
        // have committed new text), the save is refused again, and the
        // question is asked again on what is then on screen.
        this.baseEtag = baseBeforeAnswer;
        this.baseSyncEpoch = syncEpochBeforeAnswer;
        this.baseRevision = revisionBeforeAnswer;
        this.baseDocument = documentBeforeAnswer;
        this.callbacks.onState("idle");
        return;
      }
      this.callbacks.applyRemote(remoteDocument, { archivedReset });
      this.callbacks.onState("saved");
      return;
    }
    if (decision === "keep-local") {
      // Keep editing; the next save uses the refreshed base ETag.
      this.baseEtag = remote.etag ?? this.baseEtag;
      this.baseSyncEpoch = remote.data.syncEpoch;
      this.baseRevision = remote.data.encryptedRevision;
      this.baseDocument = snapshotOf(remoteDocument);
      this.inFlight = null;
      this.scheduleSave();
    }
  }

  /* ---------------------------------------------------------------- */
  /* Fetching                                                          */
  /* ---------------------------------------------------------------- */

  private onVisibility = (): void => {
    if (document.hidden) {
      this.clearPollTimer();
      // Best-effort save when going background; never rely on unload events.
      void this.persistDraftNow();
      if (this.callbacks.isSafePoint()) void this.flush();
      return;
    }
    this.lastInteraction = Date.now();
    void this.refreshRemote();
    this.schedulePoll();
  };

  private onOffline = (): void => {
    // With nothing unsaved there is nothing "not synced yet" to announce.
    if (this.dirty) this.callbacks.onState("offline");
  };

  // Protect the small window between typing and IndexedDB committing the
  // encrypted draft. A browser navigation (including opening an import link
  // in this tab) can otherwise cancel the write when it tears down the page.
  private protectPendingDraft(draft: "sheet" | "words", pending: boolean): void {
    if (pending) this.unstored.add(draft);
    else this.unstored.delete(draft);
    if (this.unstored.size > 0 && !this.stopped) window.addEventListener("beforeunload", this.onBeforeUnload);
    else window.removeEventListener("beforeunload", this.onBeforeUnload);
  }

  private onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (!this.dirty && !this.holdsWords()) return;
    event.preventDefault();
    event.returnValue = "";
    void this.persistDraftNow();
  };

  private onPageHide = (): void => {
    void this.persistDraftNow();
  };

  private onFocus = (): void => {
    this.lastInteraction = Date.now();
    void this.refreshRemote();
    this.schedulePoll();
  };

  private schedulePoll(): void {
    this.clearPollTimer();
    if (this.stopped || document.hidden) return;
    const idleFor = Date.now() - this.lastInteraction;
    const interval = idleFor > IDLE_AFTER_MS ? IDLE_POLL_MS : ACTIVE_POLL_MS;
    this.pollTimer = window.setTimeout(() => {
      // Reserve the next poll only after this response returns (§10.2).
      void this.refreshRemote().finally(() => this.schedulePoll());
    }, interval);
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async refreshRemote(options: { force?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    if (!options.force && this.dirty) {
      // Local changes are pending: fetching is still allowed, but a remote
      // version is only applied at a safe point.
      if (!this.callbacks.isSafePoint()) return;
    }
    const knownWhenSent = this.revisions.current();
    const baseWhenSent = this.baseEtag;
    // An ETag taken over from a draft names a copy this page has not opened.
    // "Anything newer than that?" could be answered "no" for ever while the
    // screen shows an older copy, so the read is unconditional until a real
    // base has been adopted.
    const unopened = this.baseEtagIsUnopened();
    try {
      const result = await api.document(unopened ? undefined : baseWhenSent ?? undefined, ...this.documentRouteArgs());
      if (this.stopped) return;
      if (result.notModified) {
        // 304 says "the copy at the base you sent is still the current one".
        // If this device had already opened a newer copy when the request
        // went out (another tab did), an honest server holds at least that
        // copy and would have sent it: this one went back to the base (§10.4).
        // The numbers compared are both authenticated — the mark, and the
        // revision of the base this page decrypted or sealed itself. That is
        // only true while the ETag and the revision describe the same copy,
        // which is why a base taken over from a draft is never read
        // conditionally (above) and is excluded here as well.
        if (
          baseWhenSent !== null && this.baseEtag === baseWhenSent && !unopened &&
          knownWhenSent !== null && this.baseRevision < knownWhenSent
        ) {
          this.refuseRollback();
        }
        return;
      }
      if (!result.data) return;
      const remoteDocument = await this.bridge.decryptDocument({
        mutationId: result.data.mutationId,
        encryptedRevision: result.data.encryptedRevision,
        formatVersion: result.data.formatVersion,
        keyVersion: result.data.keyVersion,
        nonce: result.data.nonce,
        ciphertext: result.data.ciphertext,
      });
      // Stopped while the copy was being opened (locked, or another read
      // refused a rollback): it is not judged and not applied.
      if (this.stopped) return;
      const freshness = this.judgeRevision(result.data.encryptedRevision, knownWhenSent);
      if (freshness === "rollback") {
        this.refuseRollback();
        return;
      }
      // Overtaken by a newer copy while in flight: there is nothing to do.
      if (freshness === "stale") return;
      // The answer is relative to the base that was sent. If the base has
      // moved since — this page saved, or another read was applied — this is
      // at best the copy the page already holds (its own save echoed back),
      // and applying it would only throw the undo history away.
      if (this.baseEtag !== baseWhenSent) return;
      if (
        this.dirty && !this.syncing && this.unconfirmed.size === 0 &&
        normalizedEqual(this.callbacks.getDocument(), this.baseDocument)
      ) {
        // Marked dirty without a real change (a cancelled composition): the
        // remote version is applied as if nothing had been touched. Not while
        // a save of this page is in flight or unconfirmed — if that save was
        // stored, the server holds what was sent, and a screen that has gone
        // back to the old base IS a change (see `unconfirmed`).
        this.dirty = false;
        this.forceSave = false;
        this.discardDraft();
        this.callbacks.onState("idle");
      }
      if (this.dirty) {
        // Unsaved local edits exist: never replace them silently.
        if (normalizedEqual(this.callbacks.getDocument(), remoteDocument)) {
          // The content already converged: adopt the newer base and stop.
          this.baseEtag = result.etag ?? this.baseEtag;
          this.baseSyncEpoch = result.data.syncEpoch;
          this.baseRevision = result.data.encryptedRevision;
          this.baseDocument = snapshotOf(remoteDocument);
          this.dirty = false;
          this.forceSave = false;
          // Every save still unaccounted for was sent against a base the
          // server has left; none can be underneath the copy just adopted.
          this.forgetUnconfirmed();
          this.discardDraft();
          this.callbacks.onState("saved");
          return;
        }
        // The remote moved while local edits were pending. Rebasing onto the
        // new revision here would let this (possibly stale) local copy
        // silently overwrite newer remote content — a lost update. Keep the
        // old base instead: the next save fails closed with 412 and goes
        // through the explicit conflict dialog (spec §10.4).
        return;
      }
      // Never replace the editor's content under an IME composition (spec
      // §9.7, §10.4): composing does not make the engine dirty, so this is
      // checked on its own. The base stays as it is, so the next poll fetches
      // the same copy again and applies it once the input has settled.
      if (!this.mayBeReplaced()) return;
      const archivedReset = result.data.syncEpoch > this.baseSyncEpoch;
      this.baseEtag = result.etag ?? this.baseEtag;
      this.baseSyncEpoch = result.data.syncEpoch;
      this.baseRevision = result.data.encryptedRevision;
      this.baseDocument = snapshotOf(remoteDocument);
      this.forgetUnconfirmed();
      this.callbacks.applyRemote(remoteDocument, { archivedReset });
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 401) {
        this.callbacks.onState("auth-expired", t("再ログインが必要です。"));
        return;
      }
      if (this.share && error instanceof ApiRequestError && error.status === 404) {
        this.callbacks.onState("auth-expired", t("共有リンクを確認してください。"));
      }
      if (this.isGone(error)) this.callbacks.onGone?.();
      // Network hiccups keep the polling cadence; no tight retry loop.
    }
  }

  /**
   * Classifies a copy this device has just decrypted (so its revision is
   * authenticated) and remembers it when it is acceptable.
   *
   * - `rollback`: older than what was known when the request was sent. The
   *   server is offering a past version (spec §10.4).
   * - `stale`: not older than that, but a newer copy has been processed since;
   *   the response simply arrived late and is ignored.
   */
  private judgeRevision(encryptedRevision: number, knownWhenSent: number | null): "ok" | "stale" | "rollback" {
    if (!this.revisions.accepts(encryptedRevision, knownWhenSent)) return "rollback";
    if (!this.revisions.accepts(encryptedRevision)) return "stale";
    this.revisions.record(encryptedRevision);
    return "ok";
  }

  /**
   * A copy older than one this device has already opened is never applied and
   * never used as a save base (spec §10.4). Syncing stops for this page: the
   * user reloads and decides at the gate. What is on screen may now be the
   * only copy of the newer text, so it is stored as a local draft first and
   * every later keystroke keeps being stored.
   */
  private refuseRollback(): void {
    // A page that had already stopped has nothing of its own on screen any
    // more (the editor is emptied at a lock), and what it stored then stands.
    const firstStop = !this.stopped;
    this.rollbackRefused = true;
    this.stopped = true;
    this.clearTimers();
    if (firstStop) {
      this.drafts.noteChange();
      void this.drafts.flush();
    }
    this.callbacks.onState("decrypt-failed", ROLLBACK_NOTICE());
  }

  /**
   * Re-bases the next save onto the base a local draft was written against.
   * If the server has moved past that base, the save fails closed with 412
   * and the explicit conflict dialog runs (spec §10.4) instead of this copy
   * silently overwriting newer remote content.
   *
   * `mutationIds`: the saves that were unanswered when the draft was written.
   * If one of them did arrive, that copy is no other writer's. They stay
   * unanswered here, and so go into this page's own draft as well.
   */
  setBaseFromDraft(baseEtag: string | null, mutationIds: readonly string[] = []): void {
    for (const mutationId of mutationIds) {
      this.unconfirmed.add(mutationId);
      this.unconfirmedSends += 1;
    }
    // A draft written by an earlier build may hold the weak form the edge
    // sent (`W/"…"`). It names the same copy as the strong form this page
    // holds, and must not be taken for another one.
    const etag = baseEtag?.replace(/^W\//, "") ?? null;
    if (!etag || etag === this.baseEtag) return;
    this.baseEtag = etag;
    this.unopenedBase = { etag, revision: this.baseRevision };
  }

  /** True while the base ETag is one taken over from a draft (see `unopenedBase`). */
  private baseEtagIsUnopened(): boolean {
    return (
      this.unopenedBase !== null &&
      this.unopenedBase.etag === this.baseEtag &&
      this.unopenedBase.revision === this.baseRevision
    );
  }

  /* ---------------------------------------------------------------- */
  /* Local persistence                                                 */
  /* ---------------------------------------------------------------- */

  /**
   * Snapshots the document for the local draft, or the words that have no
   * sheet yet for theirs (`words`: where). Everything is read synchronously —
   * the draft must describe the document as it is at this instant — and only
   * the encryption and the IndexedDB write are deferred.
   */
  private captureDraft(words?: { documentId: string; sceneId: string }): () => Promise<void> {
    const draft = {
      vaultKey: this.vaultKey,
      accountId: this.accountId,
      documentId: words?.documentId ?? this.documentId,
      ...(words ? { sceneId: words.sceneId } : { scope: this.draftScope }),
      plaintextDocument: serializeDocument(words ? this.onPage() : this.callbacks.getDocument()),
      baseEtag: words ? null : this.baseEtag,
      mutationIds: words ? [] : [...this.unconfirmed],
      keyVersion: this.keyVersion,
      provisional: words ? !this.callbacks.isSafePoint() : !this.mayBeSent(),
    };
    return () => saveDraft(draft);
  }
}

interface SavePayload {
  mutationId: string;
  formatVersion: number;
  keyVersion: number;
  nonce: string;
  ciphertext: string;
  referencedMediaIds: string[];
  documentJson: string;
  media: Record<string, MediaInfo>;
}

/**
 * A copy the engine owns. The app goes on changing the object it shares with
 * the engine — it registers an upload in the media map before the block is
 * inserted — and the base must not change with it.
 */
function snapshotOf(document: DocumentModel): DocumentModel {
  return {
    ...document,
    blocks: document.blocks.map((block) => ({ ...block })),
    media: { ...document.media },
  };
}

function sortedMediaIds(document: DocumentModel): string[] {
  const ids = new Set<string>();
  for (const block of document.blocks) {
    if (block.type === "media") ids.add(block.mediaId);
  }
  return [...ids].sort();
}

/** Structural comparison of the normalized model (spec §10.4). */
export function normalizedEqual(a: DocumentModel, b: DocumentModel): boolean {
  if (a.blocks.length !== b.blocks.length) return false;
  for (let i = 0; i < a.blocks.length; i++) {
    const left = a.blocks[i]!;
    const right = b.blocks[i]!;
    if (left.type !== right.type) return false;
    if (left.type === "text" && right.type === "text" && left.text !== right.text) return false;
    if (left.type === "media" && right.type === "media" && left.mediaId !== right.mediaId) return false;
  }
  const leftMedia = Object.keys(a.media).sort();
  const rightMedia = Object.keys(b.media).sort();
  return leftMedia.join("\u0000") === rightMedia.join("\u0000");
}
