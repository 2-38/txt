import type { Page } from "@playwright/test";

/** Where the part of the page that can be seen has gone while the keyboard is open. */
interface Seen {
  /** Safari: `offsetTop` says so, but boxes are counted from what can be seen. */
  moved?: number;
  /** Other browsers: boxes are still counted from the top of the layout viewport. */
  panned?: number;
}

/**
 * A software keyboard as a page sees it: the visual viewport gets lower, the
 * page itself does not. Chromium has none of its own under test. Call it
 * before the page is opened (390 × 844); the result opens and closes it.
 */
export async function withKeyboard(page: Page): Promise<(height: number, seen?: Seen) => Promise<void>> {
  await page.addInitScript(() => {
    let panned = 0;
    const viewport = Object.assign(new EventTarget(), { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, pageLeft: 0, scale: 1 });
    Object.defineProperty(viewport, "pageTop", { get: () => window.scrollY + panned });
    Object.defineProperty(window, "visualViewport", { value: viewport });
    Object.assign(window, { showKeyboard: (height: number, seen: { moved?: number; panned?: number }) => {
      panned = seen.panned ?? 0;
      Object.assign(viewport, { height: 844 - height, offsetTop: seen.moved ?? panned });
      for (const type of ["resize", "scroll"]) viewport.dispatchEvent(new Event(type));
    } });
  });
  return (height, seen = {}) => page.evaluate(
    (values) => (window as unknown as { showKeyboard(height: number, seen: object): void }).showKeyboard(...values),
    [height, seen] as [number, object],
  );
}
