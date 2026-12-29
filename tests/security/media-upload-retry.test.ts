import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CryptoBridge } from "../../apps/web/src/app/crypto-bridge.ts";

const mediaId = "11111111-1111-4111-8111-111111111111";
const documentId = "22222222-2222-4222-8222-222222222222";
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** Parts go by XMLHttpRequest (their progress is watched); here it hands them to the stubbed `fetch` as well. */
class PartRequest {
  upload = {};
  status = 0;
  responseText = "";
  onload?: () => void;
  onerror?: () => void;
  onloadend?: () => void;
  private url = "";
  private method = "";
  private readonly headers: Record<string, string> = {};
  private readonly controller = new AbortController();
  open(method: string, url: string): void { Object.assign(this, { method, url }); }
  setRequestHeader(name: string, value: string): void { this.headers[name] = value; }
  abort(): void { this.controller.abort(); }
  send(body: BodyInit): void {
    void fetch(this.url, { method: this.method, headers: this.headers, body, signal: this.controller.signal })
      .then(async (response) => {
        this.responseText = await response.text();
        this.status = response.status;
        this.onload?.();
      })
      .catch(() => { if (!this.controller.signal.aborted) this.onerror?.(); })
      .finally(() => this.onloadend?.());
  }
}

let uploadFile: typeof import("../../apps/web/src/app/media.ts").uploadFile;
beforeEach(async () => {
  vi.stubGlobal("XMLHttpRequest", PartRequest);
  vi.resetModules(); // each test is a page of its own: a page remembers what it still has to give back
  ({ uploadFile } = await import("../../apps/web/src/app/media.ts"));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function upload(signal = new AbortController().signal, accountId = "account") {
  // 転送再試行だけを検証する。暗号ワーカー境界は固定サイズの暗号文fixture。
  const encryptChunk = vi.fn(async () => new Uint8Array(48).fill(7));
  const promise = uploadFile({
    file: new File([new Uint8Array(32)], "fixture.mp4", { type: "video/mp4" }),
    kind: "video", documentId, accountId,
    bridge: { encryptChunk } as unknown as CryptoBridge,
    signal, onProgress: vi.fn(), onStarted: vi.fn(),
  });
  return { promise, encryptChunk };
}

function installFetch(statuses: number[]) {
  const bodies: BodyInit[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/parts/1")) {
      bodies.push(init!.body!);
      const status = statuses.shift() ?? 200;
      return json({ error: { code: status === 409 ? "PART_CONFLICT" : "UPLOAD_FAILED" } }, status);
    }
    if (url.endsWith("/complete")) return json({ mediaId, state: "ready" });
    if (init?.method === "DELETE") return json({ ok: true, released: true });
    return json({ mediaId, partCount: 1, partBytes: 8_388_736, cipherBytes: 48 }, 201);
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, bodies };
}


function installBusyPollFetch(poll: (attempt: number) => Promise<Response> | Response, lostResponse = false) {
  const bodies: BodyInit[] = [];
  const partTimes: number[] = [];
  const pollTimes: number[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/parts/1")) {
      bodies.push(init!.body!);
      partTimes.push(Date.now());
      if (lostResponse && bodies.length === 1) throw new TypeError("response lost");
      return json({ error: { code: "PART_BUSY" } }, 409);
    }
    if (init?.method === "GET" && url.endsWith(mediaId)) {
      pollTimes.push(Date.now());
      return poll(pollTimes.length);
    }
    if (init?.method === "DELETE") return json({ ok: true, released: true });
    if (url.endsWith("/complete")) return json({ mediaId, state: "ready" });
    return json({ mediaId, partCount: 1, cipherBytes: 48 }, 201);
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, bodies, partTimes, pollTimes };
}

const accepted = () => json({ mediaId, state: "uploading", acceptedParts: [{ partNumber: 1, bytes: 48 }] });

function cleanupCalls(fetch: ReturnType<typeof installBusyPollFetch>["fetch"]) {
  return fetch.mock.calls.filter(([url, init]) => url.endsWith(mediaId) && init?.method === "DELETE");
}

describe("spec: PART_BUSY status polling transient failures", () => {
  it("lost part response then poll network failure reconciles the same ciphertext", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const { bodies, pollTimes, partTimes } = installBusyPollFetch((attempt) => {
      if (attempt === 1) throw new TypeError("status network failure");
      return accepted();
    }, true);
    const { promise, encryptChunk } = upload();
    const result = promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ mediaId });
    expect(partTimes.map((time) => time - start)).toEqual([0, 1000]);
    expect(pollTimes.map((time) => time - start)).toEqual([2000, 4000]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(encryptChunk).toHaveBeenCalledTimes(1);
  });

  it("HTML 502 status response retries before parsing success JSON", async () => {
    vi.useFakeTimers();
    const { pollTimes, bodies } = installBusyPollFetch((attempt) => attempt === 1
      ? new Response("<html>Bad Gateway</html>", { status: 502 }) : accepted());
    const result = upload().promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ mediaId });
    expect(pollTimes).toHaveLength(2);
    expect(pollTimes[1]! - pollTimes[0]!).toBe(1000);
    expect(bodies).toHaveLength(1);
  });

  it.each([408, 429, 500, 503, 599])("HTTP %i status failure retries within the part budget", async (status) => {
    vi.useFakeTimers();
    const { pollTimes, bodies } = installBusyPollFetch((attempt) => attempt === 1
      ? json({ error: { code: "STATUS_TEMPORARY" } }, status) : accepted());
    const result = upload().promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ mediaId });
    expect(pollTimes).toHaveLength(2);
    expect(bodies).toHaveLength(1);
  });

  it("permanent 403 with invalid error JSON fails as ApiRequestError and cleans up", async () => {
    vi.useFakeTimers();
    const { fetch, pollTimes, bodies } = installBusyPollFetch(() => new Response("<html>Forbidden</html>", { status: 403 }));
    const result = upload().promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ name: "ApiRequestError", status: 403, code: "HTTP_ERROR" });
    expect(pollTimes).toHaveLength(1);
    expect(bodies).toHaveLength(1);
    expect(cleanupCalls(fetch)).toHaveLength(1);
  });

  it("repeated polling failures exhaust two backoffs without resetting the budget", async () => {
    vi.useFakeTimers();
    const { fetch, pollTimes, bodies } = installBusyPollFetch(() => { throw new TypeError("status offline"); });
    const result = upload().promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toBeInstanceOf(TypeError);
    expect(pollTimes).toHaveLength(3);
    expect(pollTimes.slice(1).map((time, index) => time - pollTimes[index]!)).toEqual([1000, 2000]);
    expect(bodies).toHaveLength(1);
    expect(cleanupCalls(fetch)).toHaveLength(1);
  });

  it("lost part response consumes one of the two shared poll backoffs", async () => {
    vi.useFakeTimers();
    const { fetch, pollTimes, bodies } = installBusyPollFetch(() => json({ error: { code: "STATUS_FAILED" } }, 503), true);
    const result = upload().promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ status: 503 });
    expect(pollTimes).toHaveLength(2);
    expect(pollTimes[1]! - pollTimes[0]!).toBe(2000);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(cleanupCalls(fetch)).toHaveLength(1);
  });

  it("abort during polling backoff stops every later poll and upload and cleans up", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { fetch, pollTimes, bodies } = installBusyPollFetch(() => {
      setTimeout(() => controller.abort(), 100);
      throw new TypeError("status offline");
    });
    const result = upload(controller.signal).promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(controller.signal.aborted).toBe(true);
    expect(pollTimes).toHaveLength(1);
    expect(bodies).toHaveLength(1);
    expect(cleanupCalls(fetch)).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/complete"))).toHaveLength(0);
  });
});

describe("spec: 大容量転送の一時的なパート失敗", () => {
  it("一時的な500を同一暗号文で再試行し、再暗号化しない", async () => {
    vi.useFakeTimers();
    const { bodies } = installFetch([500, 200]);
    const { promise, encryptChunk } = upload();
    const result = promise.then((value) => value, (error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ mediaId });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(encryptChunk).toHaveBeenCalledTimes(1);
  });

  it("失敗が続いても3回で打ち切る", async () => {
    vi.useFakeTimers();
    const { bodies } = installFetch([503, 503, 503, 200]);
    const { promise } = upload();
    const rejected = promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await rejected).toMatchObject({ status: 503 });
    expect(bodies).toHaveLength(3);
  });

  it.each([401, 403, 409, 413, 422])("HTTP %i は再試行しない", async (status) => {
    const { bodies } = installFetch([status, 200]);
    await expect(upload().promise).rejects.toMatchObject({ status });
    expect(bodies).toHaveLength(1);
  });

  it("spec: lost response then PART_BUSY reconciles acceptance without re-encryption", async () => {
    vi.useFakeTimers();
    const bodies: BodyInit[] = [];
    const signals: Array<AbortSignal | null | undefined> = [];
    const controller = new AbortController();
    let polls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/parts/1")) {
        bodies.push(init!.body!);
        signals.push(init?.signal);
        if (bodies.length === 1) throw new TypeError("response lost");
        return json({ error: { code: "PART_BUSY", message: "retry later" } }, 409);
      }
      if (init?.method === "GET" && url.endsWith(mediaId)) {
        polls++;
        signals.push(init.signal);
        return json({ mediaId, state: "uploading", acceptedParts: [{ partNumber: 1, bytes: 48 }] });
      }
      if (url.endsWith("/complete")) return json({ mediaId, state: "ready" });
      return json({ mediaId, partCount: 1, cipherBytes: 48 }, 201);
    }));
    const { promise, encryptChunk } = upload(controller.signal);
    const result = promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ mediaId });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toBe(bodies[1]);
    expect(encryptChunk).toHaveBeenCalledTimes(1);
    expect(polls).toBe(1);
    // Each can be stopped; that a stop reaches the one under way is tested below.
    expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  it("spec: persistent PART_BUSY terminates with bounded retries using the same encrypted buffer", async () => {
    vi.useFakeTimers();
    const bodies: BodyInit[] = [];
    let polls = 0;
    const startTime = Date.now();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/parts/1")) {
        bodies.push(init!.body!);
        return json({ error: { code: "PART_BUSY" } }, 409);
      }
      if (init?.method === "GET" && url.endsWith(mediaId)) {
        polls++;
        return json({ mediaId, state: "uploading", acceptedParts: [] });
      }
      return json({ mediaId, partCount: 1, cipherBytes: 48 }, 201);
    }));
    const { promise, encryptChunk } = upload();
    const result = promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ status: 409, code: "PART_BUSY" });
    expect(polls).toBeGreaterThan(0);
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.length).toBeLessThanOrEqual(17);
    expect(Date.now() - startTime).toBeLessThanOrEqual(65_000);
    expect(bodies.every((body) => body === bodies[0])).toBe(true);
    expect(encryptChunk).toHaveBeenCalledTimes(1);
  });

  it("spec: abort during PART_BUSY backoff stops retries and sends cleanup DELETE", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/parts/1")) {
        setTimeout(() => controller.abort(), 100);
        return json({ error: { code: "PART_BUSY" } }, 409);
      }
      if (init?.method === "DELETE") return json({ ok: true, released: true });
      return json({ mediaId, partCount: 1, cipherBytes: 48 }, 201);
    });
    vi.stubGlobal("fetch", fetch);
    const result = upload(controller.signal).promise.catch((error: Error) => error);
    await vi.runAllTimersAsync();
    expect(await result).toMatchObject({ name: "AbortError" });
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/parts/1"))).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url, init]) => url.endsWith(mediaId) && init?.method === "DELETE")).toHaveLength(1);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "GET")).toHaveLength(0);
  });

  it("取消は送信中のfetchにも伝わり、次のパートを送らない", async () => {
    const controller = new AbortController();
    let partSignal: AbortSignal | null | undefined;
    let started!: () => void;
    const partStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/parts/1")) {
        partSignal = init?.signal;
        started();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      if (init?.method === "DELETE") return json({ ok: true, released: true });
      return json({ mediaId, partCount: 1, partBytes: 8_388_736, cipherBytes: 48 }, 201);
    }));
    const { promise } = upload(controller.signal);
    const rejected = promise.catch((error: Error) => error);
    await partStarted;
    // REDでもハングせず、実際にsignal未配線であることを先に検出する。
    expect(partSignal).toBeInstanceOf(AbortSignal);
    controller.abort();
    expect(partSignal!.aborted).toBe(true);
    expect(await rejected).toMatchObject({ name: "AbortError" });
  });

  it("a stop reaches the question about a busy part as well", async () => {
    const controller = new AbortController();
    let pollSignal: AbortSignal | null | undefined;
    let asked!: () => void;
    const polling = new Promise<void>((resolve) => { asked = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/parts/1")) return json({ error: { code: "PART_BUSY" } }, 409);
      if (init?.method === "GET") {
        pollSignal = init.signal;
        asked();
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        });
      }
      if (init?.method === "DELETE") return json({ ok: true, released: true });
      return json({ mediaId, partCount: 1, partBytes: 8_388_736, cipherBytes: 48 }, 201);
    }));
    const rejected = upload(controller.signal).promise.catch((error: Error) => error);
    await polling;
    controller.abort();
    expect(pollSignal!.aborted).toBe(true);
    expect(await rejected).toMatchObject({ name: "AbortError" });
  });
});

describe("spec: an upload whose start is not answered", () => {
  it("is asked for again under the same id, so that the room it holds is used and not lost", async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    const cancelled: string[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith("/parts/1")) return Promise.resolve(json({}));
      if (url.endsWith("/complete")) return Promise.resolve(json({ mediaId, state: "ready" }));
      if (init?.method === "DELETE") { cancelled.push(url); return Promise.resolve(json({ ok: true, released: true })); }
      asked.push((JSON.parse(init!.body as string) as { clientUploadId: string }).clientUploadId);
      if (asked.length > 1) return Promise.resolve(json({ mediaId, partCount: 1, partBytes: 8_388_736, cipherBytes: 48, replayed: true }));
      return new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
    }));
    const { promise } = upload();
    const ended = promise.then(({ mediaId: id }) => id, (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await ended).toBe(mediaId);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe(asked[0]);
    expect(cancelled).toEqual([]);
  });

  it("is still found, and given back, when it was stopped meanwhile", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { fetch } = installFetch([]);
    const answer = fetch.getMockImplementation()!;
    let starts = 0;
    fetch.mockImplementation(async (url, init) => {
      if (url.endsWith("/uploads") && (starts += 1) === 1) { controller.abort(); throw new TypeError("network"); }
      return answer(url, init);
    });
    const ended = upload(controller.signal).promise.catch((error: Error) => error.name);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await ended).toBe("AbortError");
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("ends when nobody answers, and at once when it is refused", async () => {
    vi.useFakeTimers();
    for (const [answer, starts] of [
      [() => Promise.reject(new TypeError("network")), 3], [() => Promise.resolve(json({ error: { code: "FULL" } }, 413)), 2], // the one before is asked about first
    ] as const) {
      const fetch = vi.fn(answer);
      vi.stubGlobal("fetch", fetch);
      const ended = upload().promise.catch(() => "failed");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await ended).toBe("failed");
      expect(fetch).toHaveBeenCalledTimes(starts);
    }
  });
});

/** A server that keeps count of the room it holds; `lose` answers whether the reply to a request gets lost. */
function serverOfUploads(lose: (step: string) => boolean = () => false) {
  const rows = new Map<string, { mediaId: string; state: string; looks: number }>();
  const log: string[] = [];
  const server = {
    rows, log, firstState: "uploading", completes: "ready",
    /** How many it holds at most, how often it still fails to clean up, and whether it is of the version before. */
    room: Infinity, failures: 0, isEarlier: false,
    /** What a look at an upload finds: it may have gone on by itself. */
    look: (_row: { state: string; looks: number }): void => undefined,
  };
  const find = (id: string) => [...rows.values()].find((row) => row.mediaId === id);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const [, id, rest] = /uploads(?:\/([^/?]+))?(?:\/(\w+))?/.exec(url)!;
    const step = id === undefined ? "start" : rest ?? (init?.method === "DELETE" ? "cancel" : "look");
    log.push(step);
    let answer: Response;
    if (step === "start") {
      const { clientUploadId } = JSON.parse(init!.body as string) as { clientUploadId: string };
      if (!rows.has(clientUploadId) && rows.size >= server.room) return json({ error: { code: "PAYLOAD_TOO_LARGE" } }, 413);
      if (rows.get(clientUploadId)?.state === "deleting") return json({ error: { code: "UPLOAD_CANCELLED" } }, 409);
      const row = rows.get(clientUploadId) ?? { mediaId: crypto.randomUUID(), state: server.firstState, looks: 0 };
      rows.set(clientUploadId, row);
      answer = json({ mediaId: row.mediaId, state: row.state, partCount: 1, partBytes: 8_388_736, cipherBytes: 48 });
    } else {
      const row = find(id!);
      if (!row) return json({ error: { code: "NOT_FOUND" } }, 404);
      if (step === "look") { row.looks += 1; server.look(row); }
      if (step === "parts" && row.state !== "uploading") return json({ error: { code: "CONFLICT" } }, 409);
      if (step === "complete") {
        if (row.state !== "uploading" && row.state !== "ready") return json({ error: { code: "CONFLICT" } }, 409);
        row.state = server.completes;
      }
      if (step === "cancel") {
        if (row.state === "ready" || row.state === "completing" || (server.isEarlier && row.state === "deleting")) {
          return json({ error: { code: "CONFLICT" } }, 409);
        }
        const released = server.failures === 0;
        if (released) for (const [key, value] of rows) { if (value === row) rows.delete(key); }
        else { server.failures -= 1; row.state = "deleting"; }
        if (lose(step)) throw new TypeError("network");
        return json(server.isEarlier ? { ok: true } : { ok: true, released });
      }
      answer = json({ mediaId: row.mediaId, state: row.state, acceptedParts: [] });
    }
    if (lose(step)) throw new TypeError("network");
    return answer;
  }));
  return server;
}
const outcome = (promise: Promise<{ mediaId: string }>) => promise.then(({ mediaId: id }) => id, (error: Error) => error.name);

describe("spec: an upload that the server is still preparing", () => {
  it("gets its first part when it can take one", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads();
    server.firstState = "creating";
    server.look = (row) => { if (row.looks === 3) row.state = "uploading"; };
    const ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await ended).toBe([...server.rows.values()][0]!.mediaId);
    expect(server.log).toEqual(["start", "look", "look", "look", "parts", "complete"]);
  });

  it("is given back when it never can, and at once when it is stopped or gone", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads();
    server.firstState = "creating";
    let ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(await ended).toBe("ApiRequestError");
    expect(server.rows.size).toBe(0);

    const controller = new AbortController();
    ended = outcome(upload(controller.signal).promise);
    await vi.advanceTimersByTimeAsync(1_500);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await ended).toBe("AbortError");
    expect(server.rows.size).toBe(0);

    server.look = (row) => { row.state = "deleting"; };
    ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await ended).toBe("ApiRequestError");
  });
});

describe("spec: an upload whose end is not answered", () => {
  it("has arrived when the server says so, and is not sent again", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads((step) => step === "complete");
    const ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await ended).toBe([...server.rows.values()][0]!.mediaId);
    expect(server.log).toEqual(["start", "parts", "complete", "look"]);
  });

  it("is waited for while the server puts it together, also when a look at it fails", async () => {
    vi.useFakeTimers();
    let lost = 0;
    const server = serverOfUploads((step) => step === "complete" || (step === "look" && (lost += 1) <= 4));
    server.completes = "completing";
    server.look = (row) => { if (row.looks === 8) row.state = "ready"; };
    const ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await ended).toBe([...server.rows.values()][0]!.mediaId);
    expect(server.log.filter((step) => step === "complete" || step === "cancel")).toEqual(["complete"]);
  });

  it("is asked for again when the request never arrived", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads();
    const answer = vi.mocked(fetch).getMockImplementation()!;
    let sent = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith("/complete") && (sent += 1) === 1) throw new TypeError("network");
      return answer(url, init);
    });
    const ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await ended).toBe([...server.rows.values()][0]!.mediaId);
    expect(sent).toBe(2);
  });

  it("ends after a while, when it is stopped, and at once when it is refused", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads((step) => step === "complete");
    server.completes = "completing";
    let ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await ended).toBe("ApiRequestError");

    const controller = new AbortController();
    ended = outcome(upload(controller.signal).promise);
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await ended).toBe("AbortError");

    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => String(url).endsWith("/complete")
      ? json({ error: { code: "OBJECT_SIZE_MISMATCH" } }, 409) : answer(url, init));
    server.log.length = 0;
    ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(0);
    expect(await ended).toBe("ApiRequestError");
    expect(server.log.slice(server.log.indexOf("parts"))).toEqual(["parts", "cancel"]);
  });
});

describe("spec: the room of an upload whose start was never answered", () => {
  it("is given back before the next file asks for some", async () => {
    vi.useFakeTimers();
    let isCut = true;
    const server = serverOfUploads(() => isCut);
    let ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await ended).toBe("TypeError");
    expect(server.rows.size).toBe(1);
    const [lost] = server.rows.keys();

    // Still no answer: it is not forgotten.
    ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await ended).toBe("TypeError");
    expect(server.rows.size).toBe(2);

    isCut = false;
    server.log.length = 0;
    ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await ended).not.toBe("TypeError");
    expect(server.rows.has(lost!)).toBe(false);
    expect([...server.rows.values()].map(({ state }) => state)).toEqual(["ready"]);
    expect(server.log.slice(0, 5).sort()).toEqual(["cancel", "cancel", "start", "start", "start"]);
    expect(server.log[4]).toBe("start");

    server.log.length = 0; // and not a second time
    ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(10_000);
    await ended;
    expect(server.log).toEqual(["start", "parts", "complete"]);
  });

  it("is asked for by its own account only", async () => {
    vi.useFakeTimers();
    let isCut = true;
    const server = serverOfUploads(() => isCut);
    const run = async (accountId: string) => {
      const ended = outcome(upload(undefined, accountId).promise);
      await vi.advanceTimersByTimeAsync(10_000);
      return ended;
    };
    expect(await run("one")).toBe("TypeError");
    const [lost] = server.rows.keys();
    isCut = false;
    server.log.length = 0;
    await run("two");
    expect(server.log).toEqual(["start", "parts", "complete"]);
    expect(server.rows.has(lost!)).toBe(true);
    await run("one");
    expect(server.rows.has(lost!)).toBe(false);
  });
});

describe("spec: the room of an upload that was cancelled", () => {
  /** An upload that is stopped as soon as it has its place. */
  async function stopped(server: ReturnType<typeof serverOfUploads>): Promise<void> {
    const controller = new AbortController();
    const state = server.firstState;
    server.firstState = "creating";
    const ended = outcome(upload(controller.signal).promise);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(await ended).toBe("AbortError");
    server.firstState = state;
  }
  const next = async () => {
    const ended = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(10_000);
    return ended;
  };

  it("is asked back for until the server has given it back, and only then forgotten", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads();
    server.room = 1;
    server.failures = 2;
    await stopped(server);
    const [held] = [...server.rows.values()];
    expect(held!.state).toBe("deleting");
    server.log.length = 0;
    expect(await next()).toBe("ApiRequestError"); // still no room
    expect(server.log).toEqual(["cancel", "start"]);
    server.log.length = 0;
    expect(await next()).not.toBe(held!.mediaId);
    expect(server.log).toEqual(["cancel", "start", "parts", "complete"]);
    expect([...server.rows.values()].map(({ state }) => state)).toEqual(["ready"]);
    server.room = 2;
    server.log.length = 0;
    await next();
    expect(server.log).toEqual(["start", "parts", "complete"]);
  });

  it("is found again when the answer to cancelling was lost", async () => {
    vi.useFakeTimers();
    let isCut = true;
    const server = serverOfUploads((step) => isCut && step === "cancel");
    server.failures = 1;
    await stopped(server);
    isCut = false;
    server.log.length = 0;
    await next();
    expect(server.log).toEqual(["cancel", "start", "parts", "complete"]);
    // Given back already: the server does not know it any more.
    isCut = true;
    await stopped(server);
    isCut = false;
    server.log.length = 0;
    await next();
    await next();
    expect(server.log).toEqual(["cancel", "start", "parts", "complete", "start", "parts", "complete"]);
  });

  it("is not taken for given back when a server of the version before only says that it was cancelled", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads();
    server.isEarlier = true;
    server.room = 1;
    await stopped(server);
    server.log.length = 0;
    await next();
    expect(server.log).toEqual(["start", "parts", "complete"]);

    server.rows.clear();
    server.failures = 1;
    await stopped(server);
    server.log.length = 0;
    expect(await next()).toBe("ApiRequestError");
    expect(server.log).toEqual(["cancel", "look", "start"]);
    server.isEarlier = false; // the new one can clean up
    expect(await next()).not.toBe("ApiRequestError");
  });

  it("is waited for by every file that comes meanwhile", async () => {
    vi.useFakeTimers();
    const server = serverOfUploads();
    const answer = vi.mocked(fetch).getMockImplementation()!;
    let arrive!: () => void;
    let held = new Promise<void>((resolve) => { arrive = resolve; });
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (init?.method === "DELETE") await held;
      return answer(url, init);
    });
    server.room = 1;
    // While it is being cancelled another file is chosen.
    const controller = new AbortController();
    server.firstState = "creating";
    const first = outcome(upload(controller.signal).promise);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    server.firstState = "uploading";
    const second = outcome(upload().promise);
    await vi.advanceTimersByTimeAsync(100);
    expect(server.log).toEqual(["start"]);
    server.failures = 1;
    arrive();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBe("AbortError");
    expect(await second).toBe("ApiRequestError"); // the clean-up failed
    expect(server.log).toEqual(["start", "cancel", "start"]);

    // Two files ask for it back at once: it is asked for once, and both go on.
    server.room = 2;
    server.log.length = 0;
    held = new Promise<void>((resolve) => { arrive = resolve; });
    const both = [outcome(upload().promise), outcome(upload().promise)];
    await vi.advanceTimersByTimeAsync(100);
    expect(server.log).toEqual([]);
    arrive();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.all(both)).not.toContain("ApiRequestError");
    expect(server.log.filter((step) => step === "cancel")).toHaveLength(1);
  });
});
