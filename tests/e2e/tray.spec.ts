/**
 * Sheets and 「…」 stand in one tray on the bottom bar (spec §4.2, §4.6, §21):
 * how many taps they take, what a second tap may not do, and what neither a
 * guest nor the storage of this device ever gets to see.
 */
import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { withKeyboard } from "./helpers/keyboard.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, closeTray, openMore, openOrganize, openSheetId, openSheets, row, selectSheet, tray, trayTitle } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const PHONE = { locale: "ja-JP", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

async function register(page: Page): Promise<void> {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift"); // the hints of the first visit go
}

async function write(page: Page, text: string): Promise<void> {
  await editor(page).fill(text);
  await expect(page.locator("#sheet-name")).toHaveText(text.split("\n")[0]!);
}

async function onPhone(browser: { newContext(options: object): Promise<BrowserContext> }, run: (page: Page) => Promise<void>, options: object = {}): Promise<void> {
  const context = await browser.newContext({ ...PHONE, ...options });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

const centre = async (page: Page, selector: string): Promise<[number, number]> => {
  const box = (await page.locator(selector).first().boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2];
};

test("spec: two taps to a blank sheet, to any other sheet and back to main", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    await register(page);
    await editor(page).fill("港の朝");
    // Only main: the bar says nothing about sheets.
    await expect(page.locator("#sheet-button")).toBeHidden();
    await expect(page.locator("#add-button")).toBeVisible();

    await page.locator("#add-button").tap();
    await expect(page.locator("#sheet-name")).toHaveText("白紙のシート");
    // Reached with a finger: no ring for keys around the name.
    await expect(page.locator("#sheet-button")).toBeFocused();
    expect(await page.locator("#sheet-button").evaluate((node) => node.matches(":focus-visible"))).toBe(false);
    await editor(page).tap();
    await page.keyboard.insertText("読みたい本");
    await expect(page.locator("#sheet-name")).toHaveText("読みたい本");
    await expect(page.locator("#sheet-line")).toHaveText("ほかに 1 枚");

    await page.locator("#sheet-button").tap();
    await row(page, "メイン").tap();
    await expect(editor(page)).toHaveText("港の朝");
    await expect(page.locator("#sheet-name")).toHaveText("メイン");

    await page.locator("#sheet-button").tap();
    await row(page, "読みたい本").tap();
    await expect(editor(page)).toHaveText("読みたい本");
    // A phone does not bring up its keyboard by itself.
    await expect(page.locator("#sheet-button")).toBeFocused();
  });
});

test("spec: a sheet that is still blank is used again; a shared one never is", async ({ page }) => {
  await register(page);
  await addSheet(page);
  const blank = await openSheetId(page);

  // On the blank sheet itself: the caret, and a word about it.
  await page.locator("#add-button").click();
  await expect(page.locator("#toast")).toHaveText("このシートは、まだ白紙です。");
  await expect(editor(page)).toBeFocused();
  expect(await openSheetId(page)).toBe(blank);

  await selectSheet(page, "メイン");
  await page.locator("#add-button").click();
  await expect.poll(() => openSheetId(page)).toBe(blank);
  await openSheets(page);
  await expect(tray(page).locator(".row")).toHaveCount(2);
  await closeTray(page);

  // Someone holds a link to it now: whatever is written there, they read.
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "閲覧用リンクを作成").click();
  await expect(tray(page).getByRole("textbox", { name: "共有リンク" })).toBeVisible();
  await closeTray(page);
  await addSheet(page);
  const second = await openSheetId(page);
  expect(second).not.toBe(blank);
  await selectSheet(page, "メイン");
  await page.locator("#add-button").click();
  await expect.poll(() => openSheetId(page)).toBe(second);
});

test("spec: nine sheets stand in the list at 320 px without scrolling, main right above its button", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    await register(page);
    for (let n = 1; n <= 8; n++) {
      await addSheet(page);
      await write(page, `${n}番目の覚え書き`);
    }
    await openSheets(page);
    await expect(tray(page).locator(".row")).toHaveCount(9);
    await expect(tray(page).locator(".row-label")).toHaveText([
      ...Array.from({ length: 8 }, (_, index) => `${index + 1}番目の覚え書き`), "メイン",
    ]);
    await expect(row(page, "8番目の覚え書き")).toHaveAttribute("aria-current", "true");
    const list = tray(page).locator(".tray-list");
    expect(await list.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
    const [, main] = await centre(page, "#tray .tray-foot .row");
    const [, button] = await centre(page, "#sheet-button");
    expect(button - main).toBeLessThan(72);
    await closeTray(page);

    // All eight are in use: the button still answers, and says what to do.
    await page.locator("#add-button").tap();
    await expect(page.locator("#toast")).toHaveText("追加は8枚まで（非表示も数えます）。空にしたシートはまた使えます。");
    await expect(editor(page)).toHaveText("8番目の覚え書き");
    // Its words use the width there is instead of a narrow column.
    expect((await page.locator("#toast").boundingBox())!.width).toBeGreaterThan(240);
  }, { viewport: { width: 320, height: 568 } });
});

test("spec: a second tap on 「…」 opens nothing that was not meant, at any speed", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    await register(page);
    await editor(page).fill("港の朝");
    const [x, y] = await centre(page, "#more-button");
    for (const gap of [40, 90, 160, 280]) {
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(gap);
      await page.touchscreen.tap(x, y);
      await page.waitForTimeout(500);
      await expect(trayTitle(page)).toHaveText("その他");
      await expect(page.locator("#gate")).toBeHidden();
      await closeTray(page);
    }
    // A question that appears under the finger does not take the same tap twice.
    await openMore(page);
    await page.waitForTimeout(450);
    const [rowX, rowY] = await centre(page, "#tray .row");
    await page.touchscreen.tap(rowX, rowY);
    await page.touchscreen.tap(rowX, rowY);
    await page.waitForTimeout(300);
    await expect(trayTitle(page)).toHaveText("いまの1枚を保管して白紙にしますか");
    await expect(editor(page)).toHaveText("港の朝");
    // The lowest button, under the resting finger, changes nothing.
    await expect(tray(page).locator(".tray-actions button").last()).toHaveText("やめる");
  });
});

test("spec: the bar goes on working while a list is open", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    await register(page);
    await addSheet(page);
    await write(page, "読みたい本");
    await openSheets(page);
    await expect(page.locator("#sheet-button")).toHaveAttribute("aria-expanded", "true");
    await page.waitForTimeout(450);

    await page.touchscreen.tap(...await centre(page, "#more-button"));
    await expect(trayTitle(page)).toHaveText("その他");
    await expect(page.locator("#sheet-button")).toHaveAttribute("aria-expanded", "false");
    await page.waitForTimeout(450);

    const chooser = page.waitForEvent("filechooser");
    await page.touchscreen.tap(...await centre(page, "#attach-button"));
    await chooser;
    await expect(tray(page)).toBeHidden();

    await openMore(page);
    await page.waitForTimeout(450);
    await page.touchscreen.tap(...await centre(page, "#more-button")); // the same button closes it
    await expect(tray(page)).toBeHidden();
    await openMore(page);
    await page.touchscreen.tap(195, 60); // and so does the page above
    await expect(tray(page)).toBeHidden();
  });
});

test("spec: sheets are opened, added and left with keys only", async ({ page }) => {
  await register(page);
  await editor(page).fill("港の朝");
  await editor(page).press("Control+End");
  await page.keyboard.press("Control+/");
  await expect(trayTitle(page)).toHaveText("シート");
  await expect(row(page, "メイン")).toBeFocused();
  await page.keyboard.press("n");
  await expect(page.locator("#sheet-name")).toHaveText("白紙のシート");
  await expect(editor(page)).toBeFocused(); // a mouse and a keyboard: the caret is in the text
  await page.keyboard.insertText("読みたい本");
  await expect(page.locator("#sheet-name")).toHaveText("読みたい本");

  await page.keyboard.press("Control+/");
  await expect(row(page, "読みたい本")).toBeFocused();
  await expect(tray(page)).toContainText("↑ ↓ と Enter で開く · N で白紙");
  await page.keyboard.press("ArrowDown");
  await expect(row(page, "メイン")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor(page)).toHaveText("港の朝");
  await expect(editor(page)).toBeFocused();

  // Closed without a choice: back to where it was.
  await page.keyboard.press("Control+/");
  await page.keyboard.press("Escape");
  await expect(tray(page)).toBeHidden();
  await expect(editor(page)).toBeFocused();
  await page.locator("#more-button").focus();
  await page.keyboard.press("Enter");
  await expect(trayTitle(page)).toHaveText("その他");
  await page.keyboard.press("Escape");
  await expect(page.locator("#more-button")).toBeFocused();
  // A held Enter does not walk on through the list.
  await page.keyboard.down("Enter");
  for (let n = 0; n < 6; n++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(trayTitle(page)).toHaveText("その他");
});

test("spec: without a connection the list opens and the sheet on the page stays", async ({ page, context }) => {
  await register(page);
  await editor(page).fill("港の朝");
  await addSheet(page);
  await write(page, "読みたい本");
  await context.setOffline(true);
  await editor(page).fill("読みたい本\n・海辺の図鑑");
  await expect(page.locator("#sync-status")).toHaveText("端末に保存済み・未同期");
  await expect(page.locator("#sheet-name")).toHaveText("読みたい本"); // the name stays beside the state
  await openSheets(page);
  await row(page, "メイン").click();
  await expect(page.locator("#toast")).toHaveText("切り替える前に、このシートの同期を完了してください。");
  await expect(editor(page)).toContainText("海辺の図鑑");
  // A switch that cannot be changed says so in the tray, and stays as it was.
  await openOrganize(page);
  const hide = tray(page).getByRole("switch", { name: "読みたい本" });
  await hide.click();
  await expect(tray(page).getByRole("status")).toHaveText("シートの表示を変更できませんでした。通信を確認してください。");
  await expect(hide).toBeChecked();
  await context.setOffline(false);
  await closeTray(page);
  await expect(page.locator("#sync-status")).not.toHaveText("端末に保存済み・未同期", { timeout: 40_000 });
  await selectSheet(page, "メイン");
});

test("spec: a sheet is hidden and shown with a switch that keeps the focus", async ({ page }) => {
  await register(page);
  await addSheet(page);
  await write(page, "読みたい本");
  await addSheet(page);
  await write(page, "買うもの");
  await selectSheet(page, "メイン");
  await expect(page.locator("#sheet-line")).toHaveText("ほかに 2 枚");
  await openOrganize(page);
  await expect(tray(page)).toContainText("追加 2 / 8 枚 · 非表示 0 枚");
  const book = tray(page).getByRole("switch", { name: "読みたい本" });
  await expect(book).toBeChecked();
  await book.focus();
  await page.keyboard.press("Space");
  await expect(book).not.toBeChecked();
  await expect(book).toBeFocused();
  await expect(tray(page)).toContainText("追加 2 / 8 枚 · 非表示 1 枚");
  await tray(page).getByRole("button", { name: "戻る" }).click();
  await expect(row(page, "読みたい本")).toHaveCount(0);
  await closeTray(page);
  await expect(page.locator("#sheet-line")).toHaveText("ほかに 1 枚");
  await page.reload();
  await expect(page.locator("#sheet-line")).toHaveText("ほかに 1 枚");
  await openOrganize(page);
  await tray(page).getByRole("switch", { name: "買うもの" }).click();
  await closeTray(page);
  await expect(page.locator("#sheet-line")).toHaveText("非表示 2 枚");
});

test("spec: a switch turned twice in a moment ends where it was, on the server too, with and without a connection", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    await register(page);
    await addSheet(page);
    await write(page, "読みたい本");
    const hidden = () => page.evaluate(async () => {
      const { sheets } = await (await fetch("/api/v1/sheets")).json() as { sheets: Array<{ hidden: boolean }> };
      return sheets.map((sheet) => sheet.hidden);
    });
    // The first change takes longer on its way than the second one.
    let first = true;
    await page.route("**/api/v1/sheets/*", async (route) => {
      if (route.request().method() === "PATCH" && first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      await route.continue();
    });
    await openOrganize(page);
    const book = tray(page).getByRole("switch", { name: "読みたい本" });
    const [x, y] = await centre(page, "#tray [role=switch]");
    const twice = async () => {
      await page.touchscreen.tap(x, y);
      await expect(book).not.toBeChecked();
      await page.touchscreen.tap(x, y);
      await expect(book).toBeChecked();
    };
    await twice();
    await page.waitForTimeout(1500);
    await expect(book).toBeChecked();
    expect(await hidden()).toEqual([false]);

    await page.route("**/api/v1/sheets/*", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.abort("internetdisconnected");
    });
    await twice();
    await expect(tray(page).locator(".tray-say")).toHaveText("シートの表示を変更できませんでした。通信を確認してください。");
    await page.waitForTimeout(600);
    await expect(book).toBeChecked();
    expect(await hidden()).toEqual([false]);
  });
});

test("spec: a switch turned back after 「整理」 was opened again ends as it is shown, on the server too", async ({ page }) => {
  await register(page);
  await addSheet(page);
  await write(page, "読みたい本");
  await addSheet(page);
  await write(page, "買うもの");
  const hidden = () => page.evaluate(async () => {
    const { sheets } = await (await fetch("/api/v1/sheets")).json() as { sheets: Array<{ hidden: boolean }> };
    return sheets.map((sheet) => sheet.hidden);
  });
  const slowFirst = async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let first = true;
    await page.route("**/api/v1/sheets/*", async (route) => {
      if (route.request().method() === "PATCH" && first) {
        first = false;
        await released;
      }
      await route.fallback();
    });
    return release;
  };
  const book = tray(page).getByRole("switch", { name: "読みたい本" });
  const back = tray(page).getByRole("button", { name: "戻る" });

  let release = await slowFirst();
  await openOrganize(page);
  await book.click();
  await expect(book).not.toBeChecked();
  await back.click();
  await expect(row(page, "読みたい本")).toHaveCount(0);
  await closeTray(page);
  // The list is asked for again: the server does not know of the change yet.
  await openSheets(page);
  await page.waitForTimeout(600);
  await expect(row(page, "読みたい本")).toHaveCount(0);
  await tray(page).getByRole("button", { name: "整理", exact: true }).click();
  await expect(book).not.toBeChecked();
  await book.click();
  await expect(book).toBeChecked();
  await page.waitForTimeout(500);
  release();
  await page.waitForTimeout(1_000);
  await expect(book).toBeChecked();
  expect(await hidden()).toEqual([false, false]);
  await closeTray(page);

  // Another sheet is opened in between: the last word is still sent.
  release = await slowFirst();
  await openOrganize(page);
  await book.click();
  await expect(book).not.toBeChecked();
  await book.click();
  await expect(book).toBeChecked();
  await back.click();
  await row(page, "メイン").click();
  await expect(page.locator("#sheet-name")).toHaveText("メイン");
  release();
  await page.waitForTimeout(1_000);
  expect(await hidden()).toEqual([false, false]);
  await openSheets(page);
  await expect(row(page, "読みたい本")).toBeVisible();
});

test("spec: 「再試行」 asks for the list again", async ({ page }) => {
  await register(page);
  await addSheet(page);
  await write(page, "読みたい本");
  await page.route("**/api/v1/sheets", (route) => route.abort("internetdisconnected"));
  await page.reload();
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Control+/");
  const again = tray(page).getByRole("button", { name: "再試行" });
  await expect(again).toBeVisible();
  await page.waitForTimeout(450);
  await again.click();
  await expect(again).toBeVisible(); // still no connection
  await page.unroute("**/api/v1/sheets");
  await page.waitForTimeout(450);
  await again.click();
  await expect(row(page, "読みたい本")).toBeVisible({ timeout: 5_000 });
});

test("spec: a lock closes the list, and leaves no name in the page or in any storage", async ({ page }) => {
  await register(page);
  await addSheet(page);
  await write(page, "ひみつの題名");
  await selectSheet(page, "メイン");
  await editor(page).fill("港の朝");
  await expect(page.locator("#sync-status")).toHaveText(/同期済み|^$/);
  await page.reload();
  await openSheets(page);
  await expect(row(page, "ひみつの題名")).toBeVisible();
  const stored = await page.evaluate(async () => {
    const seen: unknown[] = [{ ...localStorage }, { ...sessionStorage }, document.title, location.href, history.state];
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name!);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      for (const store of db.objectStoreNames) {
        seen.push(await new Promise((resolve) => {
          const all = db.transaction(store).objectStore(store).getAll();
          all.onsuccess = () => resolve(all.result);
        }));
      }
      db.close();
    }
    return JSON.stringify(seen);
  });
  expect(stored).not.toContain("ひみつの題名");
  await closeTray(page);

  await openMore(page);
  await row(page, "今すぐロック").click();
  await expect(page.locator("#gate")).toBeVisible();
  await expect(tray(page)).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain("ひみつの題名");
  await page.keyboard.press("Control+/"); // there is nothing to list behind the gate
  await expect(tray(page)).toBeHidden();
});

test("spec: a guest is told nothing about other sheets", async ({ page, browser }) => {
  await register(page);
  await addSheet(page);
  await write(page, "集まりの相談");
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "共同編集用リンクを作成").click();
  const url = await tray(page).getByRole("textbox", { name: "共有リンク" }).inputValue();
  await onPhone(browser, async (guest) => {
    const asked: string[] = [];
    guest.on("request", (request) => asked.push(new URL(request.url()).pathname));
    await guest.goto(url);
    await expect(editor(guest)).toHaveText("集まりの相談");
    await expect(guest.locator("#guest-mode")).toHaveText("共同編集");
    for (const id of ["#attach-button", "#sheet-button", "#add-button", "#more-button"]) await expect(guest.locator(id)).toBeHidden();
    await guest.keyboard.press("Control+/");
    await expect(tray(guest)).toBeHidden();
    expect(asked.filter((path) => path.startsWith("/api/") && !path.startsWith("/api/v1/shared-sheets/"))).toEqual([]);
    await guest.getByRole("button", { name: "閉じる" }).tap();
    await expect(guest).toHaveURL(/\/$/);
  });
});

test("spec: the line being written stays above the bar", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    await register(page);
    await editor(page).tap();
    for (let n = 0; n < 40; n++) {
      await page.keyboard.insertText("行");
      await page.keyboard.press("Enter");
    }
    await page.keyboard.insertText("いま書いている行");
    const { line, bar } = await page.evaluate(() => {
      const rect = getSelection()!.getRangeAt(0).getBoundingClientRect();
      return { line: rect.bottom, bar: document.querySelector("#controls")!.getBoundingClientRect().top };
    });
    expect(line).toBeGreaterThan(0);
    expect(line).toBeLessThanOrEqual(bar);
  });
});

test("spec: with the software keyboard open, the line being written and the line that was tapped stay above the bar", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await editor(page).tap();
    await keyboard(336);
    await expect.poll(async () => (await page.locator("#controls").boundingBox())!.y).toBeLessThan(460);
    /** How far the caret stands above the bar. An empty line has no box of its own: the editor knows where it is. */
    const room = () => page.evaluate(() => {
      const { view } = (window as unknown as { __txtDebug: { state: { editor: { view: { state: { selection: { head: number } }; coordsAtPos(at: number): { bottom: number } } } } } }).__txtDebug.state.editor;
      return document.querySelector("#controls")!.getBoundingClientRect().top - view.coordsAtPos(view.state.selection.head).bottom;
    });
    for (let n = 0; n < 30; n++) {
      await page.keyboard.insertText("行");
      expect(await room(), `letter ${n}`).toBeGreaterThan(8);
      await page.keyboard.press("Enter");
      expect(await room(), `line break ${n}`).toBeGreaterThan(8);
    }
    // Pasted text ends above it as well.
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData("text/plain", Array.from({ length: 20 }, (_, index) => `貼り付け${index}`).join("\n"));
      document.querySelector(".ProseMirror")!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    expect(await room()).toBeGreaterThan(8);

    // A tap low on the page: the keyboard comes up over that line, and it moves clear.
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await keyboard(0);
    await expect.poll(async () => (await page.locator("#controls").boundingBox())!.y).toBeGreaterThan(780);
    await page.evaluate(() => window.scrollTo(0, 300));
    await page.touchscreen.tap(60, 700);
    await expect(editor(page)).toBeFocused();
    await keyboard(336);
    await expect.poll(async () => (await page.locator("#controls").boundingBox())!.y).toBeLessThan(460);
    await expect.poll(room).toBeGreaterThan(8);
    expect(await room()).toBeLessThan(420);
  });
});

test("spec: bar, list and messages stand on the software keyboard", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await addSheet(page);
    await write(page, "読みたい本");
    const edges = () => page.evaluate(() => ({
      bar: document.querySelector("#controls")!.getBoundingClientRect().bottom,
      tray: document.querySelector("#tray")!.getBoundingClientRect().bottom,
      top: document.querySelector("#tray")!.getBoundingClientRect().top,
      barTop: document.querySelector("#controls")!.getBoundingClientRect().top,
    }));
    expect((await edges()).bar).toBe(844);
    await keyboard(336);
    await expect.poll(async () => (await edges()).bar).toBe(844 - 336);
    await openMore(page);
    await page.waitForTimeout(300);
    const open = await edges();
    expect(open.tray).toBeCloseTo(open.barTop, 0);
    expect(open.top).toBeGreaterThanOrEqual(0);
    await keyboard(0);
    await expect.poll(async () => (await edges()).bar).toBe(844);
  });
});

test("spec: the bar stays on the keyboard while the page scrolls under it, and hides what lies between them", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await editor(page).fill(Array.from({ length: 60 }, (_, index) => `行${index}`).join("\n"));
    const bar = async () => { const box = (await page.locator("#controls").boundingBox())!; return Math.round(box.y + box.height); };
    await editor(page).tap();
    // Safari moves what can be seen as soon as the page scrolls a little.
    for (const moved of [0, 40, 120, 298, 336]) {
      await keyboard(336, { moved });
      await page.evaluate((top) => window.scrollTo(0, top), 200 + moved);
      await page.waitForTimeout(80);
      expect(await bar(), `moved by ${moved}`).toBe(508);
    }
    // The keys are glass in Safari: the page behind them stays blank down to its lower edge.
    expect(await page.evaluate(() => [510, 520, 700, 840].map((y) => document.elementFromPoint(120, y)?.id))).toEqual(Array(4).fill("below-bar"));
    // Safari cuts off what is fixed at the edge of the layout viewport, except
    // inside a layer of its own (seen on iOS 27; no test here shows the cut).
    expect(await page.locator("#below-bar").evaluate((node) => getComputedStyle(node).willChange)).toBe("opacity");
    // On its side a phone shows about five lines: they are not given to the bar.
    await editor(page).press("Control+End");
    await keyboard(0);
    await expect.poll(bar).toBe(844);
    await keyboard(669);
    await page.waitForTimeout(100);
    expect(await bar()).toBe(844);
    // The line being written is still brought above the keys.
    expect(await page.evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect().bottom)).toBeLessThanOrEqual(175 - 8);
    await keyboard(0);
    await expect.poll(bar).toBe(844);
    expect(await page.evaluate(() => document.elementFromPoint(120, 700)?.id)).not.toBe("below-bar");
  });
});

test("spec: with the keyboard open the page can be read far from the line being written, and does not go back by itself", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await editor(page).fill(Array.from({ length: 80 }, (_, index) => `行${index}`).join("\n"));
    await editor(page).press("Control+End");
    const bar = async () => { const box = (await page.locator("#controls").boundingBox())!; return Math.round(box.y + box.height); };
    await keyboard(336, { panned: 336 });
    await page.waitForTimeout(100);
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    // The bar goes up on the layout viewport while the finger pulls the page down.
    for (const panned of [300, 200, 100, 0]) {
      await page.evaluate((top) => window.scrollTo(0, top), 400 + panned);
      await keyboard(336, { panned });
      await expect.poll(bar).toBe(508 + panned);
      await page.waitForTimeout(80);
      expect(await page.evaluate(() => window.scrollY), `panned by ${panned}`).toBe(400 + panned);
      // The page keeps its length: at its end every change would move the text.
      expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(height);
    }
    // Safari can tell another size for a moment, as when the page is pulled past its top.
    await page.waitForTimeout(1000);
    await keyboard(390);
    await page.waitForTimeout(80);
    await keyboard(336);
    await page.waitForTimeout(80);
    expect(await page.evaluate(() => window.scrollY)).toBe(400);
    // Opened anew, also in two steps, the keyboard leaves the line in sight.
    await keyboard(0);
    await expect.poll(bar).toBe(844);
    await keyboard(336);
    await expect.poll(bar).toBe(508);
    await keyboard(390);
    await expect.poll(bar).toBe(454);
    const room = () => page.evaluate(() =>
      document.querySelector("#controls")!.getBoundingClientRect().top - getSelection()!.getRangeAt(0).getBoundingClientRect().bottom);
    await expect.poll(room).toBeGreaterThan(8);
    expect(await room()).toBeLessThan(100);
  });
});

test("spec: the keyboard is not taken off twice from what the browser scrolls by itself", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await editor(page).fill("港の朝");
    const padding = () => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom));
    const before = await padding();
    await editor(page).tap();
    await keyboard(336);
    await expect.poll(async () => (await page.locator("#controls").boundingBox())!.y).toBeLessThan(508);
    // Safari counts this length from the edge of the keys. With the keyboard in
    // it nothing was in sight, and each new line went to the top of the screen
    // (seen on iOS 27; the browser here has no real keyboard to show it).
    expect(await padding()).toBeLessThanOrEqual(before);
  });
});

test("spec: the line being written is in sight when the browser moves the page too while the keyboard comes up", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await editor(page).fill(Array.from({ length: 80 }, (_, index) => `行${index}`).join("\n"));
    await editor(page).press("Control+End");
    await page.evaluate(() => window.scrollTo(0, 0));
    // Safari adds a scroll "by" to its own, which the page has not heard of yet; one "to" a place ends there.
    await page.evaluate(() => {
      const { scrollBy, scrollTo } = window;
      let own = 0;
      window.scrollBy = ((x: number, y: number) => {
        scrollBy.call(window, x, y);
        own = window.setTimeout(() => scrollBy.call(window, 0, 436), 30);
      }) as typeof window.scrollBy;
      window.scrollTo = ((x: number, y: number) => {
        window.clearTimeout(own);
        scrollTo.call(window, x, y);
      }) as typeof window.scrollTo;
    });
    await keyboard(336);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await page.waitForTimeout(100);
    const line = await page.evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect());
    expect(line.top).toBeGreaterThan(0);
    expect(line.bottom).toBeLessThan((await page.locator("#controls").boundingBox())!.y);
  });
});

test("spec: a list opened while the keyboard is up stands at its place at once, and does not drop under the finger", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await editor(page).fill("港の朝");
    await editor(page).tap();
    await keyboard(336);
    const bottom = (selector: string) => page.locator(selector).evaluate((node) => Math.round(node.getBoundingClientRect().bottom));
    await expect.poll(() => bottom("#controls")).toBe(508);
    await page.locator("#more-button").tap();
    await expect(trayTitle(page)).toHaveText("その他");
    // Safari tells the new size only when the keyboard has gone.
    expect(await bottom("#controls")).toBe(844);
    await page.waitForTimeout(250);
    const rows = await tray(page).locator(".row").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
    await keyboard(0);
    await page.waitForTimeout(600);
    expect(await tray(page).locator(".row").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top))).toEqual(rows);
    // Closed without a choice, the keyboard comes back, and the bar with it.
    await closeTray(page);
    await expect(editor(page)).toBeFocused();
    await keyboard(336);
    await expect.poll(() => bottom("#controls")).toBe(508);
  });
});

test("spec: at 200 % the name in the bar and the buttons beside it do not lie on each other", async ({ browser }) => {
  // A phone of 390 px shows 195 when its page is zoomed to 200 %.
  await onPhone(browser, async (page) => {
    await register(page);
    await addSheet(page);
    await write(page, "読みたい本");
    await expect(page.locator("#sync-status")).toHaveText("");
    const boxes = await page.evaluate(() => ["#sheet-name", "#sheet-line", "#attach-button", "#add-button", "#more-button"]
      .map((selector) => {
        const { left, right, top, bottom, width } = document.querySelector(selector)!.getBoundingClientRect();
        return { selector, left, right, top, bottom, width };
      }));
    for (const box of boxes) {
      expect(box.width, box.selector).toBeGreaterThan(30);
      for (const other of boxes) {
        if (other === box) continue;
        const apart = box.right <= other.left || other.right <= box.left || box.bottom <= other.top || other.bottom <= box.top;
        expect(apart, `${box.selector} and ${other.selector}`).toBe(true);
      }
    }
    // The page keeps room for the higher bar, and the list stands on it.
    await openSheets(page);
    const edge = async (selector: string) => (await page.locator(selector).boundingBox())!;
    const bar = await edge("#controls");
    await expect.poll(async () => { const box = await edge("#tray"); return Math.round(box.y + box.height - bar.y); }).toBe(0);
  }, { viewport: { width: 195, height: 422 } });
});
