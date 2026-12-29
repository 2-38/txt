/**
 * What ended while nobody waited for it has to be told where it can be seen
 * (spec §21). A question or a list may come up over the words at any moment,
 * take their place, or go again before anyone looks.
 */

const LOOK_MS = 50;

export interface NoticePlace {
  /** The page still belongs to whoever is to be told, and the words are still true. */
  isHere(): boolean;
  /** Nothing covers the place, and no other words stand there. */
  isFree(): boolean;
  tell(): void;
  /** The words are there, and nothing covers them. */
  isInSight(): boolean;
  /** Takes the words away, as far as they are still there. */
  withdraw(): void;
}

/** Tells it once the place is free, and again until it could be read for `readingMs` on end. Whoever comes next is not told. */
export async function tellUntilRead(place: NoticePlace, readingMs: number): Promise<void> {
  const look = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, LOOK_MS); });
  for (;;) {
    while (place.isHere() && !place.isFree()) await look();
    if (!place.isHere()) break;
    place.tell();
    const since = performance.now();
    while (place.isHere() && place.isInSight()) {
      await look();
      // Asked before the next look: a toast goes by itself at this moment.
      if (place.isHere() && performance.now() - since >= readingMs) return;
    }
  }
  place.withdraw();
}
