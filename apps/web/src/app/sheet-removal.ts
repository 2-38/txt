/**
 * The deletion of one sheet on its way to the server (spec §21).
 *
 * It cannot be taken back, so what is said about it has to be true: neither
 * "deleted" for a sheet that is still there, nor "failed" for one that is
 * gone. Where the answer does not tell, the list of sheets does.
 */

import { ApiRequestError } from "./api.ts";
import { t } from "./i18n.ts";
import { LinkInDoubt } from "./share-links.ts";

/** Until then a request whose answer was lost has arrived, or never will. */
const ARRIVES_MS = 1_000;

/**
 * Nobody can say how it ended. The request may still be on its way: the sheet
 * may be deleted later, and nothing calls that back. So may its links die: one
 * that was made and not shown yet is not shown any more (spec §22).
 */
export class RemovalInDoubt extends LinkInDoubt<null> {
  constructor() {
    super(t("シートを削除できたか、まだ確認できません。あとから削除されることがあります。"), null);
    this.name = "RemovalInDoubt";
  }
}

/**
 * `removed`: the server says that it did it. `missing`: it only does not have
 * the sheet, so the mark of the newest copy is kept (spec §10.4).
 * `changed`: it is no longer the version that was looked at. Nothing was
 * deleted, and a request for that version that is still on its way will not
 * delete anything either. `isAgain`: such a request was sent before, and
 * nobody knows what became of it; a refusal of this one says nothing about it.
 */
export async function sendRemoval(
  id: string, send: () => Promise<unknown>, list: () => Promise<{ sheets: ReadonlyArray<{ id: string }> }>,
  { isAgain = false, wait = ARRIVES_MS } = {},
): Promise<"removed" | "missing" | "changed"> {
  let isLost = true;
  try {
    await send();
    return "removed";
  } catch (error) {
    if (error instanceof ApiRequestError && error.status < 500 && error.status !== 408) {
      if (error.status === 412) return "changed";
      if (error.status !== 404) throw isAgain ? new RemovalInDoubt() : error;
      // Gone before, here or on another device; or a server of the version
      // before, which does not know this request and still has the sheet.
      isLost = false;
    }
  }
  if (isLost) await new Promise((resolve) => { setTimeout(resolve, wait); });
  let sheets: ReadonlyArray<{ id: string }>;
  try {
    ({ sheets } = await list());
  } catch {
    throw new RemovalInDoubt();
  }
  if (!sheets.some((sheet) => sheet.id === id)) return "missing";
  // Still there. Only an answer tells that it stays.
  throw isLost || isAgain ? new RemovalInDoubt() : new Error(t("シートを削除できませんでした。もう一度お試しください。"));
}
