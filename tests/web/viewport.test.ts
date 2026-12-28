/** Where the bar has to stand while the software keyboard is open (spec §4.2). */
import { afterEach, describe, expect, it, vi } from "vitest";

import { coveredBy, keyboardOpen, liftFor } from "../../apps/web/src/app/viewport.ts";

describe("the bar on the software keyboard", () => {
  // Read from the browsers. Safari counts boxes from what can be seen, others
  // from the layout viewport; from the top of the page both say the same.
  it.each([
    ["Safari on iOS 27", 416, 2109, 2109, 376, 40],
    ["Safari on iOS 18.6", 340, 1978, 1978, 321, 19],
    ["Safari on iOS 26.5", 435, 1404, 1404, 376, 59],
    ["Chromium", 714, 1811, 2109, 376, 40],
    ["not scrolled", 844, 0, 0, 508, 336],
    ["already above the keys", 300, 900, 900, 376, 0],
  ])("%s", (_, bottom, scrollY, pageTop, height, lift) => {
    expect(liftFor(bottom, scrollY, { pageTop, height })).toBe(lift);
  });

  it("is told apart from a browser toolbar", () => {
    expect(keyboardOpen(844, 508)).toBe(true);
    expect(keyboardOpen(844, 810)).toBe(false); // a toolbar on its way in
    expect(keyboardOpen(664, 744)).toBe(false); // the toolbar has gone
    expect(keyboardOpen(390, 175)).toBe(true);
  });
});

describe("what the editor keeps free below the line being written", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const covered = (at: { page?: number; height: number; offsetTop: number; pageTop: number; scrollY: number; barTop: number; onKeyboard: boolean }): number => {
    const { page = 714, height, offsetTop, pageTop, scrollY, barTop, onKeyboard } = at;
    vi.stubGlobal("window", { scrollY, visualViewport: { height, offsetTop, pageTop, scale: 1 } });
    vi.stubGlobal("document", { documentElement: { clientHeight: page } });
    return coveredBy({
      offsetHeight: 57,
      classList: { contains: () => onKeyboard },
      getBoundingClientRect: () => ({ top: barTop, bottom: barTop + 57 }),
    } as unknown as HTMLElement);
  };

  // The editor looks from 0 to the height of the visual viewport.
  it.each([
    ["the bar at the edge of the page", { height: 714, offsetTop: 0, pageTop: 0, scrollY: 0, barTop: 657, onKeyboard: false }, 85],
    ["the bar on the keyboard", { height: 376, offsetTop: 338, pageTop: 581, scrollY: 581, barTop: 319, onKeyboard: true }, 85],
    // Safari a moment after the page was scrolled by 516: the bar is told at its old place.
    ["the page has just been scrolled", { height: 376, offsetTop: 0, pageTop: 0, scrollY: 516, barTop: -197, onKeyboard: true }, 85],
    ["a phone on its side, the bar behind the keys", { page: 390, height: 175, offsetTop: 0, pageTop: 0, scrollY: 0, barTop: 333, onKeyboard: false }, 28],
    // Other browsers count boxes from the layout viewport, which the editor does not know.
    ["Chromium, moved to the lower part of the page", { page: 844, height: 508, offsetTop: 336, pageTop: 836, scrollY: 500, barTop: 787, onKeyboard: true }, 85 - 336],
  ])("%s", (_, at, wanted) => {
    expect(covered(at)).toBe(wanted);
  });
});
