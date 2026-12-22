import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertScopeAllowsRoute,
  assertWriteRequestAllowed,
  clearSessionCookie,
  isAllowedOrigin,
  readSessionToken,
  requireStepUp,
  sessionCookie,
  STEPUP_TTL_MS,
  type AuthContext,
} from "../../apps/worker/src/auth/sessions.ts";
import { ApiError } from "../../apps/worker/src/errors.ts";
import type { Env, SessionRow } from "../../apps/worker/src/types.ts";

const env = { APP_ORIGIN: "https://txt.2-38.com" } as Env;
const devEnv = { APP_ORIGIN: "http://127.0.0.1:8799" } as Env;

function authFixture(overrides: {
  scope?: AuthContext["scope"];
  stepupAt?: number | null;
} = {}): AuthContext {
  const scope = overrides.scope ?? "active";
  const session: SessionRow = {
    token_hash32: new ArrayBuffer(32),
    sid: "00000000-0000-4000-8000-000000000001",
    account_id: "00000000-0000-4000-8000-000000000002",
    client_kind: "web",
    scope,
    auth_epoch: 1,
    created_at: 1_700_000_000_000,
    absolute_expires_at: 1_700_000_000_000 + 86_400_000,
    idle_expires_at: 1_700_000_000_000 + 86_400_000,
    stepup_at: overrides.stepupAt === undefined ? null : overrides.stepupAt,
    revoked_at: null,
  };
  return {
    session,
    accountId: session.account_id,
    clientKind: "web",
    scope,
    via: "cookie",
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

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
    expect(isAllowedOrigin("http://localhost:8799@evil.example", devEnv)).toBe(false);
    expect(isAllowedOrigin("http://127.0.0.1:8799@evil.example", devEnv)).toBe(false);
    expect(isAllowedOrigin("http://localhost:8799.evil.example", devEnv)).toBe(false);
    expect(isAllowedOrigin("http://localhost:8799/path", devEnv)).toBe(false);
    expect(isAllowedOrigin("http://localhost:abc", devEnv)).toBe(false);
    expect(isAllowedOrigin("http://localhost:", devEnv)).toBe(false);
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

  it("enforces the exact 5-minute step-up TTL boundary before denying sensitive actions", () => {
    const stepupAt = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now");

    nowSpy.mockReturnValue(stepupAt + STEPUP_TTL_MS);
    expect(() => requireStepUp(authFixture({ stepupAt }))).not.toThrow();

    nowSpy.mockReturnValue(stepupAt + STEPUP_TTL_MS + 1);
    expect(() => requireStepUp(authFixture({ stepupAt }))).toThrowError(
      expect.objectContaining({ status: 403, code: "STEPUP_REQUIRED" }),
    );

    expect(() => requireStepUp(authFixture({ stepupAt: null }))).toThrowError(
      expect.objectContaining({ status: 403, code: "STEPUP_REQUIRED" }),
    );
  });

  it("restricts recovery sessions to their exact allowlist and denies other routes by default", () => {
    const recoveryAuth = authFixture({ scope: "recovery" });

    for (const [method, path] of [
      ["GET", "/api/v1/session"],
      ["DELETE", "/api/v1/session"],
      ["GET", "/api/v1/keys?format=current"],
      ["POST", "/api/v1/recovery/options"],
      ["POST", "/api/v1/recovery/complete"],
    ] as const) {
      const req = new Request(`${env.APP_ORIGIN}${path}`, { method });
      expect(() => assertScopeAllowsRoute(recoveryAuth, req)).not.toThrow();
    }

    for (const [method, path] of [
      ["GET", "/api/v1/document"],
      ["PUT", "/api/v1/document"],
      ["POST", "/api/v1/media"],
      ["GET", "/api/v1/credentials"],
      ["DELETE", "/api/v1/account"],
      ["POST", "/api/v1/keys"],
    ] as const) {
      const req = new Request(`${env.APP_ORIGIN}${path}`, { method });
      expect(() => assertScopeAllowsRoute(recoveryAuth, req)).toThrowError(
        expect.objectContaining({ status: 403, code: "SCOPE_REQUIRED" }),
      );
    }

    const activeAuth = authFixture({ scope: "active" });
    expect(() =>
      assertScopeAllowsRoute(activeAuth, new Request(`${env.APP_ORIGIN}/api/v1/document`, { method: "PUT" })),
    ).not.toThrow();
  });

  it("formats host-only Secure cookies in production and clears them with Max-Age=0", () => {
    const prodSet = sessionCookie("tok_123", env, 900_500);
    expect(prodSet).toBe("__Host-txt_session=tok_123; HttpOnly; Path=/; SameSite=Strict; Secure; Max-Age=900");
    expect(prodSet).not.toContain("Domain=");

    const prodClear = clearSessionCookie(env);
    expect(prodClear).toBe("__Host-txt_session=; HttpOnly; Path=/; SameSite=Strict; Secure; Max-Age=0");

    const devSet = sessionCookie("tok_123", devEnv, 900_000);
    expect(devSet).toBe("txt_session=tok_123; HttpOnly; Path=/; SameSite=Strict; Max-Age=900");
    expect(devSet).not.toContain("Secure");

    const devClear = clearSessionCookie(devEnv);
    expect(devClear).toBe("txt_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0");
  });
});
