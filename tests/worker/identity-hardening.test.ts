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

  const recoveryAuth = crypto.getRandomValues(new Uint8Array(32));
  const recoveryAuthHash = new Uint8Array(await crypto.subtle.digest("SHA-256", recoveryAuth));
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
        authHash32: b64url(recoveryAuthHash),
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
    recoveryAuth,
    recoveryAuthHash,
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

function makeRecoveryRecord(version = 2) {
  const authHash = crypto.getRandomValues(new Uint8Array(32));
  const wrappedKey = crypto.getRandomValues(new Uint8Array(48));
  return {
    authHash,
    wrappedKey,
    dto: {
      recoveryVersion: version,
      keyVersion: 1,
      authHash32: b64url(authHash),
      nonce: b64url(crypto.getRandomValues(new Uint8Array(12))),
      wrappedKey: b64url(wrappedKey),
    },
  };
}

async function startRecoverySession(account: Awaited<ReturnType<typeof createActiveAccount>>) {
  const startRes = await postJson(
    "/api/v1/recovery/start",
    { accountId: account.accountId, recoveryAuth: b64url(account.recoveryAuth) },
    account.headers,
  );
  expect(startRes.status).toBe(200);
  return cookieFrom(startRes);
}

async function prepareRecoveryComplete(
  account: Awaited<ReturnType<typeof createActiveAccount>>,
  recoveryCookie: string,
  operationId: string,
) {
  const optRes = await postJson("/api/v1/recovery/options", {}, account.headers, recoveryCookie);
  expect(optRes.status).toBe(200);
  const { options } = (await optRes.json()) as { options: { challenge: string } };
  const replacementCred = await createCredential();
  const regResp = await registrationResponse(replacementCred, options.challenge);
  const recoveryRec = makeRecoveryRecord(2);
  return {
    credential: replacementCred,
    recoveryRec,
    payload: {
      operationId,
      userHandle: b64url(account.userHandle),
      response: regResp,
      envelope: makeEnvelope(),
      recovery: recoveryRec.dto,
    },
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

  it("rejects /credentials/activate replay after the credential has been revoked", async () => {
    const account = await createActiveAccount();
    await performStepUp(account);

    const extra = await createCredential();
    expect((await addPendingCredential(account, extra)).status).toBe(201);

    const opId = crypto.randomUUID();
    const envelope = makeEnvelope();
    const first = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extra.credentialId, operationId: opId, envelope },
      account.headers,
      account.cookie,
    );
    expect(first.status).toBe(200);

    const delRes = await SELF.fetch(
      `${BASE}/api/v1/credentials/${encodeURIComponent(extra.credentialId)}`,
      {
        method: "DELETE",
        headers: { ...account.headers, cookie: account.cookie },
      },
    );
    expect(delRes.status).toBe(200);

    // Replaying the completed activation operation MUST NOT report status: "active"
    const replayAfterRevoke = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extra.credentialId, operationId: opId, envelope },
      account.headers,
      account.cookie,
    );
    expect(replayAfterRevoke.status).toBe(409);

    const credRow = await TEST_ENV.DB.prepare(
      `SELECT status FROM credentials WHERE credential_id = ?1`,
    )
      .bind(extra.credentialId)
      .first<{ status: string }>();
    expect(credRow?.status).toBe("revoked");
  });

  it("rolls back losing same-account /recovery/complete race when operationId conflicts", async () => {
    const account = await createActiveAccount();
    const recoveryCookie = await startRecoverySession(account);
    const sharedOpId = crypto.randomUUID();

    const firstAttempt = await prepareRecoveryComplete(account, recoveryCookie, sharedOpId);
    const secondAttempt = await prepareRecoveryComplete(account, recoveryCookie, sharedOpId);

    const [res1, res2] = await Promise.all([
      postJson("/api/v1/recovery/complete", firstAttempt.payload, account.headers, recoveryCookie),
      postJson("/api/v1/recovery/complete", secondAttempt.payload, account.headers, recoveryCookie),
    ]);

    const statuses = [res1.status, res2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);

    const winner = res1.status === 201 ? firstAttempt : secondAttempt;
    const loser = res1.status === 201 ? secondAttempt : firstAttempt;
    const winnerRes = res1.status === 201 ? res1 : res2;
    expect(await winnerRes.json()).toEqual({
      ok: true,
      operationId: sharedOpId,
      credentialId: winner.credential.credentialId,
    });

    // Winner's credential is active; loser's credential was rolled back and never persisted
    const winnerCred = await TEST_ENV.DB.prepare(
      `SELECT status FROM credentials WHERE credential_id = ?1`,
    )
      .bind(winner.credential.credentialId)
      .first<{ status: string }>();
    const loserCred = await TEST_ENV.DB.prepare(
      `SELECT status FROM credentials WHERE credential_id = ?1`,
    )
      .bind(loser.credential.credentialId)
      .first<{ status: string }>();
    expect(winnerCred?.status).toBe("active");
    expect(loserCred).toBeNull();

    // Recovery record and completed operation belong strictly to the winner
    const recoveryRow = await TEST_ENV.DB.prepare(
      `SELECT auth_hash32 FROM recovery WHERE account_id = ?1`,
    )
      .bind(account.accountId)
      .first<{ auth_hash32: ArrayBuffer }>();
    expect(b64url(recoveryRow!.auth_hash32)).toBe(b64url(winner.recoveryRec.authHash));

    const opRow = await TEST_ENV.DB.prepare(
      `SELECT account_id, state, result FROM operations WHERE id = ?1`,
    )
      .bind(sharedOpId)
      .first<{ account_id: string; state: string; result: string }>();
    expect(opRow?.account_id).toBe(account.accountId);
    expect(opRow?.state).toBe("completed");
    expect(JSON.parse(opRow!.result)).toEqual({ credentialId: winner.credential.credentialId });

    // Replaying the winner's exact payload succeeds idempotently
    const replay = await postJson(
      "/api/v1/recovery/complete",
      winner.payload,
      account.headers,
      recoveryCookie,
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      ok: true,
      operationId: sharedOpId,
      replayed: true,
    });
  });

  it("rolls back cross-account /recovery/complete race when another account claims the operationId", async () => {
    const accountA = await createActiveAccount();
    const accountB = await createActiveAccount();
    const cookieA = await startRecoverySession(accountA);
    const cookieB = await startRecoverySession(accountB);
    const sharedOpId = crypto.randomUUID();

    const attemptA = await prepareRecoveryComplete(accountA, cookieA, sharedOpId);
    const attemptB = await prepareRecoveryComplete(accountB, cookieB, sharedOpId);

    const [resA, resB] = await Promise.all([
      postJson("/api/v1/recovery/complete", attemptA.payload, accountA.headers, cookieA),
      postJson("/api/v1/recovery/complete", attemptB.payload, accountB.headers, cookieB),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 404]);

    const winnerAcc = resA.status === 201 ? accountA : accountB;
    const winnerAttempt = resA.status === 201 ? attemptA : attemptB;
    const loserAcc = resA.status === 201 ? accountB : accountA;
    const loserAttempt = resA.status === 201 ? attemptB : attemptA;

    // Losing account MUST remain completely untouched (atomic rollback)
    const loserOrigCred = await TEST_ENV.DB.prepare(
      `SELECT status FROM credentials WHERE credential_id = ?1`,
    )
      .bind(loserAcc.credential.credentialId)
      .first<{ status: string }>();
    const loserNewCred = await TEST_ENV.DB.prepare(
      `SELECT status FROM credentials WHERE credential_id = ?1`,
    )
      .bind(loserAttempt.credential.credentialId)
      .first<{ status: string }>();
    const loserRecovery = await TEST_ENV.DB.prepare(
      `SELECT auth_hash32 FROM recovery WHERE account_id = ?1`,
    )
      .bind(loserAcc.accountId)
      .first<{ auth_hash32: ArrayBuffer }>();
    const loserAccountRow = await TEST_ENV.DB.prepare(
      `SELECT auth_epoch FROM accounts WHERE id = ?1`,
    )
      .bind(loserAcc.accountId)
      .first<{ auth_epoch: number }>();

    expect(loserOrigCred?.status).toBe("active");
    expect(loserNewCred).toBeNull();
    expect(b64url(loserRecovery!.auth_hash32)).toBe(b64url(loserAcc.recoveryAuthHash));
    expect(loserAccountRow?.auth_epoch).toBe(0);

    // Winning account has its operation row persisted and matching its new credential
    const opRow = await TEST_ENV.DB.prepare(
      `SELECT account_id, state, result FROM operations WHERE id = ?1`,
    )
      .bind(sharedOpId)
      .first<{ account_id: string; state: string; result: string }>();
    expect(opRow?.account_id).toBe(winnerAcc.accountId);
    expect(opRow?.state).toBe("completed");
    expect(JSON.parse(opRow!.result)).toEqual({
      credentialId: winnerAttempt.credential.credentialId,
    });
  });

  it("does not activate or report success when the pending passkey is revoked mid-activation", async () => {
    const account = await createActiveAccount();
    await performStepUp(account);

    const extra = await createCredential();
    expect((await addPendingCredential(account, extra)).status).toBe(201);

    const opId = crypto.randomUUID();
    const envelope = makeEnvelope();

    // Simulates DELETE /credentials/:id landing between the route's reads and
    // its write batch: the revocation happens when the operation row is claimed.
    const trigger = `race_revoke_${opId.replace(/-/g, "")}`;
    await TEST_ENV.DB.exec(
      `CREATE TRIGGER ${trigger} AFTER INSERT ON operations WHEN NEW.id = '${opId}' BEGIN ` +
        `UPDATE credentials SET status = 'revoked' WHERE credential_id = '${extra.credentialId}'; END;`,
    );
    let res: Response;
    try {
      res = await postJson(
        "/api/v1/credentials/activate",
        { credentialId: extra.credentialId, operationId: opId, envelope },
        account.headers,
        account.cookie,
      );
    } finally {
      await TEST_ENV.DB.exec(`DROP TRIGGER ${trigger}`);
    }
    expect(res.status).toBe(409);

    const cred = await TEST_ENV.DB.prepare(
      `SELECT status FROM credentials WHERE credential_id = ?1`,
    )
      .bind(extra.credentialId)
      .first<{ status: string }>();
    expect(cred?.status).toBe("revoked");

    const envelopes = await TEST_ENV.DB.prepare(
      `SELECT COUNT(*) AS n FROM key_envelopes WHERE credential_id = ?1`,
    )
      .bind(extra.credentialId)
      .first<{ n: number }>();
    expect(envelopes?.n).toBe(0);

    const op = await TEST_ENV.DB.prepare(`SELECT state FROM operations WHERE id = ?1`)
      .bind(opId)
      .first<{ state: string }>();
    expect(op?.state).toBe("pending");
  });

  it("refuses to activate a pending passkey that already holds a different key envelope", async () => {
    const account = await createActiveAccount();
    await performStepUp(account);

    const extra = await createCredential();
    expect((await addPendingCredential(account, extra)).status).toBe(201);

    const stored = makeEnvelope();
    await TEST_ENV.DB.prepare(
      `INSERT INTO key_envelopes
         (credential_id, account_id, format_version, key_version, wrap_salt32, nonce, wrapped_key, created_at)
       VALUES (?1, ?2, 1, 1, ?3, ?4, ?5, ?6)`,
    )
      .bind(
        extra.credentialId,
        account.accountId,
        decodeBase64Url(stored.wrapSalt32),
        decodeBase64Url(stored.nonce),
        decodeBase64Url(stored.wrappedKey),
        Date.now(),
      )
      .run();

    const res = await postJson(
      "/api/v1/credentials/activate",
      { credentialId: extra.credentialId, operationId: crypto.randomUUID(), envelope: makeEnvelope() },
      account.headers,
      account.cookie,
    );
    expect(res.status).toBe(409);
    const cred = await TEST_ENV.DB.prepare(
      `SELECT status FROM credentials WHERE credential_id = ?1`,
    )
      .bind(extra.credentialId)
      .first<{ status: string }>();
    expect(cred?.status).toBe("pending");
  });

  /** Bytes as a SQLite blob literal, for the triggers that stand in for a competing request. */
  const blobLiteral = (b64: string) =>
    `x'${Array.from(decodeBase64Url(b64), (b) => b.toString(16).padStart(2, "0")).join("")}'`;

  /**
   * Runs POST /credentials/activate while a trigger makes a competing request
   * commit its activation (credential active + envelope stored + `winnerOpId`
   * completed) right when this request claims its own operation row.
   */
  async function activateWithCompetingCommit(opts: {
    account: Awaited<ReturnType<typeof createActiveAccount>>;
    credentialId: string;
    opId: string;
    winnerOpId: string;
    envelope: ReturnType<typeof makeEnvelope>;
    winnerEnvelope: ReturnType<typeof makeEnvelope>;
  }) {
    const { account, credentialId, opId, winnerOpId, envelope, winnerEnvelope } = opts;
    const trigger = `race_commit_${opId.replace(/-/g, "")}`;
    const winnerHash = "x'" + "00".repeat(32) + "'";
    const body = [
      `INSERT INTO key_envelopes (credential_id, account_id, format_version, key_version, wrap_salt32, nonce, wrapped_key, created_at) ` +
        `VALUES ('${credentialId}', '${account.accountId}', 1, 1, ${blobLiteral(winnerEnvelope.wrapSalt32)}, ${blobLiteral(winnerEnvelope.nonce)}, ${blobLiteral(winnerEnvelope.wrappedKey)}, 1);`,
      `UPDATE credentials SET status = 'active' WHERE credential_id = '${credentialId}';`,
      winnerOpId === opId
        ? `UPDATE operations SET state = 'completed' WHERE id = '${opId}';`
        : `INSERT INTO operations (id, kind, account_id, payload_hash32, state, result, created_at, updated_at) ` +
          `VALUES ('${winnerOpId}', 'bootstrap', '${account.accountId}', ${winnerHash}, 'completed', '{}', 1, 1);`,
    ].join(" ");
    await TEST_ENV.DB.exec(
      `CREATE TRIGGER ${trigger} AFTER INSERT ON operations WHEN NEW.id = '${opId}' BEGIN ${body} END;`,
    );
    try {
      return await postJson(
        "/api/v1/credentials/activate",
        { credentialId, operationId: opId, envelope },
        account.headers,
        account.cookie,
      );
    } finally {
      await TEST_ENV.DB.exec(`DROP TRIGGER ${trigger}`);
    }
  }

  it("treats a concurrent resend of the same activation operation as success", async () => {
    const account = await createActiveAccount();
    await performStepUp(account);
    const extra = await createCredential();
    expect((await addPendingCredential(account, extra)).status).toBe(201);

    const opId = crypto.randomUUID();
    const envelope = makeEnvelope();
    const res = await activateWithCompetingCommit({
      account,
      credentialId: extra.credentialId,
      opId,
      winnerOpId: opId,
      envelope,
      winnerEnvelope: envelope,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      credentialId: extra.credentialId,
      status: "active",
      replayed: true,
    });
  });

  it("does not complete a second operation for a credential another operation just activated", async () => {
    const account = await createActiveAccount();
    await performStepUp(account);
    const extra = await createCredential();
    expect((await addPendingCredential(account, extra)).status).toBe(201);

    const envelope = makeEnvelope();
    const opId = crypto.randomUUID();
    const res = await activateWithCompetingCommit({
      account,
      credentialId: extra.credentialId,
      opId,
      winnerOpId: crypto.randomUUID(),
      envelope,
      winnerEnvelope: envelope,
    });
    expect(res.status).toBe(409);

    const op = await TEST_ENV.DB.prepare(`SELECT state FROM operations WHERE id = ?1`)
      .bind(opId)
      .first<{ state: string }>();
    expect(op?.state).toBe("pending");
  });
});
