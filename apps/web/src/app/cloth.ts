/**
 * The cloth of the entrance (spec §4.2): `#gate` and `#intro` each hold one
 * sheet of it (`.hanging`). How it looks and moves is in `static/cloth.css`;
 * this module only decides when it hangs, falls and lifts.
 */

import { cancelExit, playExit, replayEnter } from "./motion.ts";

/** `--cloth` in styles.css. */
const CLOTH = "#ff5f0f";

/** The browser's own bar continues the cloth, or the paper once the page is open. */
function tintBrowserBar(cloth: boolean): void {
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.content = cloth ? CLOTH : (meta.dataset.paper ?? CLOTH);
  }
}

/** Hangs the cloth of `layer`; it falls from above when there was a page to cover. */
export function hangCloth(layer: HTMLElement, falls: boolean): void {
  // It may still be on its way up from the last time.
  cancelExit(layer);
  layer.classList.remove("is-falling");
  layer.inert = false;
  const anew = falls || layer.hidden;
  layer.hidden = false;
  if (anew) layer.scrollTop = 0; // from its first word
  if (falls) replayEnter(layer, "is-falling");
  tintBrowserBar(true);
}

/**
 * Lifts the cloth away from the page, which is already there underneath and
 * takes input from this moment on.
 *
 * The end is given by the animation of the sheet itself. The timer behind it
 * only covers a tab in the background: it starts before the first frame, so a
 * short one would cut the movement off while the page is busy opening.
 */
export function liftCloth(layer: HTMLElement): void {
  if (layer.hidden) return;
  layer.inert = true;
  layer.classList.remove("is-falling");
  void playExit(layer, "is-leaving", 1200, layer.querySelector<HTMLElement>(".hanging") ?? layer)
    // Shown again in the meantime (locked at once): the bar keeps its colour.
    .then(() => { if (layer.hidden) tintBrowserBar(false); });
}
