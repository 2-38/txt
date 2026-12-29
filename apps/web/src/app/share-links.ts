/**
 * Links to sheets on their way to the server (spec §22).
 *
 * A new link ends the one of its kind before it, and none can be read again
 * from anywhere. Two requests that overtook each other would leave the owner
 * with a dead link: so they go one after the other, whichever page asked.
 */

import type { ShareMode } from "../../../../packages/protocol/src/sheet-share.ts";
import { ApiRequestError } from "./api.ts";
import { t } from "./i18n.ts";
import { SerialQueue } from "./serial-queue.ts";

/** The kinds of link there are, which ones, and how many of each kind have been ended: a server of the version before says the kinds only. */
export interface LinkList { modes: string[]; ids?: string[]; ended?: Record<ShareMode, number> }
/** What a request for a new link takes for granted. Nothing: the server is not told. */
export interface LinkBefore { replaces?: string | null; ended?: number }

const kind = (sheetId: string, mode: ShareMode): string => `${sheetId}:${mode}`;

export class ShareLinks {
  private readonly turns = new SerialQueue();
  /** The last link of each kind that was made here, by its id: the key of the sheet is in a link, and this outlives a lock. */
  private readonly last = new Map<string, string>();
  /** Sheets that were found gone while a link to them may be on its way. */
  private readonly gone = new Set<string>();
  /** How many requests about each kind wait for their turn or for their answer. */
  private readonly undecided = new Map<string, number>();

  /** `make` answers null when it was given up before anything was changed. */
  publish<Link extends { id: string }>(sheetId: string, mode: ShareMode, make: () => Promise<Link | null>): Promise<Link | null> {
    return this.inTurn(sheetId, [mode], async () => {
      this.gone.delete(sheetId);
      const link = await make().catch((error: unknown) => {
        // The one before it may be dead, now or once the request arrives.
        if (error instanceof LinkInDoubt) this.last.delete(kind(sheetId, mode));
        throw error;
      });
      if (link && !this.gone.has(sheetId)) this.last.set(kind(sheetId, mode), link.id);
      return link;
    });
  }

  /** What ends links takes its turn as well: a link on its way must not outlive it. `hasEnded`: whether that answer says that it did. */
  end<T>(sheetId: string, modes: readonly ShareMode[], send: () => Promise<T>, hasEnded: (result: T) => boolean = () => true): Promise<T> {
    const forget = (): void => { for (const mode of modes) this.last.delete(kind(sheetId, mode)); };
    return this.inTurn(sheetId, modes, async () => {
      try {
        const result = await send();
        if (hasEnded(result)) forget();
        return result;
      } catch (error) {
        // Whoever turned it off does not want to be shown a link that may be dead.
        if (error instanceof LinkInDoubt) forget();
        throw error;
      }
    });
  }

  /**
   * A list of the links there are, looked at while it is the turn of a request:
   * one that is not in it has been ended elsewhere, and is not shown any more.
   */
  seen<List extends LinkList>(sheetId: string, list: List): List {
    for (const mode of ["read", "edit"] as const) {
      const id = this.last.get(kind(sheetId, mode));
      if (id !== undefined && !(list.ids?.includes(id) ?? list.modes.includes(mode))) this.last.delete(kind(sheetId, mode));
    }
    return list;
  }

  /** The sheet is gone, and its links with it, also one whose answer is still to come. */
  forget(sheetId: string): void {
    this.gone.add(sheetId);
    for (const mode of ["read", "edit"] as const) this.last.delete(kind(sheetId, mode));
  }

  /** A list of the sheets has arrived: whichever is not in it is gone, also one that is not open. */
  keep(isThere: (sheetId: string) => boolean): void {
    const sheets = [...this.last.keys(), ...this.undecided.keys()].map((key) => key.slice(0, key.lastIndexOf(":")));
    for (const sheetId of new Set(sheets)) if (!isThere(sheetId)) this.forget(sheetId);
  }

  /** Whether something is under way that may end a link of this kind: until that is over, nobody can say that it `works`. */
  isUndecided(sheetId: string, mode: ShareMode): boolean {
    return this.undecided.has(kind(sheetId, mode));
  }

  private async inTurn<T>(sheetId: string, modes: readonly ShareMode[], job: () => Promise<T>): Promise<T> {
    const kinds = modes.map((mode) => kind(sheetId, mode));
    const count = (by: number): void => {
      for (const key of kinds) {
        const left = (this.undecided.get(key) ?? 0) + by;
        if (left > 0) this.undecided.set(key, left);
        else this.undecided.delete(key);
      }
    };
    count(1);
    try {
      return await this.turns.run(job);
    } finally {
      count(-1);
    }
  }

  /** Whether nothing that is known here has ended this link since. */
  works(sheetId: string, mode: ShareMode, link: { id: string }): boolean {
    return this.last.get(kind(sheetId, mode)) === link.id;
  }
}

/** What became of a link is not known, or not what was asked for. `link`: a new one that may have been made all the same, and can be asked for again. */
export class LinkInDoubt<Link> extends Error {
  constructor(message: string, readonly link: Link | null) {
    super(message);
    this.name = "LinkInDoubt";
  }
}

/**
 * The link that a new one takes the place of; null: there is none, after so
 * many that were ended. The server is told, and refuses when that has changed
 * by then: a request that was given up may still arrive, and must neither end a
 * link that has been shown since nor undo that one was turned off.
 * Nothing: a server of the version before does not say, and is not told.
 */
export async function linkBefore(mode: ShareMode, list: () => Promise<LinkList>): Promise<LinkBefore> {
  const { modes, ids, ended } = await list();
  if (!ids) return {};
  const replaces = ids[modes.indexOf(mode)] ?? null;
  return replaces === null ? { replaces, ended: ended?.[mode] } : { replaces };
}

/** Until then a request whose answer was lost has arrived, or never will. */
const ARRIVES_MS = 1_000;

/**
 * Turns the link of a kind off, whichever it is by now, and names it: a
 * request that was given up may still arrive, and must not end a link that has
 * been made since. A server of the version before is told the kind only.
 * Without an answer the server is asked whether there is still one of that kind.
 * One that is there may be dead a moment later: the request can still arrive.
 */
export async function endLink(
  mode: ShareMode, list: () => Promise<LinkList>, send: (id?: string) => Promise<unknown>, wait = ARRIVES_MS,
): Promise<void> {
  const { replaces: id } = await linkBefore(mode, list);
  if (id === null) return;
  // Not everything is off, but the link that was named is dead, or may be soon.
  const inDoubt = (): LinkInDoubt<null> => new LinkInDoubt(t("リンクを無効にできませんでした。通信を確認してください。"), null);
  try {
    await send(id);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status < 500) {
      throw error.status === 412 ? inDoubt() : error; // refused: that is an answer
    }
    await new Promise((resolve) => { setTimeout(resolve, wait); });
    const { modes } = await list().catch(() => { throw inDoubt(); });
    if (modes.includes(mode)) throw inDoubt();
  }
}

/**
 * For a request that ends every link of a sheet: without an answer they may be
 * dead, now or once it arrives. When the sheet is another one by then, they may
 * have been ended elsewhere: that is looked up.
 */
export async function endsAll<T>(send: () => Promise<T>, list: () => Promise<unknown>, failed: string): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (!(error instanceof ApiRequestError) || error.status >= 500) throw new LinkInDoubt(failed, null);
    if (error.status === 412) await list().catch(() => undefined);
    throw error; // refused: that is an answer
  }
}

/**
 * Sends a new link (`send`; null: it was sent before). Without an answer the
 * server is asked which links there are: this one may have been made, and then
 * the one before it is dead, while nobody but this page can tell the new one.
 * So it is when the server finds that the links are others than expected.
 */
export async function sendLink<Link extends { id: string }>(
  link: Link, send: (() => Promise<unknown>) | null, list: () => Promise<{ ids?: string[] }>, wait = ARRIVES_MS,
): Promise<Link> {
  let refusal: ApiRequestError | null = null;
  if (send) {
    try {
      await send();
      return link;
    } catch (error) {
      if (error instanceof ApiRequestError && error.status < 500) {
        if (error.status !== 412) throw error; // refused: that is an answer
        refusal = error;
      }
    }
    if (!refusal) await new Promise((resolve) => { setTimeout(resolve, wait); });
  }
  let found: boolean;
  try {
    const { ids } = await list();
    if (!ids && !refusal) throw new Error("the server does not say");
    found = ids?.includes(link.id) ?? false;
  } catch {
    throw new LinkInDoubt(t("リンクができたか、まだ確認できません。通信を確認してください。"), link);
  }
  if (!found && refusal) throw refusal;
  if (!found) throw new LinkInDoubt<Link>(t("リンクを作れませんでした。もう一度お試しください。"), null);
  return link;
}
