/**
 * Crypto worker (spec §9.1, §9.8, §6.3).
 *
 * Heavy crypto (document encryption, media chunk encryption) is separated from
 * input handling so keystrokes are never blocked. The VaultKey lives only in
 * this worker's memory and in the main thread's memory during an unlocked
 * session; it is never persisted and never sent to the server.
 *
 * The draft cache is IndexedDB-backed and holds only ciphertext (spec §6.4).
 */

import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  archiveBodyAad,
  archiveMetaAad,
  deriveArchiveKey,
  deriveDocumentKey,
  documentAad,
  mediaChunkAad,
  mediaChunkNonce,
  randomBytes,
} from "../../../../packages/protocol/src/crypto.ts";
import { fromBase64Url, toBase64Url } from "../../../../packages/protocol/src/base64url.ts";
import { repairOrphanedMedia, validateDocument } from "../../../../packages/protocol/src/document.ts";
import type { DocumentModel, MediaInfo } from "../../../../packages/protocol/src/document.ts";
import { describeDocument, validateArchiveMeta } from "../../../../packages/protocol/src/archive.ts";
import type { ArchiveMeta } from "../../../../packages/protocol/src/archive.ts";

interface UnlockMessage {
  type: "unlock";
  /** Raw bytes (preferred) or base64url text. */
  vaultKey: Uint8Array;
  accountId: string;
  documentId: string;
  keyVersion: number;
}

interface LockMessage {
  type: "lock";
}

interface EncryptMessage {
  type: "encrypt-document";
  requestId: string;
  mutationId: string;
  encryptedRevision: number;
  formatVersion: number;
  keyVersion: number;
  documentJson: string;
}

interface DecryptMessage {
  type: "decrypt-document";
  requestId: string;
  /** Answer with its first line and whether it is blank, not with the document (§21). */
  describe?: boolean;
  mutationId: string;
  encryptedRevision: number;
  formatVersion: number;
  keyVersion: number;
  nonce: string;
  ciphertext: string;
}

interface EncryptChunkMessage {
  type: "encrypt-chunk";
  requestId: string;
  documentId: string;
  mediaId: string;
  fileKey: string;
  noncePrefix: string;
  cryptoFormat: number;
  totalPlainBytes: number;
  index: number;
  plaintext: ArrayBuffer;
}

interface DecryptChunkMessage {
  type: "decrypt-chunk";
  requestId: string;
  documentId: string;
  mediaId: string;
  fileKey: string;
  noncePrefix: string;
  cryptoFormat: number;
  totalPlainBytes: number;
  chunkPlainBytes: number;
  index: number;
  ciphertext: ArrayBuffer;
}

interface EncryptArchiveMessage {
  type: "encrypt-archive";
  requestId: string;
  archiveId: string;
  sourceRevision: number;
  formatVersion: number;
  keyVersion: number;
  metaJson: string;
  bodyJson: string;
}

interface DecryptArchiveMetaMessage {
  type: "decrypt-archive-meta";
  requestId: string;
  archiveId: string;
  sourceRevision: number;
  formatVersion: number;
  keyVersion: number;
  metaNonce: string;
  metaCiphertext: string;
}

interface DecryptArchiveBodyMessage {
  type: "decrypt-archive-body";
  requestId: string;
  archiveId: string;
  sourceRevision: number;
  formatVersion: number;
  keyVersion: number;
  bodyNonce: string;
  bodyCiphertext: string;
}

type Incoming =
  | UnlockMessage
  | LockMessage
  | EncryptMessage
  | DecryptMessage
  | EncryptChunkMessage
  | DecryptChunkMessage
  | EncryptArchiveMessage
  | DecryptArchiveMetaMessage
  | DecryptArchiveBodyMessage;

interface SessionKeys {
  vaultKey: Uint8Array;
  accountId: string;
  documentId: string;
  keyVersion: number;
}

let session: SessionKeys | null = null;

function requireSession(): SessionKeys {
  if (!session) throw new Error("locked");
  return session;
}

async function handleEncryptDocument(message: EncryptMessage): Promise<void> {
  const keys = requireSession();
  const snapshotKey = await deriveDocumentKey(
    keys.vaultKey,
    message.mutationId,
    keys.accountId,
    keys.documentId,
    message.keyVersion,
  );
  const aad = documentAad(
    message.formatVersion,
    message.keyVersion,
    keys.accountId,
    keys.documentId,
    message.mutationId,
    message.encryptedRevision,
  );
  const plaintext = new TextEncoder().encode(message.documentJson);
  const nonce = randomBytes(12);
  const ciphertext = await aesGcmEncrypt(snapshotKey, nonce, plaintext, aad);
  post({
    type: "encrypted-document",
    requestId: message.requestId,
    nonce: toBase64Url(nonce),
    ciphertext: toBase64Url(ciphertext),
  });
}

async function handleDecryptDocument(message: DecryptMessage): Promise<void> {
  const keys = requireSession();
  const snapshotKey = await deriveDocumentKey(
    keys.vaultKey,
    message.mutationId,
    keys.accountId,
    keys.documentId,
    message.keyVersion,
  );
  const aad = documentAad(
    message.formatVersion,
    message.keyVersion,
    keys.accountId,
    keys.documentId,
    message.mutationId,
    message.encryptedRevision,
  );
  try {
    const plaintext = await aesGcmDecrypt(
      snapshotKey,
      fromBase64Url(message.nonce),
      fromBase64Url(message.ciphertext),
      aad,
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    // An entry that no block references carries no visible content, so a
    // document whose only defect is such an entry is opened after dropping it
    // (the client then re-saves the repaired model). Everything else still
    // fails closed: repairing unknown damage could destroy visible content.
    const repaired = repairOrphanedMedia(parsed);
    if (!repaired) {
      const issues = validateDocument(parsed);
      post({
        type: "decrypt-failed",
        requestId: message.requestId,
        reason: `validation: ${issues.join("; ")}`,
      });
      return;
    }
    if (message.describe) {
      post({ type: "described-document", requestId: message.requestId, content: describeDocument(repaired.document) });
      return;
    }
    post({
      type: "decrypted-document",
      requestId: message.requestId,
      document: repaired.document,
      droppedMediaIds: repaired.dropped,
    });
  } catch (error) {
    post({
      type: "decrypt-failed",
      requestId: message.requestId,
      reason: (error as Error).message,
    });
  }
}

async function handleEncryptChunk(message: EncryptChunkMessage): Promise<void> {
  requireSession();
  const fileKey = fromBase64Url(message.fileKey);
  const noncePrefix = fromBase64Url(message.noncePrefix);
  const plaintext = new Uint8Array(message.plaintext);
  const aad = mediaChunkAad(
    message.cryptoFormat,
    session?.accountId ?? "",
    message.documentId,
    message.mediaId,
    message.index,
    message.totalPlainBytes,
    plaintext.byteLength,
  );
  const nonce = mediaChunkNonce(noncePrefix, message.index);
  const ciphertext = await aesGcmEncrypt(fileKey, nonce, plaintext, aad);
  post({
    type: "encrypted-chunk",
    requestId: message.requestId,
    ciphertext: ciphertext.buffer,
  }, [ciphertext.buffer]);
}

async function handleDecryptChunk(message: DecryptChunkMessage): Promise<void> {
  requireSession();
  const fileKey = fromBase64Url(message.fileKey);
  const noncePrefix = fromBase64Url(message.noncePrefix);
  const aad = mediaChunkAad(
    message.cryptoFormat,
    session?.accountId ?? "",
    message.documentId,
    message.mediaId,
    message.index,
    message.totalPlainBytes,
    message.chunkPlainBytes,
  );
  const nonce = mediaChunkNonce(noncePrefix, message.index);
  const plaintext = await aesGcmDecrypt(
    fileKey,
    nonce,
    new Uint8Array(message.ciphertext),
    aad,
  );
  post(
    { type: "decrypted-chunk", requestId: message.requestId, plaintext: plaintext.buffer },
    [plaintext.buffer],
  );
}

async function handleEncryptArchive(message: EncryptArchiveMessage): Promise<void> {
  const keys = requireSession();
  const archiveKey = await deriveArchiveKey(
    keys.vaultKey,
    message.archiveId,
    keys.accountId,
    keys.documentId,
    message.keyVersion,
  );
  const metaAad = archiveMetaAad(
    message.formatVersion,
    message.keyVersion,
    keys.accountId,
    keys.documentId,
    message.archiveId,
    message.sourceRevision,
  );
  const bodyAad = archiveBodyAad(
    message.formatVersion,
    message.keyVersion,
    keys.accountId,
    keys.documentId,
    message.archiveId,
    message.sourceRevision,
  );
  const encoder = new TextEncoder();
  const metaNonce = randomBytes(12);
  const bodyNonce = randomBytes(12);
  const [metaCiphertext, bodyCiphertext] = await Promise.all([
    aesGcmEncrypt(archiveKey, metaNonce, encoder.encode(message.metaJson), metaAad),
    aesGcmEncrypt(archiveKey, bodyNonce, encoder.encode(message.bodyJson), bodyAad),
  ]);
  post({
    type: "encrypted-archive",
    requestId: message.requestId,
    metaNonce: toBase64Url(metaNonce),
    metaCiphertext: toBase64Url(metaCiphertext),
    bodyNonce: toBase64Url(bodyNonce),
    bodyCiphertext: toBase64Url(bodyCiphertext),
  });
}

async function handleDecryptArchiveMeta(message: DecryptArchiveMetaMessage): Promise<void> {
  const keys = requireSession();
  const archiveKey = await deriveArchiveKey(
    keys.vaultKey,
    message.archiveId,
    keys.accountId,
    keys.documentId,
    message.keyVersion,
  );
  const aad = archiveMetaAad(
    message.formatVersion,
    message.keyVersion,
    keys.accountId,
    keys.documentId,
    message.archiveId,
    message.sourceRevision,
  );
  try {
    const plaintext = await aesGcmDecrypt(
      archiveKey,
      fromBase64Url(message.metaNonce),
      fromBase64Url(message.metaCiphertext),
      aad,
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    const issues = validateArchiveMeta(parsed);
    if (issues.length > 0) {
      post({
        type: "decrypt-failed",
        requestId: message.requestId,
        reason: `validation: ${issues.join("; ")}`,
      });
      return;
    }
    post({
      type: "decrypted-archive-meta",
      requestId: message.requestId,
      meta: parsed as ArchiveMeta,
    });
  } catch (error) {
    post({
      type: "decrypt-failed",
      requestId: message.requestId,
      reason: (error as Error).message,
    });
  }
}

async function handleDecryptArchiveBody(message: DecryptArchiveBodyMessage): Promise<void> {
  const keys = requireSession();
  const archiveKey = await deriveArchiveKey(
    keys.vaultKey,
    message.archiveId,
    keys.accountId,
    keys.documentId,
    message.keyVersion,
  );
  const aad = archiveBodyAad(
    message.formatVersion,
    message.keyVersion,
    keys.accountId,
    keys.documentId,
    message.archiveId,
    message.sourceRevision,
  );
  try {
    const plaintext = await aesGcmDecrypt(
      archiveKey,
      fromBase64Url(message.bodyNonce),
      fromBase64Url(message.bodyCiphertext),
      aad,
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    const repaired = repairOrphanedMedia(parsed);
    if (!repaired) {
      const issues = validateDocument(parsed);
      post({
        type: "decrypt-failed",
        requestId: message.requestId,
        reason: `validation: ${issues.join("; ")}`,
      });
      return;
    }
    post({
      type: "decrypted-archive-body",
      requestId: message.requestId,
      document: repaired.document,
    });
  } catch (error) {
    post({
      type: "decrypt-failed",
      requestId: message.requestId,
      reason: (error as Error).message,
    });
  }
}

function post(message: Record<string, unknown>, transfer: Transferable[] = []): void {
  (self as unknown as { postMessage(data: unknown, transfer?: Transferable[]): void }).postMessage(
    message,
    transfer,
  );
}

self.addEventListener("message", (event: MessageEvent<Incoming>) => {
  const message = event.data;
  void (async () => {
    try {
      switch (message.type) {
        case "unlock": {
          // The reader of the sheet names is unlocked once per sheet (§21).
          session?.vaultKey.fill(0);
          session = {
            vaultKey: message.vaultKey,
            accountId: message.accountId,
            documentId: message.documentId,
            keyVersion: message.keyVersion,
          };
          post({ type: "unlocked" });
          break;
        }
        case "lock":
          session?.vaultKey.fill(0);
          session = null;
          post({ type: "locked" });
          break;
        case "encrypt-document":
          await handleEncryptDocument(message);
          break;
        case "decrypt-document":
          await handleDecryptDocument(message);
          break;
        case "encrypt-chunk":
          await handleEncryptChunk(message);
          break;
        case "decrypt-chunk":
          await handleDecryptChunk(message);
          break;
        case "encrypt-archive":
          await handleEncryptArchive(message);
          break;
        case "decrypt-archive-meta":
          await handleDecryptArchiveMeta(message);
          break;
        case "decrypt-archive-body":
          await handleDecryptArchiveBody(message);
          break;
      }
    } catch (error) {
      post({
        type: "error",
        requestId: "requestId" in message ? message.requestId : undefined,
        reason: (error as Error).message,
      });
    }
  })();
});

export type { DocumentModel, MediaInfo };
