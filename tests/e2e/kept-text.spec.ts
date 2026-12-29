/**
 * What is written is never lost (spec §10.6, §21, §22): text of a tab that is
 * closed, a note from a link that nobody has answered yet, a device that
 * stores nothing.
 */
import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { createSheetLink } from "../../packages/protocol/src/sheet-link.ts";
import { installVirtualAuthenticator } from "./helpers/authenticator.ts";
import { registerViaOnboarding } from "./helpers/onboarding.ts";
import { addSheet, openAccount, openMore, openSheets, row, selectSheet } from "./helpers/tray.ts";

const editor = (page: Page) => page.locator("#editor-host .ProseMirror");
const status = (page: Page) => page.locator("#sync-status");
const question = (page: Page) => page.locator("dialog#dialog[open]");
const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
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

const saved = (page: Page) => expect(status(page)).toHaveText(/^$|^同期済み$/);

/** null: no sheet is open (yet). */
const textOf = (page: Page) => page.evaluate(() => {
  const { editor: view, unlocked } = (window as unknown as { __txtDebug: { state: { unlocked: unknown; editor: { toDocumentModel(media: object): { blocks: Array<{ text?: string }> } } | null } } }).__txtDebug.state;
  return unlocked && view ? view.toDocumentModel({}).blocks.map((block) => block.text ?? "[media]").join("\n") : null;
});

/**
 * No save leaves this page any more. In the page itself: a route is gone as
 * soon as the page closes, and what it sends at that moment would arrive.
 */
async function cut(page: Page): Promise<void> {
  await page.evaluate(() => {
    const send = window.fetch.bind(window);
    window.fetch = (input, init) => (init?.method ?? (input as Request).method) === "PUT"
      ? Promise.reject(new TypeError("Failed to fetch"))
      : send(input, init);
  });
}

interface Kept { tabId: string; draftId: string }
const drafts = (page: Page): Promise<Kept[]> => page.evaluate(() => new Promise((resolve, reject) => {
  const open = indexedDB.open("txt-drafts");
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    if (!open.result.objectStoreNames.contains("drafts")) { open.result.close(); resolve([]); return; }
    const all = open.result.transaction("drafts").objectStore("drafts").getAll();
    all.onsuccess = () => {
      open.result.close();
      resolve((all.result as Kept[]).map(({ tabId, draftId }) => ({ tabId, draftId })));
    };
  };
}));

const isKept = (page: Page) => expect.poll(async () => {
  const { length } = await drafts(page);
  return length > 0 && await status(page).textContent() === KEPT;
}).toBe(true);

/** The first try to send it has failed as well: the draft names that save by now, and stays as it is. */
async function atRest(page: Page): Promise<Kept[]> {
  await isKept(page);
  await page.waitForTimeout(600);
  return drafts(page);
}

/** Writes without a connection and closes the tab, as soon as the device has it. */
async function writeAndClose(page: Page, text: string): Promise<void> {
  await cut(page);
  const before = new Set((await drafts(page)).map(({ draftId }) => draftId));
  await write(page, text);
  await expect.poll(async () => (await drafts(page)).some(({ draftId }) => !before.has(draftId))).toBe(true);
  await page.waitForTimeout(400);
  await page.close();
}

async function another(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/");
  await expect(editor(page)).toBeVisible({ timeout: 30_000 });
  return page;
}

test.describe("text of a tab that is closed", () => {
  test("spec: is on the page again in a new tab, and goes to the server", async ({ page, context }) => {
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    await writeAndClose(page, "・閉じる前の行");

    const next = await another(context);
    await expect.poll(() => textOf(next)).toBe("同期できた行・閉じる前の行");
    await expect(question(next)).toHaveCount(0);
    await saved(next);
    await expect.poll(() => drafts(next)).toEqual([]);
    // From the server, and it is not brought back again.
    await next.reload();
    await expect.poll(() => textOf(next)).toBe("同期できた行・閉じる前の行");
    await expect(question(next)).toHaveCount(0);
  });

  test("spec: is found on an extra sheet when that sheet is opened", async ({ page, context }) => {
    await register(page);
    await addSheet(page);
    await write(page, "買い物");
    await expect(page.locator("#sheet-name")).toHaveText("買い物");
    await saved(page);
    await writeAndClose(page, "・牛乳");
    const next = await another(context);
    await openSheets(next);
    await row(next, "買い物").click();
    await expect.poll(() => textOf(next)).toBe("買い物・牛乳");
    await saved(next);
    await expect.poll(() => drafts(next)).toEqual([]);
  });

  test("spec: a tab that is still open keeps its text to itself until it is closed, also when it is frozen", async ({ page, context }) => {
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    await cut(page);
    await write(page, "・書いている途中");
    await isKept(page);

    const next = await another(context);
    await expect(next.locator("#sync-status")).toHaveText("");
    expect(await textOf(next)).toBe("同期できた行");
    await expect(question(next)).toHaveCount(0);
    expect(await drafts(next)).toHaveLength(1);

    const client = await context.newCDPSession(page);
    await client.send("Page.setWebLifecycleState", { state: "frozen" });
    await next.reload();
    await expect(editor(next)).toBeVisible();
    expect(await textOf(next)).toBe("同期できた行");
    await expect(question(next)).toHaveCount(0);
    expect(await drafts(next)).toHaveLength(1);

    await page.close();
    await next.reload();
    await expect.poll(() => textOf(next)).toBe("同期できた行・書いている途中");
  });

  test("spec: a duplicated tab writes a draft of its own", async ({ page, context }) => {
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    await cut(page);
    await write(page, "・はじめのタブ");
    const [first] = await atRest(page);

    // Comes with a copy of what the first one has in its session storage.
    const opened = context.waitForEvent("page");
    await page.evaluate(() => { window.open(window.location.href); });
    const copy = await opened;
    await expect(editor(copy)).toBeVisible({ timeout: 30_000 });
    await expect(question(copy)).toHaveCount(0);
    expect(await textOf(copy)).toBe("同期できた行");
    await cut(copy);
    await write(copy, "・ふたつめのタブ");
    await expect.poll(async () => (await drafts(copy)).length).toBe(2);
    expect(await drafts(copy)).toContainEqual(first);
  });

  test("spec: two tabs that are opened at once both go on with it, without a question", async ({ page, context }) => {
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    await writeAndClose(page, "・閉じる前の行");

    const both = await Promise.all([another(context), another(context)]);
    for (const next of both) {
      await expect.poll(() => textOf(next)).toBe("同期できた行・閉じる前の行");
      await saved(next);
    }
    await both[0].waitForTimeout(3_000); // a poll of each
    for (const next of both) {
      await expect(question(next)).toHaveCount(0);
      expect(await textOf(next)).toBe("同期できた行・閉じる前の行");
    }
    await expect.poll(() => drafts(both[0])).toEqual([]);
  });

  test("spec: a page the Back button brings back goes on, though another tab has taken its text up", async ({ page, context }) => {
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    await cut(page);
    await write(page, "・離れる前の行");
    await isKept(page);
    // As the browser tells a page that it is put aside, and later shown again.
    const tell = (type: string) => page.evaluate((name) => {
      window.dispatchEvent(new PageTransitionEvent(name, { persisted: true }));
    }, type);
    await tell("pagehide");
    const next = await another(context);
    await expect.poll(() => textOf(next)).toBe("同期できた行・離れる前の行");
    await saved(next);
    await expect.poll(() => drafts(next)).toEqual([]);

    await tell("pageshow");
    expect(await textOf(page)).toBe("同期できた行・離れる前の行");
    await write(page, "・戻ったあとの行");
    await isKept(page);
    // It is an open tab again: what it writes now is its own.
    await next.reload();
    await expect(editor(next)).toBeVisible();
    expect(await textOf(next)).toBe("同期できた行・離れる前の行");
    await expect(question(next)).toHaveCount(0);
    await page.close();
    await next.reload();
    await expect.poll(() => textOf(next)).toBe("同期できた行・離れる前の行・戻ったあとの行");
    await expect(question(next)).toHaveCount(0);
  });

  test("spec: several texts, and one the sheet has moved past: each is offered for a sheet of its own, none is lost", async ({ page, context }) => {
    await register(page);
    await write(page, "一行目");
    await saved(page);
    const second = await another(context);
    const third = await another(context);
    await writeAndClose(second, "・電車で書いた");
    await writeAndClose(third, `・駅で書いた${"\nまだ続く".repeat(80)}`);
    // Meanwhile the sheet itself goes on.
    await write(page, "・机で書いた");
    await saved(page);
    await page.close();

    const next = await another(context);
    expect(await textOf(next)).toBe("一行目・机で書いた");
    await expect(question(next)).toContainText("未同期の入力が残っています");
    await expect(question(next)).toContainText("一行目・駅で書いた"); // the latest first
    // However long the text is, the answers to it are in sight.
    const answer = question(next).getByRole("button", { name: "追加シートとして取り込む" });
    await expect(answer).toBeInViewport({ ratio: 1 });
    await answer.click();
    await expect(next.locator("#sheet-name")).toHaveText("一行目・駅で書いた");
    await saved(next);

    await selectSheet(next, "メイン");
    await expect(question(next)).toContainText("一行目・電車で書いた");
    // Put off, it waits in 「…」 and is not asked about at every step.
    await next.waitForTimeout(450);
    await next.keyboard.press("Escape");
    await expect(question(next)).toHaveCount(0);
    await selectSheet(next, "一行目・駅で書いた");
    await selectSheet(next, "メイン");
    await next.waitForTimeout(500);
    await expect(question(next)).toHaveCount(0);
    await openMore(next);
    await row(next, "追加シートとして取り込む").click();
    await next.waitForTimeout(450);
    await question(next).getByRole("button", { name: "破棄する" }).click();
    await expect.poll(() => drafts(next)).toEqual([]);
    expect(await textOf(next)).toBe("一行目・机で書いた");
  });

  test("spec: a tab that left text on two sheets is asked about on both", async ({ page, context }) => {
    await register(page);
    await write(page, "一行目");
    await saved(page);
    await addSheet(page);
    await write(page, "買い物");
    await saved(page);
    const main = await another(context);
    const left = await another(context);
    await selectSheet(left, "買い物");
    const name = await left.evaluate(() => ({ ...sessionStorage }));
    await writeAndClose(left, "・電車で足した");
    // The browser opens the closed tab again: it goes by the name it had.
    const again = await context.newPage();
    await again.addInitScript((kept) => { for (const [key, value] of Object.entries(kept)) sessionStorage.setItem(key, value); }, name);
    await again.goto("/");
    await expect(editor(again)).toBeVisible({ timeout: 30_000 });
    await writeAndClose(again, "・電車で書いた");
    const two = await drafts(page);
    expect(two.map(({ tabId }) => tabId)).toEqual([two[0]!.tabId, two[0]!.tabId]);
    // Both sheets go on meanwhile, on pages that were open before.
    await write(page, "・机で足した");
    await saved(page);
    await page.close();
    await write(main, "・机で書いた");
    await saved(main);
    await main.close();

    const next = await another(context);
    await expect(question(next)).toContainText("一行目・電車で書いた");
    await next.waitForTimeout(450);
    await next.keyboard.press("Escape");
    await expect(question(next)).toHaveCount(0);
    await selectSheet(next, "買い物・机で足した");
    await expect(question(next)).toContainText("・電車で足した");
    // One of them is given up; the other one still waits on its own sheet.
    await next.waitForTimeout(450);
    await question(next).getByRole("button", { name: "破棄する" }).click();
    await expect.poll(async () => (await drafts(next)).length).toBe(1);
    await selectSheet(next, "メイン");
    await openMore(next);
    await row(next, "追加シートとして取り込む").click();
    await expect(question(next)).toContainText("一行目・電車で書いた");
  });

  test("spec: what the server has already is dropped without a word", async ({ page, context }) => {
    await register(page);
    await write(page, "一行目");
    await saved(page);
    // The save arrives, its answer does not; then the tab is closed.
    await page.evaluate(() => {
      const send = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const answer = await send(input, init);
        if (init?.method === "PUT") return new Promise<Response>(() => undefined);
        return answer;
      };
    });
    const stored = page.waitForResponse((response) => response.request().method() === "PUT" && response.ok());
    await write(page, "\n二行目");
    await stored;
    await page.close();
    const second = await another(context);
    expect(await textOf(second)).toBe("一行目\n二行目");
    await expect(question(second)).toHaveCount(0);
    await expect.poll(() => drafts(second)).toEqual([]);

    // The same, and the sheet has gone on since.
    await cut(second);
    await write(second, "\n三行目");
    const [kept] = await atRest(second);
    const third = await another(context);
    await write(third, "\n三行目\n四行目");
    await saved(third);
    expect(await drafts(third)).toEqual([kept]); // that tab is still open
    await second.close();
    await third.reload();
    await expect.poll(() => drafts(third)).toEqual([]);
    expect(await textOf(third)).toBe("一行目\n二行目\n三行目\n四行目");
    await expect(question(third)).toHaveCount(0);
  });

  test.describe("a save arrived without its answer, and the ones after it did not arrive", () => {
    /** The next save reaches the server, and nobody hears of it; the later ones do not leave. */
    async function loseAnswer(page: Page): Promise<void> {
      await page.evaluate(() => {
        const send = window.fetch.bind(window);
        const count = { arrived: 0, lost: 0 };
        Object.assign(window, { count });
        window.fetch = async (input, init) => {
          if (init?.method !== "PUT") return send(input, init);
          if (count.arrived > 0) count.lost += 1;
          else {
            await send(input, init);
            count.arrived += 1;
          }
          throw new TypeError("Failed to fetch");
        };
      });
    }
    const count = (page: Page) => page.evaluate(() => (window as unknown as { count: { arrived: number; lost: number } }).count);

    /** The server has 「一行目・二」; the device the whole line, after two more saves that went nowhere. */
    async function writeOn(page: Page): Promise<void> {
      await register(page);
      await write(page, "一行目");
      await saved(page);
      await loseAnswer(page);
      await write(page, "・二");
      await expect.poll(async () => (await count(page)).arrived).toBe(1);
      for (const text of ["・三", "・四"]) {
        const { lost } = await count(page);
        await write(page, text);
        await expect.poll(async () => (await count(page)).lost, { timeout: 30_000 }).toBeGreaterThan(lost);
      }
      // Written once more, as every later keystroke would: by now the last save is not the one that arrived.
      await write(page, "・五");
      await isKept(page);
      await page.waitForTimeout(800);
    }
    const WHOLE = "一行目・二・三・四・五";

    test("spec: a new tab goes on with the text and asks nothing", async ({ page, context }) => {
      await writeOn(page);
      await page.close();
      const next = await another(context);
      await expect.poll(() => textOf(next)).toBe(WHOLE);
      await saved(next);
      await expect(question(next)).toHaveCount(0);
      await expect.poll(() => drafts(next)).toEqual([]);
      await next.reload();
      await expect.poll(() => textOf(next)).toBe(WHOLE);
    });

    test("spec: the same tab after a reload meets no conflict with itself", async ({ page }) => {
      await writeOn(page);
      await page.reload();
      await expect(question(page)).toContainText("前回の続きがあります");
      await page.waitForTimeout(450);
      await question(page).getByRole("button", { name: "採用する" }).click();
      await expect.poll(() => textOf(page)).toBe(WHOLE);
      await saved(page);
      await expect(question(page)).toHaveCount(0);
      await expect.poll(() => drafts(page)).toEqual([]);
    });

    test("spec: a tab that took the text up, and is closed before it could send it, hands it on", async ({ page, context }) => {
      await writeOn(page);
      const [first] = await drafts(page);
      await page.close();
      const second = await context.newPage();
      await second.addInitScript(() => {
        const send = window.fetch.bind(window);
        window.fetch = (input, init) => init?.method === "PUT" ? Promise.reject(new TypeError("Failed to fetch")) : send(input, init);
      });
      await second.goto("/");
      await expect.poll(() => textOf(second), { timeout: 30_000 }).toBe(WHOLE);
      // Its own draft has taken the place of the first one.
      await expect.poll(async () => {
        const kept = await drafts(second);
        return kept.length === 1 && kept[0]!.draftId !== first!.draftId;
      }).toBe(true);
      await expect(question(second)).toHaveCount(0);
      await second.close();

      const third = await another(context);
      await expect.poll(() => textOf(third)).toBe(WHOLE);
      await saved(third);
      await expect(question(third)).toHaveCount(0);
      await expect.poll(() => drafts(third)).toEqual([]);
    });
  });

  test("spec: a sheet that could not be opened again leaves its text to the other tabs", async ({ page, context }) => {
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    const next = await another(context);
    await addSheet(next); // on another sheet meanwhile
    await cut(page);
    await write(page, "・まだ届いていない行");
    await isKept(page);
    // The line is gone while the page comes up again: no text is on it, only the gate.
    await page.route("**/api/v1/document", (route) => route.abort("internetdisconnected"));
    await page.reload();
    await expect(page.locator("#gate-actions").getByRole("button").first()).toBeVisible();

    await selectSheet(next, "メイン");
    await expect.poll(() => textOf(next)).toBe("同期できた行・まだ届いていない行");
    await saved(next);
    await expect(question(next)).toHaveCount(0);
    await expect.poll(() => drafts(next)).toEqual([]);

    // The first tab comes back to the same text, and has nothing to ask.
    await page.unroute("**/api/v1/document");
    await page.locator("#gate-actions").getByRole("button", { name: "パスキーで開く" }).click();
    await expect.poll(() => textOf(page)).toBe("同期できた行・まだ届いていない行");
    await expect(question(page)).toHaveCount(0);
  });

  test("spec: with an attachment the sheet does not have, it is offered for the sheet itself", async ({ page, context }) => {
    await register(page);
    await write(page, "一行目");
    await saved(page);
    const second = await another(context);
    await cut(second);
    await second.evaluate(() => {
      // Only the sheet itself is not saved; the file arrives.
      const refuse = window.fetch;
      const frame = document.createElement("iframe");
      document.body.append(frame);
      const send = frame.contentWindow!.fetch.bind(window);
      window.fetch = (input, init) => String(input).includes("/media/") ? send(new URL(String(input), location.href), init) : refuse(input, init);
    });
    await second.locator("#file-input").setInputFiles({ name: "map.png", mimeType: "image/png", buffer: PHOTO });
    await expect(second.getByRole("img", { name: "map.png" })).toHaveCount(1);
    await isKept(second);
    await second.close();
    await write(page, "・机で書いた");
    await saved(page);
    await page.close();

    const next = await context.newPage();
    await next.goto("/");
    await expect(question(next)).toContainText("別のタブの下書きをこのタブに取り込みますか。");
    await expect(question(next)).toContainText("一行目");
    await question(next).getByRole("button", { name: "採用する" }).click();
    // The two copies differ: that is the usual question.
    await expect(question(next)).toContainText("競合しています");
    await next.waitForTimeout(450);
    await question(next).getByRole("button", { name: "編集して保存" }).click();
    await saved(next);
    await expect(next.getByRole("img", { name: "map.png" })).toHaveCount(1);
    await expect.poll(() => drafts(next)).toEqual([]);
  });

  test("spec: is kept for its owner while somebody else signs in here", async ({ page, context }) => {
    await register(page);
    await write(page, "持ち主の文");
    await saved(page);
    const second = await another(context);
    await writeAndClose(second, "・送れなかった続き");
    const kept = await drafts(page);
    expect(kept).toHaveLength(1);

    await context.clearCookies();
    await page.reload();
    await registerViaOnboarding(page);
    await expect.poll(() => textOf(page)).toBe("");
    await expect(question(page)).toHaveCount(0);
    expect(await drafts(page)).toEqual(kept);
  });

  test("spec: what cannot be opened with today's key is neither shown nor thrown away", async ({ page, context }) => {
    await register(page);
    await write(page, "一行目");
    await saved(page);
    const second = await another(context);
    await writeAndClose(second, "・古い鍵の文");
    await page.evaluate(() => new Promise<void>((resolve) => {
      const open = indexedDB.open("txt-drafts");
      open.onsuccess = () => {
        const store = open.result.transaction("drafts", "readwrite").objectStore("drafts");
        store.openCursor().onsuccess = (event) => {
          const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result;
          if (cursor) { cursor.update({ ...cursor.value, keyVersion: 99 }); cursor.continue(); }
        };
        store.transaction.oncomplete = () => { open.result.close(); resolve(); };
      };
    }));
    const before = await drafts(page);
    expect(before).toHaveLength(1);
    await page.reload();
    await expect.poll(() => textOf(page)).toBe("一行目");
    await expect(question(page)).toHaveCount(0);
    await write(page, "・続き");
    await saved(page);
    expect(await drafts(page)).toEqual(before);
  });
});

test.describe("a note from a link", () => {
  const NOTE = "週末の作業メモ\n水筒、帽子";

  test("spec: is still there after a reload at the gate, and nothing readable is stored", async ({ page, baseURL }) => {
    const link = await createSheetLink(baseURL!, NOTE);
    await page.goto(link);
    await page.locator("#link-import").click();
    await expect(page.locator("#gate-title")).toHaveText("追加シートとして取り込む");
    await page.reload();
    await expect(page.locator("#link-text")).toContainText("週末の作業メモ");
    const stores = await page.evaluate(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, (await indexedDB.databases()).map(({ name }) => name)]));
    expect(stores).not.toContain("週末");
    expect(await page.evaluate(() => window.location.href)).toBe(link);
  });

  test("spec: survives a reload, a lock and a sign-out until it is answered", async ({ page, baseURL }) => {
    await register(page);
    await page.goto(await createSheetLink(baseURL!, NOTE));
    await page.locator("#link-import").click();
    const offered = async (): Promise<void> => {
      await expect(question(page)).toContainText("追加シートとして取り込む");
      await expect(question(page)).toContainText("週末の作業メモ");
      await page.waitForTimeout(450);
    };
    await offered();
    await expect(page).toHaveURL(/\/$/);
    await page.reload();
    await offered();
    await page.keyboard.press("Escape");
    await expect(question(page)).toHaveCount(0);

    // Put off, it is there on every sheet.
    await addSheet(page);
    await openMore(page);
    await expect(row(page, "追加シートとして取り込む")).toBeVisible();
    await row(page, "今すぐロック").click();
    await page.getByRole("button", { name: "パスキーで開く" }).click();
    await offered();
    await page.keyboard.press("Escape");
    await openAccount(page);
    await row(page, "ログアウト").click();
    await page.getByRole("button", { name: "パスキーで開く" }).click();
    await offered();
    await question(page).getByRole("button", { name: "取り込む", exact: true }).click();
    await expect(page.locator("#sheet-name")).toHaveText("週末の作業メモ");
    await saved(page);
    await expect.poll(() => drafts(page)).toEqual([]);
    await page.reload();
    await expect(page.locator("#sheet-button")).toBeVisible();
    await expect(question(page)).toHaveCount(0);
  });

  test("spec: is gone for good once it is refused", async ({ page, baseURL }) => {
    await register(page);
    await page.goto(await createSheetLink(baseURL!, NOTE));
    await page.locator("#link-import").click();
    await expect(question(page)).toContainText("週末の作業メモ");
    await page.waitForTimeout(450);
    await question(page).getByRole("button", { name: "やめる" }).click();
    await expect.poll(() => drafts(page)).toEqual([]);
    await page.reload();
    await expect(editor(page)).toBeVisible();
    await expect(question(page)).toHaveCount(0);
  });

  test("spec: waits in the address where the device stores nothing", async ({ page, baseURL }) => {
    await register(page);
    await page.addInitScript(() => { IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); }; });
    const link = await createSheetLink(baseURL!, NOTE);
    await page.goto(link);
    const offered = async (): Promise<void> => {
      // Its key is not kept on such a device either.
      await page.getByRole("button", { name: "パスキーで開く" }).click();
      await expect(question(page)).toContainText("週末の作業メモ");
      await page.waitForTimeout(450);
    };
    await page.locator("#link-import").click();
    await offered();
    expect(page.url()).toBe(link);
    await page.reload();
    await expect(page.locator("#link-text")).toContainText("週末の作業メモ");
    await page.locator("#link-import").click();
    await offered();
    await page.keyboard.press("Escape");
    await openMore(page);
    await row(page, "今すぐロック").click();
    await offered();
    await page.waitForTimeout(450);
    await question(page).getByRole("button", { name: "やめる" }).click();
    await expect(page).toHaveURL(/\/$/);
  });
});

test.describe("a device that stores nothing", () => {
  test("spec: the status says that the text is only on this screen, and turns back by itself", async ({ page }) => {
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    await page.evaluate(() => {
      const { put } = IDBObjectStore.prototype;
      IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); };
      Object.assign(window, { makeRoom: () => { IDBObjectStore.prototype.put = put; } });
    });
    await page.route("**/api/v1/document", (route) =>
      route.request().method() === "PUT" ? route.abort("internetdisconnected") : route.continue());
    await write(page, "・画面にしかない行");
    await expect(status(page)).toHaveText(ONLY_HERE);
    await page.waitForTimeout(2500); // while the save is tried again
    await expect(status(page)).toHaveText(ONLY_HERE);

    // The device has room again: nothing is typed for it.
    await page.evaluate(() => (window as unknown as { makeRoom: () => void }).makeRoom());
    await expect(status(page)).toHaveText(KEPT, { timeout: 20_000 });
    expect(await drafts(page)).toHaveLength(1);
    await page.unroute("**/api/v1/document");
    await saved(page);
  });

  test("spec: once the server has the text there is nothing to warn about", async ({ page, context }) => {
    await register(page);
    await page.evaluate(() => {
      IDBObjectStore.prototype.put = () => { throw new DOMException("no room left", "QuotaExceededError"); };
    });
    await context.setOffline(true);
    await write(page, "画面にしかない行");
    await expect(status(page)).toHaveText(ONLY_HERE);
    await context.setOffline(false);
    await expect(status(page)).toHaveText(/^$|^同期済み$/, { timeout: 40_000 });
  });

  test("spec: without any storage the sheet opens, is written on and is saved", async ({ page, context }) => {
    await page.addInitScript(() => { Object.defineProperty(window, "indexedDB", { value: undefined }); });
    await register(page);
    await write(page, "保存できない端末");
    await saved(page);
    await context.setOffline(true);
    await write(page, "・続き");
    await expect(status(page)).toHaveText(ONLY_HERE);
    await context.setOffline(false);
    await expect(status(page)).toHaveText(/^$|^同期済み$/, { timeout: 40_000 });
    await page.reload();
    await page.getByRole("button", { name: "パスキーで開く" }).click();
    await expect.poll(() => textOf(page)).toBe("保存できない端末・続き");
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });
  const WORDS = {
    ja: { only: ONLY_HERE, kept: KEPT },
    en: { only: "Your text is only on this screen. Please don't close it.", kept: "Not synced, kept here" },
  };
  for (const [locale, words] of Object.entries(WORDS)) {
    test(`spec: storage that never answers is not called kept; the words fit, and the text is there in a new tab (${locale})`, async ({ page, context }, info) => {
      await register(page);
      await page.evaluate((value) => localStorage.setItem("txt.locale", value), locale);
      await page.reload();
      await expect(editor(page)).toBeVisible();
      await write(page, "Milk");
      await expect(status(page)).toHaveText(/^$|^同期済み$|^Synced$/);
      await cut(page);
      await page.evaluate(() => {
        const { open } = IDBFactory.prototype;
        IDBFactory.prototype.open = () => ({}) as IDBOpenDBRequest;
        Object.assign(window, { wake: () => { IDBFactory.prototype.open = open; } });
      });
      await write(page, " and bread");
      await expect(status(page)).toHaveText(words.only, { timeout: 25_000 });
      const box = await status(page).evaluate((element) => {
        const { left, right, bottom } = element.getBoundingClientRect();
        return { left, right, bottom, cut: element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1 };
      });
      await page.screenshot({ path: info.outputPath(`only-here-${locale}.png`) });
      expect(box.cut).toBe(false);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(320);
      expect(box.bottom).toBeLessThanOrEqual(640);

      await page.evaluate(() => (window as unknown as { wake: () => void }).wake());
      await expect(status(page)).toHaveText(words.kept, { timeout: 25_000 });
      await expect.poll(() => drafts(page)).toHaveLength(1);
      await page.close();
      const next = await another(context);
      await expect.poll(() => textOf(next)).toBe("Milk and bread");
      await expect(question(next)).toHaveCount(0);
      await expect.poll(() => drafts(next)).toEqual([]);
    });
  }
});

test.describe("a line that hangs", () => {
  test("spec: a save that is never answered does not hold up the next one for ever", async ({ page }) => {
    test.setTimeout(120_000);
    await register(page);
    await write(page, "同期できた行");
    await saved(page);
    let sent = 0;
    await page.route("**/api/v1/document", async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      sent += 1;
      if (sent > 1) await route.continue(); // the first one is left without an answer
    });
    await write(page, "・返事のない保存");
    await expect.poll(() => sent).toBe(1);
    await write(page, "・そのあとの行");
    await expect.poll(() => drafts(page)).toHaveLength(1); // on the device meanwhile
    await expect.poll(() => sent, { timeout: 45_000 }).toBeGreaterThan(1);
    await saved(page);
    await expect.poll(() => drafts(page)).toEqual([]);
    await page.reload();
    await expect.poll(() => textOf(page)).toBe("同期できた行・返事のない保存・そのあとの行");
  });

  test("spec: a large file tells how far it is, which is what its limit goes by", async ({ page }) => {
    await page.addInitScript(() => {
      const moved: number[] = [];
      Object.assign(window, { moved });
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (body) {
        this.upload.addEventListener("progress", (event) => moved.push(event.loaded));
        send.call(this, body as XMLHttpRequestBodyInit);
      };
    });
    await register(page);
    // Like every visit but the first: the Service Worker stands between the page and the server.
    await page.reload();
    await expect(editor(page)).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    await page.locator("#file-input").setInputFiles({ name: "clip.mp4", mimeType: "video/mp4", buffer: Buffer.alloc(9 * 1024 * 1024, 7) });
    await expect(editor(page).locator("video")).toHaveCount(1, { timeout: 60_000 });
    await saved(page);
    const moved = await page.evaluate(() => (window as unknown as { moved: number[] }).moved);
    expect(moved.length).toBeGreaterThan(1);
    expect(Math.max(...moved)).toBeGreaterThan(8 * 1024 * 1024);
  });
});
