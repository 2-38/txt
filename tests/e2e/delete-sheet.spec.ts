/**
 * Deleting one extra sheet under 「シートを整理」 (spec §21): the chosen one
 * and nothing else, never on one tap, never on what was not looked at, and
 * never with words that were not sent.
 */
import { mkdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Browser, BrowserContext, FileChooser, Page } from "@playwright/test";
import { prepareShareURL } from "../../packages/protocol/src/sheet-share.ts";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, closeTray, openAccount, openMore, openOrganize, openSheetId, openSheets, row, selectSheet, tray, trayTitle } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const status = (page: Page) => page.locator("#sync-status");
const toast = (page: Page) => page.locator("#toast");
const question = (page: Page) => page.locator("dialog#dialog[open]");
const count = (page: Page) => page.locator("#sheet-count");
const card = (page: Page) => tray(page).locator(".sheet-card");
const trash = (page: Page, name: string) => tray(page).getByRole("button", { name: `「${name}」を削除`, exact: true });
const button = (page: Page, name: string) => tray(page).getByRole("button", { name, exact: true });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
const ASK = "このシートを削除しますか";
const ONE_SHEET = /\/api\/v1\/sheets\/[^/?]+$/;

test.use({ viewport: { width: 390, height: 844 } });

async function register(page: Page): Promise<void> {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift"); // the hints of the first visit go
}

const saved = (page: Page) => expect(status(page)).toHaveText(/^$|^同期済み$/);

async function write(page: Page, text: string): Promise<void> {
  await editor(page).fill(text);
  await saved(page);
}

async function newSheet(page: Page, text: string): Promise<string> {
  await addSheet(page);
  if (text) {
    await write(page, text);
    await expect(page.locator("#sheet-name")).toHaveText(text.split("\n")[0]!);
  }
  return (await openSheetId(page))!;
}

async function attach(page: Page, name: string): Promise<void> {
  await editor(page).press("Control+End");
  await page.locator("#file-input").setInputFiles({ name, mimeType: "image/png", buffer: PNG });
  await expect.poll(() => page.getByRole("img", { name }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await saved(page);
}

/** To the question about a sheet. The place of the first tap takes no second one for a moment (§4.2). */
async function askAbout(page: Page, name: string): Promise<void> {
  await trash(page, name).click();
  await expect(trayTitle(page)).toHaveText(ASK);
  await expect(button(page, "削除する")).toBeVisible();
  await page.waitForTimeout(400);
}

/** How many drafts this device keeps for a sheet. */
const draftsOf = (page: Page, sheet: string): Promise<number> => page.evaluate((id) => new Promise<number>((resolve, reject) => {
  const open = indexedDB.open("txt-drafts");
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    const keys = db.transaction(db.objectStoreNames[0]!).objectStore(db.objectStoreNames[0]!).getAllKeys();
    keys.onsuccess = () => {
      db.close();
      resolve((keys.result as string[][]).filter((key) => key[1] === id).length);
    };
  };
}), sheet);

const serverSheets = (page: Page): Promise<string[]> => page.evaluate(async () =>
  ((await (await fetch("/api/v1/sheets")).json()) as { sheets: Array<{ id: string }> }).sheets.map(({ id }) => id));

async function another(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/");
  await expect(editor(page)).toBeVisible({ timeout: 30_000 });
  return page;
}

async function capture(page: Page, file: string): Promise<void> {
  const directory = process.env.TXT_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.waitForTimeout(350); // the tray has come up
  await page.screenshot({ path: `${directory}/${file}.png` });
}

/** A change of the page's own requests: `route` does not see what a second tab sends. */
async function refuseSaves(page: Page): Promise<void> {
  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = (input, init) => (init?.method === "PUT" ? Promise.reject(new TypeError("Failed to fetch")) : send(input, init));
  });
}

async function makeLink(page: Page, kind: "閲覧用" | "共同編集用"): Promise<string> {
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, `${kind}リンクを作成`).click();
  const url = await tray(page).getByRole("textbox", { name: "共有リンク" }).inputValue();
  await closeTray(page);
  return url;
}

async function asGuest(browser: Browser, run: (guest: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 } });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

test("spec: a hidden sheet with text and an attachment is deleted after the question; cancelling and all others stay", async ({ page }) => {
  await register(page);
  await write(page, "以前のメイン");
  await openMore(page);
  await row(page, "いまの1枚を保管して白紙にする").click();
  await button(page, "保管して白紙にする").click();
  await expect(editor(page)).toHaveText("");
  await write(page, "メインの文");
  await newSheet(page, "旅行の持ち物");
  await attach(page, "map.png");
  await newSheet(page, "週末の買い物\nりんご");
  await attach(page, "list.png");

  await openOrganize(page);
  await capture(page, "1-organize");
  // The switch hides and deletes nothing; the button beside it is another one.
  await row(page, "旅行の持ち物").click();
  await expect(row(page, "旅行の持ち物")).toHaveAttribute("aria-checked", "false");
  await expect(count(page)).toHaveText("追加 2 / 8 枚 · 非表示 1 枚");
  const box = (await trash(page, "旅行の持ち物").boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await expect(tray(page).getByRole("button", { name: /メイン.*削除/ })).toHaveCount(0);

  await askAbout(page, "旅行の持ち物");
  await expect(card(page)).toContainText("旅行の持ち物");
  await expect(card(page)).toContainText("一覧では非表示");
  await expect(card(page)).toContainText("添付 1件");
  await expect(card(page)).not.toContainText("いま開いている");
  await expect(tray(page)).toContainText("本文と添付は元に戻せません。共有リンクも使えなくなります。");
  await expect(tray(page)).toContainText("メイン、ほかのシート、過去のバックアップは変わりません。");
  // A key that is still held must not answer, and what changes nothing is the lowest.
  await expect(trayTitle(page)).toBeFocused();
  await page.keyboard.press("Enter");
  const [yes, no] = await Promise.all(["削除する", "やめる"].map((name) => button(page, name).boundingBox()));
  expect(no!.y).toBeGreaterThan(yes!.y);
  await capture(page, "2-ask");
  await button(page, "やめる").click();
  await expect(trayTitle(page)).toHaveText("シートを整理");
  expect(await serverSheets(page)).toHaveLength(2);

  await page.waitForTimeout(400);
  await askAbout(page, "旅行の持ち物");
  await button(page, "削除する").click();
  await expect(tray(page).locator(".tray-say")).toHaveText("「旅行の持ち物」を削除しました。");
  await expect(trayTitle(page)).toHaveText("シートを整理");
  await expect(row(page, "旅行の持ち物")).toHaveCount(0);
  await expect(row(page, "週末の買い物")).toHaveAttribute("aria-checked", "true");
  await expect(count(page)).toHaveText("追加 1 / 8 枚 · 非表示 0 枚");
  await capture(page, "3-done");
  await closeTray(page);

  // The sheet that was open is still open, with its text and its attachment.
  await expect(editor(page)).toContainText("りんご");
  await page.reload();
  await expect(editor(page)).toHaveText("メインの文");
  await selectSheet(page, "週末の買い物");
  await expect.poll(() => page.getByRole("img", { name: "list.png" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await selectSheet(page, "メイン");
  await openMore(page);
  await expect(row(page, "過去のバックアップ")).toContainText("1件");
});

test("spec: the open sheet, blank or not, gives way to main; the last one takes the list along", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  await newSheet(page, "古い下書き");
  const blank = await newSheet(page, "");
  await openOrganize(page);
  await askAbout(page, "白紙のシート");
  await expect(card(page)).toContainText("いま開いているシート");
  await button(page, "削除する").click();
  await expect(toast(page)).toHaveText("「白紙のシート」を削除しました。");
  await expect(tray(page)).toBeHidden();
  await expect(editor(page)).toHaveText("メインの文");
  await expect(page.locator("#sheet-name")).toHaveText("メイン");
  expect(await serverSheets(page)).not.toContain(blank);
  await capture(page, "4-open-done");
  await editor(page).press("Control+End");
  await page.keyboard.insertText("・続き");
  await saved(page);

  await openOrganize(page);
  await askAbout(page, "古い下書き");
  await button(page, "削除する").click();
  await expect(toast(page)).toHaveText("「古い下書き」を削除しました。");
  await expect(tray(page)).toBeHidden();
  await expect(page.locator("#sheet-button")).toBeHidden();
  await page.reload();
  await expect(editor(page)).toHaveText("メインの文・続き");
});

test("spec: with all eight in use, deleting one makes room for a new one and keeps the other seven", async ({ page }) => {
  await register(page);
  const ids: string[] = [];
  for (let n = 1; n <= 8; n++) ids.push(await newSheet(page, `シート${n}`));
  await page.locator("#add-button").click();
  await expect(toast(page)).toContainText("追加は8枚まで");
  await openOrganize(page);
  await askAbout(page, "シート3");
  await button(page, "削除する").click();
  await expect(count(page)).toHaveText("追加 7 / 8 枚 · 非表示 0 枚");
  await closeTray(page);
  const added = await newSheet(page, "新しいシート");
  expect((await serverSheets(page)).sort()).toEqual([...ids.filter((id) => id !== ids[2]), added].sort());
  await page.reload();
  await expect(editor(page)).toBeVisible();
  for (const name of ["シート1", "シート8", "新しいシート"]) {
    await selectSheet(page, name);
    await expect(editor(page)).toHaveText(name);
  }
});

test("spec: the links of a deleted sheet are dead, on an open page and for whoever comes later; other links work", async ({ page, browser }) => {
  await register(page);
  await newSheet(page, "残す相談");
  const kept = await makeLink(page, "閲覧用");
  await newSheet(page, "終わった相談");
  const [read, edit] = [await makeLink(page, "閲覧用"), await makeLink(page, "共同編集用")];
  await asGuest(browser, async (guest) => {
    await guest.goto(edit);
    await expect(editor(guest)).toHaveText("終わった相談");
    await openOrganize(page);
    await askAbout(page, "終わった相談");
    await expect(card(page)).toContainText("共有中");
    await expect(tray(page)).toContainText("共同編集の前に戻すための内容も消えます。");
    await capture(page, "5-ask-shared");
    await button(page, "削除する").click();
    await expect(toast(page)).toHaveText("「終わった相談」を削除しました。");
    // What the guest wrote stays on their screen; they are told, and nothing is sent.
    await editor(guest).fill("終わった相談への追記");
    await expect(status(guest)).toHaveText("共有リンクを確認してください。");
    await expect(editor(guest)).toHaveText("終わった相談への追記");
  });
  for (const url of [read, edit]) {
    await asGuest(browser, async (guest) => {
      await guest.goto(url);
      await expect(guest.getByText("共有シートを開けませんでした。")).toBeVisible();
      await expect(editor(guest)).toBeHidden();
    });
  }
  await asGuest(browser, async (guest) => {
    await guest.goto(kept);
    await expect(editor(guest)).toHaveText("残す相談");
  });
});

test("spec: what was written elsewhere after the question is not deleted: it is shown, and asked about again", async ({ page, context }) => {
  await register(page);
  const id = await newSheet(page, "会議の準備");
  await selectSheet(page, "メイン");
  const other = await another(context);
  await selectSheet(other, "会議の準備");
  await openOrganize(page);
  await askAbout(page, "会議の準備");
  await write(other, "会議で決まったこと");
  await button(page, "削除する").click();
  await expect(tray(page)).toContainText("確認のあとに内容が変わりました。もう一度確かめてください。");
  await expect(card(page)).toContainText("会議で決まったこと");
  await capture(page, "6-changed");
  expect(await serverSheets(page)).toEqual([id]);

  // The other tab has nothing that was not sent: it goes to main, and says why.
  await page.waitForTimeout(400);
  await button(page, "削除する").click();
  await expect(toast(page)).toHaveText("「会議で決まったこと」を削除しました。");
  const mark = (tab: Page) => tab.evaluate((key) => localStorage.getItem(key), `txt.seen.${id}`);
  expect(await mark(page)).toBeNull(); // deleted by its owner, here
  await other.bringToFront();
  await expect.poll(() => openSheetId(other), { timeout: 20_000 }).toBeNull();
  await expect(toast(other)).toHaveText("このシートは、ほかの画面で削除されました。");
  await expect(question(other)).toHaveCount(0);
  await expect(other.locator("#sheet-button")).toBeHidden();
});

test("spec: words that another tab could not send outlive the sheet, and are offered for one of their own", async ({ page, context }) => {
  await register(page);
  await write(page, "メインの文");
  await newSheet(page, "共通のメモ");
  await selectSheet(page, "メイン");
  const other = await another(context);
  await selectSheet(other, "共通のメモ");
  await refuseSaves(other);
  await editor(other).fill("共通のメモ\n送れなかった行");
  await expect(status(other)).toHaveText("端末に保存済み・未同期");

  await openOrganize(page);
  await askAbout(page, "共通のメモ");
  await button(page, "削除する").click();
  await expect(toast(page)).toHaveText("「共通のメモ」を削除しました。");
  await other.bringToFront();
  await expect(question(other)).toContainText("未同期の入力が残っています", { timeout: 20_000 });
  await expect(question(other)).toContainText("送れなかった行");
  expect(await openSheetId(other)).toBeNull();
  await expect(editor(other)).toHaveText("メインの文");
  await other.waitForTimeout(500);
  await question(other).getByRole("button", { name: "追加シートとして取り込む" }).click();
  await expect(editor(other)).toContainText("送れなかった行");
  await expect.poll(() => serverSheets(other)).toHaveLength(1);
  // Answered once, and never again.
  await other.reload();
  await expect(editor(other)).toHaveText("メインの文");
  await other.waitForTimeout(1_500);
  await expect(question(other)).toHaveCount(0);
});

test("spec: words taken back while their save was unanswered outlive the sheet as well", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  const id = await newSheet(page, "残したい行");
  let lose = (): void => undefined;
  let isStored = false;
  await page.route(ONE_SHEET, async (route) => {
    if (route.request().method() !== "PUT" || isStored) return route.fallback();
    await route.fetch();
    isStored = true;
    await new Promise<void>((resolve) => { lose = resolve; });
    await route.abort("connectionreset");
  });
  await editor(page).fill("書きかえた行");
  await expect.poll(() => isStored).toBe(true);
  await editor(page).fill("残したい行");
  expect(await page.evaluate(async (sheet) => {
    const etag = (await fetch(`/api/v1/sheets/${sheet}`)).headers.get("etag")!;
    return (await fetch(`/api/v1/sheets/${sheet}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status;
  }, id)).toBe(200);
  lose();
  await expect(question(page)).toContainText("未同期の入力が残っています", { timeout: 20_000 });
  await expect(question(page)).toContainText("残したい行");
  await page.waitForTimeout(500);
  await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
  await expect(editor(page)).toContainText("残したい行");
  await expect.poll(() => serverSheets(page)).toHaveLength(1);
});

/** Leaves words on a sheet that is deleted then, and opens the page anew without a list of sheets, until the function it returns is called. */
async function reopenWithoutList(page: Page, name: string, words: string): Promise<() => Promise<void>> {
  const id = await newSheet(page, name);
  await refuseSaves(page);
  await editor(page).fill(words);
  await expect(status(page)).toHaveText("端末に保存済み・未同期");
  await page.waitForTimeout(600);
  await page.goto("/privacy");
  expect(await page.evaluate(async (sheet) => {
    const etag = (await fetch(`/api/v1/sheets/${sheet}`)).headers.get("etag")!;
    return (await fetch(`/api/v1/sheets/${sheet}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status;
  }, id)).toBe(200);
  let [isCut, refused] = [true, 0];
  await page.route(/\/api\/v1\/sheets$/, (route) => {
    if (!isCut) return route.fallback();
    refused += 1;
    return route.abort("internetdisconnected");
  });
  await page.goto("/");
  await expect(editor(page)).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => refused).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  await expect(question(page)).toHaveCount(0);
  return () => { isCut = false; return page.evaluate(() => { window.dispatchEvent(new Event("online")); }); };
}

test("spec: words left on a deleted sheet are offered once the list can be had, but not in the middle of a conversion", async ({ page, context }) => {
  await register(page);
  await write(page, "メインの文");
  const restore = await reopenWithoutList(page, "消されるシート", "消されるシートに残した行");
  await editor(page).press("Control+End");
  const ime = await context.newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "へんかん", selectionStart: 4, selectionEnd: 4 });
  const listed = page.waitForResponse(/\/api\/v1\/sheets$/);
  await restore();
  await listed;
  await page.waitForTimeout(1_000);
  await expect(question(page)).toHaveCount(0);
  await ime.send("Input.insertText", { text: "変換" });
  await expect(question(page)).toContainText("消されるシートに残した行", { timeout: 10_000 });
  await expect(editor(page)).toContainText("変換");
  await page.waitForTimeout(500);
  await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
  await expect(editor(page)).toHaveText("消されるシートに残した行");
  await expect.poll(() => serverSheets(page)).toHaveLength(1);
  // Taken in once: neither another list nor another start asks again.
  await restore();
  await page.reload();
  await expect(editor(page)).toHaveText(/^(メインの文変換|変換メインの文)$/);
  await page.waitForTimeout(1_500);
  await expect(question(page)).toHaveCount(0);
});

for (const at of ["first", "last"] as const) {
  test(`spec: one sheet that nobody can ask about does not hold back the words of another, and comes later, once (${at})`, async ({ page }) => {
    await register(page);
    await write(page, "メインの文");
    const sheets: Array<{ id: string; words: string }> = [];
    for (const name of ["一枚目", "二枚目"]) sheets.push({ id: await newSheet(page, name), words: `${name}に残した行` });
    await page.route(ONE_SHEET, (route) => (route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.fallback()));
    for (const { id, words } of sheets) {
      if (await openSheetId(page) !== id) {
        await page.goto("/"); // a switch would wait for the save
        await expect(editor(page)).toHaveText("メインの文");
        await selectSheet(page, words.slice(0, 3));
      }
      await editor(page).fill(words);
      await expect(status(page)).toHaveText("端末に保存済み・未同期");
      await page.waitForTimeout(600);
    }
    await page.goto("/privacy");
    for (const { id } of sheets) expect(await deleteElsewhere(page, id)).toBe(200);
    sheets.sort((a, b) => (a.id < b.id ? -1 : 1)); // as the device lists them
    const [cut, other] = at === "first" ? [sheets[0]!, sheets[1]!] : [sheets[1]!, sheets[0]!];
    let isCut = true;
    await page.route(ONE_SHEET, (route) => (isCut && route.request().url().includes(cut.id) ? route.abort("internetdisconnected") : route.fallback()));
    await page.goto("/");
    await expect(question(page)).toContainText(other.words, { timeout: 20_000 });
    // Another list while it is open: it is not found twice.
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
    await page.waitForTimeout(3_500);
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
    await question(page).getByRole("button", { name: "破棄する" }).click();
    await expect(question(page)).toHaveCount(0);
    await expect.poll(() => draftsOf(page, other.id)).toBe(0);
    expect(await draftsOf(page, cut.id)).toBeGreaterThan(0);
    isCut = false;
    await page.waitForTimeout(3_500);
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
    await expect(question(page)).toContainText(cut.words, { timeout: 20_000 });
    await page.waitForTimeout(500);
    await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
    await expect(editor(page)).toHaveText(cut.words);
    await page.waitForTimeout(1_000);
    await expect(question(page)).toHaveCount(0);
    expect(await serverSheets(page)).toHaveLength(1);
  });
}

for (const how of ["goes through", "fails"] as const) {
  test(`spec: words that are found while others are being taken in are offered after the switch, and stay (it ${how})`, async ({ page }) => {
    await register(page);
    await write(page, "メインの文");
    const sheets: Array<{ id: string; words: string }> = [];
    for (const name of ["一枚目", "二枚目"]) sheets.push({ id: await newSheet(page, name), words: `${name}に残した行` });
    const old = sheets.map(({ id }) => id);
    await page.route(ONE_SHEET, (route) => (route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.fallback()));
    for (const { id, words } of sheets) {
      if (await openSheetId(page) !== id) {
        await page.goto("/"); // a switch would wait for the save
        await expect(editor(page)).toHaveText("メインの文");
        await selectSheet(page, words.slice(0, 3));
      }
      await editor(page).fill(words);
      await expect(status(page)).toHaveText("端末に保存済み・未同期");
      await page.waitForTimeout(600);
    }
    await page.goto("/privacy");
    for (const id of old) expect(await deleteElsewhere(page, id)).toBe(200);
    const [first, second] = sheets as [typeof sheets[0], typeof sheets[0]];

    // The second cannot be asked about at first; then its answer waits for `answer`.
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    let isCut = true;
    let asked = 0;
    // The new sheet is there, and reading it waits for `open`.
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    let reads = 0;
    await page.route(ONE_SHEET, async (route) => {
      const url = route.request().url();
      if (route.request().method() !== "GET") return route.fallback();
      if (url.includes(second.id)) {
        if (isCut) return route.abort("internetdisconnected");
        asked += 1;
        await answered;
      } else if (!url.includes(first.id) && (reads += 1) === 1) {
        await opened;
        if (how === "fails") return route.abort("internetdisconnected");
      }
      return route.fallback();
    });
    await page.goto("/");
    await expect(question(page)).toContainText(first.words, { timeout: 20_000 });
    isCut = false;
    await page.waitForTimeout(3_500);
    await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
    await expect.poll(() => asked).toBe(1);
    await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
    await expect.poll(() => reads).toBe(1);
    const looked = page.waitForResponse((response) => response.url().includes(second.id));
    answer();
    await looked;
    await page.waitForTimeout(700);
    await expect(question(page)).toHaveCount(0); // it would go with the switch
    open();
    await expect(question(page)).toContainText(second.words, { timeout: 20_000 });
    await expect(editor(page)).toHaveText(how === "fails" ? "メインの文" : first.words);
    await page.waitForTimeout(1_500);
    await expect(question(page)).toContainText(second.words);
    await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
    await expect(editor(page)).toHaveText(second.words);
    await page.waitForTimeout(1_000);
    await expect(question(page)).toHaveCount(0);
    expect(await serverSheets(page)).toHaveLength(2);
  });
}

test("spec: a list that comes after a lock brings nothing of the sheets before to the entrance, nor to another account", async ({ page, context }) => {
  const { client, authenticatorId } = await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  const key = await registerViaOnboarding(page); // of the one who comes next
  await expect(editor(page)).toBeVisible();
  await write(page, "次の人の文");
  await context.clearCookies();
  await page.reload();
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  const restore = await reopenWithoutList(page, "消されるシート", "前の人の行");
  await openMore(page);
  await row(page, "今すぐロック").click();
  await expect(page.locator("#gate")).toBeVisible();
  await client.send("WebAuthn.clearCredentials", { authenticatorId }); // as on a device without the passkeys
  await restore();
  await page.waitForTimeout(1_000);
  await expect(question(page)).toHaveCount(0);
  await page.locator("#gate").getByText("復旧キーで開く").click();
  await page.locator("#recovery-input").fill(key);
  await page.locator("#recovery-submit").click();
  await page.getByRole("button", { name: "保存しました" }).click();
  await expect(editor(page)).toHaveText("次の人の文");
  await restore();
  await page.waitForTimeout(2_000);
  await expect(question(page)).toHaveCount(0);
  expect(await page.content()).not.toContain("前の人の行");
});

test("spec: the question knows of a restore point that was made after the list was opened", async ({ page, baseURL }) => {
  await register(page);
  const id = await newSheet(page, "あとで共同編集");
  await selectSheet(page, "メイン");
  await openOrganize(page);
  const lost = "共同編集の前に戻すための内容も消えます。";
  await askAbout(page, "あとで共同編集");
  await expect(tray(page)).not.toContainText(lost);
  await button(page, "やめる").click();
  await page.waitForTimeout(400);
  const { id: link, publicKey } = await prepareShareURL(baseURL!, new Uint8Array(32));
  expect(await page.evaluate(async ({ sheet, body }) => {
    const etag = (await fetch(`/api/v1/sheets/${sheet}`)).headers.get("etag")!;
    return (await fetch(`/api/v1/sheets/${sheet}/shares/edit`, {
      method: "PUT", headers: { "content-type": "application/json", "x-txt-request": "1", "if-match": etag }, body,
    })).status;
  }, { sheet: id, body: JSON.stringify({ id: link, publicKey }) })).toBe(200);
  await askAbout(page, "あとで共同編集");
  await expect(tray(page)).toContainText("共有中");
  await expect(tray(page)).toContainText(lost);
});

test("spec: words of a closed tab are found after their sheet was deleted elsewhere", async ({ page, context }) => {
  await register(page);
  const id = await newSheet(page, "出先のメモ");
  await refuseSaves(page);
  await editor(page).fill("出先のメモ\n閉じる前の行");
  await expect(status(page)).toHaveText("端末に保存済み・未同期");
  await page.waitForTimeout(600);
  await page.close({ runBeforeUnload: false });
  const later = await context.newPage();
  await later.goto("/privacy"); // the app's origin, and no tab with a sheet
  // Another device deletes it.
  expect(await later.evaluate(async (sheet) => {
    const etag = (await fetch(`/api/v1/sheets/${sheet}`)).headers.get("etag")!;
    return (await fetch(`/api/v1/sheets/${sheet}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status;
  }, id)).toBe(200);
  await later.goto("/");
  await expect(question(later)).toContainText("閉じる前の行", { timeout: 20_000 });
  await later.waitForTimeout(500);
  await question(later).getByRole("button", { name: "破棄する" }).click();
  await expect.poll(() => draftsOf(later, id)).toBe(0);
  await later.reload();
  await expect(editor(later)).toBeVisible();
  await later.waitForTimeout(1_500);
  await expect(question(later)).toHaveCount(0);
});

test("spec: a lost answer is cleared up with the list, and never told as something it was not", async ({ page }) => {
  await register(page);
  const first = await newSheet(page, "一枚目");
  const second = await newSheet(page, "二枚目");
  await selectSheet(page, "メイン");
  let mode: "refuse" | "swallow" | "old" | "pass" = "refuse";
  let isDown = false;
  await page.route(ONE_SHEET, async (route) => {
    if (route.request().method() !== "DELETE" || mode === "pass") return route.fallback();
    if (mode === "old") return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":{"code":"NOT_FOUND","message":"not found"}}' });
    if (mode === "swallow") {
      await route.fetch();
      isDown = true;
    }
    return route.abort("internetdisconnected");
  });
  await page.route(/\/api\/v1\/sheets$/, (route) => (isDown ? route.abort("internetdisconnected") : route.fallback()));

  // A server of the version before.
  mode = "old";
  await openOrganize(page);
  await askAbout(page, "一枚目");
  await button(page, "削除する").click();
  await expect(tray(page)).toContainText("シートを削除できませんでした。もう一度お試しください。");
  expect(await serverSheets(page)).toHaveLength(2);
  // It was done, but nobody can say so yet.
  mode = "swallow";
  await page.waitForTimeout(400);
  await button(page, "再試行").click();
  await expect(tray(page)).toContainText("シートを削除できたか、まだ確認できません。あとから削除されることがあります。");
  await capture(page, "7-doubt");
  isDown = false;
  mode = "pass";
  await page.waitForTimeout(400);
  await button(page, "再試行").click();
  await expect(tray(page).locator(".tray-say")).toHaveText("「一枚目」を削除しました。");
  expect(await serverSheets(page)).toEqual([second]);
  // No answer said so, only the list does: the newest copy stays known (spec §10.4).
  expect(await markOf(page, first)).not.toBeNull();
});

test("spec: a deletion that nobody answered is in doubt until it arrives, and going back does not look like calling it back", async ({ page }) => {
  await register(page);
  const first = await newSheet(page, "消すシート");
  const second = await newSheet(page, "書きなおすシート");
  const third = await newSheet(page, "ほかのシート");
  await selectSheet(page, "メイン");
  const late: Array<{ url: string; etag: string }> = [];
  let isCut = true;
  await page.route(ONE_SHEET, async (route) => {
    const request = route.request();
    if (request.method() !== "DELETE" || !isCut) return route.fallback();
    late.push({ url: request.url(), etag: (await request.allHeaders())["if-match"]! });
    await route.abort("connectionreset");
  });
  const arrive = (request: { url: string; etag: string }) => page.evaluate(async ({ url, etag }) =>
    (await fetch(`${url}?late`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status, request);
  const doubt = async (name: string): Promise<void> => {
    await askAbout(page, name);
    await button(page, "削除する").click();
    await expect(tray(page)).toContainText("シートを削除できたか、まだ確認できません。あとから削除されることがあります。");
    await expect(tray(page)).toContainText("削除はもう送っています。一覧に戻っても取り消せません。");
    await expect(button(page, "やめる")).toHaveCount(0);
  };
  await openOrganize(page);
  await doubt("書きなおすシート");
  await capture(page, "10-in-doubt");
  await button(page, "一覧に戻る").click();
  await expect(row(page, "書きなおすシート")).toContainText("削除を確認中");
  await expect(row(page, "ほかのシート")).not.toContainText("削除を確認中");
  await page.waitForTimeout(400);
  await capture(page, "11-doubt-in-list");
  // Asked about again: the question knows of the first request.
  await askAbout(page, "書きなおすシート");
  await expect(tray(page)).toContainText("削除はもう送っています。一覧に戻っても取り消せません。");
  await expect(button(page, "やめる")).toHaveCount(0);
  await closeTray(page);

  // Written on since: neither the late request nor a new attempt with the old version deletes it.
  await selectSheet(page, "書きなおすシート");
  await write(page, "書きなおした内容");
  expect(await arrive(late[0]!)).toBe(412);
  await openSheets(page);
  await expect(row(page, "書きなおした内容")).not.toContainText("削除を確認中");
  await closeTray(page);
  await selectSheet(page, "メイン");
  await openOrganize(page);
  await askAbout(page, "書きなおした内容");
  await expect(button(page, "やめる")).toBeVisible();
  await expect(tray(page)).not.toContainText("もう送っています");
  await button(page, "やめる").click();
  await expect(row(page, "書きなおした内容")).not.toContainText("削除を確認中");
  await page.waitForTimeout(400);

  // This one does arrive, while the list is open: it is said then.
  await doubt("消すシート");
  await button(page, "一覧に戻る").click();
  isCut = false;
  expect(await arrive(late.at(-1)!)).toBe(200);
  await expect(tray(page).locator(".tray-say")).toHaveText("「消すシート」を削除しました。", { timeout: 20_000 });
  await expect(row(page, "消すシート")).toHaveCount(0);
  // Only the list says so: the newest copy stays known (spec §10.4).
  expect(await page.evaluate((id) => localStorage.getItem(`txt.seen.${id}`), first)).not.toBeNull();
  expect(late.map(({ url }) => url.split("/").at(-1))).toEqual([second, first]);
  expect(await serverSheets(page)).toEqual([second, third]);
});

test("spec: sheets of the same name are told apart in the list, by the button and in the question", async ({ page }) => {
  await register(page);
  const same = [await newSheet(page, "買い物\nりんご、牛乳"), await newSheet(page, "買い物\n電池、ねじ"), await newSheet(page, "読みたい本")];
  await selectSheet(page, "メイン");
  await openOrganize(page);
  const rows = tray(page).locator(".row").filter({ hasText: "買い物" });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("同名2枚の1枚目 · りんご、牛乳");
  await expect(rows.nth(1)).toContainText("同名2枚の2枚目 · 電池、ねじ");
  await expect(row(page, "読みたい本")).not.toContainText("同名");
  await capture(page, "12-same-name");
  await button(page, "「買い物」（同名2枚の2枚目）を削除").click();
  await expect(card(page)).toContainText("同名2枚の2枚目");
  await expect(card(page)).toContainText("電池、ねじ");
  await page.waitForTimeout(400);
  await capture(page, "13-same-name-ask");
  await button(page, "削除する").click();
  await expect(tray(page).locator(".tray-say")).toHaveText("「買い物」（同名2枚の2枚目）を削除しました。");
  expect(await serverSheets(page)).toEqual([same[0], same[2]]);
  // The only one of its name again.
  await expect(row(page, "買い物")).not.toContainText("同名");
  await expect(trash(page, "買い物")).toBeVisible();
});

test("spec: two blank sheets are two rows, and the chosen one goes", async ({ page }) => {
  await register(page);
  const ids = [await newSheet(page, "あ"), await newSheet(page, "い")];
  await write(page, "");
  await selectSheet(page, "あ");
  await write(page, "");
  await selectSheet(page, "メイン");
  await openOrganize(page);
  await expect(tray(page).locator(".row").filter({ hasText: "白紙のシート" })).toHaveCount(2);
  await button(page, "「白紙のシート」（同名2枚の1枚目）を削除").click();
  await expect(card(page)).toContainText("同名2枚の1枚目");
  await page.waitForTimeout(400);
  await button(page, "削除する").click();
  await expect(tray(page).locator(".tray-say")).toHaveText("「白紙のシート」（同名2枚の1枚目）を削除しました。");
  expect(await serverSheets(page)).toEqual([ids[1]]);
});

const deleteBehind = (page: Page, sheet: string): Promise<number> => page.evaluate(async (id) => {
  const etag = (await fetch(`/api/v1/sheets/${id}`)).headers.get("etag")!;
  return (await fetch(`/api/v1/sheets/${id}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status;
}, sheet);

test("spec: the switch of a sheet that was deleted elsewhere takes its row away, and does not blame the line", async ({ page }) => {
  await register(page);
  const [gone, kept] = [await newSheet(page, "消えたシート"), await newSheet(page, "残るシート")];
  await selectSheet(page, "メイン");
  await openOrganize(page);
  expect(await deleteBehind(page, gone)).toBe(200);
  await row(page, "消えたシート").click();
  await expect(tray(page).locator(".tray-say")).toHaveText("「消えたシート」は、もうありません。");
  await expect(row(page, "消えたシート")).toHaveCount(0);
  await expect(row(page, "残るシート")).toHaveAttribute("aria-checked", "true");
  await expect(count(page)).toContainText("追加 1 / 8 枚");
  await capture(page, "20-gone-switch");
  // A line that is down is still called so, and the row stays.
  await page.route(ONE_SHEET, (route) => (route.request().method() === "PATCH" ? route.abort("internetdisconnected") : route.fallback()));
  await page.waitForTimeout(400);
  await row(page, "残るシート").click();
  await expect(tray(page).locator(".tray-say")).toHaveText("シートの表示を変更できませんでした。通信を確認してください。");
  await expect(row(page, "残るシート")).toHaveAttribute("aria-checked", "true");
  expect(await serverSheets(page)).toEqual([kept]);
});

test("spec: whoever opens a sheet while this page deletes it is not told of another screen", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  await newSheet(page, "消すシート");
  await selectSheet(page, "メイン");
  let go!: () => void;
  const mayGo = new Promise<void>((resolve) => { go = resolve; });
  await page.route(ONE_SHEET, async (route) => {
    if (route.request().method() === "DELETE") await mayGo;
    await route.fallback();
  });
  await openOrganize(page);
  await askAbout(page, "消すシート");
  await button(page, "削除する").click();
  await expect(trayTitle(page)).toHaveText("シートを削除しています");
  await page.waitForTimeout(400);
  await closeTray(page);
  await selectSheet(page, "消すシート");
  go();
  await expect(toast(page)).toHaveText("「消すシート」を削除しました。", { timeout: 20_000 });
  await expect(editor(page)).toHaveText("メインの文");
  expect(await openSheetId(page)).toBeNull();
  await page.waitForTimeout(3_000);
  await expect(toast(page)).not.toContainText("ほかの画面で");
});

/** Uploads of this page never end. */
async function holdUploads(page: Page): Promise<void> {
  await page.evaluate(() => { XMLHttpRequest.prototype.send = () => undefined; });
}

for (const withWords of [false, true]) {
  test(`spec: an attachment on its way when its sheet is deleted elsewhere is said to be lost, and goes nowhere else (words: ${withWords})`, async ({ page, context }) => {
    await register(page);
    await write(page, "メインの文");
    await newSheet(page, "写真の置き場");
    await selectSheet(page, "メイン");
    const other = await another(context);
    await selectSheet(other, "写真の置き場");
    await holdUploads(other);
    if (withWords) await refuseSaves(other);
    await other.locator("#file-input").setInputFiles({ name: "umi.png", mimeType: "image/png", buffer: PNG });
    await expect(other.locator("#attach-progress")).toBeVisible();
    if (withWords) {
      await editor(other).fill("写真の置き場\n送れなかった行");
      await expect(status(other)).toHaveText("端末に保存済み・未同期");
    }
    await openOrganize(page);
    await askAbout(page, "写真の置き場");
    await button(page, "削除する").click();
    await expect(toast(page)).toHaveText("「写真の置き場」を削除しました。");
    await other.bringToFront();
    await expect(toast(other)).toHaveText(`このシートは、ほかの画面で削除されました。追加中の添付は残りません。${withWords ? "未同期の文は、この端末に残しています。" : ""}`, { timeout: 20_000 });
    expect(await openSheetId(other)).toBeNull();
    await expect(other.locator("#attach-progress")).toBeHidden();
    if (withWords) {
      await expect(question(other)).toContainText("送れなかった行");
      await expect(question(other)).toContainText("削除されたシートの添付は残りません。文だけを取り込めます。");
      await capture(other, "15-attachment-lost-words");
      await other.waitForTimeout(500);
      await question(other).getByRole("button", { name: "追加シートとして取り込む" }).click();
      await expect(editor(other)).toContainText("送れなかった行");
      await expect(editor(other).locator("img, video, audio")).toHaveCount(0);
      await selectSheet(other, "メイン");
    } else await capture(other, "14-attachment-lost");
    await expect(editor(other)).toHaveText("メインの文");
    await expect(editor(other).locator("img, video, audio")).toHaveCount(0);
  });
}

test("spec: a file chosen for a sheet that was deleted meanwhile is not put on main", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  const id = await newSheet(page, "写真の置き場");
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#attach-button").click();
  const picker = await chooser;
  await page.evaluate(async (sheet) => {
    const etag = (await fetch(`/api/v1/sheets/${sheet}`)).headers.get("etag")!;
    await fetch(`/api/v1/sheets/${sheet}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } });
  }, id);
  await expect.poll(() => openSheetId(page), { timeout: 20_000 }).toBeNull();
  await picker.setFiles({ name: "umi.png", mimeType: "image/png", buffer: PNG });
  await expect(toast(page)).toHaveText("シートが削除されたため、添付しませんでした。");
  await expect(editor(page)).toHaveText("メインの文");
  await expect(editor(page).locator("img")).toHaveCount(0);
  // Chosen on main itself it is taken as ever.
  await attach(page, "yama.png");
});

const NOT_OPEN = "ファイルを選んだシートが開いていないため、添付しませんでした。";
const picture = (name: string) => ({ name, mimeType: "image/png", buffer: PNG });

async function openPicker(page: Page): Promise<FileChooser> {
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#attach-button").click();
  return chooser;
}

async function lock(page: Page): Promise<void> {
  await openMore(page);
  await row(page, "今すぐロック").click();
  await expect(page.getByText("ロックしました。")).toBeVisible();
}

async function unlock(page: Page): Promise<void> {
  await page.getByRole("button", { name: "パスキーで開く" }).click();
  await expect(editor(page)).toBeVisible();
}

const deleteElsewhere = (page: Page, sheet: string) => page.evaluate(async (id) => {
  const etag = (await fetch(`/api/v1/sheets/${id}`)).headers.get("etag")!;
  return (await fetch(`/api/v1/sheets/${id}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status;
}, sheet);

for (const isDeleted of [false, true]) {
  test(`spec: files chosen for a sheet go nowhere else after a lock (deleted meanwhile: ${isDeleted})`, async ({ page }) => {
    await register(page);
    await write(page, "メインの文");
    const id = await newSheet(page, "写真の置き場");
    const starts: string[] = [];
    page.on("request", (request) => { if (request.method() === "POST" && request.url().includes("/media/")) starts.push(request.url()); });
    const picker = await openPicker(page);
    if (isDeleted) expect(await deleteElsewhere(page, id)).toBe(200);
    await lock(page);
    await unlock(page);
    expect(await openSheetId(page)).toBeNull();
    await picker.setFiles([picture("umi.png"), picture("yama.png")]);
    await expect(toast(page)).toHaveText(NOT_OPEN);
    if (!isDeleted) await capture(page, "21-chosen-for-another-sheet");
    await expect(editor(page)).toHaveText("メインの文");
    await expect(editor(page).locator("img")).toHaveCount(0);
    expect(starts).toEqual([]); // nor was room taken for them
    // Chosen on main itself they are taken as ever.
    await (await openPicker(page)).setFiles(picture("mori.png"));
    await expect(page.getByRole("img", { name: "mori.png" })).toBeVisible();
    await saved(page);
    if (isDeleted) return;
    await selectSheet(page, "写真の置き場");
    await expect(editor(page)).toHaveText("写真の置き場");
    await expect(editor(page).locator("img")).toHaveCount(0);
  });
}

test("spec: files chosen before a lock are taken once their own sheet is open again, and refused aloud while none is", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  await newSheet(page, "写真の置き場");
  // The same sheet again: it is where they belong.
  const again = await openPicker(page);
  await lock(page);
  await unlock(page);
  await selectSheet(page, "写真の置き場");
  await again.setFiles(picture("umi.png"));
  await expect(page.getByRole("img", { name: "umi.png" })).toBeVisible();
  await saved(page);
  // Another sheet came up without a lock.
  const other = await openPicker(page);
  await selectSheet(page, "メイン");
  await other.setFiles(picture("yama.png"));
  await expect(toast(page)).toHaveText(NOT_OPEN);
  await expect(editor(page).locator("img")).toHaveCount(0);
  // Nothing is open.
  const none = await openPicker(page);
  await lock(page);
  await none.setFiles(picture("mori.png"));
  await expect(toast(page)).toHaveText(NOT_OPEN);
  await capture(page, "22-chosen-while-locked");
  await unlock(page);
  await expect(editor(page)).toHaveText("メインの文");
  await expect(editor(page).locator("img")).toHaveCount(0);
});

test("spec: files chosen on main do not reach the main of another account that is opened after a lock", async ({ page, context }) => {
  const { client, authenticatorId } = await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  const key = await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  await write(page, "一人目の文");
  await context.clearCookies();
  await page.reload();
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  await write(page, "二人目の文");
  const picker = await openPicker(page);
  await lock(page);
  await client.send("WebAuthn.clearCredentials", { authenticatorId }); // as on a device without the passkeys
  await page.locator("#gate").getByText("復旧キーで開く").click();
  await page.locator("#recovery-input").fill(key);
  await page.locator("#recovery-submit").click();
  await page.getByRole("button", { name: "保存しました" }).click(); // the new recovery key
  await expect(editor(page)).toHaveText("一人目の文");
  await picker.setFiles(picture("umi.png"));
  await expect(toast(page)).toHaveText(NOT_OPEN);
  await expect(editor(page).locator("img")).toHaveCount(0);
});

test("spec: a sheet with something that is not sent cannot be deleted from its own page", async ({ page }) => {
  await register(page);
  const id = await newSheet(page, "書きかけ");
  await page.route(ONE_SHEET, (route) => (route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.fallback()));
  await editor(page).fill("書きかけの続き");
  await expect(status(page)).toHaveText("端末に保存済み・未同期");
  await openOrganize(page);
  await tray(page).getByRole("button", { name: /を削除$/ }).click();
  await expect(tray(page)).toContainText("このシートは、まだ同期されていません。通信を確認してください。");
  await expect(button(page, "削除する")).toHaveCount(0);
  await button(page, "戻る").last().click();
  await expect(trayTitle(page)).toHaveText("シートを整理");
  expect(await serverSheets(page)).toEqual([id]);
  await closeTray(page);
  await expect(editor(page)).toHaveText("書きかけの続き");
});

/** Every deletion from here on is lost on its way; the list of what can still arrive. */
async function loseDeletions(page: Page): Promise<Array<{ url: string; etag: string }>> {
  const late: Array<{ url: string; etag: string }> = [];
  await page.route(ONE_SHEET, async (route) => {
    const request = route.request();
    if (request.method() !== "DELETE" || request.url().endsWith("?late")) return route.fallback();
    late.push({ url: request.url(), etag: (await request.allHeaders())["if-match"]! });
    await route.abort("connectionreset");
  });
  return late;
}

const arriveLate = (page: Page, request: { url: string; etag: string }) => page.evaluate(async ({ url, etag }) =>
  (await fetch(`${url}?late`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status, request);

async function leaveInDoubt(page: Page, name: string): Promise<void> {
  await askAbout(page, name);
  await button(page, "削除する").click();
  await expect(tray(page)).toContainText("シートを削除できたか、まだ確認できません。");
  await page.waitForTimeout(400);
  await button(page, "一覧に戻る").click();
  await expect(row(page, name)).toContainText("削除を確認中");
  await page.waitForTimeout(400);
}

test("spec: a deletion that arrives while its sheet is asked about again ends the question; one about another sheet stays", async ({ page }) => {
  await register(page);
  await newSheet(page, "一枚目");
  await newSheet(page, "二枚目");
  const third = await newSheet(page, "三枚目");
  await selectSheet(page, "メイン");
  const late = await loseDeletions(page);
  await openOrganize(page);
  await leaveInDoubt(page, "一枚目");
  await leaveInDoubt(page, "二枚目");

  await askAbout(page, "二枚目");
  expect(await arriveLate(page, late[1]!)).toBe(200);
  await expect(tray(page).locator(".tray-say")).toHaveText("「二枚目」を削除しました。", { timeout: 40_000 });
  await expect(trayTitle(page)).toHaveText("シートを整理");
  await expect(button(page, "削除する")).toHaveCount(0);
  await expect(row(page, "二枚目")).toHaveCount(0);
  await expect(row(page, "一枚目")).toContainText("削除を確認中");
  await capture(page, "23-arrived-while-asked");

  // The question about the third sheet is not taken away, and says what has happened to the first.
  await page.waitForTimeout(400);
  await askAbout(page, "三枚目");
  expect(await arriveLate(page, late[0]!)).toBe(200);
  await expect(async () => {
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); // back on the page: it looks again
    await expect(tray(page).locator(".tray-say")).toHaveText("「一枚目」を削除しました。", { timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await expect(trayTitle(page)).toHaveText(ASK);
  await expect(card(page)).toContainText("三枚目");
  await capture(page, "24-arrived-while-another-is-asked");
  await button(page, "やめる").click();
  await expect(row(page, "一枚目")).toHaveCount(0);
  expect(await serverSheets(page)).toEqual([third]);
  expect(late).toHaveLength(2);
});

for (const [focused, next] of [["二枚目", "三枚目"], ["一枚目", "一枚目"]] as const) {
  test(`spec: a deletion that arrives while the list of sheets is open takes its row away, and no other (keys on ${focused})`, async ({ page }) => {
    await register(page);
    const ids = [await newSheet(page, "一枚目"), await newSheet(page, "二枚目"), await newSheet(page, "三枚目")];
    await selectSheet(page, "メイン");
    const late = await loseDeletions(page);
    await openOrganize(page);
    await leaveInDoubt(page, "二枚目");
    await closeTray(page);
    await openSheets(page);
    await expect(row(page, "二枚目")).toContainText("削除を確認中");
    const names = tray(page).locator("button.row .row-label");
    await expect(names).toHaveText(["一枚目", "二枚目", "三枚目", "メイン"]);
    await page.keyboard.press("ArrowDown"); // with keys
    await row(page, focused).focus();
    await row(page, "一枚目").evaluate((node) => { (node as HTMLElement).dataset.same = "yes"; });
    expect(await arriveLate(page, late[0]!)).toBe(200);
    await expect(tray(page).locator(".tray-say")).toHaveText("「二枚目」を削除しました。", { timeout: 40_000 });
    await expect(names).toHaveText(["一枚目", "三枚目", "メイン"]);
    await expect(trayTitle(page)).toHaveText("シート");
    await expect(row(page, "一枚目")).toHaveAttribute("data-same", "yes"); // not drawn anew
    await expect(row(page, next)).toBeFocused();
    if (focused === "二枚目") await capture(page, "26-arrived-in-the-list");
    await page.waitForTimeout(400);
    await page.keyboard.press("Enter");
    await expect(editor(page)).toHaveText(next);
    expect(await serverSheets(page)).toEqual([ids[0], ids[2]]);
  });
}

test("spec: the last sheet goes while the list of sheets is open: main is left in it", async ({ page }) => {
  await register(page);
  await newSheet(page, "ただ一枚");
  await selectSheet(page, "メイン");
  const late = await loseDeletions(page);
  await openOrganize(page);
  await leaveInDoubt(page, "ただ一枚");
  await closeTray(page);
  await openSheets(page);
  expect(await arriveLate(page, late[0]!)).toBe(200);
  await expect(tray(page).locator(".tray-say")).toHaveText("「ただ一枚」を削除しました。", { timeout: 40_000 });
  await expect(tray(page).locator("button.row")).toHaveCount(1);
  await expect(row(page, "メイン")).toBeVisible();
  await expect(button(page, "整理")).toHaveCount(0);
});

for (const isLate of [false, true]) {
  test(`spec: the room of an upload whose start was not answered is free again after its sheet was deleted (still asking: ${isLate})`, async ({ page }) => {
    await register(page);
    await write(page, "メインの文");
    const id = await newSheet(page, "写真の置き場");
    const reserved = () => page.evaluate(async () =>
      ((await (await fetch("/api/v1/archives")).json()) as { storage: { reservedBytes: number } }).storage.reservedBytes);
    let isCut = true;
    let asked = 0;
    await page.route(/\/media\/uploads\?sheet=/, async (route) => {
      if (!isCut) return route.fallback();
      asked += 1;
      if (asked === 1) await route.fetch(); // it arrives, and only the answer is lost
      return route.abort("connectionreset");
    });
    await page.locator("#file-input").setInputFiles(picture("umi.png"));
    await expect.poll(() => asked).toBe(isLate ? 1 : 3);
    await expect.poll(reserved).toBeGreaterThan(0);
    expect(await deleteElsewhere(page, id)).toBe(200);
    isCut = false;
    await expect.poll(() => openSheetId(page), { timeout: 20_000 }).toBeNull();
    if (!isLate) expect(await reserved()).toBeGreaterThan(0);
    else await expect.poll(reserved).toBe(0); // the request that is made again finds it
    await expect(editor(page).locator("img")).toHaveCount(0);
    await attach(page, "yama.png");
    await expect.poll(reserved).toBe(0);
    await expect(editor(page).locator("img")).toHaveCount(1);
  });
}

/** Makes a link to the open sheet, whose answer waits; the list is closed unless `stays`. */
async function startLink(page: Page, kind: "閲覧用" | "共同編集用", stays = false): Promise<void> {
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, `${kind}リンクを作成`).click();
  await page.waitForTimeout(400);
  if (!stays) await closeTray(page);
}

/** The answer to the first link waits for `go`; the server has made it by then. */
async function holdLinkAnswer(page: Page): Promise<{ made: () => boolean; go: () => void }> {
  let [isMade, go] = [false, (): void => undefined];
  await page.route(/\/shares\/(read|edit)$/, async (route) => {
    if (route.request().method() !== "PUT" || isMade) return route.fallback();
    const response = await route.fetch();
    isMade = true;
    await new Promise<void>((resolve) => { go = resolve; });
    await route.fulfill({ response });
  });
  return { made: () => isMade, go: () => go() };
}

for (const kind of ["閲覧用", "共同編集用"] as const) {
  test(`spec: a link whose sheet the list says is gone is not shown when its answer comes (${kind})`, async ({ page }) => {
    await register(page);
    await write(page, "メインの文");
    const kept = await newSheet(page, "残るシート");
    const gone = await newSheet(page, "消えるシート");
    const link = await holdLinkAnswer(page);
    await startLink(page, kind);
    await expect.poll(link.made).toBe(true);
    await selectSheet(page, "メイン");
    expect(await deleteElsewhere(page, gone)).toBe(200);
    await openSheets(page); // the list is asked for anew
    await expect(row(page, "残るシート")).toBeVisible();
    await page.waitForTimeout(800);
    await closeTray(page);
    link.go();
    await page.waitForTimeout(2_000);
    await expect(tray(page)).toBeHidden();
    await expect(editor(page)).toHaveText("メインの文");
    // The next one, to a sheet that is there, comes up as ever.
    await selectSheet(page, "残るシート");
    expect(await makeLink(page, kind)).toContain("#share-v1=");
    expect(await serverSheets(page)).toEqual([kept]);
  });
}

test("spec: a link to a sheet that was only hidden meanwhile is shown when its answer comes, and works", async ({ page, browser }) => {
  await register(page);
  await newSheet(page, "隠すシート");
  const link = await holdLinkAnswer(page);
  await startLink(page, "閲覧用");
  await expect.poll(link.made).toBe(true);
  await selectSheet(page, "メイン");
  await openOrganize(page);
  const change = page.waitForResponse((response) => response.request().method() === "PATCH");
  await tray(page).getByRole("switch").filter({ hasText: "隠すシート" }).click();
  expect((await change).status()).toBe(200);
  await closeTray(page);
  await openOrganize(page); // the list as it is now
  await page.waitForTimeout(800);
  await closeTray(page);
  link.go();
  const field = tray(page).getByRole("textbox", { name: "共有リンク" });
  await expect(field).toBeVisible({ timeout: 10_000 });
  await expect(tray(page)).toContainText("隠すシート");
  const url = await field.inputValue();
  await asGuest(browser, async (guest) => {
    await guest.goto(url);
    await expect(editor(guest)).toHaveText("隠すシート");
  });
});

test("spec: whoever waits for a link to a sheet that is deleted meanwhile is told so, and gets none", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  const id = await newSheet(page, "消えるシート");
  const link = await holdLinkAnswer(page);
  await startLink(page, "閲覧用", true);
  await expect.poll(link.made).toBe(true);
  expect(await deleteElsewhere(page, id)).toBe(200);
  await page.waitForResponse((response) => response.url().endsWith("/api/v1/sheets"), { timeout: 20_000 });
  await page.waitForTimeout(300);
  link.go();
  await expect(tray(page)).toContainText("このシートは、もうありません。");
  await expect(tray(page).getByRole("textbox")).toHaveCount(0);
  await page.waitForTimeout(400);
  await closeTray(page);
  await expect.poll(() => openSheetId(page), { timeout: 20_000 }).toBeNull();
  await expect(toast(page)).toHaveText("このシートは、ほかの画面で削除されました。");
});

test("spec: a list that cannot be had says nothing about a link: it is shown when its answer comes", async ({ page }) => {
  await register(page);
  await newSheet(page, "残るシート");
  const link = await holdLinkAnswer(page);
  await startLink(page, "閲覧用");
  await expect.poll(link.made).toBe(true);
  await selectSheet(page, "メイン");
  await page.route(/\/api\/v1\/sheets$/, (route) => route.abort("internetdisconnected"));
  await openOrganize(page);
  await page.waitForTimeout(800);
  await closeTray(page);
  link.go();
  await expect(tray(page).getByRole("textbox", { name: "共有リンク" })).toBeVisible({ timeout: 10_000 });
  await expect(tray(page)).toContainText("残るシート");
});

for (const end of ["is not answered", "is done", "is refused", "is refused, and the link was ended elsewhere"] as const) {
  test(`spec: a link that was still on its way waits for the deletion of its sheet: it ${end}`, async ({ page }) => {
    await register(page);
    const id = await newSheet(page, "共有するシート");
    let publish!: () => void;
    const mayPublish = new Promise<void>((resolve) => { publish = resolve; });
    let answer!: () => void;
    const mayAnswer = new Promise<void>((resolve) => { answer = resolve; });
    const sent: string[] = [];
    await page.route(/\/shares\/read/, async (route) => {
      sent.push("link");
      await mayPublish;
      await route.fallback();
    });
    await page.route(ONE_SHEET, async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      sent.push("deletion");
      await mayAnswer;
      if (end === "is not answered") return route.abort("connectionreset");
      if (end === "is done") return route.fallback();
      if (end !== "is refused") await page.evaluate((sheet) => fetch(`/api/v1/sheets/${sheet}/shares/read`, { method: "DELETE", headers: { "x-txt-request": "1" } }), id);
      return route.fulfill({ status: 412, contentType: "application/json", body: '{"error":{"code":"PRECONDITION_FAILED","message":"sheet changed"}}' });
    });
    await openMore(page);
    await row(page, "このシートを共有").click();
    await row(page, "閲覧用リンクを作成").click();
    await expect.poll(() => sent).toEqual(["link"]);
    await closeTray(page);
    await selectSheet(page, "メイン");
    await openOrganize(page);
    await askAbout(page, "共有するシート");
    await button(page, "削除する").click();
    await page.waitForTimeout(400);
    await closeTray(page);
    publish();
    await expect.poll(() => sent).toEqual(["link", "deletion"]);
    await page.waitForTimeout(1_000);
    await expect(tray(page)).toBeHidden(); // nobody knows yet whether it works
    answer();
    if (end === "is refused") {
      await expect(trayTitle(page)).toHaveText("閲覧用リンク");
      await expect(tray(page).locator(".tray-note")).toHaveText("共有するシート");
      return;
    }
    await expect(toast(page)).toContainText(end === "is done" ? "「共有するシート」を削除しました。"
      : end === "is not answered" ? "シートを削除できたか、まだ確認できません。" : "内容が変わったため、シートを削除しませんでした。");
    await page.waitForTimeout(1_000);
    await expect(tray(page)).toBeHidden();
    expect(await serverSheets(page)).toEqual(end === "is done" ? [] : [id]);
  });
}

test("spec: the last sheet goes while it is asked about again: the list closes and it is said", async ({ page }) => {
  await register(page);
  await newSheet(page, "ただ一枚");
  await selectSheet(page, "メイン");
  const late = await loseDeletions(page);
  await openOrganize(page);
  await leaveInDoubt(page, "ただ一枚");
  await askAbout(page, "ただ一枚");
  expect(await arriveLate(page, late[0]!)).toBe(200);
  await expect(toast(page)).toHaveText("「ただ一枚」を削除しました。", { timeout: 40_000 });
  await expect(tray(page)).toBeHidden();
  expect(await serverSheets(page)).toEqual([]);
});

test("spec: the open sheet goes while it is asked about again: main comes up and it is said", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  await newSheet(page, "開いているシート");
  const late = await loseDeletions(page);
  await openOrganize(page);
  await leaveInDoubt(page, "開いているシート");
  await askAbout(page, "開いているシート");
  expect(await arriveLate(page, late[0]!)).toBe(200);
  await expect(toast(page)).toHaveText("「開いているシート」を削除しました。", { timeout: 40_000 });
  await expect(tray(page)).toBeHidden();
  expect(await openSheetId(page)).toBeNull();
  await expect(editor(page)).toHaveText("メインの文");
});

test("spec: a lock ends the question, and a deletion on its way touches nothing of the next session", async ({ page }) => {
  await register(page);
  const [first, second] = [await newSheet(page, "消すシート"), await newSheet(page, "残すシート")];
  await openOrganize(page);
  await askAbout(page, "消すシート");
  // Locked while it is asked: nothing has been deleted.
  await closeTray(page);
  await openMore(page);
  await row(page, "今すぐロック").click();
  await page.getByRole("button", { name: "パスキーで開く" }).click();
  await expect(editor(page)).toBeVisible();
  expect(await serverSheets(page)).toEqual([first, second]);

  let arrive!: () => void;
  const mayArrive = new Promise<void>((resolve) => { arrive = resolve; });
  let isDone!: () => void;
  const done = new Promise<void>((resolve) => { isDone = resolve; });
  await page.route(ONE_SHEET, async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    await mayArrive;
    await route.fulfill({ response: await route.fetch() });
    isDone();
  });
  await openOrganize(page);
  await askAbout(page, "消すシート");
  await button(page, "削除する").click();
  await expect(trayTitle(page)).toHaveText("シートを削除しています");
  await closeTray(page);
  await openMore(page);
  await row(page, "今すぐロック").click();
  await expect(page.getByText("ロックしました。")).toBeVisible();
  arrive();
  await done;
  await page.waitForTimeout(300);
  await expect(page.locator("#app .ProseMirror")).toHaveText("");
  await page.getByRole("button", { name: "パスキーで開く" }).click();
  await expect(editor(page)).toBeVisible();
  await openOrganize(page);
  await expect(row(page, "残すシート")).toBeVisible();
  await expect(row(page, "消すシート")).toHaveCount(0);
  expect(await serverSheets(page)).toEqual([second]);
});

/** Holds the requests that match, until they are let go with an answer. */
async function holdRequests(page: Page, url: RegExp, method: string) {
  let go!: (how: "answer" | "lose") => void;
  const how = new Promise<"answer" | "lose">((resolve) => { go = resolve; });
  const seen: string[] = [];
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    seen.push(route.request().url());
    if (await how === "lose") return route.abort("connectionreset");
    await route.fulfill({ response: await route.fetch() });
  });
  return { seen, go: (which: "answer" | "lose") => { go(which); } };
}

const markOf = (page: Page, id: string) => page.evaluate((sheet) => localStorage.getItem(`txt.seen.${sheet}`), id);

async function startRemoval(page: Page, name: string): Promise<void> {
  await openOrganize(page);
  await askAbout(page, name);
  await button(page, "削除する").click();
  await expect(trayTitle(page)).toHaveText("シートを削除しています");
  await page.waitForTimeout(400);
  await closeTray(page);
}

/** The server does not confirm the logout; the owner goes on with the passkey. */
async function logOutInDoubtAndReturn(page: Page): Promise<void> {
  const session = "**/api/v1/session";
  await page.route(session, (route) => route.request().method() === "DELETE" ? route.abort("internetdisconnected") : route.fallback());
  await openAccount(page);
  await row(page, "ログアウト").click();
  await expect(page.locator("#gate-title")).toHaveText("ログアウトを確認できませんでした。");
  await expect(page.locator("#app .ProseMirror")).toHaveText("");
  await page.unroute(session);
  await page.locator("#gate").getByRole("button", { name: "パスキーで開く" }).click();
  await expect(editor(page)).toHaveText("メインの文");
}

for (const how of ["answer", "lose"] as const) {
  test(`spec: a deletion that was sent before a logout in doubt touches no other sheet, nor words that were not sent (${how})`, async ({ page }) => {
    await register(page);
    await write(page, "メインの文");
    const [first, second] = [await newSheet(page, "消すシート"), await newSheet(page, "残すシート")];
    const deletion = await holdRequests(page, ONE_SHEET, "DELETE");
    await startRemoval(page, "消すシート");
    await expect.poll(() => deletion.seen.length).toBe(1);
    let isCut = true;
    await page.route(ONE_SHEET, (route) => route.request().method() === "PUT" && isCut ? route.abort("internetdisconnected") : route.fallback());
    await editor(page).fill("残すシートと、まだ送っていない文");
    await logOutInDoubtAndReturn(page);
    // The words are offered on the sheet they were written on; the answer comes under that question.
    await openSheets(page);
    await row(page, "残すシート").click();
    await expect(page.getByRole("button", { name: "採用する" })).toBeVisible();
    deletion.go(how);
    await page.waitForTimeout(2_000);
    await page.getByRole("button", { name: "採用する" }).click();
    await expect(editor(page)).toHaveText("残すシートと、まだ送っていない文");
    expect(await openSheetId(page)).toBe(second);
    await expect(tray(page)).toBeHidden();
    expect(await serverSheets(page)).toEqual(how === "answer" ? [second] : [first, second]);
    isCut = false;
    await openOrganize(page);
    await expect(row(page, "消すシート")).toHaveCount(how === "answer" ? 0 : 1);
    await closeTray(page);
    await selectSheet(page, "メイン");
    await expect(editor(page)).toHaveText("メインの文");
  });
}

test("spec: a deletion that waited behind a link of a server of the version before is not sent after a logout in doubt", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  const [first, second] = [await newSheet(page, "残すシート"), await newSheet(page, "共有するシート")];
  // That server does not say which links there are: the new one names none.
  await page.route(/\/shares$/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { modes: ((await response.json()) as { modes: string[] }).modes } });
  });
  const link = await holdRequests(page, /\/shares\/read$/, "PUT");
  const deletion: string[] = [];
  page.on("request", (request) => { if (request.method() === "DELETE" && ONE_SHEET.test(request.url())) deletion.push(request.url()); });
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "閲覧用リンクを作成").click();
  await expect.poll(() => link.seen.length).toBe(1);
  await closeTray(page);
  await selectSheet(page, "残すシート");
  await startRemoval(page, "共有するシート");
  await logOutInDoubtAndReturn(page);
  await selectSheet(page, "残すシート");
  link.go("answer");
  await page.waitForTimeout(2_000);
  // Neither the link nor the deletion of the session before comes up in this one.
  await expect(tray(page)).toBeHidden();
  expect(deletion).toEqual([]);
  expect(await openSheetId(page)).toBe(first);
  await expect(editor(page)).toHaveText("残すシート");
  expect(await serverSheets(page)).toEqual([first, second]);
  // Asked for once more, it is deleted, and the queue is free.
  await openOrganize(page);
  await askAbout(page, "共有するシート");
  await button(page, "削除する").click();
  await expect(row(page, "共有するシート")).toHaveCount(0);
  await expect(row(page, "残すシート")).toBeVisible();
  expect(await serverSheets(page)).toEqual([first]);
});

/**
 * The next answer to such a request reaches the page in the very moment of the
 * change of sheets (`isNextChange`) in which none is open: too short to be met from outside.
 */
async function answerWhileSwitching(page: Page, method: string, path: RegExp): Promise<void> {
  await page.evaluate(({ method, path }) => {
    const { state } = (window as unknown as { __txtDebug: { state: { unlocked: unknown } } }).__txtDebug;
    const seen = window as unknown as { answersHeld: number; answeredWhile: string; isNextChange: boolean };
    seen.answersHeld = 0;
    const closed = new Promise<void>((resolve) => {
      let { unlocked } = state;
      Object.defineProperty(state, "unlocked", { configurable: true, enumerable: true, get: () => unlocked, set: (value) => {
        unlocked = value;
        if (value === null && seen.isNextChange) resolve();
      } });
    });
    const send = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
      if ((init?.method ?? "GET") !== method || !new RegExp(path).test(url) || seen.answersHeld > 0) return send(input, init);
      seen.answersHeld += 1;
      const answer = await send(input, init);
      await answer.clone().arrayBuffer();
      await closed;
      seen.answeredWhile = state.unlocked === null ? "switching" : "open";
      return answer;
    };
  }, { method, path: path.source });
}
const answersHeld = (page: Page) => page.evaluate(() => (window as unknown as { answersHeld: number }).answersHeld);
const answeredWhile = (page: Page) => page.evaluate(() => (window as unknown as { answeredWhile?: string }).answeredWhile);

for (const moment of ["its turn comes", "it is answered", "the list is there after a lost answer"] as const) {
  test(`spec: a change of sheets is not a lock: a confirmed deletion goes on, and is told, when ${moment} just then`, async ({ page, browser }) => {
    await register(page);
    await write(page, "メインの文");
    const kept = await newSheet(page, "残すシート");
    await attach(page, "umi.png");
    const link = await makeLink(page, "閲覧用");
    const gone = await newSheet(page, "消すシート");
    const isLost = moment === "the list is there after a lost answer";
    const deletions: string[] = [];
    let isCut = false;
    await page.route(ONE_SHEET, async (route) => {
      const method = route.request().method();
      if (method === "PUT" && isCut) return route.abort("internetdisconnected");
      if (method !== "DELETE") return route.fallback();
      deletions.push(route.request().url().split("/").at(-1)!);
      return isLost ? route.abort("connectionreset") : route.fallback();
    });
    if (moment === "its turn comes") {
      await answerWhileSwitching(page, "PUT", /\/shares\/read$/);
      await openMore(page);
      await row(page, "このシートを共有").click();
      await row(page, "閲覧用リンクを作成").click();
      await expect.poll(() => answersHeld(page)).toBe(1);
      await closeTray(page);
    }
    await selectSheet(page, "メイン");
    if (moment === "it is answered") await answerWhileSwitching(page, "DELETE", ONE_SHEET);
    await startRemoval(page, "消すシート");
    if (isLost) await answerWhileSwitching(page, "GET", /\/sheets$/);
    if (moment !== "its turn comes") await expect.poll(() => answersHeld(page)).toBe(1);

    await page.evaluate(() => { (window as unknown as { isNextChange: boolean }).isNextChange = true; });
    await selectSheet(page, "残すシート");
    isCut = true;
    await editor(page).press("Control+End");
    await page.keyboard.type("まだ送っていない文");
    await expect(toast(page)).toHaveText(isLost
      ? "シートを削除できたか、まだ確認できません。あとから削除されることがあります。" : "「消すシート」を削除しました。");
    expect(await answeredWhile(page)).toBe("switching");
    expect(deletions).toEqual([gone]);
    expect(await serverSheets(page)).toEqual(isLost ? [kept, gone] : [kept]);
    await page.waitForTimeout(1_000);
    await expect(tray(page)).toBeHidden(); // no link of the sheet that is gone
    // The sheet that was opened has its words, its attachment and its link.
    expect(await openSheetId(page)).toBe(kept);
    await expect(editor(page)).toContainText("残すシート");
    await expect(editor(page)).toContainText("まだ送っていない文");
    await expect(page.getByRole("img", { name: "umi.png" })).toBeVisible();
    isCut = false;
    await asGuest(browser, async (guest) => {
      await guest.goto(link);
      await expect(guest.locator("#editor-host .ProseMirror")).toContainText("まだ送っていない文", { timeout: 30_000 });
      await expect(guest.getByRole("img", { name: "umi.png" })).toBeVisible();
    });
    await openOrganize(page);
    if (isLost) await expect(row(page, "消すシート")).toContainText("削除を確認中");
    else await expect(row(page, "消すシート")).toHaveCount(0);
    await closeTray(page);
    await selectSheet(page, "メイン");
    await expect(editor(page)).toHaveText("メインの文");
  });
}

for (const how of ["lose", "answer"] as const) {
  test(`spec: a deletion whose turn comes while the logout is on its way is not sent, and that is said; words written meanwhile are kept (${how})`, async ({ page }) => {
    await register(page);
    await write(page, "メインの文");
    const id = await newSheet(page, "残るシート");
    const link = await holdRequests(page, /\/shares\/read$/, "PUT");
    const deletion = await holdRequests(page, ONE_SHEET, "DELETE");
    const logout = await holdRequests(page, /\/api\/v1\/session$/, "DELETE");
    await openMore(page);
    await row(page, "このシートを共有").click();
    await row(page, "閲覧用リンクを作成").click();
    await expect.poll(() => link.seen.length).toBe(1);
    await closeTray(page);
    await selectSheet(page, "メイン");
    await startRemoval(page, "残るシート");
    await openAccount(page);
    await row(page, "ログアウト").click();
    await expect.poll(() => logout.seen.length).toBe(1);
    // The page can be used until the answer is there.
    await page.route(/\/api\/v1\/document$/, (route) => route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.fallback());
    await editor(page).fill("メインの文と、待つ間に書いた文");
    link.go("answer");
    // The sheet stays, and so does the link that was made for it: nobody has seen that yet.
    await expect(trayTitle(page)).toHaveText("閲覧用リンク");
    await expect(tray(page).locator(".tray-say")).toHaveText("シートを削除できませんでした。もう一度お試しください。");
    await page.waitForTimeout(400); // a link that is closed sooner was not seen, and is shown again
    await closeTray(page);
    expect(deletion.seen).toEqual([]);
    logout.go(how);
    const gate = page.locator("#gate");
    await expect(gate.getByRole("button", { name: "もう一度ログアウト" })).toHaveCount(how === "lose" ? 1 : 0);
    await expect(gate).toBeVisible();
    await expect(toast(page)).toBeHidden({ timeout: 1_000 }); // it is for the visit that ended
    await gate.getByRole("button", { name: "パスキーで開く" }).click();
    await page.getByRole("button", { name: "採用する" }).click();
    await expect(editor(page)).toHaveText("メインの文と、待つ間に書いた文");
    await page.waitForTimeout(1_000);
    expect(deletion.seen).toEqual([]);
    expect(await serverSheets(page)).toEqual([id]);
    await expect(tray(page)).toBeHidden();
  });
}

test("spec: a deletion whose turn comes while a logout still sends what is left is not sent either", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  const id = await newSheet(page, "残るシート");
  const link = await holdRequests(page, /\/shares\/read$/, "PUT");
  const deletion = await holdRequests(page, ONE_SHEET, "DELETE");
  const save = await holdRequests(page, /\/api\/v1\/document$/, "PUT");
  const logout = await holdRequests(page, /\/api\/v1\/session$/, "DELETE");
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "閲覧用リンクを作成").click();
  await expect.poll(() => link.seen.length).toBe(1);
  await closeTray(page);
  await selectSheet(page, "メイン");
  await startRemoval(page, "残るシート");
  await editor(page).fill("メインの文と、最後の行");
  await openAccount(page);
  await row(page, "ログアウト").click();
  await expect.poll(() => save.seen.length).toBe(1);
  await page.waitForTimeout(300);
  expect(logout.seen).toEqual([]);
  link.go("answer");
  await page.waitForTimeout(1_000);
  expect(deletion.seen).toEqual([]);
  save.go("answer");
  await expect.poll(() => logout.seen.length).toBe(1);
  logout.go("answer");
  const gate = page.locator("#gate");
  await expect(gate).toBeVisible();
  await gate.getByRole("button", { name: "パスキーで開く" }).click();
  await expect(editor(page)).toHaveText("メインの文と、最後の行");
  expect(deletion.seen).toEqual([]);
  expect(await serverSheets(page)).toEqual([id]);
});

/** What the page says while text is only on the screen, a logout waits for its answer and the owner is asked about a lock. */
const LAST_WORDS = {
  ja: {
    share: "このシートを共有", make: "閲覧用リンクを作成", main: "メイン", account: "パスキーとアカウント", logout: "ログアウト", lock: "今すぐロック",
    ask: "まだ保存できていない文があります", stay: "ロックしない", go: "消してロックする", back: "ページに戻る",
    lose: "ログアウトを確認できませんでした。", answer: "ログアウトしましたが、このページは開いたままです",
    notDeleted: "シートを削除できませんでした。もう一度お試しください。",
  },
  en: {
    share: "Share this sheet", make: "Create view link", main: "Main", account: "Passkeys and account", logout: "Log out", lock: "Lock now",
    ask: "Some text isn't saved yet", stay: "Don't lock", go: "Lock and lose the text", back: "Back to the page",
    lose: "Couldn't confirm the logout.", answer: "You're logged out, but this page is still open",
    notDeleted: "The sheet wasn't deleted. Please try again.",
  },
};
/** Measures how long `words` can be read on end: in a toast that nothing covers, or in the tray. */
async function watchWords(page: Page, words: string): Promise<() => Promise<number>> {
  await page.evaluate((told) => {
    const at = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    let since: number | null = null;
    const longest = Object.assign(window, { readable: 0 });
    const look = (): void => {
      const tray = at<HTMLDialogElement>("tray");
      const line = tray.open ? tray.querySelector<HTMLElement>(".tray-say") : at("toast");
      const isReadable = !at<HTMLDialogElement>("dialog").open && line !== null && !line.hidden && line.textContent === told;
      since = isReadable ? since ?? performance.now() : null;
      if (since !== null) longest.readable = Math.max(longest.readable, performance.now() - since);
      requestAnimationFrame(look);
    };
    look();
  }, words);
  return () => page.evaluate(() => (window as unknown as { readable: number }).readable);
}

/** `answers`: when the logout is answered, below that question or over the link that comes after it. */
for (const [locale, how, choice, answers] of [
  ["ja", "lose", "stay", "below"], ["ja", "answer", "stay", "below"], ["en", "lose", "stay", "below"], ["en", "answer", "stay", "below"],
  ["ja", "lose", "stay", "over"], ["ja", "answer", "stay", "over"], ["en", "lose", "stay", "over"], ["en", "answer", "stay", "over"],
  ["ja", "lose", "go", "below"],
] as const) {
  test(`spec: that a logout called a deletion off is told in sight, after the question about a lock (${locale}, ${how}, ${choice}, ${answers})`, async ({ page }) => {
    const say = LAST_WORDS[locale];
    await register(page);
    await write(page, "メインの文");
    const id = await newSheet(page, "残るシート");
    await page.evaluate((to) => localStorage.setItem("txt.locale", to), locale);
    await page.reload();
    await expect(editor(page)).toHaveText("メインの文");
    await page.locator("#sheet-button").click();
    await row(page, "残るシート").click();
    await expect(editor(page)).toHaveText("残るシート");
    const link = await holdRequests(page, /\/shares\/read$/, "PUT");
    const deletion = await holdRequests(page, ONE_SHEET, "DELETE");
    const logout = await holdRequests(page, /\/api\/v1\/session$/, "DELETE");
    const more = async (...labels: string[]): Promise<void> => {
      await page.locator("#more-button").click();
      for (const label of labels) {
        await page.waitForTimeout(400);
        await row(page, label).click();
      }
    };
    const close = async (): Promise<void> => {
      await page.waitForTimeout(400);
      await page.keyboard.press("Escape");
      await expect(tray(page)).toBeHidden();
    };
    await more(say.share, say.make);
    await expect.poll(() => link.seen.length).toBe(1);
    await close();
    await page.locator("#sheet-button").click();
    await row(page, say.main).click();
    await expect(editor(page)).toHaveText("メインの文");
    await page.locator("#sheet-button").click();
    await tray(page).getByRole("button", { name: /^(整理|Organize)$/ }).click();
    await tray(page).getByRole("button", { name: /^(「残るシート」を削除|Delete .残るシート.)$/ }).click();
    await page.waitForTimeout(400);
    await tray(page).getByRole("button", { name: /^(削除する|Delete)$/ }).click();
    await close();
    await more(say.account, say.logout);
    await expect.poll(() => logout.seen.length).toBe(1);

    await page.route(/\/api\/v1\/document$/, (route) => route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.fallback());
    await page.evaluate(() => { IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); }; });
    await editor(page).fill("メインの文と、画面にしかない文");
    await more(say.lock);
    await expect(question(page)).toContainText(say.ask, { timeout: 15_000 });
    link.go("answer"); // the turn of the deletion comes under the question
    await page.waitForTimeout(1_000);
    expect(await toast(page).isVisible()).toBe(false); // it would lie behind the question, and be over with it
    if (answers === "below") logout.go(how);
    await page.waitForTimeout(500);
    await expect(question(page)).toContainText(say.ask);
    const readable = await watchWords(page, say.notDeleted);
    await question(page).getByRole("button", { name: say[choice], exact: true }).click();
    if (choice === "go") {
      await expect(page.locator("#gate-title")).toHaveText(say.lose);
      await expect(toast(page)).toBeHidden();
      await page.locator("#gate").getByRole("button", { name: "パスキーで開く" }).click();
      await expect(editor(page)).toHaveText("メインの文");
    } else {
      // The sheet stays, and so does the link that was made for it: nobody has seen it yet.
      const seeLink = () => expect(tray(page).getByRole("textbox")).toHaveValue(/#share-v1=/);
      if (answers === "over") {
        await seeLink();
        await expect(tray(page).locator(".tray-say")).toHaveText(say.notDeleted);
        logout.go(how);
      }
      // What became of the logout takes the place of the link, and of the notice with it. Once it is answered, at once here, the link is back.
      await expect(question(page)).toContainText(say[how]);
      await expect(tray(page)).toBeHidden();
      await question(page).getByRole("button", { name: say.back }).click();
      await expect(question(page)).toBeHidden();
      await seeLink();
      // The notice could be read all the same, for as long as that takes: before, or now.
      await expect.poll(readable).toBeGreaterThan(2_500);
      await close();
      await expect(editor(page)).toHaveText("メインの文と、画面にしかない文");
      await expect(page.locator("#gate")).toBeHidden();
    }
    expect(deletion.seen).toEqual([]);
    if (how === "lose") expect(await serverSheets(page)).toEqual([id]);
  });
}

/** What the page says of deletions that did not succeed at once. */
const OUTCOMES = {
  ja: {
    organize: "整理", trash: (name: string) => `「${name}」を削除`, go: "削除する", done: (name: string) => `「${name}」を削除しました。`,
    failed: "シートを削除できませんでした。もう一度お試しください。",
    inDoubt: "シートを削除できたか、まだ確認できません。あとから削除されることがあります。",
  },
  en: {
    organize: "Organize", trash: (name: string) => `Delete “${name}”`, go: "Delete", done: (name: string) => `Deleted “${name}”.`,
    failed: "The sheet wasn't deleted. Please try again.",
    inDoubt: "Can't tell yet whether the sheet was deleted. It may still be deleted later.",
  },
};

/** Everything that can be read in the toast or at the foot of the tray from now on, in turn, and for how long. */
async function recordWords(page: Page): Promise<() => Promise<Array<{ text: string; ms: number }>>> {
  await page.evaluate(() => {
    const said: Array<{ text: string; ms: number }> = [];
    Object.assign(window, { said });
    let current = "";
    let since = 0;
    const look = (): void => {
      const tray = document.querySelector<HTMLDialogElement>("#tray")!;
      const line = tray.open ? tray.querySelector<HTMLElement>(".tray-say") : document.querySelector<HTMLElement>("#toast");
      const text = line && !line.hidden && !document.querySelector<HTMLDialogElement>("#dialog")!.open ? line.textContent ?? "" : "";
      if (text !== current) {
        [current, since] = [text, performance.now()];
        if (text) said.push({ text, ms: 0 });
      }
      if (text) said.at(-1)!.ms = performance.now() - since;
      requestAnimationFrame(look);
    };
    look();
  });
  return () => page.evaluate(() => (window as unknown as { said: Array<{ text: string; ms: number }> }).said);
}

for (const locale of ["ja", "en"] as const) {
  const say = OUTCOMES[locale];
  /** Two extra sheets, in the language, with main open; and a way to delete one with the list closed before the answer. */
  const prepare = async (page: Page) => {
    await register(page);
    await write(page, "メインの文");
    const ids = { gone: await newSheet(page, "消す紙"), other: await newSheet(page, "ほかの紙") };
    await selectSheet(page, "メイン");
    await page.evaluate((to) => localStorage.setItem("txt.locale", to), locale);
    await page.reload();
    await expect(editor(page)).toHaveText("メインの文");
    const send = async (name: string): Promise<void> => {
      await page.locator("#sheet-button").click();
      await button(page, say.organize).click();
      await button(page, say.trash(name)).click();
      await expect(button(page, say.go)).toBeVisible();
      await page.waitForTimeout(400);
      await button(page, say.go).click();
      await page.waitForTimeout(400);
    };
    const close = async (): Promise<void> => {
      await page.keyboard.press("Escape");
      await expect(tray(page)).toBeHidden();
    };
    return { ids, send, close };
  };

  test(`spec: what was not known of a deletion is not told any more once it is, and what is still true of another sheet is (${locale})`, async ({ page }) => {
    const { ids, send, close } = await prepare(page);
    let isCut = false;
    const answers = new Map<string, () => void>();
    await page.route(ONE_SHEET, async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      const id = route.request().url().split("/").at(-1)!;
      await new Promise<void>((resolve) => { answers.set(id, resolve); });
      if (id === ids.other) return route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN", message: "x" } } });
      await route.fetch(); // it is done, and nobody hears of it
      return route.abort("connectionreset");
    });
    await page.route(/\/api\/v1\/sheets$/, (route) => (isCut && route.request().method() === "GET" ? route.abort("connectionreset") : route.fallback()));
    await send("消す紙");
    await close();
    await expect.poll(() => answers.has(ids.gone)).toBe(true);
    await send("ほかの紙"); // waits for its turn
    await close();
    const words = await recordWords(page);
    isCut = true; // from here on: the question about a sheet asks for the list as well
    answers.get(ids.gone)!();
    await expect(toast(page)).toHaveText(say.inDoubt, { timeout: 20_000 });
    await expect.poll(() => answers.has(ids.other)).toBe(true);
    answers.get(ids.other)!();
    isCut = false;
    await expect(toast(page)).toHaveText(say.done("消す紙"), { timeout: 20_000 });
    // That of the other sheet still has to be read.
    await expect.poll(async () => Math.max(0, ...(await words()).filter(({ text }) => text === say.failed).map(({ ms }) => ms)), { timeout: 20_000 }).toBeGreaterThan(2_500);
    await expect(toast(page)).toBeHidden();
    await page.waitForTimeout(1_000);
    const said = (await words()).map(({ text }) => text);
    expect(said.slice(said.lastIndexOf(say.done("消す紙")))).toEqual([say.done("消す紙"), say.failed]);
    expect(await serverSheets(page)).toEqual([ids.other]);
  });

  test(`spec: that a sheet was not deleted is not told any more once it is asked for again (${locale})`, async ({ page }) => {
    const { ids, send, close } = await prepare(page);
    let count = 0;
    let refuse!: () => void;
    const refused = new Promise<void>((resolve) => { refuse = resolve; });
    await page.route(ONE_SHEET, async (route) => {
      if (route.request().method() !== "DELETE" || ++count > 1) return route.fallback();
      await refused;
      return route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN", message: "x" } } });
    });
    await send("消す紙");
    await close();
    const words = await recordWords(page);
    refuse();
    await expect(toast(page)).toHaveText(say.failed);
    await send("消す紙");
    await expect(tray(page).locator(".tray-say")).toHaveText(say.done("消す紙"));
    await close();
    await page.waitForTimeout(4_000);
    const said = (await words()).map(({ text }) => text);
    expect(said[0]).toBe(say.failed);
    expect(said.at(-1)).toBe(say.done("消す紙"));
    expect(await serverSheets(page)).toEqual([ids.other]);
  });
}

test("spec: a deletion and a logout that both wait touch nothing of the account that is opened meanwhile", async ({ page, context }) => {
  const { client, authenticatorId } = await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  const key = await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  await write(page, "一人目の文");
  const theirs = await newSheet(page, "一人目のシート");
  await context.clearCookies();
  await page.reload();
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  const id = await newSheet(page, "二人目のシート");
  const mark = await markOf(page, id);
  const link = await holdRequests(page, /\/shares\/read$/, "PUT");
  const deletion = await holdRequests(page, ONE_SHEET, "DELETE");
  const logout = await holdRequests(page, /\/api\/v1\/session$/, "DELETE");
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "閲覧用リンクを作成").click();
  await expect.poll(() => link.seen.length).toBe(1);
  await closeTray(page);
  await selectSheet(page, "メイン");
  await startRemoval(page, "二人目のシート");
  await openAccount(page);
  await row(page, "ログアウト").click();
  await expect.poll(() => logout.seen.length).toBe(1);
  await openMore(page);
  await row(page, "今すぐロック").click();
  await client.send("WebAuthn.clearCredentials", { authenticatorId }); // as on a device without the passkeys
  await page.locator("#gate").getByText("復旧キーで開く").click();
  await page.locator("#recovery-input").fill(key);
  await page.locator("#recovery-submit").click();
  await page.getByRole("button", { name: "保存しました" }).click(); // the new recovery key
  await expect(editor(page)).toHaveText("一人目の文");
  await editor(page).fill("一人目の、書いている途中の文");
  link.go("lose");
  logout.go("lose");
  await page.waitForTimeout(2_500);
  expect(deletion.seen).toEqual([]);
  await expect(page.locator("#gate")).toBeHidden();
  await expect(tray(page)).toBeHidden();
  await expect(editor(page)).toHaveText("一人目の、書いている途中の文");
  expect(await serverSheets(page)).toEqual([theirs]);
  expect(await markOf(page, id)).toBe(mark);
});

test("spec: the list of another account does not say that a sheet of the one before is deleted", async ({ page, context }) => {
  const { client, authenticatorId } = await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  const key = await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  await write(page, "一人目の文");
  const theirs = await newSheet(page, "一人目のシート");
  await context.clearCookies();
  await page.reload();
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  const id = await newSheet(page, "二人目のシート");
  await selectSheet(page, "メイン");
  const mark = await markOf(page, id);
  expect(mark).not.toBeNull();
  const deletion = await holdRequests(page, ONE_SHEET, "DELETE");
  await startRemoval(page, "二人目のシート");
  await expect.poll(() => deletion.seen.length).toBe(1);
  await openMore(page);
  await row(page, "今すぐロック").click();
  await client.send("WebAuthn.clearCredentials", { authenticatorId }); // as on a device without the passkeys
  await page.locator("#gate").getByText("復旧キーで開く").click();
  await page.locator("#recovery-input").fill(key);
  await page.locator("#recovery-submit").click();
  await page.getByRole("button", { name: "保存しました" }).click(); // the new recovery key
  await expect(editor(page)).toHaveText("一人目の文");
  deletion.go("lose");
  await page.waitForTimeout(2_500);
  expect(await markOf(page, id)).toBe(mark);
  expect(await serverSheets(page)).toEqual([theirs]);
  await expect(tray(page)).toBeHidden();
  await selectSheet(page, "一人目のシート");
  await expect(editor(page)).toHaveText("一人目のシート");
});

test("spec: a sheet the server only says is missing stays known here, so that no older copy can come back unnoticed", async ({ page }) => {
  await register(page);
  const [open, listed] = [await newSheet(page, "開いているシート"), await newSheet(page, "一覧のシート")];
  await selectSheet(page, "開いているシート");
  const marks = () => page.evaluate((ids) => ids.map((id) => localStorage.getItem(`txt.seen.${id}`) !== null), [open, listed]);
  const deleteElsewhere = (id: string) => page.evaluate(async (sheet) => {
    const etag = (await fetch(`/api/v1/sheets/${sheet}`)).headers.get("etag")!;
    return (await fetch(`/api/v1/sheets/${sheet}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } })).status;
  }, id);
  await openOrganize(page);
  expect(await deleteElsewhere(listed)).toBe(200);
  await trash(page, "一覧のシート").click();
  await expect(tray(page)).toContainText("このシートは、もうありません。");
  await page.waitForTimeout(400); // see askAbout
  await closeTray(page);
  expect(await deleteElsewhere(open)).toBe(200);
  await expect.poll(() => openSheetId(page), { timeout: 20_000 }).toBeNull();
  await expect(toast(page)).toHaveText("このシートは、ほかの画面で削除されました。");
  expect(await marks()).toEqual([true, true]);
});

test("spec: the first request for a sheet, given up and sent again, arrives after the deletion and brings nothing back", async ({ page }) => {
  await register(page);
  await write(page, "メインの文");
  const kept = await newSheet(page, "残すシート");
  let late: { url: string; body: string } | undefined;
  await page.route(ONE_SHEET, async (route) => {
    const request = route.request();
    if (request.method() !== "POST" || late) return route.fallback();
    late = { url: request.url(), body: request.postData()! }; // still on its way when the page gives it up
    await route.abort("connectionreset");
  });
  const id = await newSheet(page, "消すシート");
  expect(late!.url).toContain(id);
  await openOrganize(page);
  await askAbout(page, "消すシート");
  await button(page, "削除する").click();
  await expect(toast(page)).toHaveText("「消すシート」を削除しました。");
  expect(await page.evaluate(async ({ url, body }) => (await fetch(url, {
    method: "POST", headers: { "content-type": "application/json", "x-txt-request": "1" }, body,
  })).status, late!)).toBe(409);
  expect(await serverSheets(page)).toEqual([kept]);
  // Room for a new one, with the same words.
  const again = await newSheet(page, "消すシート");
  expect(again).not.toBe(id);
  expect(await serverSheets(page)).toEqual([kept, again]);
  await page.reload();
  await expect(editor(page)).toHaveText("メインの文");
  await openOrganize(page);
  await expect(row(page, "消すシート")).toHaveCount(1);
});

test("spec: a sheet whose content does not open can be deleted, and the question says so", async ({ page }) => {
  await register(page);
  const id = await newSheet(page, "壊れるシート");
  await selectSheet(page, "メイン");
  await page.route(ONE_SHEET, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch({ headers: { ...route.request().headers(), "if-none-match": "" } });
    const json = await response.json() as { ciphertext: string };
    await route.fulfill({ response, json: { ...json, ciphertext: `${json.ciphertext.startsWith("A") ? "B" : "A"}${json.ciphertext.slice(1)}` } });
  });
  await page.reload();
  await expect(page.locator("#sheet-button")).toBeVisible();
  await openOrganize(page);
  await askAbout(page, "追加シート 1");
  await expect(tray(page)).toContainText("このシートの内容は、いま開けません。");
  await button(page, "削除する").click();
  await expect(toast(page)).toContainText("を削除しました。");
  expect(await serverSheets(page)).not.toContain(id);
});

test.describe("in English, on a small screen, with large text", () => {
  test.use({ locale: "en-US", viewport: { width: 320, height: 568 } });

  test("spec: the buttons stay in reach and the words are translated", async ({ page }) => {
    await installVirtualAuthenticator(page, { hasPrf: true });
    await page.goto("/");
    await page.evaluate(() => localStorage.setItem("txt.locale", "ja"));
    await page.reload();
    await registerViaOnboarding(page);
    await expect(editor(page)).toBeVisible();
    await page.keyboard.press("Shift");
    await newSheet(page, "A rather long first line of a sheet that does not fit");
    await selectSheet(page, "メイン");
    await page.evaluate(() => localStorage.setItem("txt.locale", "en"));
    await page.reload();
    await page.locator("#sheet-button").click();
    await button(page, "Organize").click();
    const bin = tray(page).getByRole("button", { name: /^Delete “A rather long/ });
    const box = (await bin.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
    await capture(page, "8-en-organize");
    // By keys as well: the switch first, then the button beside it.
    await tray(page).getByRole("switch").focus();
    await page.keyboard.press("ArrowDown");
    await expect(bin).toBeFocused();
    await page.waitForTimeout(400);
    await page.keyboard.press("Enter");
    await expect(trayTitle(page)).toHaveText("Delete this sheet?");
    await expect(tray(page)).toContainText("Its text and attachments can't be restored. Its share links stop working.");
    await expect(button(page, "Cancel")).toBeInViewport({ ratio: 1 });
    await capture(page, "9-en-ask");
    await page.waitForTimeout(400);
    await button(page, "Delete").click();
    await expect(toast(page)).toContainText("Deleted “A rather long");
    expect(await serverSheets(page)).toEqual([]);
  });

  test("spec: same names, a deletion in doubt and a lost attachment are told in English too", async ({ page }) => {
    await installVirtualAuthenticator(page, { hasPrf: true });
    await page.goto("/");
    await page.evaluate(() => localStorage.setItem("txt.locale", "ja"));
    await page.reload();
    await registerViaOnboarding(page);
    await expect(editor(page)).toBeVisible();
    await page.keyboard.press("Shift");
    await newSheet(page, "Shopping\napples, milk");
    await attach(page, "list.png");
    const second = await newSheet(page, "Shopping\nbatteries, screws");
    await page.evaluate(() => localStorage.setItem("txt.locale", "en"));
    await page.reload();
    await page.locator("#sheet-button").click();
    await button(page, "Organize").click();
    await expect(tray(page).locator(".row").filter({ hasText: "batteries, screws" })).toContainText("2 of 2 · batteries");
    await capture(page, "16-en-same-name");
    await button(page, "Delete “Shopping” (1 of 2)").click();
    await expect(card(page)).toContainText("Shopping");
    await expect(card(page)).toContainText(/\b1 attachment\b/);
    await capture(page, "17-en-same-name-ask");
    await page.route(ONE_SHEET, (route) => (route.request().method() === "DELETE" ? route.abort("connectionreset") : route.fallback()));
    await button(page, "Delete").click();
    await expect(tray(page)).toContainText("Can't tell yet whether the sheet was deleted. It may still be deleted later.");
    await expect(tray(page)).toContainText("The deletion has already been sent. Going back to the list doesn't cancel it.");
    await expect(button(page, "Back to the list")).toBeInViewport({ ratio: 1 });
    await capture(page, "18-en-in-doubt");
    await page.waitForTimeout(400);
    await button(page, "Back to the list").click();
    await expect(tray(page)).toContainText("Checking whether it was deleted");
    await page.unroute(ONE_SHEET);
    await page.waitForTimeout(400);
    await tray(page).getByRole("button", { name: "Close" }).first().click();

    await page.locator("#sheet-button").click();
    await tray(page).locator(".row").filter({ hasText: "batteries, screws" }).click();
    await expect.poll(() => openSheetId(page)).toBe(second);
    await holdUploads(page);
    await page.locator("#file-input").setInputFiles({ name: "sea.png", mimeType: "image/png", buffer: PNG });
    await expect(page.locator("#attach-progress")).toBeVisible();
    await page.evaluate(async (sheet) => {
      const etag = (await fetch(`/api/v1/sheets/${sheet}`)).headers.get("etag")!;
      await fetch(`/api/v1/sheets/${sheet}`, { method: "DELETE", headers: { "x-txt-request": "1", "if-match": etag } });
    }, second);
    await expect(toast(page)).toHaveText("This sheet was deleted on another screen. Attachments that were being added were not kept.", { timeout: 20_000 });
    await capture(page, "19-en-attachment-lost");

    const picker = await openPicker(page);
    await page.locator("#sheet-button").click();
    await tray(page).locator(".row").filter({ hasText: "Shopping" }).click();
    await expect.poll(() => openSheetId(page)).not.toBeNull();
    await picker.setFiles(picture("hill.png"));
    await expect(toast(page)).toHaveText("The sheet you chose files for isn't open, so nothing was attached.");
    await capture(page, "25-en-chosen-for-another-sheet");
  });
});
