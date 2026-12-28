/**
 * Links to sheets on their way to the server (spec §22).
 *
 * A new link ends the one of its kind before it, and none can be read again
 * from anywhere. Two requests that overtook each other would leave the owner
 * with a dead link: so they go one after the other, whichever page asked.
 */

import type { ShareMode } from "../../../../packages/protocol/src/sheet-share.ts";
import { SerialQueue } from "./serial-queue.ts";

const kind = (sheetId: string, mode: ShareMode): string => `${sheetId}:${mode}`;

export class ShareLinks {
  private readonly turns = new SerialQueue();
  /** The last link of each kind that was made here, by its mark: the key of the sheet is in a link, and this outlives a lock. */
  private readonly last = new Map<string, symbol>();
  private readonly marks = new WeakMap<object, symbol>();

  /** `make` answers null when it was given up before anything was changed. */
  publish<Link extends object>(sheetId: string, mode: ShareMode, make: () => Promise<Link | null>): Promise<Link | null> {
    return this.turns.run(async () => {
      const link = await make();
      if (link) {
        const mark = Symbol();
        this.marks.set(link, mark);
        this.last.set(kind(sheetId, mode), mark);
      }
      return link;
    });
  }

  /** What ends links takes its turn as well: a link on its way must not outlive it. */
  end<T>(sheetId: string, modes: readonly ShareMode[], send: () => Promise<T>): Promise<T> {
    return this.turns.run(async () => {
      const result = await send();
      for (const mode of modes) this.last.delete(kind(sheetId, mode));
      return result;
    });
  }

  /** Whether nothing done here has ended this link since. */
  works(sheetId: string, mode: ShareMode, link: object): boolean {
    const mark = this.marks.get(link);
    return mark !== undefined && this.last.get(kind(sheetId, mode)) === mark;
  }
}
