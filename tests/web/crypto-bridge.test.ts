/**
 * A crypto worker that was ended never answers. Whoever asks it for something
 * must hear so instead of waiting: a lock may arrive while the key of a sheet
 * is still being derived for it (spec §6.4, §21).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CryptoBridge } from "../../apps/web/src/app/crypto-bridge.ts";

const sent: unknown[] = [];
const KEY = { vaultKey: new Uint8Array(32), accountId: "account-a", documentId: "sheet-a", keyVersion: 1 };

beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal("document", { baseURI: "https://txt.example.test/" });
  vi.stubGlobal("Worker", class {
    addEventListener(): void {}
    postMessage(data: unknown): void { sent.push(data); }
    terminate(): void { sent.push("ended"); }
  });
});
afterEach(() => vi.unstubAllGlobals());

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
