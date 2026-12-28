/**
 * The plus on a sheet that is blank but shared (spec §21): the caret is there
 * at once, and whoever holds a link to that sheet never gets to read what is
 * typed before the page knows about the link. None of it is lost either.
 */
import { expect, test } from "@playwright/test";
import type { Browser, CDPSession, Page, Route } from "@playwright/test";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, closeTray, openMore, openOrganize, openSheetId, openSheets, row, selectSheet, tray } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const toast = (page: Page) => page.locator("#toast");
const status = (page: Page) => page.locator("#sync-status");
const question = (page: Page) => page.locator("#dialog");
const LINKS = "**/api/v1/sheets/*/shares";
const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
const LIMIT = "追加は8枚まで（非表示も数えます）。一覧に、共有したことのある白紙のシートがあります。";

/** An owner on a blank sheet that someone holds a link to. */
async function sharedBlankSheet(page: Page, before?: () => Promise<void>): Promise<{ client: CDPSession; url: string; id: string }> {
  const { client } = await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift"); // the hints of the first visit go
  await before?.();
  await addSheet(page);
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "閲覧用リンクを作成").click();
  const url = await tray(page).getByRole("textbox", { name: "共有リンク" }).inputValue();
  await closeTray(page);
  return { client, url, id: (await openSheetId(page))! };
}

/** The question whether a sheet is shared stays without an answer until the function that comes back is called. */
async function holdAnswer(page: Page): Promise<() => void> {
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  await page.route(LINKS, async (route) => {
    await answered;
    await route.continue().catch(() => undefined); // the page that asked may be gone
  });
  return answer;
}

/** What this sheet is sent from now on. */
function savesOf(page: Page, id: string): string[] {
  const saves: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT" && new URL(request.url()).pathname === `/api/v1/sheets/${id}`) saves.push(request.url());
  });
  return saves;
}

const revisionOf = (page: Page, id: string) => page.evaluate(async (sheet) =>
  (await (await fetch(`/api/v1/sheets/${sheet}`)).json() as { revision: number }).revision, id);

const textOf = (page: Page) => page.evaluate(() => {
  const { editor: view } = (window as unknown as { __txtDebug: { state: { editor: { toDocumentModel(media: object): { blocks: Array<{ text?: string }> } } } } }).__txtDebug.state;
  return view.toDocumentModel({}).blocks.map((block) => block.text ?? "[media]").join("\n");
});

async function asGuest(browser: Browser, url: string, run: (guest: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ locale: "ja-JP" });
  try {
    const guest = await context.newPage();
    await guest.goto(url);
    await expect(editor(guest)).toBeVisible();
    await run(guest);
  } finally {
    await context.close();
  }
}

const saved = (page: Page) => expect(status(page)).toHaveText(/^$|^同期済み$/);

test("spec: what is typed before the page knows of the link goes to a new sheet, and never to the shared one", async ({ page, browser }) => {
  const { url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    const saves = savesOf(page, id);
    const revision = await revisionOf(page, id);
    const letThrough = await holdAnswer(page);
    await page.locator("#add-button").click();
    await expect(editor(page)).toBeFocused(); // at once, without any answer
    await page.keyboard.type("hidden plan");
    // Longer than any delay after which a text is sent.
    await page.waitForTimeout(3_000);
    expect(saves).toEqual([]);
    await expect(editor(guest)).toHaveText("");
    await expect(status(page)).toHaveText("端末に保存済み・未同期");
    await expect(page.locator("#sheet-name")).toHaveText("白紙のシート"); // the shared one is still blank

    letThrough();
    // The writer notices nothing: the caret is where it was.
    for (const letter of " for sunday") await page.keyboard.type(letter, { delay: 30 });
    await expect.poll(() => openSheetId(page)).not.toBe(id);
    await expect(editor(page)).toBeFocused();
    await page.keyboard.type("!");
    expect(await textOf(page)).toBe("hidden plan for sunday!");
    await expect(page.locator("#sheet-name")).toHaveText("hidden plan for sunday!");
    await saved(page);
    expect(saves).toEqual([]);
    expect(await revisionOf(page, id)).toBe(revision);
    await expect(editor(guest)).toHaveText("");

    // Nothing waits on this device for the shared sheet either.
    await openSheets(page);
    await expect(tray(page).locator(".tray-list .row-label")).toHaveText(["白紙のシート", "hidden plan for sunday!"]);
    await row(page, "白紙のシート").click();
    await expect.poll(() => openSheetId(page)).toBe(id);
    expect(await textOf(page)).toBe("");
    await page.reload();
    await expect(page.locator("#sheet-button")).toBeVisible();
    await expect(question(page)).toBeHidden();
    await selectSheet(page, "hidden plan for sunday!");
    expect(await textOf(page)).toBe("hidden plan for sunday!");
  });
});

test("spec: the same on a sheet that was written on and emptied", async ({ page, browser }) => {
  const { url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    await editor(page).fill("for everyone");
    await expect(editor(guest)).toHaveText("for everyone");
    // The emptied sheet is not even saved when the plus is tapped.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**/api/v1/sheets/${id}`, async (route) => {
      if (route.request().method() === "PUT") await released;
      await route.continue();
    });
    await editor(page).fill("");
    await page.locator("#add-button").click();
    await expect(editor(page)).toBeFocused();
    await page.keyboard.type("only for me");
    await page.waitForTimeout(2_500);
    release();
    await expect.poll(() => openSheetId(page)).not.toBe(id);
    await expect(editor(guest)).toHaveText(""); // emptied, as it was before the tap
    expect(await textOf(page)).toBe("only for me");
    await page.waitForTimeout(3_000);
    await expect(editor(guest)).toHaveText("");
    await selectSheet(page, "白紙のシート");
    expect(await openSheetId(page)).toBe(id);
    await expect(question(page)).toBeHidden();
  });
});

test("spec: on a sheet that nobody has a link to, what was typed meanwhile is saved there", async ({ page }) => {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await page.keyboard.press("Shift");
  await addSheet(page);
  const id = await openSheetId(page);
  const letThrough = await holdAnswer(page);
  await page.locator("#add-button").click();
  await page.keyboard.type("a new page");
  letThrough();
  await expect(page.locator("#sheet-name")).toHaveText("a new page");
  await saved(page);
  expect(await openSheetId(page)).toBe(id);
  await page.reload();
  await expect(question(page)).toBeHidden();
  await selectSheet(page, "a new page");
});

test("spec: a word that is being composed goes on while another sheet comes up under it", async ({ page, browser }) => {
  const { client, url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    const letThrough = await holdAnswer(page);
    await page.locator("#add-button").click();
    await page.keyboard.insertText("港の");
    await client.send("Input.imeSetComposition", { text: "あ", selectionStart: 1, selectionEnd: 1 });
    await expect(editor(page)).toHaveText("港のあ");
    letThrough();
    await expect.poll(() => openSheetId(page)).not.toBe(id);
    // Still open: the next letters belong to the same word.
    expect(await page.evaluate(() => (window as unknown as { __txtDebug: { state: { editor: { isComposing: boolean } } } }).__txtDebug.state.editor.isComposing)).toBe(true);
    await client.send("Input.imeSetComposition", { text: "あさ", selectionStart: 2, selectionEnd: 2 });
    await client.send("Input.insertText", { text: "朝" });
    await expect.poll(() => textOf(page)).toBe("港の朝");
    await expect(page.locator("#sheet-name")).toHaveText("港の朝");
    await saved(page);
    await expect(editor(guest)).toHaveText("");
  });
});

test("spec: locked or closed before the answer, the words are kept, and offered for a sheet of their own", async ({ page, browser }) => {
  const { url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    let letThrough = await holdAnswer(page);
    await page.locator("#add-button").click();
    await page.keyboard.type("before the lock");
    await openMore(page);
    await row(page, "今すぐロック").click();
    await expect(page.locator("#gate")).toBeVisible();
    letThrough();
    await page.getByRole("button", { name: "パスキーで開く" }).click();
    await expect(question(page)).toContainText("未同期の入力が残っています");
    await expect(question(page)).toContainText("before the lock");
    // Put off, they wait in 「…」.
    await page.waitForTimeout(450);
    await page.keyboard.press("Escape");
    await expect(question(page)).toBeHidden();
    await openMore(page);
    await row(page, "追加シートとして取り込む").click();
    await page.waitForTimeout(450);
    await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
    await expect(page.locator("#sheet-name")).toHaveText("before the lock");
    expect(await openSheetId(page)).not.toBe(id);

    await selectSheet(page, "白紙のシート");
    expect(await openSheetId(page)).toBe(id);
    letThrough = await holdAnswer(page);
    await page.locator("#add-button").click();
    await page.keyboard.type("before the end");
    await page.waitForTimeout(600);
    await page.reload();
    letThrough();
    await expect(question(page)).toContainText("before the end");
    await page.waitForTimeout(450);
    await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
    await expect(page.locator("#sheet-name")).toHaveText("before the end");
    // Taken up, they are not offered again.
    await page.reload();
    await expect(page.locator("#sheet-button")).toBeVisible();
    await expect(question(page)).toBeHidden();
    await openSheets(page);
    await expect(tray(page).locator(".tray-list .row-label")).toHaveText(["白紙のシート", "before the lock", "before the end"]);
    await expect(editor(guest)).toHaveText("");
  });
});

test("spec: at the limit the words stay on this device until a sheet is free", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const { url, id } = await sharedBlankSheet(page, async () => {
    for (let n = 1; n <= 7; n++) {
      await addSheet(page);
      await editor(page).fill(`メモ ${n}`);
      await expect(page.locator("#sheet-name")).toHaveText(`メモ ${n}`);
    }
  });
  await asGuest(browser, url, async (guest) => {
    const saves = savesOf(page, id);
    const letThrough = await holdAnswer(page);
    await page.locator("#add-button").click();
    await page.keyboard.type("no room");
    letThrough();
    await expect(toast(page)).toHaveText(LIMIT);
    await page.keyboard.type(" yet");
    await page.waitForTimeout(3_000);
    await expect(status(page)).toHaveText("端末に保存済み・未同期");
    expect(await textOf(page)).toBe("no room yet");
    expect(await openSheetId(page)).toBe(id);
    expect(saves).toEqual([]);

    // Away to a sheet that can be given up; the words come along on this device.
    await openSheets(page);
    await row(page, "メモ 3").click();
    await expect(page.locator("#sheet-name")).toHaveText("メモ 3");
    await expect(toast(page)).toHaveText("端末に保存済み・未同期");
    const free = await openSheetId(page);
    await editor(page).fill("");
    await openMore(page);
    await row(page, "追加シートとして取り込む").click();
    await page.waitForTimeout(450);
    await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
    await expect(page.locator("#sheet-name")).toHaveText("no room yet");
    expect(await openSheetId(page)).toBe(free);
    await saved(page);
    await openOrganize(page);
    await expect(page.locator("#sheet-count")).toHaveText("追加 8 / 8 枚 · 非表示 0 枚");
    await closeTray(page);
    expect(saves).toEqual([]);
    await expect(editor(guest)).toHaveText("");
    await page.reload();
    await expect(page.locator("#sheet-button")).toBeVisible();
    await expect(question(page)).toBeHidden();
  });
});

test("spec: when the connection breaks before the new sheet is there, the words wait and then find one", async ({ page, browser, context }) => {
  const { url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    const saves = savesOf(page, id);
    const isNew = (route: Route) => route.request().method() === "POST" ? route.abort("internetdisconnected") : route.fallback();
    await page.route("**/api/v1/sheets/*", isNew);
    await page.locator("#add-button").click();
    await page.keyboard.type("on the train");
    await expect(toast(page)).toHaveText("シートを開けませんでした。");
    await context.setOffline(true);
    await page.keyboard.type(" home");
    // Nobody can be asked now; it is known all the same that this sheet is shared.
    await page.locator("#add-button").click();
    await page.waitForTimeout(1_000);
    await expect(status(page)).toHaveText("端末に保存済み・未同期");
    await page.unroute("**/api/v1/sheets/*", isNew);
    await context.setOffline(false);
    await expect.poll(() => openSheetId(page), { timeout: 40_000 }).not.toBe(id);
    expect(await textOf(page)).toBe("on the train home");
    await saved(page);
    expect(saves).toEqual([]);
    await expect(editor(guest)).toHaveText("");
  });
});

test("spec: while nobody can say whether someone has a link, the words stay on this device", async ({ page, browser }) => {
  const { url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    const saves = savesOf(page, id);
    // Only this question fails: a save would go through.
    const noAnswer = (route: Route) => route.abort("internetdisconnected");
    await page.route(LINKS, noAnswer);
    await page.locator("#add-button").click();
    await expect(toast(page)).toHaveText("このシートは、まだ白紙です。");
    await page.keyboard.type("not for them");
    await page.waitForTimeout(3_000);
    expect(saves).toEqual([]);
    await expect(editor(guest)).toHaveText("");
    await expect(status(page)).toHaveText("端末に保存済み・未同期");
    await page.unroute(LINKS, noAnswer);
    // Asked again by itself, and at once for whoever wants to go on: here with a photo.
    await page.locator("#file-input").setInputFiles({ name: "map.png", mimeType: "image/png", buffer: PHOTO });
    await expect(page.getByRole("img", { name: "map.png" })).toBeVisible();
    expect(await openSheetId(page)).not.toBe(id);
    await expect(page.locator("#sheet-name")).toHaveText("not for them");
    await saved(page);
    expect(saves).toEqual([]);
    await expect(editor(guest)).toHaveText("");
  });
});

test("spec: with an expired session the words wait for the next sign-in, and for a sheet of their own", async ({ page, browser }) => {
  const { url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    const saves = savesOf(page, id);
    await page.context().clearCookies();
    await page.locator("#add-button").click();
    await page.keyboard.type("signed out");
    await status(page).getByRole("button", { name: "再ログインが必要です" }).click();
    await expect(question(page)).toContainText("未同期の入力が残っています");
    await expect(question(page)).toContainText("signed out");
    expect(await textOf(page)).toBe(""); // the sheet itself is still blank
    await page.waitForTimeout(450);
    await question(page).getByRole("button", { name: "追加シートとして取り込む" }).click();
    await expect(page.locator("#sheet-name")).toHaveText("signed out");
    expect(await openSheetId(page)).not.toBe(id);
    expect(saves).toEqual([]);
    await expect(editor(guest)).toHaveText("");
  });
});

test("spec: Undo does not lead from the sheet that came up back into the one before", async ({ page }) => {
  const { id } = await sharedBlankSheet(page);
  await editor(page).fill("for everyone");
  await saved(page);
  await editor(page).fill("");
  const letThrough = await holdAnswer(page);
  await page.locator("#add-button").click();
  await page.keyboard.type("only for me");
  letThrough();
  await expect.poll(() => openSheetId(page)).not.toBe(id);
  for (let n = 0; n < 5; n++) await page.keyboard.press("ControlOrMeta+z");
  expect(await textOf(page)).toBe("only for me");
  await page.keyboard.type("!");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await textOf(page)).toBe("only for me");
  await expect(page.locator("#sheet-name")).toHaveText("only for me");
  await saved(page);
});

/** No sheet can be added, as at the limit. */
const atTheLimit = (page: Page) => page.route("**/api/v1/sheets/*", (route) => route.request().method() === "POST"
  ? route.fulfill({ status: 409, json: { error: { code: "SHEET_LIMIT", message: "too many sheets" } } }) : route.fallback());
const isHeld = (page: Page) => page.evaluate(() =>
  Boolean((window as unknown as { __txtDebug: { state: { sync: { held: object | null } } } }).__txtDebug.state.sync.held));

test("spec: at the limit nothing is held back for ever: not a page that is blank again, nor one whose link is turned off", async ({ page }) => {
  const { id } = await sharedBlankSheet(page);
  await atTheLimit(page);
  await page.locator("#add-button").click();
  await page.keyboard.type("no");
  await expect(toast(page)).toHaveText(LIMIT);
  expect(await isHeld(page)).toBe(true);
  // Taken back: the page is that sheet again, and shows what others write there.
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await expect.poll(() => isHeld(page), { timeout: 40_000 }).toBe(false);

  await page.locator("#add-button").click();
  await page.keyboard.type("for me");
  await expect.poll(() => isHeld(page)).toBe(true);
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "閲覧用リンクを無効にする").click();
  await expect(toast(page)).toHaveText("リンクを無効にしました。");
  await expect(page.locator("#sheet-name")).toHaveText("for me", { timeout: 40_000 });
  await saved(page);
  expect(await openSheetId(page)).toBe(id);
});

test("spec: words that are deleted to be written anew do not reach the shared sheet either", async ({ page }) => {
  const { id } = await sharedBlankSheet(page);
  await atTheLimit(page);
  const saves = savesOf(page, id);
  const looked: number[] = [];
  page.on("request", (request) => { if (request.method() === "GET" && request.url().endsWith(`${id}/shares`)) looked.push(Date.now()); });
  await page.locator("#add-button").click();
  await page.keyboard.type("dear diary");
  await expect(toast(page)).toHaveText(LIMIT);
  await page.waitForTimeout(12_000);
  // The page looks for a sheet again just when there is nothing on it.
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect.poll(() => looked.length).toBe(2);
  await page.waitForTimeout(500);
  await page.keyboard.type("my diary");
  await page.waitForTimeout(3_000);
  expect(saves).toEqual([]);
  await expect(status(page)).toHaveText("端末に保存済み・未同期");
});

test("spec: when the answer comes late and there is no room, that is said before the page counts as the shared sheet", async ({ page }) => {
  const { id } = await sharedBlankSheet(page);
  await atTheLimit(page);
  const saves = savesOf(page, id);
  const noAnswer = (route: Route) => route.abort("internetdisconnected");
  await page.route(LINKS, noAnswer);
  await page.locator("#add-button").click();
  await expect(toast(page)).toHaveText("このシートは、まだ白紙です。");
  await page.unroute(LINKS, noAnswer);
  await expect(toast(page)).toHaveText(LIMIT, { timeout: 40_000 });
  await page.keyboard.type("dear diary"); // on its way already when the words came up
  await page.waitForTimeout(3_000);
  expect(saves).toEqual([]);
  await expect(status(page)).toHaveText("端末に保存済み・未同期");
});

test("spec: words without a sheet stay in sight, and are said to be unsaved, when the way elsewhere fails", async ({ page }) => {
  const { id } = await sharedBlankSheet(page);
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, "共同編集用リンクを作成").click();
  await expect(tray(page).getByRole("textbox", { name: "共有リンク" })).toBeVisible();
  await closeTray(page);
  await atTheLimit(page);
  await page.locator("#add-button").click();
  await page.keyboard.type("nowhere else");
  await expect(toast(page)).toHaveText(LIMIT);
  await expect(status(page)).toHaveText("端末に保存済み・未同期");

  // Main cannot be read just now.
  const noMain = (route: Route) => route.abort("internetdisconnected");
  await page.route("**/api/v1/document", noMain);
  await openSheets(page);
  await row(page, "メイン").click();
  await expect(toast(page)).toHaveText("シートを開けませんでした。");
  expect(await textOf(page)).toBe("nowhere else");
  await expect(status(page)).toHaveText("端末に保存済み・未同期");
  await page.unroute("**/api/v1/document", noMain);

  // This device stores nothing any more: then the page is the only place where they are.
  await page.evaluate(() => { IDBObjectStore.prototype.put = () => { throw new Error("quota"); }; });
  await page.keyboard.type("!");
  await openMore(page);
  await row(page, "共同編集の前に戻す").click();
  await tray(page).getByRole("button", { name: "この内容に戻す" }).click();
  await expect(toast(page)).toHaveText("シートを復元できませんでした。");
  expect(await textOf(page)).toBe("nowhere else!");
  expect(await openSheetId(page)).toBe(id);
});

test("spec: on a phone the keyboard stays up while the sheet under it changes", async ({ browser }) => {
  const context = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    const { id } = await sharedBlankSheet(page);
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      document.querySelector("#editor-host .ProseMirror")!.addEventListener("blur", () => seen.push("blur"));
    });
    await page.locator("#add-button").tap();
    await expect(editor(page)).toBeFocused();
    await expect.poll(() => openSheetId(page)).not.toBe(id);
    await expect(editor(page)).toBeFocused();
    expect(await page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("spec: a photo chosen before the answer goes to the sheet that is found", async ({ page, browser }) => {
  const { url, id } = await sharedBlankSheet(page);
  await asGuest(browser, url, async (guest) => {
    const uploads: string[] = [];
    page.on("request", (request) => { if (request.url().includes("/media/uploads?sheet=")) uploads.push(new URL(request.url()).searchParams.get("sheet")!); });
    const letThrough = await holdAnswer(page);
    await page.locator("#add-button").click();
    await page.keyboard.type("map");
    await page.locator("#file-input").setInputFiles({
      name: "map.png", mimeType: "image/png",
      buffer: PHOTO,
    });
    await page.waitForTimeout(500);
    expect(uploads).toEqual([]);
    letThrough();
    await expect(page.getByRole("img", { name: "map.png" })).toBeVisible();
    const found = await openSheetId(page);
    expect(found).not.toBe(id);
    expect(uploads).toEqual([found]);
    await saved(page);
    await expect(editor(guest)).toHaveText("");
  });
});
