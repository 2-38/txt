/**
 * What must not go wrong around a switch of sheets (spec §4.2, §9.6, §21): a
 * key that is still held down, a word that is still being composed, a sheet
 * that another device has added, and the place where the writing goes on.
 */
import { expect, test } from "@playwright/test";
import type { CDPSession, Page } from "@playwright/test";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, closeTray, openMore, openOrganize, openSheetId, openSheets, row, selectSheet, tray } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const LIMIT = "追加は8枚まで（非表示も数えます）。";

async function register(page: Page): Promise<CDPSession> {
  const { client } = await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift"); // the hints of the first visit go
  return client;
}

async function write(page: Page, text: string): Promise<void> {
  await editor(page).fill(text);
  await editor(page).press("End"); // fill() leaves the caret before the last letter
  await expect(page.locator("#sheet-name")).toHaveText(text.split("\n")[0]!);
}

/** The text of the page as it is, line breaks included. */
const textOf = (page: Page) => page.evaluate(() => {
  const { editor: view } = (window as unknown as { __txtDebug: { state: { editor: { toDocumentModel(media: object): { blocks: Array<{ text?: string }> } } } } }).__txtDebug.state;
  return view.toDocumentModel({}).blocks.map((block) => block.text ?? "[media]").join("\n");
});

const settled = (page: Page) => page.waitForFunction(() => {
  const { state } = (window as unknown as { __txtDebug: { state: { unlocked: unknown; switchingSheet?: boolean } } }).__txtDebug;
  return state.unlocked && !state.switchingSheet;
});

/** A key that stays down: the keyboard repeats it until it comes up. */
async function hold(page: Page, key: string, ms: number): Promise<void> {
  await page.keyboard.down(key);
  for (let waited = 0; waited < ms; waited += 60) {
    await page.waitForTimeout(60);
    await page.keyboard.down(key);
  }
  await page.keyboard.up(key);
}

/** Back in front, as after a look at another window. */
const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

test("spec: a key held down on the way to a sheet writes nothing into it", async ({ page }) => {
  await register(page);
  await editor(page).fill("港の朝");
  await addSheet(page);
  await write(page, "読みたい本\n二行目");

  // Enter on a row.
  await page.keyboard.press("Control+/");
  await page.keyboard.press("End");
  await expect(row(page, "メイン")).toBeFocused();
  await hold(page, "Enter", 1200);
  await expect(page.locator("#sheet-name")).toHaveText("メイン");
  expect(await textOf(page)).toBe("港の朝");
  await page.keyboard.press("Control+/");
  await page.keyboard.press("Home");
  await hold(page, "Enter", 1200);
  await expect(page.locator("#sheet-name")).toHaveText("読みたい本");
  expect(await textOf(page)).toBe("読みたい本\n二行目");

  // Enter on the sheet that is open already.
  await page.keyboard.press("Control+/");
  await expect(row(page, "読みたい本")).toBeFocused();
  await page.waitForTimeout(450); // before that it counts as the second press of what opened the list
  await hold(page, "Enter", 600);
  await expect(tray(page)).toBeHidden();
  expect(await textOf(page)).toBe("読みたい本\n二行目");

  // N in the list, and Enter on the page with the plus.
  await page.keyboard.press("Control+/");
  await hold(page, "n", 1500);
  await expect(page.locator("#sheet-name")).toHaveText("白紙のシート");
  expect(await textOf(page)).toBe("");
  await selectSheet(page, "読みたい本");
  await page.locator("#add-button").focus();
  await hold(page, "Enter", 1500);
  await expect(page.locator("#sheet-name")).toHaveText("白紙のシート");
  expect(await textOf(page)).toBe("");

  // Once it is up, the same key writes again; and a key held in the text repeats as always.
  await expect(editor(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => textOf(page)).toBe("\n");
  await hold(page, "a", 180);
  await expect.poll(async () => (await textOf(page)).length).toBeGreaterThan(3);
});

test("spec: a sheet that another device has added is in the list at its first opening", async ({ page, context }) => {
  await register(page);
  await addSheet(page);
  await write(page, "読みたい本");
  await selectSheet(page, "メイン");

  const phone = await context.newPage();
  await phone.goto("/");
  await expect(phone.locator("#sheet-line")).toHaveText("ほかに 1 枚");
  await addSheet(phone);
  await write(phone, "電話で書いた買い物");

  // The other window comes to the front again.
  await page.bringToFront();
  await page.waitForTimeout(5000);
  await comeBack(page);
  await expect(page.locator("#sheet-line")).toHaveText("ほかに 2 枚");
  await openSheets(page);
  await expect(row(page, "電話で書いた買い物")).toBeVisible();
  await closeTray(page);

  // Nobody left the window this time: the row comes while the list is open,
  // on top, so that no row under a finger moves.
  await addSheet(phone);
  await write(phone, "駅で思いついたこと");
  await openSheets(page);
  const place = async (label: string) => (await row(page, label).boundingBox())!.y;
  await page.waitForTimeout(250);
  const before = await place("読みたい本");
  await expect(row(page, "駅で思いついたこと")).toBeVisible();
  await expect(tray(page).locator(".tray-list .row-label").first()).toHaveText("駅で思いついたこと");
  expect(Math.abs(await place("読みたい本") - before)).toBeLessThan(1);
  await row(page, "駅で思いついたこと").click();
  await expect(editor(page)).toHaveText("駅で思いついたこと");
  await phone.close();
});

test("spec: one tap on the plus is enough while Japanese is being composed", async ({ page }) => {
  const client = await register(page);
  await editor(page).click();
  await page.keyboard.insertText("港の");
  await client.send("Input.imeSetComposition", { text: "あさ", selectionStart: 2, selectionEnd: 2 });
  await expect(editor(page)).toContainText("港のあさ");
  await page.locator("#add-button").click();
  await expect(page.locator("#sheet-name")).toHaveText("白紙のシート");
  await selectSheet(page, "メイン");
  await expect(editor(page)).toHaveText("港のあさ"); // the word came along
});

test("spec: with a mouse and keys the writing goes on where it was, and never before the first line", async ({ page }) => {
  await register(page);
  const long = Array.from({ length: 60 }, (_, index) => `${index + 1}行目`).join("\n");
  await editor(page).fill(long);
  await page.waitForTimeout(300);
  await addSheet(page);
  await write(page, "読みたい本\n海辺の図鑑");
  await selectSheet(page, "メイン");
  // The caret goes to the end of the third line.
  await page.evaluate(() => window.scrollTo(0, 0));
  await editor(page).click({ position: { x: 300, y: 72 } });
  await page.evaluate(() => window.scrollTo(0, 420));
  await page.waitForTimeout(100);

  await selectSheet(page, "読みたい本");
  await expect(editor(page)).toBeFocused();
  await page.keyboard.insertText("・星の本");
  await expect.poll(() => textOf(page)).toBe("読みたい本\n海辺の図鑑・星の本");
  await expect(page.locator("#sheet-name")).toHaveText("読みたい本");

  await selectSheet(page, "メイン");
  await expect(editor(page)).toBeFocused();
  await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(420);
  await page.keyboard.insertText("！");
  await expect.poll(async () => (await textOf(page)).split("\n")[2]).toBe("3行目！");

  // A sheet that was not open before in this visit: at its end, seen from its top.
  await page.waitForTimeout(1500); // sent
  await page.reload();
  await expect(page.locator("#sheet-button")).toBeVisible();
  await selectSheet(page, "読みたい本");
  await page.keyboard.insertText("。");
  await expect.poll(() => textOf(page)).toBe("読みたい本\n海辺の図鑑・星の本。");
});

test("spec: at the limit the message says where a blank sheet is", async ({ page }) => {
  await register(page);
  await addSheet(page);
  for (let n = 1; n <= 7; n++) {
    await write(page, `メモ ${n}`);
    await addSheet(page);
  }
  // The blank one is hidden: the plus does not take it out by itself.
  const blank = await openSheetId(page);
  await selectSheet(page, "メモ 1");
  await openOrganize(page);
  await row(page, "白紙のシート").click();
  await expect(row(page, "白紙のシート")).toHaveAttribute("aria-checked", "false");
  await closeTray(page);
  await page.locator("#add-button").click();
  await expect(page.locator("#toast")).toHaveText(`${LIMIT}白紙のシートが「整理」にあります。`);

  // Shown again, but someone may hold a link to it.
  await openOrganize(page);
  await row(page, "白紙のシート").click();
  await expect(row(page, "白紙のシート")).toHaveAttribute("aria-checked", "true");
  await closeTray(page);
  await selectSheet(page, "白紙のシート");
  expect(await openSheetId(page)).toBe(blank);
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "閲覧用リンクを作成").click();
  await expect(tray(page).getByRole("textbox", { name: "共有リンク" })).toBeVisible();
  await closeTray(page);
  await selectSheet(page, "メモ 1");
  await page.locator("#add-button").click();
  await expect(page.locator("#toast")).toHaveText(`${LIMIT}一覧に、共有したことのある白紙のシートがあります。`);
  await settled(page);
  await expect(editor(page)).toHaveText("メモ 1");
});

test("spec: without a connection the plus on a blank sheet says that it is blank, and it can be written on", async ({ page, context }) => {
  await register(page);
  await addSheet(page);
  await context.setOffline(true);
  await page.locator("#add-button").click();
  await expect(page.locator("#toast")).toHaveText("このシートは、まだ白紙です。");
  await expect(editor(page)).toBeFocused();
  await page.keyboard.insertText("圏外で書いたこと");
  await context.setOffline(false);
  await expect(page.locator("#sheet-name")).toHaveText("圏外で書いたこと", { timeout: 40_000 });
});
