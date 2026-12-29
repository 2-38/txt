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

test("spec: a link is off when the server says so, though the answer to turning it off was lost", async ({ page }) => {
  await sharedSheet(page, "旅のしおり");
  await makeLink(page, "閲覧用");
  await openShare(page);
  await page.route(SHARES, async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await row(page, "閲覧用リンクを無効にする").click();
  await expect(page.locator("#toast")).toHaveText("リンクを無効にしました。");
  await page.unroute(SHARES);
  await openShare(page);
  await expect(row(page, "閲覧用リンクを無効にする")).toHaveCount(0);
});

test("spec: turning a link off that nobody waits for any more does not end a link made since", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  const first = await makeLink(page, "閲覧用");
  await openShare(page);
  let late = "";
  await page.route(SHARES, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    late = route.request().url();
    return route.abort();
  });
  await row(page, "閲覧用リンクを無効にする").click();
  await expect(tray(page).locator(".tray-say")).toHaveText("リンクを無効にできませんでした。通信を確認してください。");
  await page.unroute(SHARES);
  await closeTray(page);
  await openShare(page);
  await row(page, "閲覧用リンクを作成").click();
  await expect(field(page)).not.toHaveValue(first);
  const second = await field(page).inputValue();
  await closeTray(page);
  const arrived = await page.evaluate(async (url) => (await fetch(url, { method: "DELETE", headers: { "x-txt-request": "1" } })).status, late);
  expect(arrived).toBe(412);
  await asGuest(browser, second, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
});

for (const mode of ["閲覧用", "共同編集用"] as const) {
  test(`spec: a link that arrives after links were turned off does not bring sharing back (${mode})`, async ({ page }) => {
    await sharedSheet(page, "旅のしおり");
    let late: { url: string; body: string; etag: string } | undefined;
    await page.route(SHARES, (route) => {
      const request = route.request();
      if (request.method() !== "PUT") return route.fallback();
      late = { url: request.url(), body: request.postData()!, etag: request.headers()["if-match"] ?? "" };
      return route.abort();
    });
    await openShare(page);
    await row(page, `${mode}リンクを作成`).click();
    await expect(tray(page).locator(".tray-failed")).toHaveText("リンクを作れませんでした。もう一度お試しください。");
    await page.unroute(SHARES);
    await page.waitForTimeout(450); // the same spot takes no second tap (§4.2)
    await tray(page).getByRole("button", { name: "再試行" }).click();
    await expect(field(page)).toHaveValue(/#share-v1=/);
    await closeTray(page);
    await openShare(page);
    await row(page, `${mode}リンクを無効にする`).click();
    await expect(page.locator("#toast")).toHaveText("リンクを無効にしました。");
    const arrived = await page.evaluate(async ({ url, body, etag }) => (await fetch(url, {
      method: "PUT", body, headers: { "x-txt-request": "1", "content-type": "application/json", ...(etag ? { "if-match": etag } : {}) },
    })).status, late!);
    expect(arrived).toBe(412);
    await openShare(page);
    await expect(row(page, `${mode}リンクを無効にする`)).toHaveCount(0);
    // What is asked for now is made.
    await closeTray(page);
    expect(await makeLink(page, mode)).toContain("#share-v1=");
  });
}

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
  await page.waitForTimeout(450); // closed sooner, nobody can have read it, and it comes back
  await closeTray(page);
  await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
  await asGuest(browser, old, async (guest) => { await expect(guest.getByText("共有シートを開けませんでした。")).toBeVisible(); });
});

for (const [way, leave] of [
  ["closed", closeTray],
  ["left with 「戻る」", async (page: Page) => { await tray(page).getByRole("button", { name: "戻る" }).click(); }],
] as const) {
  test(`spec: a link whose page was ${way} before anything was changed is given up for good`, async ({ page }) => {
    await sharedSheet(page, "旅のしおり");
    const id = await openSheetId(page);
    const published: string[] = [];
    page.on("request", (request) => { if (request.method() === "PUT" && request.url().includes("/shares/")) published.push(request.url()); });
    // The page looks at the sheet once more before it makes the link.
    let reached!: () => void;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`**/api/v1/sheets/${id}`, async (route) => {
      const { [`if-none-match`]: known } = await route.request().allHeaders();
      if (route.request().method() === "GET" && known === undefined) {
        reached();
        await released;
      }
      await route.continue();
    });
    await openShare(page);
    await row(page, "共同編集用リンクを作成").click();
    await held;
    await leave(page);
    // A list is open again when the answer comes.
    if (way === "closed") await openMore(page);
    else await expect(row(page, "共同編集用リンクを作成")).toBeVisible();
    release();
    await page.waitForTimeout(1_500);
    expect(published).toEqual([]);
    // What can be put back was not replaced either: there is still nothing.
    expect(await page.evaluate(async (sheet) => (await fetch(`/api/v1/sheets/${sheet}/recovery`)).status, id)).toBe(404);
    await expect(trayTitle(page)).toHaveText(way === "closed" ? "その他" : "このシートを共有");
  });
}

test("spec: when the answer to a new link is lost, the page asks which links there are, and shows it or says that it was not made", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  const old = await makeLink(page, "閲覧用");
  const make = row(page, "閲覧用リンクを作成");
  const again = tray(page).getByRole("button", { name: "再試行" });

  // It never got there: said so, and the link before it goes on working.
  await openShare(page);
  await page.route(SHARES, fail);
  await make.click();
  await expect(tray(page).locator(".tray-failed")).toHaveText("リンクを作れませんでした。もう一度お試しください。");
  await asGuest(browser, old, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });

  // It got there, but the answer did not come back: this is the link.
  await page.unroute(SHARES);
  await page.route(SHARES, async (route) => { await route.fetch(); await fail(route); });
  await again.click();
  const url = await field(page).inputValue();
  expect(url).not.toBe(old);
  await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
  await asGuest(browser, old, async (guest) => { await expect(guest.getByText("共有シートを開けませんでした。")).toBeVisible(); });
  await closeTray(page);
});

test("spec: a new link that nobody can ask about stays in doubt, and is the same one when it is found", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  const made: string[] = [];
  await openShare(page);
  await page.route(SHARES, async (route) => {
    made.push((route.request().postDataJSON() as { id: string }).id);
    await page.route("**/api/v1/sheets/*/shares", fail);
    await route.fetch();
    await fail(route);
  });
  await row(page, "共同編集用リンクを作成").click();
  const said = tray(page).locator(".tray-failed");
  await expect(said).toHaveText("リンクができたか、まだ確認できません。通信を確認してください。");
  await page.unroute("**/api/v1/sheets/*/shares");
  await page.waitForTimeout(450); // the same spot takes no second tap (§4.2)
  await tray(page).getByRole("button", { name: "再試行" }).click();
  const url = await field(page).inputValue();
  expect(made).toHaveLength(1);
  expect(url).toContain(made[0]);
  await asGuest(browser, url, async (guest) => { await expect(guest.locator("#guest-mode")).toHaveText("共同編集"); });
  await closeTray(page);
  // What can be put back is known as well.
  await openMore(page);
  await expect(row(page, "共同編集の前に戻す")).toBeVisible();
});

test("spec: two links on their way are both shown, one after the other, and both work", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  await openShare(page);
  const publish = await hold(page, "**/api/v1/sheets/*/shares/read", "PUT");
  await row(page, "閲覧用リンクを作成").click();
  await publish.held;
  await closeTray(page);
  await openShare(page);
  await row(page, "共同編集用リンクを作成").click();
  await expect(trayTitle(page)).toHaveText("共同編集用リンク");
  publish.let((route) => route.continue());
  const edit = await field(page).inputValue();
  await expect(trayTitle(page)).toHaveText("共同編集用リンク"); // the page in use is not pushed aside
  await page.waitForTimeout(500);
  await tray(page).getByRole("button", { name: "閉じる" }).first().click();
  await expect(trayTitle(page)).toHaveText("閲覧用リンク"); // at once, in its place
  const read = await field(page).inputValue();
  await page.waitForTimeout(500); // the second tap of a double tap does not close it
  await closeTray(page);
  await asGuest(browser, read, async (guest) => { await expect(guest.locator("#guest-mode")).toHaveText("閲覧専用"); });
  await asGuest(browser, edit, async (guest) => { await expect(guest.locator("#guest-mode")).toHaveText("共同編集"); });
  await page.waitForTimeout(500);
  await expect(tray(page)).toBeHidden(); // once
});

test("spec: a second link of the same kind waits for the first one, and the one that is shown works", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  const sent: string[] = [];
  page.on("request", (request) => { if (request.method() === "PUT" && request.url().includes("/shares/")) sent.push(request.url()); });
  let reached!: () => void;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { reached = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  await page.route(SHARES, async (route) => {
    if (route.request().method() === "PUT" && first) {
      first = false;
      reached();
      await released;
    }
    await route.continue();
  });
  await openShare(page);
  await row(page, "閲覧用リンクを作成").click();
  await held;
  await tray(page).getByRole("button", { name: "戻る" }).click();
  await row(page, "閲覧用リンクを作成").click();
  await page.waitForTimeout(1_000);
  expect(sent).toHaveLength(1);
  await expect(field(page)).toBeHidden();
  release();
  const url = await field(page).inputValue();
  expect(sent).toHaveLength(2);
  await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
  await closeTray(page);
  // The first one has been replaced: a dead link is not shown.
  await page.waitForTimeout(1_000);
  await expect(tray(page)).toBeHidden();
});

test("spec: a link that is ready while the owner is elsewhere comes up when that page is closed, also after a change of sheets", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  await openShare(page);
  const publish = await hold(page, SHARES, "PUT");
  await row(page, "閲覧用リンクを作成").click();
  await publish.held;
  await closeTray(page);
  await openSheets(page);
  const done = page.waitForResponse((response) => response.url().includes("/shares/read") && response.request().method() === "PUT");
  publish.let((route) => route.continue());
  await done;
  await page.waitForTimeout(500);
  await expect(trayTitle(page)).toHaveText("シート");
  await row(page, "メイン").click();
  await expect(page.locator("#sheet-name")).toHaveText("メイン");
  await expect(trayTitle(page)).toHaveText("閲覧用リンク");
  await expect(tray(page).locator(".tray-note")).toHaveText("旅のしおり");
  const url = await field(page).inputValue();
  await page.waitForTimeout(450);
  await closeTray(page);
  await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
});

test("spec: a tap that was meant for the page before does not take a link away that nobody has read yet", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  await openShare(page);
  const publish = await hold(page, SHARES, "PUT");
  await row(page, "閲覧用リンクを作成").click();
  await publish.held;
  await closeTray(page);
  await openMore(page);
  const done = page.waitForResponse((response) => response.url().includes("/shares/read") && response.request().method() === "PUT");
  publish.let((route) => route.continue());
  await done;
  await page.waitForTimeout(500);
  // The list is closed, and the next tap goes to the text: just when the link comes up.
  await tray(page).getByRole("button", { name: "閉じる" }).click();
  await expect(trayTitle(page)).toHaveText("閲覧用リンク");
  await page.mouse.click(400, 120);
  await page.waitForTimeout(600);
  await expect(trayTitle(page)).toHaveText("閲覧用リンク");
  const url = await field(page).inputValue();
  await page.mouse.click(400, 120);
  await expect(tray(page)).toBeHidden();
  await page.waitForTimeout(600);
  await expect(tray(page)).toBeHidden(); // read, and closed for good
  await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
});

for (const when of ["before the logout is sent", "while the logout is on its way"]) {
  test(`spec: a link that is ready ${when} does not keep the page open`, async ({ page }) => {
    await sharedSheet(page, "保存済みの本文");
    await expect(page.locator("#sync-status")).toHaveText(/^$|^同期済み$/);
    const isWaiting = when.startsWith("before");
    const link = await hold(page, SHARES, "PUT");
    await openShare(page);
    await row(page, "閲覧用リンクを作成").click();
    await link.held;
    await closeTray(page);
    if (isWaiting) {
      // The last line gets no answer, and the logout waits for it.
      await page.route(/\/api\/v1\/sheets\/[^/]+$/, (route) => route.request().method() === "PUT" ? undefined : route.fallback());
      await editor(page).fill("保存済みの本文・続き");
    }
    const logout = await hold(page, "**/api/v1/session", "DELETE");
    let isSent = false;
    void logout.held.then(() => { isSent = true; });
    await openAccount(page);
    await row(page, "ログアウト").click();
    if (!isWaiting) await logout.held;
    link.let((route) => route.continue());
    await expect(field(page)).toBeVisible();
    expect(isSent).toBe(!isWaiting);
    logout.let((route) => route.continue());
    await expect(page.locator("#gate-actions").getByRole("button", { name: "パスキーで開く" })).toBeVisible();
    await expect(field(page)).toHaveCount(0);
    await expect(editor(page)).toHaveCount(0);
  });
}

test("spec: a link turned off while it was on its way is off, and is not shown", async ({ page }) => {
  await sharedSheet(page, "旅のしおり");
  const old = await makeLink(page, "閲覧用");
  await openShare(page);
  const publish = await hold(page, SHARES, "PUT");
  await row(page, "閲覧用リンクを作成").click();
  await publish.held;
  await tray(page).getByRole("button", { name: "戻る" }).click();
  await row(page, "閲覧用リンクを無効にする").click();
  await page.waitForTimeout(500);
  publish.let((route) => route.continue());
  await expect(page.locator("#toast")).toHaveText("リンクを無効にしました。");
  await page.waitForTimeout(800);
  await expect(tray(page)).toBeHidden();
  expect(old).toContain("#share-v1=");
  expect(await page.evaluate(async (id) => (await (await fetch(`/api/v1/sheets/${id}/shares`)).json() as { modes: string[] }).modes, await openSheetId(page))).toEqual([]);
});

for (const isRefused of [false, true]) {
  test(`spec: a link waits for the answer about turning it off, and is shown only if it still works (refused: ${isRefused})`, async ({ page }) => {
    await sharedSheet(page, "旅のしおり");
    await makeLink(page, "閲覧用");
    await openShare(page);
    const publish = await hold(page, SHARES, "PUT");
    const turnOff = await hold(page, SHARES, "DELETE");
    await row(page, "閲覧用リンクを作成").click();
    await publish.held;
    await tray(page).getByRole("button", { name: "戻る" }).click();
    await row(page, "閲覧用リンクを無効にする").click();
    await closeTray(page);
    publish.let((route) => route.continue());
    await turnOff.held;
    await page.waitForTimeout(1_000);
    await expect(tray(page)).toBeHidden();
    turnOff.let((route) => (isRefused
      ? route.fulfill({ status: 400, contentType: "application/json", body: '{"error":{"code":"BAD_REQUEST","message":"refused"}}' })
      : route.continue()));
    if (isRefused) {
      await expect(trayTitle(page)).toHaveText("閲覧用リンク");
      await expect(field(page)).toHaveValue(/#share-v1=/);
      return;
    }
    await expect(page.locator("#toast")).toHaveText("リンクを無効にしました。");
    await page.waitForTimeout(800);
    await expect(tray(page)).toBeHidden();
  });
}

test("spec: a link is not shown while the request that turns it off may still arrive", async ({ page }) => {
  await sharedSheet(page, "旅のしおり");
  await makeLink(page, "閲覧用");
  await openShare(page);
  const publish = await hold(page, SHARES, "PUT");
  let late = "";
  await page.route(SHARES, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    late = route.request().url();
    return route.abort();
  });
  await row(page, "閲覧用リンクを作成").click();
  await publish.held;
  await tray(page).getByRole("button", { name: "戻る" }).click();
  await row(page, "閲覧用リンクを無効にする").click();
  publish.let((route) => route.continue());
  // The list still has the link, and the request comes only after that look.
  await expect(tray(page).locator(".tray-say")).toHaveText("リンクを無効にできませんでした。通信を確認してください。");
  await closeTray(page);
  await page.waitForTimeout(800);
  await expect(tray(page)).toBeHidden();
  await page.unroute(SHARES);
  const arrived = await page.evaluate(async (url) => (await fetch(url, { method: "DELETE", headers: { "x-txt-request": "1" } })).status, late);
  expect(arrived).toBe(200);
  await openShare(page);
  await expect(row(page, "閲覧用リンクを無効にする")).toHaveCount(0);
});

test("spec: a link that was ended elsewhere is not shown, though the newer one here was refused", async ({ page }) => {
  await sharedSheet(page, "旅のしおり");
  await openShare(page);
  const first = await hold(page, SHARES, "PUT");
  await row(page, "閲覧用リンクを作成").click();
  await first.held;
  await tray(page).getByRole("button", { name: "戻る" }).click();
  const done = page.waitForResponse((response) => response.request().method() === "PUT" && response.url().includes("/shares/read"));
  first.let((route) => route.continue());
  await done;
  await page.unroute(SHARES);
  // It waits for the list to be closed. Another one is on its way when another tab turns links off.
  const second = await hold(page, SHARES, "PUT");
  await row(page, "閲覧用リンクを作成").click();
  await second.held;
  const off = await page.evaluate(async (id) => (await fetch(`/api/v1/sheets/${id}/shares/read`, { method: "DELETE", headers: { "x-txt-request": "1" } })).status, await openSheetId(page));
  expect(off).toBe(200);
  const refused = page.waitForResponse((response) => response.request().method() === "PUT" && response.status() === 412);
  second.let((route) => route.continue());
  await refused;
  await expect(tray(page).locator(".tray-failed")).toHaveText("共有リンクの操作を完了できませんでした。");
  await closeTray(page);
  await page.waitForTimeout(800);
  await expect(tray(page)).toBeHidden();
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

for (const mode of ["閲覧用", "共同編集用"] as const) {
  test(`spec: a link the server has already is shown, though the request for it is refused (${mode})`, async ({ page, browser }) => {
    await sharedSheet(page, "旅のしおり");
    await page.route(SHARES, async (route) => {
      await route.fetch(); // it arrives; what comes back is the answer to a second one
      await route.fulfill({ status: 412, json: { error: { code: "PRECONDITION_FAILED", message: "links changed" } } });
    });
    const url = await makeLink(page, mode);
    await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
  });
}

test("spec: links are made and replaced while the server is still of the version before", async ({ page, browser }) => {
  await sharedSheet(page, "旅のしおり");
  const sent: object[] = [];
  page.on("request", (request) => { if (request.method() === "PUT" && request.url().includes("/shares/")) sent.push(request.postDataJSON() as object); });
  await page.route("**/api/v1/sheets/*/shares", async (route) => {
    const { modes } = await (await route.fetch()).json() as { modes: string[] };
    await route.fulfill({ json: { modes } });
  });
  for (const mode of ["閲覧用", "共同編集用"] as const) {
    const old = await makeLink(page, mode);
    const url = await makeLink(page, mode);
    await asGuest(browser, url, async (guest) => { await expect(editor(guest)).toHaveText("旅のしおり"); });
    await asGuest(browser, old, async (guest) => { await expect(guest.getByText("共有シートを開けませんでした。")).toBeVisible(); });
  }
  expect(sent).toHaveLength(4);
  for (const request of sent) expect(Object.keys(request).sort()).toEqual(["id", "publicKey"]);
});
