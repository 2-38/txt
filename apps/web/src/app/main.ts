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
import type { ShareMode, SheetShare } from "../../../../packages/protocol/src/sheet-share.ts";
import type { DocumentModel, MediaInfo } from "../../../../packages/protocol/src/document.ts";
import {
  buildArchiveMeta,
  extractPlainText,
  isEmptyDocumentModel,
  serializeArchiveMeta,
} from "../../../../packages/protocol/src/archive.ts";
import type { ArchiveMeta } from "../../../../packages/protocol/src/archive.ts";
import { api, ApiRequestError } from "./api.ts";
import type {
  ArchiveListResponse,
  ArchiveSummary,
  CredentialSummary,
  DocumentResponse,
  SessionSummary,
} from "./api.ts";
import { hangCloth, liftCloth } from "./cloth.ts";
import { CryptoBridge } from "./crypto-bridge.ts";
import { debugHookAllowed } from "./debug-hook.ts";
import { clearAccountDrafts, clearDraft, loadDraft, tabId } from "./drafts.ts";
import {
  forgetAllKeptVaultKeys,
  forgetKeptVaultKey,
  loadKeptVaultKey,
  keepVaultKey,
} from "./device-keep.ts";
import { showCoachMarks } from "./coach.ts";
import type { Editor } from "./editor.ts";
import { errorText } from "./errors.ts";
import { icon } from "./icons.ts";
import type { IconName } from "./icons.ts";
import { BLOB_FALLBACK_MAX_BYTES, classify, fetchDecrypted, uploadFile } from "./media.ts";
import type { MediaRejectedError } from "./media.ts";
import { cancelExit, playExit, replayEnter } from "./motion.ts";
import { runIntro } from "./onboarding.ts";
import { shareApp } from "./share.ts";
import { SerialQueue } from "./serial-queue.ts";
import { SyncEngine, normalizedEqual } from "./sync.ts";
import { forgetMark, hasOpenedSheet, RevisionGuard, RollbackError } from "./revision-guard.ts";
import { ServiceWorkerBridge } from "./service-worker-bridge.ts";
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
import { applyStaticLocale, localeTag, setLocale, t } from "./i18n.ts";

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
  sheetHome: must<HTMLButtonElement>("sheet-home"),
  attachButton: must<HTMLButtonElement>("attach-button"),
  moreButton: must<HTMLButtonElement>("more-button"),
  controls: must<HTMLElement>("controls"),
  fileInput: must<HTMLInputElement>("file-input"),
  syncStatus: must<HTMLElement>("sync-status"),
  attachProgress: must<HTMLElement>("attach-progress"),
  emptyHint: must<HTMLElement>("empty-hint"),
  coach: must<HTMLElement>("coach"),
  dialog: must<HTMLDialogElement>("dialog"),
  dialogClose: must<HTMLButtonElement>("dialog-close"),
  dialogTitle: must<HTMLElement>("dialog-title"),
  dialogBody: must<HTMLElement>("dialog-body"),
  dialogActions: must<HTMLElement>("dialog-actions"),
  archives: must<HTMLElement>("archives"),
  archivesBack: must<HTMLButtonElement>("archives-back"),
  archivesClose: must<HTMLButtonElement>("archives-close"),
  archivesTitle: must<HTMLElement>("archives-title"),
  archivesSubtitle: must<HTMLElement>("archives-subtitle"),
  archivesActions: must<HTMLElement>("archives-actions"),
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

interface AppState {
  unlocked: UnlockedVault | null;
  bridge: CryptoBridge | null;
  editor: Editor | null;
  sync: SyncEngine | null;
  document: DocumentModel;
  documentId: string;
  mainDocumentId?: string;
  sheetId?: string;
  guest?: { share: SheetShare; mode: ShareMode };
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
  editorModule ??= import("./editor.ts").catch((error: unknown) => {
    editorModule = null; // a failed fetch may be retried by the next unlock
    throw error;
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
  hangCloth(elements.gate, elements.gate.hidden && !(elements.app.hidden && elements.linkPreview.hidden));
  elements.gate.classList.remove("is-booting", "is-waiting");
  elements.gateActions.inert = false;
  elements.gateDetails.inert = false;
  elements.app.hidden = true;
  closeLinkPreview();
  elements.gateTitle.textContent = options.title ?? t("メールアドレスなしで、1枚のテキストを。");
  elements.gateBody.textContent =
    options.body ??
    t("パスキーで暗号化された、あなた専用の1枚です。本文と添付は端末で暗号化され、サーバーには暗号文だけが保存されます。");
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
  elements.attachButton.hidden = !!guest;
  elements.moreButton.hidden = !!guest;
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

function toast(message: string, duration = 2600): void {
  cancelExit(elements.toast);
  elements.toast.textContent = message;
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
  /** Menu rows only: leading icon. */
  icon?: IconName;
  /** Menu rows only: draw a divider above this row. */
  separatorBefore?: boolean;
  /** Disables the action button (e.g. menu item unavailable in current state). */
  disabled?: boolean;
  /** Menu rows only: secondary muted explanation below the label. */
  hint?: string;
}

/**
 * Identifies the currently-shown dialog. A `<dialog>` element fires `close`
 * asynchronously, so a stale event from a just-answered dialog must not resolve
 * the next one (the "その他" menu is immediately followed by a confirmation).
 */
let dialogToken = 0;

interface DialogOptions {
  title: string;
  body: HTMLElement | string;
  actions: DialogAction[];
  /** `menu`: a list of rows with a close button (「その他」, §4.6). */
  variant?: "menu";
  /**
   * Still shown if the session is locked while the request is waiting for an
   * earlier dialog. Only for what cannot be asked again: a recovery key that
   * has already replaced the old one on the server.
   */
  survivesLock?: boolean;
}

/** Dialog requests, in the order they were made. */
const dialogQueue = new SerialQueue();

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
  // Last: a request that survives the lock opens as soon as the queue is free.
  dialogQueue.reset();
}

function openDialog(options: DialogOptions): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    /**
     * A `<dialog>` fires `close` asynchronously. When one dialog is answered
     * and another opens immediately after (the "その他" menu followed by a
     * confirmation), that late event would resolve the *new* dialog with the
     * previous answer. Capture the element we opened and ignore any `close`
     * that arrives once a newer dialog has been shown.
     */
    const dialog = elements.dialog;
    const openToken = ++dialogToken;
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
      elements.dialogClose.onclick = null;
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
    };

    const isMenu = options.variant === "menu";
    dialog.classList.toggle("dialog--menu", isMenu);
    elements.dialogTitle.textContent = options.title;
    elements.dialogBody.replaceChildren(
      typeof options.body === "string" ? textParagraph(options.body) : options.body,
    );
    // Assigning (not adding) the handler binds the close button to this
    // dialog's answer only.
    elements.dialogClose.hidden = !isMenu;
    elements.dialogClose.onclick = () => {
      settle("dismissed");
      if (dialog.open) dialog.close();
    };
    // Rebuilding the buttons each time prevents stale listeners from resolving
    // a later dialog with an earlier answer.
    const buttons: Array<{ button: HTMLButtonElement; action: DialogAction }> = [];
    elements.dialogActions.replaceChildren(
      ...options.actions.flatMap((action) => {
        const button = isMenu ? menuItem(action) : document.createElement("button");
        buttons.push({ button, action });
        button.type = "button";
        if (!isMenu) {
          button.className = buttonClass(action);
          button.textContent = action.label;
        }
        if (action.disabled) {
          button.disabled = true;
          button.setAttribute("aria-disabled", "true");
        }
        button.dataset.value = action.value;
        button.addEventListener("click", () => {
          if (action.disabled) return;
          // Resolve directly on the click: relying solely on the <dialog>
          // close event is fragile when the browser suppresses it.
          settle(action.value);
          if (dialog.open) dialog.close();
        });
        if (!isMenu || !action.separatorBefore) return [button];
        const separator = document.createElement("div");
        separator.className = "menu-separator";
        separator.setAttribute("role", "separator");
        return [separator, button];
      }),
    );
    // Opened in the wake of another answer: no input yet (see the constant).
    guardUntil = lastDialogAnswerAt + DIALOG_INPUT_GUARD_MS;
    const guardLeft = guardUntil - performance.now();
    elements.dialogClose.disabled = guardLeft > 0;
    if (guardLeft > 0) {
      for (const entry of buttons) entry.button.disabled = true;
      window.setTimeout(() => {
        // The focus is deliberately not moved to a button: a key that is
        // still held down would press it. Tab reaches the first one.
        for (const entry of buttons) {
          if (!entry.action.disabled) entry.button.disabled = false;
        }
        if (openToken === dialogToken && !settled) elements.dialogClose.disabled = false;
      }, guardLeft);
    }
    dialog.addEventListener("close", onClose);
    releaseOpenDialog = release;
    // Clear any leftover value *before* opening: a `close` event from the
    // previous dialog can arrive after this one is shown, and reading a stale
    // `returnValue` would answer the new dialog with the old answer.
    dialog.returnValue = "";
    if (!dialog.open) dialog.showModal();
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

/** A 「その他」 row: icon + label; irreversible rows use the danger tone. */
function menuItem(action: DialogAction): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = action.tone === "danger" ? "menu-item danger" : "menu-item";
  if (action.icon) button.append(icon(action.icon));
  const textWrap = document.createElement("span");
  textWrap.className = "menu-item-text";
  const label = document.createElement("span");
  label.textContent = action.label;
  textWrap.append(label);
  if (action.hint) {
    const hint = document.createElement("span");
    hint.className = "menu-item-hint";
    hint.textContent = action.hint;
    textWrap.append(hint);
  }
  button.append(textWrap);
  return button;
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
    // Marked now so a stream refresh can find it; the source itself is only
    // assigned when the image comes near the viewport (spec §11.6).
    img.dataset.swMedia = mediaId;
    img.dataset.deferred = "1";
    materializeWhenVisible(container, () => {
      delete img.dataset.deferred;
      void materializeStream(img, mediaId, info);
    });
    return container;
  }

  const tag = info.kind === "video" ? "video" : "audio";
  const player = document.createElement(tag) as HTMLVideoElement | HTMLAudioElement;
  player.controls = true;
  player.preload = "none";
  void materializeStream(player, mediaId, info);
  player.setAttribute("playsinline", "");
  container.append(player);
  return container;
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

async function attachFiles(files: File[], position: number): Promise<void> {
  if (!state.bridge || !state.unlocked || !state.editor || state.switchingSheet || state.guest) return;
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

async function startSession(
  vault: UnlockedVault,
  acceptOlderCopy = false,
  selected?: { sheetId?: string; first: LoadedDocument; guest?: { share: SheetShare; mode: ShareMode } },
): Promise<void> {
  const sheetId = selected?.sheetId;
  const guest = selected?.guest;
  state.sessionGeneration += 1;
  const generation = state.sessionGeneration;
  serviceWorkerBridge?.reset();
  mediaReady = Promise.resolve(false);
  let startedBridge: CryptoBridge | null = null;
  let sessionRevisions!: RevisionGuard;

  try {
    setSyncState("saving", t("読み込み中"));
    const bridge = new CryptoBridge(cryptoWorkerUrl());
    startedBridge = bridge;

    // The document payload carries the real documentId; load it before unlocking
    // the workers so the AAD matches. This must be an unconditional fetch: a
    // 304 from a stale validator would leave us without a payload to decrypt.
    // The session is checked beside it: one round trip instead of two.
    let first = selected?.first ?? (await Promise.all([readDocument(sheetId), api.session()]))[0];
    if (generation !== state.sessionGeneration) { bridge.lock(); return; }
    if (first.data.accountId !== vault.accountId) throw new Error(t("文書を取得できません。"));
    state.documentId = first.data.documentId;
    if (sheetId === undefined && !guest) state.mainDocumentId = first.data.documentId;
    state.sheetId = sheetId;
    state.guest = guest;
    if (window.__txtDebug) window.__txtDebug.step = "session:document-done";

    const key = sheetId !== undefined && !guest
      ? await deriveSheetRoot(vault.vaultKey, vault.accountId, state.documentId, first.data.keyVersion)
      : vault.vaultKey;
    try {
      await bridge.unlock({
        vaultKey: key,
        accountId: vault.accountId,
        documentId: state.documentId,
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
        documentId: state.documentId,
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
    const editorModule = state.editor ? null : await loadEditorModule();

  if (generation !== state.sessionGeneration) { bridge.lock(); return; }
  state.unlocked = vault;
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
      { getMediaInfo: mediaInfo, renderMedia },
    );
    state.editor = editor;
  }
  editor.setEditable(guest?.mode !== "read");
  editor.replaceDocument(document);
  // The editor resolves media metadata through `state.document`; it must hold
  // the freshly decrypted model *before* the editor builds its node views.
  state.document = document;

  const draftSceneId = guest?.mode === "edit" ? `shared:${tabId()}` : undefined;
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
        if (state.sheetId !== undefined) updateSheetControl();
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
          if (state.sheetId !== undefined) updateSheetControl();
          for (const img of elements.editorHost.querySelectorAll<HTMLImageElement>("img[data-sw-media]")) {
            const mediaId = img.dataset.swMedia!;
            const info = mediaInfo(mediaId);
            // A freshly attached image 404s until its reference is saved; retry
            // it now. Images still waiting to scroll into view are left alone.
            if (info && !img.dataset.deferred && img.complete && img.naturalWidth === 0) {
              void materializeStream(img, mediaId, info);
            }
          }
        }
      },
      onConflict: askConflict,
      isSafePoint: () => state.editor?.isSafePoint() ?? true,
    },
    accountId: vault.accountId,
    documentId: state.documentId,
    keyVersion: first.data.keyVersion,
    sheetId,
    share: guest?.share,
    draftSceneId,
    vaultKey: vault.vaultKey,
    // The engine must start from the loaded revision; otherwise the first save
    // races against an unknown base and 412s (spec §10.2).
    baseEtag: first.etag ?? null,
    baseSyncEpoch: first.data.syncEpoch,
    baseRevision: first.data.encryptedRevision,
    revisions: sessionRevisions,
  });
  state.sync = sync;

  // Local draft recovery (§9.6, §10.6): a draft is only meaningful when it
  // holds input the server does not have yet. Committed snapshots are dropped
  // once saved, so anything left here is either unsynced or provisional.
  const draft = guest?.mode === "read" ? null : await loadDraft({
    vaultKey: vault.vaultKey,
    accountId: vault.accountId,
    documentId: state.documentId,
    sceneId: draftSceneId,
    sharedFallback: guest?.mode === "edit",
    keyVersion: vault.keyVersion,
  });
  if (generation !== state.sessionGeneration) return;
  // Any draft whose content differs from the server copy is unsynced input,
  // whether or not a save for it had started when it was written. A draft that
  // equals the server copy is a leftover of a best-effort clear and is dropped
  // without asking.
  let recovered: DocumentModel | null = null;
  let draftAdopted = false;
  if (draft) {
    try {
      recovered = pruneUnreferencedMedia(JSON.parse(draft.documentJson) as DocumentModel);
    } catch {
      recovered = null;
    }
  }
  const draftFromOtherTab = Boolean(draftSceneId && draft && draft.sceneId !== draftSceneId);
  if (draft && recovered && normalizedEqual(recovered, document)) {
    if (!draftFromOtherTab) await clearDraft({ accountId: vault.accountId, documentId: state.documentId, sceneId: draftSceneId });
    if (generation !== state.sessionGeneration) return;
  } else if (draft) {
    // The question must be answered. Leaving it open (Escape, the Back
    // gesture) is neither choice, and going on to the editor would let the
    // next keystroke overwrite the stored draft with the server copy.
    elements.gateFootnote.textContent = ""; // nothing is under way at the gate meanwhile
    let decision = "";
    while (decision !== "accept" && decision !== "discard") {
      decision = await showDialog({
        title: draft.provisional ? t("未確定の入力が残っています") : t("未同期の入力が残っています"),
        body: draftFromOtherTab ? t("別のタブの下書きをこのタブに取り込みますか。") : t("前回の続きがあります。採用しますか。"),
        actions: [
          { label: t("採用する"), value: "accept", primary: true },
          { label: draftFromOtherTab ? t("取り込まない") : t("破棄する"), value: "discard", primary: false },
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
        sync.setBaseFromDraft(draft.baseEtag);
        sync.noteCommittedChange();
        draftAdopted = true;
      } catch {
        toast(t("保存済みの下書きを読み込めませんでした。"));
      }
    } else if (decision === "discard" && !draftFromOtherTab) {
      await clearDraft({
        accountId: vault.accountId,
        documentId: state.documentId,
        sceneId: draftSceneId,
      });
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
  if (selected) (sheetId === undefined && !guest ? elements.moreButton : elements.sheetHome).focus();
  else if (state.pendingImport) void offerImport();
  else editor.focus();
  } catch (error) {
    // A failed start leaves nothing unlocked behind the error gate: not the
    // worker that was handed the VaultKey, and — when the failure came after
    // the session was published — not the session either.
    if (startedBridge && state.bridge === startedBridge) releaseSession();
    startedBridge?.lock();
    if (generation !== state.sessionGeneration) return;
    // A failed start must never present as an empty document.
    if (window.__txtDebug) window.__txtDebug.lastError = `${(error as Error).name}: ${(error as Error).message}`;
    setSyncState("decrypt-failed", t("内容を開けません。データは変更していません。"));
    if (guest) {
      showGuestError();
      return;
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
      body: t("{message}。データは変更していません。", { message: errorText(error).replace(/。$/, "") }),
      actions: [
        ...(sheetId === undefined ? [] : [
          { label: t("復元点から戻す"), onClick: () => void restoreSheet(vault, sheetId) },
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
      share: state.guest?.share,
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
  serviceWorkerBridge?.reset();
  mediaReady = Promise.resolve(false);
  for (const entry of state.attaching.values()) entry.controller.abort();
  state.attaching.clear();
  renderAttachProgress();
  state.sync?.stop();
  state.sync = null;
  state.bridge?.lock();
  state.bridge = null;
  state.unlocked = null;
  state.guest = undefined;
  state.sheetId = undefined;
  updateSheetControl();
  state.pendingImport = null;
  // Nothing typed or shown while unlocked stays in the DOM behind the gate.
  abandonDialogs();
  elements.recoveryInput.value = "";
  for (const url of state.objectUrls.values()) URL.revokeObjectURL(url);
  state.objectUrls.clear();
  state.document = { schemaVersion: 1, blocks: [], media: {} };
  state.editor?.replaceDocument({ schemaVersion: 1, blocks: [{ id: crypto.randomUUID(), type: "text", text: "" }], media: {} });
}

/** Locks the page; `title` says what happened, the words below it how to go on. */
function lockVault(title: string): void {
  if (!state.unlocked) return;
  if (state.editor && !state.editor.isSafePoint()) {
    // Never force-commit marked text on lock; retry shortly instead (§9.6).
    window.setTimeout(() => lockVault(title), 1500);
    return;
  }
  dismissCoach?.();
  state.sessionGeneration += 1;
  // Lock protects what was typed: store the draft now, not a window later.
  // The VaultKey encrypts that draft, so it is wiped only after the write.
  const lockedKey = state.unlocked.vaultKey;
  void (state.sync?.persistDraftNow() ?? Promise.resolve()).finally(() => lockedKey.fill(0));
  releaseSession();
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
function lockVaultForget(): void {
  const accountId = state.unlocked?.accountId;
  if (accountId) {
    void forgetKeptVaultKey(accountId).catch(() => undefined);
  }
  lockVault(t("ロックしました。"));
}

/* ------------------------------------------------------------------ */
/* Flows                                                               */
/* ------------------------------------------------------------------ */

async function unlockFlow(): Promise<void> {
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
      vault = await loginAndUnlock();
    }
    await startSession(vault);
  } catch (error) {
    reportAuthError(error);
  }
}

/** Signs in and opens the sheet: the main one, or the extra one that was open (`sheetId`). */
async function loginFlow(sheetId?: string): Promise<void> {
  waitAtGate(t("パスキーを確認しています……"));
  const again = (): Promise<void> => loginFlow(sheetId);
  let sheet: { sheetId: string; first: LoadedDocument } | undefined;
  try {
    // Always a fresh discoverable-credential login, then unlock with the PRF.
    const vault = await loginAndUnlock();
    if (sheetId !== undefined) sheet = await readOwnSheet(sheetId);
    await startSession(vault, false, sheet);
    // Back to the text, not to the button that leaves the sheet.
    if (sheet && state.sheetId === sheetId && state.unlocked === vault) state.editor?.focus();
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
    if (error instanceof ApiRequestError && error.status === 404) return undefined;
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
  lockVault(t("再ログインが必要です。"));
  await loginFlow(sheetId);
}

async function registerFlow(): Promise<void> {
  waitAtGate(t("パスキーを作成しています……"));
  let created = false;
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
      toast(t("復旧キーの保存を確認できませんでした。設定から再度表示できます。"));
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
    ]);
  } catch (error) {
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
/* Passkeys and sessions (spec §4.6 セキュリティ設定)                  */
/* ------------------------------------------------------------------ */

/**
 * Lists the account's passkeys and signed-in sessions, and lets the owner
 * revoke a passkey (after a step-up) or end another session. The last active
 * passkey cannot be revoked; the server enforces that too.
 */
async function manageSecurity(): Promise<void> {
  const generation = state.sessionGeneration;
  let credentials: CredentialSummary[];
  let sessions: SessionSummary[];
  try {
    const lists = await prepareOnce("security", () => Promise.all([api.credentials(), api.sessions()]));
    if (!lists) return;
    // Locked while the lists were loading: the screen belonged to that
    // session and does not open over the gate, or in the next session.
    if (generation !== state.sessionGeneration || !state.unlocked) return;
    const [credentialList, sessionList] = lists.value;
    credentials = credentialList.credentials.filter((entry) => entry.status === "active");
    sessions = sessionList.sessions;
  } catch (error) {
    toast(errorText(error));
    return;
  }
  const day = (value: number): string => new Date(value).toLocaleDateString(localeTag());
  const currentCredential = state.unlocked?.credentialId ?? "";
  const passkeyName = (entry: CredentialSummary, index: number): string =>
    t("パスキー{number}（{date} 登録）", { number: String(index + 1), date: day(entry.createdAt) });
  const sessionName = (entry: SessionSummary): string =>
    entry.isCurrent
      ? t("このブラウザー（{date} 開始）", { date: day(entry.createdAt) })
      : t("別のセッション（{date} 開始）", { date: day(entry.createdAt) });

  const body = document.createElement("div");
  body.append(textParagraph(t("パスキー"), "recovery-lead"));
  credentials.forEach((entry, index) => {
    const used = entry.credentialId === currentCredential ? t("（いま使用中）") : "";
    body.append(textParagraph(`${passkeyName(entry, index)}${used}`));
  });
  body.append(textParagraph(t("セッション"), "recovery-lead"));
  for (const entry of sessions) body.append(textParagraph(sessionName(entry)));

  const others = sessions.filter((entry) => !entry.isCurrent);
  const decision = await showDialog({
    title: t("パスキーとセッション"),
    body,
    actions: [
      // With a single passkey there is nothing that may be revoked.
      ...(credentials.length > 1
        ? credentials.map((entry, index) => ({
            label: t("失効: {name}", { name: passkeyName(entry, index) }),
            value: `revoke:${entry.credentialId}`,
            tone: "danger" as const,
          }))
        : []),
      ...others.map((entry) => ({
        label: t("終了: {name}", { name: sessionName(entry) }),
        value: `end:${entry.sid}`,
        primary: false,
      })),
      { label: t("閉じる"), value: "close", primary: false },
    ],
  });
  if (!state.unlocked) return;

  if (decision.startsWith("revoke:")) {
    const credentialId = decision.slice("revoke:".length);
    const confirmed = await showDialog({
      title: t("パスキーを失効しますか"),
      body: t("このパスキーでは今後開けなくなります。ほかのパスキーと復旧キーは変わりません。"),
      actions: [
        { label: t("失効する"), value: "confirm", tone: "danger" },
        { label: t("やめる"), value: "cancel", primary: false },
      ],
    });
    if (confirmed !== "confirm") return;
    try {
      // Revocation is a sensitive operation (spec §5.4).
      await performStepUp();
      await api.revokeCredential(credentialId);
      toast(t("パスキーを失効しました。"));
    } catch (error) {
      toast(errorText(error));
    }
    return;
  }
  if (decision.startsWith("end:")) {
    try {
      await api.revokeSession(decision.slice("end:".length));
      toast(t("セッションを終了しました。"));
    } catch (error) {
      toast(errorText(error));
    }
  }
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
  elements.archivesClose.hidden = false;
  elements.archivesTitle.textContent = "";
  elements.archivesSubtitle.textContent = "";
  elements.archivesSubtitle.hidden = true;
  elements.archivesActions.replaceChildren();
  elements.archivesBody.replaceChildren();
  elements.archivesFooter.replaceChildren();
  elements.archivesFooter.hidden = true;
  elements.app.inert = false;
  if (options.restoreFocus !== false && state.unlocked) {
    state.editor?.focus();
  }
}

async function archiveAndResetFlow(): Promise<void> {
  if (archivingInFlight) return;
  if (!state.unlocked || !state.bridge || !state.editor || !state.sync) return;
  if (state.attaching.size > 0) {
    toast(t("添付のアップロード中は実行できません"));
    return;
  }
  if (!state.editor.isSafePoint()) {
    toast(t("文字入力を確定してからやり直してください。"));
    return;
  }
  const previewDoc = pruneUnreferencedMedia(state.editor.toDocumentModel(state.document.media));
  if (isEmptyDocumentModel(previewDoc)) {
    toast(t("空のシートは保管できません"));
    return;
  }

  const confirmed = await showDialog({
    title: t("いまの1枚を保管して白紙にしますか"),
    body: t("いまの1枚を読み取り専用のバックアップとして保管し、新しい白紙にします。"),
    actions: [
      { label: t("保管して白紙にする"), value: "confirm", primary: true },
      { label: t("やめる"), value: "cancel", primary: false },
    ],
  });
  if (confirmed !== "confirm") return;

  const generation = state.sessionGeneration;
  if (archivingInFlight) return;
  if (!state.unlocked || !state.bridge || !state.editor || !state.sync) return;
  if (state.attaching.size > 0) {
    toast(t("添付のアップロード中は実行できません"));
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
        throw new Error(t("本文が上限（1MiB）を超えているため保存できません。内容は端末に保持しています。"));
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
      state.editor.focus();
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
  elements.archivesClose.hidden = false;
  elements.archivesTitle.textContent = t("過去のバックアップ");
  elements.archivesSubtitle.hidden = true;
  elements.archivesActions.replaceChildren();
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
          parts.push(t("添付 {count}件", { count: String(entry.meta.mediaCount) }));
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
  elements.archivesClose.hidden = true;
  elements.archivesTitle.textContent = t("過去のバックアップ（読み取り専用）");
  elements.archivesSubtitle.textContent = formatArchiveDate(meta?.archivedAt ?? summary.createdAt);
  elements.archivesSubtitle.hidden = false;
  elements.archivesActions.replaceChildren();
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
    copyButton.className = "button secondary compact";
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
    deleteButton.className = "button danger compact";
    setToolButton(deleteButton, t("削除"), "trash");
    deleteButton.addEventListener("click", () => {
      void deleteArchiveFromDetail(summary.archiveId);
    });

    elements.archivesActions.replaceChildren(copyButton, deleteButton);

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

async function deleteArchiveFromDetail(archiveId: string): Promise<void> {
  const generation = state.sessionGeneration;
  const confirmed = await showDialog({
    title: t("このバックアップを削除しますか"),
    body: t("削除すると元に戻せません。このバックアップだけで使われている添付も削除対象になります。"),
    actions: [
      { label: t("削除する"), value: "confirm", tone: "danger" },
      { label: t("やめる"), value: "cancel", primary: false },
    ],
  });
  if (confirmed !== "confirm" || generation !== state.sessionGeneration || !state.unlocked) return;
  try {
    await api.deleteArchive(archiveId);
    if (generation !== state.sessionGeneration || !state.unlocked) return;
    if (cachedArchiveCount !== null && cachedArchiveCount > 0) cachedArchiveCount -= 1;
    toast(t("バックアップを削除しました。"));
    await openArchivesOverlay();
  } catch (error) {
    if (generation !== state.sessionGeneration) return;
    toast(errorText(error));
  }
}

/* ------------------------------------------------------------------ */
/* "その他" menu (spec §4.6)                                           */
/* ------------------------------------------------------------------ */

/** Actions that are still preparing the dialog they will show. */
const preparing = new Set<string>();

/**
 * Resolves once no recovery-key rotation is still on its way to the dialog
 * queue: every rotation that was started has either failed or has asked for
 * the dialog that shows its new key. (Whether that dialog has been answered
 * is `dialogQueue.whenIdle()`'s business.)
 */
let rotationsAnnounced: Promise<unknown> = Promise.resolve();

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

function updateSheetControl(): void {
  const { sheetHome } = elements;
  const { guest, sheetId, editor } = state;
  sheetHome.hidden = sheetId === undefined && !guest;
  if (guest) {
    const label = guest.mode === "read" ? t("閲覧専用 · 閉じる") : t("共同編集 · 閉じる");
    sheetHome.textContent = label;
    sheetHome.setAttribute("aria-label", label);
  } else if (sheetId !== undefined && editor) {
    const heading = sheetHeading(editor.toDocumentModel(state.document.media));
    const name = document.createElement("span");
    name.className = "sheet-home-name";
    name.textContent = heading;
    sheetHome.replaceChildren(t("‹ メイン"), name);
    sheetHome.setAttribute("aria-label", t("{sheet}を編集中。メインに戻る", { sheet: heading }));
  } else {
    sheetHome.replaceChildren();
    sheetHome.removeAttribute("aria-label");
  }
}

function sheetHeading(model: DocumentModel): string {
  return buildArchiveMeta(model, 0).preview
    || (Object.keys(model.media).length > 0 ? t("添付") : t("白紙のシート"));
}

async function readSheetHeading(id: string, vault: UnlockedVault): Promise<string> {
  const { data } = await readDocument(id);
  if (data.accountId !== vault.accountId || state.unlocked !== vault) throw new Error("session changed");
  const bridge = new CryptoBridge(cryptoWorkerUrl());
  try {
    const root = await deriveSheetRoot(vault.vaultKey, vault.accountId, id, data.keyVersion);
    try {
      await bridge.unlock({ vaultKey: root, accountId: vault.accountId, documentId: id, keyVersion: data.keyVersion });
    } finally {
      root.fill(0);
    }
    return sheetHeading(await bridge.decryptDocument(data));
  } finally {
    bridge.lock();
  }
}

async function createSheet(vault: UnlockedVault, model: DocumentModel): Promise<string> {
  const id = crypto.randomUUID();
  const mutationId = crypto.randomUUID();
  const bridge = new CryptoBridge(cryptoWorkerUrl());
  const keyVersion = vault.keyVersion;
  try {
    const root = await deriveSheetRoot(vault.vaultKey, vault.accountId, id, keyVersion);
    try {
      await bridge.unlock({ vaultKey: root, accountId: vault.accountId, documentId: id, keyVersion });
    } finally {
      root.fill(0);
    }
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


async function switchSheet(target: string | undefined | DocumentModel): Promise<void> {
  const { unlocked: vault, sync, editor, sessionGeneration: generation } = state;
  if (!vault || !sync || !editor || state.switchingSheet) return;
  if (!editor.isSafePoint()) {
    toast(t("文字入力を確定してからやり直してください。"));
    return;
  }
  if (state.attaching.size > 0) {
    toast(t("添付のアップロード中は実行できません"));
    return;
  }
  state.switchingSheet = true;
  elements.app.inert = true;
  try {
    if (!await sync.saveBeforeSwitch()) {
      toast(t("切り替える前に、このシートの同期を完了してください。"));
      return;
    }
    if (generation !== state.sessionGeneration) return;
    const sheetId = typeof target === "object" ? await createSheet(vault, target) : target;
    if (target === state.pendingImport) state.pendingImport = null;
    if (generation !== state.sessionGeneration) return;
    const first = await readDocument(sheetId);
    if (generation !== state.sessionGeneration) return;
    releaseSession();
    elements.app.inert = true;
    await startSession(vault, false, { sheetId, first });
  } catch (error) {
    toast(error instanceof ApiRequestError && error.code === "SHEET_LIMIT"
      ? t("追加シートが上限に達しています。非表示のシートも上限に含まれます。")
      : t("シートを開けませんでした。"));
  } finally {
    state.switchingSheet = false;
    elements.app.inert = false;
    if (state.unlocked) {
      (state.sheetId === undefined ? elements.moreButton : elements.sheetHome).focus();
    }
  }
}

async function showSheets(organizing: boolean | "restore" = false): Promise<void> {
  const vault = state.unlocked;
  const generation = state.sessionGeneration;
  if (!vault) return;
  try {
    const prepared = await prepareOnce("sheets", async () => {
      const list = await api.sheets();
      const rows = await Promise.all(list.sheets.map(async ({ id, hidden, hasRecovery }, index) => ({
        id,
        hidden,
        hasRecovery,
        heading: await readSheetHeading(id, vault).catch(() => t("追加シート {number}", { number: String(index + 1) })),
      })));
      return { rows, limit: list.limit };
    });
    if (!prepared || generation !== state.sessionGeneration) return;
    const { rows, limit } = prepared.value;
    const actions: DialogAction[] = organizing === "restore"
      ? rows.filter(({ hasRecovery }) => hasRecovery).map(({ id, heading }) => ({ label: heading, value: id }))
      : organizing
      ? rows.map(({ id, hidden, heading }) => ({
        label: hidden ? t("再表示 · {sheet}", { sheet: heading }) : t("非表示 · {sheet}", { sheet: heading }),
        value: id,
      }))
      : [
        { label: t("メイン"), value: "sheet-open:main", hint: state.sheetId === undefined ? t("編集中") : undefined },
        ...rows.filter(({ hidden, id }) => !hidden || id === state.sheetId).map(({ id, heading }) => ({
          label: heading, value: `sheet-open:${id}`, hint: id === state.sheetId ? t("編集中") : undefined,
        })),
        { label: t("白紙のシートを追加"), value: "create", disabled: rows.length >= limit,
          hint: rows.length >= limit ? t("追加シートが上限に達しています。非表示のシートも上限に含まれます。") : undefined, separatorBefore: true },
        ...(rows.length > 0 ? [{ label: t("シートを整理"), value: "organize" }] : []),
        ...(rows.some(({ hasRecovery }) => hasRecovery) ? [{ label: t("復元点から戻す"), value: "restore" }] : []),
      ];
    const decision = await showDialog({
      title: organizing === "restore" ? t("復元するシートを選ぶ") : organizing ? t("シートを整理") : t("シート"),
      body: organizing === "restore" ? "" : organizing
        ? t("非表示にしたシートは、ここから再表示できます。")
        : t("追加 {count} / {limit} 枚 · 非表示 {hidden} 枚", {
          count: String(rows.length),
          limit: String(limit),
          hidden: String(rows.filter(({ hidden }) => hidden).length),
        }),
      actions,
      variant: "menu",
    });
    if (generation !== state.sessionGeneration) return;
    if (organizing === "restore") {
      if (rows.some(({ id, hasRecovery }) => hasRecovery && id === decision)) await restoreSheet(vault, decision);
    } else if (organizing) {
      const entry = rows.find(({ id }) => id === decision);
      if (entry) {
        await api.setSheetHidden(entry.id, !entry.hidden);
        if (generation === state.sessionGeneration) await showSheets(true);
      }
    } else if (decision === "create") {
      await switchSheet(createEmptyDocument());
    } else if (decision === "restore") {
      await showSheets("restore");
    } else if (decision === "organize") {
      await showSheets(true);
    } else if (decision.startsWith("sheet-open:")) {
      const id = decision.slice("sheet-open:".length);
      const target = id === "main" ? undefined : id;
      if (target !== state.sheetId) await switchSheet(target);
    }
  } catch {
    if (generation === state.sessionGeneration) toast(t("シートを開けませんでした。"));
  }
}

elements.sheetHome.addEventListener("click", () => {
  if (state.guest) {
    if (!state.editor?.isSafePoint()) {
      toast(t("文字入力を確定してからやり直してください。"));
      return;
    }
    void state.sync?.persistDraftNow().finally(() => window.location.assign("/"));
  } else {
    void switchSheet(undefined);
  }
});

async function showMoreMenu(): Promise<void> {
  const generation = state.sessionGeneration;
  const accountId = state.unlocked?.accountId;
  // Never block opening the menu (including Lock / End session) on network I/O.
  const prepared = await prepareOnce("menu", async () =>
    (accountId ? loadKeptVaultKey(accountId).catch(() => null) : null),
  );
  if (!prepared) return;
  // Locked in the meantime: the menu belonged to that session.
  if (generation !== state.sessionGeneration) return;
  const kept = prepared.value;
  const currentDoc = pruneUnreferencedMedia(
    state.editor?.toDocumentModel(state.document.media) ?? state.document,
  );
  const archiveDisabledReason =
    state.attaching.size > 0
      ? t("添付のアップロード中は実行できません")
      : isEmptyDocumentModel(currentDoc)
        ? t("空のシートは保管できません")
        : undefined;
  const formatPastBackupsLabel = (count: number): string =>
    count > 0
      ? t("過去のバックアップ（{count}件）", { count: String(count) })
      : t("過去のバックアップ");
  const initialCount = cachedArchiveCount ?? 0;

  let prefetchedArchives: ArchiveListResponse | null = null;
  let menuOpen = true;
  if (state.sheetId === undefined && typeof api.archives === "function") {
    void api
      .archives()
      .then((list) => {
        if (generation !== state.sessionGeneration) return;
        prefetchedArchives = list;
        cachedArchiveCount = list.archives.length;
        if (!menuOpen) return;
        const button = elements.dialogActions.querySelector<HTMLButtonElement>(
          'button[data-value="past-backups"]',
        );
        const labelNode = button?.querySelector(".menu-item-text > span");
        if (labelNode) labelNode.textContent = formatPastBackupsLabel(list.archives.length);
      })
      .catch(() => undefined);
  }

  const keepLabel = kept ? t("この端末の保持を解除") : t("この端末に保持（30日）");
  const decision = await showDialog({
    title: t("その他"),
    body: kept
      ? t("この端末ではパスキーなしで開けます（{date} まで）。", { date: new Date(kept.expiresAt).toLocaleDateString(localeTag()) })
      : "",
    variant: "menu",
    actions: [
      { label: t("シート"), value: "sheets" },
      ...(state.sheetId ? [{ label: t("このシートを共有"), value: "share-sheet" }] : []),
      ...(state.pendingImport ? [{ label: t("追加シートとして取り込む"), value: "import-sheet" }] : []),
      ...(state.sheetId === undefined ? [{
        label: t("いまの1枚を保管して白紙にする"),
        value: "archive-reset",
        icon: "archive" as const,
        disabled: archiveDisabledReason !== undefined,
        hint: archiveDisabledReason,
      },
      { label: formatPastBackupsLabel(initialCount), value: "past-backups", icon: "history" as const }] : []),
      { label: keepLabel, value: kept ? "forget-device" : "keep-device", icon: "device" },
      { label: t("今すぐロック"), value: "lock-now", icon: "lock" },
      { label: t("パスキーを追加"), value: "add-passkey", icon: "key" },
      { label: t("復旧キーを更新"), value: "rotate-recovery", icon: "refresh" },
      { label: t("パスキーとセッション"), value: "security", icon: "device" },
      { label: t("使い方"), value: "help", icon: "help" },
      { label: t("言語"), value: "language" },
      // Shares the app's URL only — never the sheet (spec §4.6).
      { label: t("txt を紹介する"), value: "share", icon: "share" },
      // Session and account actions sit apart; deletion is marked by tone and
      // icon, not by colour alone (spec §4.1, §4.6).
      { label: t("セッションを終了"), value: "end-session", icon: "logout", separatorBefore: true },
      { label: t("アカウントを削除"), value: "delete-account", icon: "trash", tone: "danger" },
    ],
  });
  menuOpen = false;
  if (!state.unlocked) return;
  switch (decision) {
    case "share-sheet":
      await manageSheetShare();
      break;
    case "import-sheet":
      await offerImport();
      break;
    case "sheets":
      await showSheets();
      break;
    case "archive-reset":
      await archiveAndResetFlow();
      break;
    case "past-backups":
      await openArchivesOverlay(prefetchedArchives);
      break;
    case "help":
      await runIntro("replay", { behind: [elements.app] });
      state.editor?.focus();
      break;
    case "language": {
      const choice = await showDialog({
        title: t("言語"),
        body: t("表示言語を選んでください。"),
        actions: [
          { label: "日本語", value: "ja" },
          { label: "English", value: "en", primary: false },
          { label: t("閉じる"), value: "close", primary: false },
        ],
      });
      if (choice === "ja" || choice === "en") setLocale(choice);
      break;
    }
    case "share":
      try {
        const outcome = await shareApp({ navigator, origin: window.location.origin });
        if (outcome === "copied") toast(t("リンクをコピーしました。"));
      } catch {
        toast(t("共有できませんでした。アドレスバーのURLを共有してください。"));
      }
      break;
    case "keep-device": {
      if (!state.mainDocumentId) break;
      try {
        const expiresAt = await keepVaultKey({
          accountId: state.unlocked.accountId,
          documentId: state.mainDocumentId,
          keyVersion: state.unlocked.keyVersion,
          vaultKey: state.unlocked.vaultKey,
        });
        toast(
          t("この端末に保持しました（{date} まで）。", { date: new Date(expiresAt).toLocaleDateString(localeTag()) }),
        );
      } catch (error) {
        toast(t("保持できませんでした: {message}", { message: errorText(error) }));
      }
      break;
    }
    case "forget-device":
      try {
        await forgetKeptVaultKey(state.unlocked.accountId);
        toast(t("この端末の保持を解除しました。次回はパスキーが必要です。"));
      } catch (error) {
        toast(errorText(error));
      }
      break;
    case "lock-now":
      lockVaultForget();
      break;
    case "add-passkey":
      try {
        await addPasskey({
          vaultKey: state.unlocked.vaultKey,
          accountId: state.unlocked.accountId,
          keyVersion: state.unlocked.keyVersion,
        });
        toast(t("パスキーを追加しました。"));
      } catch (error) {
        toast(errorText(error));
      }
      break;
    case "rotate-recovery": {
      let announce!: () => void;
      const announced = new Promise<void>((resolve) => { announce = resolve; });
      rotationsAnnounced = Promise.all([rotationsAnnounced, announced]);
      try {
        const unlocked = state.unlocked;
        const rotated = await prepareOnce("rotate-recovery", () => rotateRecoveryKey({
          vaultKey: unlocked.vaultKey,
          accountId: unlocked.accountId,
        }));
        if (rotated) {
          // The old key no longer works: this one must reach the user even
          // if the page is locked while the dialog waits its turn.
          const confirmed = confirmRecoveryKey(rotated.value, { survivesLock: true });
          announce(); // its dialog is in the queue now
          await confirmed;
        }
      } catch (error) {
        toast(errorText(error));
      } finally {
        announce();
      }
      break;
    }
    case "security":
      await manageSecurity();
      break;
    case "end-session": {
      // The device forgets the key before anything that takes time: a page
      // closed in the middle must not open again without the passkey (spec §6.4).
      const { accountId } = state.unlocked;
      await forgetKeptVaultKey(accountId).catch(() => undefined);
      // Dialogs still due are shown and answered first — above all a recovery
      // key that has already replaced the old one, or is about to (a rotation
      // whose request is still on its way). The reload below would take it
      // off the screen before anyone has seen it.
      await rotationsAnnounced;
      await dialogQueue.whenIdle();
      // What is not synced yet is sent while the session still works. What
      // cannot be sent stays here encrypted, for its owner to take up after the
      // next sign-in (spec §6.4); the sync engine drops the draft of a save
      // that went through.
      await Promise.race([
        state.sync?.saveBeforeSwitch(),
        new Promise((resolve) => window.setTimeout(resolve, 4000)),
      ]);
      await dialogQueue.whenIdle();
      if (!(await state.sync?.persistDraftNow() ?? true)) {
        // Neither sent nor stored: the only copy is on this screen, and it
        // stays there. The device has forgotten the key all the same.
        toast(t("操作を完了できませんでした。"));
        break;
      }
      await api.endSession().catch(() => undefined);
      await forgetKeptVaultKey(accountId).catch(() => undefined); // kept again in the meantime
      state.sessionGeneration += 1;
      serviceWorkerBridge?.reset();
      mediaReady = Promise.resolve(false);
      state.unlocked = null;
      state.bridge?.lock();
      state.bridge = null;
      window.location.reload();
      break;
    }
    case "delete-account": {
      const confirmed = await showDialog({
        title: t("アカウントを削除しますか"),
        body: t("本文・添付・鍵が削除され、元に戻せません。"),
        actions: [
          { label: t("削除する"), value: "confirm", tone: "danger" },
          { label: t("やめる"), value: "cancel", primary: false },
        ],
      });
      if (confirmed === "confirm") {
        try {
          // Deletion is a sensitive operation: the server requires a step-up
          // re-authentication within 5 minutes (spec §5.4). Perform it here so
          // the user is not left with a 403 they cannot resolve.
          await performStepUp();
          // Every sheet's mark has to go with the account (spec §10.4): without
          // the list nothing is deleted yet.
          const { sheets } = await api.sheets();
          await api.deleteAccount(crypto.randomUUID());
          await clearAccountDrafts(state.unlocked.accountId);
          await forgetAllKeptVaultKeys().catch(() => undefined);
          for (const id of [state.mainDocumentId, ...sheets.map((sheet) => sheet.id)]) {
            if (id) forgetMark(id, markStorage());
          }
          state.sessionGeneration += 1;
          serviceWorkerBridge?.reset();
          mediaReady = Promise.resolve(false);
          window.location.reload();
        } catch (error) {
          toast(errorText(error));
        }
      }
      break;
    }
  }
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
  void attachFiles(files, position);
});

elements.moreButton.addEventListener("click", () => {
  void showMoreMenu();
});

elements.archivesClose.addEventListener("click", () => {
  closeArchivesOverlay();
});

elements.archivesBack.addEventListener("click", () => {
  if (archiveViewMode === "detail") {
    void openArchivesOverlay();
  } else {
    closeArchivesOverlay();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || archiveViewMode === "closed" || elements.dialog.open) return;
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
        } catch {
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
  if (!state.pendingImport || !state.unlocked || state.guest) return;
  const decision = await showDialog({
    title: t("追加シートとして取り込む"),
    body: textParagraph(extractPlainText(state.pendingImport), "link-preview-text"),
    actions: [
      { label: t("やめる"), value: "cancel" },
      { label: t("取り込む"), value: "import", primary: true },
    ],
  });
  if (decision === "import" && state.pendingImport) await switchSheet(state.pendingImport);
  else if (decision === "cancel") state.pendingImport = null;
}

function showGuestError(): void {
  showGate({
    title: t("共有シートを開けませんでした。"),
    body: t("リンクが有効か、通信と端末の時刻を確認してください。"),
    actions: [{ label: t("もう一度試す"), onClick: () => window.location.reload() },
      { label: t("閉じる"), primary: false, onClick: () => window.location.assign("/") }],
    error: true,
  });
}

async function bootLinkOrApp(): Promise<void> {
  const hash = window.location.hash;
  if (hash.startsWith("#share-v1=")) {
    try {
      const { share, root } = await openShareURL(hash);
      const first = await readDocument(undefined, share);
      const mode = first.data.shareMode;
      if (mode !== "read" && mode !== "edit") throw new Error("invalid share mode");
      await startSession({
        accountId: first.data.accountId,
        vaultKey: root,
        keyVersion: first.data.keyVersion,
        credentialId: "",
      }, false, { first, guest: { share, mode } });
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
    const text = (await openSheetLink(hash)).replace(/\r\n?/g, "\n");
    const model: DocumentModel = { schemaVersion: 1, blocks: [{ id: crypto.randomUUID(), type: "text", text }], media: {} };
    elements.linkText.textContent = text;
    elements.linkPreview.hidden = false;
    liftCloth(elements.gate);
    elements.linkPreview.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
    elements.linkImport.addEventListener("click", () => {
      state.pendingImport = model;
      history.replaceState(null, "", "/");
      // The note stays in sight until there is something to show in its place.
      elements.linkImport.disabled = true;
      void boot();
    }, { once: true });
  } catch {
    showGuestError();
  }
}

async function restoreSheet(vault: UnlockedVault, sheetId: string): Promise<void> {
  const generation = state.sessionGeneration;
  const sync = state.sync;
  // Preserve any edits in the current sheet before performing a replacement.
  if (state.switchingSheet || state.attaching.size > 0 || (state.editor && !state.editor.isSafePoint())) return;
  state.switchingSheet = true;
  elements.app.inert = true;
  const bridge = new CryptoBridge(cryptoWorkerUrl());
  try {
    if (sync && !await sync.saveBeforeSwitch()) {
      toast(t("切り替える前に、このシートの同期を完了してください。"));
      return;
    }
    if (generation !== state.sessionGeneration) return;
    const { document: checkpoint, currentEtag, nextRevision } = await api.sheetRecovery(sheetId);
    if (checkpoint.documentId !== sheetId || checkpoint.accountId !== vault.accountId
        || generation !== state.sessionGeneration) return;
    const root = await deriveSheetRoot(vault.vaultKey, vault.accountId, sheetId, checkpoint.keyVersion);
    try {
      await bridge.unlock({ vaultKey: root, accountId: vault.accountId, documentId: sheetId, keyVersion: checkpoint.keyVersion });
    } finally {
      root.fill(0);
    }
    const recovered = await bridge.decryptDocument(checkpoint);
    if (generation !== state.sessionGeneration) return;
    const body = document.createElement("div");
    body.append(textParagraph(t("現在の内容を復元点に置き換え、このシートの共有リンクを失効します。")));
    body.append(textParagraph(t("保存日時 {date} · 添付 {count} 件", {
      date: new Date(checkpoint.updatedAt).toLocaleString(localeTag()),
      count: String(referencedMediaIds(recovered).length),
    })));
    body.append(textParagraph(extractPlainText(recovered), "link-preview-text"));
    const decision = await showDialog({
      title: t("復元点から戻す"),
      body,
      actions: [{ label: t("やめる"), value: "cancel" }, { label: t("この内容に戻す"), value: "restore", tone: "danger" }],
    });
    if (decision !== "restore" || generation !== state.sessionGeneration) return;
    const mutationId = crypto.randomUUID();
    const fields = { mutationId, encryptedRevision: nextRevision, formatVersion: checkpoint.formatVersion, keyVersion: checkpoint.keyVersion };
    const encrypted = await bridge.encryptDocument({ ...fields, document: recovered, documentJson: serializeDocument(recovered) });
    if (generation !== state.sessionGeneration) return;
    await api.restoreSheet(sheetId, currentEtag, checkpoint.mutationId, {
      ...fields, ...encrypted, referencedMediaIds: referencedMediaIds(recovered),
    });
    if (generation !== state.sessionGeneration) return;
    const first = await readDocument(sheetId);
    if (generation !== state.sessionGeneration) return;
    releaseSession();
    elements.app.inert = true;
    await startSession(vault, false, { sheetId, first });
  } catch {
    toast(t("シートを復元できませんでした。"));
  } finally {
    bridge.lock();
    state.switchingSheet = false;
    elements.app.inert = false;
    if (state.unlocked) (state.sheetId === undefined ? elements.moreButton : elements.sheetHome).focus();
  }
}

async function manageSheetShare(): Promise<void> {
  const { sheetId, unlocked: vault, sessionGeneration: generation } = state;
  if (!sheetId || !vault || state.guest) return;
  try {
    const { modes } = await api.listShareModes(sheetId);
    if (generation !== state.sessionGeneration) return;
    const decision = await showDialog({
      title: t("このシートを共有"),
      body: t("リンクを持つ人は、このシートを開けます。共同編集用リンクを作ると現在の内容を復元点に保存します。"),
      variant: "menu",
      actions: [
        { label: t("閲覧用リンクを作成"), value: "read", hint: modes.includes("read") ? t("以前のリンクは失効します。") : undefined },
        { label: t("共同編集用リンクを作成"), value: "edit", hint: modes.includes("edit") ? t("以前のリンクは失効します。") : undefined },
        ...(modes.includes("read") ? [{ label: t("閲覧用リンクを失効"), value: "revoke-read" }] : []),
        ...(modes.includes("edit") ? [{ label: t("共同編集用リンクを失効"), value: "revoke-edit" }] : []),
      ],
    });
    if (generation !== state.sessionGeneration) return;
    if (decision === "revoke-read" || decision === "revoke-edit") {
      await api.revokeShare(sheetId, decision === "revoke-read" ? "read" : "edit");
      if (generation === state.sessionGeneration) toast(t("リンクを失効しました。"));
      return;
    }
    if (decision !== "read" && decision !== "edit") return;
    const root = await deriveSheetRoot(vault.vaultKey, vault.accountId, sheetId, vault.keyVersion);
    let link: Awaited<ReturnType<typeof prepareShareURL>>;
    try {
      link = await prepareShareURL(window.location.origin, root);
    } finally {
      root.fill(0);
    }
    if (generation !== state.sessionGeneration) return;
    let etag: string | undefined;
    if (decision === "edit") {
      if (!state.sync || !await state.sync.saveBeforeSwitch() || generation !== state.sessionGeneration) return;
      const current = await readDocument(sheetId);
      if (generation !== state.sessionGeneration || !state.bridge || current.data.accountId !== vault.accountId) return;
      const confirmed = await state.bridge.decryptDocument(current.data);
      if (referencedMediaIds(confirmed).join(",") !== current.data.referencedMediaIds.join(",")) {
        throw new Error("sheet attachment references did not match");
      }
      etag = current.etag;
      if (!etag) throw new Error("missing sheet validator");
    }
    if (generation !== state.sessionGeneration) return;
    await api.publishShare(sheetId, decision, { id: link.id, publicKey: link.publicKey }, etag);
    if (generation !== state.sessionGeneration) return;
    const field = document.createElement("input");
    field.className = "sheet-link-field";
    field.type = "text";
    field.readOnly = true;
    field.value = link.url;
    field.setAttribute("aria-label", t("共有リンク"));
    const copy = await showDialog({
      title: decision === "read" ? t("閲覧用リンク") : t("共同編集用リンク"),
      body: field,
      actions: [{ label: t("閉じる"), value: "cancel" }, { label: t("コピー"), value: "copy", primary: true }],
    });
    if (copy === "copy" && generation === state.sessionGeneration) {
      await navigator.clipboard.writeText(link.url);
      toast(t("リンクをコピーしました。"));
    }
  } catch {
    if (generation === state.sessionGeneration) toast(t("共有リンクの操作を完了できませんでした。"));
  }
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
