/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * What is answered for a file that is not there (spec §14). `_headers` lets a
 * browser keep everything under `/assets/` for a year, so a page must never be
 * sent under such a name: it would stand in for a script long after the
 * script is back.
 *
 * The asset layer is played by a stand-in. That the real one hands on what it
 * has by itself, and asks the Worker only for the rest, is a matter of the
 * configuration: see tests/web/static-assets-config.test.ts, and with the real
 * router tests/e2e/web-only.spec.ts.
 */
import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import worker from "../../apps/worker/src/index.ts";
import { SHELL_CSP } from "../../apps/worker/src/security-headers.ts";
import type { Env } from "../../apps/worker/src/types.ts";

const BASE = "https://txt.2-38.com";
const LONG = "public, max-age=31536000, immutable";
const FILES: Record<string, [type: string, cache: string, body: string]> = {
  "/": ["text/html; charset=utf-8", "no-store", "<!doctype html>"],
  "/assets/app.ABC123.js": ["text/javascript", LONG, "export {};"],
};

function get(path: string, init: RequestInit = {}) {
  const asked: string[] = [];
  const ASSETS = {
    fetch: async (request: Request) => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const file = FILES[pathname];
      // `_headers` goes by the name, whether the file is there or not.
      if (!file) return new Response(null, { status: 404, headers: pathname.startsWith("/assets/") ? { "cache-control": LONG } : {} });
      return new Response(request.method === "HEAD" ? null : file[2], {
        headers: { "content-type": file[0], "cache-control": file[1], "cross-origin-resource-policy": "same-origin", etag: '"1"' },
      });
    },
  } as unknown as Fetcher;
  return { asked, response: worker.fetch(new Request(`${BASE}${path}`, init), { ...(env as Env), ASSETS }, createExecutionContext()) };
}

describe("static files", () => {
  it.each([["GET", "/assets/app.GONE00.js"], ["GET", "/assets/"], ["HEAD", "/assets/cloth.GONE00.webp"]])(
    "spec: %s %s, which is not there, is a 404 that nobody keeps and no page", async (method, path) => {
      for (const headers of [new Headers(), new Headers({ "sec-fetch-mode": "navigate", accept: "text/html" })]) {
        const { asked, response } = get(path, { method, headers });
        const { status, headers: answer } = await response;
        expect(status).toBe(404);
        expect(answer.get("cache-control")).toBe("no-store");
        expect(answer.get("content-type")).toContain("text/plain");
        expect(answer.get("x-content-type-options")).toBe("nosniff");
        expect(await (await response).text()).toBe(method === "HEAD" ? "" : "not found");
        expect(asked).toEqual([path]);
      }
    });

  it("a file that is there keeps its long cache and its headers", async () => {
    const answer = await get("/assets/app.ABC123.js").response;
    expect(answer.status).toBe(200);
    expect(Object.fromEntries(answer.headers)).toMatchObject({
      "cache-control": LONG, "content-type": "text/javascript", "cross-origin-resource-policy": "same-origin", etag: '"1"',
    });
    expect(await answer.text()).toBe("export {};");
  });

  it("any other address still opens the app, and that page is not kept", async () => {
    for (const path of ["/", "/somewhere?from=mail", "/assetsomething"]) {
      const answer = await get(path).response;
      expect(answer.status, path).toBe(200);
      expect(answer.headers.get("cache-control"), path).toBe("no-store");
      expect(answer.headers.get("content-security-policy"), path).toBe(SHELL_CSP);
      expect(await answer.text(), path).toBe("<!doctype html>");
    }
  });
});
