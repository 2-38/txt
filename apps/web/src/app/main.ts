/**
 * Application entrypoint (spec §3, §4, §9, §10, §11).
 *
 * Responsibilities: gate screens, passkey registration/unlock, editor wiring,
 * sync engine, media rendering, lock policy, the "その他" menu, and wiring the
 * onboarding layers (intro, one-time hints, empty-state hint).
 */

import {
  createEmptyDocument,
  documentJsonBytes,
  MAX_DOCUMENT_JSON_BYTES,
  pruneUnreferencedMedia,
  referencedMediaIds,
  serializeDocument,
  validateDocument,
} from "../../../../packages/protocol/src/document.ts";
import { deriveSheetRoot } from "../../../../packages/protocol/src/crypto.ts";
import { isSheetLink, openSheetLink } from "../../../../packages/protocol/src/sheet-link.ts";
import { openShareURL, prepareShareURL } from "../../../../packages/protocol/src/sheet-share.ts";
import type { ShareMode, SheetShare, SheetShareSecret } from "../../../../packages/protocol/src/sheet-share.ts";
import type { DocumentModel, MediaInfo } from "../../../../packages/protocol/src/document.ts";
import {
  buildArchiveMeta,
  describeDocument,
  extractPlainText,
  isEmptyDocumentModel,
  serializeArchiveMeta,
} from "../../../../packages/protocol/src/archive.ts";
import type { ArchiveMeta } from "../../../../packages/protocol/src/archive.ts";
import { api, ApiRequestError } from "./api.ts";
import type {
  ArchiveListResponse,
  ArchiveSummary,
  DocumentResponse,
} from "./api.ts";
import { AppFileError, inTime } from "./app-files.ts";
import { hangCloth, liftCloth } from "./cloth.ts";
import { CryptoBridge } from "./crypto-bridge.ts";
import { debugHookAllowed } from "./debug-hook.ts";
import { claimTab, clearAccountDrafts, clearDraft, draftedDocuments, loadDraft, loadLeftDrafts, releaseTab, saveDraft } from "./drafts.ts";
import type { Draft, LeftDraft } from "./drafts.ts";
import { sortLeftDrafts } from "./left-drafts.ts";
import type { LeftText, SortedDrafts } from "./left-drafts.ts";
import {
  forgetAllKeptVaultKeys,
  forgetKeptVaultKey,
  loadKeptVaultKey,
  keepVaultKey,
} from "./device-keep.ts";
import { showCoachMarks } from "./coach.ts";
import type { Editor } from "./editor.ts";
import { errorText } from "./errors.ts";
import { keepHeldKeysOut } from "./held-keys.ts";
import { icon } from "./icons.ts";
import type { IconName } from "./icons.ts";
import { BLOB_FALLBACK_MAX_BYTES, classify, fetchDecrypted, uploadFile } from "./media.ts";
import type { MediaRejectedError } from "./media.ts";
import { cancelExit, playExit, replayEnter } from "./motion.ts";
import { tellUntilRead } from "./notice.ts";
import { runIntro } from "./onboarding.ts";
import { setPhrases } from "./phrases.ts";
import { shareApp } from "./share.ts";
import { VideoStills } from "./video-still.ts";
import type { VideoStill } from "./video-still.ts";
import { SerialQueue } from "./serial-queue.ts";
import { endLink, endsAll, linkBefore, LinkInDoubt, sendLink, ShareLinks } from "./share-links.ts";
import { SheetNames } from "./sheet-names.ts";
import type { SheetReader } from "./sheet-names.ts";
import { RemovalInDoubt, sendRemoval } from "./sheet-removal.ts";
import { SheetVisibility } from "./sheet-visibility.ts";
import { SyncEngine, normalizedEqual } from "./sync.ts";
import { forgetMark, hasOpenedSheet, RevisionGuard, RollbackError } from "./revision-guard.ts";
import { ServiceWorkerBridge } from "./service-worker-bridge.ts";
import { paragraph, Tray } from "./tray.ts";
import type { TrayPage } from "./tray.ts";
import {
  accountPage, askPage, attachmentCount, backupCount, COUNT_ID, deletedText, keepRow, languagePage, linkFrame, linkPage, loginsFrame, loginsPage, MAIN,
  morePage, offRow, organizePage, removeFrame, removeId, removePage, sentText, shareFrame, sharePage, sheetCount, sheetName, sheetRow, sheetsPage,
  sheetSwitch, twinTag,
} from "./tray-pages.ts";
import { trustedScriptUrl } from "./trusted-types.ts";
import type { SyncState } from "./sync.ts";
import {
  addPasskey,
  loginAndUnlock,
  recoverWithKey,
  registerAccount,
  rotateRecoveryKey,
  unlockExisting,
  RECOVERY_HELP,
} from "./vault.ts";
import type { UnlockedVault } from "./vault.ts";
import { WebAuthnError, assertCredential } from "./webauthn.ts";
import { coveredBy, followKeyboard, liftClearOf } from "./viewport.ts";
import { applyStaticLocale, getLocale, localeTag, setLocale, t } from "./i18n.ts";

/* ------------------------------------------------------------------ */
/* Element handles                                                     */
/* ------------------------------------------------------------------ */

const elements = {
  app: must<HTMLElement>("app"),
  linkPreview: must<HTMLElement>("link-preview"),
  linkText: must<HTMLElement>("link-text"),
  linkImport: must<HTMLButtonElement>("link-import"),
  editorHost: must<HTMLElement>("editor-host"),
  gate: must<HTMLElement>("gate"),
  gateTitle: must<HTMLElement>("gate-title"),
  gateBody: must<HTMLElement>("gate-body"),
  gateActions: must<HTMLElement>("gate-actions"),
  gateDetails: must<HTMLDetailsElement>("gate-details"),
  gateFootnote: must<HTMLElement>("gate-footnote"),
  recoveryInput: must<HTMLTextAreaElement>("recovery-input"),
  recoverySubmit: must<HTMLButtonElement>("recovery-submit"),
  attachButton: must<HTMLButtonElement>("attach-button"),
  guestMode: must<HTMLElement>("guest-mode"),
  sheetButton: must<HTMLButtonElement>("sheet-button"),
  sheetName: must<HTMLElement>("sheet-name"),
  sheetLine: must<HTMLElement>("sheet-line"),
  addButton: must<HTMLButtonElement>("add-button"),
  moreButton: must<HTMLButtonElement>("more-button"),
  leaveButton: must<HTMLButtonElement>("leave-button"),
  controls: must<HTMLElement>("controls"),
  belowBar: must<HTMLElement>("below-bar"),
  fileInput: must<HTMLInputElement>("file-input"),
  syncStatus: must<HTMLElement>("sync-status"),
  attachProgress: must<HTMLElement>("attach-progress"),
  emptyHint: must<HTMLElement>("empty-hint"),
  coach: must<HTMLElement>("coach"),
  tray: must<HTMLDialogElement>("tray"),
  dialog: must<HTMLDialogElement>("dialog"),
  dialogTitle: must<HTMLElement>("dialog-title"),
  dialogBody: must<HTMLElement>("dialog-body"),
  dialogActions: must<HTMLElement>("dialog-actions"),
  archives: must<HTMLElement>("archives"),
  archivesBack: must<HTMLButtonElement>("archives-back"),
  archivesClose: must<HTMLButtonElement>("archives-close"),
  archivesTitle: must<HTMLElement>("archives-title"),
  archivesSubtitle: must<HTMLElement>("archives-subtitle"),
  archivesBody: must<HTMLElement>("archives-body"),
  archivesFooter: must<HTMLElement>("archives-footer"),
  toast: must<HTMLElement>("toast"),
};

function must<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`missing element #${id}`);
  return element as T;
}

/* ------------------------------------------------------------------ */
/* App state                                                           */
/* ------------------------------------------------------------------ */

interface AttachEntry {
  progress: number;
  controller: AbortController;
  position: number;
  mediaId?: string;
  kind?: string;
  done?: boolean;
}

interface Guest {
  share: SheetShare;
  /** The same capability as text, for the Service Worker's handshake. */
  secret: SheetShareSecret;
  mode: ShareMode;
}

interface AppState {
  unlocked: UnlockedVault | null;
  bridge: CryptoBridge | null;
  editor: Editor | null;
  sync: SyncEngine | null;
  document: DocumentModel;
  documentId: string;
  mainDocumentId?: string;
  sheetId?: string;
  guest?: Guest;
  sessionGeneration: number;
  switchingSheet?: boolean;
  pendingImport?: DocumentModel | null;
  serviceWorkerReady: boolean;
  swGeneration: number;
  attaching: Map<string, AttachEntry>;
  objectUrls: Map<string, string>;
  viewingArchiveMedia: Record<string, MediaInfo>;
  archiveObjectUrls: Map<string, string>;
}

const state: AppState = {
  unlocked: null,
  bridge: null,
  editor: null,
  sync: null,
  document: { schemaVersion: 1, blocks: [], media: {} },
  documentId: "",
  sessionGeneration: 0,
  serviceWorkerReady: false,
  swGeneration: 0,
  attaching: new Map(),
  objectUrls: new Map(),
  viewingArchiveMedia: {},
  archiveObjectUrls: new Map(),
};

/**
 * The editor engine is its own chunk. It is requested as soon as the gate is
 * on screen, so it is ready by the time a passkey ceremony finishes, without
 * being parsed before the first paint.
 */
let editorModule: Promise<typeof import("./editor.ts")> | null = null;
function loadEditorModule(): Promise<typeof import("./editor.ts")> {
  editorModule ??= import("./editor.ts").catch(() => {
    editorModule = null; // a failed fetch may be retried by the next unlock
    throw new AppFileError();
  });
  return editorModule;
}

let mediaReady: Promise<boolean> = Promise.resolve(false);
const serviceWorkerBridge = "serviceWorker" in navigator
  ? new ServiceWorkerBridge(navigator.serviceWorker, { onInvalidated: () => {
      state.serviceWorkerReady = false;
      clearStreamSources();
    } })
  : null;

/* ------------------------------------------------------------------ */
/* Gate rendering (spec §4.6)                                          */
/* ------------------------------------------------------------------ */

/** Visual weight of a button: primary by default (§4.2). */
interface ButtonTone {
  primary?: boolean;
  /** `ghost` for a quiet alternative, `danger` for an irreversible action. */
  tone?: "ghost" | "danger";
}

function buttonClass(action: ButtonTone): string {
  if (action.tone === "danger") return "button danger";
  if (action.tone === "ghost") return "button ghost";
  return action.primary === false ? "button secondary" : "button";
}

type GateAction = ButtonTone & { label: string; onClick: () => void | Promise<void> };

function showGate(options: {
  title?: string;
  body?: string;
  actions: GateAction[];
  footnote?: string;
  error?: boolean;
  showRecovery?: boolean;
}): void {
  const booting = elements.gate.classList.contains("is-booting") && !elements.gate.hidden;
  // On its way up it counts as gone: locked in that moment, it falls again.
  const gone = elements.gate.hidden || elements.gate.classList.contains("is-leaving");
  hangCloth(elements.gate, gone && !(elements.app.hidden && elements.linkPreview.hidden));
  elements.gate.classList.remove("is-booting", "is-waiting");
  elements.gateActions.inert = false;
  elements.gateDetails.inert = false;
  elements.app.hidden = true;
  closeLinkPreview();
  setPhrases(elements.gateTitle, options.title ?? t("メールアドレスなしで、1枚のテキストを。"));
  setPhrases(
    elements.gateBody,
    options.body ??
      t("パスキーで暗号化された、あなた専用の1枚です。本文と添付は端末で暗号化され、サーバーには暗号文だけが保存されます。"),
  );
  elements.gateActions.replaceChildren(
    ...options.actions.map((action) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = buttonClass(action);
      button.textContent = action.label;
      button.addEventListener("click", () => {
        void action.onClick();
      });
      return button;
    }),
  );
  elements.gateFootnote.textContent = options.footnote ?? "";
  elements.gateFootnote.dataset.state = options.error ? "error" : "idle";
  elements.gateDetails.hidden = !options.showRecovery;
  // What had the focus is gone: go on from the new words, not from the top of
  // the page. A first load leaves the focus where the browser starts.
  if (!booting && !elements.gate.contains(document.activeElement)) {
    elements.gateTitle.focus({ preventScroll: true });
  }
}

/**
 * Something is under way that ends with the page or with another gate. The
 * words stay where they are and only the status line speaks, so nothing on the
 * cloth jumps under the passkey dialog of the system.
 */
function waitAtGate(message: string): void {
  elements.gate.classList.add("is-waiting");
  elements.gateActions.inert = true;
  elements.gateDetails.inert = true;
  elements.gateFootnote.textContent = message;
  elements.gateFootnote.dataset.state = "idle";
}

/**
 * Tries again with a new page: a file of the app did not come, and a release
 * may have put files with other names in its place. Only once the server
 * answers; the browser's own error page would leave an app on the home screen
 * without any way back.
 */
async function beginAnew(otherwise: () => void): Promise<void> {
  waitAtGate(t("読み込み中"));
  try {
    await inTime(fetch("/", { method: "HEAD", cache: "no-store" }));
  } catch {
    otherwise();
    return;
  }
  window.location.reload();
}

function showFileError(error: AppFileError): void {
  showGate({
    title: t("開けませんでした"),
    body: unchangedText(error),
    actions: [{ label: t("もう一度試す"), onClick: () => beginAnew(() => showFileError(error)) }],
    error: true,
  });
}

function unchangedText(error: unknown): string {
  return t("{message}。データは変更していません。", { message: errorText(error).replace(/。$/, "") });
}

/** The note of an import link: out of sight once there is something to show in its place. */
function closeLinkPreview(): void {
  elements.linkPreview.hidden = true;
  elements.linkText.textContent = "";
}

/**
 * Shows the editor. The editor appears at once *underneath* the gate, whose
 * cloth then lifts away on top of it: the editing surface is never animated (§4.2).
 */
function showApp(): void {
  elements.recoveryInput.value = "";
  elements.gateDetails.open = false;
  elements.app.hidden = false;
  elements.controls.hidden = false;
  const guest = state.guest;
  updateSheetControl();
  state.editor?.describe(state.sheetId === undefined ? t("テキスト") : t("追加シート"), guest?.mode === "read");
  updateEmptyHint();
  closeLinkPreview();
  liftCloth(elements.gate);
}

/* ------------------------------------------------------------------ */
/* Onboarding hints (spec §4.1, §4.6)                                   */
/* ------------------------------------------------------------------ */

let dismissCoach: (() => void) | null = null;

/**
 * Shows 「ここから書く」 only while the document is empty. The hint is a sibling
 * of the editor host, and it is re-evaluated only at IME safe points; while a
 * composition is in progress it stays hidden so it never overlaps marked text.
 */
function updateEmptyHint(): void {
  const editor = state.editor;
  elements.emptyHint.hidden =
    state.guest?.mode === "read" || !editor || !editor.isSafePoint() || !editor.isEmpty;
}

/* ------------------------------------------------------------------ */
/* Toast / dialog                                                      */
/* ------------------------------------------------------------------ */

let toastTimer: number | null = null;

/** A longer text takes longer: about nine signs a second in Japanese, twice as many in English. */
const readingTime = (text: string): number => Math.max(2600, text.length * (getLocale() === "ja" ? 110 : 55));

function toast(message: string, duration = readingTime(message)): void {
  cancelExit(elements.toast);
  setPhrases(elements.toast, message);
  elements.toast.hidden = false;
  replayEnter(elements.toast, "is-entering");
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    void playExit(elements.toast, "is-leaving");
  }, duration);
}

interface DialogAction extends ButtonTone {
  label: string;
  value: string;
}

/**
 * Identifies the currently-shown dialog. A `<dialog>` element fires `close`
 * asynchronously, so a stale event from a just-answered dialog must not resolve
 * the next one, which may open in the same moment.
 */
let dialogToken = 0;

interface DialogOptions {
  title: string;
  body: HTMLElement | string;
  actions: DialogAction[];
  /**
   * Opens on its own, not because the user asked: it takes no input for a
   * moment, since a tap or a key on its way was meant for the page.
   */
  unasked?: boolean;
  /**
   * Still shown if the session is locked while the request is waiting for an
   * earlier dialog. Only for what cannot be asked again: a recovery key that
   * has already replaced the old one on the server.
   */
  survivesLock?: boolean;
}

/** Dialog requests, in the order they were made. */
const dialogQueue = new SerialQueue();

/** Lists, their steps and their questions (spec §4.2); it stands on the bar. */
const tray = new Tray(elements.tray, elements.controls);

/** Whether the caret was in the text when the bar was touched. */
let caretBefore = false;

function editorHasFocus(): boolean {
  return elements.editorHost.contains(document.activeElement);
}

/** With a mouse there is a real keyboard as well. */
function hasMouse(): boolean {
  return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
}

/**
 * Whether a phone had its keyboard up when a list or a question took the
 * focus. The next one, which can open at once, finds it still on its way.
 */
let keyboardBefore = false;

/** A list or a question is about to take the focus from the text. */
function leaveText(): void {
  const isNext = performance.now() - lastDialogAnswerAt < DIALOG_INPUT_GUARD_MS;
  keyboardBefore = keyboard.isOpen || (isNext && keyboardBefore);
  // Closing it, the browser gives the focus back by itself, and in a tap that
  // would bring up the keyboard of a phone that had none.
  if (editorHasFocus() && !hasMouse() && !keyboardBefore) (document.activeElement as HTMLElement).blur();
}

/** The writing goes on where it was; a phone brings up its keyboard only if it was up, or if there is a real one. */
function backToText(): boolean {
  if (!hasMouse() && !keyboardBefore && !tray.byKeys) return false;
  state.editor?.focus();
  return true;
}

/**
 * Opens a list. With all its steps it is one request in the queue, so a
 * question of the sync engine waits until it is closed. `make`: `page` is
 * only the frame, and its rows still have to be fetched. Answers false when
 * the page was taken away instead of being closed.
 */
async function openTray(
  from: HTMLElement,
  place: "sheets" | "more" | "page",
  page: TrayPage,
  make?: () => Promise<TrayPage>,
): Promise<boolean> {
  if (tray.isOpen) return true; // asked for twice in one moment: it opens once
  return dialogQueue.run(async () => {
    leaveText();
    keyboard.leaves();
    const closed = await tray.open({
      from, place, page, make,
      restoreFocus: () => {
        if (!caretBefore || place === "page" || !backToText()) from.focus({ preventScroll: true });
      },
    });
    lastDialogAnswerAt = performance.now();
    return closed;
  });
}

/** Detaches the open dialog's handlers, and with them what they hold. */
let releaseOpenDialog: (() => void) | null = null;

/**
 * A dialog that opens in the moment after another one was answered takes no
 * input for this long. Requests are answered one after another, so a waiting
 * question appears exactly when the user clicks; the second click of a double
 * click, or a key still held down, belongs to the dialog that was just
 * answered — not to a question nobody has read yet (the conflict question's
 * buttons each give one copy up).
 */
const DIALOG_INPUT_GUARD_MS = 400;

/** When a dialog was last answered or dismissed (`performance.now()`). */
let lastDialogAnswerAt = Number.NEGATIVE_INFINITY;

/**
 * Asks one question in the app's dialog and resolves with the answer.
 *
 * There is a single dialog element, and requests come from flows that know
 * nothing of each other: the sync engine asks about a conflict whenever a save
 * is refused, while the user may be halfway into a screen that opens its
 * dialog after an await (the passkey list, a rotated recovery key). A later
 * request therefore waits for the answer to the one that is open. Taking the
 * element over would leave the earlier question without buttons, never to be
 * answered — and a conflict that is never answered stops saving for good.
 */
function showDialog(options: DialogOptions): Promise<string> {
  return dialogQueue.run(() => openDialog(options), { keepOnReset: options.survivesLock === true });
}

/**
 * Releases the dialog when the session ends: what is open is closed without
 * an answer, what was waiting never opens (unless it `survivesLock`), and
 * nothing shown while unlocked stays in the DOM or in a handler. The dialogs
 * of the gate start from a clean slate.
 */
function abandonDialogs(): void {
  dialogToken += 1;
  releaseOpenDialog?.();
  releaseOpenDialog = null;
  if (elements.dialog.open) elements.dialog.close();
  clearDialogContent();
  tray.cut();
  // Last: a request that survives the lock opens as soon as the queue is free.
  dialogQueue.reset();
}

function openDialog(options: DialogOptions): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    /**
     * A `<dialog>` fires `close` asynchronously. When one dialog is answered
     * and another opens immediately after, that late event would resolve the
     * *new* dialog with the previous answer. Capture the element we opened and
     * ignore any `close` that arrives once a newer dialog has been shown.
     */
    const dialog = elements.dialog;
    const openToken = ++dialogToken;
    const wasWriting = editorHasFocus();
    leaveText();
    /** Until when this dialog takes no input (`performance.now()`); set below. */
    let guardUntil = Number.NEGATIVE_INFINITY;
    const settle = (value: string): void => {
      if (settled) return;
      settled = true;
      lastDialogAnswerAt = performance.now();
      // A dialog can show a recovery key or document text.
      // Callers keep their own references to the nodes they still need; the
      // page itself must not go on holding the content once it is answered.
      if (openToken === dialogToken) {
        release();
        releaseOpenDialog = null;
        clearDialogContent();
      } else {
        dialog.removeEventListener("close", onClose);
      }
      resolve(value);
    };
    const release = (): void => {
      dialog.removeEventListener("close", onClose);
    };
    const onClose = (): void => {
      // A `close` event fires asynchronously. When the next dialog has already
      // been shown on the same element, this event belongs to the previous one
      // and must be ignored — `dialog.open` is the reliable discriminator,
      // because a genuine user dismissal leaves it closed.
      if (openToken !== dialogToken || settled || dialog.open) return;
      if (performance.now() < guardUntil) {
        // Closed (Escape, the Back gesture) before it could have been read:
        // that is no answer. The content and handlers are still in place.
        dialog.returnValue = "";
        dialog.showModal();
        return;
      }
      const value = dialog.returnValue || "dismissed";
      dialog.returnValue = "";
      settle(value);
      if (wasWriting) backToText();
    };

    elements.dialogTitle.textContent = options.title;
    elements.dialogBody.replaceChildren(
      typeof options.body === "string" ? textParagraph(options.body) : options.body,
    );
    // Rebuilding the buttons each time prevents stale listeners from resolving
    // a later dialog with an earlier answer.
    const buttons = options.actions.map((action) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = buttonClass(action);
      button.textContent = action.label;
      button.dataset.value = action.value;
      button.addEventListener("click", () => {
        // Resolve directly on the click: relying solely on the <dialog>
        // close event is fragile when the browser suppresses it.
        settle(action.value);
        if (dialog.open) dialog.close();
        // The browser gives back the focus, but not the caret: the click has taken that away.
        if (wasWriting) backToText();
      });
      return button;
    });
    elements.dialogActions.replaceChildren(...buttons);
    // Opened in the wake of another answer, or unasked: no input yet (see the constant).
    guardUntil = (options.unasked ? performance.now() : lastDialogAnswerAt) + DIALOG_INPUT_GUARD_MS;
    const guardLeft = guardUntil - performance.now();
    if (guardLeft > 0) {
      for (const button of buttons) button.disabled = true;
      window.setTimeout(() => {
        for (const button of buttons) button.disabled = false;
      }, guardLeft);
    }
    dialog.addEventListener("close", onClose);
    releaseOpenDialog = release;
    // Clear any leftover value *before* opening: a `close` event from the
    // previous dialog can arrive after this one is shown, and reading a stale
    // `returnValue` would answer the new dialog with the old answer.
    dialog.returnValue = "";
    if (!dialog.open) dialog.showModal();
    // The browser would focus the first button, and the Enter that ends a line
    // of text would press it. The title is read out first; Tab reaches the buttons.
    elements.dialogTitle.focus();
  });
}

/**
 * The conflict question (spec §10.4): both copies are shown and the user
 * chooses. Closing the dialog any other way (Escape, the Back gesture) is not
 * a choice — least of all "save mine over the other device's copy" — so the
 * question is asked again until one of the two is picked.
 */
async function askConflict(details: {
  local: DocumentModel;
  remote: DocumentModel;
  archivedReset?: boolean;
}): Promise<"keep-local" | "use-remote"> {
  if (details.archivedReset) {
    const body = window.document.createElement("div");
    body.append(
      textParagraph(
        t("別の端末またはタブで保管して白紙に戻されました。この画面の未保存内容を新しい白紙に書くか、破棄して白紙に合わせるか選んでください。"),
      ),
    );
    const localLabel = window.document.createElement("p");
    localLabel.textContent = t("この端末の内容");
    const localPreview = window.document.createElement("pre");
    localPreview.textContent = extractPlainText(details.local) || t("（本文なし）");
    body.append(localLabel, localPreview);
    for (;;) {
      const decision = await showDialog({
        title: t("別端末で保管して白紙に戻されました"),
        unasked: true,
        body,
        actions: [
          { label: t("今の未保存内容を新しい白紙に書く"), value: "keep-local", primary: true },
          { label: t("破棄して白紙に合わせる"), value: "use-remote", primary: false },
        ],
      });
      if (decision === "keep-local" || decision === "use-remote") return decision;
    }
  }
  const localPreview = window.document.createElement("pre");
  localPreview.textContent = extractPlainText(details.local) || t("（本文なし）");
  const remotePreview = window.document.createElement("pre");
  remotePreview.textContent = extractPlainText(details.remote) || t("（本文なし）");
  const body = window.document.createElement("div");
  const localLabel = window.document.createElement("p");
  localLabel.textContent = t("この端末の内容");
  const remoteLabel = window.document.createElement("p");
  remoteLabel.textContent = t("サーバーの内容");
  body.append(localLabel, localPreview, remoteLabel, remotePreview);
  for (;;) {
    const decision = await showDialog({
      title: t("競合しています"),
      unasked: true,
      body,
      actions: [
        { label: t("編集して保存"), value: "keep-local", primary: true },
        { label: t("サーバーの内容を使う"), value: "use-remote", primary: false },
      ],
    });
    if (decision === "keep-local" || decision === "use-remote") return decision;
  }
}

/** Empties the shared dialog so nothing shown in it outlives its answer. */
function clearDialogContent(): void {
  elements.dialogTitle.textContent = "";
  elements.dialogBody.replaceChildren();
  elements.dialogActions.replaceChildren();
}

function textParagraph(text: string, className?: string): HTMLElement {
  const paragraph = document.createElement("p");
  paragraph.textContent = text;
  paragraph.style.margin = "0";
  if (className) paragraph.className = className;
  return paragraph;
}

/** Swaps a tool button's icon and label (e.g. コピー → コピーしました). */
function setToolButton(button: HTMLButtonElement, label: string, name: IconName): void {
  const text = document.createElement("span");
  text.textContent = label;
  button.replaceChildren(icon(name), text);
}

/**
 * Saves `text` as a file through a Blob URL. The anchor lives inside `host`
 * (the open dialog) because everything outside a modal dialog is inert.
 */
function downloadText(filename: string, text: string, host: HTMLElement): void {
  const url = URL.createObjectURL(new Blob([`${text}\n`], { type: "text/plain" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.hidden = true;
  host.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------------------------------------ */
/* Media rendering                                                     */
/* ------------------------------------------------------------------ */

function mediaInfo(mediaId: string): MediaInfo | undefined {
  return state.document.media[mediaId] ?? state.viewingArchiveMedia?.[mediaId];
}

function clearStreamSourcesIn(root: HTMLElement | undefined): void {
  if (!root) return;
  for (const node of root.querySelectorAll<HTMLImageElement | HTMLMediaElement>("[data-sw-media]")) {
    node.removeAttribute("src");
    if (node instanceof HTMLMediaElement) { node.pause(); node.load(); }
  }
}

function clearStreamSources(): void {
  clearStreamSourcesIn(elements.editorHost);
  clearStreamSourcesIn(elements.archivesBody);
}

function refreshStreamSources(): void {
  for (const root of [elements.editorHost, elements.archivesBody]) {
    if (!root) continue;
    for (const node of root.querySelectorAll<HTMLImageElement | HTMLMediaElement>("[data-sw-media]")) {
      // An image still waiting to scroll into view keeps waiting.
      if (node.dataset.deferred) continue;
      const mediaId = node.dataset.swMedia!;
      const info = mediaInfo(mediaId);
      if (info) void materializeStream(node, mediaId, info);
    }
  }
}

function renderMedia(
  mediaId: string,
  info: MediaInfo,
  urlPool: Map<string, string> = state.objectUrls,
): HTMLElement {
  const container = document.createElement("div");
  container.className = "txt-media";
  container.setAttribute("data-media-id", mediaId);
  container.setAttribute("data-media-kind", info.kind);
  container.contentEditable = "false";

  if (info.kind === "image" && info.plainBytes <= BLOB_FALLBACK_MAX_BYTES) {
    const img = document.createElement("img");
    img.alt = info.name;
    img.decoding = "async";
    container.append(img);
    materializeWhenVisible(container, () => void materializeImage(img, mediaId, info, urlPool));
    return container;
  }
  if (info.kind === "image") {
    // Images above the blob fallback are handled by the Service Worker stream.
    const img = document.createElement("img");
    img.alt = info.name;
    // A fresh attachment is inaccessible until its reference PUT commits.
    // Handle the rare ordering where that initial 404 arrives after the save.
    img.addEventListener("error", () => {
      if (["saved", "idle"].includes(elements.syncStatus.dataset.state ?? "")) {
        void materializeStream(img, mediaId, info);
      }
    }, { once: true });
    container.append(img);
    streamWhenVisible(container, img, mediaId, info);
    return container;
  }

  const tag = info.kind === "video" ? "video" : "audio";
  const player = document.createElement(tag) as HTMLVideoElement | HTMLAudioElement;
  player.controls = true;
  player.preload = "none";
  player.setAttribute("playsinline", "");
  container.append(player);
  if (!(player instanceof HTMLVideoElement)) void materializeStream(player, mediaId, info);
  else {
    // Safari's look for a Reader view reads from every video that has a source, near or far.
    streamWhenVisible(container, player, mediaId, info);
    const size = videoSizes.get(mediaId);
    const poster = urlPool.get(mediaId);
    if (size) [player.width, player.height] = size;
    if (poster) setPicture(player, poster);
    else videoStills.watch(player, (still) => showVideoStill(player, mediaId, still, urlPool));
    // Played before its picture was there: from here on its size is known.
    player.addEventListener("loadedmetadata", () => void videoStills.mayShow(player).then((may) => {
      if (may && player.videoWidth > 0) setVideoSize(player, mediaId, player.videoWidth, player.videoHeight);
    }));
  }
  return container;
}

/** Sizes learnt in this visit, so that a player built again takes its place at once, also in a sheet one comes back to. */
const videoSizes = new Map<string, [number, number]>();
const videoStills = new VideoStills(() => state.editor?.isSafePoint() ?? true);

/** A film or sound that failed, usually without a line, can be started again when that may have changed. */
function revivePlayers(): void {
  for (const player of document.querySelectorAll<HTMLMediaElement>("video, audio")) if (player.error) player.load();
}
window.addEventListener("online", revivePlayers);
document.addEventListener("visibilitychange", revivePlayers);

function showVideoStill(player: HTMLVideoElement, mediaId: string, still: VideoStill, urlPool: Map<string, string>): void {
  setVideoSize(player, mediaId, still.width, still.height);
  if (!still.picture) return;
  const url = URL.createObjectURL(still.picture);
  urlPool.set(mediaId, url);
  setPicture(player, url);
}

/** The text below keeps its place when it is being read past the video, or written: the video then grows upwards. */
function setVideoSize(player: HTMLVideoElement, mediaId: string, width: number, height: number): void {
  videoSizes.set(mediaId, [width, height]);
  const { top, bottom } = player.getBoundingClientRect();
  const lift = liftOfWritten(player) ?? (top < 0 && elements.editorHost.contains(player) ? 0 : null);
  [player.width, player.height] = [width, height];
  if (lift !== null) window.scrollBy(0, player.getBoundingClientRect().bottom - bottom + lift);
}

/**
 * For a line that is being written after this video and is not below the
 * screen: how far it has to rise to stand clear of the bar and the software
 * keyboard below that. Otherwise null.
 */
function liftOfWritten(player: HTMLVideoElement): number | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !player.paused || !elements.editorHost.contains(document.activeElement)) return null;
  const range = selection.getRangeAt(0);
  if (!elements.editorHost.contains(range.startContainer) || range.comparePoint(player, 0) >= 0) return null;
  let line = range.getBoundingClientRect();
  if (line.height === 0) { // a caret in an empty line has no box
    const node = range.startContainer.childNodes[range.startOffset] ?? range.startContainer;
    line = (node instanceof Element ? node : node.parentElement!).getBoundingClientRect();
  }
  return line.top >= window.innerHeight ? null : liftClearOf(elements.controls, line);
}

/** iOS 18 drops the poster at the tap; the same picture underneath stays until the film covers it. */
function setPicture(player: HTMLVideoElement, url: string): void {
  player.poster = url;
  player.style.setProperty("--picture", `url("${url}")`);
}

/**
 * Defers fetching and decrypting an image until it is about to scroll into
 * view (spec §11.6): opening a sheet with many photos must not download and
 * decrypt all of them. `loading="lazy"` cannot do this — the source only
 * exists after the decryption it is supposed to postpone.
 */
const visibilityObserver =
  typeof IntersectionObserver === "undefined"
    ? null
    : new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            visibilityObserver?.unobserve(entry.target);
            const run = whenVisible.get(entry.target);
            whenVisible.delete(entry.target);
            run?.();
          }
        },
        // About one screen of read-ahead in each direction.
        { rootMargin: "100% 0px" },
      );
const whenVisible = new WeakMap<Element, () => void>();

function materializeWhenVisible(container: HTMLElement, run: () => void): void {
  if (!visibilityObserver) {
    run();
    return;
  }
  whenVisible.set(container, run);
  visibilityObserver.observe(container);
}

/** Assigns the stream's address only when the node comes near the viewport (spec §11.6). */
function streamWhenVisible(container: HTMLElement, node: HTMLImageElement | HTMLVideoElement, mediaId: string, info: MediaInfo): void {
  // Marked now so a stream refresh can find it.
  node.dataset.swMedia = mediaId;
  node.dataset.deferred = "1";
  materializeWhenVisible(container, () => void videoStills.mayShow(node).then(() => {
    delete node.dataset.deferred;
    void materializeStream(node, mediaId, info);
  }));
}

/** Two metadata objects describe the same stored media (same key material). */
function sameMedia(a: MediaInfo | undefined, b: MediaInfo): boolean {
  return a !== undefined && a.fileKey === b.fileKey && a.noncePrefix === b.noncePrefix
    && a.plainBytes === b.plainBytes && a.mime === b.mime;
}

async function materializeStream(node: HTMLImageElement | HTMLMediaElement, mediaId: string, info: MediaInfo): Promise<void> {
  node.dataset.swMedia = mediaId;
  const generation = state.sessionGeneration;
  let barrier = mediaReady;
  while (await barrier) {
    if (generation !== state.sessionGeneration || !state.unlocked || !sameMedia(mediaInfo(mediaId), info)) return;
    if (barrier !== mediaReady) { barrier = mediaReady; continue; }
    if (!node.isConnected || !serviceWorkerBridge?.ready) return;
    const src = `/_local/media/${encodeURIComponent(mediaId)}`;
    // Reassigning an unchanged player source restarts resource selection/playback.
    // Images still need same-URL retries when a fresh reference initially returned 404.
    if (!(node instanceof HTMLMediaElement) || node.getAttribute("src") !== src) node.src = src;
    videoStills.retry();
    return;
  }
}

async function materializeImage(
  img: HTMLImageElement,
  mediaId: string,
  info: MediaInfo,
  urlPool: Map<string, string> = state.objectUrls,
): Promise<void> {
  if (!state.bridge || !state.unlocked) return;
  const generation = state.sessionGeneration;
  const cached = urlPool.get(mediaId);
  if (cached) {
    img.src = cached;
    return;
  }
  // The media node is inserted immediately, but the blob only becomes
  // deliverable after the reference save lands (spec §11.3 step 6). Retry a few
  // times before giving up so a fresh insertion is not stuck on a placeholder.
  for (let attempt = 0; attempt < 4; attempt++) {
    const bridge: CryptoBridge | null = state.bridge;
    if (!bridge || generation !== state.sessionGeneration || !sameMedia(mediaInfo(mediaId), info)) return;
    try {
      const blob = await fetchDecrypted({
        mediaId,
        share: state.guest?.share,
        info,
        documentId: state.documentId,
        bridge,
      });
      if (generation !== state.sessionGeneration || state.bridge !== bridge || !sameMedia(mediaInfo(mediaId), info)) return;
      const url = URL.createObjectURL(blob);
      urlPool.set(mediaId, url);
      img.src = url;
      return;
    } catch {
      if (attempt === 3) break;
      await new Promise((resolve) => window.setTimeout(resolve, 700 * (attempt + 1)));
      if (!img.isConnected) return; // the node was removed while waiting
    }
  }
  const placeholder = document.createElement("div");
  placeholder.className = "txt-media-placeholder";
  placeholder.textContent = t("この画像を表示できません。");
  if (img.isConnected) img.replaceWith(placeholder);
}

/* ------------------------------------------------------------------ */
/* Attachment flow (spec §11.3, §9.7)                                  */
/* ------------------------------------------------------------------ */

/**
 * The sheet that is, or was, on the page. When words that have no sheet yet
 * find one, it comes up under them: then this object goes on with its id.
 */
interface ShownSheet { documentId: string; isDeleted?: boolean }
let shownSheet: ShownSheet = { documentId: "" };

/** `chosenFor`: what was on the page when the files were asked for. A lock, another account or another sheet may have come since. */
async function attachFiles(files: File[], position: number, chosenFor = shownSheet): Promise<void> {
  const { unlocked: vault } = state;
  // An attachment belongs to its sheet for good: first it has to be clear which one this is.
  await sheetIsClear();
  if (chosenFor.documentId !== shownSheet.documentId || state.switchingSheet || !vault || state.unlocked !== vault) {
    toast(chosenFor.isDeleted ? t("シートが削除されたため、添付しませんでした。")
      : t("ファイルを選んだシートが開いていないため、添付しませんでした。"));
    return;
  }
  if (!state.bridge || !state.editor || state.guest) return;
  if (state.sync?.held) {
    toast(t("添付に失敗しました: {message}", { message: t("シートを開けませんでした。") }));
    return;
  }
  const generation = state.sessionGeneration;
  for (const file of files) {
    if (generation !== state.sessionGeneration || !state.bridge || !state.editor) return;
    let kind;
    try {
      kind = classify(file);
    } catch (error) {
      toast((error as MediaRejectedError).reason);
      continue;
    }
    const placeholderId = crypto.randomUUID();
    const controller = new AbortController();
    const entry: AttachEntry = { progress: 0, controller, position, kind };
    state.attaching.set(placeholderId, entry);
    renderAttachProgress();

    let result: Awaited<ReturnType<typeof uploadFile>> | undefined;
    try {
      result = await uploadFile({
        file,
        kind,
        accountId: vault.accountId,
        documentId: state.documentId,
        sheetId: state.sheetId,
        bridge: state.bridge,
        signal: controller.signal,
        onStarted: (mediaId) => {
          entry.mediaId = mediaId;
          if (generation === state.sessionGeneration) void syncServiceWorkerMedia();
        },
        onProgress: (fraction) => {
          entry.progress = fraction;
          renderAttachProgress();
        },
      });
      controller.signal.throwIfAborted();
      if (generation !== state.sessionGeneration || !state.editor) return;
      // Register metadata. The insertion itself happens at an IME safe point
      // (below); if the surrounding text was deleted meanwhile, the position
      // collapses to the current selection instead of resurrecting a stale
      // offset (§9.7).
      state.document.media[result.mediaId] = result.info;
      entry.mediaId = result.mediaId;
      entry.kind = result.info.kind;
      entry.done = true;
      await syncServiceWorkerMedia();
      controller.signal.throwIfAborted();
      if (generation !== state.sessionGeneration || !state.editor) return;
      if (mediaInfo(result.mediaId) !== result.info) {
        throw new Error(t("文書が更新されました。添付をやり直してください。"));
      }
      // The upload is complete, but inserting the block replaces part of the
      // document and moves the caret: it waits for an IME safe point (spec
      // §9.3). The checks above are repeated afterwards, since a lock, a
      // cancellation or a remote copy may have arrived meanwhile.
      while (!state.editor.isSafePoint()) {
        await new Promise((resolve) => window.setTimeout(resolve, 50));
        controller.signal.throwIfAborted();
        if (generation !== state.sessionGeneration || !state.editor) return;
      }
      if (mediaInfo(result.mediaId) !== result.info) {
        throw new Error(t("文書が更新されました。添付をやり直してください。"));
      }
      state.editor.insertMedia(result.mediaId, result.info.kind, clampPosition(entry.position));
      state.sync?.noteCommittedChange();
      state.attaching.delete(placeholderId);
      renderAttachProgress();
      // The writing goes on below the attachment — unless the user has gone elsewhere.
      if (!tray.isOpen && [document.body, elements.attachButton].includes(document.activeElement as HTMLElement)) {
        state.editor.focus();
      }
    } catch (error) {
      if (generation !== state.sessionGeneration) return;
      if (controller.signal.aborted && result && mediaInfo(result.mediaId) === result.info) {
        // Revoke local/SW metadata, but leave completed unreferenced ciphertext
        // to the server's normal GC grace instead of destructively deleting it.
        delete state.document.media[result.mediaId];
        void syncServiceWorkerMedia();
      }
      state.attaching.delete(placeholderId);
      renderAttachProgress();
      if (isMissing(error)) refusedMediaOf = state.sheetId;
      if ((error as Error).name !== "AbortError") {
        toast(t("添付に失敗しました: {message}", { message: errorText(error) }));
      }
    }
  }
}

/** Keeps a tracked insertion position inside the current document. */
function clampPosition(position: number): number {
  const size = state.editor?.state.doc.content.size ?? 1;
  return Math.max(1, Math.min(position, Math.max(1, size - 1)));
}

function renderAttachProgress(): void {
  const items: HTMLElement[] = [];
  for (const [id, entry] of state.attaching) {
    const row = document.createElement("div");
    row.className = "attach-item";
    const label = document.createElement("span");
    label.textContent = `${Math.round(entry.progress * 100)}%`;
    const progress = document.createElement("progress");
    progress.max = 1;
    progress.value = entry.progress;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = t("取消");
    cancel.addEventListener("click", () => {
      entry.controller.abort();
      state.attaching.delete(id);
      renderAttachProgress();
    });
    row.append(label, progress, cancel);
    items.push(row);
  }
  elements.attachProgress.replaceChildren(...items);
  elements.attachProgress.hidden = items.length === 0;
}

/* ------------------------------------------------------------------ */
/* Sync wiring                                                         */
/* ------------------------------------------------------------------ */

function setSyncState(next: SyncState, detail?: string): void {
  const labels: Record<SyncState, string> = {
    idle: "",
    saving: t("保存中"),
    saved: t("同期済み"),
    "local-only": t("端末に保存済み・未同期"),
    offline: t("端末に保存済み・未同期"),
    unstored: t("文はこの画面にしかありません。閉じないでください。"),
    conflict: t("競合を確認してください"),
    "auth-expired": t("再ログインが必要です"),
    "decrypt-failed": t("内容を開けません。データは変更していません。"),
  };
  // Typing reports the same state on every keystroke; an unchanged live region
  // is left alone so it neither re-announces nor re-lays out.
  const label = detail ?? labels[next];
  if (elements.syncStatus.textContent !== label || elements.syncStatus.dataset.state !== next) {
    if (next === "auth-expired" && !state.guest) {
      // The message is also the way out of it.
      const button = document.createElement("button");
      button.type = "button";
      button.className = "sync-status-action";
      button.textContent = label;
      button.addEventListener("click", () => void signInAgain());
      elements.syncStatus.replaceChildren(button);
    } else {
      elements.syncStatus.textContent = label;
    }
  }
  if (elements.syncStatus.dataset.state !== next) elements.syncStatus.dataset.state = next;
  if (next === "saved") {
    window.setTimeout(() => {
      if (elements.syncStatus.dataset.state === "saved") {
        elements.syncStatus.textContent = "";
        elements.syncStatus.dataset.state = "idle";
      }
    }, 2200);
  }
}

/* ------------------------------------------------------------------ */
/* Session start                                                       */
/* ------------------------------------------------------------------ */

/** localStorage, or null where it is unavailable (private mode, blocked). */
function markStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

type LoadedDocument = { data: DocumentResponse; etag?: string };

/** An unconditional read of the stored copy (no validator, so never a 304). */
async function readDocument(sheetId?: string, share?: SheetShare): Promise<LoadedDocument> {
  const loaded = await (share ? api.document(undefined, undefined, share)
    : sheetId === undefined ? api.document() : api.document(undefined, sheetId));
  if (!loaded.data || (sheetId !== undefined && loaded.data.documentId !== sheetId)) throw new Error(t("文書を取得できません。"));
  return { data: loaded.data, etag: loaded.etag };
}

/**
 * `underWords`: the words on the page were typed for this sheet, which is
 * still blank. It comes up under them: the text is not touched, and the
 * session before goes on until this one can take its place.
 */
async function startSession(
  vault: UnlockedVault,
  acceptOlderCopy = false,
  selected?: { sheetId?: string; first: LoadedDocument; guest?: Guest; underWords?: boolean },
): Promise<void> {
  const sheetId = selected?.sheetId;
  const guest = selected?.guest;
  const before = selected?.underWords ? { sync: state.sync, bridge: state.bridge } : null;
  let generation = state.sessionGeneration;
  const begin = (): void => {
    generation = state.sessionGeneration += 1;
    serviceWorkerBridge?.reset();
    mediaReady = Promise.resolve(false);
  };
  if (!before) begin();
  let startedBridge: CryptoBridge | null = null;
  let sessionRevisions!: RevisionGuard;

  try {
    if (!before) setSyncState("saving", t("読み込み中"));
    if (!guest) sheetNames.open(vault);
    const bridge = new CryptoBridge(cryptoWorkerUrl());
    startedBridge = bridge;

    // The document payload carries the real documentId; load it before unlocking
    // the workers so the AAD matches. This must be an unconditional fetch: a
    // 304 from a stale validator would leave us without a payload to decrypt.
    // The session is checked beside it: one round trip instead of two.
    // So is the name of this tab, which its drafts are kept under.
    let [first] = await Promise.all([
      selected?.first ?? Promise.all([readDocument(sheetId), api.session()]).then(([loaded]) => loaded),
      claimTab(),
    ]);
    if (generation !== state.sessionGeneration) { bridge.lock(); return; }
    if (first.data.accountId !== vault.accountId) throw new Error(t("文書を取得できません。"));
    const { documentId } = first.data;
    if (window.__txtDebug) window.__txtDebug.step = "session:document-done";

    const key = sheetId !== undefined && !guest
      ? await deriveSheetRoot(vault.vaultKey, vault.accountId, documentId, first.data.keyVersion)
      : vault.vaultKey;
    try {
      await bridge.unlock({
        vaultKey: key,
        accountId: vault.accountId,
        documentId,
        keyVersion: first.data.keyVersion,
      });
    } finally {
      if (key !== vault.vaultKey) key.fill(0);
    }
    if (generation !== state.sessionGeneration) { bridge.lock(); return; }
    if (window.__txtDebug) window.__txtDebug.step = "session:unlocked";

    // Keep the vault on this device so the next visit does not require a passkey
    // ceremony (spec §6.4). The wrapped key is re-derived per document, so a
    // failure here never blocks the session that is already unlocked.
    if (!selected) try {
      const expiresAt = await keepVaultKey({
        accountId: vault.accountId,
        documentId,
        keyVersion: first.data.keyVersion,
        vaultKey: vault.vaultKey,
      });
      if (window.__txtDebug) {
        window.__txtDebug.step = `session:kept-until-${new Date(expiresAt).toISOString()}`;
      }
    } catch {
      // Storage unavailable (private mode, quota): the session works, it just
      // requires the passkey again next time.
    }

    if (generation !== state.sessionGeneration) { bridge.lock(); return; }
    const open = (copy: LoadedDocument): Promise<DocumentModel> => bridge.decryptDocument({
      mutationId: copy.data.mutationId,
      encryptedRevision: copy.data.encryptedRevision,
      formatVersion: copy.data.formatVersion,
      keyVersion: copy.data.keyVersion,
      nonce: copy.data.nonce,
      ciphertext: copy.data.ciphertext,
    });
    let document = await open(first);
    if (window.__txtDebug) window.__txtDebug.step = "session:decrypted";

    // Rollback detection (spec §10.4). The copy has just been decrypted, so
    // its encryptedRevision is authenticated: refuse one older than this
    // device has already opened, unless the user just chose to open it.
    const revisions = new RevisionGuard(guest ? `shared:${first.data.documentId}` : first.data.documentId, markStorage(), navigator.locks ?? null);
    if (acceptOlderCopy) revisions.reset(first.data.encryptedRevision);
    if (!revisions.accepts(first.data.encryptedRevision)) {
      // Another tab of this browser may have saved while that read was in
      // flight, raising the device's mark past it. Read once more before
      // concluding that the server went backwards.
      // Judged against the mark as it is now, before the read is sent: the
      // same race must not be able to raise the alarm on the second read.
      const knownBeforeReread = revisions.current();
      const again = await readDocument(sheetId, guest?.share);
      const reopened = again.data.documentId === first.data.documentId ? await open(again) : null;
      if (generation !== state.sessionGeneration) { bridge.lock(); return; }
      if (!reopened || !revisions.accepts(again.data.encryptedRevision, knownBeforeReread)) {
        throw new RollbackError(t("サーバーの内容が、この端末で以前に開いた版より古くなっています"));
      }
      first = again;
      document = reopened;
    }
    revisions.record(first.data.encryptedRevision);
    sessionRevisions = revisions;

    // The editor engine is fetched before anything is published: if the chunk
    // cannot be loaded, the failure is handled below with nothing unlocked.
    const editorModule = state.editor ? null : await inTime(loadEditorModule());

    if (generation !== state.sessionGeneration) { bridge.lock(); return; }
    // Local draft recovery (§9.6, §10.6): a draft is only meaningful when it
    // holds input the server does not have yet. Committed snapshots are dropped
    // once saved, so anything left here is either unsynced or provisional.
    const drafts = before || guest?.mode === "read" ? null : await readDrafts(vault, { ...first, document, isShared: guest !== undefined });

  if (generation !== state.sessionGeneration) { bridge.lock(); return; }
  if (before) {
    if (!isEmptyDocumentModel(document) || holdsAttachment()) throw new Error("no blank sheet for these words");
    before.sync?.stop();
    before.bridge?.lock();
    begin();
  }
  state.documentId = documentId;
  if (before) shownSheet.documentId = documentId;
  else shownSheet = { documentId };
  if (sheetId === undefined && !guest) state.mainDocumentId = documentId;
  state.sheetId = sheetId;
  state.guest = guest;
  state.unlocked = vault;
  if (logoutInDoubt !== vault) logoutInDoubt = null; // another sheet of the same visit changes nothing
  state.bridge = bridge;
  state.document = document;
  // Streamed media waits for the Service Worker by itself (`mediaReady`);
  // the text does not (spec §11.6).
  void setupServiceWorker(vault);

  let editor = state.editor;
  if (!editor) {
    const { Editor } = editorModule ?? (await loadEditorModule());
    editor = new Editor(
      elements.editorHost,
      {
        onCommittedChange: () => {
          if (state.guest?.mode === "read") return;
          if (state.editor?.isComposing) {
            elements.emptyHint.hidden = true;
            state.sync?.noteComposingChange();
            return;
          }
          updateEmptyHint();
          state.sync?.noteCommittedChange();
        },
        onCompositionState: (compositionState) => {
          if (state.guest?.mode === "read") return;
          if (compositionState === "idle") {
            // Committed input after composition: resume the normal schedule.
            updateEmptyHint();
            state.sync?.noteCommittedChange();
          } else {
            // Never let the hint overlap marked text (spec §4.1, §9).
            elements.emptyHint.hidden = true;
          }
        },
        onFilesDropped: (files, position) => {
          void attachFiles(files, position);
        },
      },
      { getMediaInfo: mediaInfo, renderMedia, coveredBelow: () => coveredBy(elements.controls) },
    );
    state.editor = editor;
  }
  editor.setEditable(guest?.mode !== "read");
  if (!before) editor.replaceDocument(document);
  // The editor resolves media metadata through `state.document`; it must hold
  // the freshly decrypted model *before* the editor builds its node views.
  state.document = document;

  const sync = new SyncEngine({
    bridge,
    callbacks: {
      getDocument: () => {
        const model = state.editor?.toDocumentModel(state.document.media) ?? state.document;
        // The wire format forbids entries that no block references, and an
        // upload can outlive the insertion it belonged to (deleted or undone
        // meanwhile). Pruning at the single read point keeps every save and
        // draft valid (spec §8).
        return pruneUnreferencedMedia(model);
      },
      applyRemote: (remote, info) => {
        if (generation !== state.sessionGeneration) return;
        // Media that is unchanged keeps its element — and a playing video
        // keeps playing — so streams are only reset when something this page
        // is showing was removed or replaced (spec §9.8).
        const rendered = [...elements.editorHost.querySelectorAll<HTMLElement>("[data-media-id]")]
          .map((node) => node.dataset.mediaId ?? "");
        const replaced = rendered.some((mediaId) => {
          const current = state.document.media[mediaId];
          return current !== undefined && !sameMedia(remote.media[mediaId], current);
        });
        if (replaced) clearStreamSourcesIn(elements.editorHost);
        state.document = remote;
        void syncServiceWorkerMedia();
        // The editor drops its undo history with every applied remote copy:
        // Undo must never reach back across what another device saved, and
        // must not revive a block whose media is no longer in the document
        // (spec §9.7).
        state.editor?.applyRemoteDocument(remote);
        updateSheetControl();
        updateEmptyHint();
        if (info?.archivedReset) {
          toast(t("別端末で保管して白紙に戻されました。"));
        }
        // A remote copy that carried unreferenced media entries was opened with
        // them dropped; persist the repaired model so the stored document stops
        // being broken for every other client (spec §8).
        if (guest?.mode !== "read" && bridge.lastDroppedMediaIds.length > 0) {
          sync.noteCommittedChange({ force: true });
        }
      },
      onState: (nextState, detail) => {
        if (generation !== state.sessionGeneration) return;
        setSyncState(nextState, detail);
        if (nextState === "saved") {
          updateSheetControl();
          for (const img of elements.editorHost.querySelectorAll<HTMLImageElement>("img[data-sw-media]")) {
            const mediaId = img.dataset.swMedia!;
            const info = mediaInfo(mediaId);
            // A freshly attached image 404s until its reference is saved; retry
            // it now. Images still waiting to scroll into view are left alone.
            if (info && !img.dataset.deferred && img.complete && img.naturalWidth === 0) {
              void materializeStream(img, mediaId, info);
            }
          }
          videoStills.retry();
        }
      },
      onConflict: askConflict,
      isSafePoint: () => state.editor?.isSafePoint() ?? true,
      onGone: () => {
        if (generation !== state.sessionGeneration) return;
        // A list that waits for a new link keeps the page here: the link must not come up for a sheet that is gone.
        const { sheetId: gone } = state;
        if (gone && (shareLinks.isUndecided(gone, "read") || shareLinks.isUndecided(gone, "edit"))) sheetNames.lookAgain();
        void leaveGoneSheet();
      },
    },
    accountId: vault.accountId,
    documentId: state.documentId,
    keyVersion: first.data.keyVersion,
    sheetId,
    share: guest?.share,
    draftScope: guest?.mode === "edit" ? "shared:" : undefined,
    vaultKey: vault.vaultKey,
    // The engine must start from the loaded revision; otherwise the first save
    // races against an unknown base and 412s (spec §10.2).
    baseEtag: first.etag ?? null,
    baseSyncEpoch: first.data.syncEpoch,
    baseRevision: first.data.encryptedRevision,
    baseDocument: before ? document : undefined,
    revisions: sessionRevisions,
  });
  state.sync = sync;

  if (!before && !guest) await findWaitingWords(vault, drafts?.apart ?? []);
  if (generation !== state.sessionGeneration) return;
  // Any draft whose content differs from the server copy is unsynced input,
  // whether or not a save for it had started when it was written. A draft that
  // equals the server copy is a leftover of a best-effort clear and is dropped
  // without asking.
  const own = drafts?.own ?? null;
  const draft = own ?? drafts?.here?.draft ?? null;
  const forgetDraft = (): Promise<void> => clearDraft({
    accountId: vault.accountId, documentId, sceneId: draft?.sceneId, draftId: draft?.draftId,
  }).catch(() => undefined);
  let recovered: DocumentModel | null = drafts?.here?.draft.model ?? null;
  let draftAdopted = false;
  if (own) {
    try {
      recovered = pruneUnreferencedMedia(JSON.parse(own.documentJson) as DocumentModel);
    } catch {
      recovered = null;
    }
  }
  if (draft && recovered && normalizedEqual(recovered, document)) {
    await forgetDraft();
    if (generation !== state.sessionGeneration) return;
  } else if (draft) {
    // The question must be answered. Leaving it open (Escape, the Back
    // gesture) is neither choice, and going on to the editor would let the
    // next keystroke overwrite the stored draft with the server copy.
    elements.gateFootnote.textContent = ""; // nothing is under way at the gate meanwhile
    let decision = !own && drafts?.here?.quietly ? "accept" : "";
    while (decision !== "accept" && decision !== "discard") {
      decision = await showDialog({
        title: draft.provisional ? t("未確定の入力が残っています") : t("未同期の入力が残っています"),
        body: own || !recovered ? t("前回の続きがあります。採用しますか。") : askAboutLeft(recovered),
        actions: [
          { label: t("採用する"), value: "accept", primary: true },
          { label: t("破棄する"), value: "discard", primary: false },
        ],
      });
      if (generation !== state.sessionGeneration) return;
    }
    if (decision === "accept") {
      try {
        if (!recovered) throw new Error("draft is unreadable");
        // The app state must carry the recovered media dictionary: the editor
        // resolves node metadata through `state.document` (spec §10.6).
        clearStreamSources();
        state.document = recovered;
        await syncServiceWorkerMedia();
        if (generation !== state.sessionGeneration) return;
        if (state.document !== recovered) throw new Error("draft superseded by remote document");
        editor.applyRemoteDocument(recovered);
        updateEmptyHint();
        // Save from the base the draft was written against: if the server has
        // moved past it, the save fails closed with 412 and the conflict
        // dialog decides — never a silent overwrite (spec §10.4).
        sync.setBaseFromDraft(draft.baseEtag, draft.mutationIds);
        sync.noteCommittedChange();
        draftAdopted = true;
        // This tab's own draft holds it from here on.
        if (!own) void sync.takeWords({ forgetWords: forgetDraft });
      } catch {
        toast(t("保存済みの下書きを読み込めませんでした。"));
      }
    } else {
      await forgetDraft();
    }
  }

  // A document that arrived with unreferenced media entries was opened with
  // those entries dropped (spec §8). Persist the repaired model once so every
  // client — including ones that do not implement the repair — sees a clean
  // document; otherwise the stored copy stays broken forever. This runs after
  // the draft question, so the repair can never overwrite a draft that is
  // still waiting for an answer; an adopted draft is already being saved.
  if (guest?.mode !== "read" && bridge.lastDroppedMediaIds.length > 0 && !draftAdopted) {
    toast(t("添付情報の整合性を修復しました。"), 4000);
    sync.noteCommittedChange({ force: true });
  }

  if (generation !== state.sessionGeneration) return;
  // Polling starts only now. While the draft question is open the editor
  // still shows the server copy: a rollback detected then would store that
  // copy as "the draft", over the unsynced text the question is about.
  sync.start();
  showApp();
  if (!draftAdopted && bridge.lastDroppedMediaIds.length === 0) setSyncState("idle");
  if (before) {
    if (!editor.isEmpty) sync.noteCommittedChange();
    // From here on this sheet's own draft holds the words.
    if (before.sync) void sync.takeWords(before.sync);
    void forgetUndo(editor, sync);
  } else if (selected) {
    goToPlace(editor);
    placeCaret();
    // What was left on this very sheet is asked about when it is opened; everything else waits in 「…」.
    if (waitingWords[0]?.here && !askedAbout.has(placeOf(waitingWords[0]))) void offerImport();
  } else if (state.pendingImport) void offerImport();
  else editor.focus();
  // Main and the caret come first; the other sheets are asked for behind them.
  if (!guest && !sheetNames.listed) void sheetNames.refresh();
  if (!guest) searchForWordsOfGoneSheets(vault);
  } catch (error) {
    // A failed start leaves nothing unlocked behind the error gate: not the
    // worker that was handed the VaultKey, and — when the failure came after
    // the session was published — not the session either.
    if (startedBridge && state.bridge === startedBridge) releaseSession();
    startedBridge?.lock();
    // The session before the words were to move is still there, and goes on.
    if (before && state.bridge === before.bridge) throw error;
    if (generation !== state.sessionGeneration) return;
    // No text is on this page: what it left on the device may be taken up in another tab.
    releaseTab();
    forgetSheetNames();
    // A failed start must never present as an empty document.
    if (window.__txtDebug) window.__txtDebug.lastError = `${(error as Error).name}: ${(error as Error).message}`;
    setSyncState("decrypt-failed", t("内容を開けません。データは変更していません。"));
    if (guest) {
      showGuestError();
      return;
    }
    if (error instanceof AppFileError) {
      showFileError(error);
      throw error;
    }
    if (error instanceof RollbackError) {
      const retryOpen = async (accept: boolean): Promise<void> => {
        const target = selected ? { sheetId, first: await readDocument(sheetId) } : undefined;
        if (generation === state.sessionGeneration) await startSession(vault, accept, target);
      };
      // Not an error to retry blindly: the user decides whether the older
      // copy is expected (a restore they know about) or not.
      showGate({
        title: t("以前より古い内容です"),
        body: t("{message}。データは変更していません。", { message: error.message }),
        actions: [
          { label: t("もう一度試す"), onClick: () => void retryOpen(false).catch(reportAuthError) },
          { label: t("この古い版を開く"), primary: false, onClick: () => void retryOpen(true).catch(reportAuthError) },
        ],
        error: true,
      });
      return;
    }
    showGate({
      title: t("開けませんでした"),
      body: unchangedText(error),
      actions: [
        ...(sheetId === undefined ? [] : [
          { label: t("共同編集の前に戻す"), onClick: () => void restoreSheet(vault, sheetId) },
          { label: t("メイン"), primary: false, onClick: () => void startSession(vault).catch(reportAuthError) },
        ]),
        { label: t("もう一度試す"), onClick: () => void unlockFlow() },
      ],
      error: true,
      showRecovery: true,
    });
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* What was written and not sent (spec §10.6)                          */
/* ------------------------------------------------------------------ */

interface FoundDrafts extends SortedDrafts {
  /** This tab's own, from before a reload or a lock. */
  own: Draft | null;
}

/**
 * What this tab, and tabs that are closed by now, have left on this device for
 * a sheet that is being opened. Where the device cannot be read the sheet
 * opens all the same, and the tab writes under another name from now on: a
 * draft that nobody has seen must not be overwritten.
 */
async function readDrafts(
  vault: UnlockedVault,
  { data: { accountId, documentId, mutationId }, etag, document, isShared }: LoadedDocument & { document: DocumentModel; isShared: boolean },
): Promise<FoundDrafts | null> {
  const place = { vaultKey: vault.vaultKey, keyVersion: vault.keyVersion, accountId, documentId };
  const { sessionGeneration: generation } = state;
  try {
    const own = await loadDraft({ ...place, scope: isShared ? "shared:" : undefined });
    const left = await loadLeftDrafts({ ...place, scope: isShared ? "shared:" : "" });
    const sorted = sortLeftDrafts(left.flatMap(readText), { document, etag, mutationId, hasOwnDraft: own !== null, isShared });
    for (const { sceneId, draftId } of sorted.spent) void clearDraft({ accountId, documentId, sceneId, draftId }).catch(() => undefined);
    return { own, ...sorted };
  } catch {
    // Locked meanwhile: this page has no text, and holds no name (§10.6).
    if (generation === state.sessionGeneration) await claimTab(true);
    return null;
  }
}

function readText(draft: LeftDraft): LeftText[] {
  try {
    return [{ ...draft, model: pruneUnreferencedMedia(JSON.parse(draft.documentJson) as DocumentModel) }];
  } catch {
    return []; // not ours to read; it stays where it is
  }
}

/** The answer may throw it away for good, so it is shown. */
function askAboutLeft(model: DocumentModel): HTMLElement {
  const body = document.createElement("div");
  body.append(
    paragraph(t("別のタブの下書きをこのタブに取り込みますか。")),
    textParagraph(extractPlainText(model), "link-preview-text"),
  );
  return body;
}

/* ------------------------------------------------------------------ */
/* Service Worker handshake (spec §11.6)                               */
/* ------------------------------------------------------------------ */

function combinedServiceWorkerMedia(): Record<string, MediaInfo> {
  return { ...state.document.media, ...state.viewingArchiveMedia };
}

async function setupServiceWorker(vault: UnlockedVault): Promise<void> {
  if (!serviceWorkerBridge) return;
  const generation = state.sessionGeneration;
  const swGeneration = ++state.swGeneration;
  state.serviceWorkerReady = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // Registration can stall independently of controller/ACK waiters.
    await Promise.race([
      navigator.serviceWorker.register(trustedScriptUrl("/sw.js"), { scope: "/", type: "module" }),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("Service Worker timeout")), 8000); }),
    ]);
    if (generation !== state.sessionGeneration || swGeneration !== state.swGeneration || state.unlocked !== vault) return;
    mediaReady = serviceWorkerBridge.start({
      type: "txt-handshake",
      sessionGeneration: swGeneration,
      accountId: vault.accountId,
      documentId: state.documentId,
      share: state.guest?.secret,
      media: combinedServiceWorkerMedia(),
    });
    await mediaReady;
    if (generation !== state.sessionGeneration || swGeneration !== state.swGeneration) return;
    // Claim/handshake can overlap a newer document dictionary.
    await syncServiceWorkerMedia();
  } catch {
    // Keep the small-blob fallback available; never materialize an unowned URL.
    if (generation === state.sessionGeneration && swGeneration === state.swGeneration) state.serviceWorkerReady = false;
  } finally {
    clearTimeout(timeout);
  }
}

function syncServiceWorkerMedia(): Promise<boolean> {
  const generation = state.sessionGeneration;
  const media = state.viewingArchiveMedia
    ? { ...state.document.media, ...state.viewingArchiveMedia }
    : state.document.media;
  const pending = serviceWorkerBridge?.updateMedia(media) ?? Promise.resolve(false);
  mediaReady = pending;
  state.serviceWorkerReady = false;
  void pending.then((acknowledged) => {
    if (generation !== state.sessionGeneration || mediaReady !== pending) return;
    state.serviceWorkerReady = acknowledged && (serviceWorkerBridge?.ready ?? false);
    if (state.serviceWorkerReady) refreshStreamSources();
  });
  return pending;
}

/**
 * The browser may stop and restart the Service Worker at any time; the worker
 * comes back without this page's media keys and asks for them (spec §11.6).
 * One handshake answers any number of requests that arrive meanwhile.
 */
let rehandshake: Promise<void> | null = null;
if (serviceWorkerBridge) navigator.serviceWorker.addEventListener("message", (event) => {
  if ((event.data as { type?: unknown } | null)?.type !== "txt-need-handshake") return;
  if (!state.unlocked || rehandshake) return;
  rehandshake = setupServiceWorker(state.unlocked).finally(() => { rehandshake = null; });
});

if (serviceWorkerBridge) navigator.serviceWorker.addEventListener("controllerchange", () => {
  clearStreamSources();
  state.serviceWorkerReady = false;
  if (state.unlocked) void setupServiceWorker(state.unlocked);
});

/* ------------------------------------------------------------------ */
/* Lock policy (spec §6.4)                                             */
/* ------------------------------------------------------------------ */

/**
 * Ends the unlocked session in this page: stops syncing and uploads, ends the
 * crypto worker and the Service Worker session, and removes everything that
 * was decrypted from memory and from the DOM. Does not change what is stored.
 */
function releaseSession(): void {
  closeArchivesOverlay({ restoreFocus: false });
  cachedArchiveCount = null;
  prefetchedArchives = null;
  serviceWorkerBridge?.reset();
  mediaReady = Promise.resolve(false);
  for (const entry of state.attaching.values()) entry.controller.abort();
  state.attaching.clear();
  renderAttachProgress();
  endOldDoubt(state.sheetId, state.sync?.etag);
  state.sync?.stop();
  state.sync = null;
  state.bridge?.lock();
  state.bridge = null;
  state.unlocked = null;
  state.guest = undefined;
  state.sheetId = undefined;
  updateSheetControl();
  state.pendingImport = null;
  waitingWords = [];
  wordsSettle?.end();
  wordsSettle = toldAbout = null;
  window.clearTimeout(settleTimer);
  // Nothing typed or shown while unlocked stays in the DOM behind the gate.
  abandonDialogs();
  elements.recoveryInput.value = "";
  for (const url of state.objectUrls.values()) URL.revokeObjectURL(url);
  state.objectUrls.clear();
  state.document = { schemaVersion: 1, blocks: [], media: {} };
  state.editor?.replaceDocument({ schemaVersion: 1, blocks: [{ id: crypto.randomUUID(), type: "text", text: "" }], media: {} });
}

/**
 * Which visit this is. A lock or a logout ends one, and whoever signs in may
 * be another person. A change of sheets does not, although `state.unlocked` is
 * null for a moment then: what was asked for before it still holds.
 */
let visit = 0;
const endVisit = (): void => { visit += 1; };

/** Locks the page; `title` says what happened, the words below it how to go on. */
function lockVault(title: string): void {
  if (!state.unlocked) return;
  if (state.editor && !state.editor.isSafePoint()) {
    // Never force-commit marked text on lock; retry shortly instead (§9.6).
    window.setTimeout(() => lockVault(title), 1500);
    return;
  }
  dismissCoach?.();
  endVisit();
  forgetSheetNames();
  const generation = state.sessionGeneration += 1;
  // Lock protects what was typed: store the draft now, not a window later.
  // The VaultKey encrypts that draft, so it is wiped only after the write.
  const lockedKey = state.unlocked.vaultKey;
  void (state.sync?.persistDraftNow() ?? Promise.resolve()).finally(() => {
    lockedKey.fill(0);
    if (generation === state.sessionGeneration) releaseTab();
  });
  releaseSession();
  if (logoutInDoubt) {
    showLogoutInDoubt();
    return;
  }
  showGate({
    title,
    body: t("暗号化された内容を開くため、パスキーを確認します。"),
    actions: [{ label: t("パスキーで開く"), onClick: () => void unlockFlow() }],
    showRecovery: true,
  });
}

/**
 * Explicit lock: drop the in-memory key AND the device-kept copy so the next
 * visit really requires a passkey (spec §6.4). Web has no inactivity lock:
 * only an explicit user action ends the unlocked page's editing session.
 */
async function lockNow(): Promise<void> {
  // The vault and not the generation: another sheet may come up under new
  // words just now, and that must not get in the way of the lock.
  const { unlocked: vault } = state;
  if (!vault) return;
  void forgetKeptVaultKey(vault.accountId).catch(() => undefined);
  const stored = async (): Promise<boolean> => await state.sync?.persistDraftNow() ?? true;
  const lock = (): void => lockVault(t("ロックしました。"));
  // Written while the menu still covers the page: a question that waits behind
  // it must not come up for the moment before the lock.
  const isStored = await stored();
  if (state.unlocked !== vault) return;
  if (isStored) {
    leaveTray(lock);
    return;
  }
  leaveTray(async () => {
    // The only copy is on this screen, and a lock takes it away.
    await sendWhatIsLeft();
    const isSafe = await stored();
    if (state.unlocked !== vault) return;
    const answer = isSafe ? "lock" : await showDialog({
      title: t("まだ保存できていない文があります"),
      body: t("送信も、この端末への保存もできませんでした。いまロックすると、この文は消えます。"),
      actions: [
        { label: t("ロックしない"), value: "stay", primary: true },
        { label: t("消してロックする"), value: "lock", tone: "danger" },
      ],
    });
    if (answer === "lock" && state.unlocked === vault) lock();
  });
}

/* ------------------------------------------------------------------ */
/* Flows                                                               */
/* ------------------------------------------------------------------ */

async function unlockFlow(): Promise<void> {
  endVisit();
  waitAtGate(t("パスキーを確認しています……"));
  try {
    const session = await api.session().catch((error: unknown) => {
      // Signed out in the meantime: a login is what is needed, not an error.
      if (error instanceof ApiRequestError && error.status === 401) return null;
      throw error;
    });
    let vault: UnlockedVault;
    if (session?.scope === "active" || session?.scope === "pending") {
      vault = await unlockExisting({ accountId: session.accountId, keyVersion: 1 });
    } else {
      logoutInDoubt = null;
      vault = await loginAndUnlock();
    }
    await startSession(vault);
  } catch (error) {
    if (logoutInDoubt && !(error instanceof AppFileError)) showLogoutInDoubt(errorText(error));
    else reportAuthError(error);
  }
}

/** Signs in and opens the sheet: the main one, or the extra one that was open (`sheetId`). */
async function loginFlow(sheetId?: string): Promise<void> {
  endVisit();
  waitAtGate(t("パスキーを確認しています……"));
  const again = (): Promise<void> => loginFlow(sheetId);
  let sheet: { sheetId: string; first: LoadedDocument } | undefined;
  try {
    // Always a fresh discoverable-credential login, then unlock with the PRF.
    const vault = await loginAndUnlock();
    if (sheetId !== undefined) sheet = await readOwnSheet(sheetId);
    await startSession(vault, false, sheet);
    // Back to the text, not to the button that leaves the sheet.
    if (sheet && state.sheetId === sheetId && state.unlocked === vault) {
      state.editor?.focus();
      if (state.pendingImport && !waitingWords[0]?.here) void offerImport();
    }
  } catch (error) {
    // The sheet was read but cannot be opened: its own gate says so, and leads
    // to the main sheet and to the restore point.
    if (sheet) return;
    if (error instanceof WebAuthnError && error.kind === "no-prf") {
      showGate({
        title: t("この環境では、このパスキーで暗号化された内容を開けません。"),
        body: t("別の対応パスキー、または復旧キーを使用してください。"),
        actions: [
          { label: t("別のパスキーを試す"), onClick: () => void again() },
        ],
        showRecovery: true,
      });
      return;
    }
    reportAuthError(error, again);
  }
}

/** The extra sheet that was open, or nothing if whoever signed in has no such sheet (any more). */
async function readOwnSheet(sheetId: string): Promise<{ sheetId: string; first: LoadedDocument } | undefined> {
  try {
    return { sheetId, first: await readDocument(sheetId) };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/**
 * The session has expired while the page is open: back to the same sheet with
 * one tap and the passkey. The page is locked first, as any other owner must
 * not find it open; the unsynced text waits as a draft and is offered again
 * (spec §4.6 認証期限切れ, §10.5, §10.6).
 */
async function signInAgain(): Promise<void> {
  const { sheetId, sessionGeneration: generation } = state;
  if (!state.unlocked || state.switchingSheet) return;
  // A conversion may be open, or begin while the draft is written. The page
  // could not be locked then (spec §9.6), so nothing is started either.
  const converting = (): boolean => {
    if (state.editor?.isSafePoint() ?? true) return false;
    toast(t("文字入力を確定してからやり直してください。"));
    return true;
  };
  if (converting()) return;
  const stored = await state.sync?.persistDraftNow() ?? true;
  if (generation !== state.sessionGeneration || converting()) return;
  if (!stored) {
    // The only copy of the text is on this screen: it stays there (spec §6.4).
    toast(t("操作を完了できませんでした。"));
    return;
  }
  logoutInDoubt = null; // the server says that it is over
  lockVault(t("再ログインが必要です。"));
  await loginFlow(sheetId);
}

async function registerFlow(): Promise<void> {
  endVisit();
  waitAtGate(t("パスキーを作成しています……"));
  let created = false;
  let remind: (() => void) | null = null;
  try {
    if (window.__txtDebug) window.__txtDebug.step = "register:start";
    const result = await registerAccount();
    created = true;
    if (window.__txtDebug) window.__txtDebug.step = "register:bootstrap-done";
    // Recovery key must be saved and confirmed before the account is usable.
    elements.gateFootnote.textContent = ""; // the passkey is made
    const confirmed = await confirmRecoveryKey(result.recoveryKeyText);
    waitAtGate(t("読み込み中"));
    if (window.__txtDebug) window.__txtDebug.step = `register:confirmed:${String(confirmed)}`;
    if (!confirmed) {
      remind = () => toast(t("復旧キーの保存を確認できませんでした。「その他」の「パスキーとアカウント」から新しく作れます。"));
    }
    await startSession({
      vaultKey: result.vaultKey,
      accountId: result.accountId,
      credentialId: "",
      keyVersion: 1,
    });
    // First edit: point at the two permanent controls once (spec §4.6 新規作成).
    dismissCoach = showCoachMarks(elements.coach, [
      { side: "start", text: t("写真・動画・音声を本文に入れる") },
      { side: "end", text: t("ロック・パスキー・復旧キー・使い方") },
    ], () => {
      // Only now: it would lie on the hints, and speaks of what they have just pointed at. A list would hide it.
      void dialogQueue.whenIdle().then(() => { if (state.unlocked) remind?.(); });
    });
  } catch (error) {
    remind?.();
    // Without an account there is nothing a passkey could open yet.
    reportAuthError(error, created ? loginFlow : registerFlow);
  }
}

/**
 * 「はじめて使う」 from a fresh gate: explain the sheet, passkeys, encryption and
 * the recovery key first, and create the passkey only when asked (§4.6 紹介).
 */
async function startRegistration(): Promise<void> {
  const opener = document.activeElement;
  const outcome = await runIntro("register", { behind: [elements.gate] });
  if (outcome === "create") {
    await registerFlow();
    return;
  }
  const buttons = [...elements.gateActions.querySelectorAll("button")];
  (buttons.find((button) => button === opener) ?? buttons[0])?.focus();
}

/** Says what went wrong; 「もう一度試す」 repeats what was tried, the other button is the other way in. */
function reportAuthError(error: unknown, again: () => Promise<void> = loginFlow): void {
  if (error instanceof AppFileError) {
    showFileError(error);
    return;
  }
  showGate({
    title: t("うまくいきませんでした"),
    body: errorText(error),
    actions: [
      { label: t("もう一度試す"), onClick: () => void again() },
      again === registerFlow
        ? { label: t("パスキーで開く"), primary: false, onClick: () => void loginFlow() }
        : { label: t("はじめて使う"), primary: false, onClick: () => void startRegistration() },
    ],
    error: true,
    showRecovery: true,
  });
}

/**
 * Shows the recovery key and asks the user to keep it (spec §5.3, §7.1).
 * Copying and saving to a file are explicit actions; 「保存しました」 only
 * confirms and has no clipboard side effect.
 */
async function confirmRecoveryKey(
  recoveryKeyText: string,
  options: { survivesLock?: boolean } = {},
): Promise<boolean> {
  const body = document.createElement("div");
  const key = document.createElement("pre");
  key.className = "recovery-key";
  key.textContent = recoveryKeyText;

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "button secondary compact";
  setToolButton(copy, t("コピー"), "copy");
  copy.addEventListener("click", () => {
    void navigator.clipboard
      .writeText(recoveryKeyText)
      .then(() => setToolButton(copy, t("コピーしました"), "check"))
      .catch(() => {
        // Clipboard unavailable: select the key so it can be copied by hand.
        window.getSelection()?.selectAllChildren(key);
        setToolButton(copy, t("選択しました"), "check");
      })
      .finally(() => {
        window.setTimeout(() => setToolButton(copy, t("コピー"), "copy"), 2400);
      });
  });

  const save = document.createElement("button");
  save.type = "button";
  save.className = "button secondary compact";
  setToolButton(save, t("ファイルに保存"), "download");
  save.addEventListener("click", () => {
    downloadText("txt-recovery-key.txt", recoveryKeyText, body);
  });

  const tools = document.createElement("div");
  tools.className = "recovery-tools";
  tools.append(copy, save);
  body.append(
    textParagraph(t("パスキーを失くしたときに、この1枚を開ける唯一の鍵です。"), "recovery-lead"),
    key,
    tools,
    textParagraph(RECOVERY_HELP, "recovery-note"),
  );
  const decision = await showDialog({
    title: t("復旧キーを保存してください"),
    body,
    survivesLock: options.survivesLock,
    actions: [
      { label: t("保存しました"), value: "confirm", primary: true },
      { label: t("あとで"), value: "later", tone: "ghost" },
    ],
  });
  return decision === "confirm";
}

async function recoveryFlow(): Promise<void> {
  if (elements.recoverySubmit.disabled) return;
  const value = elements.recoveryInput.value.trim();
  if (!value) {
    elements.recoveryInput.focus();
    elements.gateFootnote.textContent = t("復旧キーを入力してください。");
    elements.gateFootnote.dataset.state = "error";
    return;
  }
  endVisit();
  elements.recoverySubmit.disabled = true;
  elements.recoveryInput.readOnly = true;
  elements.gateFootnote.textContent = t("復旧しています……");
  elements.gateFootnote.dataset.state = "idle";
  try {
    const outcome = await recoverWithKey(value, async (text) => {
      elements.gateFootnote.textContent = ""; // it is the person's turn
      const confirmed = await confirmRecoveryKey(text);
      elements.gateFootnote.textContent = t("復旧しています……");
      return confirmed;
    });
    // The typed recovery key has been spent (it is rotated on completion).
    elements.recoveryInput.value = "";
    await startSession({
      vaultKey: outcome.vaultKey,
      accountId: outcome.accountId,
      credentialId: "",
      keyVersion: 1,
    });
    toast(t("復旧が完了しました。"));
  } catch (error) {
    if (error instanceof AppFileError) return; // the gate says so already
    if (logoutInDoubt) showLogoutInDoubt();
    elements.gateFootnote.textContent = errorText(error);
    elements.gateFootnote.dataset.state = "error";
    elements.gateFootnote.scrollIntoView({ block: "nearest" });
  } finally {
    elements.recoveryInput.readOnly = false;
    elements.recoverySubmit.disabled = false;
  }
}

/**
 * Re-authenticates the current session for a sensitive operation (spec §5.4).
 * The ceremony is the same passkey the user already holds; it only refreshes
 * the step-up window on the server session.
 */
async function performStepUp(): Promise<void> {
  const { options } = await api.stepupOptions();
  const assertion = await assertCredential(options);
  await api.stepupVerify(assertion.dto);
}

/* ------------------------------------------------------------------ */
/* Passkeys and logins (spec §4.6)                                      */
/* ------------------------------------------------------------------ */

/**
 * Lists the account's passkeys and signed-in browsers, and lets the owner
 * turn off a passkey (after a step-up) or log out another browser. The last
 * active passkey cannot be turned off; the server enforces that too.
 */
function manageSecurity(): void {
  void tray.load(loginsFrame(showAccount), async () => {
    const [{ credentials }, { sessions }] = await Promise.all([api.credentials(), api.sessions()]);
    return loginsPage({
      credentials: credentials.filter((entry) => entry.status === "active"),
      sessions,
      currentCredential: state.unlocked?.credentialId ?? "",
    }, {
      back: showAccount,
      turnOff: (credentialId) => tray.show(askPage({
        title: t("パスキーを無効にしますか"),
        body: t("このパスキーでは今後開けなくなります。ほかのパスキーと復旧キーは変わりません。"),
        confirm: t("無効にする"),
        danger: true,
      }, {
        back: manageSecurity,
        confirm: () => leaveTray(async () => {
          // A sensitive operation (spec §5.4).
          await performStepUp();
          await api.revokeCredential(credentialId);
          toast(t("パスキーを無効にしました。"));
        }),
        cancel: manageSecurity,
      })),
      logOut: (sid) => changeInTray(
        sid,
        () => api.revokeSession(sid),
        t("別のブラウザーをログアウトしました。"),
        t("別のブラウザーをログアウトできませんでした。通信を確認してください。"),
      ),
    });
  });
}

/** Closes the tray, then acts; what goes wrong is said in a toast. */
function leaveTray(work: () => void | Promise<void>): void {
  const { sessionGeneration: generation } = state;
  tray.close(true);
  void (async () => work())().catch((error: unknown) => {
    if (generation === state.sessionGeneration) toast(errorText(error));
  });
}

/** A change that failed never fails in silence: it is said in the open list, or in a toast once that is closed. */
function tellFailure(text: string): void {
  if (tray.isOpen) tray.say(text);
  else toast(text);
}

/**
 * The same for what ends while nobody waits for it, in the visit of `vault`:
 * a question, as about a lock, or a list may cover it or take it away. While
 * the sheets change it is not told, for nobody is unlocked for a moment then.
 * `isTrue`: it still is; what is over is not told again.
 */
function tellFailureInSight(vault: UnlockedVault, text: string, isTrue: () => boolean): Promise<void> {
  const { dialog, toast: line } = elements;
  /** The words at the place where `tellFailure` puts them. */
  const words = (): string => {
    if (tray.isOpen) return tray.said;
    return line.hidden ? "" : line.textContent ?? "";
  };
  return tellUntilRead({
    isHere: () => (state.unlocked === vault || state.switchingSheet === true) && isTrue(),
    isFree: () => !dialog.open && !state.switchingSheet && ["", text].includes(words()),
    tell: () => tellFailure(text),
    isInSight: () => !dialog.open && words() === text,
    withdraw: () => {
      if (line.textContent === text) line.hidden = true;
      if (tray.said === text) tray.say("");
    },
  }, readingTime(text));
}

/** A change of one row, which shows that it is under way. The list stays open for a failure. */
function changeInTray(row: string, change: () => Promise<unknown>, done: string, failed: string): void {
  const { unlocked: vault } = state;
  // The same person is still there, perhaps on another sheet.
  const here = (): boolean => state.unlocked === vault || state.switchingSheet === true;
  const page = tray.pageId;
  tray.say("");
  tray.patch(row, { busy: true });
  change().then(() => {
    if (!here()) return;
    if (tray.pageId === page) tray.close();
    toast(done);
  }, () => {
    if (!here()) return;
    tray.patch(row, { busy: false });
    tellFailure(failed);
  });
}

/* ------------------------------------------------------------------ */
/* Read-only past backups & blank reset (spec §4.6, §6.3, §12.2)       */
/* ------------------------------------------------------------------ */

let archiveReadOnlyView: { destroy(): void } | null = null;
let archiveViewMode: "closed" | "list" | "detail" = "closed";
let archiveViewToken = 0;
let cachedArchiveCount: number | null = null;
let archivingInFlight = false;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const rounded = value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, "");
  return `${rounded} ${units[idx]}`;
}

function formatArchiveDate(timestamp: number): string {
  return new Date(timestamp).toLocaleString(localeTag(), {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function disposeArchiveDetail(): void {
  clearStreamSourcesIn(elements.archivesBody);
  archiveReadOnlyView?.destroy();
  archiveReadOnlyView = null;
  for (const url of state.archiveObjectUrls.values()) URL.revokeObjectURL(url);
  state.archiveObjectUrls.clear();
  if (Object.keys(state.viewingArchiveMedia).length > 0) {
    state.viewingArchiveMedia = {};
    if (state.unlocked) void syncServiceWorkerMedia();
  }
}

function closeArchivesOverlay(options: { restoreFocus?: boolean } = {}): void {
  archiveViewToken += 1;
  archiveViewMode = "closed";
  disposeArchiveDetail();
  elements.archives.hidden = true;
  elements.archivesBack.hidden = true;
  elements.archivesTitle.textContent = "";
  elements.archivesSubtitle.textContent = "";
  elements.archivesSubtitle.hidden = true;
  elements.archivesBody.replaceChildren();
  elements.archivesFooter.replaceChildren();
  elements.archivesFooter.hidden = true;
  elements.app.inert = false;
  if (options.restoreFocus !== false && state.unlocked) placeCaret();
}

/** Why the sheet on the page cannot be archived now, if so. */
function archiveBlocked(): string | undefined {
  if (state.attaching.size > 0) return t("添付のアップロード中は実行できません");
  const current = pruneUnreferencedMedia(state.editor?.toDocumentModel(state.document.media) ?? state.document);
  return isEmptyDocumentModel(current) ? t("空のシートは保管できません") : undefined;
}

/** Runs once the question in the tray has been answered with "yes". */
async function archiveAndResetFlow(): Promise<void> {
  const generation = state.sessionGeneration;
  if (archivingInFlight) return;
  if (!state.unlocked || !state.bridge || !state.editor || !state.sync) return;
  const blocked = archiveBlocked();
  if (blocked) {
    toast(blocked);
    return;
  }
  if (!state.editor.isSafePoint()) {
    toast(t("文字入力を確定してからやり直してください。"));
    return;
  }

  const bridge = state.bridge;
  const sync = state.sync;
  const keyVersion = state.unlocked.keyVersion;
  let resetEmptyDoc: DocumentModel | null = null;
  let restoreCaret = false;

  archivingInFlight = true;
  elements.app.inert = true;
  try {
    setSyncState("saving");
    const outcome = await sync.archiveAndReset(async ({ etag, revision, document: snapshot }) => {
      const cleanDoc = pruneUnreferencedMedia(snapshot);
      if (isEmptyDocumentModel(cleanDoc)) {
        throw new Error(t("空のシートは保管できません"));
      }
      const issues = validateDocument(cleanDoc);
      if (issues.length > 0) {
        throw new Error(t("本文の整合性が取れないため保存できません。"));
      }
      if (documentJsonBytes(cleanDoc) > MAX_DOCUMENT_JSON_BYTES) {
        throw new Error(t("本文が上限（1MiB）を超えているため保存できません。"));
      }

      const archiveId = crypto.randomUUID();
      const nextMutationId = crypto.randomUUID();
      const emptyDoc = createEmptyDocument();
      const meta = buildArchiveMeta(cleanDoc, Date.now());
      const metaJson = serializeArchiveMeta(meta);
      const bodyJson = serializeDocument(cleanDoc);
      const emptyJson = serializeDocument(emptyDoc);

      const [archived, nextEncrypted] = await Promise.all([
        bridge.encryptArchive({
          archiveId,
          sourceRevision: revision,
          formatVersion: 1,
          keyVersion,
          metaJson,
          bodyJson,
        }),
        bridge.encryptDocument({
          mutationId: nextMutationId,
          encryptedRevision: revision + 1,
          formatVersion: 1,
          keyVersion,
          document: emptyDoc,
          documentJson: emptyJson,
        }),
      ]);

      const payload = {
        archiveId,
        formatVersion: 1,
        keyVersion,
        sourceRevision: revision,
        metaNonce: archived.metaNonce,
        metaCiphertext: archived.metaCiphertext,
        bodyNonce: archived.bodyNonce,
        bodyCiphertext: archived.bodyCiphertext,
        referencedMediaIds: referencedMediaIds(cleanDoc),
        nextDocument: {
          mutationId: nextMutationId,
          encryptedRevision: revision + 1,
          nonce: nextEncrypted.nonce,
          ciphertext: nextEncrypted.ciphertext,
        },
      };

      // Idempotent single retry on transient network error using the exact same archiveId.
      let response;
      try {
        response = await api.createArchive(payload, etag);
      } catch (err) {
        if (err instanceof TypeError) {
          response = await api.createArchive(payload, etag);
        } else {
          throw err;
        }
      }
      resetEmptyDoc = emptyDoc;
      return {
        etag: response.document.etag,
        syncEpoch: response.document.syncEpoch,
        revision: response.document.revision,
        mutationId: response.document.mutationId,
        expectedMutationId: nextMutationId,
        emptyDocument: emptyDoc,
      };
    });

    if (generation !== state.sessionGeneration || !state.unlocked || !state.editor) return;
    if (outcome === "ok" && resetEmptyDoc) {
      cachedArchiveCount = (cachedArchiveCount ?? 0) + 1;
      clearStreamSourcesIn(elements.editorHost);
      for (const url of state.objectUrls.values()) URL.revokeObjectURL(url);
      state.objectUrls.clear();
      state.document = resetEmptyDoc;
      void syncServiceWorkerMedia();
      state.editor.replaceDocument(resetEmptyDoc);
      updateEmptyHint();
      setSyncState("saved");
      toast(t("保管して新しい白紙にしました。"));
      restoreCaret = true;
    } else if (outcome === "superseded" || outcome === "edited-during-archive") {
      cachedArchiveCount = (cachedArchiveCount ?? 0) + 1;
      setSyncState("saved");
      toast(t("保管して新しい白紙にしました。"));
    } else if (outcome === "conflict") {
      // resolvePrecondition already opened the conflict dialog.
      return;
    }
  } catch (error) {
    if (generation !== state.sessionGeneration) return;
    setSyncState("idle");
    toast(t("保管できませんでした: {message}", { message: errorText(error) }));
  } finally {
    archivingInFlight = false;
    if (archiveViewMode === "closed") elements.app.inert = false;
    if (restoreCaret) placeCaret();
  }
}

async function openArchivesOverlay(prefetched?: ArchiveListResponse | null): Promise<void> {
  if (!state.unlocked || !state.bridge) return;
  const generation = state.sessionGeneration;
  const token = ++archiveViewToken;
  disposeArchiveDetail();
  archiveViewMode = "list";
  elements.app.inert = true;
  elements.archives.hidden = false;
  elements.archivesBack.hidden = true;
  elements.archivesTitle.textContent = t("過去のバックアップ");
  elements.archivesSubtitle.hidden = true;
  elements.archivesBody.replaceChildren(textParagraph(t("読み込み中"), "archives-empty"));
  elements.archivesFooter.hidden = true;
  elements.archivesTitle.focus();

  let list: ArchiveListResponse;
  try {
    list = prefetched ?? (await api.archives());
  } catch (error) {
    if (generation !== state.sessionGeneration || token !== archiveViewToken) return;
    elements.archivesBody.replaceChildren(textParagraph(errorText(error), "archives-empty"));
    return;
  }
  if (generation !== state.sessionGeneration || token !== archiveViewToken || !state.bridge) return;
  cachedArchiveCount = list.archives.length;

  const bridge = state.bridge;
  const decoded = await Promise.all(
    list.archives.map(async (item): Promise<{ summary: ArchiveSummary; meta: ArchiveMeta | null }> => {
      try {
        const meta = await bridge.decryptArchiveMeta({
          archiveId: item.archiveId,
          sourceRevision: item.sourceRevision,
          formatVersion: item.formatVersion,
          keyVersion: item.keyVersion,
          metaNonce: item.metaNonce,
          metaCiphertext: item.metaCiphertext,
        });
        return { summary: item, meta };
      } catch {
        return { summary: item, meta: null };
      }
    }),
  );
  if (generation !== state.sessionGeneration || token !== archiveViewToken) return;

  if (decoded.length === 0) {
    const empty = document.createElement("div");
    empty.className = "archives-empty";
    empty.append(
      textParagraph(t("過去のバックアップはまだありません。")),
      textParagraph(t("「いまの1枚を保管して白紙にする」で、現在の内容を読み取り専用として保管できます。")),
    );
    elements.archivesBody.replaceChildren(empty);
  } else {
    const container = document.createElement("div");
    container.className = "archives-list";
    for (const entry of decoded) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "archive-item";
      button.dataset.archiveId = entry.summary.archiveId;

      const top = document.createElement("div");
      top.className = "archive-item-top";
      const date = document.createElement("span");
      date.textContent = formatArchiveDate(entry.meta?.archivedAt ?? entry.summary.createdAt);
      const counts = document.createElement("span");
      if (entry.meta) {
        const parts = [t("{count}文字", { count: String(entry.meta.charCount) })];
        if (entry.meta.mediaCount > 0) {
          parts.push(attachmentCount(entry.meta.mediaCount));
        }
        counts.textContent = parts.join(" · ");
      }
      top.append(date, counts);

      const preview = document.createElement("div");
      preview.className = "archive-item-preview";
      if (!entry.meta) {
        preview.classList.add("is-muted");
        preview.textContent = t("（読み込めません）");
      } else if (entry.meta.preview.length > 0) {
        preview.textContent = entry.meta.preview;
      } else if (entry.meta.mediaCount > 0) {
        preview.classList.add("is-muted");
        preview.textContent = t("（添付のみ）");
      } else {
        preview.classList.add("is-muted");
        preview.textContent = t("（本文なし）");
      }

      button.append(top, preview);
      button.addEventListener("click", () => {
        void openArchiveDetail(entry.summary, entry.meta);
      });
      container.append(button);
    }
    elements.archivesBody.replaceChildren(container);
  }

  const storageUsed = document.createElement("span");
  storageUsed.textContent = t("使用容量: {used} / {limit}", {
    used: formatBytes(list.storage.usedBytes),
    limit: formatBytes(list.storage.limitBytes),
  });
  const archiveCount = document.createElement("span");
  archiveCount.textContent = t("{count} / {max} 件", {
    count: String(list.archives.length),
    max: String(list.limits.maxArchives),
  });
  elements.archivesFooter.replaceChildren(storageUsed, archiveCount);
  elements.archivesFooter.hidden = false;
}

async function openArchiveDetail(summary: ArchiveSummary, meta: ArchiveMeta | null): Promise<void> {
  if (!state.unlocked || !state.bridge) return;
  const generation = state.sessionGeneration;
  const token = ++archiveViewToken;
  disposeArchiveDetail();
  archiveViewMode = "detail";

  elements.archivesBack.hidden = false;
  // Which one comes first; that it cannot be changed stands below.
  elements.archivesTitle.textContent = formatArchiveDate(meta?.archivedAt ?? summary.createdAt);
  elements.archivesSubtitle.textContent = `${t("過去のバックアップ")} · ${t("読み取り専用")}`;
  elements.archivesSubtitle.hidden = false;
  elements.archivesFooter.hidden = true;
  elements.archivesBody.replaceChildren(textParagraph(t("読み込み中"), "archives-empty"));
  elements.archivesTitle.focus();

  let archiveDoc: DocumentModel;
  try {
    const [detail, editorMod] = await Promise.all([
      api.archive(summary.archiveId),
      loadEditorModule(),
    ]);
    if (generation !== state.sessionGeneration || token !== archiveViewToken || !state.bridge) return;
    archiveDoc = await state.bridge.decryptArchiveBody({
      archiveId: detail.archiveId,
      sourceRevision: detail.sourceRevision,
      formatVersion: detail.formatVersion,
      keyVersion: detail.keyVersion,
      bodyNonce: detail.bodyNonce,
      bodyCiphertext: detail.bodyCiphertext,
    });
    if (generation !== state.sessionGeneration || token !== archiveViewToken) return;

    // Register archive media keys in the Service Worker so video/audio/large images play via Range.
    state.viewingArchiveMedia = archiveDoc.media;
    await syncServiceWorkerMedia();
    if (generation !== state.sessionGeneration || token !== archiveViewToken) return;

    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.className = "button secondary";
    setToolButton(copyButton, t("全文コピー"), "copy");
    copyButton.addEventListener("click", () => {
      const text = extractPlainText(archiveDoc);
      if (text.length === 0) {
        toast(t("コピーする本文がありません。"));
        return;
      }
      void navigator.clipboard
        .writeText(text)
        .then(() => {
          setToolButton(copyButton, t("コピーしました"), "check");
          window.setTimeout(() => setToolButton(copyButton, t("全文コピー"), "copy"), 2400);
        })
        .catch(() => {
          toast(t("コピーできませんでした。"));
        });
    });

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "button secondary is-danger";
    setToolButton(deleteButton, t("削除"), "trash");
    deleteButton.addEventListener("click", () => {
      void openTray(deleteButton, "page", askPage({
        title: t("このバックアップを削除しますか"),
        body: t("削除すると元に戻せません。このバックアップだけで使われている添付も削除対象になります。"),
        confirm: t("削除する"),
        danger: true,
      }, {
        confirm: () => leaveTray(() => deleteArchive(summary.archiveId)),
        cancel: () => tray.close(),
      }));
    });

    elements.archivesFooter.replaceChildren(copyButton, deleteButton);
    elements.archivesFooter.hidden = false;

    const surface = document.createElement("div");
    surface.className = "archives-detail-surface";
    elements.archivesBody.replaceChildren(surface);

    archiveReadOnlyView = editorMod.createReadOnlyView(surface, archiveDoc, {
      getMediaInfo: (mediaId) => archiveDoc.media[mediaId],
      renderMedia: (mediaId, info) => renderMedia(mediaId, info, state.archiveObjectUrls),
    });
  } catch {
    if (generation !== state.sessionGeneration || token !== archiveViewToken) return;
    elements.archivesBody.replaceChildren(
      textParagraph(t("バックアップを読み込めませんでした。"), "archives-empty"),
    );
  }
}

async function deleteArchive(archiveId: string): Promise<void> {
  const generation = state.sessionGeneration;
  await api.deleteArchive(archiveId);
  if (generation !== state.sessionGeneration) return;
  if (cachedArchiveCount !== null && cachedArchiveCount > 0) cachedArchiveCount -= 1;
  toast(t("バックアップを削除しました。"));
  await openArchivesOverlay();
}

/* ------------------------------------------------------------------ */
/* "その他" menu (spec §4.6)                                           */
/* ------------------------------------------------------------------ */

/** Actions that are still preparing the dialog they will show. */
const preparing = new Set<string>();

/**
 * Recovery-key rotations that are still on their way to the dialog queue: they
 * have neither failed nor asked for the dialog that shows the new key.
 * (Whether that dialog has been answered is the queue's business.)
 */
let rotationsUnderWay = 0;

/**
 * Runs what an action does before it shows its dialog — reading a list,
 * rotating a key — unless the same action is already doing so; returns null
 * in that case. While that work runs nothing is on screen, so the user can
 * ask for the action again; since dialog requests are answered one after
 * another, the second would show the same dialog again right after the first
 * was closed. The claim ends with the work, not with the dialog: an open
 * dialog is modal (the action cannot be reached), and one abandoned by a
 * lock never returns.
 */
async function prepareOnce<T>(action: string, work: () => Promise<T>): Promise<{ value: T } | null> {
  if (preparing.has(action)) return null;
  preparing.add(action);
  try {
    return { value: await work() };
  } finally {
    preparing.delete(action);
  }
}

/** The names of the extra sheets: in memory only, gone with the key (spec §21). */
const sheetNames = new SheetNames({
  api,
  openReader: openSheetReader,
  openSheet: () => state.sheetId,
  onChange: (id) => {
    // An open list keeps its rows where they are; words arrive, and now and then a sheet.
    if (id !== undefined) endOldDoubt(id, sheetNames.etagOf(id));
    markSheets();
    if (id !== undefined) return;
    if (sheetNames.listed) shareLinks.keep((sheet) => sheetNames.entry(sheet) !== undefined);
    settleRemovals();
    visibility.keep((sheet) => sheetNames.entry(sheet)?.hidden);
    updateSheetControl();
    addArrivedSheets();
    searchAgain();
  },
});

/** Which sheets are hidden, and what the server still has to be told about it. */
const visibility = new SheetVisibility({
  send: (id, hidden) => api.setSheetHidden(id, hidden),
  show: (id, hidden) => {
    sheetNames.change(id, { hidden });
    if (tray.pageId !== "organize") return;
    tray.patch(id, sheetSwitch(id, hidden, state.sheetId ?? MAIN));
    const count = document.getElementById(COUNT_ID);
    if (count) count.textContent = sheetCount(sheetNames);
  },
  failed: (id, error) => void tellUnchanged(id, error),
});

/** A sheet was neither hidden nor shown. When it was deleted elsewhere, its row goes, and the line is not to blame. */
async function tellUnchanged(id: string, error: unknown): Promise<void> {
  const { unlocked: vault } = state;
  const isGone = isMissing(error) && await api.sheets().then(({ sheets }) => !sheets.some((sheet) => sheet.id === id), () => false);
  if (state.unlocked !== vault) return;
  if (!isGone) {
    tellFailure(t("シートの表示を変更できませんでした。通信を確認してください。"));
    return;
  }
  if (removalsInDoubt.has(id)) { // deleted here after all: that is said, and no other reason
    if (id !== state.sheetId) forgetSheet(id);
    return;
  }
  const name = sheetNames.nameOf(id) ?? t("追加シート");
  if (id !== state.sheetId) {
    forgetSheet(id);
    if (tray.pageId === "organize") {
      if (sheetNames.entries.length > 0) tray.show(organizeSheets());
      else tray.close();
    }
  }
  tellFailure(deletedHere.get(id) ?? t("「{sheet}」は、もうありません。", { sheet: name }));
}

/** One worker for any number of sheets; it brings out a first line, never a text. */
function openSheetReader(vault: UnlockedVault): SheetReader {
  const bridge = new CryptoBridge(cryptoWorkerUrl());
  // The worker holds the key of one sheet at a time.
  const turns = new SerialQueue();
  let closed = false;
  return {
    describe: (data) => turns.run(async () => {
      if (closed) throw new Error("locked");
      await unlockSheet(bridge, vault, data.documentId, data.keyVersion);
      return bridge.describeDocument(data);
    }),
    close: () => {
      closed = true;
      bridge.lock();
    },
  };
}

async function unlockSheet(bridge: CryptoBridge, vault: UnlockedVault, id: string, keyVersion: number): Promise<void> {
  const root = await deriveSheetRoot(vault.vaultKey, vault.accountId, id, keyVersion);
  try {
    await bridge.unlock({ vaultKey: root, accountId: vault.accountId, documentId: id, keyVersion });
  } finally {
    root.fill(0);
  }
}

/** What is only known while the key is there: names, places in the text, sizes of videos. */
function forgetSheetNames(): void {
  visibility.end();
  for (const { timer } of removalsInDoubt.values()) window.clearTimeout(timer);
  removalsInDoubt.clear();
  lastRemovals.clear();
  deletedHere.clear();
  sheetNames.wipe();
  places.clear();
  videoSizes.clear();
  elements.sheetButton.hidden = true;
  for (const node of [elements.sheetName, elements.sheetLine]) node.textContent = "";
  elements.sheetButton.removeAttribute("aria-label");
}

/** Draws the middle of the bar: whose sheet this is, or which one and how many others. */
function updateSheetControl(): void {
  const { guest, sheetId, editor, unlocked } = state;
  elements.controls.classList.toggle("is-guest", guest !== undefined);
  for (const id of ["attachButton", "addButton", "moreButton"] as const) elements[id].hidden = guest !== undefined;
  for (const id of ["guestMode", "leaveButton"] as const) elements[id].hidden = guest === undefined;
  if (guest) {
    elements.sheetButton.hidden = true;
    elements.guestMode.textContent = guest.mode === "read" ? t("閲覧専用") : t("共同編集");
    return;
  }
  // Locked, or between two sheets: there the old name stays until the new text is on the page.
  if (!unlocked || !editor) return;
  // Words that have no sheet yet do not name the one below them.
  if (sheetId !== undefined) sheetNames.note(sheetId, describeDocument(state.sync?.held ?? editor.toDocumentModel(state.document.media)));
  const others = sheetNames.entries.filter(({ id }) => id !== sheetId);
  const visible = others.filter(({ hidden }) => !hidden).length + (sheetId === undefined ? 0 : 1);
  const name = sheetId === undefined ? t("メイン") : sheetNames.nameOf(sheetId) ?? "";
  const line = visible > 0
    ? t("ほかに {count} 枚", { count: String(visible) })
    : t("非表示 {count} 枚", { count: String(others.length) });
  elements.sheetButton.hidden = sheetId === undefined && others.length === 0;
  if (elements.sheetName.textContent !== name) elements.sheetName.textContent = name;
  elements.sheetLine.textContent = line;
  elements.sheetButton.setAttribute("aria-label", t("{sheet}。{line}。シートの一覧を開く", { sheet: name, line }));
}

/**
 * After another sheet has come up. With a mouse and a keyboard the caret is in
 * the text; a phone brings up its keyboard when the user taps the page.
 */
function placeCaret(): void {
  const { guest, editor } = state;
  if (guest?.mode === "read") return;
  if (guest || hasMouse()) editor?.focus();
  else {
    const button = elements.sheetButton.hidden ? elements.moreButton : elements.sheetButton;
    // A ring only for those who came with keys.
    button.focus({ preventScroll: true, focusVisible: tray.byKeys } as FocusOptions);
  }
}

/** Where the writing was in each sheet, and what was in sight: for this visit only. */
const places = new Map<string, { caret: number; top: number }>();

function rememberPlace(): void {
  if (state.editor) places.set(state.documentId, { caret: state.editor.caret, top: window.scrollY });
}

/** Back to that place. A sheet that was not open yet begins at its top, and is written on at its end. */
function goToPlace(editor: Editor): void {
  const place = places.get(state.documentId);
  editor.setCaret(place?.caret);
  window.scrollTo(0, place?.top ?? 0);
}

async function createSheet(vault: UnlockedVault, model: DocumentModel): Promise<string> {
  const id = crypto.randomUUID();
  const mutationId = crypto.randomUUID();
  const bridge = new CryptoBridge(cryptoWorkerUrl());
  const keyVersion = vault.keyVersion;
  try {
    await unlockSheet(bridge, vault, id, keyVersion);
    const initial = { mutationId, encryptedRevision: 0, formatVersion: 1, keyVersion };
    const encrypted = await bridge.encryptDocument({
      ...initial,
      document: model,
      documentJson: serializeDocument(model),
    });
    if (state.unlocked !== vault) throw new Error("session changed");
    const payload = { ...initial, ...encrypted, referencedMediaIds: [] };
    try {
      await api.createSheet(id, payload);
    } catch (error) {
      if (error instanceof ApiRequestError || state.unlocked !== vault) throw error;
      await api.createSheet(id, payload);
    }
    return id;
  } finally {
    bridge.lock();
  }
}

/** The same, and it is in the list from now on. */
async function addNewSheet(vault: UnlockedVault, model: DocumentModel): Promise<string> {
  const id = await createSheet(vault, model);
  if (state.unlocked === vault) {
    sheetNames.add(id);
    // Known to be blank: if it cannot be opened now, the next attempt takes it and makes no other one.
    sheetNames.note(id, describeDocument(model));
  }
  return id;
}

const isMissing = (error: unknown): boolean => error instanceof ApiRequestError && error.status === 404;
const isLimit = (error: unknown): boolean => error instanceof ApiRequestError && error.code === "SHEET_LIMIT";

/** Stands for "a blank sheet": one that is still empty, or else a new one. */
const BLANK = Symbol("blank");

type SwitchTarget = string | undefined | DocumentModel | typeof BLANK;

const COMPOSITION_ENDS_MS = 500;

/**
 * A tap on the bar ends the composition, but the text is settled only a moment
 * later. This waits for that; it never forces a composition to end (spec §9.3).
 */
async function reachSafePoint(editor: Editor): Promise<boolean> {
  const until = performance.now() + COMPOSITION_ENDS_MS;
  while (!editor.isSafePoint()) {
    if (performance.now() >= until) {
      toast(t("文字入力を確定してからやり直してください。"));
      return false;
    }
    await pause(25);
  }
  return true;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { window.setTimeout(resolve, ms); });
}

/** Why no sheet can be added, and where there is one to write on. */
function limitMessage(): string {
  const blank = sheetNames.blankLeft;
  if (blank === "shared") return t("追加は8枚まで（非表示も数えます）。一覧に、共有したことのある白紙のシートがあります。");
  if (blank === "hidden") return t("追加は8枚まで（非表示も数えます）。白紙のシートが「整理」にあります。");
  return t("追加は8枚まで（非表示も数えます）。空にしたシートはまた使えます。");
}

async function switchSheet(target: SwitchTarget): Promise<void> {
  if (state.switchingSheet) return;
  state.switchingSheet = true;
  try {
    await changeSheet(target);
  } finally {
    state.switchingSheet = false;
  }
}

async function changeSheet(target: SwitchTarget): Promise<void> {
  const { unlocked: vault } = state;
  await sheetIsClear();
  const { sync, editor, sessionGeneration: generation } = state;
  if (!vault || state.unlocked !== vault || !sync || !editor) return;
  if (!await reachSafePoint(editor) || generation !== state.sessionGeneration) return;
  if (state.attaching.size > 0) {
    toast(t("添付のアップロード中は実行できません"));
    return;
  }
  elements.app.inert = true;
  try {
    if (!await sync.saveBeforeSwitch()) {
      toast(t("切り替える前に、このシートの同期を完了してください。"));
      return;
    }
    // Words that have found no sheet stay on this device, and are offered again.
    const left = sync.held !== null && !editor.isEmpty;
    if (left && !await sync.persistDraftNow()) {
      toast(t("操作を完了できませんでした。"));
      return;
    }
    if (generation !== state.sessionGeneration) return;
    setSyncState("saving", t("読み込み中"));
    let sheetId = target === BLANK ? await sheetNames.findBlank(state.sheetId) : typeof target === "string" ? target : undefined;
    if (generation !== state.sessionGeneration) return;
    const waiting = waitingWords.find(({ model }) => model === target) ?? null;
    let onBlank: DocumentModel | null = null;
    if (target === BLANK) sheetId ??= await addNewSheet(vault, createEmptyDocument());
    else if (typeof target === "object") {
      try {
        sheetId = await addNewSheet(vault, target);
        if (target === state.pendingImport) state.pendingImport = null;
        if (waiting) await forgetWaitingWords(vault, waiting);
        leaveLink();
      } catch (error) {
        // At the limit a sheet that is blank takes the text all the same.
        sheetId = isLimit(error) ? await sheetNames.findBlank() : undefined;
        if (sheetId === undefined) throw error;
        onBlank = target;
      }
    }
    if (generation !== state.sessionGeneration) return;
    const first = await readDocument(sheetId);
    if (generation !== state.sessionGeneration) return;
    if (!left) rememberPlace();
    releaseSession();
    elements.app.inert = true;
    await startSession(vault, false, { sheetId, first });
    if (onBlank && state.unlocked === vault) await writeOnBlank(vault, onBlank, waiting);
    if (left && state.unlocked === vault) toast(t("端末に保存済み・未同期"));
  } catch (error) {
    // The sheet that was open is still there. An expired session is said at
    // once, with the way out of it, and not only at the next look for changes.
    if (generation === state.sessionGeneration) {
      if (error instanceof ApiRequestError && error.status === 401) setSyncState("auth-expired", t("再ログインが必要です。"));
      else setSyncState(sync.held && !editor.isEmpty ? "local-only" : "idle");
    }
    if (typeof target === "string" && isMissing(error)) {
      void sheetNames.refresh(true);
      toast(deletedHere.get(target) ?? t("このシートは、もうありません。"));
    } else toast(isLimit(error) ? limitMessage() : t("シートを開けませんでした。"));
  } finally {
    elements.app.inert = false;
    if (state.unlocked) placeCaret();
  }
}

/** The text of an import on the blank sheet that has just come up. */
async function writeOnBlank(vault: UnlockedVault, model: DocumentModel, waiting: WaitingWords | null): Promise<void> {
  const { editor, sync } = state;
  if (!editor?.isEmpty || !sync) { // written on in the meantime
    if (!waiting) state.pendingImport = model; // otherwise it was found on this device again
    throw new Error("no blank sheet for this text");
  }
  editor.applyRemoteDocument(model);
  editor.setCaret();
  updateEmptyHint();
  sync.noteCommittedChange();
  if (!await sync.persistDraftNow() && !await sync.saveBeforeSwitch()) return;
  leaveLink();
  if (waiting) await forgetWaitingWords(vault, waiting);
  else state.pendingImport = waitingWords[0]?.model ?? null;
}

/** The page with the plus. A sheet that is still blank is used again, so a wrong tap costs nothing. */
async function openBlankSheet(): Promise<void> {
  const { sheetId, editor, sync, attaching } = state;
  if (!state.unlocked || state.guest) return;
  const isBlank = sync?.held || (editor?.isEmpty && attaching.size === 0);
  if (sheetId === undefined || !isBlank) {
    await switchSheet(BLANK);
    return;
  }
  // The caret at once, within the tap: only then does a phone bring up its keyboard.
  editor?.focus();
  await settleWords();
}

/* ------------------------------------------------------------------ */
/* Words that have no sheet yet (spec §21)                             */
/* ------------------------------------------------------------------ */

/** Begins the name under which they are kept on this device: no sheet takes them for its own draft. */
const NO_SHEET = "blank:";
/** The same for a note from a link. */
const FROM_LINK = `${NO_SHEET}link:`;
/** After a failure a sheet is looked for again: also at the limit, where a link may be turned off meanwhile. */
const SETTLE_AGAIN_MS = 15_000;
/** Someone who has just deleted their words may be about to write them anew. */
const REWRITE_MS = 10_000;

/** Under way: finding out which sheet the words on the page belong to. `end`: the session is over. */
let wordsSettle: { done: Promise<void>; end(): void } | null = null;
let settleTimer: number | undefined;
/** For whose words it has been said why they have no sheet. */
let toldAbout: SyncEngine | null = null;

/** `again`: nobody tapped for it, so it is quiet about a failure that was reported before. */
function settleWords(again = false): Promise<void> {
  if (wordsSettle) return wordsSettle.done;
  let end!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const search = {
    end,
    done: Promise.race([ended, findSheetForWords(again)]).finally(() => { if (wordsSettle === search) wordsSettle = null; }),
  };
  wordsSettle = search;
  return search.done;
}

/** For what depends on which sheet this is: waits for the search, and makes one that failed once more. */
function sheetIsClear(): Promise<void> | undefined {
  return state.sync?.held ? settleWords(true) : wordsSettle?.done;
}

/**
 * The plus has put the caret on a blank sheet, and someone may hold a link to
 * it. Until that is known, nothing that is typed there is sent. If it is so,
 * another sheet comes up under the words: the page itself is not touched, so
 * no letter is lost, the keyboard of a phone stays up, and a word that is
 * being composed goes on.
 */
async function findSheetForWords(again: boolean): Promise<void> {
  const { unlocked: vault, sheetId, editor, sync, sessionGeneration: generation } = state;
  if (!vault || sheetId === undefined || !editor || !sync) return;
  const here = (): boolean => generation === state.sessionGeneration;
  window.clearTimeout(settleTimer);
  if (!again) toldAbout = null;
  // Before anything else, within the tap: not one letter may get in ahead of it.
  sync.hold({ documentId: state.mainDocumentId ?? sheetId, sceneId: NO_SHEET + crypto.randomUUID() });
  // A sheet that was written on and emptied has to be empty for everyone first.
  const inSync = await sync.saveBeforeSwitch();
  if (!here()) return;
  const unused = inSync ? await sheetNames.isUnused(sheetId) : false;
  if (!here()) return;
  const sayBlank = (): void => { if (!again && here() && editor.isEmpty) toast(t("このシートは、まだ白紙です。")); };
  // Only Undo can have brought an attachment back: this is that sheet again, and it cannot be moved.
  const cameBack = holdsAttachment();
  if (cameBack || unused) {
    if (cameBack) void forgetUndo(editor, sync);
    await sync.release();
    sayBlank();
    return;
  }
  if (unused === undefined) {
    // Nobody could be asked. It is blank and can be written on; but what cannot be confirmed is not used (spec §21).
    sayBlank();
    settleAgainLater();
    return;
  }

  let failure: unknown = null;
  if (inSync) {
    try {
      await moveWords(vault, sheetId, here);
      return;
    } catch (error) {
      if (!here()) return;
      if (error instanceof ApiRequestError && error.status === 401) setSyncState("auth-expired", t("再ログインが必要です。"));
      failure = error;
    }
  }
  const message = !inSync ? t("切り替える前に、このシートの同期を完了してください。")
    : isLimit(failure) ? limitMessage() : t("シートを開けませんでした。");
  const isKnown = !again || toldAbout === sync;
  // About words that wait for the sheet below them, the line at the edge says enough.
  if (toldAbout !== sync && (inSync || editor.isEmpty)) {
    toast(message);
    toldAbout = sync;
  }
  // Nothing was typed, or it was given up: whoever writes now has been told where they are.
  if (editor.isEmpty && isKnown && sync.wordsRest > REWRITE_MS) await sync.release();
  // Otherwise the words stay on the page and on this device; the sheet below them never gets them.
  else settleAgainLater();
}

/** Puts a blank sheet of their own under the words. */
async function moveWords(vault: UnlockedVault, from: string, here: () => boolean): Promise<void> {
  let sheetId = await sheetNames.findBlank(from);
  if (!here()) return;
  if (sheetId !== undefined && await hasDraft(vault, sheetId)) sheetId = undefined; // that text would be lost under them
  if (!here()) return;
  sheetId ??= await addNewSheet(vault, createEmptyDocument());
  const first = await readDocument(sheetId);
  if (here()) await startSession(vault, false, { sheetId, first, underWords: true });
}

async function hasDraft(vault: UnlockedVault, documentId: string): Promise<boolean> {
  const { vaultKey, accountId, keyVersion } = vault;
  try {
    return await loadDraft({ vaultKey, accountId, documentId, keyVersion }) !== null;
  } catch {
    return true; // nobody can tell: then rather a new sheet
  }
}

function settleAgainLater(): void {
  window.clearTimeout(settleTimer);
  settleTimer = window.setTimeout(settleAgain, SETTLE_AGAIN_MS);
}

/** Not under a list or a question that is about the sheet as it is now. */
function settleAgain(): void {
  if (!state.sync?.held) return;
  if (dialogQueue.isIdle && !state.switchingSheet) void settleWords(true);
  else settleAgainLater();
}

function holdsAttachment(): boolean {
  return state.editor ? referencedMediaIds(state.editor.toDocumentModel({})).length > 0 : false;
}

/** Undo does not go back into another sheet; never while a word is being composed (spec §9.3). */
async function forgetUndo(editor: Editor, sync: SyncEngine): Promise<void> {
  while (state.sync === sync && !editor.isSafePoint()) await pause(50);
  if (state.sync === sync) editor.clearHistory();
}

/**
 * What waits on this device for a sheet of its own, and is offered for one:
 * words that a lock or a closed page left without a sheet, a note from a link,
 * and what closed tabs wrote on a sheet that has moved past it.
 */
interface WaitingWords {
  model: DocumentModel;
  documentId: string;
  sceneId: string;
  draftId?: string;
  /** Left on the sheet that is open. */
  here: boolean;
  /** Its sheet was deleted, and with it attachments that cannot come along. */
  losesMedia?: boolean;
}
/** A tab goes by the same name on every sheet it wrote on. */
const placeOf = ({ documentId, sceneId }: WaitingWords): string => `${documentId}:${sceneId}`;
/** One after the other: the first one is `state.pendingImport`. */
let waitingWords: WaitingWords[] = [];
/** Asked about in this visit already; whoever put it off finds it in 「…」. */
const askedAbout = new Set<string>();

/** `apart`: from closed tabs, on the sheet that is being opened. */
async function findWaitingWords(vault: UnlockedVault, apart: LeftText[]): Promise<void> {
  const { mainDocumentId, documentId, sessionGeneration: generation } = state;
  if (!mainDocumentId) return;
  const { accountId, vaultKey } = vault;
  const note = state.pendingImport ?? await noteInAddress();
  if (generation !== state.sessionGeneration) return; // locked: the note stays where it is
  const kept = note && await keepNote(vault, mainDocumentId, note);
  const left = await loadLeftDrafts({ vaultKey, accountId, documentId: mainDocumentId, scope: NO_SHEET }).catch(() => []);
  if (generation !== state.sessionGeneration) return;
  const wait = (place: string, here: boolean) => ({ model, sceneId, draftId }: LeftText): WaitingWords =>
    ({ model: textOnly(model), documentId: place, sceneId, draftId, here });
  waitingWords = [
    ...(kept ? [kept] : []),
    ...apart.map(wait(documentId, true)),
    ...left.filter(({ sceneId }) => sceneId !== kept?.sceneId).flatMap(readText).map(wait(mainDocumentId, false)),
  ];
  state.pendingImport = note ?? waitingWords[0]?.model ?? null;
}

/** The search for them that this session began last. */
let wordsOfGoneSheets: Promise<void> = Promise.resolve();
/** The session in which that search could not be finished, for want of an answer: the next list that arrives starts it again. */
let searchCutShortIn: number | undefined;

function searchForWordsOfGoneSheets(vault: UnlockedVault): void {
  const { sessionGeneration: generation } = state;
  searchCutShortIn = undefined;
  wordsOfGoneSheets = findWordsOfGoneSheets(vault).catch(() => false).then((isDone) => {
    if (!isDone && generation === state.sessionGeneration) searchCutShortIn = generation;
  });
}

/** A list has arrived. */
function searchAgain(): void {
  if (state.unlocked && searchCutShortIn === state.sessionGeneration) searchForWordsOfGoneSheets(state.unlocked);
}

/**
 * Text on this device for a sheet that is no more: it was deleted, here or on
 * another device, while a tab still had something to send. No sheet will ever
 * bring it back, so it is offered for one of its own (spec §21). false:
 * something is left that could not be looked at; what could be is offered.
 */
async function findWordsOfGoneSheets(vault: UnlockedVault): Promise<boolean> {
  const { mainDocumentId, documentId, sessionGeneration: generation } = state;
  const { accountId, vaultKey, keyVersion } = vault;
  const here = (): boolean => generation === state.sessionGeneration;
  const drafted = (await draftedDocuments(accountId)).filter((id) => id !== mainDocumentId && id !== documentId);
  if (!mainDocumentId || drafted.length === 0 || !here()) return true;
  await sheetNames.listing;
  if (!sheetNames.listed || !here()) return false;
  const found: WaitingWords[] = [];
  const waiting = new Set(waitingWords.map((words) => words.documentId)); // found by an earlier search
  let isDone = true;
  for (const id of drafted.filter((sheet) => !waiting.has(sheet) && !sheetNames.entry(sheet))) {
    try {
      // The list may be older than the sheet: only the server's own word counts.
      const isGone = await api.document(undefined, id).then(() => false, (error: unknown) => {
        if (isMissing(error)) return true;
        throw error;
      });
      if (!here()) return false;
      if (!isGone) continue;
      const own = await loadDraft({ vaultKey, accountId, documentId: id, keyVersion });
      const left = await loadLeftDrafts({ vaultKey, accountId, documentId: id, scope: "" });
      if (!here()) return false;
      for (const { model, sceneId, draftId } of [...(own ? [{ ...own, gone: true }] : []), ...left].flatMap(readText)) {
        const text = textOnly(model);
        if (isEmptyDocumentModel(text)) void clearDraft({ accountId, documentId: id, sceneId, draftId }).catch(() => undefined);
        else {
          const losesMedia = id === mediaLostWith || model.blocks.some(({ type }) => type === "media");
          found.push({ model: text, documentId: id, sceneId, draftId, here: false, losesMedia });
        }
      }
    } catch {
      isDone = false; // the words of the others do not wait for this one
    }
    if (!here()) return false;
  }
  waitingWords.push(...found);
  state.pendingImport ??= waitingWords[0]?.model ?? null;
  const next = waitingWords[0];
  if (next && found.includes(next) && !askedAbout.has(placeOf(next))) {
    // The list may come late, in the middle of a conversion or of a switch, which would close the question.
    void (async () => {
      while (here() && (state.switchingSheet || !(state.editor?.isSafePoint() ?? true))) await pause(50);
      if (here()) await offerImport();
    })();
  }
  return isDone;
}

/** The text only: an attachment belongs to the sheet it was put on. */
function textOnly({ blocks }: DocumentModel): DocumentModel {
  return asText(blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"));
}

function asText(text: string): DocumentModel {
  return { schemaVersion: 1, blocks: [{ id: crypto.randomUUID(), type: "text", text }], media: {} };
}

async function forgetWaitingWords(vault: UnlockedVault, waiting: WaitingWords): Promise<void> {
  const { documentId, sceneId, draftId } = waiting;
  waitingWords = waitingWords.filter((words) => placeOf(words) !== placeOf(waiting));
  state.pendingImport = waitingWords[0]?.model ?? null;
  await clearDraft({ accountId: vault.accountId, documentId, sceneId, draftId }).catch(() => undefined);
}

/**
 * A note from a link waits like words that have no sheet: encrypted, until the
 * question has been answered. Before the sign-in there is no key for that, and
 * where the device stores nothing there is no place: until then it stays in
 * the address, which is never sent (spec §22).
 */
async function keepNote(vault: UnlockedVault, documentId: string, model: DocumentModel): Promise<WaitingWords | null> {
  const sceneId = FROM_LINK + crypto.randomUUID();
  try {
    await saveDraft({
      vaultKey: vault.vaultKey, accountId: vault.accountId, keyVersion: vault.keyVersion, documentId, sceneId,
      plaintextDocument: serializeDocument(model), baseEtag: null, mutationIds: [], provisional: false,
    });
  } catch {
    return null;
  }
  leaveLink();
  return { model, documentId, sceneId, here: false };
}

/** The link that was opened, for as long as its note is nowhere else. */
async function noteInAddress(): Promise<DocumentModel | null> {
  const { hash } = window.location;
  return isSheetLink(hash) ? readNote(hash).catch(() => null) : null;
}

async function readNote(hash: string): Promise<DocumentModel> {
  return asText((await openSheetLink(hash)).replace(/\r\n?/g, "\n"));
}

/** The note is on this device by now, or has been answered. */
function leaveLink(): void {
  if (isSheetLink(window.location.hash)) history.replaceState(null, "", "/");
}

/** The rows stay as they were when the list was opened; the names go on arriving. */
function sheetList() {
  endOldDoubt(state.sheetId, state.sync?.etag);
  return {
    entries: sheetNames.entries,
    limit: sheetNames.limit,
    openSheet: state.sheetId ?? MAIN,
    nameOf: (id: string) => sheetNames.nameOf(id),
    isBlank: (id: string) => sheetNames.isBlank(id),
    twin: (id: string) => sheetNames.twin(id),
    moreOf: (id: string) => sheetNames.moreOf(id),
    inDoubt: (id: string) => removalsInDoubt.has(id),
  };
}

/** A name that arrives, or a sheet that goes, may change what tells the others from each other. */
function markSheets(): void {
  if (!tray.isOpen) return;
  const list = sheetList();
  for (const { id } of list.entries) tray.patch(id, sheetName(list, id));
}

function chooseSheet(id: string): void {
  const other = id !== (state.sheetId ?? MAIN);
  tray.close(other);
  if (other) void switchSheet(id === MAIN ? undefined : id);
}

function sheetListPage(): TrayPage {
  return sheetsPage(sheetList(), {
    choose: chooseSheet,
    organize: () => tray.show(organizeSheets()),
    blank: () => leaveTray(openBlankSheet),
  });
}

/** Another device has added sheets while the list is open. They come above the others, so none moves under a finger. */
function addArrivedSheets(): void {
  if (tray.pageId !== "sheets") return;
  const list = sheetList();
  const arrived = list.entries.filter(({ id, hidden }) => !hidden && !tray.has(id));
  if (arrived.length === 0) return;
  if (list.entries.some(({ id }) => tray.has(id))) for (const { id } of arrived) tray.prepend(sheetRow(list, id, chooseSheet));
  else tray.show(sheetListPage()); // there was only main
}

function showSheets(): void {
  if (!state.unlocked || state.guest) return;
  const known = sheetNames.listed;
  if (known) void sheetNames.ask();
  void openTray(elements.sheetButton, "sheets", sheetListPage(), known ? undefined : async () => {
    await sheetNames.ask(); // anew with every attempt
    if (!sheetNames.listed) throw new Error("no list");
    return sheetListPage();
  });
}

function organizeSheets(): TrayPage {
  return organizePage(sheetList(), {
    back: () => tray.show(sheetListPage()),
    toggle: (id) => {
      tray.say("");
      visibility.change(id, !sheetNames.entry(id)?.hidden);
    },
    remove: askToRemove,
  });
}

/* ------------------------------------------------------------------ */
/* Deleting one sheet (spec §21)                                       */
/* ------------------------------------------------------------------ */

const backToOrganize = (): void => tray.show(organizeSheets());

/**
 * Deletions that were sent and never answered, by sheet: the version they are
 * for, and what is said once the sheet is gone. In memory only, up to the lock.
 */
const removalsInDoubt = new Map<string, { etag: string; done: string; timer: number }>();
/** What is said about sheets that this page deletes or has deleted: whoever finds one gone knows by whom. Up to the lock as well. */
const deletedHere = new Map<string, string>();
/** The last deletion that was asked for, by sheet, until a doubt about it is over: only what came of that one is still told. */
const lastRemovals = new Map<string, symbol>();
/** The list is asked again after these times; later on with every other look at it. */
const DOUBT_LOOKS_MS = [4_000, 15_000, 45_000];

function doubtRemoval(id: string, etag: string, done: string): void {
  const look = (at: number): number => window.setTimeout(() => {
    const doubt = removalsInDoubt.get(id);
    if (!doubt) return;
    void sheetNames.refresh(true);
    if (at + 1 < DOUBT_LOOKS_MS.length) doubt.timer = look(at + 1);
  }, DOUBT_LOOKS_MS[at]);
  removalsInDoubt.set(id, { etag, done, timer: look(0) });
}

/** Nothing of an earlier deletion is waited for any more; whether there was one for this version. */
function endDoubt(id: string, etag?: string): boolean {
  const doubt = removalsInDoubt.get(id);
  window.clearTimeout(doubt?.timer);
  removalsInDoubt.delete(id);
  lastRemovals.delete(id);
  return doubt !== undefined && doubt.etag === etag;
}

/** The sheet has another version by now: a late request for the old one does nothing, and is not what ends the sheet. */
function endOldDoubt(id: string | undefined, etag: string | null | undefined): void {
  const doubt = id === undefined ? undefined : removalsInDoubt.get(id);
  if (!doubt || !etag || doubt.etag === etag) return;
  endDoubt(id!);
  deletedHere.delete(id!);
}

/**
 * The list has arrived: a deletion in doubt may have been done after all. A
 * page about that sheet goes, with its buttons, and so does its row in the
 * list; one about something else stays.
 */
function settleRemovals(): void {
  const gone = [...removalsInDoubt].filter(([id]) => !sheetNames.entry(id));
  const isAbout = (id: string): boolean => tray.pageId === removeId(id) || tray.pageId === `doubt:${id}`;
  if (gone.some(([id]) => id === state.sheetId && isAbout(id))) {
    // The page goes to main and says so; an open question would be in its way.
    tray.close();
    void dialogQueue.whenIdle().then(leaveGoneSheet);
  }
  const others = gone.filter(([id]) => id !== state.sheetId);
  if (others.length === 0) return;
  const isPast = tray.pageId === "organize" || others.some(([id]) => isAbout(id));
  for (const [id] of others) endDoubt(id); // all of them first: every sheet that is forgotten leads here again
  const listed = tray.pageId === "sheets" ? others.filter(([id]) => tray.has(id)) : [];
  for (const [id] of others) forgetSheet(id);
  if (listed.length > 0) {
    if (sheetNames.entries.some(({ id }) => tray.has(id))) for (const [id] of listed) tray.remove(id);
    else tray.show(sheetListPage()); // only main is left in it
  } else if (isPast) {
    if (sheetNames.entries.length > 0) tray.show(organizeSheets());
    else tray.close();
  }
  const text = sentences(...others.map(([, { done }]) => done));
  if (tray.isOpen) tray.say(text, true); // a toast would lie behind it
  else toast(text);
}

/** Reads the sheet anew and asks; nothing is deleted yet. `changed`: it was asked about before. */
function askToRemove(id: string, changed = false): void {
  const { unlocked: vault } = state;
  if (!vault) return;
  const frame = removeFrame(id, backToOrganize);
  const instead = (text: string): TrayPage => ({
    ...frame, title: t("このシートを削除"), body: [paragraph(text)],
    buttons: [{ label: t("戻る"), tone: "secondary", run: backToOrganize }],
  });
  void tray.load(frame, async () => {
    if (id === state.sheetId) {
      await sheetIsClear(); // the words on the page may have found another sheet then
      const { sheetId, sync, editor } = state;
      if (sheetId === id && sync) {
        if (state.attaching.size > 0) return instead(t("添付のアップロード中は実行できません"));
        if (!await saveForStep(sync) || sync.held) {
          return instead(editor?.isSafePoint() === false ? t("文字入力を確定してからやり直してください。")
            : t("このシートは、まだ同期されていません。通信を確認してください。"));
        }
      }
    }
    const seen = await lookAtSheet(vault, id);
    if (state.unlocked !== vault) throw new Error("locked");
    if (!seen) {
      if (id !== state.sheetId) forgetSheet(id); // otherwise the page is about to find out
      return instead(t("このシートは、もうありません。"));
    }
    const { etag, content, modes, stored, hasRecovery } = seen;
    const entry = sheetNames.entry(id);
    const name = sheetNames.nameOf(id) ?? t("追加シート");
    const tag = twinTag(sheetNames.twin(id));
    const doubt = removalsInDoubt.get(id);
    endOldDoubt(id, etag); // that deletion is for a version that is no more
    return removePage({
      id, name, tag, more: content ? sheetNames.moreOf(id) : "", opens: content !== null, sent: doubt?.etag === etag,
      blank: content?.blank === true, attachments: stored.referencedMediaIds.length, savedAt: stored.updatedAt,
      open: id === state.sheetId, hidden: entry?.hidden === true, hasRecovery,
      shared: modes.length > 0, changed,
    }, { back: backToOrganize, confirm: () => void removeSheet(vault, id, etag, deletedText(name, tag)) });
  });
}

/** null: it is gone already. `content` is null when it does not open. */
async function lookAtSheet(vault: UnlockedVault, id: string) {
  try {
    // The list as it is now, too: a restore point may have been made since it was opened.
    const [{ data: stored, etag }, { modes }, { sheets }] = await Promise.all([readDocument(id), api.listShareModes(id), api.sheets()]);
    if (stored.accountId !== vault.accountId || !etag || state.unlocked !== vault) throw new Error("not this account's sheet");
    const reader = openSheetReader(vault);
    const content = await reader.describe(stored).catch(() => null).finally(() => reader.close());
    if (content && state.unlocked === vault) sheetNames.note(id, content);
    return { stored, etag, modes, content, hasRecovery: sheets.some((sheet) => sheet.id === id && sheet.hasRecovery) };
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * Everything this page knows about it, except for text that was never sent and
 * for the mark of the newest copy (spec §10.4): that a sheet is missing is only
 * the server's word, and must not let an older copy in later.
 */
function forgetSheet(id: string): void {
  visibility.forget(id);
  sheetNames.remove(id);
  places.delete(id);
  shareLinks.forget(id);
}

/**
 * Deletes the version that was looked at. The list may be closed meanwhile;
 * how it ended is said in any case, unless the page was locked.
 */
async function removeSheet(vault: UnlockedVault, id: string, etag: string, done: string): Promise<void> {
  const { sync, sessionGeneration: generation } = state;
  if (state.unlocked !== vault || state.switchingSheet) return;
  const isOpen = id === state.sheetId;
  if (isOpen && (!sync || sync.held || sync.isUnsent || state.attaching.size > 0)) {
    askToRemove(id, true);
    return;
  }
  // Nothing may be written on a sheet that is about to go.
  if (isOpen) state.switchingSheet = elements.app.inert = true;
  const isAgain = endDoubt(id, etag);
  const removal = Symbol();
  lastRemovals.set(id, removal);
  const asked = visit;
  const isOver = (): boolean => visit !== asked;
  /** What came of it is told on the sheet that is open once a change is done. */
  const whenOpen = async (): Promise<void> => {
    while (!isOver() && (!state.unlocked || (!isOpen && state.switchingSheet))) await pause(50);
  };
  deletedHere.set(id, done);
  let isAwaited = false;
  let next = (): void | Promise<void> => undefined;
  try {
    await tray.load({ id: "removing", title: t("シートを削除しています") }, async (awaited) => {
      const frame: TrayPage = { id: "removing", title: t("シートを削除しています"), list: [] };
      try {
        // A link on its way is ended with it, and is not shown later.
        const outcome = await shareLinks.end(id, ["read", "edit"], async () => {
          // Locked while it waited for its turn: nothing was sent, and nothing is, unasked, in another session.
          // A page that waits for its logout is still there to be told.
          if (isOver()) throw new Error(t("シートを削除できませんでした。もう一度お試しください。"));
          const ended = await sendRemoval(id, () => api.deleteSheet(id, etag), async () => {
            const list = await api.sheets();
            if (isOver()) throw new Error("locked"); // it may be the list of another account
            return list;
          }, { isAgain });
          // It stays; but if it was put back elsewhere, its links are dead.
          if (ended === "changed") await linksThereAre(id).catch(() => undefined);
          return ended;
        }, (ended) => ended !== "changed");
        await whenOpen();
        isAwaited = awaited();
        if (outcome === "removed") forgetMark(id, markStorage()); // its owner ended it, and the server confirmed that
        if (state.unlocked !== vault) return frame;
        if (outcome === "changed") {
          deletedHere.delete(id);
          next = () => (isAwaited ? askToRemove(id, true) : toast(t("内容が変わったため、シートを削除しませんでした。")));
          return frame;
        }
        if (isOpen) {
          next = async () => {
            if (generation !== state.sessionGeneration) return;
            if (isAwaited) tray.close(true);
            const first = await readDocument();
            if (generation !== state.sessionGeneration) return; // locked meanwhile
            await openMainInstead(vault, id, first, false);
            if (state.unlocked === vault) toast(done);
          };
          return frame;
        }
        if (id === state.sheetId) { // opened while the deletion was on its way
          next = leaveGoneSheet;
          return frame;
        }
        forgetSheet(id);
        const isLast = sheetNames.entries.length === 0;
        next = () => {
          if (isAwaited && isLast) tray.close();
          if (isAwaited && !isLast) tray.say(done, true);
          else toast(done);
        };
        return isLast ? frame : organizeSheets();
      } catch (error) {
        await whenOpen();
        isAwaited = awaited();
        const isInDoubt = error instanceof RemovalInDoubt;
        if (!isInDoubt) deletedHere.delete(id);
        if (isInDoubt && state.unlocked === vault) doubtRemoval(id, etag, done);
        const text = error instanceof ApiRequestError ? t("シートを削除できませんでした。もう一度お試しください。") : errorText(error);
        next = async () => {
          if (isAwaited || state.unlocked !== vault) return;
          // Not awaited: the open sheet is given back meanwhile.
          void tellFailureInSight(vault, text, () => lastRemovals.get(id) === removal && sheetNames.entry(id) !== undefined);
        };
        return {
          ...frame, id: isInDoubt ? `doubt:${id}` : frame.id, title: t("このシートを削除"), list: undefined, back: backToOrganize,
          body: [paragraph(text, "tray-failed"), ...(isInDoubt ? [paragraph(sentText())] : [])],
          buttons: [
            { label: t("再試行"), tone: "danger", run: () => void removeSheet(vault, id, etag, done) },
            { label: isInDoubt ? t("一覧に戻る") : t("やめる"), tone: "secondary", run: backToOrganize },
          ],
        };
      }
    });
    await next();
  } catch {
    // It is deleted, but main cannot be read now: the look for changes goes on
    // to find that out, and leaves the sheet as soon as it can.
    if (state.unlocked === vault) toast(done);
  } finally {
    if (isOpen) {
      state.switchingSheet = elements.app.inert = false;
      if (state.unlocked && state.sheetId !== id) placeCaret();
    }
  }
}

/** Main comes up in the place of a sheet that is no more. `keepsDraft`: its draft holds words that were never sent. */
async function openMainInstead(vault: UnlockedVault, id: string, first: LoadedDocument, keepsDraft: boolean): Promise<void> {
  const { sessionGeneration: generation } = state;
  if (!keepsDraft) await clearDraft({ accountId: vault.accountId, documentId: id }).catch(() => undefined);
  if (generation !== state.sessionGeneration) return; // locked meanwhile: the key is not taken up again
  releaseSession();
  shownSheet.isDeleted = true;
  endDoubt(id);
  elements.app.inert = true;
  forgetSheet(id);
  await startSession(vault, false, { first });
}

let isLeaving = false;
/** The sheet that the server last refused an attachment for because it is missing. */
let refusedMediaOf: string | undefined;
/** The deleted sheet that attachments on their way, or not yet synced, were lost with. */
let mediaLostWith: string | undefined;

const sentences = (...parts: Array<string | false>): string => parts.filter(Boolean).join(getLocale() === "ja" ? "" : " ");

/**
 * The open sheet was deleted on another device or in another tab. The page
 * goes to main, but not under a composition or an open question, and not
 * before the words that were never sent are safe on this device: they are
 * then offered for a sheet of their own. Whatever is in the way now, the next
 * look for changes finds the sheet missing again.
 */
async function leaveGoneSheet(): Promise<void> {
  const { unlocked: vault, sheetId, sync, editor, sessionGeneration: generation } = state;
  const mayLeave = (): boolean => generation === state.sessionGeneration && !state.switchingSheet
    && dialogQueue.isIdle && editor?.isSafePoint() === true;
  if (isLeaving || !vault || sheetId === undefined || !sync || !mayLeave()) return;
  isLeaving = true;
  try {
    const { sheets } = await api.sheets();
    if (sheets.some(({ id }) => id === sheetId)) return;
    const first = await readDocument();
    if (!mayLeave()) return;
    state.switchingSheet = elements.app.inert = true;
    try {
      const hasWords = sync.isUnsent;
      const losesMedia = state.attaching.size > 0 || sync.hasUnsentMedia || refusedMediaOf === sheetId;
      const hasText = !isEmptyDocumentModel(textOnly(sync.held ?? editor!.toDocumentModel(state.document.media)));
      endOldDoubt(sheetId, sync.etag);
      const done = deletedHere.get(sheetId);
      const isKept = hasWords || (sync.held !== null && !editor!.isEmpty);
      if (isKept && !await sync.persistDraftNow()) return; // the only copy is on this screen
      if (generation !== state.sessionGeneration) return;
      if (losesMedia) mediaLostWith = sheetId;
      await openMainInstead(vault, sheetId, first, hasWords);
      if (state.unlocked !== vault) return;
      toast(sentences(
        done ?? t("このシートは、ほかの画面で削除されました。"),
        losesMedia && t("追加中の添付は残りません。"),
        isKept && hasText && t("未同期の文は、この端末に残しています。"),
      ));
      // Whoever is still typing must not go on in main: the question comes first.
      await wordsOfGoneSheets;
    } finally {
      state.switchingSheet = elements.app.inert = false;
      if (state.unlocked && state.sheetId !== sheetId) placeCaret();
    }
  } catch {
    // No connection just now: see above.
  } finally {
    isLeaving = false;
  }
}

/* ------------------------------------------------------------------ */
/* "その他" menu (spec §4.6)                                           */
/* ------------------------------------------------------------------ */

/** Asked for when 「…」 opens, so that the list of backups is there at once. */
let prefetchedArchives: ArchiveListResponse | null = null;

function showMoreMenu(): void {
  if (!state.unlocked || state.guest) return;
  prefetchedArchives = null;
  void openTray(elements.moreButton, "more", moreMenuPage());
  const { sessionGeneration: generation } = state;
  if (state.sheetId !== undefined) {
    // Another device may have made an edit link: known the next time.
    void sheetNames.refresh();
    return;
  }
  void api.archives().then((list) => {
    if (generation !== state.sessionGeneration) return;
    prefetchedArchives = list;
    cachedArchiveCount = list.archives.length;
    tray.patch("backups", { end: backupCount(list.archives.length) });
  }).catch(() => undefined);
}

function moreMenuPage(): TrayPage {
  const back = (): void => tray.show(moreMenuPage());
  return morePage({
    main: state.sheetId === undefined,
    archiveBlocked: archiveBlocked(),
    backups: cachedArchiveCount ?? 0,
    canUndoSharing: sheetNames.entry(state.sheetId)?.hasRecovery === true,
    importWaiting: Boolean(state.pendingImport),
    locale: getLocale(),
  }, {
    import: () => leaveTray(offerImport),
    archive: () => tray.show(askPage({
      title: t("いまの1枚を保管して白紙にしますか"),
      body: t("いまの1枚を読み取り専用のバックアップとして保管し、新しい白紙にします。"),
      confirm: t("保管して白紙にする"),
    }, { back, confirm: () => leaveTray(archiveAndResetFlow), cancel: back })),
    backups: () => leaveTray(() => openArchivesOverlay(prefetchedArchives)),
    share: manageSheetShare,
    undoSharing: () => undoSharing(back),
    lock: () => void lockNow(),
    account: showAccount,
    language: () => tray.show(languagePage(getLocale(), {
      back,
      choose: (locale) => {
        tray.close();
        setLocale(locale);
      },
    })),
    help: () => leaveTray(async () => {
      await runIntro("replay", { behind: [elements.app] });
      placeCaret();
    }),
    introduce: () => leaveTray(introduceApp),
  });
}

/** Shares the app's URL only — never the sheet (spec §4.6). */
async function introduceApp(): Promise<void> {
  try {
    const outcome = await shareApp({ navigator, origin: window.location.origin });
    if (outcome === "copied") toast(t("リンクをコピーしました。"));
  } catch {
    toast(t("共有できませんでした。アドレスバーのURLを共有してください。"));
  }
}

function showAccount(): void {
  const accountId = state.unlocked?.accountId;
  if (!accountId) return;
  const act = {
    keep: () => leaveTray(keepOnThisDevice),
    forget: () => leaveTray(async () => {
      await forgetKeptVaultKey(accountId);
      toast(t("次回はパスキーが必要です。"));
    }),
  };
  tray.show(accountPage(keepRow(undefined, act), {
    back: () => tray.show(moreMenuPage()),
    addPasskey: () => leaveTray(addAnotherPasskey),
    rotateRecovery: () => leaveTray(rotateRecovery),
    logins: manageSecurity,
    logout: () => leaveTray(endSession),
    deleteAccount: () => tray.show(askPage({
      title: t("アカウントを削除しますか"),
      body: t("本文・添付・鍵が削除され、元に戻せません。"),
      confirm: t("削除する"),
      danger: true,
    }, { back: showAccount, confirm: () => leaveTray(deleteAccount), cancel: showAccount })),
  }));
  // Reading this device's storage never holds up lock or logout.
  void loadKeptVaultKey(accountId).catch(() => null).then((kept) => {
    kept?.vaultKey.fill(0);
    tray.patch("keep", keepRow(kept?.expiresAt ?? null, act));
  });
}

async function keepOnThisDevice(): Promise<void> {
  const { unlocked, mainDocumentId } = state;
  if (!unlocked || !mainDocumentId) return;
  try {
    const expiresAt = await keepVaultKey({
      accountId: unlocked.accountId,
      documentId: mainDocumentId,
      keyVersion: unlocked.keyVersion,
      vaultKey: unlocked.vaultKey,
    });
    toast(t("この端末では {date} までパスキーなしで開けます。", { date: new Date(expiresAt).toLocaleDateString(localeTag()) }));
  } catch (error) {
    toast(t("保持できませんでした: {message}", { message: errorText(error) }));
  }
}

async function addAnotherPasskey(): Promise<void> {
  if (!state.unlocked) return;
  const { vaultKey, accountId, keyVersion } = state.unlocked;
  await addPasskey({ vaultKey, accountId, keyVersion });
  toast(t("パスキーを追加しました。"));
}

async function rotateRecovery(): Promise<void> {
  if (!state.unlocked) return;
  const { vaultKey, accountId } = state.unlocked;
  let isAnnounced = false;
  const announce = (): void => {
    if (!isAnnounced) rotationsUnderWay -= 1;
    isAnnounced = true;
  };
  rotationsUnderWay += 1;
  try {
    const rotated = await prepareOnce("rotate-recovery", () => rotateRecoveryKey({ vaultKey, accountId }));
    if (rotated) {
      // The old key no longer works: this one must reach the user even if
      // the page is locked while the dialog waits its turn.
      const confirmed = confirmRecoveryKey(rotated.value, { survivesLock: true });
      announce(); // its dialog is in the queue now
      await confirmed;
    }
  } finally {
    announce();
  }
}

/** false: the server has not said so. This browser may still be logged in. */
async function isLoggedOut(): Promise<boolean> {
  try {
    await api.endSession();
    return true;
  } catch (error) {
    return error instanceof ApiRequestError && error.status === 401; // it was over already
  }
}

/** The visit that was to end with a logout, of which the server has not said that it is done. Until the next visit the entrance goes on saying so. */
let logoutInDoubt: UnlockedVault | null = null;

function showLogoutInDoubt(note = ""): void {
  showGate({
    title: t("ログアウトを確認できませんでした。"),
    body: t("このページは閉じましたが、サーバーではまだログインしたままかもしれません。通信を確認して、もう一度お試しください。"),
    actions: [
      {
        label: t("もう一度ログアウト"),
        onClick: async () => {
          waitAtGate(t("読み込み中"));
          if (!await isLoggedOut()) return showLogoutInDoubt();
          await questionsAnswered();
          window.location.reload();
        },
      },
      { label: t("パスキーで開く"), primary: false, onClick: () => void unlockFlow() },
    ],
    footnote: note,
    error: true,
    showRecovery: true,
  });
}

/** Someone at the entrance is just opening the page again, and is not interrupted. */
function isOpeningAgain(): boolean {
  return !state.unlocked && (elements.gate.classList.contains("is-waiting") || elements.recoverySubmit.disabled);
}

/**
 * Something has to be answered first, or a new recovery key is on its way,
 * which nobody could see again. A list, or a new link, is not a question: it
 * goes with the page.
 */
function isAsking(): boolean {
  return rotationsUnderWay > 0 || (!dialogQueue.isIdle && !(tray.isOpen && !dialogQueue.isWaiting));
}

/** Resolves when nothing has to be answered; a list that stands before a question makes room for it. */
async function questionsAnswered(): Promise<void> {
  while (isAsking()) {
    if (tray.isOpen && dialogQueue.isWaiting) tray.cut();
    await Promise.race([dialogQueue.isIdle ? pause(50) : dialogQueue.whenIdle(), pause(50)]);
  }
}

/**
 * Whether the page of `vault` can close without taking text away: all that is
 * on it by now is on this device, or it is closed already. A conversion, a
 * sheet that is coming up and a question that is open are waited for, and what
 * is written meanwhile counts as well. Nothing comes between the answer and
 * what the caller does next, as long as that is not put off.
 */
async function isTextKept(vault: UnlockedVault): Promise<boolean> {
  // Locked meanwhile, a new recovery key still has to be seen; opened again, all is that visit's.
  const isBusy = (): boolean => state.switchingSheet === true ||
    ((state.unlocked === vault || !state.unlocked) && isAsking()) ||
    (state.unlocked === vault && !(state.editor?.isSafePoint() ?? true));
  for (;;) {
    while (isBusy()) {
      await pause(50);
      if (state.unlocked === vault || !state.unlocked) await questionsAnswered();
    }
    const { sync } = state;
    if (state.unlocked !== vault || !sync) return true;
    const isStored = await sync.persistDraftNow();
    // Otherwise it is about another page or older words: once more.
    if (!isBusy() && state.unlocked === vault && state.sync === sync && (isStored || sync.refused)) return isStored;
  }
}

/** The text is on this screen only, so the page stays open after a logout: what became of that, and what to do. */
async function tellPageStays(isOver: boolean): Promise<void> {
  const told = showDialog({
    title: isOver ? t("ログアウトしましたが、このページは開いたままです") : t("ログアウトを確認できませんでした。"),
    body: isOver
      ? t("送信も、この端末への保存もできなかった文があります。ページを閉じると、この文は消えます。端末に保存できるようになったら、もう一度ログアウトしてください。")
      : t("送信も、この端末への保存もできなかった文があるため、このページは開いたままです。閉じると、この文は消えます。サーバーではまだログインしたままかもしれません。保存できるようになったら、もう一度ログアウトしてください。"),
    actions: [{ label: t("ページに戻る"), value: "back" }],
    unasked: true,
  });
  if (tray.isOpen) tray.cut(); // it would keep this waiting
  await told;
}

async function endSession(): Promise<void> {
  const { unlocked: vault } = state;
  if (!vault) return;
  const { accountId } = vault;
  endVisit(); // a deletion that waits for its turn is not sent for someone who leaves (spec §21)
  // The device forgets the key before anything that takes time: a page
  // closed in the middle must not open again without the passkey (spec §6.4).
  await forgetKeptVaultKey(accountId).catch(() => undefined);
  // Dialogs still due are shown and answered first — above all a recovery
  // key that has already replaced the old one, or is about to (a rotation
  // whose request is still on its way). The reload below would take it
  // off the screen before anyone has seen it.
  await questionsAnswered();
  // What is not synced yet is sent while the session still works. What
  // cannot be sent stays here encrypted, for its owner to take up after the
  // next sign-in (spec §6.4); the sync engine drops the draft of a save
  // that went through.
  await sendWhatIsLeft();
  if (!await isTextKept(vault)) {
    // Neither sent nor stored: the only copy is on this screen, and it stays
    // there. The device has forgotten the key all the same.
    toast(t("操作を完了できませんでした。"));
    return;
  }
  // Locked and opened again since: that visit is not the one that was to end.
  const isAnotherVisit = (): boolean => state.unlocked !== null && state.unlocked !== vault;
  if (isAnotherVisit()) return;
  if (isOpeningAgain()) {
    logoutInDoubt = vault; // not sent; told if the page does not open after all
    return;
  }
  endVisit(); // nor is one that was asked for since; the page may be used until the answer is there
  const isOver = await isLoggedOut();
  while (state.switchingSheet) await pause(50);
  if (isAnotherVisit()) return;
  // Kept again in the meantime. A page that is locked has forgotten it, and a visit that is just beginning keeps its own.
  if (state.unlocked) await forgetKeptVaultKey(accountId).catch(() => undefined);
  // The page could be used while the answer was on its way. What was written
  // is sent, if that still works, or stored; what is neither stays on the screen.
  let isKept = await isTextKept(vault);
  if (!isKept && !isOver) {
    await sendWhatIsLeft();
    isKept = await isTextKept(vault);
  }
  if (isAnotherVisit()) return;
  logoutInDoubt = isOver ? null : vault;
  if (!isKept) {
    await tellPageStays(isOver);
    return;
  }
  if (isOpeningAgain()) return;
  if (!isOver) {
    if (state.unlocked) lockVault("");
    else showLogoutInDoubt();
    return;
  }
  forgetSheetNames();
  state.sessionGeneration += 1;
  serviceWorkerBridge?.reset();
  mediaReady = Promise.resolve(false);
  state.unlocked = null;
  state.bridge?.lock();
  state.bridge = null;
  window.location.reload();
}

async function deleteAccount(): Promise<void> {
  if (!state.unlocked) return;
  const { accountId } = state.unlocked;
  // Deletion is a sensitive operation: the server requires a step-up
  // re-authentication within 5 minutes (spec §5.4). Perform it here so
  // the user is not left with a 403 they cannot resolve.
  await performStepUp();
  // Every sheet's mark has to go with the account (spec §10.4): without the
  // list nothing is deleted yet.
  const { sheets } = await api.sheets();
  await api.deleteAccount(crypto.randomUUID());
  endVisit();
  forgetSheetNames();
  await clearAccountDrafts(accountId);
  await forgetAllKeptVaultKeys().catch(() => undefined);
  for (const id of [state.mainDocumentId, ...sheets.map((sheet) => sheet.id)]) {
    if (id) forgetMark(id, markStorage());
  }
  state.sessionGeneration += 1;
  serviceWorkerBridge?.reset();
  mediaReady = Promise.resolve(false);
  window.location.reload();
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

/**
 * Caret position captured when the attach button is pressed.
 *
 * iOS Safari drops the editor's focus while the file picker is open and can
 * move the DOM selection to the start of the surface. Reading the caret in
 * `change` would then attach at the top of the document, so it is captured at
 * `pointerdown` — the last moment the editor still owns the selection — and
 * kept until the picker answers (spec §11.3).
 */
let pendingAttachPosition: number | null = null;
let pendingAttachFor: ShownSheet | undefined;

elements.attachButton.addEventListener(
  "pointerdown",
  () => {
    pendingAttachPosition = state.editor?.state.selection.from ?? null;
  },
  { passive: true },
);

elements.attachButton.addEventListener("click", () => {
  // Keyboard activation does not fire pointerdown; keep whatever was captured.
  if (pendingAttachPosition === null) {
    pendingAttachPosition = state.editor?.state.selection.from ?? null;
  }
  pendingAttachFor = shownSheet;
  elements.fileInput.click();
});

elements.fileInput.addEventListener("change", () => {
  const files = Array.from(elements.fileInput.files ?? []);
  elements.fileInput.value = "";
  if (files.length === 0) {
    pendingAttachPosition = null;
    return;
  }
  const position = pendingAttachPosition ?? state.editor?.state.selection.from ?? 0;
  pendingAttachPosition = null;
  const chosenFor = pendingAttachFor;
  pendingAttachFor = undefined;
  void attachFiles(files, position, chosenFor);
});

elements.controls.addEventListener("pointerdown", () => { caretBefore = editorHasFocus(); }, { capture: true, passive: true });
elements.controls.addEventListener("keydown", () => { caretBefore = false; });
elements.sheetButton.title = `${t("シート")} (Ctrl + /)`;
elements.sheetButton.addEventListener("click", showSheets);
elements.addButton.addEventListener("click", () => void openBlankSheet());
elements.moreButton.addEventListener("click", showMoreMenu);
elements.leaveButton.addEventListener("click", () => void leaveSharedSheet());

document.addEventListener("keydown", (event) => {
  // The physical key: on a Japanese keyboard with its input method on, `key` says nothing.
  if (!event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.repeat || event.code !== "Slash") return;
  const stopped = ["conflict", "auth-expired", "decrypt-failed", "unstored"].includes(elements.syncStatus.dataset.state ?? "");
  if (!state.unlocked || state.guest || state.switchingSheet || stopped || elements.app.inert || elements.dialog.open) return;
  event.preventDefault();
  if (tray.isOpen) {
    const same = tray.pageId === "sheets" || tray.pageId === "organize";
    tray.close(!same);
    if (same) return;
  } else {
    caretBefore = editorHasFocus();
  }
  showSheets();
});

keepHeldKeysOut(elements.editorHost);

const PLAYER_TAP_MS = 1_000;
// Safari gives the focus of a tap on a film or a sound to the text around it.
// Someone who is not writing wants to play it, not a keyboard over it.
let playerTapAt = Number.NEGATIVE_INFINITY;
document.addEventListener("pointerdown", (event) => {
  const plays = event.pointerType === "touch" && event.target instanceof HTMLMediaElement && !editorHasFocus();
  playerTapAt = plays ? performance.now() : Number.NEGATIVE_INFINITY;
}, { capture: true, passive: true });
elements.editorHost.addEventListener("focusin", ({ target }) => {
  if (performance.now() - playerTapAt < PLAYER_TAP_MS && target instanceof HTMLElement && target.isContentEditable) target.blur();
});

const keyboard = followKeyboard(
  elements.controls,
  [elements.controls, elements.belowBar, elements.tray, elements.toast, elements.coach, elements.attachProgress],
  () => state.editor?.showCaret(),
);

elements.archivesClose.addEventListener("click", () => {
  closeArchivesOverlay();
});

elements.archivesBack.addEventListener("click", () => {
  void openArchivesOverlay();
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || archiveViewMode === "closed" || elements.dialog.open || tray.isOpen) return;
  event.preventDefault();
  if (archiveViewMode === "detail") {
    void openArchivesOverlay();
  } else {
    closeArchivesOverlay();
  }
});

elements.gateDetails.addEventListener("toggle", () => {
  if (elements.gateDetails.open) {
    elements.recoveryInput.focus({ preventScroll: true });
    // How far is a matter of the screen: see `.gate-details` in styles.css.
    elements.gateDetails.scrollIntoView({ block: "nearest" });
  } else {
    elements.recoveryInput.value = "";
  }
});

elements.recoveryInput.addEventListener("keydown", (event) => {
  if (event.isComposing || event.repeat) return;
  if (event.key === "Escape") {
    event.preventDefault();
    elements.gateDetails.open = false;
    elements.gateDetails.querySelector("summary")?.focus();
  } else if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void recoveryFlow();
  }
});

elements.recoverySubmit.addEventListener("click", () => {
  void recoveryFlow();
});

document.addEventListener("visibilitychange", () => {
  // Backgrounding only flushes safe input; keep the editor and keys intact.
  // SyncEngine resumes fetching on visibility/focus/online (§10.2).
  if (document.hidden && state.editor?.isSafePoint()) state.sync?.saveNow();
  if (!document.hidden) sheetNames.lookAgain();
});
window.addEventListener("focus", () => sheetNames.lookAgain());
// Kept for the Back button, the page is no open tab until it comes back (spec §10.6).
window.addEventListener("pagehide", releaseTab);
window.addEventListener("pageshow", (event) => { if (event.persisted && state.unlocked) void claimTab(); });
window.addEventListener("online", () => {
  sheetNames.retry();
  settleAgain();
});

async function boot(): Promise<void> {
  waitAtGate(t("読み込み中"));
  const importing = state.pendingImport ? t("追加シートとして取り込む") : undefined;
  try {
    const session = await api.session();

    // With a valid session, try the device-kept VaultKey first: this is what
    // makes a return visit open without a passkey ceremony (spec §6.4).
    if (session.scope === "active") {
      const kept = await loadKeptVaultKey(session.accountId).catch(() => null);
      if (kept) {
        try {
          await startSession({
            vaultKey: kept.vaultKey,
            accountId: session.accountId,
            credentialId: "",
            keyVersion: kept.keyVersion,
          });
          return;
        } catch (error) {
          if (error instanceof AppFileError) return; // the gate says so already, and the key is still good
          // The kept key no longer opens the document (rotation, other device):
          // fall through to the explicit unlock gate.
          await forgetKeptVaultKey(session.accountId).catch(() => undefined);
        }
      }
    }

    if (session.scope === "pending") {
      // A half-finished registration: offer to complete it.
      showGate({
        title: t("登録を完了してください"),
        body: t("パスキーは作成済みですが、準備が完了していません。"),
        actions: [
          { label: t("続ける"), onClick: () => void loginFlow() },
          { label: t("はじめて使う"), primary: false, onClick: () => void startRegistration() },
        ],
        showRecovery: true,
      });
      return;
    }
    // A valid session without a device-kept key still needs an explicit unlock.
    showGate({
      title: importing ?? t("パスキーで開く"),
      body: t("暗号化された内容を開くため、パスキーを確認します。"),
      actions: [
        { label: t("パスキーで開く"), onClick: () => void unlockFlow() },
        { label: t("はじめて使う"), primary: false, onClick: () => void startRegistration() },
      ],
      showRecovery: true,
    });
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 401) {
      const known = hasOpenedSheet(markStorage());
      const start = { label: t("はじめて使う"), primary: !known, onClick: () => void startRegistration() };
      const open = { label: t("パスキーで開く"), primary: known, onClick: () => void loginFlow() };
      // First visit (or a new browser): lead with the intro (§4.6 紹介). Where a
      // sheet has been opened before, opening it comes first.
      showGate(known
        ? {
          title: importing ?? t("パスキーで開く"),
          body: t("暗号化された内容を開くため、パスキーを確認します。"),
          actions: [open, start],
          showRecovery: true,
        }
        : { title: importing, actions: [start, open], showRecovery: true });
      return;
    }
    showGate({
      title: t("接続できません"),
      body: t("ネットワークを確認して、もう一度お試しください。"),
      actions: [{ label: t("再試行"), onClick: () => void boot() }],
      error: true,
    });
  }
}

async function offerImport(): Promise<void> {
  const { pendingImport, unlocked: vault } = state;
  if (!pendingImport || !vault || state.guest) return;
  const waiting = waitingWords.find(({ model }) => model === pendingImport);
  if (waiting) askedAbout.add(placeOf(waiting));
  // Written here before, and nowhere else: only a clear word gives it up.
  const written = waiting !== undefined && !waiting.sceneId.startsWith(FROM_LINK);
  const preview = textParagraph(extractPlainText(pendingImport), "link-preview-text");
  const body = document.createElement("div");
  body.append(preview, paragraph(t("削除されたシートの添付は残りません。文だけを取り込めます。")));
  const decision = await showDialog({
    title: written ? t("未同期の入力が残っています") : t("追加シートとして取り込む"),
    body: waiting?.losesMedia ? body : preview,
    actions: [
      { label: written ? t("追加シートとして取り込む") : t("取り込む"), value: "import" },
      { label: written ? t("破棄する") : t("やめる"), value: "cancel", primary: false },
    ],
  });
  if (decision === "import" && state.pendingImport) await switchSheet(state.pendingImport);
  else if (decision === "cancel") {
    state.pendingImport = null;
    leaveLink();
    if (waiting) await forgetWaitingWords(vault, waiting);
    if (waiting && state.unlocked === vault) await offerImport(); // the next one, if there is any
  }
  // It came up with the sheet, before the caret was in the text: nothing has the focus now.
  if (state.unlocked === vault && document.activeElement === document.body) placeCaret();
}

function showGuestError(): void {
  showGate({
    title: t("共有シートを開けませんでした。"),
    body: t("リンクが有効か、通信と端末の時刻を確認してください。"),
    actions: [{ label: t("もう一度試す"), onClick: () => beginAnew(showGuestError) },
      { label: t("閉じる"), primary: false, onClick: () => window.location.assign("/") }],
    error: true,
  });
}

async function bootLinkOrApp(): Promise<void> {
  const hash = window.location.hash;
  if (hash.startsWith("#share-v1=")) {
    try {
      const { share, secret, root } = await openShareURL(hash);
      const first = await readDocument(undefined, share);
      const mode = first.data.shareMode;
      if (mode !== "read" && mode !== "edit") throw new Error("invalid share mode");
      await startSession({
        accountId: first.data.accountId,
        vaultKey: root,
        keyVersion: first.data.keyVersion,
        credentialId: "",
      }, false, { first, guest: { share, secret, mode } });
    } catch {
      showGuestError();
    }
    return;
  }
  if (!isSheetLink(hash)) {
    await boot();
    return;
  }
  try {
    const model = await readNote(hash);
    elements.linkText.textContent = extractPlainText(model);
    elements.linkPreview.hidden = false;
    liftCloth(elements.gate);
    elements.linkPreview.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
    elements.linkImport.addEventListener("click", () => {
      state.pendingImport = model;
      // The note stays in sight until there is something to show in its place.
      elements.linkImport.disabled = true;
      void boot();
    }, { once: true });
  } catch {
    showGuestError();
  }
}

/* ------------------------------------------------------------------ */
/* Sharing one extra sheet (spec §22)                                   */
/* ------------------------------------------------------------------ */

interface Checkpoint {
  stored: DocumentResponse;
  currentEtag: string;
  nextRevision: number;
  document: DocumentModel;
}

/** The content from when the edit link was made. */
async function readCheckpoint(vault: UnlockedVault, sheetId: string): Promise<Checkpoint> {
  const { document: stored, currentEtag, nextRevision } = await api.sheetRecovery(sheetId);
  if (stored.documentId !== sheetId || stored.accountId !== vault.accountId) throw new Error("not this account's sheet");
  const bridge = new CryptoBridge(cryptoWorkerUrl());
  try {
    await unlockSheet(bridge, vault, sheetId, stored.keyVersion);
    return { stored, currentEtag, nextRevision, document: await bridge.decryptDocument(stored) };
  } finally {
    bridge.lock();
  }
}

function describeCheckpoint({ stored, document }: Checkpoint): Node[] {
  return [
    paragraph(t("共同編集用リンクを作ったときの内容に戻します。このシートの共有リンクは使えなくなります。")),
    paragraph(t("保存日時 {date} · {attachments}", {
      date: new Date(stored.updatedAt).toLocaleString(localeTag()),
      attachments: attachmentCount(referencedMediaIds(document).length),
    }), "row-hint"),
    textParagraph(extractPlainText(document), "tray-preview"),
  ];
}

async function restoreCheckpoint(vault: UnlockedVault, sheetId: string, checkpoint: Checkpoint): Promise<void> {
  if (state.switchingSheet) return;
  const { sessionGeneration: generation } = state;
  const { stored, currentEtag, nextRevision, document: recovered } = checkpoint;
  state.switchingSheet = true;
  elements.app.inert = true;
  const failed = t("シートを復元できませんでした。");
  const bridge = new CryptoBridge(cryptoWorkerUrl());
  try {
    await unlockSheet(bridge, vault, sheetId, stored.keyVersion);
    const fields = { mutationId: crypto.randomUUID(), encryptedRevision: nextRevision, formatVersion: stored.formatVersion, keyVersion: stored.keyVersion };
    const encrypted = await bridge.encryptDocument({ ...fields, document: recovered, documentJson: serializeDocument(recovered) });
    // Words above it that have no sheet yet leave the page: nothing is replaced before this device has them.
    if (state.sync?.held && !await state.sync.persistDraftNow()) throw new Error("words not stored");
    if (generation !== state.sessionGeneration) return;
    await shareLinks.end(sheetId, ["read", "edit"], () => endsAll(() => api.restoreSheet(sheetId, currentEtag, stored.mutationId, {
      ...fields, ...encrypted, referencedMediaIds: referencedMediaIds(recovered),
    }), () => linksThereAre(sheetId), failed));
    if (generation !== state.sessionGeneration) return;
    const first = await readDocument(sheetId);
    if (generation !== state.sessionGeneration) return;
    places.delete(sheetId);
    releaseSession();
    elements.app.inert = true;
    await startSession(vault, false, { sheetId, first });
    toast(t("共同編集の前の内容に戻しました。"));
  } catch {
    toast(failed);
  } finally {
    bridge.lock();
    state.switchingSheet = false;
    elements.app.inert = false;
    if (state.unlocked) placeCaret();
  }
}

/**
 * The save that a step of the open list needs first. It can end in a question
 * about two copies: that waits for the list to close, and the list would wait
 * for its answer, so the list gives way. false: the sheet is not in sync.
 */
async function saveForStep(sync: SyncEngine): Promise<boolean> {
  let saved: boolean | null = null;
  const saving = sync.saveBeforeSwitch().then((value) => { saved = value; });
  while (saved === null && tray.isOpen) {
    if (dialogQueue.isWaiting) tray.close(true);
    await Promise.race([saving, pause(50)]);
  }
  return saved ?? false;
}

/** The next step of 「…」 on a sheet that was shared for editing. */
function undoSharing(back: () => void): void {
  const title = t("共同編集の前に戻しますか");
  const frame = { id: "undo", title, back };
  const instead = (text: string): TrayPage => ({ ...frame, body: [paragraph(text)] });
  void tray.load(frame, async () => {
    await sheetIsClear();
    const { sheetId, unlocked: vault, sync } = state;
    if (!sheetId || !vault || !sync) throw new Error("no sheet");
    if (state.attaching.size > 0) return instead(t("添付のアップロード中は実行できません"));
    // Preserve any edits in the current sheet before performing a replacement.
    if (!await saveForStep(sync)) return instead(t("このシートは、まだ同期されていません。通信を確認してください。"));
    const checkpoint = await readCheckpoint(vault, sheetId);
    return askPage({ title, body: describeCheckpoint(checkpoint), confirm: t("この内容に戻す"), danger: true }, {
      back,
      confirm: () => leaveTray(() => restoreCheckpoint(vault, sheetId, checkpoint)),
      cancel: back,
    });
  });
}

const SEND_MS = 4_000;

/** Before the session ends: words that look for a sheet find one first, if that is soon enough. */
async function sendWhatIsLeft(): Promise<void> {
  const send = async (): Promise<void> => {
    await sheetIsClear();
    await state.sync?.saveBeforeSwitch();
  };
  await Promise.race([send(), pause(SEND_MS)]);
}

/** So long the second tap counts as the answer to 「もう一度押すと」. */
const SECOND_ASK_MS = 10_000;
let toldUnsentAt = Number.NEGATIVE_INFINITY;

/**
 * 「閉じる」 of a guest. What was just written is sent first; what cannot be
 * sent stays on this device, and nobody leaves without knowing that.
 */
async function leaveSharedSheet(): Promise<void> {
  const { editor, sync, guest } = state;
  if (editor && !await reachSafePoint(editor)) return;
  if (guest?.mode === "edit" && sync && performance.now() - toldUnsentAt > SECOND_ASK_MS) {
    const sent = await Promise.race([sync.saveBeforeSwitch(), pause(SEND_MS)]);
    if (elements.dialog.open) return; // the copies differ: that question comes first
    if (!sent && await sync.persistDraftNow()) {
      toldUnsentAt = performance.now();
      toast(t("まだ送信できていません。もう一度押すと、この端末に残して閉じます。"));
      return;
    }
  }
  if (!(await sync?.persistDraftNow() ?? true)) {
    toast(t("文はこの画面にしかありません。閉じないでください。"));
    return;
  }
  window.location.assign("/");
}

/** From the gate: the sheet does not open, so there is no bar a tray could stand on. */
async function restoreSheet(vault: UnlockedVault, sheetId: string): Promise<void> {
  const { sessionGeneration: generation } = state;
  try {
    const prepared = await prepareOnce("restore", () => readCheckpoint(vault, sheetId));
    if (!prepared || generation !== state.sessionGeneration) return;
    const body = document.createElement("div");
    body.append(...describeCheckpoint(prepared.value));
    const decision = await showDialog({
      title: t("共同編集の前に戻しますか"),
      body,
      actions: [{ label: t("この内容に戻す"), value: "restore", tone: "danger" }, { label: t("やめる"), value: "cancel", primary: false }],
    });
    if (decision === "restore" && generation === state.sessionGeneration) await restoreCheckpoint(vault, sheetId, prepared.value);
  } catch {
    if (generation === state.sessionGeneration) toast(t("シートを復元できませんでした。"));
  }
}

/** One for the whole visit: a request may outlive the page it was made on. */
const shareLinks = new ShareLinks();
/** For a request whose turn it is. */
const linksThereAre = async (sheetId: string) => shareLinks.seen(sheetId, await api.listShareModes(sheetId));

function manageSheetShare(): void {
  if (!state.sheetId || state.guest) return;
  const back = (): void => tray.show(moreMenuPage());
  void tray.load(shareFrame(back), async () => {
    await sheetIsClear(); // it may be another sheet then
    const { sheetId } = state;
    if (!sheetId) throw new Error("no sheet");
    // 「…」 has just asked for the list of sheets: it knows whether something can be put back.
    const [{ modes }] = await Promise.all([api.listShareModes(sheetId), sheetNames.listing]);
    return sharePage(modes, sheetNames.entry(sheetId)?.hasRecovery === true, {
      back,
      publish: (mode) => showNewLink(sheetId, mode),
      turnOff: (mode) => changeInTray(
        offRow(mode),
        () => shareLinks.end(sheetId, [mode], () => endLink(
          mode, () => linksThereAre(sheetId), (link) => api.revokeShare(sheetId, mode, link),
        )),
        t("リンクを無効にしました。"),
        t("リンクを無効にできませんでした。通信を確認してください。"),
      ),
    });
  });
}

type NewLink = Awaited<ReturnType<typeof prepareShareURL>>;

/** `inDoubt`: a link that was sent before, and that nobody could ask about yet. */
function showNewLink(sheetId: string, mode: ShareMode, inDoubt: NewLink | null = null): void {
  const { unlocked: vault } = state;
  const frame = linkFrame(mode, manageSheetShare);
  const failed = t("共有リンクの操作を完了できませんでした。");
  void tray.load(frame, async (awaited) => {
    try {
      const link = await shareLinks.publish(sheetId, mode, () => publishLink(sheetId, mode, awaited, inDoubt));
      if (!link) return frame; // closed or left before anything was changed
      if (awaited() && !shareLinks.works(sheetId, mode, link)) return { ...frame, body: [paragraph(t("このシートは、もうありません。"))] };
      const page = linkPage(mode, link.url, {
        back: manageSheetShare,
        copy: () => void navigator.clipboard.writeText(link.url).then(() => {
          tray.close();
          toast(t("リンクをコピーしました。"));
        }, () => tray.say(t("コピーできませんでした。"))),
        close: () => tray.close(),
      });
      if (!awaited()) void showLinkLater(vault, sheetId, page, {
        isUndecided: () => shareLinks.isUndecided(sheetId, mode), works: () => shareLinks.works(sheetId, mode, link),
      });
      return page;
    } catch (error) {
      const doubt = error instanceof LinkInDoubt ? error as LinkInDoubt<NewLink> : null;
      const text = doubt?.message ?? failed;
      if (!awaited() && vault !== null && state.unlocked === vault) tellFailure(text);
      return {
        ...frame,
        body: [paragraph(text, "tray-failed")],
        buttons: doubt ? [{ label: t("再試行"), tone: "secondary", run: () => showNewLink(sheetId, mode, doubt.link) }] : undefined,
      };
    }
  });
}

/**
 * Its page was closed or left while the link was being made. The link before
 * it is dead by now and this one cannot be read again from anywhere, so it is
 * shown all the same: once the user is not in the middle of a word and has no
 * other page open, and once nothing is under way that may end it, unless
 * something has ended it by then (`works`). It
 * comes up unasked, so a tap at that moment was meant for the page before; if
 * that closed it, it is shown again.
 */
async function showLinkLater(vault: UnlockedVault | null, sheetId: string, page: TrayPage, link: { isUndecided(): boolean; works(): boolean }): Promise<void> {
  for (let seen = false; !seen;) {
    while (state.switchingSheet || !dialogQueue.isIdle || !(state.editor?.isSafePoint() ?? true) || link.isUndecided()) await pause(50);
    if (!vault || state.unlocked !== vault || !link.works()) return;
    caretBefore = editorHasFocus();
    const note = sheetId === state.sheetId ? undefined : sheetNames.nameOf(sheetId) ?? undefined;
    const since = performance.now();
    seen = await openTray(elements.moreButton, "more", { ...page, back: undefined, note })
      && performance.now() - since >= DIALOG_INPUT_GUARD_MS;
  }
}

/**
 * Makes a link; a link of the same kind that was there before stops working.
 * null: its page was closed or left, or locked, before anything was changed.
 */
async function publishLink(sheetId: string, mode: ShareMode, awaited: () => boolean, inDoubt: NewLink | null): Promise<NewLink | null> {
  const { unlocked: vault, sessionGeneration: generation } = state;
  const wanted = (): boolean => generation === state.sessionGeneration && awaited();
  if (!wanted()) return null;
  if (!vault) throw new Error("locked");
  const made = (link: NewLink): NewLink => {
    if (mode === "edit" && state.unlocked === vault) sheetNames.change(sheetId, { hasRecovery: true });
    return link;
  };
  const list = () => linksThereAre(sheetId);
  if (inDoubt) return made(await sendLink(inDoubt, null, list));
  const root = await deriveSheetRoot(vault.vaultKey, vault.accountId, sheetId, vault.keyVersion);
  let link: NewLink;
  try {
    link = await prepareShareURL(window.location.origin, root);
  } finally {
    root.fill(0);
  }
  let etag: string | undefined;
  if (mode === "edit") {
    const saved = state.sync ? await saveForStep(state.sync) : false;
    if (!wanted()) return null;
    if (!saved) throw new Error("not in sync");
    const current = await readDocument(sheetId).catch((error: unknown) => {
      if (wanted()) throw error;
      return null;
    });
    if (!current || !wanted()) return null;
    if (!state.bridge || current.data.accountId !== vault.accountId) throw new Error("not this account's sheet");
    const confirmed = await state.bridge.decryptDocument(current.data);
    if (referencedMediaIds(confirmed).join(",") !== current.data.referencedMediaIds.join(",")) {
      throw new Error("sheet attachment references did not match");
    }
    etag = current.etag;
    if (!etag) throw new Error("missing sheet validator");
  }
  const before = await linkBefore(mode, list);
  if (!wanted()) return null;
  return made(await sendLink(link, () => api.publishShare(sheetId, mode, { id: link.id, publicKey: link.publicKey, ...before }, etag), list));
}

declare global {
  interface Window {
    __txtDebug?: {
      state: typeof state;
      lastError?: string;
      step?: string;
    };
  }
}

/**
 * Resolves the crypto worker URL from the build-injected data attribute.
 * Reading it from the DOM keeps the CSP free of `unsafe-inline` (spec §14).
 */
function cryptoWorkerUrl(): string {
  const config = document.getElementById("txt-config");
  const url = config?.dataset.cryptoWorker;
  if (!url) throw new Error("crypto worker URL is not configured");
  return url;
}

// Development-only inspection hook: lets the E2E suite observe async state
// without guessing from the DOM. `state` reaches the unlocked vault and the
// decrypted document, so the hook exists on a local dev server only.
if (debugHookAllowed(window.location)) window.__txtDebug = { state };

applyStaticLocale();
void bootLinkOrApp();
// Warm the editor chunk while the gate is shown; a failure here is retried
// (and reported) by the unlock that needs it.
void loadEditorModule().catch(() => undefined);
