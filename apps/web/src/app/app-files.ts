/**
 * The files of the app that are fetched after the first one: the crypto worker
 * and the editor. They may never come — the line is broken, or a release has
 * put files with other names in their place —, and nobody may wait for ever.
 */

import { t } from "./i18n.ts";

/** They are small, and asked for early: what takes longer than this has got stuck. */
const COMES_WITHIN_MS = 10_000;

export class AppFileError extends Error {
  constructor() {
    super(t("読み込めませんでした。通信を確認してください。"));
    this.name = "AppFileError";
  }
}

/** Waits for `answer`, but not for ever. */
export function inTime<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AppFileError()), COMES_WITHIN_MS);
  });
  return Promise.race([answer, late]).finally(() => clearTimeout(timer));
}
