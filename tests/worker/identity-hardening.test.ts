/// <reference types="@cloudflare/vitest-plugin/types" />

/**
 * Regression tests for auth/identity operation isolation and credential hardening.
 * Kept isolated from media/SW tests and tests/worker/api.test.ts.
 */

import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { encodeBase64Url } from "../../apps/worker/src/document/store.ts";

const BASE = "https://txt.2-38.com";

const TEST_ENV = env as unknown as {
  DB: D1Database;
};

interface TestCredential {
  credentialId: string;
  privateKey: CryptoKey;
  publicKeyCose: Uint8Array;
  signCount: number;
}

function b64url(bytes: Uint8Array | ArrayBuffer): string {
  return encodeBase64Url(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

function decodeBase64Url(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function coseFromRaw(raw: Uint8Array): Uint8Array {
  const x = raw.slice(1, 33);
  const y = raw.slice(33, 65);
  const parts: number[] = [];
  const encodeInt = (value: number): number[] => {
    if (value >= 0) return value < 24 ? [value] : [0x18, value];
    return [0x20 + (-value - 1)];
  };
  const encodeBytes = (input: Uint8Array): number[] => [
    input.byteLength < 24 ? 0x40 + input.byteLength : 0x58,
    ...(input.byteLength < 24 ? [] : [input.byteLength]),
    ...Array.from(input),
  ];
  parts.push(0xa5);
  parts.push(...encodeInt(1), ...encodeInt(2));
  parts.push(...encodeInt(3), ...encodeInt(-7));
  parts.push(...encodeInt(-1), ...encodeInt(1));
  parts.push(...encodeInt(-2), ...encodeBytes(x));
  parts.push(...encodeInt(-3), ...encodeBytes(y));
  return new Uint8Array(parts);
}

async function createCredential(): Promise<TestCredential> {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const raw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer,
  );
  return {
    credentialId: b64url(crypto.getRandomValues(new Uint8Array(16))),
    privateKey: keyPair.privateKey,
    publicKeyCose: coseFromRaw(raw),
    signCount: 0,
  };
}

function buildAttestationObject(authData: Uint8Array): Uint8Array {
  const head: number[] = [0xa3];
  const text = (value: string): number[] => [
    0x60 + value.length,
    ...Array.from(new TextEncoder().encode(value)),
  ];
  head.push(...text("fmt"), ...text("none"));
  head.push(...text("attStmt"), 0xa0);
  head.push(...text("authData"));
  const len = authData.byteLength;
  if (len < 24) head.push(0x40 + len);
  else if (len < 256) head.push(0x58, len);
  else head.push(0x59, len >> 8, len & 0xff);
  return concatBytes(new Uint8Array(head), authData);
}

async function registrationResponse(
  credential: TestCredential,
  challenge: string,
): Promise<Record<string, unknown>> {
  const clientData = b64url(
    new TextEncoder().encode(
      JSON.stringify({
        type: "webauthn.create",
        challenge,
        origin: BASE,
        crossOrigin: false,
      }),
    ),
  );
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("txt.2-38.com")),
  );
  const credentialIdBytes = decodeBase64Url(credential.credentialId);
  const credIdLength = new Uint8Array(2);
  new DataView(credIdLength.buffer).setUint16(0, credentialIdBytes.byteLength, false);
  const authData = concatBytes(
    rpIdHash,
    new Uint8Array([0x45]),
    new Uint8Array(4),
    new Uint8Array(16),
    credIdLength,
    credentialIdBytes,
    credential.publicKeyCose,
  );
  return {
    id: credential.credentialId,
    rawId: credential.credentialId,
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: clientData,
      attestationObject: b64url(buildAttestationObject(authData)),
      transports: ["internal"],
    },
  };
}

function rawSignatureToDer(raw: Uint8Array): Uint8Array {
  const encodeInteger = (value: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < value.length - 1 && value[start] === 0) start++;
    let trimmed = value.slice(start);
    if ((trimmed[0] as number) & 0x80) {
      const padded = new Uint8Array(trimmed.length + 1);
      padded.set(trimmed, 1);
      trimmed = padded;
    }
    const out = new Uint8Array(trimmed.length + 2);
    out[0] = 0x02;
    out[1] = trimmed.length;
    out.set(trimmed, 2);
    return out;
  };
  const r = encodeInteger(raw.slice(0, 32));
  const s = encodeInteger(raw.slice(32, 64));
  const out = new Uint8Array(r.length + s.length + 2);
  out[0] = 0x30;
  out[1] = r.length + s.length;
  out.set(r, 2);
  out.set(s, 2 + r.length);
  return out;
}

async function assertionResponse(
  credential: TestCredential,
  challenge: string,
  userHandle?: Uint8Array,
): Promise<Record<string, unknown>> {
  const clientData = b64url(
    new TextEncoder().encode(
      JSON.stringify({
        type: "webauthn.get",
        challenge,
        origin: BASE,
        crossOrigin: false,
      }),
    ),
  );
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("txt.2-38.com")),
  );
  credential.signCount += 1;
  const signCount = new Uint8Array(4);
  new DataView(signCount.buffer).setUint32(0, credential.signCount, false);
  const authData = concatBytes(rpIdHash, new Uint8Array([0x05]), signCount);
  const clientDataBytes = decodeBase64Url(clientData);
  const rawSignature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      credential.privateKey,
      concatBytes(authData, new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes))),
    ),
  );
  return {
    id: credential.credentialId,
    rawId: credential.credentialId,
    type: "public-key",
    clientExtensionResults: {},
    response: {
      clientDataJSON: clientData,
      authenticatorData: b64url(authData),
      signature: b64url(rawSignatureToDer(rawSignature)),
      userHandle: userHandle ? b64url(userHandle) : null,
    },
  };
}

const webHeaders = {
  origin: BASE,
  "x-txt-request": "1",
  "content-type": "application/json",
};

let seq = 100;

async function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = webHeaders,
  cookie?: string,
) {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: cookie ? { ...headers, cookie } : headers,
    body: JSON.stringify(body),
  });
}

function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("missing set-cookie header");
  return header.split(";")[0] as string;
}

async function createActiveAccount() {
  const headers = {
    ...webHeaders,
    "cf-connecting-ip": `2001:db8:cafe:${(++seq).toString(16)}::1`,
  };
  const optRes = await postJson("/api/v1/auth/register/options", {}, headers);
  expect(optRes.status).toBe(200);
  const optBody = (await optRes.json()) as {
    accountId: string;
    options: { challenge: string; user: { id: string } };
  };
  const credential = await createCredential();
  const userHandle = decodeBase64Url(optBody.options.user.id);
  const regResp = await registrationResponse(credential, optBody.options.challenge);
  const verifyRes = await postJson("/api/v1/auth/register/verify", { response: regResp }, headers);
  expect(verifyRes.status).toBe(200);
  const cookie = cookieFrom(verifyRes);

  const bootstrapId = crypto.randomUUID();
  const bootRes = await postJson(
    "/api/v1/bootstrap",
    {
      bootstrapId,
      credentialId: credential.credentialId,
      envelope: {
        formatVersion: 1,
        keyVersion: 1,
        wrapSalt32: b64url(crypto.getRandomValues(new Uint8Array(32))),
        nonce: b64url(crypto.getRandomValues(new Uint8Array(12))),
        wrappedKey: b64url(crypto.getRandomValues(new Uint8Array(48))),
      },
      recovery: {
        recoveryVersion: 1,
        keyVersion: 1,
        authHash32: b64url(crypto.getRandomValues(new Uint8Array(32))),
        nonce: b64url(crypto.getRandomValues(new Uint8Array(12))),
        wrappedKey: b64url(crypto.getRandomValues(new Uint8Array(48))),
      },
      document: {
        documentId: crypto.randomUUID(),
        formatVersion: 1,
        keyVersion: 1,
        nonce: b64url(crypto.getRandomValues(new Uint8Array(12))),
        ciphertext: b64url(crypto.getRandomValues(new Uint8Array(64))),
      },
    },
    headers,
    cookie,
  );
  expect(bootRes.status).toBe(201);

  return {
    accountId: optBody.accountId,
    credential,
    userHandle,
    cookie,
    headers,
    bootstrapId,
  };
}

async function performStepUp(account: Awaited<ReturnType<typeof createActiveAccount>>) {
  const optRes = await postJson("/api/v1/auth/stepup/options", {}, account.headers, account.cookie);
  expect(optRes.status).toBe(200);
  const { options } = (await optRes.json()) as { options: { challenge: string } };
  const assertion = await assertionResponse(
    account.credential,
    options.challenge,
    account.userHandle,
  );
  const verifyRes = await postJson(
    "/api/v1/auth/stepup/verify",
    { response: assertion },
    account.headers,
    account.cookie,
  );
  expect(verifyRes.status).toBe(200);
}

async function addPendingCredential(
  account: Awaited<ReturnType<typeof createActiveAccount>>,
  credential: TestCredential,
) {
  const optRes = await postJson(
    "/api/v1/credentials/options",
    { userHandle: b64url(account.userHandle) },
    account.headers,
    account.cookie,
  );
  expect(optRes.status).toBe(200);
  const { options } = (await optRes.json()) as { options: { challenge: string } };
  const regResp = await registrationResponse(credential, options.challenge);
  return postJson("/api/v1/credentials/verify", { response: regResp }, account.headers, account.cookie);
}

function makeEnvelope() {
  return {
    formatVersion: 1,
    keyVersion: 1,
    wrapSalt32: b64url(crypto.getRandomValues(new Uint8Array(32))),
    nonce: b64url(crypto.getRandomValues(new Uint8Array(12))),
    wrappedKey: b64url(crypto.getRandomValues(new Uint8Array(48))),
  };
}

describe("identity operation isolation and credential hardening", () => {
  it("returns 409 Conflict (not 500) when /credentials/verify receives an already-registered credentialId", async () => {
    const accountA = await createActiveAccount();
    const accountB = await createActiveAccount();
    await performStepUp(accountB);

    const dupRes = await addPendingCredential(accountB, accountA.credential);
    expect(dupRes.status).toBe(409);
    const body = (await dupRes.json()) as { error: { code: string } };
    expect(body.error.code).toBe("CONFLICT");
  });

  it("supports idempotent replay of /credentials/activate and isolates operations across accounts", async () => {
    const accountA = await createActiveAccount();
    const accountB = await createActiveAccount();
    await performStepUp(accountA);
    await performStepUp(accountB);

    const extraA = await createCredential();
    expect((await addPendingCredential(accountA, extraA)).status).toBe(201);

    const activateOpId = crypto.randomUUID();
    const envelopeA = makeEnvelope();
    const firstActivate = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extraA.credentialId, operationId: activateOpId, envelope: envelopeA },
      accountA.headers,
      accountA.cookie,
    );
    expect(firstActivate.status).toBe(200);
    expect(await firstActivate.json()).toEqual({
      ok: true,
      credentialId: extraA.credentialId,
      status: "active",
    });

    // Exact replay after activation succeeds idempotently instead of failing 409
    const replayActivate = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extraA.credentialId, operationId: activateOpId, envelope: envelopeA },
      accountA.headers,
      accountA.cookie,
    );
    expect(replayActivate.status).toBe(200);
    expect(await replayActivate.json()).toEqual({
      ok: true,
      credentialId: extraA.credentialId,
      status: "active",
      replayed: true,
    });

    // Reusing the same operationId with a different payload still returns 409
    const conflictActivate = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extraA.credentialId, operationId: activateOpId, envelope: makeEnvelope() },
      accountA.headers,
      accountA.cookie,
    );
    expect(conflictActivate.status).toBe(409);

    // Account B MUST NOT read, match, or overwrite Account A's operationId
    const extraB = await createCredential();
    expect((await addPendingCredential(accountB, extraB)).status).toBe(201);
    const crossAccountRes = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extraB.credentialId, operationId: activateOpId, envelope: makeEnvelope() },
      accountB.headers,
      accountB.cookie,
    );
    expect(crossAccountRes.status).toBe(404);

    // Account A's operation record remains untouched and owned by Account A
    const opRow = await TEST_ENV.DB.prepare(
      `SELECT account_id, state, result FROM operations WHERE id = ?1`,
    )
      .bind(activateOpId)
      .first<{ account_id: string; state: string; result: string }>();
    expect(opRow?.account_id).toBe(accountA.accountId);
    expect(opRow?.state).toBe("completed");
    expect(JSON.parse(opRow?.result ?? "{}")).toEqual({ credentialId: extraA.credentialId });

    // Reusing a same-account operationId of another kind returns 409 (not 500 PK constraint error)
    const recoveryOpId = crypto.randomUUID();
    await TEST_ENV.DB.prepare(
      `INSERT INTO operations (id, kind, account_id, payload_hash32, state, result, created_at, updated_at)
       VALUES (?1, 'recovery', ?2, ?3, 'completed', '{}', ?4, ?4)`,
    )
      .bind(recoveryOpId, accountB.accountId, new Uint8Array(32).buffer, Date.now())
      .run();

    const kindCollisionRes = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extraB.credentialId, operationId: recoveryOpId, envelope: makeEnvelope() },
      accountB.headers,
      accountB.cookie,
    );
    expect(kindCollisionRes.status).toBe(409);
  });
});
