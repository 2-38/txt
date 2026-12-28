import { sharedPath, signedShareHeaders } from "../../../../packages/protocol/src/sheet-share.ts";
import type { ShareMode, SheetShare } from "../../../../packages/protocol/src/sheet-share.ts";
/**
 * API client (spec §12.2).
 *
 * Web uses relative URLs; cookie auth is automatic. Every state-changing
 * request carries `X-Txt-Request: 1` (the CSRF marker, spec §5.4). Error bodies
 * follow `{"error":{"code","message"}}`.
 */

export interface ApiErrorBody {
  code: string;
  message: string;
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

export interface DocumentResponse {
  shareMode?: ShareMode;
  accountId: string;
  documentId: string;
  syncEpoch: number;
  revision: number;
  encryptedRevision: number;
  formatVersion: number;
  keyVersion: number;
  mutationId: string;
  nonce: string;
  ciphertext: string;
  referencedMediaIds: string[];
  updatedAt: number;
}

export interface SessionInfo {
  accountId: string;
  displayLabel: string | null;
  accountStatus: string;
  userHandle: string | null;
  scope: "pending" | "active" | "recovery";
  clientKind: "web";
  via: "cookie";
  stepupAt: number | null;
  expiresAt: number;
  idleExpiresAt: number;
}

export interface KeyEnvelope {
  credentialId: string;
  formatVersion: number;
  keyVersion: number;
  wrapSalt32: string;
  nonce: string;
  wrappedKey: string;
}

export interface RecoveryRecord {
  recoveryVersion: number;
  keyVersion: number;
  nonce: string;
  wrappedKey: string;
}

export interface CredentialSummary {
  credentialId: string;
  deviceType: string;
  backedUp: boolean;
  status: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface SessionSummary {
  sid: string;
  scope: string;
  createdAt: number;
  expiresAt: number;
  idleExpiresAt: number;
  isCurrent: boolean;
}

export interface ArchiveSummary {
  archiveId: string;
  documentId: string;
  sourceSyncEpoch: number;
  sourceRevision: number;
  formatVersion: number;
  keyVersion: number;
  metaNonce: string;
  metaCiphertext: string;
  bodyBytes: number;
  createdAt: number;
}

export interface ArchiveDetail extends ArchiveSummary {
  accountId: string;
  bodyNonce: string;
  bodyCiphertext: string;
  referencedMediaIds: string[];
}

export interface ArchiveListResponse {
  archives: ArchiveSummary[];
  storage: {
    usedBytes: number;
    reservedBytes: number;
    limitBytes: number;
  };
  limits: {
    maxArchives: number;
    maxTotalBodyBytes: number;
    totalBodyBytes: number;
  };
}

export interface ArchiveCreateResponse {
  archive: ArchiveSummary;
  document: {
    etag: string;
    syncEpoch: number;
    revision: number;
    mutationId: string;
    updatedAt: number;
  };
}

class ApiClient {
  private async request<T>(
    path: string,
    init: RequestInit & { json?: unknown } = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    }
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      headers.set("x-txt-request", "1");
    }

    const response = await fetch(path, {
      ...init,
      method,
      headers,
      body,
      credentials: init.credentials ?? "same-origin",
    });

    if (response.status === 304) return undefined as T;

    if (!response.ok) {
      let code = "HTTP_ERROR";
      let message = `request failed (${response.status})`;
      try {
        const parsed = (await response.json()) as { error?: ApiErrorBody };
        if (parsed?.error) {
          code = parsed.error.code;
          message = parsed.error.message;
        }
      } catch {
        // Non-JSON error bodies are surfaced with the generic message.
      }
      throw new ApiRequestError(response.status, code, message);
    }

    if (response.status === 204) return undefined as T;
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      throw new ApiRequestError(response.status, "UNEXPECTED_CONTENT_TYPE", "unexpected response type");
    }
    return (await response.json()) as T;
  }

  /* auth */
  registerOptions() {
    return this.request<{ accountId: string; options: PublicKeyCredentialCreationOptionsJSON }>(
      "/api/v1/auth/register/options",
      { method: "POST", json: {} },
    );
  }

  registerVerify(response: unknown) {
    return this.request<{ accountId: string; credentialId: string; scope: string }>(
      "/api/v1/auth/register/verify",
      { method: "POST", json: { response } },
    );
  }

  loginOptions() {
    return this.request<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/v1/auth/login/options",
      { method: "POST", json: {} },
    );
  }

  loginVerify(response: unknown) {
    return this.request<{ accountId: string; credentialId: string; scope: string }>(
      "/api/v1/auth/login/verify",
      { method: "POST", json: { response } },
    );
  }

  stepupOptions() {
    return this.request<{ options: PublicKeyCredentialRequestOptionsJSON }>(
      "/api/v1/auth/stepup/options",
      { method: "POST", json: {} },
    );
  }

  stepupVerify(response: unknown) {
    return this.request<{ ok: boolean; stepupAt: number; credentialId: string }>(
      "/api/v1/auth/stepup/verify",
      { method: "POST", json: { response } },
    );
  }

  session() {
    return this.request<SessionInfo>("/api/v1/session");
  }

  endSession() {
    return this.request<{ ok: boolean }>("/api/v1/session", { method: "DELETE" });
  }

  /* identity */
  bootstrap(payload: Record<string, unknown>) {
    return this.request<{ ok: boolean; bootstrapId: string; documentId: string }>(
      "/api/v1/bootstrap",
      { method: "POST", json: payload },
    );
  }

  keys(credentialId?: string) {
    const query = credentialId ? `?credentialId=${encodeURIComponent(credentialId)}` : "";
    return this.request<{ envelopes: KeyEnvelope[]; recovery: RecoveryRecord | null }>(
      `/api/v1/keys${query}`,
    );
  }

  credentials() {
    return this.request<{ credentials: CredentialSummary[] }>("/api/v1/credentials");
  }

  revokeCredential(credentialId: string) {
    return this.request<{ ok: boolean }>(
      `/api/v1/credentials/${encodeURIComponent(credentialId)}`,
      { method: "DELETE" },
    );
  }

  sessions() {
    return this.request<{ sessions: SessionSummary[] }>("/api/v1/sessions");
  }

  revokeSession(sid: string) {
    return this.request<{ ok: boolean }>(`/api/v1/sessions/${encodeURIComponent(sid)}`, {
      method: "DELETE",
    });
  }

  credentialAddOptions(userHandle: string) {
    return this.request<{ options: PublicKeyCredentialCreationOptionsJSON }>(
      "/api/v1/credentials/options",
      { method: "POST", json: { userHandle } },
    );
  }

  credentialAddVerify(response: unknown) {
    return this.request<{ credentialId: string; status: string }>(
      "/api/v1/credentials/verify",
      { method: "POST", json: { response } },
    );
  }

  credentialActivate(payload: Record<string, unknown>) {
    return this.request<{ ok: boolean; credentialId: string; status: string }>(
      "/api/v1/credentials/activate",
      { method: "POST", json: payload },
    );
  }

  recoveryStart(accountId: string, recoveryAuth: string) {
    return this.request<{ scope: string; recoveryVersion: number; keyVersion: number }>(
      "/api/v1/recovery/start",
      { method: "POST", json: { accountId, recoveryAuth } },
    );
  }

  /** Registration options for the replacement passkey (recovery session only). */
  recoveryOptions() {
    return this.request<{ options: PublicKeyCredentialCreationOptionsJSON }>(
      "/api/v1/recovery/options",
      { method: "POST", json: {} },
    );
  }

  recoveryComplete(payload: Record<string, unknown>) {
    return this.request<{ ok: boolean; operationId: string; credentialId: string }>(
      "/api/v1/recovery/complete",
      { method: "POST", json: payload },
    );
  }

  rotateRecovery(payload: Record<string, unknown>) {
    return this.request<{ ok: boolean; recoveryVersion: number }>("/api/v1/recovery", {
      method: "PUT",
      json: payload,
    });
  }

  /* document */
  async document(etag?: string, sheetId?: string, share?: SheetShare): Promise<{ data?: DocumentResponse; etag?: string; notModified: boolean }> {
    const headers = new Headers();
    if (etag) headers.set("if-none-match", etag);
    const path = share ? sharedPath(share) : this.documentPath(sheetId);
    const response = await fetch(path, {
      headers: share ? await signedShareHeaders(share, "GET", path, headers) : headers,
      credentials: share ? "omit" : "same-origin",
    });
    if (response.status === 304) {
      return { notModified: true, etag: etag ?? undefined };
    }
    if (!response.ok) {
      let code = "HTTP_ERROR";
      let message = `request failed (${response.status})`;
      try {
        const parsed = (await response.json()) as { error?: ApiErrorBody };
        if (parsed?.error) {
          code = parsed.error.code;
          message = parsed.error.message;
        }
      } catch {
        // ignore
      }
      throw new ApiRequestError(response.status, code, message);
    }
    const data = (await response.json()) as DocumentResponse;
    // The edge may have rewritten the ETag into its weak form (`W/"…"`). The
    // server accepts either; the client compares the ETags it holds with each
    // other, so it keeps the strong form only.
    const current = response.headers.get("etag")?.replace(/^W\//, "");
    return { data, etag: current || undefined, notModified: false };
  }

  async putDocument(payload: Record<string, unknown>, etag: string, sheetId?: string, share?: SheetShare) {
    if (share) {
      const path = sharedPath(share);
      const body = JSON.stringify(payload);
      const headers = await signedShareHeaders(share, "PUT", path,
        new Headers({ "content-type": "application/json", "if-match": etag }), body);
      return this.request<{ etag: string; revision: number; mutationId: string; updatedAt: number }>(
        path, { method: "PUT", body, headers, credentials: "omit" },
      );
    }
    return this.request<{ etag: string; revision: number; mutationId: string; updatedAt: number }>(
      this.documentPath(sheetId),
      { method: "PUT", json: payload, headers: { "if-match": etag } },
    );
  }

  private documentPath(sheetId?: string): string {
    return sheetId === undefined ? "/api/v1/document" : `/api/v1/sheets/${encodeURIComponent(sheetId)}`;
  }

  sheets() {
    return this.request<{ sheets: Array<{ id: string; hidden: boolean; hasRecovery: boolean }>; limit: number }>("/api/v1/sheets");
  }

  createSheet(id: string, payload: Record<string, unknown>) {
    return this.request<{ id: string }>(this.documentPath(id), { method: "POST", json: payload });
  }

  setSheetHidden(id: string, hidden: boolean) {
    return this.request<{ ok: boolean }>(this.documentPath(id), { method: "PATCH", json: { hidden } });
  }

  listShareModes(id: string) {
    return this.request<{ modes: ShareMode[] }>(`${this.documentPath(id)}/shares`);
  }

  publishShare(id: string, mode: ShareMode, key: { id: string; publicKey: string }, etag?: string) {
    return this.request<{ ok: boolean }>(`${this.documentPath(id)}/shares/${mode}`, { method: "PUT", json: key, headers: etag ? { "if-match": etag } : undefined });
  }

  sheetRecovery(id: string) {
    return this.request<{ document: DocumentResponse; currentEtag: string; nextRevision: number }>(
      `${this.documentPath(id)}/recovery`,
    );
  }

  restoreSheet(id: string, etag: string, sourceMutationId: string, payload: Record<string, unknown>) {
    return this.request<{ etag: string; revision: number }>(`${this.documentPath(id)}/recovery`, {
      method: "PUT", json: payload, headers: { "if-match": etag, "x-txt-recovery-mutation": sourceMutationId },
    });
  }

  revokeShare(id: string, mode: ShareMode) {
    return this.request<{ ok: boolean }>(`${this.documentPath(id)}/shares/${mode}`, { method: "DELETE" });
  }

  /* archives */
  async createArchive(payload: Record<string, unknown>, etag: string): Promise<ArchiveCreateResponse> {
    const result = await this.request<ArchiveCreateResponse>("/api/v1/archives", {
      method: "POST",
      json: payload,
      headers: { "if-match": etag },
    });
    return {
      ...result,
      document: {
        ...result.document,
        etag: result.document.etag.replace(/^W\//, ""),
      },
    };
  }

  archives() {
    return this.request<ArchiveListResponse>("/api/v1/archives");
  }

  archive(archiveId: string) {
    return this.request<ArchiveDetail>(`/api/v1/archives/${encodeURIComponent(archiveId)}`);
  }

  deleteArchive(archiveId: string) {
    return this.request<{ ok: boolean }>(`/api/v1/archives/${encodeURIComponent(archiveId)}`, {
      method: "DELETE",
    });
  }

  /* media */
  startUpload(payload: Record<string, unknown>, sheetId?: string) {
    return this.request<{
      mediaId: string;
      state: string;
      partCount: number;
      partBytes: number;
      cipherBytes: number;
      replayed: boolean;
      sheetId?: string;
    }>(sheetId === undefined ? "/api/v1/media/uploads" : `/api/v1/media/uploads?sheet=${encodeURIComponent(sheetId)}`, { method: "POST", json: payload });
  }

  async uploadPart(mediaId: string, partNumber: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    const response = await fetch(
      `/api/v1/media/uploads/${encodeURIComponent(mediaId)}/parts/${partNumber}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "x-txt-request": "1",
        },
        body: bytes as unknown as BodyInit,
        credentials: "same-origin",
        signal,
      },
    );
    if (!response.ok) {
      let code = "UPLOAD_FAILED";
      let message = `part upload failed (${response.status})`;
      try {
        const parsed = (await response.json()) as { error?: ApiErrorBody };
        if (parsed?.error) {
          code = parsed.error.code;
          message = parsed.error.message;
        }
      } catch {
        // ignore
      }
      throw new ApiRequestError(response.status, code, message);
    }
  }

  completeUpload(mediaId: string) {
    return this.request<{ mediaId: string; state: string; cipherBytes: number }>(
      `/api/v1/media/uploads/${encodeURIComponent(mediaId)}/complete`,
      { method: "POST", json: {} },
    );
  }

  cancelUpload(mediaId: string) {
    return this.request<{ ok: boolean }>(
      `/api/v1/media/uploads/${encodeURIComponent(mediaId)}`,
      { method: "DELETE" },
    );
  }

  /* sessions & account */
  deleteAccount(operationId: string) {
    return this.request<{ ok: boolean; operationId: string; state: string }>("/api/v1/account", {
      method: "DELETE",
      json: { confirm: "DELETE", operationId },
    });
  }
}

export const api = new ApiClient();

/* JSON-serializable WebAuthn option shapes (the browser API consumes the
 * base64url forms directly; the server sends JSON per spec §12.2). */
export interface PublicKeyCredentialCreationOptionsJSON {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: string; alg: number }>;
  excludeCredentials?: Array<{ id: string; type: string; transports?: string[] }>;
  authenticatorSelection?: Record<string, unknown>;
  attestation?: string;
  extensions?: Record<string, unknown>;
}

export interface PublicKeyCredentialRequestOptionsJSON {
  challenge: string;
  rpId: string;
  allowCredentials?: Array<{ id: string; type: string; transports?: string[] }>;
  userVerification?: string;
  extensions?: Record<string, unknown>;
}
