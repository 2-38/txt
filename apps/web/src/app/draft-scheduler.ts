/**
 * Schedules the encrypted local draft (spec §9.8, §10.6).
 *
 * Serialising and encrypting the whole document is not something to do on
 * every keystroke. Changes are coalesced: the first change after a write opens
 * a short window, and one snapshot of the latest content is taken when it
 * closes — so continuous typing still persists once per window.
 *
 * Writes are strictly ordered. A snapshot is captured synchronously (it must
 * describe the document as it is right now) but stored by a single drain
 * loop: at most one write is in flight, a newer snapshot replaces an older one
 * that has not started, and a clear always lands after the write in flight.
 * Without that ordering an older draft could finish last and resurrect
 * content the server already holds.
 */

type Job = () => Promise<void>;

/** So long after a failed write the next one is made, also when nobody types: a full device may have room again. */
const AGAIN_MS = 5_000;

export class DraftScheduler {
  private readonly delayMs: number;
  private readonly capture: () => Job;
  private readonly clearDraft: Job;
  private readonly onDurable?: (durable: boolean) => void;
  private readonly onRefused?: (refused: boolean) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private againTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private pending: Job | null = null;
  private draining: Promise<void> | null = null;
  /** The newest snapshot did not reach the device. */
  private failed = false;
  /** What is there now is not what `capture` was made for. */
  private cancelled = false;

  constructor(options: {
    /** Length of the coalescing window. */
    delayMs: number;
    /** Snapshots the document now; the returned job stores that snapshot. */
    capture: () => Job;
    /** Deletes the stored draft. */
    clear: Job;
    onDurable?: (durable: boolean) => void;
    /** The device has begun, or ceased, to refuse the text. */
    onRefused?: (refused: boolean) => void;
  }) {
    this.delayMs = options.delayMs;
    this.capture = options.capture;
    this.clearDraft = options.clear;
    this.onDurable = options.onDurable;
    this.onRefused = options.onRefused;
  }

  /** The device could not store the text: it is only on the page. */
  get refused(): boolean {
    return this.failed;
  }

  /** The device has the text as it is at this moment, and nothing is being written. */
  get isStored(): boolean {
    return !this.failed && !this.dirty && this.pending === null && this.draining === null;
  }

  /** A committed change happened; persist it within one window. */
  noteChange(): void {
    this.cancelled = false;
    this.dirty = true;
    this.onDurable?.(false);
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.delayMs);
  }

  /** The text is as it was, but something that is kept with it has changed. */
  noteDetail(): void {
    this.cancelled = false;
    this.dirty = true;
    this.schedule();
  }

  /**
   * Persists outstanding changes now (page hidden, lock, shutdown), and once
   * more what could not be written before. False: the device does not hold all
   * of the text.
   */
  async flush(): Promise<boolean> {
    this.cancelTimer();
    if (this.dirty || this.failed) {
      this.dirty = false;
      this.pending = this.capture();
    }
    await this.drain();
    // What was typed while the snapshot was being written is not in it.
    return !this.failed && !this.dirty;
  }

  /** Whether the device has what is there now. What is typed while it is written makes no difference. */
  async store(): Promise<boolean> {
    await this.flush();
    return !this.failed;
  }

  /** The server holds the content: drop the draft and any unwritten snapshot. */
  clear(): Promise<void> {
    this.cancelTimer();
    this.dirty = false;
    this.setFailed(false); // also while the draft is still being deleted
    this.pending = this.clearDraft;
    return this.drain();
  }

  /**
   * Forgets changes that have not been captured yet. Used when the document
   * behind `capture` is going away: a late snapshot would describe whatever
   * replaced it. A snapshot already captured is still written.
   */
  cancel(): void {
    this.cancelTimer();
    this.cancelled = true;
    this.dirty = false;
    this.failed = false;
  }

  private cancelTimer(): void {
    for (const timer of [this.timer, this.againTimer]) if (timer !== null) clearTimeout(timer);
    this.timer = this.againTimer = null;
  }

  private setFailed(failed: boolean): void {
    if (failed === this.failed) return;
    this.failed = failed;
    if (!this.cancelled) this.onRefused?.(failed);
  }

  private tryAgainLater(): void {
    if (this.cancelled || this.againTimer !== null) return;
    this.againTimer = setTimeout(() => {
      this.againTimer = null;
      void this.flush();
    }, AGAIN_MS);
  }

  private drain(): Promise<void> {
    if (this.draining) return this.draining;
    if (!this.pending) return Promise.resolve();
    // The loop starts on a later microtask, after `draining` is assigned, so
    // its cleanup can never run before the assignment and leave a finished
    // promise behind for later callers to wait on.
    const run = Promise.resolve().then(async () => {
      let stored = false;
      try {
        while (this.pending) {
          const job = this.pending;
          this.pending = null;
          // A draft is best effort (§10.6): a failed write must not stop the
          // ones after it.
          try {
            await job();
            stored = true;
          } catch {
            stored = false;
          }
          this.setFailed(!stored && job !== this.clearDraft);
        }
      } finally {
        this.draining = null;
        if (this.failed) this.tryAgainLater();
        if (stored && !this.dirty) this.onDurable?.(true);
      }
    });
    this.draining = run;
    return run;
  }
}
