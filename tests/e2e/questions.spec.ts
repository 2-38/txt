/**
 * Questions that come up while someone writes (spec §4.6, §10.4): once one is
 * answered the writing goes on where it was. A phone brings up its keyboard
 * again only if it was up before.
 */
import { expect, test } from "@playwright/test";
import type { Browser, Page } from "@playwright/test";

import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { withKeyboard } from "./helpers/keyboard.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { closeTray, openMore, tray, trayTitle } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const question = (page: Page) => page.locator("#dialog");
const isWriting = (page: Page) => page.evaluate(() => document.activeElement?.closest("#editor-host") !== null);

async function open(page: Page): Promise<void> {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeFocused({ timeout: 30000 });
  await page.keyboard.insertText("買い物");
  await page.waitForFunction(() => document.getElementById("sync-status")?.dataset.state === "saved");
}

/** Another tab has saved, and this one does not hear of it: its next save meets that copy. */
async function writeElsewhere(page: Page): Promise<void> {
  await page.route("**/api/v1/document", (route) =>
    route.request().headers()["if-none-match"] ? route.abort() : route.continue());
  const other = await page.context().newPage();
  await other.goto("/");
  await expect(editor(other)).toHaveText("買い物");
  await editor(other).click();
  await other.keyboard.press("End");
  await other.keyboard.insertText("と卵");
  await other.waitForFunction(() => document.getElementById("sync-status")?.dataset.state === "saved");
  await other.close();
  await page.bringToFront();
}

/** Writes in the middle of the line and waits for the question; its buttons take a moment. */
async function meetConflict(page: Page): Promise<void> {
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.insertText("X");
  await expect(question(page)).toContainText("競合しています", { timeout: 30000 });
}

async function onPhone(browser: Browser, run: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ locale: "ja-JP", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

for (const [answer, text] of [
  ["編集して保存", "買Xここい物"],
  ["サーバーの内容を使う", "買いここ物と卵"],
] as const) {
  test(`spec: 「${answer}」 chosen with the mouse leaves the caret where it was`, async ({ page }) => {
    await open(page);
    await writeElsewhere(page);
    await meetConflict(page);
    await question(page).getByRole("button", { name: answer }).click();
    await expect(question(page)).toBeHidden();
    await page.keyboard.insertText("ここ");
    await expect(editor(page)).toHaveText(text);
  });
}

test("spec: on a phone the keyboard comes back after the answer if it was up", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await open(page);
    await writeElsewhere(page);
    await editor(page).tap();
    await keyboard(336);
    await meetConflict(page);
    await keyboard(0); // the question has taken it away
    await question(page).getByRole("button", { name: "編集して保存" }).tap();
    await expect(question(page)).toBeHidden();
    expect(await isWriting(page)).toBe(true);
    await page.keyboard.insertText("ここ");
    await expect(editor(page)).toHaveText("買Xここい物");
  });
});

test("spec: on a phone no keyboard comes up after the answer if there was none", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    await withKeyboard(page);
    await open(page);
    await writeElsewhere(page);
    await meetConflict(page); // the caret is in the text, as after opening the page
    // Not even for a moment: the tap would bring it up.
    await page.evaluate(() => {
      Object.assign(window, { focused: 0 });
      document.getElementById("editor-host")!.addEventListener("focusin", () => { (window as unknown as { focused: number }).focused += 1; });
    });
    await question(page).getByRole("button", { name: "編集して保存" }).tap();
    await expect(question(page)).toBeHidden();
    await page.waitForTimeout(100);
    expect(await isWriting(page)).toBe(false);
    expect(await page.evaluate(() => (window as unknown as { focused: number }).focused)).toBe(0);
  });
});

test("spec: a question that waited behind a list gives the keyboard back as well", async ({ browser }) => {
  await onPhone(browser, async (page) => {
    const keyboard = await withKeyboard(page);
    await open(page);
    await writeElsewhere(page);
    await editor(page).tap();
    await keyboard(336);
    let arrive!: () => void;
    const listIsOpen = new Promise<void>((resolve) => { arrive = resolve; });
    await page.route("**/api/v1/document", async (route) => {
      if (route.request().method() === "PUT") await listIsOpen;
      await route.fallback();
    });
    await page.keyboard.insertText("X");
    await openMore(page);
    await keyboard(0);
    arrive();
    await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "conflict");
    await expect(trayTitle(page)).toHaveText("その他");
    await closeTray(page);
    await expect(question(page)).toContainText("競合しています");
    await question(page).getByRole("button", { name: "編集して保存" }).tap();
    await expect(tray(page)).toBeHidden();
    await expect.poll(() => isWriting(page)).toBe(true);
  });
});
