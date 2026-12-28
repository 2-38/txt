/**
 * Japanese has no spaces, so a browser may break a line inside a word
 * (「ま／で」). `word-break: auto-phrase` prevents that in Chromium only. Here
 * the places where a line may end are put into the sentence itself, as `<wbr>`:
 * the text stays the same for a screen reader, a copy or a test, and
 * styles.css forbids every other break (`.phrases`).
 *
 * A phrase ends where kana is followed by anything else (今までの|復旧キーは|
 * 使えなくなります。) and after punctuation, but not inside a word such as
 * 取り込む or やり直す. Written for the sentences of this app, not for any text.
 */
const PHRASE_END =
  /(?<=[ぁ-ん、。）」・])(?<![\p{sc=Han}や][りみきいお])(?=[^ぁ-んー、。）」・…:\s])|(?<=[、。・])(?=[ぁ-ん])/u;

export function phrasesOf(text: string): string[] {
  return text.split(PHRASE_END);
}

/** Puts one of the app's own sentences into `node`. */
export function setPhrases(node: HTMLElement, text: string): void {
  node.classList.add("phrases");
  node.replaceChildren(...phrasesOf(text).flatMap((part, index) => (index === 0 ? [part] : [document.createElement("wbr"), part])));
}
