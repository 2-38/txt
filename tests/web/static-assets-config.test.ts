/**
 * Files are sent by the asset layer without the Worker in between, so the
 * first load does not wait for it; only what is missing reaches the Worker,
 * which decides between the shell and a 404 (spec §14).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the asset layer", () => {
  it.each(["wrangler.jsonc", "config/wrangler.dev.jsonc"])("%s: answers with files only, and leaves the rest to the Worker", (name) => {
    const text = readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");
    const { assets } = JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as { assets: Record<string, unknown> };
    expect(assets.not_found_handling).toBe("none");
    expect(assets.run_worker_first).toEqual(["/api/*", "/_local/*", "/.well-known/*"]);
  });
});
