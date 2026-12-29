/**
 * What becomes of the text that closed tabs left on this device (spec §10.6):
 * nothing nobody has seen is dropped, nothing doubtful goes onto a sheet
 * without a question.
 */
import { describe, expect, it } from "vitest";

import { sortLeftDrafts } from "../../apps/web/src/app/left-drafts.ts";
import type { LeftText } from "../../apps/web/src/app/left-drafts.ts";
import type { DocumentModel } from "../../packages/protocol/src/document.ts";

const MEDIA = "33333333-3333-4333-8333-333333333333";

function docOf(text: string, mediaId?: string): DocumentModel {
  const blocks: DocumentModel["blocks"] = [{ id: crypto.randomUUID(), type: "text", text }];
  if (mediaId) blocks.push({ id: crypto.randomUUID(), type: "media", mediaId });
  return {
    schemaVersion: 1,
    blocks,
    media: mediaId ? {
      [mediaId]: {
        kind: "image", name: "a.png", mime: "image/png", plainBytes: 1, cryptoFormat: 1, chunkBytes: 1,
        chunkCount: 1, noncePrefix: "AAAAAAAAAAA", fileKey: "A".repeat(43),
      },
    } : {},
  };
}

let saved = 0;
const left = (text: string, over: Partial<LeftText> & { media?: string } = {}): LeftText => ({
  sceneId: crypto.randomUUID(), draftId: crypto.randomUUID(), documentJson: "", baseEtag: '"r5"', mutationIds: [],
  savedAt: --saved, provisional: false, gone: true, model: docOf(text, over.media), ...over,
});

const sheet = (over: Partial<Parameters<typeof sortLeftDrafts>[1]> = {}) => ({
  document: docOf("first\nsecond"), etag: '"r5"', mutationId: "saved-by", hasOwnDraft: false, isShared: false, ...over,
});

describe("sortLeftDrafts", () => {
  it("spec: goes on where the closed tab stopped, when the sheet is still what it was", () => {
    const draft = left("first\nsecond\nthird");
    expect(sortLeftDrafts([draft], sheet())).toEqual({ here: { draft, quietly: true }, apart: [], spent: [] });
    // The edge may have weakened the ETag.
    expect(sortLeftDrafts([{ ...draft, baseEtag: 'W/"r5"' }], sheet()).here).toMatchObject({ quietly: true });
  });

  it("spec: also when one of its saves, the last or an earlier one, had arrived without the tab learning of it", () => {
    for (const mutationIds of [["saved-by"], ["saved-by", "later", "latest"], ["earlier", "saved-by"]]) {
      const draft = left("first\nsecond\nthird", { baseEtag: '"r4"', mutationIds });
      expect(sortLeftDrafts([draft], sheet()).here).toEqual({ draft, quietly: true });
    }
    const other = left("first\nsecond\nthird", { baseEtag: '"r4"', mutationIds: ["never-arrived"] });
    expect(sortLeftDrafts([other], sheet())).toEqual({ here: null, apart: [other], spent: [] });
  });

  it("spec: asks where it cannot be sure", () => {
    const text = "first\nsecond\nthird";
    // Nobody can tell whether that tab is still open; a word that was still being composed; others would read it.
    for (const [over, opened] of [
      [{ gone: false }, {}], [{ provisional: true }, {}], [{}, { isShared: true }],
    ] as const) {
      const draft = left(text, over);
      expect(sortLeftDrafts([draft], sheet(opened))).toEqual({ here: { draft, quietly: false }, apart: [], spent: [] });
    }
  });

  it("spec: text for a sheet that has changed since is offered as a sheet of its own", () => {
    const draft = left("first\nsecond\nthird", { baseEtag: '"r4"' });
    expect(sortLeftDrafts([draft], sheet())).toEqual({ here: null, apart: [draft], spent: [] });
  });

  it("spec: with an attachment it cannot leave its sheet, so it is offered for this one", () => {
    const draft = left("third", { baseEtag: '"r4"', media: MEDIA });
    expect(sortLeftDrafts([draft], sheet()).here).toEqual({ draft, quietly: false });
    // It is here already: the words can go.
    const opened = sheet({ document: docOf("first", MEDIA) });
    expect(sortLeftDrafts([draft], opened).apart).toEqual([draft]);
    // This tab has text of its own to go on with: it waits, and is not lost.
    expect(sortLeftDrafts([draft], sheet({ hasOwnDraft: true }))).toEqual({ here: null, apart: [], spent: [] });
  });

  it("spec: several are all kept; only the newest goes on by itself", () => {
    const [newest, older, oldest] = [left("first\nsecond\nnew"), left("first\nsecond\nother"), left("quite different", { baseEtag: '"r1"' })];
    expect(sortLeftDrafts([newest!, older!, oldest!], sheet())).toEqual({
      here: { draft: newest, quietly: true }, apart: [older, oldest], spent: [],
    });
    const own = sortLeftDrafts([newest!], sheet({ hasOwnDraft: true }));
    expect(own).toEqual({ here: null, apart: [newest], spent: [] });
  });

  it("spec: what the sheet holds as well is dropped, and nothing else", () => {
    const spent = [
      left("first\nsecond", { baseEtag: '"r1"' }), // the server has it
      left("first", { baseEtag: '"r1"' }), // the sheet has gone on from it
      left("", { baseEtag: '"r1"' }),
    ];
    expect(sortLeftDrafts(spent, sheet())).toEqual({ here: null, apart: [], spent });

    const unseen = [
      left("second\nfirst", { baseEtag: '"r1"' }), // in another order
      left("firs", { baseEtag: '"r1"' }), // part of a line is not that line
      left("first\nfirst", { baseEtag: '"r1"' }),
      left("first\n\nsecond", { baseEtag: '"r1"' }), // an empty line was written there
      left("first\n \nsecond", { baseEtag: '"r1"' }),
    ];
    expect(sortLeftDrafts(unseen, sheet())).toEqual({ here: null, apart: unseen, spent: [] });
  });

  it("the empty place around an attachment is no line that anybody wrote", () => {
    const draft = left("first", { baseEtag: '"r1"', media: MEDIA });
    draft.model.blocks.push({ id: crypto.randomUUID(), type: "text", text: "" });
    const document = docOf("first", MEDIA);
    document.blocks.push({ id: crypto.randomUUID(), type: "text", text: "second" });
    expect(sortLeftDrafts([draft], sheet({ document })).spent).toEqual([draft]);
  });

  it("spec: an earlier stand of a draft that is kept is not asked about once more", () => {
    const newest = left("first\nsecond\nthird\nfourth");
    const earlier = left("first\nsecond\nthird");
    expect(sortLeftDrafts([newest, earlier], sheet())).toEqual({ here: { draft: newest, quietly: true }, apart: [], spent: [earlier] });
  });

  it("spec: text that was deleted in the closed tab comes back deleted, and never the other way round", () => {
    const draft = left("first");
    expect(sortLeftDrafts([draft], sheet()).here).toEqual({ draft, quietly: true });
  });
});
