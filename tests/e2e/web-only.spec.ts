import { expect, test } from "@playwright/test";

const BASE = process.env.TXT_BASE_URL ?? "http://localhost:8799";

for (const path of ["/.well-known/apple-app-site-association", "/.well-known/assetlinks.json"]) {
  test(`spec: ブラウザで${path}へ移動しても関連付けやSPAを配信しない`, async ({ page }) => {
    // 実ナビゲーションを使い、Workerを迂回するアセットルーターも検証する。
    const response = await page.goto(`${BASE}${path}`);
    expect(response).not.toBeNull();
    expect(response!.status()).toBe(404);
    expect(response!.headers()["cache-control"]).toContain("no-store");
    expect(response!.headers()["content-type"]).toContain("text/plain");
    expect(await response!.text()).toBe("not found");
  });
}

test("spec: Web専用化後もルートとOGP・ホーム画面アイコンを配信する", async ({ page, request }) => {
  const root = await page.goto(BASE);
  expect(root!.status()).toBe(200);
  await expect(page.locator("#gate")).toBeVisible();
  await expect(page.getByRole("button", { name: "はじめて使う" })).toBeVisible();
  for (const path of ["/og.png", "/apple-touch-icon.png"]) {
    const response = await request.get(`${BASE}${path}`, { headers: { "Sec-Fetch-Mode": "navigate" } });
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("image/png");
  }
});

test("spec: /assets/ に無いファイルは、ページにも保存されるものにもならない", async ({ page, request }) => {
  const root = await request.get(BASE);
  const [bundle] = /\/assets\/app\.[A-Z0-9]+\.js/.exec(await root.text())!;
  // Asked for as a script, and opened as a page: the asset router treats the two differently.
  for (const headers of [{ "Sec-Fetch-Mode": "no-cors" }, { "Sec-Fetch-Mode": "navigate" }]) {
    const missing = await request.get(`${BASE}/assets/app.GONE0000.js`, { headers });
    expect(missing.status()).toBe(404);
    expect(missing.headers()["cache-control"]).toBe("no-store");
    expect(missing.headers()["content-type"]).toContain("text/plain");
    expect(await missing.text()).toBe("not found");
    const there = await request.get(`${BASE}${bundle}`, { headers });
    expect(there.status()).toBe(200);
    expect(there.headers()).toMatchObject({
      "cache-control": "public, max-age=31536000, immutable",
      "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff",
    });
    expect(there.headers()["content-type"]).toContain("javascript");
  }
  // Any other address still opens the app.
  const other = await page.goto(`${BASE}/somewhere`);
  expect(other!.status()).toBe(200);
  expect(other!.headers()["cache-control"]).toBe("no-store");
  await expect(page.getByRole("button", { name: "はじめて使う" })).toBeVisible();
});

for (const navigate of [false, true]) {
  test(`spec: ${navigate ? "ナビゲーション" : "通常GET"}でもAPIとローカルメディアをSPAへ迂回しない`, async ({ request }) => {
    const headers: Record<string, string> = navigate ? { "Sec-Fetch-Mode": "navigate" } : {};
    for (const [path, status, type] of [
      ["/api/v1/health", 200, "application/json"],
      ["/api/v1/session", 401, "application/json"],
      ["/api/v1/does-not-exist", 404, "application/json"],
      ["/_local/media/x", 404, "text/plain"],
    ] as const) {
      const response = await request.get(`${BASE}${path}`, { headers });
      expect(response.status(), path).toBe(status);
      expect(response.headers()["content-type"], path).toContain(type);
      expect(response.headers()["cache-control"], path).toContain("no-store");
      if (path === "/api/v1/health") expect((await response.json()).ok).toBe(true);
      else if (type === "application/json") expect(await response.json()).toHaveProperty("error");
      else expect(await response.text()).toBe("not found");
    }
  });
}
