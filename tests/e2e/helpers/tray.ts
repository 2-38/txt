/**
 * The bar and the tray on it (spec §4.2, §4.6, §21): one place that knows how
 * a list is opened, so that the tests speak about sheets and not about markup.
 */

import { expect } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

export const tray = (page: Page): Locator => page.locator("#tray");
export const trayTitle = (page: Page): Locator => page.locator("#tray-title");

/** A row of the open list, by the words on it (its hint and count excluded). */
export function row(page: Page, label: string): Locator {
  return tray(page).locator(".row").filter({
    has: page.locator(".row-label").getByText(label, { exact: true }),
  });
}

export async function openMore(page: Page): Promise<void> {
  await page.locator("#more-button").click();
  await expect(trayTitle(page)).toHaveText("その他");
}

export async function openAccount(page: Page): Promise<void> {
  await openMore(page);
  await row(page, "パスキーとアカウント").click();
  await expect(trayTitle(page)).toHaveText("パスキーとアカウント");
  // Another row stands under the finger now, and takes no second tap (§4.2).
  await page.waitForTimeout(400);
}

export async function openSheets(page: Page): Promise<void> {
  await page.locator("#sheet-button").click();
  await expect(trayTitle(page)).toHaveText("シート");
}

export async function openOrganize(page: Page): Promise<void> {
  await openSheets(page);
  await tray(page).getByRole("button", { name: "整理", exact: true }).click();
  await expect(trayTitle(page)).toHaveText("シートを整理");
}

/** Opens a sheet from the list and waits until it is the one on the page. */
export async function selectSheet(page: Page, name: string): Promise<void> {
  await openSheets(page);
  await row(page, name).click();
  await expect(page.locator("#sheet-name")).toHaveText(name);
}

export async function closeTray(page: Page): Promise<void> {
  await tray(page).getByRole("button", { name: "閉じる" }).first().click();
  await expect(tray(page)).toBeHidden();
}

/** Taps the page with the plus and waits for the blank sheet. */
export async function addSheet(page: Page): Promise<void> {
  const before = await openSheetId(page);
  await page.locator("#add-button").click();
  await expect.poll(() => openSheetId(page)).not.toBe(before);
  await expect(page.locator("#editor-host .ProseMirror")).toHaveText("");
}

/** null on main. Waits for the end of a switch that is under way. */
export async function openSheetId(page: Page): Promise<string | null> {
  const settled = await page.waitForFunction(() => {
    const { state } = (window as unknown as {
      __txtDebug: { state: { sheetId?: string; unlocked: unknown; switchingSheet?: boolean } };
    }).__txtDebug;
    return state.unlocked && !state.switchingSheet ? { id: state.sheetId ?? null } : null;
  });
  return (await settled.jsonValue())!.id;
}
