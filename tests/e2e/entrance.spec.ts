/**
 * The entrance (spec §4.2, §4.6, §6.4, §10.4): the cloth that hangs in front of
 * the page, and what happens to people and to their text when they go through it.
 *
 * The cloth lifts away when the sheet opens and falls back when it is locked.
 * Neither may hold back typing, and no word on it may move or change without
 * a reason.
 */

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { createSheetLink } from "../../packages/protocol/src/sheet-link.ts";
import { installVirtualAuthenticator, listCredentials } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, openAccount, openMore, openSheets, row } from "./helpers/tray.ts";

const PHONE = { width: 390, height: 844 };
const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const gateButton = (page: Page, name: string) => page.locator("#gate-actions").getByRole("button", { name });
const status = (page: Page) => page.locator("#gate-footnote");
const barColors = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map((meta) => meta.content));

async function register(page: Page): Promise<void> {
  await installVirtualAuthenticator(page, { hasPrf: true });
  await page.goto("/");
  await registerViaOnboarding(page);
  await expect(editor(page)).toBeFocused({ timeout: 30000 });
}

/** Chooses a row of 「…」, or of the step 「パスキーとアカウント」 behind it. */
async function choose(page: Page, label: string): Promise<void> {
  await (["ログアウト", "パスキーを追加", "アカウントを削除"].includes(label) ? openAccount : openMore)(page);
  await row(page, label).click();
}

async function write(page: Page, text: string): Promise<void> {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(text);
}

const synced = (page: Page) => page.waitForFunction(() =>
  ["saved", "idle"].includes(document.getElementById("sync-status")?.dataset.state ?? ""));

/** What the browser reports when the person closes its passkey dialog, and other refusals. */
const refusePasskeys = (page: Page, method: "create" | "get", name: string) => page.evaluate(([call, kind]) => {
  navigator.credentials[call as "get"] = () =>
    Promise.reject(new DOMException("The user attempted to register an authenticator", kind));
}, [method, name] as const);

/** The same, but the dialog stays open until the returned function closes it. */
async function refusePasskeysLater(page: Page, method: "create" | "get", name: string): Promise<() => Promise<void>> {
  await page.evaluate(([call, kind]) => {
    navigator.credentials[call as "get"] = () => new Promise((_, reject) => {
      (window as unknown as { closeDialog: () => void }).closeDialog = () => reject(new DOMException("The user closed it", kind));
    });
  }, [method, name] as const);
  return async () => {
    await page.waitForFunction(() => "closeDialog" in window);
    await page.evaluate(() => (window as unknown as { closeDialog: () => void }).closeDialog());
  };
}

test.describe("the cloth", () => {
  test("typing works from the first moment of the lift, and locking lets the cloth fall back", async ({ page }) => {
    await page.setViewportSize(PHONE);
    await register(page);
    await choose(page, "今すぐロック");
    await expect(page.locator("#gate")).toHaveClass(/is-falling/);
    // The button answers while the cloth is still settling.
    await gateButton(page, "パスキーで開く").click();
    await page.waitForFunction(() => document.getElementById("gate")!.classList.contains("is-leaving"));
    const during = await page.evaluate(() => ({
      focused: document.activeElement?.closest("#editor-host") !== null,
      onTop: document.elementFromPoint(195, 200)?.closest("#editor-host") !== null,
      moving: document.querySelector("#gate > .hanging")!.getAnimations().length,
    }));
    expect(during).toEqual({ focused: true, onTop: true, moving: 1 });
    await page.keyboard.insertText("布の下から書く");
    await expect(editor(page)).toHaveText("布の下から書く");
    await expect(page.locator("#gate")).toBeHidden();
  });

  test("the first line can be read 0.2 s after the lift has begun", async ({ page }) => {
    for (const size of [PHONE, { width: 1280, height: 800 }]) {
      await page.setViewportSize(size);
      if (size === PHONE) await register(page);
      await choose(page, "今すぐロック");
      await page.evaluate(() => {
        const gate = document.getElementById("gate")!;
        const hem = new Promise<number>((resolve) => new MutationObserver((_, observer) => {
          if (!gate.classList.contains("is-leaving")) return;
          observer.disconnect();
          const moves = gate.getAnimations({ subtree: true });
          for (const move of moves) { move.pause(); move.currentTime = 200; }
          const strips = [...gate.querySelectorAll(".hanging .cloth i")];
          resolve(Math.max(...strips.map((strip) => strip.getBoundingClientRect().bottom)));
          for (const move of moves) move.play();
        }).observe(gate, { attributes: true }));
        Object.assign(window, { hem });
      });
      await gateButton(page, "パスキーで開く").click();
      const hem = await page.evaluate(() => (window as unknown as { hem: Promise<number> }).hem);
      const line = await editor(page).evaluate((node) => node.getBoundingClientRect().top);
      expect(hem).toBeLessThanOrEqual(line);
      await expect(page.locator("#gate")).toBeHidden();
    }
  });

  test("the locked cloth hangs with its first word in sight, wherever it was scrolled before", async ({ page }) => {
    await page.setViewportSize({ width: 667, height: 331 });
    await register(page);
    await choose(page, "今すぐロック");
    await page.locator("#gate-details summary").click();
    await page.locator("#gate").evaluate((gate) => {
      gate.scrollTop = gate.scrollHeight;
      gate.querySelector<HTMLButtonElement>("#gate-actions button")!.click(); // without scrolling back to it
    });
    await expect(page.locator("#gate")).toBeHidden();
    await choose(page, "今すぐロック");
    await expect(page.locator("#gate-title")).toBeVisible();
    expect(await page.locator("#gate").evaluate((gate) => gate.scrollTop)).toBe(0);
  });

  test("a return visit shows the cloth, never the words for new people", async ({ page }) => {
    await register(page);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await page.route("**/api/v1/session", async (route) => { await held; await route.continue(); });
    await page.goto("/");
    await expect(page.locator(".wordmark")).toBeVisible();
    await expect(page.locator("#gate-title")).toBeHidden();
    await expect(page.locator("#gate-body")).toBeHidden();
    answer();
    await expect(editor(page)).toBeFocused();
    await expect(page.locator("#gate")).toBeHidden();
  });

  test("waiting for the passkey moves and changes no word on the cloth", async ({ page }) => {
    await page.setViewportSize(PHONE);
    await register(page);
    await choose(page, "今すぐロック");
    const cloth = () => page.evaluate(() => ["gate-title", "gate-body", "gate-actions", "gate-details"].map((id) => {
      const node = document.getElementById(id)!;
      const box = node.getBoundingClientRect();
      return [Math.round(box.top), Math.round(box.height), node.textContent];
    }));
    await page.waitForTimeout(900);
    const before = await cloth();
    await page.evaluate(() => { navigator.credentials.get = () => new Promise(() => undefined); });
    await gateButton(page, "パスキーで開く").click();
    await expect(status(page)).toHaveText("パスキーを確認しています……");
    expect(await cloth()).toEqual(before);
    // A second tap cannot start a second ceremony.
    for (const id of ["#gate-actions", "#gate-details"]) await expect(page.locator(id)).toHaveJSProperty("inert", true);
  });

  test("the locked cloth says each thing once", async ({ page }) => {
    await register(page);
    await choose(page, "今すぐロック");
    await expect(page.locator("#gate-title")).toHaveText("ロックしました。");
    await expect(page.locator("#gate-title")).toBeFocused();
    await expect(page.locator("#toast")).toBeHidden();
    await expect(page.locator("#gate").getByText("復旧キーで開く")).toHaveCount(1);
    await expect(page.locator("#gate").getByText("パスキーで開く")).toHaveCount(1);
  });

  test("everything on the cloth can be reached at 320 px, in landscape and with large text", async ({ page }) => {
    for (const [size, zoom] of [[{ width: 320, height: 568 }, 1], [{ width: 844, height: 390 }, 1], [PHONE, 2]] as const) {
      await page.setViewportSize(size);
      await page.goto("/");
      await gateButton(page, "はじめて使う").waitFor();
      if (zoom > 1) {
        await page.evaluate((by) => {
          const nodes = [...document.querySelectorAll<HTMLElement>("#gate .gate-card *")];
          const sizes = nodes.map((node) => parseFloat(getComputedStyle(node).fontSize) * by);
          nodes.forEach((node, index) => { node.style.fontSize = `${sizes[index]}px`; });
        }, zoom);
      }
      await page.locator("#gate-details summary").click();
      const submit = page.locator("#recovery-submit");
      await submit.scrollIntoViewIfNeeded();
      await expect(submit).toBeInViewport();
      const measured = await page.evaluate(() => {
        const gate = document.getElementById("gate")!;
        const hem = document.querySelector("#gate > .hanging")!.getBoundingClientRect().bottom;
        const last = document.getElementById("gate-footnote")!.getBoundingClientRect().bottom;
        return { sideways: gate.scrollWidth > gate.clientWidth, belowTheHem: last > hem - 34 };
      });
      expect(measured).toEqual({ sideways: false, belowTheHem: false });
    }
  });

  test("the browser's own bar has the colour of the cloth while it hangs, and of the paper afterwards", async ({ page }) => {
    await register(page);
    await expect(page.locator("#gate")).toBeHidden();
    expect(await barColors(page)).toEqual(["#ffffff", "#0b0b0c"]);
    await choose(page, "今すぐロック");
    await expect(page.locator("#gate")).toBeVisible();
    expect(await barColors(page)).toEqual(["#ff5f0f", "#ff5f0f"]);
    // Until the cloth has landed: a reload in the very instant of the lock can
    // overtake the removal of the key that this device keeps.
    await page.locator("#gate > .hanging").evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)));
    await page.reload();
    await gateButton(page, "パスキーで開く").waitFor();
    expect(await barColors(page)).toEqual(["#ff5f0f", "#ff5f0f"]);
  });

  test("Safari, which reads that colour off the upper edge of the page, finds the cloth there as long as it hangs", async ({ page }) => {
    // What it takes is a real box that is fixed to the edge and has a plain colour.
    const edge = (layer: string) => page.locator(`${layer} > .cloth-top`).evaluate((node) => {
      const { top, left, right } = node.getBoundingClientRect();
      const { position, backgroundColor } = getComputedStyle(node);
      return { top, left, right: innerWidth - right, position, backgroundColor };
    });
    const cloth = { top: 0, left: 0, right: 0, position: "fixed", backgroundColor: "rgb(255, 95, 15)" };
    await register(page);
    await choose(page, "使い方");
    expect(await edge("#intro")).toEqual(cloth);
    await page.keyboard.press("Escape");
    await expect(page.locator("#intro")).toBeHidden();
    await choose(page, "今すぐロック");
    expect(await edge("#gate")).toEqual(cloth);
    // It does not stay behind when the cloth lifts.
    await page.locator("#gate").evaluate((gate) => gate.classList.add("is-leaving"));
    await expect(page.locator("#gate > .cloth-top")).toBeHidden();
  });

  test("the hem is in sight even when the browser takes `svh` for more than the page has", async ({ page }) => {
    // Safari 27 has been seen to count the space under its own bar as well.
    await page.setViewportSize({ width: 402, height: 874 });
    await register(page);
    await choose(page, "使い方");
    for (const layer of ["#intro", "#gate"]) {
      if (layer === "#gate") {
        await page.keyboard.press("Escape");
        await expect(page.locator("#intro")).toBeHidden();
        await choose(page, "今すぐロック");
      }
      const left = await page.locator(layer).evaluate((node) => {
        node.style.bottom = "160px";
        const sheet = node.querySelector<HTMLElement>(".hanging")!;
        return node.clientHeight - sheet.offsetHeight;
      });
      expect(left, layer).toBeGreaterThan(40);
    }
  });

  test("「使い方」 hangs in front of the page and lifts away again", async ({ page }) => {
    await register(page);
    await write(page, "残る本文");
    await choose(page, "使い方");
    const intro = page.locator("#intro");
    await expect(intro).toHaveClass(/is-falling/);
    await page.keyboard.press("Escape");
    await page.keyboard.insertText("と続き");
    await expect(editor(page)).toHaveText("残る本文と続き");
    await expect(intro).toBeHidden();
  });

  test("the pictures of the cloth are hashed files of this origin that may be cached for good", async ({ page }) => {
    const pictures: Array<{ url: string; status: number; cache: string }> = [];
    page.on("response", (response) => {
      if (response.url().includes("cloth-")) {
        pictures.push({ url: response.url(), status: response.status(), cache: response.headers()["cache-control"] ?? "" });
      }
    });
    await page.goto("/", { waitUntil: "networkidle" });
    expect(pictures).toHaveLength(1); // the one for this shape of screen
    expect(pictures[0]!.status).toBe(200);
    expect(new URL(pictures[0]!.url).pathname).toMatch(/^\/assets\/cloth-wide\.[A-Z0-9]+\.webp$/);
    expect(pictures[0]!.cache).toContain("immutable");
  });
});

test.describe("who stands in front of it", () => {
  test("someone who has opened a sheet here is asked for the passkey first, until the account is gone", async ({ page }) => {
    await register(page);
    await page.context().clearCookies();
    await page.reload();
    await expect(page.locator("#gate-actions button").first()).toHaveText("パスキーで開く");
    await expect(gateButton(page, "はじめて使う")).toBeVisible();
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toBeFocused();

    await choose(page, "アカウントを削除");
    await page.getByRole("button", { name: "削除する" }).click();
    await expect(page.locator("#gate-actions button").first()).toHaveText("はじめて使う");
  });

  test("a cancelled passkey is tried again, for new people and for others", async ({ page }) => {
    await installVirtualAuthenticator(page, { hasPrf: true });
    await page.goto("/");
    await refusePasskeys(page, "create", "NotAllowedError");
    await gateButton(page, "はじめて使う").click();
    await page.getByRole("button", { name: "スキップ" }).click();
    await page.getByRole("button", { name: "パスキーを作成" }).click();
    await expect(page.locator("#gate-title")).toHaveText("うまくいきませんでした");
    await expect(page.locator("#gate-title")).toBeFocused();
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
    // 「もう一度試す」 makes the passkey: there is none yet that could open anything.
    const closeDialog = await refusePasskeysLater(page, "create", "NotAllowedError");
    await gateButton(page, "もう一度試す").click();
    await expect(status(page)).toHaveText("パスキーを作成しています……");
    await closeDialog();
    await expect(status(page)).toHaveText("");
    await expect(page.locator("#gate-title")).toHaveText("うまくいきませんでした");

    await refusePasskeys(page, "get", "NotAllowedError");
    await gateButton(page, "パスキーで開く").click();
    await expect(page.locator("#gate-body")).toHaveText("パスキーの操作が取り消されました。");
    // New people are shown the recovery-key slide before a passkey is made.
    await gateButton(page, "はじめて使う").click();
    await expect(page.locator("#intro")).toBeVisible();
  });

  test("a note that waits to be imported stays in sight while signing in", async ({ page, baseURL }) => {
    await page.goto(await createSheetLink(baseURL!, "週末の作業メモ"));
    await expect(page.locator("#link-text")).toHaveText("週末の作業メモ");
    await expect(page.locator("#gate")).toBeHidden();
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await page.route("**/api/v1/session", async (route) => { await held; await route.continue(); });
    await page.locator("#link-import").click();
    await expect(page.locator("#link-text")).toHaveText("週末の作業メモ"); // no blank page meanwhile
    answer();
    await expect(page.locator("#gate-title")).toHaveText("追加シートとして取り込む");
    await expect(page.locator("#link-preview")).toBeHidden();
    await expect(gateButton(page, "はじめて使う")).toBeVisible();
  });

  test("the first page does not wait for the Service Worker", async ({ page }) => {
    await page.addInitScript(() => {
      ServiceWorkerContainer.prototype.register = () => new Promise(() => undefined);
    });
    await installVirtualAuthenticator(page, { hasPrf: true });
    await page.goto("/");
    await registerViaOnboarding(page);
    await expect(editor(page)).toBeFocused({ timeout: 4000 });
  });
});

test.describe("a file of the app that does not come", () => {
  const WORKER = "**/assets/crypto-worker.*";
  const NOT_THERE = "読み込めませんでした。通信を確認してください。データは変更していません。";

  /** The editor is asked for by the running app; the other chunk is a part of its beginning. */
  const editorFile = async (page: Page): Promise<string> => {
    const html = await (await page.request.get("/")).text();
    const app = await (await page.request.get(`/${/assets\/app\.[A-Z0-9]+\.js/.exec(html)![0]}`)).text();
    return `**/assets/${/import\("\.\/(chunk\.[A-Z0-9]+\.js)"\)/.exec(app)![1]}`;
  };

  for (const file of ["the crypto worker", "the editor"]) {
    for (const how of ["a release has replaced it", "the line has got stuck"]) {
      test(`spec: ${file}, ${how}: the gate says so, and trying again opens the sheet without the passkey`, async ({ page }) => {
        await register(page);
        await write(page, "残る本文");
        await synced(page);
        const url = file === "the editor" ? await editorFile(page) : WORKER;
        await page.route(url, (route) => how === "the line has got stuck" ? undefined : route.fulfill({ status: 404 }));
        await page.reload();
        await expect(page.locator("#gate-title")).toHaveText("開けませんでした", { timeout: 14_000 });
        await expect(page.locator("#gate-body")).toHaveText(NOT_THERE);
        await expect(page.locator("#gate-actions button")).toHaveText(["もう一度試す"]);
        // Still without that file: the same words, and not another way in that cannot work either.
        if (how === "a release has replaced it") {
          await gateButton(page, "もう一度試す").click();
          await page.waitForEvent("load");
          await expect(page.locator("#gate-body")).toHaveText(NOT_THERE);
        }
        await page.unroute(url);
        // For the page after the reload, which is the one that must not ask.
        await page.addInitScript(() => {
          navigator.credentials.get = () => {
            sessionStorage.setItem("test-asked", "1");
            return Promise.reject(new Error("not needed"));
          };
        });
        await gateButton(page, "もう一度試す").click();
        await expect(editor(page)).toHaveText("残る本文");
        await expect(page.locator("#gate")).toBeHidden();
        expect(await page.evaluate(() => sessionStorage.getItem("test-asked"))).toBeNull();
      });
    }
  }

  test("spec: it is said to a new person as well, after the recovery key", async ({ page }) => {
    await installVirtualAuthenticator(page, { hasPrf: true });
    await page.route(WORKER, (route) => route.fulfill({ status: 404 }));
    await page.goto("/");
    await registerViaOnboarding(page);
    await expect(page.locator("#gate-body")).toHaveText(NOT_THERE);
    await page.unroute(WORKER);
    await gateButton(page, "もう一度試す").click();
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toBeFocused();
  });

  test("spec: trying again without a connection leaves the gate where it is", async ({ page }) => {
    await register(page);
    await page.route(WORKER, (route) => route.abort());
    await page.reload();
    await expect(page.locator("#gate-body")).toHaveText(NOT_THERE);
    await page.context().setOffline(true);
    await gateButton(page, "もう一度試す").click();
    await expect(page.locator("#gate-body")).toHaveText(NOT_THERE);
    await expect(page.locator("#gate-actions")).toHaveJSProperty("inert", false);
    await page.unroute(WORKER);
    await page.context().setOffline(false);
    await gateButton(page, "もう一度試す").click();
    await expect(editor(page)).toBeFocused();
  });

  test("spec: a note that waits to be imported is not lost by trying again", async ({ page, baseURL }) => {
    await register(page);
    await page.route(WORKER, (route) => route.fulfill({ status: 404 }));
    await page.goto(await createSheetLink(baseURL!, "週末の作業メモ"));
    await page.locator("#link-import").click();
    await expect(page.locator("#gate-body")).toHaveText(NOT_THERE);
    await page.unroute(WORKER);
    await gateButton(page, "もう一度試す").click();
    await expect(page.locator("#link-text")).toHaveText("週末の作業メモ");
    await page.locator("#link-import").click();
    await expect(page.locator("#dialog")).toContainText("週末の作業メモ");
  });
});

test.describe("nothing written is lost at the door", () => {
  test("spec: ending the session keeps what could not be synced and offers it at the next sign-in", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    await page.route("**/api/v1/document", (route) =>
      route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.continue());
    await write(page, "・まだ届いていない行");
    await choose(page, "ログアウト");
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
    await page.unroute("**/api/v1/document");
    await gateButton(page, "パスキーで開く").click();
    await page.getByRole("button", { name: "採用する" }).click();
    await expect(editor(page)).toHaveText("同期できた行・まだ届いていない行");
  });

  test("ending the session sends the last line first", async ({ page }) => {
    await register(page);
    await write(page, "書いてすぐ終了する");
    await choose(page, "ログアウト");
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toHaveText("書いてすぐ終了する");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  });

  test("spec: a session is not ended while its text can be neither sent nor stored", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    await page.route("**/api/v1/document", (route) =>
      route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.continue());
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); };
    });
    await write(page, "・画面にしかない行");
    await choose(page, "ログアウト");
    await expect(page.locator("#toast")).toHaveText("操作を完了できませんでした。");
    await expect(page.locator("#gate")).toBeHidden();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(editor(page)).toHaveText("同期できた行・画面にしかない行");

    // With the server in reach again nothing holds the session any more.
    await page.unroute("**/api/v1/document");
    await choose(page, "ログアウト");
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toHaveText("同期できた行・画面にしかない行");
  });

  test("spec: logging out that is not confirmed protects this device, says so, and can be tried again", async ({ page }) => {
    const SESSION = "**/api/v1/session";
    const isLoggedIn = () => page.evaluate(async () => (await fetch("/api/v1/session")).status === 200);
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    await page.route("**/api/v1/document", (route) =>
      route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.continue());
    await write(page, "・まだ届いていない行");
    let how: "lost" | "broken" = "lost";
    await page.route(SESSION, (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      return how === "lost" ? route.abort("internetdisconnected") : route.fulfill({ status: 503, json: { error: { code: "DOWN", message: "down" } } });
    });
    await choose(page, "ログアウト");
    await expect(page.locator("#gate-title")).toHaveText("ログアウトを確認できませんでした。");
    await expect(editor(page)).toHaveText("");
    expect(await page.evaluate(() => (window as unknown as { __txtDebug: { state: { unlocked: unknown } } }).__txtDebug.state.unlocked)).toBeNull();
    expect(await isLoggedIn()).toBe(true);
    // Once more without an answer: it is still not taken for done.
    how = "broken";
    await gateButton(page, "もう一度ログアウト").click();
    await expect(status(page)).toHaveText("");
    await expect(page.locator("#gate-title")).toHaveText("ログアウトを確認できませんでした。");
    expect(await isLoggedIn()).toBe(true);

    await page.unroute(SESSION);
    await gateButton(page, "もう一度ログアウト").click();
    await expect(gateButton(page, "もう一度ログアウト")).toHaveCount(0);
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
    expect(await isLoggedIn()).toBe(false);
    await page.unroute("**/api/v1/document");
    await gateButton(page, "パスキーで開く").click();
    await page.getByRole("button", { name: "採用する" }).click();
    await expect(editor(page)).toHaveText("同期できた行・まだ届いていない行");
  });

  test("spec: the owner can go on instead of logging out again, and a session that is gone already is over", async ({ page }) => {
    await register(page);
    await write(page, "書いてすぐ終了する");
    await page.route("**/api/v1/session", (route) => route.request().method() === "DELETE" ? route.abort() : route.fallback());
    await choose(page, "ログアウト");
    await expect(gateButton(page, "もう一度ログアウト")).toBeVisible();
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toHaveText("書いてすぐ終了する");
    await page.unroute("**/api/v1/session");
    await page.evaluate(() => fetch("/api/v1/session", { method: "DELETE", headers: { "x-txt-request": "1" } }));
    await choose(page, "ログアウト");
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
    await expect(gateButton(page, "もう一度ログアウト")).toHaveCount(0);
  });

  /** The answer to a logout waits until it is let through, or fails. */
  async function holdLogout(page: Page): Promise<{ sent: Promise<unknown>; end: (how: "fail" | "arrive") => Promise<void> }> {
    let decide!: (how: "fail" | "arrive") => void;
    const decision = new Promise<"fail" | "arrive">((resolve) => { decide = resolve; });
    let ended!: () => void;
    const done = new Promise<void>((resolve) => { ended = resolve; });
    const sent = page.waitForRequest((request) => request.method() === "DELETE" && request.url().endsWith("/session"));
    await page.route("**/api/v1/session", async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      await (await decision === "fail" ? route.abort() : route.continue());
      ended();
    });
    return { sent, end: async (how) => { decide(how); await done; } };
  }
  const inDoubt = (page: Page) => expect(page.locator("#gate-title")).toHaveText("ログアウトを確認できませんでした。");

  test("spec: that a logout is not confirmed stays said when the passkey is cancelled or the recovery key is wrong", async ({ page }) => {
    await register(page);
    await write(page, "書いてすぐ終了する");
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await logout.end("fail");
    await inDoubt(page);
    await refusePasskeys(page, "get", "NotAllowedError");
    await gateButton(page, "パスキーで開く").click();
    await expect(status(page)).toHaveText(/./);
    await expect(page.locator("#gate")).not.toHaveClass(/is-waiting/);
    await inDoubt(page);
    await page.locator("#gate-details summary").click();
    await page.locator("#recovery-input").fill("not a recovery key");
    await page.locator("#recovery-submit").click();
    await expect(status(page)).toHaveAttribute("data-state", "error");
    await inDoubt(page);
    await page.unroute("**/api/v1/session");
    await gateButton(page, "もう一度ログアウト").click();
    await expect(gateButton(page, "もう一度ログアウト")).toHaveCount(0);
    expect(await page.evaluate(async () => (await fetch("/api/v1/session")).status)).toBe(401);
  });

  test("spec: a passkey that is just being asked for is not interrupted, and what is not confirmed is told when it is cancelled", async ({ page }) => {
    await register(page);
    await write(page, "書いてすぐ終了する");
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await choose(page, "今すぐロック");
    const cancel = await refusePasskeysLater(page, "get", "NotAllowedError");
    await gateButton(page, "パスキーで開く").click();
    await expect(status(page)).toHaveText("パスキーを確認しています……");
    await logout.end("fail");
    await page.waitForTimeout(500);
    await expect(status(page)).toHaveText("パスキーを確認しています……");
    await expect(page.locator("#gate-title")).toHaveText("ロックしました。");
    await cancel();
    await inDoubt(page);
    await expect(gateButton(page, "もう一度ログアウト")).toBeEnabled();
  });

  for (const how of ["fail", "arrive"] as const) {
    test(`spec: what is written while a logout is on its way is kept, a conversion included (${how})`, async ({ page }) => {
      await register(page);
      await write(page, "同期できた行");
      await synced(page);
      const logout = await holdLogout(page);
      await choose(page, "ログアウト");
      await logout.sent;
      await page.route("**/api/v1/document", (route) => route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.continue());
      await write(page, "・待つ間の行");
      const ime = await page.context().newCDPSession(page);
      await ime.send("Input.imeSetComposition", { text: "へんかん", selectionStart: 4, selectionEnd: 4 });
      await logout.end(how);
      await page.waitForTimeout(800);
      await expect(page.locator("#gate")).toBeHidden(); // not in the middle of a word
      await ime.send("Input.insertText", { text: "変換" });
      if (how === "fail") await inDoubt(page);
      await expect(gateButton(page, "パスキーで開く")).toBeVisible();
      await expect(editor(page)).toHaveCount(how === "fail" ? 1 : 0);
      await page.unroute("**/api/v1/document");
      await gateButton(page, "パスキーで開く").click();
      await page.getByRole("button", { name: "採用する" }).click();
      await expect(editor(page)).toHaveText("同期できた行・待つ間の行変換");
    });
  }

  test("spec: what is written while the last text is being stored does not keep a logged-out page open", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await write(page, "・待つ間の行");
    const ime = await page.context().newCDPSession(page);
    await ime.send("Input.imeSetComposition", { text: "へんかん", selectionStart: 4, selectionEnd: 4 });
    await logout.end("arrive");
    await page.waitForTimeout(500);
    // The next write to the device is overtaken by one more word.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...given) {
        IDBObjectStore.prototype.put = put;
        document.execCommand("insertText", false, "・保存中の行");
        return put.apply(this, given);
      };
    });
    await ime.send("Input.insertText", { text: "変換" });
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
    await gateButton(page, "パスキーで開く").click();
    await page.getByRole("button", { name: "採用する" }).click();
    await expect(editor(page)).toHaveText("同期できた行・待つ間の行変換・保存中の行");
  });

  /** Nothing written from now on reaches the server or fits on the device, until `makeRoom`. */
  async function keepNothing(page: Page): Promise<void> {
    await page.route("**/api/v1/document", (route) => route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.fallback());
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); };
      Object.assign(window, { makeRoom: () => { IDBObjectStore.prototype.put = put; } });
    });
  }
  const makeRoom = (page: Page) => page.evaluate(() => (window as unknown as { makeRoom: () => void }).makeRoom());
  const question = (page: Page) => page.locator("dialog[open]");
  const ON_SCREEN = "同期できた行・画面にしかない行";

  const ANSWERS = {
    lost: "ログアウトを確認できませんでした。",
    broken: "ログアウトを確認できませんでした。",
    silent: "ログアウトを確認できませんでした。",
    done: "ログアウトしましたが、このページは開いたままです",
  };
  for (const [how, title] of Object.entries(ANSWERS)) {
    test(`spec: text that is only on the screen stays there whatever comes of a logout, and is told (${how})`, async ({ page }) => {
      if (how === "silent") test.setTimeout(90_000);
      await register(page);
      await write(page, "同期できた行");
      await synced(page);
      let answer!: () => void;
      const held = new Promise<void>((resolve) => { answer = resolve; });
      const sent = page.waitForRequest((request) => request.method() === "DELETE" && request.url().endsWith("/session"));
      await page.route("**/api/v1/session", async (route) => {
        if (route.request().method() !== "DELETE") return route.fallback();
        await held;
        if (how === "lost") return route.abort("internetdisconnected");
        if (how === "broken") return route.fulfill({ status: 503, json: { error: { code: "DOWN", message: "down" } } });
        if (how === "done") return route.continue();
      });
      await choose(page, "ログアウト");
      await sent;
      await keepNothing(page);
      await write(page, "・画面にしかない行");
      answer();
      await expect(question(page)).toContainText(title, { timeout: 45_000 });
      await expect(question(page)).toContainText("この文は消えます");
      await expect(page.locator("#gate")).toBeHidden();
      await question(page).getByRole("button", { name: "ページに戻る" }).click();
      await expect(editor(page)).toHaveText(ON_SCREEN);

      // Room again: the same logout ends it, and the text is there at the next visit.
      await makeRoom(page);
      await page.unroute("**/api/v1/session");
      await choose(page, "ログアウト");
      await expect(gateButton(page, "パスキーで開く")).toBeVisible({ timeout: 10_000 });
      await expect(gateButton(page, "もう一度ログアウト")).toHaveCount(0);
      await page.unroute("**/api/v1/document");
      await gateButton(page, "パスキーで開く").click();
      await page.getByRole("button", { name: "採用する" }).click();
      await expect(editor(page)).toHaveText(ON_SCREEN);
    });
  }

  for (const isLocked of [false, true]) {
    test(`spec: a new recovery key whose answer comes after that of the logout is shown before the page goes (${isLocked ? "locked meanwhile" : "open"})`, async ({ page }) => {
      await register(page);
      await write(page, "同期できた行");
      await synced(page);
      const logout = await holdLogout(page);
      await choose(page, "ログアウト");
      await logout.sent;
      let answer!: () => void;
      const held = new Promise<void>((resolve) => { answer = resolve; });
      let done!: () => void;
      const changed = new Promise<void>((resolve) => { done = resolve; });
      // The server has replaced the key; only its answer is late.
      await page.route("**/api/v1/recovery", async (route) => {
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        done();
        await held;
        await route.fulfill({ response });
      });
      await openAccount(page);
      await row(page, "復旧キーを更新").click();
      await changed;
      if (isLocked) {
        await choose(page, "今すぐロック");
        await expect(page.locator("#gate-title")).toHaveText("ロックしました。");
      }
      await logout.end("arrive");
      await page.waitForTimeout(1500);
      answer();
      await expect(question(page)).toContainText("復旧キーを保存してください");
      await page.waitForTimeout(800);
      const key = await question(page).locator("pre").textContent();
      expect(key!.trim().length).toBeGreaterThan(20);
      const isReloaded = page.waitForEvent("load");
      await question(page).getByRole("button", { name: "保存しました" }).click();
      await isReloaded;
      await expect(gateButton(page, "パスキーで開く")).toBeVisible();
      await expect(editor(page)).toHaveCount(0);
    });
  }

  test("spec: trying a logout again at the entrance does not take a new recovery key away", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await keepNothing(page);
    await write(page, "・画面にしかない行");
    await logout.end("fail");
    await question(page).getByRole("button", { name: "ページに戻る" }).click();
    await makeRoom(page);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    let done!: () => void;
    const changed = new Promise<void>((resolve) => { done = resolve; });
    await page.route("**/api/v1/recovery", async (route) => {
      const response = await route.fetch();
      done();
      await held;
      await route.fulfill({ response });
    });
    await openAccount(page);
    await row(page, "復旧キーを更新").click();
    await changed;
    await choose(page, "今すぐロック");
    await inDoubt(page);
    await page.unroute("**/api/v1/session");
    await gateButton(page, "もう一度ログアウト").click();
    await page.waitForTimeout(1500);
    answer();
    await expect(question(page)).toContainText("復旧キーを保存してください");
    await page.waitForTimeout(800);
    await question(page).getByRole("button", { name: "保存しました" }).click();
    await expect(gateButton(page, "もう一度ログアウト")).toHaveCount(0);
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
  });

  test("spec: the answer to an old logout does not take the kept key of a visit that is just beginning", async ({ page }) => {
    const keptKeys = () => page.evaluate(() => new Promise<number>((resolve, reject) => {
      const open = indexedDB.open("txt-device");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const count = open.result.transaction("vault").objectStore("vault").count();
        count.onsuccess = () => { open.result.close(); resolve(count.result); };
      };
    }));
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await choose(page, "今すぐロック");
    await expect(page.locator("#gate-title")).toHaveText("ロックしました。");
    await expect.poll(keptKeys).toBe(0);
    // The new visit has kept its key, and waits for its drafts.
    await page.evaluate(() => {
      const { open } = IDBFactory.prototype;
      let go!: () => void;
      const held = new Promise<void>((resolve) => { go = resolve; });
      IDBFactory.prototype.open = function (name, version) {
        if (name !== "txt-drafts") return open.call(this, name, version);
        const late: { result?: IDBDatabase; onsuccess?: () => void } = {};
        void held.then(() => {
          const request = open.call(this, name, version);
          request.onsuccess = () => { late.result = request.result; late.onsuccess?.(); };
        });
        return late as unknown as IDBOpenDBRequest;
      };
      Object.assign(window, { letDrafts: go });
    });
    await gateButton(page, "パスキーで開く").click();
    await expect.poll(keptKeys).toBe(1);
    await logout.end("fail");
    await page.waitForTimeout(500);
    await page.evaluate(() => (window as unknown as { letDrafts: () => void }).letDrafts());
    await expect(editor(page)).toHaveText("同期できた行");
    expect(await keptKeys()).toBe(1);
  });

  test("spec: a list that is open does not keep a logged-out page open", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await openMore(page);
    await logout.end("arrive");
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
    await expect(editor(page)).toHaveCount(0);
  });

  test("spec: a list that is open makes room for the word that text is only on the screen", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await keepNothing(page);
    await write(page, "・画面にしかない行");
    await openMore(page);
    await logout.end("fail");
    await expect(question(page)).toContainText("ログアウトを確認できませんでした。");
    await question(page).getByRole("button", { name: "ページに戻る" }).click();
    await expect(editor(page)).toHaveText(ON_SCREEN);
  });

  for (const answer of ["ロックしない", "消してロックする"]) {
    test(`spec: a logout that fails leaves the question of a lock to its owner (${answer})`, async ({ page }) => {
      await register(page);
      await write(page, "同期できた行");
      await synced(page);
      const logout = await holdLogout(page);
      await choose(page, "ログアウト");
      await logout.sent;
      await keepNothing(page);
      await write(page, "・画面にしかない行");
      await choose(page, "今すぐロック");
      await expect(question(page)).toContainText("まだ保存できていない文があります", { timeout: 10_000 });
      await logout.end("fail");
      await page.waitForTimeout(800);
      await expect(question(page)).toContainText("まだ保存できていない文があります");
      await question(page).getByRole("button", { name: answer }).click();
      if (answer === "消してロックする") {
        await inDoubt(page);
        await expect(gateButton(page, "もう一度ログアウト")).toBeVisible();
        return;
      }
      await expect(question(page)).toContainText("ログアウトを確認できませんでした。");
      await question(page).getByRole("button", { name: "ページに戻る" }).click();
      await expect(editor(page)).toHaveText(ON_SCREEN);
      // Locked later on, the entrance still says so.
      await makeRoom(page);
      await choose(page, "今すぐロック");
      await inDoubt(page);
      await page.unroute("**/api/v1/document");
      await gateButton(page, "パスキーで開く").click();
      await page.getByRole("button", { name: "採用する" }).click();
      await expect(editor(page)).toHaveText(ON_SCREEN);
    });
  }

  test("spec: that a logout is not confirmed stays said on another sheet of the same visit, and ends with that visit", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await keepNothing(page);
    await write(page, "・画面にしかない行");
    await logout.end("fail");
    await question(page).getByRole("button", { name: "ページに戻る" }).click();
    await makeRoom(page);
    await page.unroute("**/api/v1/document");
    await addSheet(page);
    await expect(editor(page)).toHaveText("");
    await choose(page, "今すぐロック");
    await inDoubt(page);
    // A new visit has nothing to do with it.
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toHaveText(ON_SCREEN);
    await choose(page, "今すぐロック");
    await expect(page.locator("#gate-title")).toHaveText("ロックしました。");
    await expect(gateButton(page, "もう一度ログアウト")).toHaveCount(0);
  });

  test("spec: a page that is opened again before the logout was sent is not logged out", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    let isSent = false;
    page.on("request", (request) => { isSent ||= request.method() === "DELETE" && request.url().endsWith("/session"); });
    // The last line gets no answer, and the logout waits for it.
    await page.route("**/api/v1/document", (route) => route.request().method() === "PUT" ? undefined : route.fallback());
    await write(page, "・送っている途中の行");
    await choose(page, "ログアウト");
    await choose(page, "今すぐロック");
    await gateButton(page, "パスキーで開く").click();
    await page.getByRole("button", { name: "採用する" }).click();
    await page.waitForTimeout(5000);
    expect(isSent).toBe(false);
    await expect(page.locator("#gate")).toBeHidden();
    await expect(editor(page)).toHaveText("同期できた行・送っている途中の行");
    expect(await page.evaluate(async () => (await fetch("/api/v1/session")).status)).toBe(200);
  });

  test("spec: a logout that fails leaves the visit of another account alone", async ({ page, context }) => {
    await register(page);
    await write(page, "もう一人の本文");
    await synced(page);
    const { client, authenticatorId } = await installVirtualAuthenticator(page);
    const [other] = await listCredentials(client, authenticatorId);
    await context.clearCookies();
    await client.send("Storage.clearDataForOrigin", { origin: new URL(page.url()).origin, storageTypes: "indexeddb,local_storage" });
    await register(page);
    await write(page, "はじめの人の本文");
    await synced(page);
    const logout = await holdLogout(page);
    await choose(page, "ログアウト");
    await logout.sent;
    await choose(page, "今すぐロック");
    await expect(page.locator("#gate-title")).toHaveText("ロックしました。");
    await context.clearCookies();
    for (const { credentialId } of await listCredentials(client, authenticatorId)) {
      if (credentialId !== other!.credentialId) await client.send("WebAuthn.removeCredential", { authenticatorId, credentialId });
    }
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toHaveText("もう一人の本文");
    await logout.end("fail");
    await page.waitForTimeout(500);
    await expect(page.locator("#gate")).toBeHidden();
    await expect(editor(page)).toHaveText("もう一人の本文");
    expect(await page.evaluate(async () => (await fetch("/api/v1/session")).status)).toBe(200);
  });

  test("spec: a page that is locked while a logout is on its way still says that it was not confirmed, and one opened again stays open", async ({ page }) => {
    await register(page);
    await write(page, "書いてすぐ終了する");
    await synced(page);
    for (const isOpenedAgain of [false, true]) {
      let fail!: () => void;
      const held = new Promise<void>((resolve) => { fail = resolve; });
      let failed!: () => void;
      const done = new Promise<void>((resolve) => { failed = resolve; });
      const sent = page.waitForRequest((request) => request.method() === "DELETE" && request.url().endsWith("/session"));
      await page.route("**/api/v1/session", async (route) => {
        if (route.request().method() !== "DELETE") return route.fallback();
        await held;
        await route.abort();
        failed();
      });
      await choose(page, "ログアウト");
      await sent;
      await choose(page, "今すぐロック");
      await expect(page.locator("#gate-title")).toHaveText("ロックしました。");
      if (isOpenedAgain) {
        await gateButton(page, "パスキーで開く").click();
        await expect(editor(page)).toHaveText("書いてすぐ終了する");
      }
      fail();
      await done;
      if (isOpenedAgain) {
        await page.waitForTimeout(500);
        await expect(page.locator("#gate")).toBeHidden();
        await expect(editor(page)).toHaveText("書いてすぐ終了する");
      } else {
        await expect(page.locator("#gate-title")).toHaveText("ログアウトを確認できませんでした。");
        await gateButton(page, "パスキーで開く").click();
        await expect(editor(page)).toHaveText("書いてすぐ終了する");
      }
      await page.unroute("**/api/v1/session");
    }
  });

  test("spec: a lock asks before it takes away text that is nowhere else", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await synced(page);
    await page.route("**/api/v1/document", (route) =>
      route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.continue());
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); };
    });
    await write(page, "・画面にしかない行");
    const question = page.locator("dialog[open]");
    await choose(page, "今すぐロック");
    await expect(question).toContainText("まだ保存できていない文があります", { timeout: 10_000 });
    await question.getByRole("button", { name: "ロックしない" }).click();
    await expect(page.locator("#gate")).toBeHidden();
    await expect(editor(page)).toHaveText("同期できた行・画面にしかない行");

    await choose(page, "今すぐロック");
    await question.getByRole("button", { name: "消してロックする" }).click({ timeout: 10_000 });
    await expect(gateButton(page, "パスキーで開く")).toBeVisible();
    await expect(editor(page)).toHaveText("");
  });

  test("spec: closed while the last line is still being sent, an ended session does not open again by itself", async ({ page, context }) => {
    await register(page);
    await write(page, "届いた行");
    await synced(page);
    // The server never answers.
    await page.route("**/api/v1/document", (route) => route.request().method() === "PUT" ? undefined : route.continue());
    await write(page, "・送っている途中の行");
    await choose(page, "ログアウト");
    const keptKeys = () => page.evaluate(() => new Promise<number>((resolve, reject) => {
      const open = indexedDB.open("txt-device");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const count = open.result.transaction("vault").objectStore("vault").count();
        count.onsuccess = () => { open.result.close(); resolve(count.result); };
      };
    }));
    await expect.poll(keptKeys, { timeout: 2000 }).toBe(0);
    await page.close();

    const next = await context.newPage();
    await next.goto("/");
    await expect(gateButton(next, "パスキーで開く")).toBeVisible();
    await expect(editor(next)).toHaveCount(0);
  });

  test("an expired session is renewed from its own message, with the unsynced text kept", async ({ page }) => {
    await register(page);
    await write(page, "期限の前");
    await synced(page);
    await page.context().clearCookies();
    await write(page, "・期限の後");
    await page.locator("#sync-status").getByRole("button", { name: "再ログインが必要です" }).click();
    await page.getByRole("button", { name: "採用する" }).click();
    await expect(editor(page)).toHaveText("期限の前・期限の後");
    await synced(page);
  });

  test("spec: signing in again never takes away text that is only on the screen", async ({ page }) => {
    await register(page);
    await write(page, "期限の前");
    await synced(page);
    await page.context().clearCookies();
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); };
      Object.assign(window, { makeRoom: () => { IDBObjectStore.prototype.put = put; } });
    });
    await write(page, "・画面にしかない行");
    const again = page.locator("#sync-status").getByRole("button", { name: "再ログインが必要です" });
    await again.click();
    await expect(page.getByText("操作を完了できませんでした。")).toBeVisible();
    await expect(page.locator("#gate")).toBeHidden();
    await expect(editor(page)).toHaveText("期限の前・画面にしかない行");

    // Once the device has room, the same button leads the way with the text kept.
    await page.evaluate(() => (window as unknown as { makeRoom: () => void }).makeRoom());
    await again.click();
    await page.getByRole("button", { name: "採用する" }).click();
    await expect(editor(page)).toHaveText("期限の前・画面にしかない行");
    await synced(page);
  });

  test("signing in again leads back to the text of the same extra sheet, also after a cancelled passkey", async ({ page }) => {
    await register(page);
    await write(page, "メインの本文");
    await synced(page);
    await addSheet(page);
    await write(page, "追加の行");
    await synced(page);
    await page.context().clearCookies();
    await write(page, "・期限の後");
    const again = page.locator("#sync-status").getByRole("button", { name: "再ログインが必要です" });
    await again.waitFor();
    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);
      navigator.credentials.get = () => {
        navigator.credentials.get = get; // only the first time
        return Promise.reject(new DOMException("cancelled", "NotAllowedError"));
      };
    });
    await again.click();
    await gateButton(page, "もう一度試す").click();
    const accept = page.getByRole("button", { name: "採用する" });
    await accept.waitFor();
    await expect(status(page)).toBeEmpty(); // the passkey has been checked: nothing is being waited for
    await accept.click();
    await expect(page.locator("#sheet-name")).toHaveText("追加の行・期限の後");
    await expect(editor(page)).toBeFocused();
    // An extra sheet is written on at its end (§21).
    await page.keyboard.insertText("・つづき");
    await expect(editor(page)).toHaveText("追加の行・期限の後・つづき");
    await synced(page);
  });

  test("a sheet that does not open because the session has expired shows the way to sign in again", async ({ page }) => {
    await register(page);
    await write(page, "メインの本文");
    await synced(page);
    await addSheet(page);
    await write(page, "追加の行");
    await synced(page);
    await expect(page.locator("#sync-status")).toHaveText(""); // the message of the save has gone
    // Only the switch itself can tell: the open sheet hears nothing from the server.
    await page.route("**/api/v1/sheets/*", () => undefined);
    await page.context().clearCookies();
    await openSheets(page);
    await row(page, "メイン").click();
    await expect(page.locator("#toast")).toHaveText("シートを開けませんでした。");
    await expect(editor(page)).toHaveText("追加の行");
    const again = page.locator("#sync-status").getByRole("button", { name: "再ログインが必要です" });
    await expect(again).toBeVisible();
    await page.unroute("**/api/v1/sheets/*");
    await again.click();
    await expect(page.locator("#sheet-name")).toHaveText("追加の行");
    await expect(editor(page)).toBeFocused();
  });

  test("signing in again opens the main sheet when the extra one is not there any more", async ({ page }) => {
    await register(page);
    await write(page, "メインの本文");
    await synced(page);
    await addSheet(page);
    await write(page, "追加の行");
    await synced(page);
    await page.context().clearCookies();
    await write(page, "・期限の後");
    const again = page.locator("#sync-status").getByRole("button", { name: "再ログインが必要です" });
    await again.waitFor();
    await page.route("**/api/v1/sheets/*", (route) => route.fulfill({
      status: 404, contentType: "application/json", body: '{"error":{"code":"NOT_FOUND","message":"no such sheet"}}',
    }));
    await again.click();
    await expect(editor(page)).toHaveText("メインの本文");
    await expect(page.locator("#sheet-name")).not.toHaveText("追加の行・期限の後");
    await expect(editor(page)).toBeFocused();
  });

  test("signing in again asks to finish the conversion first, and says so", async ({ page }) => {
    await register(page);
    await page.context().clearCookies();
    await write(page, "期限の後");
    const again = page.locator("#sync-status").getByRole("button", { name: "再ログインが必要です" });
    await again.waitFor();
    const ime = await page.context().newCDPSession(page);
    await ime.send("Input.imeSetComposition", { text: "へんかん", selectionStart: 4, selectionEnd: 4 });
    // A tap that leaves the conversion open, as a finger next to the text does.
    await again.evaluate((button: HTMLButtonElement) => button.click());
    await expect(page.locator("#toast")).toHaveText("文字入力を確定してからやり直してください。");
    await expect(page.locator("#gate")).toBeHidden();
    await expect(editor(page)).toHaveText("期限の後へんかん");
  });

  test("after the session has expired the locked gate goes straight to the passkey", async ({ page }) => {
    await register(page);
    await page.context().clearCookies();
    await choose(page, "今すぐロック");
    await gateButton(page, "パスキーで開く").click();
    await expect(editor(page)).toBeFocused();
  });

  test("the conflict question shows both texts as they were written", async ({ page, context }) => {
    await register(page);
    await write(page, "買い物\n牛乳");
    await synced(page);
    const other = await context.newPage();
    await other.goto("/");
    await expect(editor(other)).toContainText("牛乳");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let refused!: () => void;
    const sent = new Promise<void>((resolve) => { refused = resolve; });
    await page.route("**/api/v1/document", async (route) => {
      if (route.request().method() === "PUT") { refused(); await held; }
      await route.continue();
    });
    await write(page, "とパン");
    await sent;
    await write(other, "と卵");
    await synced(other);
    await other.close();
    release();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toContainText("競合しています", { timeout: 30000 });
    await expect(dialog.locator("pre")).toHaveText(["買い物\n牛乳とパン", "買い物\n牛乳と卵"]);
    await dialog.getByRole("button", { name: "サーバーの内容を使う" }).click();
    await expect(editor(page)).toContainText("牛乳と卵");
  });
});

test.describe("reading and reaching", () => {
  test("no message of a browser, a server or a library is shown in the Japanese app", async ({ page }) => {
    await register(page);
    await refusePasskeys(page, "create", "InvalidStateError"); // this device already holds a passkey
    await choose(page, "パスキーを追加");
    await expect(page.locator("#toast")).toHaveText("パスキーの操作に失敗しました。");

    await choose(page, "今すぐロック");
    await page.locator("#gate-details summary").click();
    await page.locator("#recovery-input").fill("TXT1.まちがい");
    await page.locator("#recovery-submit").click();
    await expect(status(page)).toHaveText("復旧情報が見つかりません。");
    await expect(status(page)).toBeInViewport({ ratio: 1 });

    await page.route("**/api/v1/auth/**", (route) => route.abort("internetdisconnected"));
    await gateButton(page, "パスキーで開く").click();
    await expect(page.locator("#gate-body")).toHaveText("サーバーに接続できません。");
    await page.unroute("**/api/v1/auth/**");
    await page.route("**/api/v1/auth/**", (route) => route.fulfill({
      status: 400, contentType: "application/json", body: '{"error":{"code":"BAD_REQUEST","message":"verification failed"}}',
    }));
    await gateButton(page, "もう一度試す").click();
    await expect(page.locator("#gate-body")).toHaveText("通信に失敗しました (BAD_REQUEST): 操作を完了できませんでした。");
  });

  // iPhone with the bars of Safari, the same without them, a small Android phone.
  for (const [width, height, keyboard] of [[390, 664, 370], [390, 844, 508], [360, 640, 370]] as const) {
    test(`the recovery key and its button are above the software keyboard (${width}x${height})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.goto("/");
      await gateButton(page, "はじめて使う").waitFor();
      await page.locator("#gate-details summary").click();
      await expect(page.locator("#recovery-input")).toBeFocused();
      const place = (selector: string) => page.locator(selector).evaluate((node) => node.getBoundingClientRect().toJSON() as DOMRect);
      await expect.poll(async () => (await place("#recovery-submit")).bottom).toBeLessThanOrEqual(keyboard);
      expect((await place("#gate-details summary")).top).toBeGreaterThanOrEqual(0);
      // Closed again, everything is back where it was.
      await page.locator("#gate-details summary").click();
      await expect(gateButton(page, "はじめて使う")).toBeInViewport({ ratio: 1 });
    });
  }

  for (const size of [PHONE, { width: 1280, height: 800 }]) {
    test(`the whole empty page takes a tap (${size.width} px)`, async ({ page }) => {
      await page.setViewportSize(size);
      await register(page);
      await page.keyboard.press("Shift"); // the one-time hints go
      for (const part of [0.3, 0.6, 0.85]) {
        await editor(page).evaluate((node: HTMLElement) => node.blur());
        await page.mouse.click(size.width / 2, size.height * part);
        await expect(editor(page)).toBeFocused();
      }
    });
  }

  test("the focused text field has the name of the sheet", async ({ page }) => {
    await register(page);
    await expect(page.getByRole("textbox", { name: "テキスト" })).toBeFocused();
    await expect(page.locator('#app [role="textbox"]')).toHaveCount(1);
  });

  test("the intro fits a 320 px screen, and small targets are large enough", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await installVirtualAuthenticator(page, { hasPrf: true });
    await page.goto("/");
    const height = (selector: string) => page.locator(selector).first()
      .evaluate((node) => (node as HTMLElement).offsetHeight);
    await gateButton(page, "はじめて使う").waitFor();
    expect(await height("#gate-details summary")).toBeGreaterThanOrEqual(44);
    await page.locator("#gate-details summary").click();
    // iOS zooms into a field whose text is smaller than this.
    expect(await page.locator("#recovery-input").evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBe(16);
    await gateButton(page, "はじめて使う").click();
    expect(await height("#intro-skip")).toBeGreaterThanOrEqual(44);
    let place = 0;
    for (let slide = 1; slide <= 4; slide += 1) {
      const button = await page.locator("#intro-next").evaluate((node) => node.getBoundingClientRect().toJSON() as DOMRect);
      expect(button.right).toBeLessThanOrEqual(320 - 16);
      // In sight, and in the same place for the next tap.
      expect(button.bottom).toBeLessThanOrEqual(568);
      place ||= button.top;
      expect(Math.abs(button.top - place)).toBeLessThan(2);
      if (slide < 4) await page.locator("#intro-next").click();
    }
    await page.locator("#intro-next").click();
    await page.locator("dialog pre").waitFor();
    // The passkey exists: nothing under the dialog may say that it is being made.
    await expect(status(page)).toBeEmpty();
    expect(await height(".recovery-tools .button")).toBeGreaterThanOrEqual(44);
    await page.getByRole("button", { name: "保存しました" }).click();
    await expect(editor(page)).toBeFocused();
    expect(await height(".coach-ok")).toBeGreaterThanOrEqual(44);
  });
});

test.describe("the way back in, in the bar", () => {
  for (const language of ["ja", "en"]) {
    test(`the message of an expired session has the bar to itself, and leads back to a sheet with a long name (${language})`, async ({ page }) => {
      await page.setViewportSize(PHONE);
      await register(page);
      if (language === "en") {
        await choose(page, "言語");
        await page.waitForTimeout(400); // another row stands under the finger now (§4.2)
        await row(page, "English").click();
        await expect(page.locator("html")).toHaveAttribute("lang", "en");
        await expect(editor(page)).toBeFocused();
      }
      await addSheet(page);
      await write(page, "旅のしたくと持ち物の一覧");
      await synced(page);
      await page.context().clearCookies();
      await write(page, "と切符");
      const again = page.locator("#sync-status").getByRole("button");
      await again.waitFor();

      const bar = () => page.evaluate(() => {
        const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
        const message = document.createRange();
        message.selectNodeContents(find(".sync-status-action"));
        const parts = [find(".sync-status-action"), find("#more-button")].map((part) => part.getBoundingClientRect());
        const [words, more] = parts as [DOMRect, DOMRect];
        return {
          height: find("#controls").offsetHeight,
          lines: new Set([...message.getClientRects()].map((rect) => Math.round(rect.top))).size,
          rows: new Set(parts.map((part) => Math.round(part.top + part.height / 2))).size,
          apart: words.right <= more.left + 0.5,
          inside: parts.every((part) => part.left >= 0 && part.right <= innerWidth && part.bottom <= innerHeight),
          smallest: Math.min(...parts.flatMap((part) => [part.width, part.height])),
          // What cannot be used now gives its place to the message.
          others: ["#attach-button", "#sheet-button", "#add-button"].filter((selector) => find(selector).checkVisibility()),
        };
      });
      const calm = { rows: 1, apart: true, inside: true, others: [] };

      for (const [width, height] of [[390, 844], [844, 390], [320, 568]] as const) {
        await page.setViewportSize({ width, height });
        const seen = await bar();
        const where = `${width} px: ${JSON.stringify(seen)}`;
        expect(seen, where).toMatchObject({ ...calm, lines: 1 });
        expect(seen.smallest, where).toBeGreaterThanOrEqual(44);
        expect(seen.height, where).toBeLessThanOrEqual(57);
      }

      // 200%: as page zoom (half the width) and as larger text alone.
      const large = async (where: string) => {
        const seen = await bar();
        const text = `${where}: ${JSON.stringify(seen)}`;
        expect(seen, text).toMatchObject(calm);
        expect(seen.lines, text).toBeLessThanOrEqual(2);
      };
      await page.setViewportSize({ width: 195, height: 422 });
      await large("390 px, zoomed");
      await page.setViewportSize({ width: 422, height: 195 });
      await large("844 px, zoomed");
      await page.locator("#controls").evaluate((controls) => {
        const nodes = [...controls.querySelectorAll<HTMLElement>("*")];
        const sizes = nodes.map((node) => parseFloat(getComputedStyle(node).fontSize) * 2);
        nodes.forEach((node, index) => { node.style.fontSize = `${sizes[index]}px`; });
      });
      for (const [width, height] of [[390, 844], [844, 390], [320, 568]] as const) {
        await page.setViewportSize({ width, height });
        await large(`${width} px, large text`);
      }

      await again.click();
      await page.locator("#dialog-actions button").first().click(); // the unsynced text is taken up
      await expect(page.locator("#sheet-name")).toHaveText("旅のしたくと持ち物の一覧と切符");
      await expect(editor(page)).toBeFocused();
      await expect(page.locator("#sync-status")).toHaveText("");
    });
  }
});

test.describe("under a finger", () => {
  test.use({ viewport: PHONE, isMobile: true, hasTouch: true });

  test("a button has its own colour again after the tap", async ({ page }) => {
    await page.goto("/");
    await gateButton(page, "はじめて使う").tap();
    const next = page.locator("#intro-next");
    const color = () => next.evaluate((node) => getComputedStyle(node).backgroundColor);
    const before = await color();
    await next.tap();
    await page.waitForTimeout(400); // the change of colour would take 160 ms
    expect(await color()).toBe(before);
  });
});
