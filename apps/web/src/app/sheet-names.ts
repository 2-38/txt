/**
 * The extra sheets and their names (spec §21).
 *
 * A name is the first line of a sheet: plain text. It lives in this object
 * only — never in localStorage, IndexedDB, the title, the URL or a log — and
 * `wipe()` removes it with the key (lock, logout, account deletion). A switch
 * of sheets keeps it: the same account goes on.
 *
 * The names are read quietly once the page can be used, a few at a time and
 * with a single reader, so that a full list costs neither the first paint nor
 * a crowd of workers. A second look asks only for what has changed.
 */

import type { SheetContent } from "../../../../packages/protocol/src/archive.ts";
import type { api as Api, DocumentResponse } from "./api.ts";
import { t } from "./i18n.ts";
import type { UnlockedVault } from "./vault.ts";

export interface SheetEntry {
  id: string;
  hidden: boolean;
  /** The content from before shared editing is kept and can be put back. */
  hasRecovery: boolean;
}

/** Opens sheets off the main thread, one after the other; holds a key until it is closed. */
export interface SheetReader {
  describe(data: DocumentResponse): Promise<SheetContent>;
  /** What is still being opened fails. */
  close(): void;
}

interface SheetNamesOptions {
  api: Pick<typeof Api, "sheets" | "document" | "listShareModes">;
  openReader(vault: UnlockedVault): SheetReader;
  /** The sheet on the page: it reports about itself with `note()`. */
  openSheet?(): string | undefined;
  /** The list has changed or, with `id`, only the name of that sheet. */
  onChange(id?: string): void;
}

const RETRY_MS = 30_000;
/** Coming back to the page asks for the list again, but not at every glance. */
const RETURN_MS = 3_000;
/** So many sheets are fetched at the same time. */
const AT_ONCE = 4;
/** So long a person who wants a blank sheet waits for names that may turn out to be one. */
const BLANK_WAIT_MS = 1_000;

/** A sign that turns the direction of writing turns only the text it stands in, not the bar. */
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/gu;

/** Two names that look the same are the same: signs that cannot be seen make no difference. */
const looksLike = (name: string): string =>
  name.normalize("NFC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/\s+/gu, " ").trim();

function sheetHeading({ preview, hasMedia }: SheetContent): string {
  return preview.replace(DIRECTION, "") || (hasMedia ? t("添付") : t("白紙のシート"));
}

export class SheetNames {
  /** Oldest first, hidden ones included. */
  entries: SheetEntry[] = [];
  limit = 8;
  /** Whether the server has answered once; until then nothing is claimed. */
  listed = false;

  private vault: UnlockedVault | null = null;
  private readonly contents = new Map<string, SheetContent & { etag?: string }>();
  private readonly unreadable = new Set<string>();
  /** Known to have been handed to someone with a link. */
  private readonly shared = new Set<string>();
  /** Raised by `wipe()`: answers to older questions are thrown away. */
  private epoch = 0;
  /** Raised by every change made here, which a list on its way does not know. */
  private revision = 0;
  private pass: Promise<void> | null = null;
  /** Whether that pass leaves out the names that are known already. */
  private passIsShort = false;
  /** The answer to the last question for the list, whatever it was. */
  listing: Promise<void> = Promise.resolve();
  private askedAt = Number.NEGATIVE_INFINITY;
  private readonly waiting = new Set<() => void>();
  /** Every reader that is open: a key is in each of them. */
  private readonly readers = new Set<SheetReader>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: SheetNamesOptions) {}

  /** A session has started. Another account begins with nothing. */
  open(vault: UnlockedVault): void {
    if (this.vault?.accountId !== vault.accountId) this.wipe();
    this.vault = vault;
  }

  wipe(): void {
    this.epoch += 1;
    this.vault = null;
    this.entries = [];
    this.listed = false;
    this.contents.clear();
    this.unreadable.clear();
    this.shared.clear();
    this.pass = null;
    this.askedAt = Number.NEGATIVE_INFINITY;
    for (const reader of [...this.readers]) this.closeReader(reader);
    clearTimeout(this.retryTimer);
    for (const done of [...this.waiting]) done(); // no name will arrive any more
  }

  entry(id: string | undefined): SheetEntry | undefined {
    return this.entries.find((entry) => entry.id === id);
  }

  /** null: not read yet. */
  nameOf(id: string): string | null {
    const content = this.contents.get(id);
    if (content) return sheetHeading(content);
    if (!this.unreadable.has(id)) return null;
    return t("追加シート {number}", { number: String(this.entries.findIndex((entry) => entry.id === id) + 1) });
  }

  /** Which one of the sheets that go by the same name it is, oldest first and hidden ones included. null: the only one. */
  twin(id: string): { number: number; total: number } | null {
    const nameOf = (sheet: string): string | null => {
      const name = this.nameOf(sheet);
      return name === null ? null : looksLike(name);
    };
    const name = nameOf(id);
    const twins = name === null ? [] : this.entries.filter((entry) => nameOf(entry.id) === name);
    const at = twins.findIndex((entry) => entry.id === id);
    return at < 0 || twins.length < 2 ? null : { number: at + 1, total: twins.length };
  }

  /** The version whose name this is. undefined: not read, or written here since. */
  etagOf(id: string): string | undefined {
    return this.contents.get(id)?.etag;
  }

  /** The text behind the name, cut short. */
  moreOf(id: string): string {
    return this.contents.get(id)?.more.replace(DIRECTION, "") ?? "";
  }

  isBlank(id: string): boolean {
    return this.contents.get(id)?.blank === true;
  }

  /** What the open sheet holds now. */
  note(id: string, content: SheetContent): void {
    this.contents.set(id, content);
  }

  /** A sheet that was just made here. */
  add(id: string): void {
    if (this.entry(id)) return;
    this.revision += 1;
    this.entries = [...this.entries, { id, hidden: false, hasRecovery: false }];
  }

  /** A sheet that was deleted: it is nowhere any more, and takes up no place. */
  remove(id: string): void {
    this.revision += 1;
    this.entries = this.entries.filter((entry) => entry.id !== id);
    this.forget(id);
    this.options.onChange();
  }

  private forget(id: string): void {
    this.contents.delete(id);
    this.unreadable.delete(id);
    this.shared.delete(id);
  }

  change(id: string, fields: Partial<Omit<SheetEntry, "id">>): void {
    this.revision += 1;
    this.entries = this.entries.map((entry) => (entry.id === id ? { ...entry, ...fields } : entry));
    this.options.onChange();
  }

  /** Asks for the list, then reads every name that is not known or (unless `short`) not current. */
  refresh(short = false): Promise<void> {
    if (!this.pass || (this.passIsShort && !short)) {
      const start = (): Promise<void> => this.run(short);
      const pass = (this.pass?.then(start) ?? start()).finally(() => { if (this.pass === pass) this.pass = null; });
      this.pass = pass;
      this.passIsShort = short;
    }
    return this.pass;
  }

  /** Only the list; the names are read behind it. */
  ask(): Promise<void> {
    void this.refresh();
    return this.listing;
  }

  /** Back online: asks again where the list could not be had. */
  retry(): void {
    if (this.vault && !this.listed) void this.refresh();
  }

  /** Back on the page: another device may have added a sheet or hidden one. */
  lookAgain(): void {
    if (this.vault && performance.now() - this.askedAt > RETURN_MS) void this.refresh(true);
  }

  /**
   * A blank sheet that may be written on as if it were new. Someone who holds
   * a link to it would read what is written next, so anything that cannot be
   * confirmed right now counts as "no". It waits for names that are still on
   * their way only as long as they could name one, and not for long — unless
   * all sheets are in use, where a new one is out of the question.
   */
  async findBlank(openSheet?: string): Promise<string | undefined> {
    if (!this.listed) await this.ask();
    const full = this.entries.length >= this.limit;
    const until = performance.now() + BLANK_WAIT_MS;
    const refused = new Set([openSheet]);
    for (;;) {
      const open = this.entries.filter(({ id, hidden, hasRecovery }) => !hidden && !hasRecovery && !refused.has(id));
      const blank = open.find(({ id }) => this.isBlank(id));
      if (blank) {
        if (await this.isUnused(blank.id)) return blank.id;
        refused.add(blank.id);
        continue;
      }
      const left = full ? Number.POSITIVE_INFINITY : until - performance.now();
      const unread = (full ? this.entries : open).some(({ id }) => id !== openSheet && this.nameOf(id) === null);
      if (!unread || !this.pass || left <= 0) return undefined;
      await this.nextName(left);
    }
  }

  /**
   * Where a blank sheet is that `findBlank` leaves alone: in the list, but
   * someone was given a link to it, or hidden.
   */
  get blankLeft(): "shared" | "hidden" | undefined {
    const blank = this.entries.filter(({ id }) => this.isBlank(id));
    if (blank.some(({ id, hidden, hasRecovery }) => !hidden && (hasRecovery || this.shared.has(id)))) return "shared";
    return blank.some(({ hidden }) => hidden) ? "hidden" : undefined;
  }

  /** Blank on the server as well, in the list, never shared. undefined: nobody could be asked. */
  async isUnused(id: string): Promise<boolean | undefined> {
    const vault = this.vault;
    const epoch = this.epoch;
    if (!vault) return undefined;
    try {
      const [{ sheets }, { modes }, { data }] = await Promise.all([
        this.options.api.sheets(),
        this.options.api.listShareModes(id),
        this.options.api.document(undefined, id),
      ]);
      const entry = sheets.find((sheet) => sheet.id === id);
      if (epoch !== this.epoch) return undefined;
      if (modes.length > 0) this.shared.add(id);
      if (!entry || entry.hidden || entry.hasRecovery || modes.length > 0) return false;
      const reader = this.openReader(vault);
      try {
        return (await reader.describe(owned(data, id, vault))).blank && epoch === this.epoch;
      } finally {
        this.closeReader(reader);
      }
    } catch {
      return undefined;
    }
  }

  private openReader(vault: UnlockedVault): SheetReader {
    const reader = this.options.openReader(vault);
    this.readers.add(reader);
    return reader;
  }

  private closeReader(reader: SheetReader): void {
    if (this.readers.delete(reader)) reader.close();
  }

  /** Resolves with the next name that arrives, at the end of the pass, at `wipe()`, or after `ms`. */
  private nextName(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = Number.isFinite(ms) ? setTimeout(() => done(), ms) : undefined;
      const done = (): void => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      this.waiting.add(done);
      void this.pass?.then(done);
    });
  }

  private async run(short: boolean): Promise<void> {
    const { epoch, vault } = this;
    if (!vault) return;
    this.listing = this.list(epoch);
    await this.listing;
    if (epoch !== this.epoch || !this.listed) return;
    const open = this.options.openSheet?.();
    const wanted = [...this.entries]
      .filter(({ id }) => id !== open && !(short && this.contents.has(id)))
      .sort((a, b) => Number(a.hidden) - Number(b.hidden));
    if (wanted.length === 0) return;

    const reader = this.openReader(vault);
    const readOn = async (): Promise<void> => {
      for (let next = wanted.shift(); next && epoch === this.epoch; next = wanted.shift()) {
        await this.read(next.id, reader, vault, epoch);
      }
    };
    try {
      await Promise.all(Array.from({ length: AT_ONCE }, readOn));
    } finally {
      this.closeReader(reader);
    }
  }

  private async list(epoch: number): Promise<void> {
    clearTimeout(this.retryTimer);
    this.askedAt = performance.now();
    try {
      let revision: number;
      do {
        revision = this.revision;
        const { sheets, limit } = await this.options.api.sheets();
        if (epoch !== this.epoch) return;
        if (revision === this.revision) [this.entries, this.limit] = [sheets, limit];
      } while (revision !== this.revision);
    } catch {
      if (epoch === this.epoch && !this.listed) this.retryTimer = setTimeout(() => void this.refresh(), RETRY_MS);
      return;
    }
    this.listed = true;
    // Deleted on another device: their names go as well.
    const open = this.options.openSheet?.();
    for (const id of [...this.contents.keys()]) if (id !== open && !this.entry(id)) this.forget(id);
    this.options.onChange();
  }

  private async read(id: string, reader: SheetReader, vault: UnlockedVault, epoch: number): Promise<void> {
    const before = this.contents.get(id);
    // Written meanwhile by the page itself: that is newer than this answer.
    const outdated = (): boolean => epoch !== this.epoch || this.contents.get(id) !== before;
    try {
      const { data, etag, notModified } = await this.options.api.document(before?.etag, id);
      if (notModified || outdated()) return;
      const content = await reader.describe(owned(data, id, vault));
      if (outdated()) return;
      this.contents.set(id, { ...content, etag });
      this.unreadable.delete(id);
    } catch {
      if (outdated() || before) return;
      this.unreadable.add(id);
    }
    this.options.onChange(id);
    for (const done of [...this.waiting]) done();
  }
}

function owned(data: DocumentResponse | undefined, id: string, vault: UnlockedVault): DocumentResponse {
  if (!data || data.documentId !== id || data.accountId !== vault.accountId) throw new Error("not this account's sheet");
  return data;
}
