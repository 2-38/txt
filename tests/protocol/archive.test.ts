/**
 * Protocol tests for read-only archives (spec §6.3, §11.1).
 *
 * Covers deterministic test vectors for archiveKey / archiveMetaAAD /
 * archiveBodyAAD, AAD tampering rejection, cross-domain ciphertext misuse
 * rejection, metadata construction/validation, and archive size limits.
 */

import { describe, expect, it } from "vitest";

import {
  ARCHIVE_META_SCHEMA_VERSION,
  MAX_ARCHIVE_BODY_CIPHERTEXT_BYTES,
  MAX_ARCHIVE_META_CIPHERTEXT_BYTES,
  MAX_ARCHIVE_PREVIEW_CHARS,
  MAX_ARCHIVE_TOTAL_BODY_BYTES,
  MAX_ARCHIVES_PER_ACCOUNT,
  aesGcmDecrypt,
  aesGcmEncrypt,
  archiveBodyAad,
  archiveMetaAad,
  buildArchiveMeta,
  createEmptyDocument,
  deriveArchiveKey,
  deriveDocumentKey,
  describeDocument,
  documentAad,
  extractPlainText,
  isEmptyDocumentModel,
  serializeArchiveMeta,
  serializeDocument,
  utf8,
  validateArchiveMeta,
} from "../../packages/protocol/src/index.ts";
import type { DocumentModel } from "../../packages/protocol/src/document.ts";

const ACCOUNT_ID = "8cf3a2b1-0000-4000-8000-000000000001";
const DOCUMENT_ID = "8cf3a2b1-0000-4000-8000-000000000002";
const ARCHIVE_ID = "8cf3a2b1-0000-4000-8000-000000000010";
const VAULT_KEY = new Uint8Array(32).fill(0x17);
const NONCE = new Uint8Array(12).fill(0x33);

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("archive crypto contract (spec §6.3)", () => {
  it("matches fixed known-answer vectors for archiveKey, archiveMetaAad, and archiveBodyAad", async () => {
    const key = await deriveArchiveKey(VAULT_KEY, ARCHIVE_ID, ACCOUNT_ID, DOCUMENT_ID, 1);
    expect(key.byteLength).toBe(32);
    expect(hex(key)).toBe("40682ce29dd8d9194b8313650759f9bff68ae376f5f91ce657287c8d92118c34");

    // Swapping accountId and documentId produces a distinct key.
    const swapped = await deriveArchiveKey(VAULT_KEY, ARCHIVE_ID, DOCUMENT_ID, ACCOUNT_ID, 1);
    expect(hex(swapped)).not.toBe(hex(key));

    // Domain-separated from documentKey even when mutationId === archiveId.
    const docKey = await deriveDocumentKey(VAULT_KEY, ARCHIVE_ID, ACCOUNT_ID, DOCUMENT_ID, 1);
    expect(hex(key)).not.toBe(hex(docKey));

    const metaAad = archiveMetaAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 17);
    const bodyAad = archiveBodyAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 17);
    expect(hex(metaAad)).toBe(
      "000000137478742f76312f617263686976652d6d657461" +
        "000000080000000000000001" +
        "000000080000000000000001" +
        "000000108cf3a2b1000040008000000000000001" +
        "000000108cf3a2b1000040008000000000000002" +
        "000000108cf3a2b1000040008000000000000010" +
        "000000080000000000000011",
    );
    expect(hex(bodyAad)).toBe(
      "000000137478742f76312f617263686976652d626f6479" +
        "000000080000000000000001" +
        "000000080000000000000001" +
        "000000108cf3a2b1000040008000000000000001" +
        "000000108cf3a2b1000040008000000000000002" +
        "000000108cf3a2b1000040008000000000000010" +
        "000000080000000000000011",
    );
  });

  it("rejects any AAD field tampering on meta and body ciphertexts", async () => {
    const key = await deriveArchiveKey(VAULT_KEY, ARCHIVE_ID, ACCOUNT_ID, DOCUMENT_ID, 1);
    const metaAad = archiveMetaAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 5);
    const bodyAad = archiveBodyAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 5);
    const metaCt = await aesGcmEncrypt(key, NONCE, utf8('{"schemaVersion":1}'), metaAad);
    const bodyCt = await aesGcmEncrypt(key, NONCE, utf8('{"schemaVersion":1}'), bodyAad);

    // Legitimate decrypts succeed.
    expect(new TextDecoder().decode(await aesGcmDecrypt(key, NONCE, metaCt, metaAad))).toBe('{"schemaVersion":1}');
    expect(new TextDecoder().decode(await aesGcmDecrypt(key, NONCE, bodyCt, bodyAad))).toBe('{"schemaVersion":1}');

    // Swapping meta <-> body AAD fails.
    await expect(aesGcmDecrypt(key, NONCE, metaCt, bodyAad)).rejects.toThrow();
    await expect(aesGcmDecrypt(key, NONCE, bodyCt, metaAad)).rejects.toThrow();

    // Tampering sourceRevision, formatVersion, keyVersion, archiveId, documentId, accountId all fail.
    const otherId = "8cf3a2b1-0000-4000-8000-000000000099";
    await expect(
      aesGcmDecrypt(key, NONCE, bodyCt, archiveBodyAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 6)),
    ).rejects.toThrow();
    await expect(
      aesGcmDecrypt(key, NONCE, bodyCt, archiveBodyAad(2, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 5)),
    ).rejects.toThrow();
    await expect(
      aesGcmDecrypt(key, NONCE, bodyCt, archiveBodyAad(1, 2, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 5)),
    ).rejects.toThrow();
    await expect(
      aesGcmDecrypt(key, NONCE, bodyCt, archiveBodyAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, otherId, 5)),
    ).rejects.toThrow();
    await expect(
      aesGcmDecrypt(key, NONCE, bodyCt, archiveBodyAad(1, 1, ACCOUNT_ID, otherId, ARCHIVE_ID, 5)),
    ).rejects.toThrow();
    await expect(
      aesGcmDecrypt(key, NONCE, bodyCt, archiveBodyAad(1, 1, otherId, DOCUMENT_ID, ARCHIVE_ID, 5)),
    ).rejects.toThrow();
  });

  it("prevents reusing live-document ciphertext as an archive or vice versa", async () => {
    const doc = createEmptyDocument();
    const plain = utf8(serializeDocument(doc));

    const docKey = await deriveDocumentKey(VAULT_KEY, ARCHIVE_ID, ACCOUNT_ID, DOCUMENT_ID, 1);
    const docAad = documentAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 5);
    const docCt = await aesGcmEncrypt(docKey, NONCE, plain, docAad);

    const archKey = await deriveArchiveKey(VAULT_KEY, ARCHIVE_ID, ACCOUNT_ID, DOCUMENT_ID, 1);
    const archAad = archiveBodyAad(1, 1, ACCOUNT_ID, DOCUMENT_ID, ARCHIVE_ID, 5);
    const archCt = await aesGcmEncrypt(archKey, NONCE, plain, archAad);

    // Live doc ciphertext cannot open as archive body.
    await expect(aesGcmDecrypt(archKey, NONCE, docCt, archAad)).rejects.toThrow();
    // Archive body ciphertext cannot open as live doc.
    await expect(aesGcmDecrypt(docKey, NONCE, archCt, docAad)).rejects.toThrow();
  });
});

describe("archive metadata & helpers", () => {
  it("detects empty documents accurately", () => {
    expect(isEmptyDocumentModel(createEmptyDocument())).toBe(true);
    expect(
      isEmptyDocumentModel({
        schemaVersion: 1,
        blocks: [{ id: "00000000-0000-4000-8000-000000000001", type: "text", text: "a" }],
        media: {},
      }),
    ).toBe(false);
    expect(
      isEmptyDocumentModel({
        schemaVersion: 1,
        blocks: [
          { id: "00000000-0000-4000-8000-000000000001", type: "text", text: "" },
          { id: "00000000-0000-4000-8000-000000000002", type: "media", mediaId: "00000000-0000-4000-8000-000000000003" },
          { id: "00000000-0000-4000-8000-000000000004", type: "text", text: "" },
        ],
        media: {},
      }),
    ).toBe(false);
  });

  it("builds preview from first non-empty line, truncating by code points, and counts chars/media", () => {
    const longLine = "😀".repeat(MAX_ARCHIVE_PREVIEW_CHARS + 10);
    const doc: DocumentModel = {
      schemaVersion: 1,
      blocks: [
        { id: "00000000-0000-4000-8000-000000000001", type: "text", text: "\n  \n" + longLine + "\nsecond" },
        { id: "00000000-0000-4000-8000-000000000002", type: "media", mediaId: "00000000-0000-4000-8000-000000000099" },
        { id: "00000000-0000-4000-8000-000000000003", type: "text", text: "末尾" },
      ],
      media: {},
    };
    const meta = buildArchiveMeta(doc, 1798195665627);
    expect(meta.schemaVersion).toBe(ARCHIVE_META_SCHEMA_VERSION);
    expect(meta.archivedAt).toBe(1798195665627);
    expect(Array.from(meta.preview).length).toBe(MAX_ARCHIVE_PREVIEW_CHARS);
    expect(meta.preview).toBe("😀".repeat(MAX_ARCHIVE_PREVIEW_CHARS));
    expect(meta.mediaCount).toBe(1);
    expect(meta.label).toBeNull();
    expect(validateArchiveMeta(JSON.parse(serializeArchiveMeta(meta)))).toEqual([]);
  });

  it("extracts plain text cleanly with spec §8 media placeholders and no internal keys", () => {
    const single: DocumentModel = {
      schemaVersion: 1,
      blocks: [{ id: "00000000-0000-4000-8000-000000000001", type: "text", text: "a\n\nb\n" }],
      media: {},
    };
    expect(extractPlainText(single)).toBe("a\n\nb\n");

    const mediaId = "00000000-0000-4000-8000-000000000099";
    const withMedia: DocumentModel = {
      schemaVersion: 1,
      blocks: [
        { id: "00000000-0000-4000-8000-000000000001", type: "text", text: "before" },
        { id: "00000000-0000-4000-8000-000000000002", type: "media", mediaId },
        { id: "00000000-0000-4000-8000-000000000003", type: "text", text: "after" },
      ],
      media: {
        [mediaId]: {
          kind: "image",
          name: "photo.png",
          mime: "image/png",
          plainBytes: 123,
          cryptoFormat: 1,
          chunkBytes: 1_048_576,
          chunkCount: 1,
          noncePrefix: "AAAAAAAAAAA",
          fileKey: "SECRET_FILE_KEY_NEVER_COPIED_00000000000000",
        },
      },
    };
    const copied = extractPlainText(withMedia);
    expect(copied).toBe("before\n[画像: photo.png]\nafter");
    expect(copied).not.toContain("SECRET_FILE_KEY");

    const mediaOnly: DocumentModel = {
      schemaVersion: 1,
      blocks: [
        { id: "00000000-0000-4000-8000-000000000001", type: "text", text: "" },
        { id: "00000000-0000-4000-8000-000000000002", type: "media", mediaId },
        { id: "00000000-0000-4000-8000-000000000003", type: "text", text: "" },
      ],
      media: withMedia.media,
    };
    expect(extractPlainText(mediaOnly)).toBe("[画像: photo.png]");
  });

  it("rejects malformed archive metadata and exposes consistent limits", () => {
    expect(validateArchiveMeta(null).length).toBeGreaterThan(0);
    expect(validateArchiveMeta({ schemaVersion: 2 }).length).toBeGreaterThan(0);
    expect(
      validateArchiveMeta({
        schemaVersion: 1,
        archivedAt: -1,
        preview: 123,
        charCount: -5,
        mediaCount: 1.5,
        label: 42,
      }).length,
    ).toBeGreaterThanOrEqual(5);

    expect(MAX_ARCHIVES_PER_ACCOUNT).toBe(100);
    expect(MAX_ARCHIVE_TOTAL_BODY_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_ARCHIVE_META_CIPHERTEXT_BYTES).toBe(4096);
    expect(MAX_ARCHIVE_BODY_CIPHERTEXT_BYTES).toBe(1_048_576 + 16);
  });
});

describe("what a list needs of a sheet (spec §21)", () => {
  const sheet = (...texts: string[]): DocumentModel => ({
    schemaVersion: 1,
    blocks: texts.map((text, index) => ({ id: `8cf3a2b1-0000-4000-8000-0000000000${20 + index}`, type: "text", text })),
    media: {},
  });

  it("is its first line with text and whether anything is in it", () => {
    expect(describeDocument(sheet("\n  読みたい本  \n・海辺の図鑑"))).toEqual({ preview: "読みたい本", more: "・海辺の図鑑", hasMedia: false, blank: false });
    expect(describeDocument(createEmptyDocument())).toEqual({ preview: "", more: "", hasMedia: false, blank: true });
    // A line of signs that nobody can see is no name; the next line is.
    expect(describeDocument(sheet("\u200b\u200e\n\u00ad\n読みたい本")).preview).toBe("読みたい本");
    expect(describeDocument(sheet("買い物\n\n \u200b\n りんご \n牛乳")).more).toBe("りんご 牛乳");
    const long = "あ".repeat(MAX_ARCHIVE_PREVIEW_CHARS);
    expect(describeDocument(sheet(`${long}い\nう`))).toMatchObject({ preview: long, more: "い う" });
    expect(describeDocument(sheet(`x\n${long}い\nう`)).more).toBe(long);
    expect(describeDocument(sheet("\u200b\u2060"))).toEqual({ preview: "", more: "", hasMedia: false, blank: false });
  });

  it("spec: the cut keeps something to see, however many invisible signs stand before it", () => {
    const line = `${"\u200b".repeat(MAX_ARCHIVE_PREVIEW_CHARS)} 読みたい本`;
    expect(describeDocument(sheet(line)).preview).toBe("読みたい本");
    // By whole characters, also here: no half of a sign outside the BMP.
    const books = `\u2060${"📚".repeat(MAX_ARCHIVE_PREVIEW_CHARS + 1)}`;
    expect(describeDocument(sheet(books)).preview).toBe("📚".repeat(MAX_ARCHIVE_PREVIEW_CHARS));
    expect(describeDocument(sheet("👨\u200d👩\u200d👧 の\u200b写真\r\u200b2枚")).preview).toBe("👨\u200d👩\u200d👧 の\u200b写真\r\u200b2枚");
    // What a backup keeps is what it always kept.
    expect(buildArchiveMeta(sheet(line), 0).preview).toBe("\u200b".repeat(MAX_ARCHIVE_PREVIEW_CHARS));
    expect(buildArchiveMeta(sheet("\u200b\n読みたい本"), 0).preview).toBe("\u200b");
  });

  it("spec: a sheet with only a space or a line break is not a blank one", () => {
    expect(describeDocument(sheet(" ")).blank).toBe(false);
    expect(describeDocument(sheet("\n")).blank).toBe(false);
  });
});
