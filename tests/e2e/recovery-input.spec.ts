import { expect, test } from "@playwright/test";

for (const width of [375, 1280]) {
  test(`recovery field supports keyboard entry and clears on close at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 });
    await page.goto("/");
    const summary = page.locator("#gate-details summary");
    const input = page.locator("#recovery-input");
    await expect(summary).toBeVisible(); // a press does not wait for the gate to come up
    await summary.press("Enter");
    await expect(input).toBeFocused();
    await expect(input).toBeInViewport();
    await expect(input).toHaveAttribute("translate", "no");
    await expect(input).toHaveAttribute("autocorrect", "off");
    await expect(input).toHaveAttribute("writingsuggestions", "false");
    await input.press("Enter");
    await expect(page.locator("#gate-footnote")).toHaveText("復旧キーを入力してください。");
    await expect(input).toBeFocused();
    await input.fill("temporary input");
    await input.press("Escape");
    await expect(summary).toBeFocused();
    await expect(input).toHaveValue("");
    await summary.click();
    await expect(input).toBeFocused();
    await input.fill("temporary input");
    await summary.click();
    await expect(input).toHaveValue("");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
