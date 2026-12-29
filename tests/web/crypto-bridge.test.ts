/**
 * A crypto worker that was ended never answers. Whoever asks it for something
 * must hear so instead of waiting: a lock may arrive while the key of a sheet
 * is still being derived for it (spec §6.4, §21).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CryptoBridge } from "../../apps/web/src/app/crypto-bridge.ts";

const sent: unknown[] = [];
let listeners: Record<string, (event: unknown) => void> = {};
const KEY = { vaultKey: new Uint8Array(32), accountId: "account-a", documentId: "sheet-a", keyVersion: 1 };

beforeEach(() => {
  sent.length = 0;
  listeners = {};
  vi.stubGlobal("document", { baseURI: "https://txt.example.test/" });
  vi.stubGlobal("Worker", class {
    addEventListener(name: string, listener: (event: unknown) => void): void { listeners[name] = listener; }
    postMessage(data: unknown): void { sent.push(data); }
    terminate(): void { sent.push("ended"); }
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const outcome = (work: Promise<unknown>): Promise<string> => Promise.race([
  work.then(() => "done", (error: Error) => error.message),
  new Promise<string>((resolve) => setTimeout(resolve, 100, "still waiting")),
]);

it("spec: an unlock that waits for its worker, or comes after the lock, ends with the lock", async () => {
  const bridge = new CryptoBridge("/assets/crypto-worker.abc.js");
  const waiting = bridge.unlock(KEY);
  bridge.lock();
  expect(await outcome(waiting)).toBe("locked");
  expect(await outcome(bridge.unlock(KEY))).toBe("locked");
  expect(sent.at(-1)).toBe("ended"); // and no key was sent after it
});

const NOT_THERE = "読み込めませんでした。通信を確認してください。";

it("spec: a worker whose file is not there says so, also to whoever asks it only afterwards", async () => {
  const bridge = new CryptoBridge("/assets/crypto-worker.replaced.js");
  listeners.error!({ message: "" });
  expect(await outcome(bridge.unlock(KEY))).toBe(NOT_THERE);
  const other = new CryptoBridge("/assets/crypto-worker.replaced.js");
  const waiting = other.unlock(KEY);
  listeners.error!({ message: "" });
  expect(await outcome(waiting)).toBe(NOT_THERE);
});

it("spec: nobody waits for ever for a worker whose file does not come", async () => {
  vi.useFakeTimers();
  const bridge = new CryptoBridge("/assets/crypto-worker.abc.js");
  const ends: string[] = [];
  const ask = (): Promise<unknown> => bridge.unlock(KEY).catch((error: Error) => ends.push(error.message));
  void ask();
  await vi.advanceTimersByTimeAsync(9_000);
  expect(ends).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(ends).toEqual([NOT_THERE]);
  // The next one hears it at once.
  void ask();
  await vi.advanceTimersByTimeAsync(0);
  expect(ends).toEqual([NOT_THERE, NOT_THERE]);
});

it("spec: a worker that was only late is asked again", async () => {
  vi.useFakeTimers();
  const bridge = new CryptoBridge("/assets/crypto-worker.abc.js");
  const late = bridge.unlock(KEY).catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(10_500);
  expect(await late).toBe(NOT_THERE);
  listeners.message!({ data: { type: "unlocked" } });
  const again = bridge.unlock(KEY);
  listeners.message!({ data: { type: "unlocked" } });
  await again;
  expect(sent).toHaveLength(2);
});

it("an answer in time leaves nothing behind that could end the worker later", async () => {
  vi.useFakeTimers();
  const bridge = new CryptoBridge("/assets/crypto-worker.abc.js");
  const unlocked = bridge.unlock(KEY);
  listeners.message!({ data: { type: "unlocked" } });
  await unlocked;
  await vi.advanceTimersByTimeAsync(60_000);
  const again = bridge.unlock(KEY);
  listeners.message!({ data: { type: "unlocked" } });
  await again;
});
