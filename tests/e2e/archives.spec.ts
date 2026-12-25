/**
 * End-to-end tests for read-only past backups & blank reset (spec §4.6, §6.3, §10.5, §12.2).
 */

import { expect, test } from "@playwright/test";

import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";

const BASE = process.env.TXT_BASE_URL ?? "http://localhost:8799";

/** Minimal valid 1x1 red PNG for attachment round-trip testing. */
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);

/** Minimal valid PCM WAV (44-byte RIFF header + 160 bytes silence) for SW Range streaming. */
function makeTinyWav(): Buffer {
  const dataBytes = 160;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24); // sample rate
  buf.writeUInt32LE(8000, 28); // byte rate
  buf.writeUInt16LE(1, 32); // block align
  buf.writeUInt16LE(8, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const TINY_WAV = makeTinyWav();

async function waitForSync(page: import("@playwright/test").Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const status = document.getElementById("sync-status");
      const state = status?.dataset.state ?? "";
      return state === "saved" || state === "idle";
    },
    undefined,
    { timeout: 30000 },
  );
}

test.describe.configure({ mode: "serial" });

test("archives and resets to blank, views read-only backup, copies text, preserves media across reload, syncs another tab, and deletes", async ({
  page,
}) => {
  await installVirtualAuthenticator(page, { hasPrf: true });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto(BASE);
  await registerViaOnboarding(page);
  await expect(page.locator("#app")).toBeVisible({ timeout: 30000 });

  // 1. Empty sheet: "いまの1枚を保管して白紙にする" is disabled with clear reason.
  await page.locator("#more-button").click();
  const archiveBtnDisabled = page.getByRole("button", { name: /いまの1枚を保管して白紙にする/ });
  await expect(archiveBtnDisabled).toBeVisible();
  await expect(archiveBtnDisabled).toBeDisabled();
  await expect(archiveBtnDisabled).toContainText("空のシートは保管できません");
  await page.locator("#dialog-close").click();

  // 2. Write text and attach an image + audio (SW Range stream), then wait for sync.
  const editor = page.locator("#editor-host .ProseMirror");
  await editor.click();
  await page.keyboard.type("最初のバックアップ本文\n二行目のメモ");
  await page.locator("#file-input").setInputFiles([
    { name: "sample.png", mimeType: "image/png", buffer: TINY_PNG },
    { name: "tone.wav", mimeType: "audio/wav", buffer: TINY_WAV },
  ]);
  await expect(page.locator("#editor-host .txt-media img")).toBeVisible({ timeout: 20000 });
  await expect(page.locator("#editor-host .txt-media audio")).toBeVisible({ timeout: 20000 });
  await expect(page.locator("#sync-status")).toHaveText(/同期済み|保存中/, { timeout: 20000 });
  await waitForSync(page);
  await page.waitForTimeout(800);

  // 3. Open a second clean tab in the same browser context so we verify sync_epoch convergence.
  const tabB = await page.context().newPage();
  await tabB.goto(BASE);
  await expect(tabB.locator("#app")).toBeVisible({ timeout: 30000 });
  await expect(tabB.locator("#editor-host .ProseMirror")).toContainText("最初のバックアップ本文", {
    timeout: 20000,
  });

  // 4. Archive & reset from Tab A.
  await page.locator("#more-button").click();
  const archiveBtn = page.getByRole("button", { name: /いまの1枚を保管して白紙にする/ });
  await expect(archiveBtn).toBeEnabled();
  await archiveBtn.click();

  await expect(page.getByText("いまの1枚を保管して白紙にしますか")).toBeVisible();
  // Wait out the 400ms dialog input guard before confirming.
  await page.waitForTimeout(450);
  await page.getByRole("button", { name: "保管して白紙にする" }).click();

  // Tab A is now blank and Undo must NOT restore archived text.
  await expect(page.locator("#empty-hint")).toBeVisible({ timeout: 20000 });
  expect((await editor.textContent()) ?? "").toBe("");
  await editor.click();
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Meta+z");
  expect((await editor.textContent()) ?? "").toBe("");

  // Tab B automatically follows the blank reset via BroadcastChannel / sync_epoch and clears Undo.
  await expect(tabB.locator("#empty-hint")).toBeVisible({ timeout: 20000 });
  expect((await tabB.locator("#editor-host .ProseMirror").textContent()) ?? "").toBe("");
  await tabB.close();

  // 5. Reload Tab A and inspect the archived backup + its attached media!
  await page.reload();
  consoleErrors.length = 0; // Reset pre-save media 404 noise from before reload.
  await expect(page.locator("#app")).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#empty-hint")).toBeVisible({ timeout: 20000 });

  await page.locator("#more-button").click();
  await expect(page.getByRole("button", { name: "過去のバックアップ（1件）" })).toBeVisible();
  await page.getByRole("button", { name: "過去のバックアップ（1件）" }).click();

  // List view displays preview, char/media count, and storage usage.
  await expect(page.locator("#archives")).toBeVisible();
  const firstRow = page.locator(".archive-item").first();
  await expect(firstRow).toContainText("最初のバックアップ本文");
  await expect(firstRow).toContainText("添付 2件");
  await expect(page.locator("#archives-footer")).toContainText("使用容量:");

  // 6. Open detail view (read-only), verify non-editable, image & SW Range audio decrypted, and copy all works.
  await firstRow.click();
  await expect(page.locator("#archives-title")).toHaveText("過去のバックアップ（読み取り専用）");
  const readonlySurface = page.locator(".archives-detail-surface .ProseMirror");
  await expect(readonlySurface).toContainText("最初のバックアップ本文", { timeout: 20000 });
  await expect(readonlySurface).toContainText("二行目のメモ");
  await expect(readonlySurface).toHaveAttribute("contenteditable", "false");
  await expect(readonlySurface).toHaveAttribute("aria-readonly", "true");

  // Typing while focused on read-only surface does not change its text.
  await readonlySurface.click();
  await page.keyboard.type("改ざんテスト");
  await expect(readonlySurface).not.toContainText("改ざんテスト");

  // Attached image inside the archive decrypts and renders with non-zero dimensions.
  const archiveImg = page.locator(".archives-detail-surface .txt-media img");
  await expect(archiveImg).toBeVisible({ timeout: 20000 });
  await expect
    .poll(async () => archiveImg.evaluate((el: HTMLImageElement) => el.naturalWidth), {
      timeout: 20000,
    })
    .toBeGreaterThan(0);

  // Attached audio inside the archive streams via Service Worker /_local/media/:id with Range 206!
  const archiveAudio = page.locator(".archives-detail-surface .txt-media audio");
  await expect(archiveAudio).toBeVisible({ timeout: 20000 });
  await expect
    .poll(async () => archiveAudio.getAttribute("src"), { timeout: 20000 })
    .toMatch(/^\/_local\/media\//);
  const swRange = await archiveAudio.evaluate(async (el: HTMLAudioElement) => {
    const res = await fetch(el.getAttribute("src")!, { headers: { range: "bytes=0-11" } });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      status: res.status,
      contentRange: res.headers.get("content-range"),
      magic: new TextDecoder().decode(bytes.subarray(0, 4)),
      wave: new TextDecoder().decode(bytes.subarray(8, 12)),
    };
  });
  expect(swRange.status).toBe(206);
  expect(swRange.contentRange).toBe(`bytes 0-11/${TINY_WAV.byteLength}`);
  expect(swRange.magic).toBe("RIFF");
  expect(swRange.wave).toBe("WAVE");

  // Copy all button copies plain text + spec §8 media placeholders (grant clipboard permissions first).
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "全文コピー" }).click();
  await expect(page.getByRole("button", { name: "コピーしました" })).toBeVisible();
  const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboardText).toContain("最初のバックアップ本文");
  expect(clipboardText).toContain("二行目のメモ");
  expect(clipboardText).toContain("[画像: sample.png]");
  expect(clipboardText).toContain("[音声: tone.wav]");

  // 7. Delete the archive from detail view -> confirm -> empty state shown.
  await page.getByRole("button", { name: "削除" }).click();
  await expect(page.getByText("このバックアップを削除しますか")).toBeVisible();
  await page.waitForTimeout(450);
  await page.getByRole("button", { name: "削除する" }).click();

  await expect(page.getByText("過去のバックアップはまだありません。")).toBeVisible({ timeout: 20000 });
  await page.locator("#archives-close").click();
  await expect(page.locator("#archives")).toBeHidden();

  const unexpectedErrors = consoleErrors.filter(
    (line) => !line.includes("favicon") && !/\b401\b/.test(line) && !line.includes("cloudflareinsights.com"),
  );
  expect(unexpectedErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("protects unsaved edits on another tab with 412 archive-reset conflict dialog", async ({ page }) => {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto(BASE);
  await registerViaOnboarding(page);
  await expect(page.locator("#app")).toBeVisible({ timeout: 30000 });

  const editorA = page.locator("#editor-host .ProseMirror");
  await editorA.click();
  await page.keyboard.type("共有していたシート");
  await waitForSync(page);
  await page.waitForTimeout(800);

  // Open Tab B with the same synced sheet, then pause Tab B's network fetches briefly while we edit locally.
  const tabB = await page.context().newPage();
  await tabB.goto(BASE);
  await expect(tabB.locator("#app")).toBeVisible({ timeout: 30000 });
  await expect(tabB.locator("#editor-host .ProseMirror")).toContainText("共有していたシート", {
    timeout: 20000,
  });

  // Intercept Tab B's GET/PUT briefly so Tab B holds unsaved edits against epoch 1 while Tab A resets to epoch 2.
  let holdTabB = true;
  await tabB.route("**/api/v1/document", async (route) => {
    if (holdTabB) {
      await route.abort("failed");
      return;
    }
    await route.continue();
  });

  await tabB.locator("#editor-host .ProseMirror").click();
  await tabB.keyboard.type("\nタブBの未保存メモ");
  await tabB.waitForTimeout(450);

  // Tab A archives and resets to blank (epoch 1 -> epoch 2).
  await page.locator("#more-button").click();
  await page.getByRole("button", { name: /いまの1枚を保管して白紙にする/ }).click();
  await page.waitForTimeout(450);
  await page.getByRole("button", { name: "保管して白紙にする" }).click();
  await expect(page.locator("#empty-hint")).toBeVisible({ timeout: 20000 });

  // Re-enable Tab B's network and trigger a save -> 412 detects sync_epoch increase!
  holdTabB = false;
  await tabB.locator("#editor-host .ProseMirror").click();
  await tabB.keyboard.type("！");

  await expect(tabB.getByText("別端末で保管して白紙に戻されました")).toBeVisible({ timeout: 20000 });
  await tabB.waitForTimeout(450);
  await tabB.getByRole("button", { name: "今の未保存内容を新しい白紙に書く" }).click();

  await waitForSync(tabB);
  await expect(page.locator("#editor-host .ProseMirror")).toContainText("タブBの未保存メモ！", {
    timeout: 20000,
  });
  await tabB.close();
});
