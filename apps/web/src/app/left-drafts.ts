/**
 * What becomes of the text that closed tabs left on this device (spec §10.6).
 *
 * To the person it is simply what they wrote. It goes back onto the sheet
 * without a question only where that cannot be wrong: the sheet is still what
 * it was when they wrote. Everything else is shown and asked about. What is
 * dropped in silence is only what the server holds as well.
 */

import { isEmptyDocumentModel } from "../../../../packages/protocol/src/archive.ts";
import type { DocumentModel } from "../../../../packages/protocol/src/document.ts";
import type { LeftDraft } from "./drafts.ts";
import { normalizedEqual } from "./sync.ts";

export interface LeftText extends LeftDraft {
  model: DocumentModel;
}

interface OpenedSheet {
  document: DocumentModel;
  etag: string | undefined;
  /** The save that made this copy. */
  mutationId: string;
  /** This tab has a draft of its own for it. */
  hasOwnDraft: boolean;
  /** Opened with a link: others read what goes onto it. */
  isShared: boolean;
}

export interface SortedDrafts {
  /** For this very sheet; `quietly`: without a question. */
  here: { draft: LeftText; quietly: boolean } | null;
  /** Each for a sheet of its own. */
  apart: LeftText[];
  /** Nothing in them that would be lost. */
  spent: LeftText[];
}

/** `left`: newest first. What is in none of the three waits for the next time. */
export function sortLeftDrafts(left: LeftText[], sheet: OpenedSheet): SortedDrafts {
  const sorted: SortedDrafts = { here: null, apart: [], spent: [] };
  const goesOn = ({ baseEtag, mutationIds }: LeftText): boolean =>
    (sheet.etag !== undefined && baseEtag?.replace(/^W\//, "") === sheet.etag) || mutationIds.includes(sheet.mutationId);
  for (const draft of left) {
    const { model } = draft;
    const safe = [sheet.document, ...[sorted.here?.draft, ...sorted.apart].flatMap((kept) => kept?.model ?? [])];
    if (isEmptyDocumentModel(model) || normalizedEqual(model, sheet.document)) {
      sorted.spent.push(draft);
      continue;
    }
    // An attachment belongs to its sheet: it cannot come along to another one.
    const staysHere = sheet.isShared || mediaOf(model).some((id) => !mediaOf(sheet.document).includes(id));
    const mayGoHere = !sorted.here && !sheet.hasOwnDraft;
    if (goesOn(draft) && mayGoHere) {
      sorted.here = { draft, quietly: draft.gone && !draft.provisional && !sheet.isShared };
    } else if (safe.some((copy) => holdsAllOf(copy, model))) {
      sorted.spent.push(draft);
    } else if (!staysHere) {
      sorted.apart.push(draft);
    } else if (mayGoHere) {
      sorted.here = { draft, quietly: false };
    }
  }
  return sorted;
}

/** Every line, empty ones too, and attachment of `model` is in `copy` as well, in the same order: the sheet has gone on from it. */
function holdsAllOf(copy: DocumentModel, model: DocumentModel): boolean {
  const there = linesOf(copy);
  let from = 0;
  return linesOf(model).every((line) => {
    from = there.indexOf(line, from) + 1;
    return from > 0;
  });
}

function linesOf({ blocks }: DocumentModel): string[] {
  return blocks.flatMap((block) => {
    if (block.type === "media") return [`\n${block.mediaId}`];
    return block.text ? block.text.split("\n") : []; // the empty place around an attachment is no line
  });
}

function mediaOf({ blocks }: DocumentModel): string[] {
  return blocks.flatMap((block) => (block.type === "media" ? [block.mediaId] : []));
}
