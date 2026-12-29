/**
 * Where keeping what is written (spec §10.6) meets what else can go wrong or
 * take the focus: a file of the app that does not come (§4.6), a question over
 * the text (§4.2), a link whose answer never arrives (§22).
 */
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";
import { createSheetLink } from "../../packages/protocol/src/sheet-link.ts";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { withKeyboard } from "./helpers/keyboard.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, closeTray, openMore, openSheets, row, tray } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const status = (page: Page) => page.locator("#sync-status");
const question = (page: Page) => page.locator("dialog#dialog[open]");
const saved = (page: Page) => expect(status(page)).toHaveText(/^$|^同期済み$/);
const isWriting = (page: Page) => page.evaluate(() => document.activeElement?.closest("#editor-host") !== null);
const tryAgain = (page: Page) => page.locator("#gate-actions").getByRole("button", { name: "もう一度試す" });
const WORKER = "**/assets/crypto-worker.*";
const NOT_THERE = "読み込めませんでした。通信を確認してください。データは変更していません。";
const ONLY_HERE = "文はこの画面にしかありません。閉じないでください。";
const KEPT = "端末に保存済み・未同期";

async function register(page: Page): Promise<void> {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift"); // the hints of the first visit go
}

async function write(page: Page, text: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(text);
}

/** No save leaves this page any more, also not in the moment it closes. */
async function cut(page: Page): Promise<void> {
  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = (input, init) => (init?.method ?? (input as Request).method) === "PUT"
      ? Promise.reject(new TypeError("Failed to fetch")) : send(input, init);
  });
}

/** Everything written is on the device: the page would no longer ask before it is closed. */
async function isKept(page: Page): Promise<void> {
  await expect(status(page)).toHaveText(KEPT);
  await expect.poll(() => page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
}

/** The device takes nothing more, until `makeRoom()`. */
async function fill(page: Page): Promise<void> {
  await page.evaluate(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); };
    Object.assign(window, { makeRoom: () => { IDBObjectStore.prototype.put = put; } });
  });
}
const makeRoom = (page: Page) => page.evaluate(() => (window as unknown as { makeRoom(): void }).makeRoom());

async function shareLink(page: Page, label: string): Promise<string> {
  await openMore(page);
  await row(page, "このシートを共有").click();
  await row(page, label).click();
  return tray(page).getByRole("textbox", { name: "共有リンク" }).inputValue({ timeout: 45_000 });
}

async function onPhone(browser: Browser, run: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

test("spec: the text of a closed tab waits while a file of the app does not come, and is there after trying again", async ({ page, context }) => {
  await register(page);
  await write(page, "同期できた行");
  await saved(page);
  await cut(page);
  await write(page, "・閉じる前の行");
  await isKept(page);
  await page.close();

  const next = await context.newPage();
  await next.route(WORKER, (route) => route.fulfill({ status: 404 }));
  await next.goto("/");
  await expect(next.locator("#gate-body")).toHaveText(NOT_THERE);
  await next.unroute(WORKER);
  await tryAgain(next).click();
  await expect(editor(next)).toHaveText("同期できた行・閉じる前の行");
  await expect(question(next)).toHaveCount(0);
  await saved(next);
});

test("spec: a note whose sheet cannot be made now is offered again, and is on one sheet in the end", async ({ page, baseURL }) => {
  await register(page);
  await page.goto(await createSheetLink(baseURL!, "週末の作業メモ"));
  await page.locator("#link-import").click();
  await expect(question(page)).toContainText("週末の作業メモ");
  await page.waitForTimeout(450); // the buttons take no input at first
  await page.route(WORKER, (route) => route.fulfill({ status: 404 }));
  await question(page).getByRole("button", { name: "取り込む", exact: true }).click();
  await expect(page.locator("#toast")).toHaveText("シートを開けませんでした。");
  await page.unroute(WORKER);

  await page.reload();
  await expect(question(page)).toContainText("週末の作業メモ");
  await page.waitForTimeout(450);
  await question(page).getByRole("button", { name: "取り込む", exact: true }).click();
  await expect(page.locator("#sheet-name")).toHaveText("週末の作業メモ");
  await saved(page);
  await page.reload();
  await expect(page.locator("#sheet-button")).toBeVisible();
  await expect(question(page)).toHaveCount(0);
  await openSheets(page);
  await expect(row(page, "週末の作業メモ")).toHaveCount(1);
});

test("spec: a question about the text of a closed tab gives the caret back", async ({ page, context }) => {
  await register(page);
  await addSheet(page);
  await write(page, "買い物");
  await expect(page.locator("#sheet-name")).toHaveText("買い物");
  await saved(page);
  const second = await context.newPage();
  await second.goto("/");
  await expect(editor(second)).toBeVisible();
  await openSheets(second);
  await row(second, "買い物").click();
  await expect(editor(second)).toHaveText("買い物");
  await cut(second);
  await write(second, "・電車で書いた");
  await isKept(second);
  await second.close();
  await write(page, "・机で書いた");
  await saved(page);
  await page.close();

  const next = await context.newPage();
  await next.goto("/");
  await expect(editor(next)).toBeVisible();
  await openSheets(next);
  await row(next, "買い物・机で書いた").click();
  await expect(question(next)).toContainText("買い物・電車で書いた");
  await next.waitForTimeout(450);
  await question(next).getByRole("button", { name: "破棄する" }).click();
  await expect(question(next)).toHaveCount(0);
  await expect.poll(() => isWriting(next)).toBe(true);
  await next.keyboard.press("ControlOrMeta+End");
  await next.keyboard.insertText("・続き");
  await expect(editor(next)).toHaveText("買い物・机で書いた・続き");
  await saved(next);
});

test("spec: a note that is refused at the start leaves the caret in the text", async ({ page, baseURL }) => {
  await register(page);
  await write(page, "一行目");
  await saved(page);
  await page.goto(await createSheetLink(baseURL!, "週末の作業メモ"));
  await page.locator("#link-import").click();
  await expect(question(page)).toContainText("週末の作業メモ");
  await page.waitForTimeout(450);
  await question(page).getByRole("button", { name: "やめる" }).click();
  await expect.poll(() => isWriting(page)).toBe(true);
});

test("spec: on a phone the warning that nothing is kept stands on the keyboard, and the writing goes on", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    await cut(page);
    await fill(page);
    await editor(page).tap();
    await keyboard(336);
    await page.keyboard.insertText("・画面にしかない行");
    await expect(status(page)).toHaveText(ONLY_HERE);
    const { bottom, right } = await status(page).evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { bottom: box.bottom, right: box.right };
    });
    expect(bottom).toBeLessThanOrEqual(844 - 336);
    expect(right).toBeLessThanOrEqual(390);
    expect(await isWriting(page)).toBe(true);

    // The list takes the focus; the text gets it back, and nothing is lost on the way.
    await openMore(page);
    await keyboard(0);
    await closeTray(page);
    await expect.poll(() => isWriting(page)).toBe(true);
    await page.keyboard.insertText("・続き");
    await expect(editor(page)).toHaveText("同期できた行・画面にしかない行・続き");
    await makeRoom(page);
    await expect(status(page)).toHaveText(KEPT, { timeout: 20_000 });
  });
});

test("spec: a link opened for editing is not closed while its text is nowhere else", async ({ page, browser }) => {
  await register(page);
  await addSheet(page);
  await write(page, "旅のしおり");
  await expect(page.locator("#sheet-name")).toHaveText("旅のしおり");
  const url = await shareLink(page, "共同編集用リンクを作成");
  await onPhone(browser, async (guest) => {
    await guest.goto(url);
    await expect(editor(guest)).toHaveText("旅のしおり");
    await cut(guest);
    await fill(guest);
    await write(guest, "・持ち物");
    await expect(status(guest)).toHaveText(ONLY_HERE);
    await guest.locator("#leave-button").click();
    await expect(guest.locator("#toast")).toHaveText(ONLY_HERE, { timeout: 20_000 });
    await expect(editor(guest)).toHaveText("旅のしおり・持ち物");
    expect(guest.url()).toBe(url);

    // Once the device keeps it, the page can be closed; the next one shows it and asks.
    await makeRoom(guest);
    await expect(status(guest)).toHaveText(KEPT, { timeout: 20_000 });
    const next = await guest.context().newPage();
    await guest.close();
    await next.goto(url);
    await expect(question(next)).toContainText("旅のしおり・持ち物");
    await next.waitForTimeout(450);
    await question(next).getByRole("button", { name: "採用する" }).click();
    await expect(editor(next)).toHaveText("旅のしおり・持ち物");
    await saved(next);
  });
});

test("spec: a new link whose request hangs is found and shown once the wait is given up", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await register(page);
  await addSheet(page);
  await write(page, "集まりの相談");
  await expect(page.locator("#sheet-name")).toHaveText("集まりの相談");
  let sent = 0;
  await page.route("**/api/v1/sheets/*/shares/*", async (route) => {
    sent += 1;
    await route.fetch(); // it gets there, and nobody ever hears of it
  });
  const url = await shareLink(page, "閲覧用リンクを作成");
  expect(sent).toBe(1);
  await onPhone(browser, async (guest) => {
    await guest.goto(url);
    await expect(editor(guest)).toHaveText("集まりの相談");
  });
});

test("spec: a link for reading opens where the browser keeps nothing for a page", async ({ page, browser }) => {
  await register(page);
  await addSheet(page);
  await write(page, "集まりの相談");
  await saved(page);
  const url = await shareLink(page, "閲覧用リンクを作成");
  await onPhone(browser, async (guest) => {
    await guest.addInitScript(() => {
      for (const name of ["sessionStorage", "localStorage", "indexedDB"]) {
        Object.defineProperty(window, name, { get: () => { throw new DOMException("blocked", "SecurityError"); } });
      }
    });
    await guest.goto(url);
    await expect(editor(guest)).toHaveText("集まりの相談");
    await expect(guest.locator("#guest-mode")).toHaveText("閲覧専用");
  });
});

test("spec: a shared page the Back button brings back leaves the draft of its duplicate alone", async ({ page, browser }) => {
  await register(page);
  await addSheet(page);
  await write(page, "集まりの相談");
  await saved(page);
  const url = await shareLink(page, "共同編集用リンクを作成");
  const context = await browser.newContext({ locale: "ja-JP" });
  try {
    const first = await context.newPage();
    await first.goto(url);
    await expect(editor(first)).toHaveText("集まりの相談");
    const tell = (type: string) => first.evaluate((name) => {
      window.dispatchEvent(new PageTransitionEvent(name, { persisted: true }));
    }, type);
    await tell("pagehide");
    // It comes with a copy of the name, which is free at this moment.
    const opened = context.waitForEvent("page");
    await first.evaluate((address) => { window.open(address); }, url);
    const copy = await opened;
    await expect(editor(copy)).toHaveText("集まりの相談");
    await cut(copy);
    await write(copy, "・複製したページの行");
    await isKept(copy);

    await cut(first);
    await tell("pageshow");
    await write(first, "・戻ったページの行"); // while the name is still being settled
    await isKept(first);
    const scenes = () => first.evaluate(() => new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("txt-drafts");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const all = open.result.transaction("drafts").objectStore("drafts").getAllKeys();
        all.onsuccess = () => { open.result.close(); resolve((all.result as string[][]).map((key) => key[2]!)); };
      };
    }));
    await expect.poll(async () => (await scenes()).filter((scene) => scene.startsWith("shared:")).length).toBe(2);
    expect(await scenes()).toHaveLength(2);
    // The duplicate finds its own words again.
    await copy.reload();
    await expect(question(copy)).toContainText("前回の続きがあります。");
    await copy.waitForTimeout(450); // no answer by a tap that was meant for something else (§4.2)
    await question(copy).getByRole("button", { name: "採用する" }).click();
    await expect(editor(copy)).toHaveText("集まりの相談・複製したページの行");
  } finally {
    await context.close();
  }
});
