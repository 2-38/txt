/**
 * What went wrong, in the app's own sentences (spec §4.7).
 *
 * The app's own errors carry a translated message. Those of the browser, the
 * server and the libraries are English and technical whatever the UI language
 * is; they are replaced here. The error code stays: it is what a person can
 * quote when asking for help.
 */

import { ApiRequestError } from "./api.ts";
import { getLocale, t } from "./i18n.ts";

export function errorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    return t("通信に失敗しました ({code}): {message}", { code: error.code, message: t("操作を完了できませんでした。") });
  }
  const message = error instanceof Error ? error.message : "";
  // What `fetch` throws when there is no answer at all; every browser words it differently.
  if (error instanceof TypeError && /fetch|load|network/i.test(message)) return t("サーバーに接続できません。");
  // A Japanese sentence is one of ours; plain ASCII in the Japanese UI is not.
  if (!message || (getLocale() === "ja" && /^[\x20-\x7e]*$/.test(message))) return t("操作を完了できませんでした。");
  return message;
}
