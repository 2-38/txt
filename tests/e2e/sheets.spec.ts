import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { openShareURL, sharedPath, signedShareHeaders } from "../../packages/protocol/src/sheet-share.ts";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";

const BASE = process.env.TXT_BASE_URL ?? "http://localhost:8799";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const editor = (page: Page) => page.locator("#editor-host .ProseMirror");

async function register(page: Page) {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
}

async function openMenu(page: Page) {
  await page.locator("#more-button").click();
}

async function openSheets(page: Page) {
  await openMenu(page);
  await page.getByRole("button", { name: "シート", exact: true }).click();
  await expect(page.locator("#dialog-title")).toHaveText("シート");
}

async function selectSheet(page: Page, heading: string) {
  await openSheets(page);
  await page.getByRole("button", { name: heading, exact: true }).click();
}

function nextSheetSave(page: Page) {
  return page.waitForResponse((response) => {
    const path = new URL(response.url()).pathname;
    return /^\/api\/v1\/sheets\/[^/]+$/.test(path) && response.request().method() === "PUT"
      && response.status() === 200;
  });
}

async function attach(page: Page, name: string) {
  await editor(page).press("Control+End");
  await page.locator("#file-input").setInputFiles({ name, mimeType: "image/png", buffer: PNG });
  const image = page.getByRole("img", { name });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
}

function sampleWav(): Buffer {
  const wav = Buffer.alloc(44 + 160);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(160, 40);
  return wav;
}

async function waitForDraft(page: Page) {
  await expect.poll(() => page.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("txt-drafts");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("drafts");
      const count = tx.objectStore("drafts").count();
      tx.oncomplete = () => { db.close(); resolve(count.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }))).toBe(1);
}

async function capture(page: Page, file: string) {
  const directory = process.env.TXT_SCREENSHOT_DIR;
  if (!directory) return;
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: `${directory}/${file}.png`, animations: "disabled" });
}

test("main and two independent editable sheets still have their own media and backup", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  await editor(page).fill("以前の観察ノート");
  await openMenu(page);
  await page.getByRole("button", { name: "いまの1枚を保管して白紙にする" }).click();
  await page.getByRole("button", { name: "保管して白紙にする", exact: true }).click();
  await expect(editor(page)).toHaveText("");
  await editor(page).fill("メインの作業メモ");

  await selectSheet(page, "白紙のシートを追加");
  await expect(page.locator("#sheet-home")).toBeVisible();
  await expect(editor(page)).toHaveText("");
  await editor(page).fill("散歩の持ち物\n水筒、帽子、地図");
  await attach(page, "map.png");

  await selectSheet(page, "白紙のシートを追加");
  await expect(editor(page)).toHaveText("");
  await editor(page).fill("週末の買い物\nりんご、牛乳、パン");
  await attach(page, "groceries.png");
  await expect(page.getByRole("img", { name: "map.png" })).toHaveCount(0);
  await capture(page, "mobile-extra-sheet");

  await openSheets(page);
  await expect(page.getByRole("button", { name: "散歩の持ち物", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("button", { name: /週末の買い物/ })).toContainText("編集中");
  await expect(page.getByRole("button", { name: "白紙のシートを追加" })).toBeEnabled();
  await capture(page, "mobile-sheet-list");
  await page.locator("#dialog-close").click();
  await page.locator("#sheet-home").click();
  await expect(editor(page)).toHaveText("メインの作業メモ");
  await expect(page.locator("#sheet-home")).toBeHidden();

  await page.reload();
  await expect(editor(page)).toHaveText("メインの作業メモ");
  await capture(page, "mobile-main-sheet");
  await selectSheet(page, "散歩の持ち物");
  await expect(editor(page)).toContainText("水筒、帽子、地図");
  await expect.poll(() => page.getByRole("img", { name: "map.png" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await selectSheet(page, "週末の買い物");
  await expect(editor(page)).toContainText("りんご、牛乳、パン");
  await expect.poll(() => page.getByRole("img", { name: "groceries.png" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await page.keyboard.press("Control+z");
  await expect(editor(page)).toContainText("りんご、牛乳、パン");

  await page.locator("#sheet-home").click();
  await expect(editor(page)).toHaveText("メインの作業メモ");
  await openMenu(page);
  await page.getByRole("button", { name: "過去のバックアップ（1件）" }).click();
  await page.locator(".archive-item").filter({ hasText: "以前の観察ノート" }).click();
  await expect(page.locator("#archives-title")).toContainText("読み取り専用");
  await expect(page.locator("#archives-body")).toContainText("以前の観察ノート");
  await page.locator("#archives-back").click();
  await page.locator("#archives-close").click();

  await page.setViewportSize({ width: 1440, height: 900 });
  await openSheets(page);
  await page.getByRole("button", { name: "シートを整理" }).click();
  await page.getByRole("button", { name: "非表示 · 週末の買い物" }).click();
  await expect(page.getByRole("button", { name: "再表示 · 週末の買い物" })).toBeVisible();
  await page.locator("#dialog-close").click();
  await openSheets(page);
  await expect(page.getByRole("button", { name: "週末の買い物", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "白紙のシートを追加" })).toBeEnabled();
  await capture(page, "desktop-sheet-list");
  await page.getByRole("button", { name: "シートを整理" }).click();
  await page.getByRole("button", { name: "再表示 · 週末の買い物" }).click();
  await expect(page.getByRole("button", { name: "非表示 · 週末の買い物" })).toBeVisible();
  await page.locator("#dialog-close").click();
  await selectSheet(page, "週末の買い物");
  await expect(editor(page)).toContainText("りんご、牛乳、パン");
});

async function publish(page: Page, mode: "閲覧用" | "共同編集用") {
  await openMenu(page);
  await page.getByRole("button", { name: "このシートを共有" }).click();
  await page.getByRole("button", { name: new RegExp(`${mode}リンクを作成`) }).click();
  const field = page.getByRole("textbox", { name: "共有リンク" });
  await expect(field).toBeVisible();
  const url = await field.inputValue();
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  return url;
}

test("CLI text imports through the owner, and separate share sessions respect view and edit scope", async ({
  page, browser,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  const mainRoute = "**/api/v1/document";
  await page.route(mainRoute, async (request) => {
    if (request.request().method() === "PUT") await request.abort("internetdisconnected");
    else await request.continue();
  });
  await editor(page).fill("所有者だけのメイン");
  await expect(page.locator("#sync-status")).toHaveText("端末に保存済み・未同期");
  await waitForDraft(page);
  const importLink = (input: string) => execFileSync(process.execPath, ["scripts/sheet-link.mjs"], {
    env: { ...process.env, TXT_SHEET_ORIGIN: BASE },
    input,
    encoding: "utf-8",
  }).trim();
  const link = importLink("遠足の持ち物\n水筒、帽子、地図");
  await page.goto(importLink("取り込まない下見メモ"));
  await expect(page.locator("#link-text")).toHaveText("取り込まない下見メモ");
  expect(link).not.toContain("持ち物");
  await page.goto(link);
  await expect(page.locator("#link-text")).toContainText("遠足の持ち物");
  await expect(page.locator("#app")).toBeHidden();
  await capture(page, "mobile-cli-preview");
  await page.unroute(mainRoute);
  await page.locator("#link-import").click();
  await expect(page.getByText("未同期の入力が残っています")).toBeVisible();
  await page.getByRole("button", { name: "採用する", exact: true }).click();
  await page.getByRole("button", { name: "取り込む", exact: true }).click();
  await expect(editor(page)).toContainText("遠足の持ち物");
  await attach(page, "trip-map.png");
  const audioSaved = nextSheetSave(page);
  await page.locator("#file-input").setInputFiles({ name: "sample.wav", mimeType: "audio/wav", buffer: sampleWav() });
  await expect(page.locator("#editor-host audio")).toBeVisible();
  await audioSaved;

  const readUrl = await publish(page, "閲覧用");
  const editUrl = await publish(page, "共同編集用");
  const reader = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 } });
  const collaborator = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 } });
  try {
    const view = await reader.newPage();
    await view.goto(readUrl);
    await expect(editor(view)).toHaveAttribute("contenteditable", "false");
    await expect(editor(view)).toContainText("遠足の持ち物");
    await expect.poll(() => view.getByRole("img", { name: "trip-map.png" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    await expect(view.locator("#more-button")).toBeHidden();
    const audio = view.locator("#editor-host audio");
    await expect(audio).toBeVisible();
    await expect.poll(() => audio.evaluate(async (node: HTMLAudioElement) => {
      const url = node.getAttribute("src");
      if (!url) return 0;
      const response = await fetch(url, { headers: { range: "bytes=0-43" } });
      return response.status === 206 ? (await response.arrayBuffer()).byteLength : 0;
    })).toBe(44);
    const { share: readShare } = await openShareURL(new URL(readUrl).hash);
    const path = sharedPath(readShare);
    const body = "{}";
    const headers = await signedShareHeaders(readShare, "PUT", path, new Headers({
      "content-type": "application/json", "x-txt-request": "1", origin: BASE,
    }), body);
    expect((await reader.request.put(BASE + path, { headers: Object.fromEntries(headers), data: body })).status()).toBe(403);
    const sheetId = await page.evaluate(() => (window as unknown as {
      __txtDebug: { state: { sheetId: string } };
    }).__txtDebug.state.sheetId);
    for (const ownerPath of [
      "/api/v1/document", "/api/v1/sheets", "/api/v1/archives", "/api/v1/credentials",
      `/api/v1/sheets/${sheetId}/recovery`,
    ]) {
      expect((await reader.request.get(BASE + ownerPath)).status()).toBe(401);
    }

    const guest = await collaborator.newPage();
    await guest.goto(editUrl);
    await expect(editor(guest)).toHaveAttribute("contenteditable", "true");
    await expect(editor(guest)).toContainText("遠足の持ち物");
    await expect(guest.locator("#attach-button")).toBeHidden();
    await capture(guest, "mobile-shared-editor");

    await editor(guest).click();
    await guest.keyboard.press("End");
    await guest.keyboard.insertText("・行動食");
    await expect(editor(page)).toContainText("行動食");
    await editor(page).click();
    await page.keyboard.press("Home");
    await page.keyboard.insertText("集合 9:00 ");
    await expect(editor(guest)).toContainText("集合 9:00");
    await expect(editor(view)).toContainText("集合 9:00");
    await guest.reload();
    await expect(editor(guest)).toContainText("行動食");
    await expect(editor(guest)).toContainText("集合 9:00");
    await editor(guest).fill("遠足の持ち物を更新中");
    await expect(editor(page)).toHaveText("遠足の持ち物を更新中");
    await expect(page.locator("#editor-host img, #editor-host audio")).toHaveCount(0);

    // Pause one PUT after it has been signed so both edits use the same base.
    let allowPut!: () => void;
    let gotPut!: () => void;
    const held = new Promise<void>((resolve) => { gotPut = resolve; });
    const released = new Promise<void>((resolve) => { allowPut = resolve; });
    await guest.route("**/api/v1/shared-sheets/*", async (route) => {
      if (route.request().method() === "PUT") {
        gotPut();
        await released;
      }
      await route.continue();
    });
    await editor(guest).click();
    await guest.keyboard.press("End");
    await guest.keyboard.insertText("ゲストの追記");
    await held;
    const ownerSaved = nextSheetSave(page);
    await editor(page).click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("所有者の追記");
    await ownerSaved;
    allowPut();
    await expect(guest.locator("#dialog")).toContainText("ゲストの追記");
    await expect(guest.locator("#dialog")).toContainText("所有者の追記");
    await expect(guest.locator("#dialog")).toBeVisible();

    await openMenu(page);
    await page.getByRole("button", { name: "このシートを共有" }).click();
    await page.getByRole("button", { name: "閲覧用リンクを失効" }).click();
    await expect(page.getByText("リンクを失効しました。")).toBeVisible();
    await view.reload();
    await expect(view.getByText("共有シートを開けませんでした。")).toBeVisible();
    await view.goto(editUrl);
    await expect(editor(view)).toHaveAttribute("contenteditable", "true");
    await expect(editor(view)).toContainText("所有者の追記");
    await page.locator("#sheet-home").click();
    await expect(editor(page)).toHaveText("所有者だけのメイン");

    // Simulate an unreadable current copy in the owner's browser without
    // writing corruption to storage. Recovery must be reachable from the gate.
    const sheetRoute = `**/api/v1/sheets/${sheetId}`;
    await page.route(sheetRoute, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const data = await response.json();
      await route.fulfill({ response, json: { ...data, ciphertext: "AAAA" } });
    });
    await selectSheet(page, "追加シート 1");
    await page.getByRole("button", { name: "復元点から戻す" }).click();
    await expect(page.locator("#dialog-body")).toContainText("水筒、帽子、地図");
    await expect(page.locator("#dialog-body")).toContainText("添付 2 件");
    await page.unroute(sheetRoute);
    await page.getByRole("button", { name: "この内容に戻す" }).click();
    await expect(editor(page)).toContainText("水筒、帽子、地図");
    await expect(editor(page)).not.toContainText("所有者の追記");
    await expect.poll(() => page.getByRole("img", { name: "trip-map.png" }).evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    await expect(page.locator("#editor-host audio")).toBeVisible();

    const { share: oldEditor } = await openShareURL(new URL(editUrl).hash);
    const oldPath = sharedPath(oldEditor);
    const oldHeaders = await signedShareHeaders(oldEditor, "PUT", oldPath, new Headers({
      "content-type": "application/json", "x-txt-request": "1", origin: BASE,
    }), body);
    expect((await collaborator.request.put(BASE + oldPath, {
      headers: Object.fromEntries(oldHeaders), data: body,
    })).status()).toBe(404);
  } finally {
    await Promise.all([reader.close(), collaborator.close()]);
  }
});

test("a failed sheet save keeps work in place and an online retry saves it before switching", async ({ page }) => {
  await register(page);
  await selectSheet(page, "白紙のシートを追加");
  await expect(page.locator("#sheet-home")).toBeVisible();
  const route = "**/api/v1/sheets/*";
  await page.route(route, async (request) => {
    if (request.request().method() === "PUT") await request.abort("internetdisconnected");
    else await request.continue();
  });
  await editor(page).fill("接続が戻ったら保存するメモ");
  await page.locator("#sheet-home").click();
  await expect(page.getByText("切り替える前に、このシートの同期を完了してください。")).toBeVisible();
  await expect(editor(page)).toHaveText("接続が戻ったら保存するメモ");
  await expect(page.locator("#sheet-home")).toBeVisible();

  await page.unroute(route);
  await page.locator("#sheet-home").click();
  await expect(page.locator("#sheet-home")).toBeHidden();
  await expect(editor(page)).toHaveText("");
  await selectSheet(page, "接続が戻ったら保存するメモ");
  await expect(editor(page)).toHaveText("接続が戻ったら保存するメモ");
});

test("the limit includes hidden sheets and they can be shown again with their attachments", async ({ page }) => {
  await register(page);
  await selectSheet(page, "白紙のシートを追加");
  await editor(page).fill("整理前の登山メモ");
  await attach(page, "trail.png");
  for (let n = 1; n < 8; n++) {
    await selectSheet(page, "白紙のシートを追加");
    await expect(editor(page)).toHaveText("");
  }
  await openSheets(page);
  await expect(page.locator("#dialog-body")).toContainText("追加 8 / 8 枚 · 非表示 0 枚");
  await expect(page.getByRole("button", { name: /白紙のシートを追加/ })).toBeDisabled();
  await page.getByRole("button", { name: "シートを整理" }).click();
  await page.getByRole("button", { name: "非表示 · 整理前の登山メモ" }).click();
  await expect(page.getByRole("button", { name: "再表示 · 整理前の登山メモ" })).toBeVisible();
  await page.locator("#dialog-close").click();
  await openSheets(page);
  await expect(page.locator("#dialog-body")).toContainText("追加 8 / 8 枚 · 非表示 1 枚");
  await expect(page.getByRole("button", { name: /白紙のシートを追加/ })).toBeDisabled();
  await page.getByRole("button", { name: "シートを整理" }).click();
  await page.getByRole("button", { name: "再表示 · 整理前の登山メモ" }).click();
  await expect(page.getByRole("button", { name: "非表示 · 整理前の登山メモ" })).toBeVisible();
  await page.locator("#dialog-close").click();
  await selectSheet(page, "整理前の登山メモ");
  await expect(editor(page)).toContainText("整理前の登山メモ");
  await expect.poll(() => page.getByRole("img", { name: "trail.png" }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
});


test("a replacement edit link recovers that guest's offline draft in a new tab", async ({ page, browser }) => {
  await register(page);
  await selectSheet(page, "白紙のシートを追加");
  await expect(page.locator("#sheet-home")).toBeVisible();
  await editor(page).fill("元のメモ");
  const original = await publish(page, "共同編集用");
  const context = await browser.newContext({ locale: "ja-JP" });
  try {
    const guest = await context.newPage();
    await guest.goto(original);
    await expect(editor(guest)).toHaveText("元のメモ");
    await guest.route("**/api/v1/shared-sheets/*", async (route) => {
      if (route.request().method() === "PUT") await route.abort("internetdisconnected");
      else await route.continue();
    });
    await editor(guest).fill("オフラインで編集したメモ");
    await waitForDraft(guest);
    await guest.close();

    const replacement = await publish(page, "共同編集用");
    const reopened = await context.newPage();
    await reopened.goto(replacement);
    await expect(reopened.getByText("別のタブの下書きをこのタブに取り込みますか。")).toBeVisible();
    await reopened.getByRole("button", { name: "採用する", exact: true }).click();
    await expect(editor(page)).toHaveText("オフラインで編集したメモ");
  } finally {
    await context.close();
  }
});
