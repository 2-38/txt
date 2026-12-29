/**
 * Editor adapter (spec §9.2, §9.3, §9.4, §8.1).
 *
 * Restricted ProseMirror schema: an empty mark set, `text` blocks and
 * indivisible `media` blocks. Text blocks hold `text*` and treat whitespace/LF
 * literally. Enter/Shift+Enter both produce LF and never create headings or
 * lists.
 *
 * IME safety (mandatory):
 * - EditorView is kept for the lifetime of the editing surface; no per-input
 *   EditorState/EditorView recreation and no wholesale re-import from JSON.
 * - The engine's DOM is never touched via innerHTML/replaceChildren.
 * - Composition state is observed via multiple signals (composition events,
 *   InputEvent.isComposing, KeyboardEvent.isComposing, view.composing).
 * - `compositionend` is not treated as an insertion command: the committed
 *   result is read from the engine's latest model after settling.
 */

import { Schema } from "prosemirror-model";
import type { Node as PMNode } from "prosemirror-model";
import { EditorState, Plugin, Selection, TextSelection } from "prosemirror-state";
import type { Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { keymap } from "prosemirror-keymap";
import { baseKeymap } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";

import { newId, SCHEMA_VERSION } from "../../../../packages/protocol/src/document.ts";
import type { Block, DocumentModel, MediaInfo } from "../../../../packages/protocol/src/document.ts";
import { formatMediaPlaceholder } from "../../../../packages/protocol/src/archive.ts";
import { insertMediaAtCaret, insertMediaBlock } from "./document-blocks.ts";
import { t } from "./i18n.ts";

export const MEDIA_NODE = "media";

const SURFACE_ATTRIBUTES = {
  // Keep the editing surface free of spellcheck/autocorrect rewriting:
  // those are app-controllable automatic replacements (spec §9.4).
  spellcheck: "false",
  writingsuggestions: "false",
  autocorrect: "off",
  autocapitalize: "off",
  translate: "no",
  class: "txt-editor-surface",
  role: "textbox",
  "aria-multiline": "true",
};

/**
 * Restricted schema (spec §9.2): an empty mark set, `block` paragraphs and
 * indivisible `media` blocks.
 *
 * The inline node MUST be named `text` (ProseMirror reserves it); the block
 * node is therefore `paragraph` even though the wire model calls it a "text
 * block". Enter/Shift+Enter insert LF inside the paragraph instead of splitting
 * blocks.
 */
export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    // The inline text node MUST be declared as `text` (ProseMirror reserves the
    // name). It carries no marks in this app.
    text: { inline: true, group: "inline" },
    paragraph: {
      content: "text*",
      group: "block",
      toDOM: () => ["p", 0],
      parseDOM: [{ tag: "p" }],
      // Text blocks keep their whitespace and LF exactly.
      whitespace: "pre",
    },
    media: {
      inline: false,
      group: "block",
      atom: true,
      selectable: true,
      attrs: { mediaId: {}, kind: {}, id: {} },
      // A leaf node: no content hole. (With one, ProseMirror's serializer
      // throws whenever a selection containing a media block is copied, cut
      // or dragged.)
      toDOM: (node) => [
        "div",
        {
          class: "txt-media",
          "data-media-id": node.attrs.mediaId as string,
          "data-media-kind": node.attrs.kind as string,
        },
      ],
      // Deliberately no `parseDOM`: a media block is only ever created by this
      // app from an upload it performed. Pasted or dropped HTML that imitates
      // the markup above must not be able to name a media id — an unknown
      // reference would make every later save fail validation (spec §8).
    },
  },
  marks: {},
});

/**
 * True when the document is a single empty text block: no text, no media.
 * Drives the empty-state hint, which lives outside the editing DOM (§4.1).
 */
export function isEmptyDoc(doc: PMNode): boolean {
  const only = doc.childCount === 1 ? doc.firstChild : null;
  return only !== null && only.type.name === "paragraph" && only.content.size === 0;
}

export type CompositionState = "idle" | "composing" | "settling";

export interface EditorCallbacks {
  /** Called after the committed model changed (debounced by the sync layer). */
  onCommittedChange: () => void;
  /** Called when the composition state machine transitions. */
  onCompositionState: (state: CompositionState) => void;
  /** Files dropped or pasted; the sync layer tracks positions. */
  onFilesDropped: (files: File[], position: number) => void;
}

export interface EditorOptions {
  /** How much is covered at the lower edge of the screen: the caret stays clear of it. */
  coveredBelow?(): number;
  /** Provides current media metadata for rendering. */
  getMediaInfo: (mediaId: string) => MediaInfo | undefined;
  /** Builds the DOM for one media element; must never autoplay. */
  renderMedia: (mediaId: string, info: MediaInfo) => HTMLElement;
}

/**
 * Creates the editing surface. The caller owns document load/save; this class
 * only manages the engine, IME state and plaintext semantics.
 */
export class Editor {
  private readonly view: EditorView;
  private readonly options: EditorOptions;
  private compositionState: CompositionState = "idle";
  private readonly callbacks: EditorCallbacks;
  private externalApplyDepth = 0;
  private settlingTimer: number | null = null;
  private settlingGeneration = 0;

  constructor(host: HTMLElement, callbacks: EditorCallbacks, options: EditorOptions) {
    this.callbacks = callbacks;
    this.options = options;

    const state = EditorState.create({
      schema,
      doc: buildEmptyDoc(),
      plugins: [
        history(),
        new Plugin({ view: preserveHomePosition }),
        keymap({
          // Cmd/Ctrl+S records a save request; it does not force IME commit
          // (spec §9.4).
          "Mod-s": () => {
            this.callbacks.onCommittedChange();
            return true;
          },
          Enter: (state, dispatch) => insertLineBreak(state, dispatch),
          "Shift-Enter": (state, dispatch) => insertLineBreak(state, dispatch),
          "Mod-z": undo,
          "Mod-y": redo,
          "Shift-Mod-z": redo,
        }),
        keymap(baseKeymap),
        new Plugin({
          props: {
            handleDOMEvents: {
              compositionstart: () => {
                this.setCompositionState("composing");
                return false; // observation only; never block the engine
              },
              compositionupdate: () => {
                if (this.compositionState !== "composing") this.setCompositionState("composing");
                return false;
              },
              compositionend: () => {
                // compositionend is not an insertion command: enter settling and
                // re-evaluate after the engine and events have settled.
                this.setCompositionState("settling");
                this.scheduleSettlingCheck();
                return false;
              },
            },
          },
        }),
        new Plugin({
          props: {
            handlePaste: (view, event) => {
              if (this.isComposing) return false;
              const clipboard = event.clipboardData;
              if (!clipboard) return false;
              // Files first: images/videos/audio pasted as files.
              const files = Array.from(clipboard.files ?? []).filter((file) => file.size > 0);
              if (files.length > 0) {
                event.preventDefault();
                this.callbacks.onFilesDropped(files, view.state.selection.from);
                return true;
              }
              const text = clipboard.getData("text/plain");
              if (text.length > 0) {
                event.preventDefault();
                insertPlainText(view, text);
                return true;
              }
              return false;
            },
            handleDrop: (view, event, slice) => {
              // A media block is only placed by the app, with a text block on
              // each side (spec §8). Dragging one elsewhere could leave it at
              // the edge of the document, which no save accepts.
              let carriesMedia = false;
              slice.content.descendants((node) => {
                if (node.type.name === MEDIA_NODE) carriesMedia = true;
                return !carriesMedia;
              });
              if (carriesMedia) {
                event.preventDefault();
                return true;
              }
              const drag = event as DragEvent;
              const files = Array.from(drag.dataTransfer?.files ?? []).filter(
                (file) => file.size > 0,
              );
              if (files.length === 0) return false;
              event.preventDefault();
              if (this.isComposing) {
                // Defer to a safe point; track the intended position.
                this.callbacks.onFilesDropped(files, view.state.selection.from);
                return true;
              }
              const position =
                view.posAtCoords({ left: drag.clientX, top: drag.clientY })?.pos ??
                view.state.selection.from;
              this.callbacks.onFilesDropped(files, position);
              return true;
            },
          },
        }),
      ],
    });

    // Read whenever a line is scrolled into view: the bar grows with its words
    // and stands on the software keyboard (spec §4.2).
    const edges = (rest: number) => ({
      top: rest, left: rest, right: rest,
      get bottom() { return options.coveredBelow?.() ?? rest; },
    });
    this.view = new EditorView(host, {
      state,
      scrollThreshold: edges(0),
      scrollMargin: edges(5),
      dispatchTransaction: (transaction) => this.applyTransaction(transaction),
      attributes: SURFACE_ATTRIBUTES,
      nodeViews: {
        [MEDIA_NODE]: (node) => this.createMediaNodeView(node),
      },
    });
  }

  get state(): EditorState {
    return this.view.state;
  }

  get isComposing(): boolean {
    return this.view.composing || this.compositionState === "composing";
  }

  /** True when the document is a single empty text block (spec §4.1). */
  get isEmpty(): boolean {
    return isEmptyDoc(this.view.state.doc);
  }

  /** True when it is safe to synchronize or apply a remote version. */
  isSafePoint(): boolean {
    return this.compositionState === "idle" && !this.view.composing;
  }

  /** Names the text field itself: a screen reader reads what has the focus, not its wrapper. */
  describe(label: string, readOnly: boolean): void {
    this.view.setProps({
      attributes: { ...SURFACE_ATTRIBUTES, "aria-label": label, "aria-readonly": String(readOnly) },
    });
  }

  setEditable(editable: boolean): void {
    this.view.setProps({ editable: () => editable });
  }

  focus(): void {
    this.view.focus();
  }

  /** Where the writing goes on (a position in the document). */
  get caret(): number {
    return this.view.state.selection.head;
  }

  /** Puts the caret there, or at the end; the page itself does not move. */
  setCaret(position?: number): void {
    const { doc, tr } = this.view.state;
    const selection = position === undefined
      ? Selection.atEnd(doc)
      : Selection.near(doc.resolve(Math.min(position, doc.content.size)));
    this.view.dispatch(tr.setSelection(selection));
  }

  /** Brings the line with the caret clear of the bar, e.g. when the software keyboard has come up. */
  showCaret(): void {
    const { view } = this;
    if (!view.hasFocus() || !this.isSafePoint()) return;
    const { doc, tr } = view.state;
    // Right after a tap the page knows the new caret, and the editor not yet.
    const page = view.dom.ownerDocument.getSelection();
    if (page?.isCollapsed && page.focusNode && view.dom.contains(page.focusNode)) {
      tr.setSelection(Selection.near(doc.resolve(view.posAtDOM(page.focusNode, page.focusOffset))));
    }
    view.dispatch(tr.scrollIntoView());
    // To this place, and not by so much from wherever it is: Safari moves the
    // page too while the keyboard comes up, and both together left it blank,
    // past the end of the text.
    window.scrollTo(window.scrollX, window.scrollY);
  }

  /** Replaces the whole document (initial load or explicit remote adoption). */
  replaceDocument(document: DocumentModel): void {
    const doc = buildDocFromDocument(document);
    this.withExternalApply(() => {
      this.view.updateState(
        EditorState.create({ schema, doc, plugins: this.view.state.plugins }),
      );
    });
  }

  /** Serializes the current editor content into the shared document model. */
  toDocumentModel(media: Record<string, MediaInfo>): DocumentModel {
    const blocks: Block[] = [];
    this.view.state.doc.forEach((node) => {
      const id = (node.attrs.id as string | undefined) ?? newId();
      if (node.type.name === "paragraph") {
        blocks.push({ id, type: "text", text: node.textContent });
      } else {
        blocks.push({ id, type: "media", mediaId: node.attrs.mediaId as string });
      }
    });
    if (blocks.length === 0) blocks.push({ id: newId(), type: "text", text: "" });
    return { schemaVersion: SCHEMA_VERSION, blocks, media };
  }

  /**
   * Inserts a media node at the tracked position, ensuring editable text
   * blocks exist before and after it (spec §8).
   *
   * When the position resolves inside a text block (the normal case for a
   * caret), that block is split at the caret offset: left keeps its ID, right
   * gets a new one. Placing the media before the whole block instead is what
   * sent every attachment to the top of the document.
   *
   * The structural repair lives in `insertMediaBlock` / `insertMediaAtCaret`,
   * which are unit-tested as pure functions; this method only translates the
   * result into a ProseMirror transaction.
   */
  insertMedia(mediaId: string, kind: string, position?: number): void {
    const { state } = this.view;
    const mediaType = schema.nodes.media;
    const textType = schema.nodes.paragraph;
    const docType = schema.nodes.doc;
    if (!mediaType || !textType || !docType) return;

    const size = state.doc.content.size;
    const clamped = Math.max(0, Math.min(position ?? state.selection.from, size));
    const $pos = state.doc.resolve(clamped);

    // Convert the current document to the shared block model, apply the rules,
    // then rebuild — this guarantees the invariants the wire format validates.
    const current: Block[] = [];
    state.doc.forEach((child) => {
      const id = (child.attrs.id as string | undefined) ?? newId();
      if (child.type.name === "paragraph") {
        current.push({ id, type: "text", text: child.textContent });
      } else {
        current.push({ id, type: "media", mediaId: child.attrs.mediaId as string });
      }
    });

    const { blocks, mediaIndex } =
      $pos.depth > 0 && $pos.parent.type.name === "paragraph"
        ? insertMediaAtCaret(current, {
            mediaId,
            index: $pos.index(0),
            offset: $pos.parentOffset,
          })
        : insertMediaBlock(current, { mediaId, position: $pos.index(0) });
    const nodes: PMNode[] = blocks.map((block) =>
      block.type === "text"
        ? textType.create(
            { id: block.id },
            block.text.length > 0 ? [schema.text(block.text)] : [],
          )
        : mediaType.create({ mediaId: block.mediaId, kind, id: block.id }),
    );

    const nextDoc = docType.create(null, nodes);
    const transaction = state.tr.replaceWith(0, size, nextDoc.content);
    // Place the caret in the text block following the media.
    try {
      let offset = 0;
      for (let i = 0; i < mediaIndex + 1; i++) {
        offset += nodes[i]?.nodeSize ?? 0;
      }
      const caret = Math.min(offset + 1, nextDoc.content.size);
      transaction.setSelection(TextSelection.near(nextDoc.resolve(caret)));
    } catch {
      // Selection is cosmetic; the structure is already valid.
    }
    this.applyTransaction(transaction);
  }

  /**
   * Applies a remote document by replacing only the blocks that differ.
   *
   * Blocks before and after the changed range are left untouched, so their
   * DOM — including media elements and a playing video — keeps its identity
   * (spec §9.7, §9.8), and the selection is mapped through the change instead
   * of being clamped. The step is not undoable: Undo must never revert what
   * another device saved.
   */
  applyRemoteDocument(document: DocumentModel): void {
    const current = this.view.state.doc;
    const next = buildDocFromDocument(document);
    const range = changedBlockRange(current, next);
    if (range) {
      const head = this.view.state.selection.head;
      const transaction = this.view.state.tr
        .replaceWith(range.from, range.to, range.replacement)
        .setMeta("addToHistory", false);
      if (head >= range.from && head <= range.to) {
        // The caret sat inside what was replaced. Mapping would push it past
        // the new blocks — possibly onto a media block, where the next
        // keystroke would replace the media. Keep it at the same offset,
        // clamped into the replacement, and always in text.
        const inserted = range.replacement.reduce((size, node) => size + node.nodeSize, 0);
        const $target = transaction.doc.resolve(Math.min(head, range.from + inserted));
        transaction.setSelection(
          Selection.findFrom($target, -1, true) ??
            Selection.findFrom($target, 1, true) ??
            Selection.atStart(transaction.doc),
        );
      }
      this.withExternalApply(() => this.view.dispatch(transaction));
    }
    // Every applied remote copy ends the undo history, changed or not: Undo
    // must not reach back across another device's save (spec §9.7).
    this.clearHistory();
  }

  /** Drops the undo history; the document and the selection stay as they are. */
  clearHistory(): void {
    const { doc, selection, plugins } = this.view.state;
    this.withExternalApply(() => {
      this.view.updateState(EditorState.create({ schema, doc, selection, plugins }));
    });
  }

  private createMediaNodeView(node: PMNode): {
    dom: HTMLElement;
    update: (updated: PMNode) => boolean;
    ignoreMutation: () => boolean;
  } {
    const mediaId = node.attrs.mediaId as string;
    const blockId = (node.attrs.id as string | undefined) ?? newId();
    const info = this.options.getMediaInfo(mediaId);
    const dom = info
      ? this.options.renderMedia(mediaId, info)
      : buildPlaceholder(mediaId);
    // Keep the player identity: update() mutates attributes in place instead of
    // recreating the DOM (spec §3, §9.7).
    return {
      dom,
      update: (updated) => {
        if (updated.type.name !== MEDIA_NODE) return false;
        if (updated.attrs.mediaId !== mediaId) return false;
        dom.setAttribute("data-media-id", mediaId);
        dom.setAttribute("data-block-id", blockId);
        return true;
      },
      // The node view owns its internal mutations (player controls).
      ignoreMutation: () => true,
    };
  }

  private setCompositionState(next: CompositionState): void {
    if (this.compositionState === next) return;
    this.compositionState = next;
    this.callbacks.onCompositionState(next);
  }

  private scheduleSettlingCheck(): void {
    if (this.settlingTimer !== null) window.clearTimeout(this.settlingTimer);
    const generation = ++this.settlingGeneration;
    // Wait for the engine's DOM application and any follow-up events, then
    // re-check: still not composing, no newer local transaction.
    this.settlingTimer = window.setTimeout(() => {
      if (generation !== this.settlingGeneration) return;
      if (this.view.composing) {
        this.setCompositionState("composing");
        return;
      }
      this.setCompositionState("idle");
      this.callbacks.onCommittedChange();
    }, 32);
  }

  private withExternalApply(fn: () => void): void {
    this.externalApplyDepth += 1;
    try {
      fn();
    } finally {
      this.externalApplyDepth -= 1;
    }
  }

  private applyTransaction(transaction: Transaction): void {
    const wasComposing = this.view.composing;
    this.view.updateState(this.view.state.apply(transaction));
    if (!transaction.docChanged) return;
    // During composition the committed snapshot must not be synced, but the
    // engine keeps processing input normally (spec §9.1).
    if (this.compositionState === "composing" || wasComposing || this.view.composing) {
      if (this.compositionState !== "composing") this.setCompositionState("composing");
      return;
    }
    if (this.compositionState === "settling") return;
    if (this.externalApplyDepth > 0) return;
    this.callbacks.onCommittedChange();
  }
}

/**
 * The smallest top-level block range that turns `current` into `next`, as
 * positions in `current` plus the blocks to put there. Null when the two
 * documents are already equal.
 */
export function changedBlockRange(
  current: PMNode,
  next: PMNode,
): { from: number; to: number; replacement: PMNode[] } | null {
  const shared = Math.min(current.childCount, next.childCount);
  let prefix = 0;
  while (prefix < shared && current.child(prefix).eq(next.child(prefix))) prefix += 1;
  if (prefix === current.childCount && prefix === next.childCount) return null;
  let suffix = 0;
  while (
    suffix < shared - prefix &&
    current.child(current.childCount - 1 - suffix).eq(next.child(next.childCount - 1 - suffix))
  ) {
    suffix += 1;
  }
  let from = 0;
  for (let index = 0; index < prefix; index++) from += current.child(index).nodeSize;
  let to = current.content.size;
  for (let index = 0; index < suffix; index++) to -= current.child(current.childCount - 1 - index).nodeSize;
  const replacement: PMNode[] = [];
  for (let index = prefix; index < next.childCount - suffix; index++) replacement.push(next.child(index));
  return { from, to, replacement };
}

/** Enter/Shift+Enter inserts a literal newline (LF) inside the text block. */
function insertLineBreak(
  state: EditorState,
  dispatch?: (transaction: Transaction) => void,
): boolean {
  const { $from } = state.selection;
  if ($from.parent.type.name !== "paragraph") return false;
  if (dispatch) {
    dispatch(state.tr.insertText("\n", $from.pos, $from.pos).scrollIntoView());
  }
  return true;
}

/** Inserts pasted text as plaintext (LF preserved verbatim). */
function insertPlainText(view: EditorView, text: string): void {
  const { state } = view;
  const { from, to } = state.selection;
  view.dispatch(state.tr.insertText(text, from, to).scrollIntoView());
}

function buildEmptyDoc(): PMNode {
  return schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create({ id: newId() })]);
}

/** Rebuilds the engine document from the shared model, IDs preserved. */
function buildDocFromDocument(document: DocumentModel): PMNode {
  const textType = schema.nodes.paragraph!;
  const mediaType = schema.nodes.media!;
  const nodes: PMNode[] = [];
  for (const block of document.blocks) {
    if (block.type === "text") {
      nodes.push(
        textType.create({ id: block.id }, block.text.length > 0 ? [schema.text(block.text)] : []),
      );
    } else {
      const kind = document.media[block.mediaId]?.kind ?? "image";
      nodes.push(mediaType.create({ mediaId: block.mediaId, kind, id: block.id }));
    }
  }
  if (nodes.length === 0) return buildEmptyDoc();
  // Media needs an editable text block before and after it (spec §8).
  if (nodes[0]!.type.name === MEDIA_NODE) nodes.unshift(textType.create({ id: newId() }));
  if (nodes[nodes.length - 1]!.type.name === MEDIA_NODE) {
    nodes.push(textType.create({ id: newId() }));
  }
  return schema.nodes.doc!.create(null, nodes);
}

function buildPlaceholder(mediaId: string): HTMLElement {
  const element = document.createElement("div");
  element.className = "txt-media txt-media-placeholder";
  element.setAttribute("data-media-id", mediaId);
  element.textContent = t("読み込み中のメディア");
  return element;
}

/**
 * Creates a strictly read-only ProseMirror view for past backup inspection.
 * Supports text selection/copy and media playback while refusing all edits.
 */
export function createReadOnlyView(
  host: HTMLElement,
  document: DocumentModel,
  options: EditorOptions,
): EditorView {
  const doc = buildDocFromDocument(document);
  const state = EditorState.create({ schema, doc });
  return new EditorView(host, {
    state,
    editable: () => false,
    clipboardTextSerializer: (slice) => {
      if (slice.content.childCount === 1 && slice.content.firstChild?.type.name === "paragraph") {
        return slice.content.firstChild.textContent;
      }
      const parts: string[] = [];
      slice.content.forEach((node) => {
        if (node.type.name === MEDIA_NODE) {
          const mediaId = node.attrs.mediaId as string;
          const kind = node.attrs.kind as string | undefined;
          parts.push(formatMediaPlaceholder(options.getMediaInfo(mediaId), kind));
        } else if (node.textContent.length > 0) {
          parts.push(node.textContent);
        }
      });
      return parts.join("\n");
    },
    attributes: {
      spellcheck: "false",
      translate: "no",
      class: "txt-editor-surface txt-readonly-surface",
      role: "document",
      "aria-readonly": "true",
    },
    nodeViews: {
      [MEDIA_NODE]: (node) => {
        const mediaId = node.attrs.mediaId as string;
        const blockId = (node.attrs.id as string | undefined) ?? newId();
        const info = options.getMediaInfo(mediaId);
        const dom = info ? options.renderMedia(mediaId, info) : buildPlaceholder(mediaId);
        dom.setAttribute("data-block-id", blockId);
        return {
          dom,
          update: () => false,
          ignoreMutation: () => true,
        };
      },
    },
  });
}


// After focus, ProseMirror can mistake an intentional move to the start
// for a browser reset. Preserve the browser's own Home destination only
// when it is the first text position. Wrapped lines keep native behavior.
function preserveHomePosition(view: EditorView) {
  const doc = view.dom.ownerDocument;
  const events = new AbortController();
  const options = { signal: events.signal, capture: true };
  let homeDown = false;

  const remember = () => {
    if (!homeDown || view.composing || !view.hasFocus()) return;
    const dom = doc.getSelection();
    if (!dom?.isCollapsed || !dom.anchorNode || !view.dom.contains(dom.anchorNode)) return;
    const start = Selection.atStart(view.state.doc);
    if (!(start instanceof TextSelection) || start.eq(view.state.selection)) return;
    if (view.posAtDOM(dom.anchorNode, dom.anchorOffset) === start.head) {
      view.dispatch(view.state.tr.setSelection(start));
    }
  };

  // A fast key press can finish before the browser fires selectionchange.
  doc.addEventListener("selectionchange", remember, options);
  view.dom.addEventListener("keydown", (event) => {
    homeDown = event.key === "Home" && !event.shiftKey && !event.isComposing;
  }, options);
  view.dom.addEventListener("keyup", () => {
    remember();
    homeDown = false;
  }, options);
  view.dom.addEventListener("blur", () => { homeDown = false; }, options);
  return { destroy: () => events.abort() };
}
