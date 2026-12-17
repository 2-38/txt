import { describe, expect, it } from "vitest";
import {
  assertWriteRequestAllowed,
  isAllowedOrigin,
  readSessionToken,
} from "../../apps/worker/src/auth/sessions.ts";
import { ApiError } from "../../apps/worker/src/errors.ts";
import type { Env } from "../../apps/worker/src/types.ts";

const env = { APP_ORIGIN: "https://txt.2-38.com" } as Env;
const devEnv = { APP_ORIGIN: "http://127.0.0.1:8799" } as Env;

describe("Web-only session transport", () => {
  it("accepts the unchanged browser cookie transport", () => {
    expect(readSessionToken(new Request(env.APP_ORIGIN, {
      headers: { cookie: "__Host-txt_session=synthetic-session" },
    }), env)).toEqual({ token: "synthetic-session", via: "cookie" });
  });

  it("ignores empty or unprefixed session cookies in production and preserves values with '='", () => {
    expect(readSessionToken(new Request(env.APP_ORIGIN, {
      headers: { cookie: "__Host-txt_session=" },
    }), env)).toBeNull();
    expect(readSessionToken(new Request(env.APP_ORIGIN, {
      headers: { cookie: "txt_session=unprefixed-only" },
    }), env)).toBeNull();
    expect(readSessionToken(new Request(env.APP_ORIGIN, {
      headers: { cookie: "other=1; __Host-txt_session=abc=def==; theme=dark" },
    }), env)).toEqual({ token: "abc=def==", via: "cookie" });
  });

  it.each([undefined, "Bearer synthetic-session", "Basic synthetic-session"])(
    "does not authenticate Authorization transport %s", (authorization) => {
      const headers = new Headers();
      if (authorization !== undefined) headers.set("authorization", authorization);
      expect(readSessionToken(new Request(env.APP_ORIGIN, { headers }), env)).toBeNull();
    },
  );

  it("rejects mixed Authorization and cookie instead of falling back to the cookie", () => {
    expect(readSessionToken(new Request(env.APP_ORIGIN, {
      headers: { cookie: "__Host-txt_session=synthetic-session", authorization: "Bearer synthetic-session" },
    }), env)).toBeNull();
  });

  it("enforces exact origin matching in production and loopback origins only in http dev mode", () => {
    expect(isAllowedOrigin("https://txt.2-38.com", env)).toBe(true);
    expect(isAllowedOrigin("https://txt.2-38.com.evil.example", env)).toBe(false);
    expect(isAllowedOrigin("http://localhost:5173", env)).toBe(false);
    expect(isAllowedOrigin(null, env)).toBe(false);

    expect(isAllowedOrigin("http://127.0.0.1:8799", devEnv)).toBe(true);
    expect(isAllowedOrigin("http://localhost:5173", devEnv)).toBe(true);
    expect(isAllowedOrigin("https://evil.example", devEnv)).toBe(false);
  });

  it("requires both an allowed Origin and exact X-Txt-Request: 1 marker for cookie writes", () => {
    const valid = new Request(env.APP_ORIGIN, {
      method: "POST",
      headers: { origin: env.APP_ORIGIN, "x-txt-request": "1" },
    });
    expect(() => assertWriteRequestAllowed(valid, "cookie", env)).not.toThrow();

    const wrongOrigin = new Request(env.APP_ORIGIN, {
      method: "POST",
      headers: { origin: "https://evil.example", "x-txt-request": "1" },
    });
    try {
      assertWriteRequestAllowed(wrongOrigin, "cookie", env);
      expect.unreachable("expected ORIGIN_REJECTED");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(403);
      expect((error as ApiError).code).toBe("ORIGIN_REJECTED");
      expect((error as ApiError).message).not.toContain("evil.example");
    }

    for (const marker of [undefined, "0", "true", "2"]) {
      const headers = new Headers({ origin: env.APP_ORIGIN });
      if (marker !== undefined) headers.set("x-txt-request", marker);
      const req = new Request(env.APP_ORIGIN, { method: "POST", headers });
      expect(() => assertWriteRequestAllowed(req, "cookie", env)).toThrowError(
        expect.objectContaining({ status: 403, code: "CSRF_REQUIRED" }),
      );
    }
  });
});
