/**
 * Hiding sheets from the list and showing them again (spec §21).
 *
 * A change is on the page at once and on its way behind it. The page it was
 * made on may be closed and opened again meanwhile, and the sheet may change:
 * so there is one of these for the whole visit, and not one for each page.
 */

import { SerialQueue } from "./serial-queue.ts";

interface SheetVisibilityOptions {
  send(id: string, hidden: boolean): Promise<unknown>;
  /** Puts it into the list and on the page. */
  show(id: string, hidden: boolean): void;
  /** A change did not reach the server, and has been taken back. */
  failed(id: string, error: unknown): void;
}

export class SheetVisibility {
  private readonly turns = new SerialQueue();
  /** What the user wants and what the server holds, for sheets with a change on its way. */
  private readonly wanted = new Map<string, boolean>();
  private readonly stored = new Map<string, boolean>();
  /** Raised by `end()`. */
  private epoch = 0;

  constructor(private readonly options: SheetVisibilityOptions) {}

  /** The server is told one change after the other, and only the last word of several quick ones. */
  change(id: string, hidden: boolean): void {
    const { epoch } = this;
    if (!this.stored.has(id)) this.stored.set(id, !hidden);
    this.wanted.set(id, hidden);
    this.options.show(id, hidden);
    void this.turns.run(async () => {
      if (epoch === this.epoch) await this.send(id, epoch);
    });
  }

  /** A list has arrived that may be older than the changes on their way. */
  keep(listed: (id: string) => boolean | undefined): void {
    for (const [id, hidden] of this.wanted) {
      if (listed(id) === !hidden) this.options.show(id, hidden);
    }
  }

  /** The sheet was deleted: what was still to be said about it does not matter any more. */
  forget(id: string): void {
    this.wanted.delete(id);
    this.stored.delete(id);
  }

  /** The session is over, and with it what is still waiting. What has left already keeps its turn. */
  end(): void {
    this.epoch += 1;
    this.wanted.clear();
    this.stored.clear();
  }

  private async send(id: string, epoch: number): Promise<void> {
    const hidden = this.wanted.get(id);
    const before = this.stored.get(id);
    if (hidden === undefined || before === undefined) return; // told already
    let failed = false;
    let reason: unknown;
    if (hidden !== before) {
      try {
        await this.options.send(id, hidden);
      } catch (error) {
        failed = true;
        reason = error;
      }
      if (epoch !== this.epoch || !this.wanted.has(id)) return;
      if (failed) this.wanted.set(id, before);
      else this.stored.set(id, hidden);
    }
    const now = this.stored.get(id)!;
    if (this.wanted.get(id) !== now) return; // changed again: that has its own turn
    this.wanted.delete(id);
    this.stored.delete(id);
    // Also when it is there already: a list that was asked for before this answer is out of date.
    this.options.show(id, now);
    if (failed) this.options.failed(id, reason);
  }
}
