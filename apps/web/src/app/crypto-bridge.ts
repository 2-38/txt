/**
 * Crypto bridge: the main thread's handle to the crypto worker (spec §9.1).
 *
 * All document/media encryption happens in the worker so input handling stays
 * free. Requests are correlated by requestId; the worker never receives the
 * VaultKey more than once per unlock.
 */

import type { DocumentModel } from "../../../../packages/protocol/src/document.ts";
import type { ArchiveMeta, SheetContent } from "../../../../packages/protocol/src/archive.ts";
import { AppFileError, inTime } from "./app-files.ts";
import { trustedScriptUrl } from "./trusted-types.ts";

interface EncryptedDocument {
  mutationId: string;
  encryptedRevision: number;
  formatVersion: number;
  keyVersion: number;
  nonce: string;
  ciphertext: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export class CryptoBridge {
  private worker: Worker;
  private pending = new Map<string, Pending>();
  private unlocked: Promise<void>;
  private resolveUnlocked: (() => void) | null = null;
  private rejectUnlocked: ((reason: Error) => void) | null = null;
  private locked = false;
  /** Whether the worker has answered once: until then an error is about its file. */
  private runs = false;
  private isMissing = false;
  /**
   * Media IDs dropped while repairing the last decrypted document (spec §8).
   * The load path re-saves the repaired model so every client sees a clean
   * document; the list is informational only.
   */
  private lastDropped: string[] = [];

  constructor(workerUrl: string) {
    this.worker = new Worker(trustedScriptUrl(workerUrl), { type: "module", name: "txt-crypto" });
    this.unlocked = new Promise((resolve, reject) => {
      this.resolveUnlocked = resolve;
      this.rejectUnlocked = reject;
    });
    // Nobody may be waiting yet when the worker fails or the bridge is locked.
    this.unlocked.catch(() => undefined);
    this.worker.addEventListener("message", (event) => this.onMessage(event));
    this.worker.addEventListener("error", (event) => {
      this.isMissing = !this.runs;
      this.rejectUnlocked?.(this.isMissing ? new AppFileError() : new Error(event.message || "crypto worker failed"));
    });
  }

  private onMessage(event: MessageEvent): void {
    const data = event.data as Record<string, unknown>;
    const type = data.type as string;
    this.runs = true;
    this.isMissing = false; // it was only late
    if (type === "unlocked") {
      this.resolveUnlocked?.();
      this.resolveUnlocked = null;
      return;
    }
    if (type === "locked") return;
    const requestId = data.requestId as string | undefined;
    if (type === "error") {
      const pending = requestId ? this.pending.get(requestId) : undefined;
      if (pending) {
        this.pending.delete(requestId as string);
        pending.reject(new Error(String(data.reason ?? "crypto error")));
      }
      return;
    }
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    if (type === "decrypt-failed") {
      pending.reject(new Error(String(data.reason ?? "decrypt failed")));
      return;
    }
    pending.resolve(data);
  }

  private request<T>(message: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    // A terminated worker never answers: fail at once so the caller's own
    // cleanup (an upload cancelling itself, for one) can run.
    if (this.locked) return Promise.reject(new Error("locked"));
    const requestId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(requestId, { resolve: resolve as (value: unknown) => void, reject });
      this.worker.postMessage({ ...message, requestId }, transfer);
    });
  }

  /** Unlocks the worker with the VaultKey for this account/document. */
  async unlock(options: {
    vaultKey: Uint8Array;
    accountId: string;
    documentId: string;
    keyVersion: number;
  }): Promise<void> {
    if (this.locked) throw new Error("locked"); // as in request(): nobody would answer
    if (this.isMissing) throw new AppFileError();
    // Each unlock replaces the previous pending promise: the worker answers
    // "unlocked" per message, so the waiter must be re-armed before sending.
    this.unlocked = new Promise((resolve, reject) => {
      this.resolveUnlocked = resolve;
      this.rejectUnlocked = reject;
    });
    this.unlocked.catch(() => undefined);
    this.worker.postMessage({
      type: "unlock",
      vaultKey: options.vaultKey,
      accountId: options.accountId,
      documentId: options.documentId,
      keyVersion: options.keyVersion,
    });
    try {
      await inTime(this.unlocked);
    } catch (error) {
      this.isMissing = error instanceof AppFileError;
      throw error;
    }
  }

  /**
   * Ends this bridge for good: the worker wipes its key and is then
   * terminated, so no copy of the VaultKey survives in a parked thread. Every
   * unlock builds a new bridge.
   */
  lock(): void {
    if (this.locked) return;
    this.locked = true;
    this.worker.postMessage({ type: "lock" });
    this.worker.terminate();
    this.rejectUnlocked?.(new Error("locked"));
    this.rejectUnlocked = null;
    for (const [, pending] of this.pending) {
      pending.reject(new Error("locked"));
    }
    this.pending.clear();
  }

  async encryptDocument(options: {
    mutationId: string;
    encryptedRevision: number;
    formatVersion: number;
    keyVersion: number;
    document: DocumentModel;
    documentJson: string;
  }): Promise<{ nonce: string; ciphertext: string }> {
    const response = await this.request<{ nonce: string; ciphertext: string }>({
      type: "encrypt-document",
      mutationId: options.mutationId,
      encryptedRevision: options.encryptedRevision,
      formatVersion: options.formatVersion,
      keyVersion: options.keyVersion,
      documentJson: options.documentJson,
    });
    return { nonce: response.nonce, ciphertext: response.ciphertext };
  }

  async decryptDocument(options: EncryptedDocument): Promise<DocumentModel> {
    const response = await this.request<{ document: DocumentModel; droppedMediaIds?: string[] }>({
      type: "decrypt-document",
      ...options,
    });
    this.lastDropped = Array.isArray(response.droppedMediaIds) ? response.droppedMediaIds : [];
    return response.document;
  }

  /** Opens a sheet inside the worker and brings out only what a list needs of it. */
  async describeDocument(options: EncryptedDocument): Promise<SheetContent> {
    const { mutationId, encryptedRevision, formatVersion, keyVersion, nonce, ciphertext } = options;
    const response = await this.request<{ content: SheetContent }>({
      type: "decrypt-document",
      describe: true,
      mutationId, encryptedRevision, formatVersion, keyVersion, nonce, ciphertext,
    });
    return response.content;
  }

  /** Media entries the worker had to drop to open the last decrypted document. */
  get lastDroppedMediaIds(): string[] {
    return this.lastDropped;
  }

  async encryptChunk(options: {
    documentId: string;
    mediaId: string;
    fileKey: string;
    noncePrefix: string;
    cryptoFormat: number;
    totalPlainBytes: number;
    index: number;
    plaintext: Uint8Array;
  }): Promise<Uint8Array> {
    const buffer = options.plaintext.buffer.slice(
      options.plaintext.byteOffset,
      options.plaintext.byteOffset + options.plaintext.byteLength,
    ) as ArrayBuffer;
    const response = await this.request<{ ciphertext: ArrayBuffer }>(
      {
        type: "encrypt-chunk",
        documentId: options.documentId,
        mediaId: options.mediaId,
        fileKey: options.fileKey,
        noncePrefix: options.noncePrefix,
        cryptoFormat: options.cryptoFormat,
        totalPlainBytes: options.totalPlainBytes,
        index: options.index,
        plaintext: buffer,
      },
      [buffer],
    );
    return new Uint8Array(response.ciphertext);
  }

  async decryptChunk(options: {
    documentId: string;
    mediaId: string;
    fileKey: string;
    noncePrefix: string;
    cryptoFormat: number;
    totalPlainBytes: number;
    chunkPlainBytes: number;
    index: number;
    ciphertext: Uint8Array;
  }): Promise<Uint8Array> {
    const buffer = options.ciphertext.buffer.slice(
      options.ciphertext.byteOffset,
      options.ciphertext.byteOffset + options.ciphertext.byteLength,
    ) as ArrayBuffer;
    const response = await this.request<{ plaintext: ArrayBuffer }>(
      {
        type: "decrypt-chunk",
        documentId: options.documentId,
        mediaId: options.mediaId,
        fileKey: options.fileKey,
        noncePrefix: options.noncePrefix,
        cryptoFormat: options.cryptoFormat,
        totalPlainBytes: options.totalPlainBytes,
        chunkPlainBytes: options.chunkPlainBytes,
        index: options.index,
        ciphertext: buffer,
      },
      [buffer],
    );
    return new Uint8Array(response.plaintext);
  }

  async encryptArchive(options: {
    archiveId: string;
    sourceRevision: number;
    formatVersion: number;
    keyVersion: number;
    metaJson: string;
    bodyJson: string;
  }): Promise<{
    metaNonce: string;
    metaCiphertext: string;
    bodyNonce: string;
    bodyCiphertext: string;
  }> {
    const response = await this.request<{
      metaNonce: string;
      metaCiphertext: string;
      bodyNonce: string;
      bodyCiphertext: string;
    }>({
      type: "encrypt-archive",
      ...options,
    });
    return {
      metaNonce: response.metaNonce,
      metaCiphertext: response.metaCiphertext,
      bodyNonce: response.bodyNonce,
      bodyCiphertext: response.bodyCiphertext,
    };
  }

  async decryptArchiveMeta(options: {
    archiveId: string;
    sourceRevision: number;
    formatVersion: number;
    keyVersion: number;
    metaNonce: string;
    metaCiphertext: string;
  }): Promise<ArchiveMeta> {
    const response = await this.request<{ meta: ArchiveMeta }>({
      type: "decrypt-archive-meta",
      ...options,
    });
    return response.meta;
  }

  async decryptArchiveBody(options: {
    archiveId: string;
    sourceRevision: number;
    formatVersion: number;
    keyVersion: number;
    bodyNonce: string;
    bodyCiphertext: string;
  }): Promise<DocumentModel> {
    const response = await this.request<{ document: DocumentModel }>({
      type: "decrypt-archive-body",
      ...options,
    });
    return response.document;
  }
}
