/**
 * Links to one extra sheet, made and turned off in the tray (spec §4.2, §22):
 * nothing fails in silence, no link is lost, and what can be put back is never
 * replaced without a word.
 */
import { expect, test } from "@playwright/test";
import type { Browser, Page, Route } from "@playwright/test";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, closeTray, openAccount, openMore, openOrganize, openSheetId, openSheets, row, tray, trayTitle } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const field = (page: Page) => tray(page).getByRole("textbox", { name: "共有リンク" });
const SHARES = "**/api/v1/sheets/*/shares/*";

async function sharedSheet(page: Page, text: string): Promise<void> {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible();
  await page.keyboard.press("Shift");
  await addSheet(page);
  await write(page, text);
}

async function write(page: Page, text: string): Promise<void> {
  await editor(page).fill(text);
  await expect(page.locator("#sheet-name")).toHaveText(text.split("\n")[0]!);
}

async function openShare(page: Page): Promise<void> {
  await openMore(page);
  await row(page, "このシートを共有").click();
  await expect(row(page, "閲覧用リンクを作成")).toBeVisible();
}

async function makeLink(page: Page, mode: "閲覧用" | "共同編集用"): Promise<string> {
  await openShare(page);
  await row(page, `${mode}リンクを作成`).click();
  const url = await field(page).inputValue();
  await closeTray(page);
  return url;
}

/** Requests of one kind wait until they are let through (or not). */
async function hold(page: Page, url: string, method: string): Promise<{ held: Promise<void>; let: (how: (route: Route) => Promise<void>) => void }> {
  let reached!: () => void;
  let answer!: (how: (route: Route) => Promise<void>) => void;
  const held = new Promise<void>((resolve) => { reached = resolve; });
  const decision = new Promise<(route: Route) => Promise<void>>((resolve) => { answer = resolve; });
  await page.route(url, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    reached();
    await (await decision)(route);
  });
  return { held, let: answer };
}

const fail = (route: Route): Promise<void> => route.abort("internetdisconnected");

async function asGuest(browser: Browser, url: string, run: (guest: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 } });
  try {
    const guest = await context.newPage();
    await guest.goto(url);
    await run(guest);
  } finally {
    await context.close();
  }
}

test("spec: a link that could not be turned off is reported, also when the list is closed by then", async ({ page }) => {
  await sharedSheet(page, "集まりの相談");
  await makeLink(page, "共同編集用");

  await openShare(page);
  const first = await hold(page, SHARES, "DELETE");
  const off = row(page, "共同編集用リンクを無効にする");
  await off.click();
  await first.held;
  // It shows that something is under way, and takes no second tap meanwhile.
  await expect(off).toHaveAttribute("aria-busy", "true");
  await expect(off).toBeDisabled();
  await closeTray(page);
  first.let(fail);
  await expect(page.locator("#toast")).toHaveText("リンクを無効にできませんでした。通信を確認してください。");
  await page.unroute(SHARES);

  // With the list still open it is said there, and the row can be used again.
  await openShare(page);
  await page.route(SHARES, fail);
  await off.click();
  await expect(tray(page).locator(".tray-say")).toHaveText("リンクを無効にできませんでした。通信を確認してください。");
  await expect(off).toBeEnabled();
  await page.unroute(SHARES);
  await off.click();
  await expect(page.locator("#toast")).toHaveText("リンクを無効にしました。");
  await expect(tray(page)).toBeHidden();
});

test("spec: a switch that failed, and a browser that stayed logged in, are reported after the list is closed", async ({ page, browser }) => {
  await sharedSheet(page, "読みたい本");
  const change = await hold(page, "**/api/v1/sheets/*", "PATCH");
  await openOrganize(page);
  await row(page, "読みたい本").click();
  await change.held;
  await closeTray(page);
  change.let(fail);
  await expect(page.locator("#toast")).toHaveText("シートの表示を変更できませんでした。通信を確認してください。");
  await openOrganize(page);
  await expect(row(page, "読みたい本")).toHaveAttribute("aria-checked", "true");
  await closeTray(page);

  // A second login of the same account, by its session cookie.
  void browser;
  await page.route("**/api/v1/sessions", async (route) => {
    const response = await route.fetch();
    const { sessions } = await response.json() as { sessions: Array<Record<string, unknown>> };
    await route.fulfill({ response, json: { sessions: [...sessions, { ...sessions[0], sid: "0".repeat(32), isCurrent: false }] } });
  });
  const logout = await hold(page, "**/api/v1/sessions/*", "DELETE");
  await openAccount(page);
  await row(page, "パスキーとログイン状況").click();
  await row(page, "別のブラウザー").getByRole("button", { name: "ログアウト" }).click();
  await logout.held;
  await expect(row(page, "別のブラウザー").getByRole("button", { name: "ログアウト" })).toBeDisabled();
  await closeTray(page);
  logout.let(fail);
  await expect(page.locator("#toast")).toHaveText("別のブラウザーをログアウトできませんでした。通信を確認してください。");
});

test("spec: a link that is ready after the list was closed is shown all the same", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  const old = await makeLink(page, "共同編集用");
  await openShare(page);
  const publish = await hold(page, SHARES, "PUT");
  await row(page, "共同編集用リンクを作成").click();
  await publish.held;
  await closeTray(page);
  publish.let((route) => route.continue());
  // The old link is dead from now on: the new one has to reach the owner.
  await expect(trayTitle(page)).toHaveText("共同編集用リンク");
  const url = await field(page).inputValue();
  expect(url).not.toBe(old);
  await closeTray(page);
  await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
  await asGuest(browser, old, async (guest) => { await expect(guest.getByText("共有シートを開けませんでした。")).toBeVisible(); });
});

test("spec: shared edits are undone from the list, and a new edit link says what it does to the kept content", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり\n朝8時に駅の時計の下");
  await openShare(page);
  await expect(row(page, "共同編集用リンクを作成")).toContainText("いまの内容は、あとで戻せるように残します。");
  await expect(row(page, "閲覧用リンクを作成").locator(".row-hint")).toHaveCount(0);
  await row(page, "共同編集用リンクを作成").click();
  const url = await field(page).inputValue();
  await closeTray(page);

  await asGuest(browser, url, async (guest) => {
    await expect(editor(guest)).toContainText("駅の時計の下");
    await editor(guest).fill("荒らされた本文");
    await expect(editor(page)).toHaveText("荒らされた本文");
  });
  await openShare(page);
  const edit = row(page, "共同編集用リンクを作成");
  await expect(edit).toContainText("前のリンクは使えなくなり、戻せる内容もいまの内容に変わります。");
  // Turned off, the kept content is still the one from before.
  await row(page, "共同編集用リンクを無効にする").click();
  await expect(page.locator("#toast")).toHaveText("リンクを無効にしました。");
  await openShare(page);
  await expect(edit).toContainText("戻せる内容が、いまの内容に変わります。");
  await closeTray(page);

  await openMore(page);
  await row(page, "共同編集の前に戻す").click();
  await expect(trayTitle(page)).toHaveText("共同編集の前に戻しますか");
  await expect(tray(page).locator(".tray-preview")).toHaveText("旅のしおり\n朝8時に駅の時計の下");
  await tray(page).getByRole("button", { name: "この内容に戻す" }).click();
  await expect(editor(page)).toContainText("駅の時計の下");
  await expect(page.locator("#toast")).toHaveText("共同編集の前の内容に戻しました。");
  await expect(page.locator("#sheet-name")).toHaveText("旅のしおり");
  await page.reload();
  await openSheets(page);
  await row(page, "旅のしおり").click();
  await expect(editor(page)).toContainText("駅の時計の下");
});

for (const [step, when] of [
  ["共同編集の前に戻す", "after the step was tapped"],
  ["共同編集の前に戻す", "before the step was tapped"],
  ["共同編集用リンクを作成", "after the step was tapped"],
] as const) {
  test(`spec: 「${step}」 gives way to the question about two copies that comes up ${when}`, async ({ page, browser }) => {
    await sharedSheet(page, "集まりの相談");
    const url = await makeLink(page, "共同編集用");
    await expect(page.locator("#sync-status")).toHaveText("");
    const save = await hold(page, "**/api/v1/sheets/*", "PUT");
    await editor(page).fill("集まりの相談\n土曜の午後");
    await save.held;
    await asGuest(browser, url, async (guest) => {
      await editor(guest).fill("集まりの相談\n日曜の朝");
      await expect(guest.locator("#sync-status")).toHaveAttribute("data-state", "saved");
    });

    if (step === "共同編集の前に戻す") await openMore(page);
    else await openShare(page);
    const question = page.locator("#dialog");
    if (when === "before the step was tapped") {
      save.let((route) => route.continue());
      // It waits while the list is only looked at.
      await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "conflict");
      await page.waitForTimeout(500);
      await expect(question).toBeHidden();
    }
    await row(page, step).click();
    if (when === "after the step was tapped") {
      await expect(tray(page).locator(".row-waiting").first()).toBeVisible();
      save.let((route) => route.continue());
    }
    await expect(question).toContainText("競合しています");
    await expect(tray(page)).toBeHidden();
    await expect(page.locator("#toast")).toBeHidden();
    await question.getByRole("button", { name: "編集して保存" }).click();
    await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "saved");

    // Answered, the same step goes through.
    if (step === "共同編集の前に戻す") {
      await openMore(page);
      await row(page, step).click();
      await expect(tray(page).locator(".tray-preview")).toHaveText("集まりの相談");
    } else {
      await openShare(page);
      await row(page, step).click();
      await expect(field(page)).toBeVisible();
    }
  });
}

test("spec: a guest who writes and closes at once has sent it, or is told that it was not sent", async ({ page, browser }) => {
  await sharedSheet(page, "集まりの相談");
  const url = await makeLink(page, "共同編集用");
  await asGuest(browser, url, async (guest) => {
    await expect(editor(guest)).toHaveText("集まりの相談");
    await editor(guest).fill("集まりの相談\n土曜の午後がいいです");
    await guest.getByRole("button", { name: "閉じる" }).click();
    await expect(guest).toHaveURL(/\/$/);
    await expect(editor(page)).toContainText("土曜の午後がいいです");
  });
  await asGuest(browser, url, async (guest) => {
    await expect(editor(guest)).toContainText("土曜の午後");
    await guest.context().setOffline(true);
    await editor(guest).fill("集まりの相談\nやっぱり日曜に");
    await guest.getByRole("button", { name: "閉じる" }).click();
    await expect(guest.locator("#toast")).toHaveText("まだ送信できていません。もう一度押すと、この端末に残して閉じます。");
    await expect(editor(guest)).toContainText("やっぱり日曜に");
    // Sent as soon as there is a connection: then one tap closes it.
    await guest.context().setOffline(false);
    await expect(editor(page)).toContainText("やっぱり日曜に", { timeout: 40_000 });
    await guest.getByRole("button", { name: "閉じる" }).click();
    await expect(guest).toHaveURL(/\/$/);
  });
  await asGuest(browser, url, async (guest) => {
    await guest.route("**/api/v1/shared-sheets/*", (route) => (route.request().method() === "PUT" ? fail(route) : route.continue()));
    await editor(guest).fill("集まりの相談\n来月にしましょう");
    await guest.getByRole("button", { name: "閉じる" }).click();
    await expect(guest.locator("#toast")).toContainText("まだ送信できていません。");
    await guest.getByRole("button", { name: "閉じる" }).click();
    await expect(guest).toHaveURL(/\/$/);
    // It waits on this device, and is offered again with the link.
    await guest.goto(url);
    await expect(guest.locator("#dialog")).toContainText("前回の続きがあります。採用しますか。");
  });
});

test("spec: a note from an import link that was put off waits as the first row of 「…」", async ({ page }) => {
  await sharedSheet(page, "読みたい本");
  await page.evaluate(() => {
    const { state } = (window as unknown as { __txtDebug: { state: { pendingImport: unknown } } }).__txtDebug;
    state.pendingImport = { schemaVersion: 1, blocks: [{ id: crypto.randomUUID(), type: "text", text: "遠足の持ち物\n水筒" }], media: {} };
  });
  const before = await openSheetId(page);
  await openMore(page);
  await expect(tray(page).locator(".row").first()).toContainText("追加シートとして取り込む");
  await row(page, "追加シートとして取り込む").click();
  await expect(page.locator("#dialog")).toContainText("遠足の持ち物");
  await page.waitForTimeout(450);
  await page.locator("#dialog").getByRole("button", { name: "取り込む", exact: true }).click();
  await expect(page.locator("#sheet-name")).toHaveText("遠足の持ち物");
  expect(await openSheetId(page)).not.toBe(before);
  await openMore(page);
  await expect(row(page, "追加シートとして取り込む")).toHaveCount(0);
});
