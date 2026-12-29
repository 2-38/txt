/**
 * Keeps the layers at the bottom edge on top of the software keyboard
 * (spec §4.2). A phone shrinks the visual viewport only, so a fixed layer
 * would stay behind the keys.
 *
 * Two lengths are handed to styles.css: `--keyboard`, on each of `layers`
 * alone — the page also moves while the user writes, and that must not cost a
 * new style for the whole text —, and `--bar`, the real height of the bar,
 * which grows with larger text. The editor is never touched; the page itself
 * keeps the line being written clear of the bar (`coveredBy`, scroll padding).
 */

/** Less than this is a browser toolbar on its way in or out, not a keyboard. */
const LEAST_KEYBOARD_PX = 40;
/** With less than this left above the keys (a phone on its side) every line counts more than the bar. */
const LEAST_SEEN_PX = 200;
/** The line that is written stays this far above the bar: about one more line. */
const CLEAR_PX = 28;
/** The class of the bar while it stands on the keyboard. */
const ON_KEYBOARD = "on-keyboard";
/** The way up of the keyboard. */
const COMES_UP_MS = 1_000;
/** The way out of the keyboard, until the browser tells the new size. */
const LEAVES_MS = 700;

type Seen = Pick<VisualViewport, "pageTop" | "height">;

const zoomed = (viewport: VisualViewport): boolean => Math.abs(viewport.scale - 1) > 0.01;

/**
 * The lower edge of what can be seen, in the terms of `getBoundingClientRect`.
 * By way of the top of the page: Safari counts boxes from what can be seen,
 * other browsers from the layout viewport, whatever `offsetTop` says.
 */
const seenTo = ({ pageTop, height }: Seen, scrollY: number): number => pageTop + height - scrollY;

export function keyboardOpen(pageHeight: number, seenHeight: number): boolean {
  return pageHeight - seenHeight >= LEAST_KEYBOARD_PX;
}

/** How far a layer that ends at `bottom` has to rise to stand on the keyboard. */
export function liftFor(bottom: number, scrollY: number, viewport: Seen): number {
  return Math.max(0, Math.round(bottom - seenTo(viewport, scrollY)));
}

/**
 * From the lower edge of what can be seen up to the bar and a little more; 0
 * while zoomed in. For the editor, which takes boxes to be counted from what
 * can be seen: other browsers than Safari count from `offsetTop` above it.
 */
export function coveredBy(bar: HTMLElement): number {
  const viewport = window.visualViewport;
  if (!viewport || zoomed(viewport) || bar.offsetHeight === 0) return 0;
  const { height, offsetTop, pageTop } = viewport;
  const above = Math.abs(pageTop - window.scrollY - offsetTop) < 1 ? offsetTop : 0;
  const behindKeys = !bar.classList.contains(ON_KEYBOARD) && keyboardOpen(document.documentElement.clientHeight, height);
  // By its height and not by its place: when the page has just been scrolled,
  // Safari still tells the old place, and the next letter would scroll again.
  return (behindKeys ? 0 : bar.offsetHeight) + CLEAR_PX - above;
}

/**
 * How far a line that is being written has to rise when something above it has
 * grown: 0 while it can be seen, else to where `coveredBy` would bring it.
 */
export function liftClearOf(bar: HTMLElement, line: DOMRect): number {
  const viewport = window.visualViewport;
  const edge = viewport ? seenTo(viewport, window.scrollY) : Infinity;
  // Down to the bar, or to the keys where the bar is behind them.
  const seen = viewport && (zoomed(viewport) || bar.offsetHeight === 0) ? edge : Math.min(edge, bar.getBoundingClientRect().top);
  return line.bottom > seen ? line.bottom - seen + CLEAR_PX : 0;
}

/** `onRise`: the keyboard has come up, perhaps over the line with the caret. */
export function followKeyboard(bar: HTMLElement, layers: HTMLElement[], onRise: () => void): { readonly isOpen: boolean; leaves(): void } {
  const viewport = window.visualViewport;
  const root = document.documentElement;
  let frame = 0;
  let lift = 0;
  /** What is left above the open keyboard; 0 while there is none. */
  let left = 0;
  let page = 0;
  let cameUpAt = 0;
  let leavesUntil = 0;
  const place = (height: number, next: number): void => {
    const { clientHeight } = root;
    if (left === 0 || clientHeight !== page) cameUpAt = performance.now(); // or the phone was turned
    page = clientHeight;
    // It can come up in several steps.
    const rises = height > 0 && height !== left && performance.now() - cameUpAt < COMES_UP_MS;
    if (height !== left) {
      left = height;
      bar.classList.toggle(ON_KEYBOARD, left >= LEAST_SEEN_PX);
      // Room to scroll the last line clear where the 40vh below it are less
      // than the keyboard. The page keeps this length while it is scrolled.
      document.body.style.paddingBottom = left > 0 ? `max(0px, ${page - left + CLEAR_PX}px - 40vh)` : "";
    }
    if (next !== lift) {
      lift = next;
      for (const layer of layers) layer.style.setProperty("--keyboard", `${lift}px`);
    }
    // Not for a later change: size and lift also change while the page is
    // scrolled, and whoever reads another place must not be taken back.
    if (rises) onRise();
  };
  const measure = (): void => {
    frame = 0;
    if (!viewport) return;
    // Zoomed in, the bar stays where it is.
    if (bar.hidden || zoomed(viewport) || !keyboardOpen(root.clientHeight, viewport.height)) return place(0, 0);
    if (performance.now() < leavesUntil) return;
    // Pulled past the end of the page, Safari tells only what is left of the page.
    const past = left > 0 && viewport.pageTop + viewport.height >= root.scrollHeight - 1;
    // Measured on the bar itself: where its edge would be without the lift.
    const height = past ? left : viewport.height;
    place(height, height < LEAST_SEEN_PX ? 0 : liftFor(bar.getBoundingClientRect().bottom + lift, window.scrollY, viewport));
  };
  const ask = (): void => { frame ||= requestAnimationFrame(measure); };
  viewport?.addEventListener("resize", ask);
  viewport?.addEventListener("scroll", ask);
  new ResizeObserver(() => {
    if (bar.offsetHeight > 0) root.style.setProperty("--bar", `${bar.offsetHeight}px`);
    ask();
  }).observe(bar, { box: "border-box" });
  return {
    /** Also while the page is zoomed in, where the bar does not stand on it. */
    get isOpen() {
      return viewport !== null && keyboardOpen(root.clientHeight, viewport.height * viewport.scale);
    },
    /**
     * Something is about to take the focus, and with it the keyboard. Safari
     * tells the new size only once that has gone: until then a list would
     * stand high above its place, and then drop under the finger.
     */
    leaves() {
      if (left === 0) return;
      leavesUntil = performance.now() + LEAVES_MS;
      place(0, 0);
      window.setTimeout(ask, LEAVES_MS + 20); // it may have stayed
    },
  };
}
