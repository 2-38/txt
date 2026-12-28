/**
 * The picture a video shows before it is played (spec §11.6).
 *
 * The clips are generated and hold plain colours: ORANGE is upright and
 * orange for a second, then blue; TALL is upright too, and higher than the
 * frame that stands in for it; LATE is black for 0.6 seconds, then green.
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { withKeyboard } from "./helpers/keyboard.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, closeTray, openMore, row, selectSheet, tray } from "./helpers/tray.ts";

const ORANGE = { name: "orange.webm", mimeType: "video/webm", buffer: Buffer.from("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", "base64") };
const LATE = { name: "late.webm", mimeType: "video/webm", buffer: Buffer.from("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", "base64") };
const TALL = { name: "tall.webm", mimeType: "video/webm", buffer: Buffer.from("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAWVEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEOTbuMU6uEHFO7a1OsggVs7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiECJAAAAAAAAFlSua8OuAQAAAAAAADrXgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgi7CCAWi6ggKAmoECElTDZ9Bzc81jwItjxYgAAAAAAAAAAWfImEWjh0VOQ09ERVJEh4tMYXZjIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuODAwMDAwMDAwAB9DtnVEA+eBAKNBx4EAAIAwNACdASpoAYACAEcIhYWIhYSIAgICdaoD+AP6Aga2pPcGgWSfa9ubJzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7JzeA/vKIf/8oPwjEG3/yhD/99UqNEgv/75sAo7SBAMgAkQUABRCwABgAGFgv9Bf6BgYL/QMACIAEB4c/W4vE0eDMVFEYc/W4vE0eDMVFEQAAo0HHgQGQgDA0AJ0BKmgBgAIARwiFhYiFhIgCAgJ1qgP4A/oCBrak9waBZJ9r25snOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnOHsnN4D+8oh//yg/CMQbf/KEP/31So0SC//vmwCjtIECWACRBQABEBAAGAAYWC/0F/oGBgv9AwAIgAQHhz9bi8TR4MxUURhz9bi8TR4MxUURAAAcU7trpLuPs4EAt4r3gQHxggFj8IEDu5GzggGQt4v3gQHxggFj8IICAw==", "base64") };
const BROKEN = { name: "broken.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(4096, 7) };

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const video = (page: Page) => page.locator("#editor-host video");

async function register(page: Page): Promise<void> {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeVisible({ timeout: 30_000 });
}

async function attach(page: Page, file: typeof ORANGE): Promise<void> {
  const saved = page.waitForResponse((response) =>
    /\/api\/v1\/(document|sheets\/[^/]+)$/.test(new URL(response.url()).pathname) &&
    response.request().method() === "PUT" && response.status() === 200);
  await page.locator("#file-input").setInputFiles(file);
  await saved;
}

interface Stills { asked: number; fail: number; held: Promise<void> | null; release: () => void }
declare global { interface Window { stills: Stills } }

/** Counts what is asked for pictures from here on, and lets a test fail it or hold it back. */
async function watchStills(page: Page, start: { fail?: number; held?: boolean } = {}): Promise<void> {
  await page.addInitScript(({ fail, held }) => {
    const stills: Stills = { asked: 0, fail, held: null, release: () => undefined };
    if (held) stills.held = new Promise((resolve) => { stills.release = resolve; });
    window.stills = stills;
    const real = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (!String(input).endsWith("?still")) return real(input, init);
      stills.asked += 1;
      await stills.held;
      init?.signal?.throwIfAborted();
      return stills.fail-- > 0 ? new Response("busy", { status: 503 }) : real(input, init);
    };
  }, { fail: start.fail ?? 0, held: start.held ?? false });
}

const posters = (page: Page) => video(page).evaluateAll((all) => all.map((node) => Boolean((node as HTMLVideoElement).poster)));

/** Colour of the middle of the picture the first video of `root` shows, or "". */
function picture(page: Page, root = "#editor-host"): Promise<string> {
  return page.evaluate(async (selector) => {
    const poster = document.querySelector<HTMLVideoElement>(`${selector} video`)?.poster;
    if (!poster) return "";
    const image = new Image();
    image.src = poster;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, image.naturalWidth / 2, image.naturalHeight / 2, 1, 1, 0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    const near = (a: number, wanted: number) => Math.abs(a - wanted) < 40;
    if (near(r!, 255) && near(g!, 128) && near(b!, 0)) return "orange";
    if (near(r!, 0) && near(g!, 192) && near(b!, 64)) return "green";
    return `rgb(${r}, ${g}, ${b})`;
  }, root);
}

function player(page: Page) {
  return video(page).evaluate((node: HTMLVideoElement) => ({
    preload: node.preload,
    source: /^\/_local\/media\/[0-9a-f-]+$/.test(node.getAttribute("src") ?? ""),
    loaded: node.readyState,
    position: node.currentTime,
    box: [node.offsetWidth, node.offsetHeight],
    // iOS 18 drops the poster at the tap, before it has a frame to show.
    underneath: getComputedStyle(node).backgroundImage === `url("${node.poster}")`,
  }));
}
const UNTOUCHED = { preload: "none", source: true, loaded: 0, position: 0, box: [90, 160], underneath: true };

test("spec: 動画は再生前に最初の絵を本来の縦横比で見せ、プレイヤー自体は読み込まない", async ({ page }) => {
  await register(page);
  await editor(page).fill("朝の川");
  await attach(page, ORANGE);
  // The file only becomes readable once the save that refers to it has landed.
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  expect(await player(page)).toEqual(UNTOUCHED);

  await page.reload();
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  expect(await player(page)).toEqual(UNTOUCHED);

  // Playing starts at the beginning, and typing neither restarts it nor
  // takes the picture again.
  const poster = await video(page).getAttribute("poster");
  await video(page).evaluate(async (node: HTMLVideoElement & { resets?: number }) => {
    node.muted = true;
    await node.play();
    node.resets = 0;
    for (const type of ["emptied", "abort", "loadstart"]) node.addEventListener(type, () => { node.resets! += 1; });
  });
  await expect.poll(() => video(page).evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(0.2);
  await editor(page).locator("p").first().click();
  await page.keyboard.type("を歩いた");
  await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "saved");
  expect(await video(page).evaluate((node: HTMLVideoElement & { resets?: number }) => ({
    resets: node.resets, moving: node.currentTime > 0.2, poster: node.getAttribute("poster"),
  }))).toEqual({ resets: 0, moving: true, poster });
});

test("spec: 黒から始まる動画は、少し先の絵を見せる", async ({ page }) => {
  await register(page);
  await attach(page, LATE);
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("green");
});

test("spec: 画面から遠い動画は読み込まず、変換中は編集面に触れない", async ({ page }) => {
  await register(page);
  await editor(page).fill(`${"行\n".repeat(120)}おわり`);
  await editor(page).press("ControlOrMeta+End");
  await attach(page, ORANGE);
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  await watchStills(page);
  await page.reload();
  await expect(editor(page)).toContainText("おわり");
  await page.waitForTimeout(1500);
  expect(await picture(page)).toBe("");
  expect(await page.evaluate(() => window.stills.asked)).toBe(0);
  // Not even an address: Safari's look for a Reader view would read from it.
  expect(await video(page).getAttribute("src")).toBeNull();

  // Brought near during a conversion, it waits for the conversion to end.
  const touched = await editor(page).evaluate(async (surface) => {
    const changes: string[] = [];
    const container = surface.querySelector(".txt-media")!;
    const observer = new MutationObserver((records) => changes.push(...records.map((r) => String(r.attributeName))));
    surface.dispatchEvent(new CompositionEvent("compositionstart", { data: "", bubbles: true }));
    observer.observe(container, { attributes: true, childList: true, subtree: true });
    container.scrollIntoView();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    observer.disconnect();
    surface.dispatchEvent(new CompositionEvent("compositionend", { data: "", bubbles: true }));
    return changes;
  });
  expect(touched).toEqual([]);
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
});

for (const [name, scroll] of [["過ぎた", 700], ["半ば過ぎた", 200]] as const) {
  test(`spec: 上に${name}動画が本来の大きさになっても、読んでいる行は動かない`, async ({ page }) => {
    await register(page);
    await attach(page, TALL);
    await editor(page).press("ControlOrMeta+End");
    await page.keyboard.insertText(`${"行\n".repeat(80)}おわり`);
    await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "saved");
    await watchStills(page, { held: true });
    await page.reload();
    const line = await editor(page).evaluate(async (surface, y) => {
      const top = () => surface.querySelector("p:last-of-type")!.getBoundingClientRect().top;
      const video = surface.querySelector("video")!;
      window.scrollTo(0, y);
      const before = { top: top(), height: video.offsetHeight, gone: video.getBoundingClientRect().top < 0 };
      window.stills.release();
      while (!video.poster) await new Promise((resolve) => setTimeout(resolve, 20));
      return { ...before, moved: Math.abs(top() - before.top), grew: video.offsetHeight > before.height };
    }, scroll);
    expect(line).toMatchObject({ gone: true, grew: true });
    expect(line.moved).toBeLessThan(1);
  });
}

test("spec: 書いている行は、上の動画が本来の大きさになっても見えたまま動かない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  await register(page);
  await editor(page).fill("朝の川");
  await attach(page, TALL);
  await editor(page).press("ControlOrMeta+End");
  await page.keyboard.insertText(`二行目\n${"本文\n".repeat(40)}`);
  await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "saved");
  await watchStills(page, { held: true });
  await page.reload();
  await editor(page).getByText("二行目").click({ position: { x: 40, y: 10 } });
  await page.keyboard.type("を書く");
  const caret = () => page.evaluate(() => {
    const { top, bottom } = getSelection()!.getRangeAt(0).getBoundingClientRect();
    return { top, seen: bottom < document.querySelector("#controls")!.getBoundingClientRect().top };
  });
  const before = await caret();
  await page.evaluate(() => window.stills.release());
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  const after = await caret();
  expect(after.seen).toBe(true);
  expect(Math.abs(after.top - before.top)).toBeLessThan(1);
  expect(await video(page).evaluate((node: HTMLVideoElement) => node.getBoundingClientRect().top)).toBeLessThan(0);
});

for (const place of ["見えている", "キーボードの後ろにある"] as const) {
  test(`spec: ソフトウェアキーボードを出して書いている、${place}行は、上の動画が本来の大きさになると、キーボードに乗ったバーの上に見える`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const keyboard = await withKeyboard(page);
    await register(page);
    await editor(page).fill("朝の川");
    await attach(page, TALL);
    await editor(page).press("ControlOrMeta+End");
    await page.keyboard.insertText(`二行目\n${"本文\n".repeat(12)}書く行\n${"本文\n".repeat(40)}`);
    await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "saved");
    await watchStills(page, { held: true });
    await page.reload();
    const written = place === "見えている" ? "二行目" : "書く行";
    await editor(page).getByText(written).click({ position: { x: 40, y: 10 } });
    await keyboard(336);
    await expect.poll(async () => (await page.locator("#controls").boundingBox())!.y).toBeLessThan(844 - 336);
    await page.keyboard.type("を書く");
    await page.evaluate(() => window.scrollTo(0, 0));
    /** How far the line being written stands above the bar. */
    const room = () => page.evaluate(() =>
      document.querySelector("#controls")!.getBoundingClientRect().top - getSelection()!.getRangeAt(0).getBoundingClientRect().bottom);
    if (place === "見えている") expect(await room()).toBeGreaterThan(8);
    else expect(await room()).toBeLessThan(0);
    const small = (await video(page).boundingBox())!.height;
    await page.evaluate(() => window.stills.release());
    await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
    expect((await video(page).boundingBox())!.height).toBeGreaterThan(small + 100);
    expect(await room()).toBeGreaterThan(8);
    expect(await room()).toBeLessThan(300);
  });
}

test("spec: 動画のあるシートへ戻ると、離れたときと同じ行が同じ高さにある", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  await register(page);
  await addSheet(page);
  await attach(page, TALL);
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  await editor(page).press("ControlOrMeta+End");
  await page.keyboard.insertText(`川の記録\n${"行\n".repeat(60)}おわり`);
  await expect(page.locator("#sync-status")).toHaveAttribute("data-state", "saved");
  const place = () => editor(page).evaluate((surface) => ({
    line: Math.round(surface.querySelector("p:last-of-type")!.getBoundingClientRect().top),
    video: surface.querySelector("video")!.offsetHeight,
  }));
  await page.evaluate(() => window.scrollTo(0, 420)); // the film is partly out of sight
  const before = await place();
  await selectSheet(page, "メイン");
  await selectSheet(page, "川の記録");
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  expect(await place()).toEqual(before);
});

test("spec: 保存が遅いあいだに続けて添付した動画も、すべて絵を見せる", async ({ page }) => {
  await register(page);
  await page.route("**/api/v1/document", async (route) => {
    if (route.request().method() === "PUT") await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  for (let count = 1; count <= 3; count++) {
    await page.locator("#file-input").setInputFiles({ ...ORANGE, name: `${count}.webm` });
    await page.waitForTimeout(350);
  }
  await expect.poll(() => posters(page), { timeout: 30_000 }).toEqual([true, true, true]);
});

test("spec: 一度読めなかった動画も、何もしなくても絵を見せる", async ({ page }) => {
  await register(page);
  await attach(page, ORANGE);
  await watchStills(page, { fail: 2 });
  await page.reload();
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  expect(await page.evaluate(() => window.stills.asked)).toBeGreaterThan(2);
});

test("spec: 動画の再生中は他の動画の絵を取りに行かず、止めると続ける", async ({ page }) => {
  await register(page);
  await attach(page, ORANGE);
  await attach(page, TALL);
  await watchStills(page, { held: true });
  await page.reload();
  await expect.poll(() => page.evaluate(() => window.stills.asked)).toBe(1);
  await video(page).first().evaluate(async (node: HTMLVideoElement) => {
    node.muted = true;
    await node.play();
    window.stills.release();
  });
  await page.waitForTimeout(1500);
  expect(await posters(page)).toEqual([false, false]);
  expect(await page.evaluate(() => window.stills.asked)).toBe(1);
  await video(page).first().evaluate((node: HTMLVideoElement) => node.pause());
  // The first shows its own film by now and needs no picture.
  await expect.poll(() => posters(page), { timeout: 30_000 }).toEqual([false, true]);
});

test("spec: 再生のために動画へ触れても、本文にフォーカスを移さずキーボードを出さない", async ({ page }) => {
  await register(page);
  await editor(page).fill("朝の川");
  await attach(page, ORANGE);
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  // Safari gives the focus of a tap on a player to the text around it; Chromium
  // does not, so what Safari does is done by hand here.
  const tapThrough = (selector: string) => page.evaluate((target) => {
    document.querySelector(target)!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    document.querySelector<HTMLElement>("#editor-host .ProseMirror")!.focus();
  }, selector);
  await tapThrough("#editor-host video");
  await expect(editor(page)).not.toBeFocused();
  await tapThrough("#editor-host .ProseMirror p");
  await expect(editor(page)).toBeFocused();
  // Someone who is writing keeps the caret and the keyboard.
  await tapThrough("#editor-host video");
  await expect(editor(page)).toBeFocused();
});

test("spec: 全画面では、絵を画面いっぱいに引き伸ばさない", async ({ page }) => {
  await register(page);
  await attach(page, ORANGE);
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  await page.evaluate(() => document.addEventListener("click", () => {
    void document.querySelector<HTMLVideoElement>("#editor-host video")!.requestFullscreen();
  }, { once: true, capture: true }));
  await page.mouse.click(5, 5);
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.tagName)).toBe("VIDEO");
  expect(await video(page).evaluate((node) => {
    const { backgroundImage, backgroundColor, borderTopLeftRadius } = getComputedStyle(node);
    return { backgroundImage, backgroundColor, borderTopLeftRadius };
  })).toEqual({ backgroundImage: "none", backgroundColor: "rgba(0, 0, 0, 0)", borderTopLeftRadius: "0px" });
});

test("spec: 回線がないあいだに再生できなかった動画は、回線が戻れば再生できる", async ({ page, context }) => {
  await register(page);
  await attach(page, ORANGE);
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  await context.setOffline(true);
  const play = () => video(page).evaluate((node: HTMLVideoElement) => {
    node.muted = true;
    return node.play().then(() => "playing", (error: Error) => error.name);
  });
  expect(await play()).toBe("NotSupportedError");
  await context.setOffline(false);
  await expect.poll(() => video(page).evaluate((node: HTMLVideoElement) => node.error)).toBeNull();
  expect(await play()).toBe("playing");
});

test("spec: 再起動したService Workerからも絵を得て、ロックで絵を消す", async ({ page }) => {
  await register(page);
  await editor(page).fill(`${"行\n".repeat(120)}おわり`);
  await editor(page).press("ControlOrMeta+End");
  await attach(page, ORANGE);
  await page.reload();
  await expect(editor(page)).toContainText("おわり");
  await page.waitForTimeout(1500);
  // What a restart leaves behind: this page, and a worker without its keys.
  await page.evaluate(() => navigator.serviceWorker.controller!.postMessage({ type: "txt-lock" }));
  await video(page).scrollIntoViewIfNeeded();
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");

  const poster = await video(page).evaluate((node: HTMLVideoElement) => node.poster);
  await openMore(page);
  await row(page, "今すぐロック").click();
  await expect(page.locator("#gate")).toBeVisible();
  expect(await video(page).count()).toBe(0);
  expect(await page.evaluate((url) => new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve("still there");
    image.onerror = () => resolve("gone");
    image.src = url;
  }), poster)).toBe("gone");
  await page.getByRole("button", { name: "パスキーで開く" }).click();
  await video(page).scrollIntoViewIfNeeded();
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
});

test("spec: 絵を出せない動画は、本文幅の静かな枠で示す", async ({ page }) => {
  await register(page);
  await attach(page, BROKEN);
  await page.waitForTimeout(1500);
  expect(await picture(page)).toBe("");
  const frame = await video(page).evaluate((node: HTMLVideoElement) => {
    const probe = document.createElement("div");
    probe.style.color = "var(--tint)";
    document.body.append(probe);
    const tint = getComputedStyle(probe).color;
    probe.remove();
    const column = node.parentElement!.clientWidth;
    return {
      tinted: getComputedStyle(node).backgroundColor === tint,
      wide: node.offsetWidth === column,
      ratio: Math.round((node.offsetWidth / node.offsetHeight) * 100) / 100,
    };
  });
  expect(frame).toEqual({ tinted: true, wide: true, ratio: 1.78 });
});

test("spec: 追加シートの共有ページと過去のバックアップでも最初の絵を見せる", async ({ page, browser }) => {
  await register(page);
  await editor(page).fill("保管する一枚");
  await attach(page, ORANGE);
  await openMore(page);
  await row(page, "いまの1枚を保管して白紙にする").click();
  await tray(page).getByRole("button", { name: "保管して白紙にする", exact: true }).click();
  await expect(editor(page)).toHaveText("");
  await openMore(page);
  await row(page, "過去のバックアップ").click();
  await page.locator(".archive-item").first().click();
  await expect.poll(() => picture(page, "#archives"), { timeout: 30_000 }).toBe("orange");
  await page.locator("#archives-back").click();
  await page.locator("#archives-close").click();

  await addSheet(page);
  await attach(page, ORANGE);
  await expect.poll(() => picture(page), { timeout: 30_000 }).toBe("orange");
  for (const mode of ["閲覧用", "共同編集用"]) {
    await openMore(page);
    await row(page, "このシートを共有").click();
    await row(page, `${mode}リンクを作成`).click();
    const url = await tray(page).getByRole("textbox", { name: "共有リンク" }).inputValue();
    await closeTray(page);
    const reader = await browser.newContext({ locale: "ja-JP" });
    try {
      const view = await reader.newPage();
      await view.goto(url);
      await expect.poll(() => picture(view), { timeout: 30_000 }).toBe("orange");
    } finally {
      await reader.close();
    }
  }
});
