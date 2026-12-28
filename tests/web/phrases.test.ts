/**
 * Where a sentence of the app may break (spec §4.2). Browsers other than
 * Chromium break Japanese inside a word, so the places are chosen here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { phrasesOf } from "../../apps/web/src/app/phrases.ts";

describe("phrases of the app's sentences", () => {
  it.each([
    ["今までの復旧キーは使えなくなります。", ["今までの", "復旧キーは", "使えなくなります。"]],
    ["リンクを持つ人は、このシートを開けます。", ["リンクを", "持つ", "人は、", "この", "シートを", "開けます。"]],
    ["端末内の文章を取り込む", ["端末内の", "文章を", "取り込む"]],
    ["空にしたシートはまた使えます。", ["空にした", "シートはまた", "使えます。"]],
    ["やり直してください。", ["やり直してください。"]],
    ["{date} まで", ["{date} まで"]],
    ["Nobody can open it.", ["Nobody can open it."]],
  ])("%s", (sentence, phrases) => {
    expect(phrasesOf(sentence)).toEqual(phrases);
    expect(phrasesOf(sentence).join("")).toBe(sentence); // nothing is lost
  });

  it("the words of the entrance break there before any script has run", () => {
    const html = readFileSync(new URL("../../apps/web/static/index.html", import.meta.url), "utf8");
    for (const id of ["gate-title", "gate-body"]) {
      const [, tag, words] = new RegExp(`<(\\w+[^>]*id="${id}"[^>]*)>(.*?)</`, "su").exec(html)!;
      expect(tag, id).toMatch(/class="[^"]*\bphrases\b/u);
      expect(words!.trim(), id).toBe(phrasesOf(words!.trim().replaceAll("<wbr>", "")).join("<wbr>"));
    }
  });

  it("no phrase begins with a sign that must not stand at the start of a line", () => {
    for (const phrase of phrasesOf("共同編集用リンクを作成（1件）、保存日時・添付。もう一度、押してください…")) {
      expect(phrase).not.toMatch(/^[、。）」・…ー]/u);
    }
  });
});
