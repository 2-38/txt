/**
 * A key that opens a sheet from a list is often still down when the caret
 * reaches the text, and the keyboard goes on repeating it (spec §4.2). Those
 * repeats were never meant for the text: a key that first went down outside
 * `surface` writes nothing into it until it comes up again.
 *
 * Input of an input method is not looked at, let alone stopped (spec §9.4).
 */
export function keepHeldKeysOut(surface: HTMLElement): void {
  const outside = new Set<string>();
  const inText = (event: KeyboardEvent): boolean => event.target instanceof Node && surface.contains(event.target);
  document.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (!event.repeat) {
      if (inText(event)) outside.delete(event.code);
      else outside.add(event.code);
    } else if (outside.has(event.code) && inText(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  document.addEventListener("keyup", (event) => { outside.delete(event.code); }, true);
}
