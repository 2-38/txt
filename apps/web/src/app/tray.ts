/**
 * The tray (spec §4.2): the one surface for every list, its next steps and
 * their questions. It stands on the bottom bar, and the bar goes on working
 * while it is open.
 *
 * Pages are plain data. This file knows how they look and behave — closing,
 * keys, focus, the second tap — and nothing of what they are about.
 */

import { t } from "./i18n.ts";
import { icon } from "./icons.ts";
import type { IconName } from "./icons.ts";
import { setPhrases } from "./phrases.ts";

export interface TrayRow {
  /** Lets `patch()` find the row while the list is open. */
  id?: string;
  icon?: IconName;
  /** Instead of an icon (languages). */
  letter?: string;
  /** null: still being read. A grey bar holds the place. */
  label: string | null;
  hint?: string;
  /** Tells it from the other rows with the same label. */
  tag?: string;
  /** One quiet line with "…", with words of the user in it. */
  sub?: string;
  /** Quiet word at the right edge. */
  end?: string;
  /** Another step follows, or this is the one that is open. */
  mark?: "next" | "check";
  /** A smaller action of its own, in a row that does nothing itself. */
  action?: { label: string; run(): void };
  /** An action of its own beside a row that does something itself. */
  aside?: { icon: IconName; label(name: string | null, tag?: string): string; run(): void };
  lang?: string;
  current?: boolean;
  /** Makes the row a switch. */
  checked?: boolean;
  disabled?: boolean;
  /** Under way: it keeps the focus, says so, and takes no second tap. */
  busy?: boolean;
  danger?: boolean;
  muted?: boolean;
  /** One line with "…": names; everything else wraps. */
  oneLine?: boolean;
  run?(): void;
}

/** `"-"` starts a new group, `lead` is a small heading or count. */
export type TrayItem = TrayRow | "-" | { id?: string; lead: string };

export interface TrayButton {
  label: string;
  icon?: IconName;
  tone?: "secondary" | "danger";
  run(): void;
}

export interface TrayPage {
  id: string;
  title: string;
  back?(): void;
  /** One word beside the title. */
  action?: { label: string; run(): void };
  note?: string;
  body?: Node[];
  list?: TrayItem[];
  /** Stays below the list when that scrolls. */
  foot?: TrayItem[];
  /** One below the other; the last one, under the resting finger, changes nothing. */
  buttons?: TrayButton[];
  /** Shown to those who came with keys. */
  keys?: string;
  shortcut?: { code: string; run(): void };
}

interface OpenRequest {
  from: HTMLElement;
  /** Where it stands on a wide screen; `page`: over the past backups, without a bar. */
  place: "sheets" | "more" | "page";
  page: TrayPage;
  /** Shown first when `page` still has to be fetched. */
  make?: () => Promise<TrayPage>;
  /** Closed without a choice: back to where the user was. */
  restoreFocus(): void;
}

/**
 * The second tap of a double tap belongs to what was there before. After
 * opening, the bar takes no tap for this long (it would close the list, or
 * press what slid under the finger); after a step, the same spot takes none.
 */
const SECOND_TAP_MS = 400;
const SAME_SPOT_PX = 24;

export class Tray {
  private request: OpenRequest | null = null;
  private page: TrayPage | null = null;
  private finish: ((closed: boolean) => void) | null = null;
  private readonly rows = new Map<string, { element: HTMLElement; aside?: HTMLButtonElement; row: TrayRow }>();
  /** When the page on show came up, and where the tap was that asked for it. */
  private step = { at: Number.NEGATIVE_INFINITY, x: 0, y: 0 };
  private openAt = Number.NEGATIVE_INFINITY;
  private tap = { x: 0, y: 0, again: false, outside: false };
  /** Whether the last thing done on the page was a key and not a tap or a click. */
  byKeys = false;
  /** What this object focused last; a key pressed there without moving first may be a held one. */
  private placed: HTMLElement | null = null;

  constructor(private readonly dialog: HTMLDialogElement, private readonly bar: HTMLElement) {
    const observe = { capture: true, passive: true };
    document.addEventListener("keydown", () => { this.byKeys = true; }, observe);
    document.addEventListener("pointerdown", (event) => {
      this.byKeys = false;
      const { clientX: x, clientY: y } = event;
      const again = this.quiet(this.step.at) && Math.hypot(x - this.step.x, y - this.step.y) < SAME_SPOT_PX;
      this.tap = { x, y, again, outside: event.target === dialog && !inside(dialog, x, y) };
    }, observe);
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) return;
      const same = this.byKeys
        ? this.quiet(this.step.at) && document.activeElement === this.placed
        : event.detail > 0 && this.tap.again;
      if (same) event.stopPropagation();
    }, true);
    dialog.addEventListener("click", (event) => this.onOutside(event));
    dialog.addEventListener("keydown", (event) => this.onKey(event));
    dialog.addEventListener("close", () => {
      // Escape or the Back gesture. This event arrives late: after a step
      // that closed and opened it again, the dialog is open and it is stale.
      if (this.request && !dialog.open) this.close();
    });
    dialog.addEventListener("scroll", () => this.markEdges(), { passive: true });
    new ResizeObserver(() => this.markEdges()).observe(dialog);
  }

  get isOpen(): boolean {
    return this.request !== null;
  }

  get pageId(): string | null {
    return this.page?.id ?? null;
  }

  /** Resolves when it is closed, whatever happened in it; with false when it was `cut`. */
  open(request: OpenRequest): Promise<boolean> {
    return new Promise((resolve) => {
      this.finish = resolve;
      this.request = request;
      this.openAt = performance.now();
      this.dialog.classList.remove("is-cut");
      this.dialog.dataset.place = request.place;
      if (request.from.hasAttribute("aria-expanded")) request.from.setAttribute("aria-expanded", "true");
      this.dialog.showModal();
      if (request.make) void this.load(request.page, request.make);
      else this.show(request.page);
    });
  }

  /** `leaving`: something else takes over, and the focus with it. */
  close(leaving = false): void {
    const request = this.end(true);
    if (request && !leaving) request.restoreFocus();
  }

  /** The session is over: gone at once, with everything in it. */
  cut(): void {
    this.dialog.classList.add("is-cut");
    this.end(false);
    this.clear();
  }

  /** The next step, in the same tray. */
  show(page: TrayPage): void {
    if (!this.request) return;
    this.page = page;
    this.step = { at: performance.now(), x: this.tap.x, y: this.tap.y };
    this.draw(page);
    this.placeFocus(page);
  }

  /**
   * A step that needs the network: it opens at once, with bars where the rows
   * will stand. `awaited`: whether this very page still stands there. Once it
   * was closed or left, that is over for good, whatever is opened later.
   */
  async load(frame: TrayPage, make: (awaited: () => boolean) => Promise<TrayPage>): Promise<void> {
    const waiting: TrayPage = { ...frame, list: frame.list ?? [1, 2, 3].map(() => ({ label: null })) };
    this.show(waiting);
    let next: TrayPage;
    try {
      next = await make(() => this.page === waiting);
    } catch {
      next = {
        ...frame,
        list: undefined,
        body: [paragraph(t("読み込めませんでした。通信を確認してください。"), "tray-failed")],
        buttons: [{ label: t("再試行"), tone: "secondary", run: () => void this.load(frame, make) }],
      };
    }
    if (this.page === waiting) this.show(next);
  }

  /** Changes words or signs of one row. The row itself stays, and with it the focus and a tap on its way. */
  patch(id: string, fields: Partial<TrayRow>): void {
    const entry = this.rows.get(id);
    if (!entry) return;
    const { element: node } = entry;
    const focused = node.contains(document.activeElement);
    entry.row = { ...entry.row, ...fields };
    this.fill(node, entry.row);
    if (entry.aside) name(entry.aside, entry.row);
    // The smaller action in a row is drawn anew; the focus stays on it.
    if (focused && !node.contains(document.activeElement)) node.querySelector("button")?.focus({ preventScroll: true });
    this.markEdges();
  }

  has(id: string): boolean {
    return this.rows.has(id);
  }

  /** One more row, above all others: the tray grows upwards, so none of them moves. */
  prepend(row: TrayRow): void {
    const list = this.dialog.querySelector(".tray-list");
    const group = list?.querySelector(".tray-group");
    if (!list || !group) return;
    const below = list.scrollHeight - list.scrollTop;
    group.prepend(this.row(row));
    list.scrollTop = list.scrollHeight - below;
    this.markEdges();
  }

  /** Takes one row away; the others stay as they are, and with them the focus. If it was on this one, the next one has it. */
  remove(id: string): void {
    const entry = this.rows.get(id);
    if (!entry) return;
    const node = entry.element.closest(".row-pair") ?? entry.element;
    const rows = [...this.dialog.querySelectorAll<HTMLElement>("button.row:not(:disabled)")];
    const at = rows.indexOf(entry.element);
    const next = node.contains(document.activeElement) ? rows[at + 1] ?? rows[at - 1] : undefined;
    this.rows.delete(id);
    node.remove();
    if (next) {
      // A key on its way was meant for the row that is gone.
      this.step.at = performance.now();
      this.placed = next;
      next.focus({ preventScroll: true });
    }
    this.markEdges();
  }

  /** A change that failed, or one that is `done`; a toast would lie behind the tray. */
  say(text: string, done = false): void {
    const line = this.dialog.querySelector<HTMLElement>(".tray-say");
    if (!line) return;
    line.classList.toggle("is-done", done);
    setPhrases(line, text);
  }

  /** What `say()` last said on the page on show; the next page begins without it. */
  get said(): string {
    return this.dialog.querySelector(".tray-say")?.textContent ?? "";
  }

  private quiet(since: number): boolean {
    return performance.now() < since + SECOND_TAP_MS;
  }

  private end(closed: boolean): OpenRequest | null {
    const { request, finish } = this;
    this.request = this.page = this.finish = this.placed = null;
    if (request?.from.hasAttribute("aria-expanded")) request.from.setAttribute("aria-expanded", "false");
    if (this.dialog.open) this.dialog.close();
    // Nothing shown in it outlives it; the way out takes 200 ms.
    window.setTimeout(() => { if (!this.request) this.clear(); }, 260);
    finish?.(closed);
    return request;
  }

  private clear(): void {
    this.rows.clear();
    this.dialog.replaceChildren();
  }

  /**
   * A modal dialog makes the bar inert, so a tap on the bar arrives here. The
   * button that opened the list closes it; another one closes it and does its
   * own work, within this same event: a file picker opens only then.
   */
  private onOutside(event: MouseEvent): void {
    if (event.target !== this.dialog || !this.tap.outside || !this.request) return;
    if (this.tap.again) return; // the step before was taller: there was a row here
    const { from, place } = this.request;
    const button = place === "page" ? undefined
      : [...this.bar.querySelectorAll("button")].find((entry) => inside(entry, event.clientX, event.clientY));
    if (button && this.quiet(this.openAt)) return;
    const other = button !== undefined && button !== from;
    this.close(other);
    if (other) button.click();
  }

  private onKey(event: KeyboardEvent): void {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (this.page?.shortcut?.code === event.code) {
      event.preventDefault();
      this.page.shortcut.run();
      return;
    }
    const rows = [...this.dialog.querySelectorAll<HTMLElement>("button.row:not(:disabled), .row button, .row-pair > .icon-button")];
    if (rows.length === 0) return;
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? -1 : at - 1, Home: 0, End: -1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    rows.at(to % rows.length)?.focus();
  }

  /**
   * With keys: the open entry or the first row. Otherwise, and always for a
   * question, the title: a key that is still held down must not answer it.
   */
  private placeFocus(page: TrayPage): void {
    const { dialog } = this;
    const row = this.byKeys && !page.buttons
      ? dialog.querySelector<HTMLElement>("[aria-current]") ?? dialog.querySelector<HTMLElement>("button.row:not(:disabled), .row button")
      : null;
    this.placed = row ?? dialog.querySelector<HTMLElement>(".tray-title");
    // With keys the ring is there from the start, also after a click with the mouse.
    this.placed?.focus({ preventScroll: true, focusVisible: row !== null } as FocusOptions);
    const list = dialog.querySelector(".tray-list");
    const current = list?.querySelector("[aria-current]");
    if (current) current.scrollIntoView({ block: "nearest" });
    else if (list && page.foot) list.scrollTop = page.id === "sheets" ? list.scrollHeight : 0;
    this.markEdges();
  }

  /** Says at the edge that the list, the text of a question or the whole tray goes on. */
  private markEdges(): void {
    for (const part of [this.dialog, ...this.dialog.querySelectorAll(".tray-list, .tray-body")]) {
      part.classList.toggle("more-above", part.scrollTop > 3);
      part.classList.toggle("more-below", part.scrollTop + part.clientHeight < part.scrollHeight - 3);
    }
  }

  private draw(page: TrayPage): void {
    this.rows.clear();
    const head = element("div", "tray-head");
    if (page.back) head.append(iconButton(t("戻る"), "back", () => page.back?.()));
    const title = phrased("h2", "tray-title", page.title);
    title.id = "tray-title";
    title.tabIndex = -1;
    head.append(title);
    if (page.action) head.append(button("text-button", page.action.label, page.action.run));
    head.append(iconButton(t("閉じる"), "close", () => this.close()));
    const parts: HTMLElement[] = [head];
    if (page.note) parts.push(phrased("p", "tray-note", page.note));
    if (page.body) {
      const body = element("div", "tray-body");
      body.append(...page.body);
      body.addEventListener("scroll", () => this.markEdges(), { passive: true });
      parts.push(body);
    }
    if (page.list) {
      const list = this.groups("tray-list", page.list);
      list.addEventListener("scroll", () => this.markEdges(), { passive: true });
      parts.push(list);
    }
    if (page.foot) parts.push(this.groups("tray-foot", page.foot));
    if (page.buttons) {
      const actions = element("div", "tray-actions");
      actions.append(...page.buttons.map((entry) => {
        const node = button(`button ${entry.tone ?? ""}`.trimEnd(), entry.label, entry.run);
        if (entry.icon) node.prepend(icon(entry.icon));
        return node;
      }));
      parts.push(actions);
    }
    const say = element("p", "tray-say");
    say.setAttribute("role", "status");
    parts.push(say);
    if (page.keys && this.byKeys) parts.push(element("p", "tray-keys", page.keys));
    this.dialog.replaceChildren(...parts);
  }

  /** A thin line for the eye, a group for a screen reader. */
  private groups(className: string, items: TrayItem[]): HTMLElement {
    const list = element("div", className);
    const start = (): HTMLElement => {
      const group = element("div", "tray-group");
      group.setAttribute("role", "group");
      list.append(group);
      return group;
    };
    let group = start();
    for (const item of items) {
      if (item === "-") group = start();
      else if ("lead" in item) {
        const lead = element("p", "tray-lead", item.lead);
        if (item.id) lead.id = item.id;
        group.append(lead);
      } else group.append(this.row(item));
    }
    return list;
  }

  private row(row: TrayRow): HTMLElement {
    const node = element(row.run ? "button" : "div", "row");
    const entry: { element: HTMLElement; aside?: HTMLButtonElement; row: TrayRow } = { element: node, row };
    if (row.id) this.rows.set(row.id, entry);
    if (row.run) {
      (node as HTMLButtonElement).type = "button";
      node.addEventListener("click", () => { if (!entry.row.busy) entry.row.run?.(); });
    }
    this.fill(node, row);
    if (!row.aside) return node;
    const { aside } = row;
    entry.aside = iconButton("", aside.icon, () => { if (!entry.row.busy) aside.run(); });
    name(entry.aside, row);
    const pair = element("div", "row-pair");
    pair.append(node, entry.aside);
    return pair;
  }

  private fill(node: HTMLElement, row: TrayRow): void {
    node.classList.toggle("one-line", row.oneLine === true);
    node.classList.toggle("danger", row.danger === true);
    node.classList.toggle("is-muted", row.muted === true);
    setState(node, "aria-busy", row.busy);
    if (row.run) setState(node, "aria-disabled", row.busy);
    if (node instanceof HTMLButtonElement) node.disabled = row.disabled === true;
    if (row.lang) node.lang = row.lang;
    if (row.current) node.setAttribute("aria-current", "true");
    if (row.checked !== undefined) {
      node.setAttribute("role", "switch");
      node.setAttribute("aria-checked", String(row.checked));
    }
    if (row.label === null) node.setAttribute("aria-label", t("読み込み中"));
    else node.removeAttribute("aria-label");

    const sign = row.icon ? icon(row.icon) : element("span", "row-letter", row.letter);
    sign.setAttribute("aria-hidden", "true");
    const text = element("span", "row-text");
    text.append(row.label === null ? element("span", "row-waiting") : (row.oneLine ? element : phrased)("span", "row-label", row.label));
    if (row.sub) text.append(element("span", "row-hint row-sub", row.sub));
    if (row.hint) text.append(phrased("span", "row-hint", row.hint));
    const parts: Element[] = [sign, text];
    if (row.end) parts.push(phrased("span", "row-end", row.end));
    if (row.busy) parts.push(element("span", "row-busy"));
    if (row.action) {
      const { label, run } = row.action;
      const action = button("text-button", label, () => { if (!row.busy) run(); });
      setState(action, "aria-disabled", row.busy);
      // Several rows carry the same word: it is read together with its row.
      text.id = `tray-row-${++described}`;
      action.setAttribute("aria-describedby", text.id);
      parts.push(action);
    }
    if (row.mark) parts.push(icon(row.mark));
    if (row.checked !== undefined) parts.push(element("span", "switch"));
    node.replaceChildren(...parts);
  }
}

let described = 0;

/** Several rows have the same button: its name says which sheet it is for. */
function name(aside: HTMLButtonElement, row: TrayRow): void {
  const label = row.aside!.label(row.label, row.tag);
  aside.title = label;
  aside.setAttribute("aria-label", label);
}

function inside(node: Element, x: number, y: number): boolean {
  const box = node.getBoundingClientRect();
  return box.width > 0 && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** The same for a sentence of the app, which breaks between its phrases only. */
function phrased<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text: string): HTMLElementTagNameMap[K] {
  const node = element(tag, className);
  setPhrases(node, text);
  return node;
}

export function paragraph(text: string, className = ""): HTMLElement {
  return phrased("p", className, text);
}

function setState(node: HTMLElement, name: string, on: boolean | undefined): void {
  if (on) node.setAttribute(name, "true");
  else node.removeAttribute(name);
}

function button(className: string, label: string, run: () => void): HTMLButtonElement {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", run);
  return node;
}

function iconButton(label: string, name: IconName, run: () => void): HTMLButtonElement {
  const node = button("icon-button", "", run);
  node.title = label;
  node.setAttribute("aria-label", label);
  node.append(icon(name));
  return node;
}
