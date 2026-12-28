/**
 * Error texts (spec §4.7): what a browser, the server or a library says about a
 * failure is English and technical; the Japanese app shows its own sentences.
 */
import { describe, expect, it } from "vitest";

import { ApiRequestError } from "../../apps/web/src/app/api.ts";
import { errorText } from "../../apps/web/src/app/errors.ts";

const GENERIC = "操作を完了できませんでした。";

describe("errorText", () => {
  it("keeps the app's own sentences", () => {
    expect(errorText(new Error("復旧情報が見つかりません。"))).toBe("復旧情報が見つかりません。");
  });

  it("names the code of a refused request, not the message of the server", () => {
    expect(errorText(new ApiRequestError(400, "BAD_REQUEST", "Invalid body: expected string at /nonce")))
      .toBe(`通信に失敗しました (BAD_REQUEST): ${GENERIC}`);
  });

  it("says that there is no connection, however the browser words it", () => {
    for (const message of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."]) {
      expect(errorText(new TypeError(message))).toBe("サーバーに接続できません。");
    }
  });

  it("does not show foreign English texts, empty ones or things that are no errors", () => {
    for (const error of [new Error("Invalid recovery key checksum"), new TypeError("x is not a function"), new Error(""), undefined, "no"]) {
      expect(errorText(error)).toBe(GENERIC);
    }
  });
});
