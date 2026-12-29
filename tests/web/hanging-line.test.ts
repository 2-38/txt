/**
 * A line that hangs (spec §10.6): a request that is never answered ends by
 * itself, like one without a connection, so that what waits behind it goes on.
 * A slow line is not one that hangs: what moves is left alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "../../apps/web/src/app/api.ts";
import { errorText } from "../../apps/web/src/app/errors.ts";

const never = (init?: RequestInit): Promise<Response> => new Promise((_, reject) => {
  init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
});
const json = (value: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json", etag: '"e"' }, ...init });

/** How long it took, and how it ended. */
async function outcome(request: Promise<unknown>, limit: number): Promise<{ after: number; error: unknown } | "waiting"> {
  const start = Date.now();
  let result: { after: number; error: unknown } | "waiting" = "waiting";
  request.then(() => { result = { after: Date.now() - start, error: null }; }, (error: unknown) => { result = { after: Date.now() - start, error }; });
  for (let passed = 0; passed < limit && result === "waiting"; passed += 1_000) await vi.advanceTimersByTimeAsync(1_000);
  return result;
}

describe("a request that is never answered", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each([
    ["a save", () => api.putDocument({ ciphertext: "short" }, '"e"')],
    ["a save of an extra sheet", () => api.putDocument({ ciphertext: "short" }, '"e"', "sheet")],
    ["the document", () => api.document('"e"')],
    ["the list of sheets", () => api.sheets()],
    ["the session", () => api.session()],
    ["logging out", () => api.endSession()],
    ["a link that names the one before it", () => api.publishShare("sheet", "read", { id: "new", publicKey: "key", replaces: null, ended: 0 })],
    ["turning off a link by its name", () => api.revokeShare("sheet", "read", "link")],
  ])("spec: %s is given up like one without a connection", async (_, request) => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => never(init)));
    const ended = await outcome(request(), 60_000);
    expect(ended).not.toBe("waiting");
    const { after, error } = ended as { after: number; error: unknown };
    expect(after).toBeLessThanOrEqual(31_000);
    // The words for it are the ones there are, and nothing takes it for an answer of the server.
    expect(error).toBeInstanceOf(TypeError);
    expect(errorText(error)).toBe("サーバーに接続できません。");
  });

  it("spec: also where the browser has its own word for what was ended", async () => {
    // Safari: "AbortError: Fetch is aborted", whatever reason was given.
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Fetch is aborted", "AbortError")));
    })));
    const ended = await outcome(api.sheets(), 60_000);
    expect(errorText((ended as { error: unknown }).error)).toBe("サーバーに接続できません。");
  });

  it("spec: so is an answer that stops in the middle", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"sheets":'));
        init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason)); // as `fetch` does
      },
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const ended = await outcome(api.sheets(), 60_000);
    expect((ended as { error: unknown }).error).toBeInstanceOf(TypeError);
  });

  it("spec: a refusal is one, though what the server says about it never comes through", async () => {
    for (const status of [401, 413, 422]) {
      for (const isCutOff of [true, false]) {
        vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":'));
            if (isCutOff) controller.error(new TypeError("network error"));
            else init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
          },
        }), { status, headers: { "content-type": "application/json" } })));
        const ended = await outcome(api.putDocument({ ciphertext: "short" }, '"e"'), 60_000);
        expect((ended as { error: unknown }).error).toMatchObject({ status });
      }
    }
  });

  it("spec: an answer that goes on arriving is waited for, however slowly it comes", async () => {
    const letters = [...JSON.stringify({ sheets: [], limit: 8 })];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        const next = letters.shift();
        if (next === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(next));
      },
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const answer = api.sheets();
    const ended = await outcome(answer, 600_000);
    expect((ended as { after: number }).after).toBeGreaterThan(100_000);
    expect(await answer).toEqual({ sheets: [], limit: 8 });
  });

  it("spec: a long sheet on a slow line gets the time it needs", async () => {
    // 1 MiB of text at 8 KB/s.
    const seconds = 175;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => Promise.race([
      never(init),
      new Promise<Response>((resolve) => setTimeout(() => resolve(json({ etag: '"f"' })), seconds * 1_000)),
    ])));
    const ended = await outcome(api.putDocument({ ciphertext: "x".repeat(1_400_000) }, '"e"'), 600_000);
    expect(ended).toMatchObject({ error: null });
  });

  it("spec: what cannot simply be done again is not cut off: nobody could tell whether it was done", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => never(init)));
    for (const request of [
      () => api.registerVerify({}), () => api.bootstrap({}), () => api.credentialAddVerify({}), () => api.credentialActivate({}),
      () => api.rotateRecovery({}), () => api.recoveryComplete({}), () => api.deleteAccount("id"),
      () => api.restoreSheet("sheet", '"e"', "mutation", {}), () => api.setSheetHidden("sheet", true),
      // A server of the version before is told no names: arriving late, these would end a link made since.
      () => api.publishShare("sheet", "read", { id: "new", publicKey: "key" }), () => api.revokeShare("sheet", "read"),
    ]) expect(await outcome(request(), 120_000)).toBe("waiting");
  });

  it("answers without content still come through", async () => {
    const unchanged = new Response(null, { status: 304 });
    vi.stubGlobal("fetch", vi.fn(async () => unchanged));
    expect(await api.document('"e"')).toEqual({ notModified: true, etag: '"e"' });
    // Some browsers show an empty stream where there is no content.
    Object.defineProperty(unchanged, "body", { value: new ReadableStream({ start: (controller) => controller.close() }) });
    expect(await api.document('"e"')).toEqual({ notModified: true, etag: '"e"' });
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: { code: "NOPE", message: "no" } }, { status: 409 })));
    await expect(api.sheets()).rejects.toMatchObject({ status: 409, code: "NOPE" });
    expect(vi.getTimerCount()).toBe(0); // nothing goes on ticking
  });
});

/** As much of XMLHttpRequest as an upload needs; the test moves the bytes. */
class Line {
  static last: Line;
  upload: { onprogress?: () => void; onload?: () => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  onloadend?: () => void;
  status = 0;
  responseText = "";
  headers: Record<string, string> = {};
  sent: unknown;
  constructor() { Line.last = this; }
  open(method: string, url: string): void { this.headers.route = `${method} ${url}`; }
  setRequestHeader(name: string, value: string): void { this.headers[name] = value; }
  send(body: unknown): void { this.sent = body; }
  abort(): void { this.onabort?.(); this.onloadend?.(); }
  answer(status: number, body: string): void {
    this.status = status;
    this.responseText = body;
    this.onload?.();
    this.onloadend?.();
  }
}

describe("a part of a large file", () => {
  const part = new Uint8Array(8);
  beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("XMLHttpRequest", Line); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("spec: is sent for as long as something moves", async () => {
    const sending = api.uploadPart("m", 1, part);
    expect(Line.last.headers).toMatchObject({
      route: "PUT /api/v1/media/uploads/m/parts/1", "x-txt-request": "1", "content-type": "application/octet-stream",
    });
    expect(Line.last.sent).toBe(part);
    const moving = setInterval(() => Line.last.upload.onprogress?.(), 30_000);
    expect(await outcome(sending, 3_600_000)).toBe("waiting");
    clearInterval(moving);
    Line.last.answer(200, "{}");
    await expect(sending).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("spec: is given up when nothing has moved for a while, so that it is sent again", async () => {
    const ended = await outcome(api.uploadPart("m", 1, part), 300_000);
    expect((ended as { error: unknown }).error).toBeInstanceOf(TypeError);
    expect((ended as { after: number }).after).toBeGreaterThanOrEqual(60_000);
  });

  it("spec: a browser that tells no progress gives a slow line the time for a whole part", async () => {
    const sending = api.uploadPart("m", 1, new Uint8Array(8 * 1024 * 1024));
    expect(await outcome(sending, 1_200_000)).toBe("waiting"); // 7 KB/s
    Line.last.answer(200, "{}");
    await expect(sending).resolves.toBeUndefined();
  });

  it("is stopped by the person at once, and refused as the server says", async () => {
    const controller = new AbortController();
    const stopped = api.uploadPart("m", 1, part, controller.signal);
    controller.abort(new DOMException("stopped", "AbortError"));
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });

    const refused = api.uploadPart("m", 1, part);
    Line.last.answer(409, '{"error":{"code":"PART_BUSY","message":"busy"}}');
    await expect(refused).rejects.toMatchObject({ status: 409, code: "PART_BUSY" });
    const broken = api.uploadPart("m", 1, part);
    Line.last.onerror?.();
    Line.last.onloadend?.();
    await expect(broken).rejects.toBeInstanceOf(TypeError);
    expect(vi.getTimerCount()).toBe(0);
  });
});
