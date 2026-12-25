/**
 * Read-only past backup (archive) model, limits, and metadata helpers
 * (spec §6.3, §11.1, §12.1).
 *
 * Archives freeze a point-in-time snapshot of the single sheet in two
 * independently encrypted layers:
 * - lightweight metadata (date, automatic first-line preview, char/media counts)
 * - full DocumentModel body snapshot (identical schema to the live sheet)
 *
 * No plaintext metadata or content is ever sent to the server.
 */

import { TAG_BYTES } from "./crypto.ts";
import { MAX_DOCUMENT_JSON_BYTES } from "./document.ts";
import type { DocumentModel } from "./document.ts";

export const ARCHIVE_META_SCHEMA_VERSION = 1;
export const MAX_ARCHIVES_PER_ACCOUNT = 100;
export const MAX_ARCHIVE_TOTAL_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_ARCHIVE_META_CIPHERTEXT_BYTES = 4096; // 4 KiB
export const MAX_ARCHIVE_BODY_CIPHERTEXT_BYTES = MAX_DOCUMENT_JSON_BYTES + TAG_BYTES;
export const MAX_ARCHIVE_PREVIEW_CHARS = 80;

export interface ArchiveMeta {
  schemaVersion: number;
  archivedAt: number;
  preview: string;
  charCount: number;
  mediaCount: number;
  label: string | null;
}

/** True when a document has no text characters and no media blocks. */
export function isEmptyDocumentModel(doc: DocumentModel): boolean {
  for (const block of doc.blocks) {
    if (block.type === "media") return false;
    if (block.text.length > 0) return false;
  }
  return true;
}

/** Extracts plain text from a DocumentModel for clipboard copy. */
export function extractPlainText(doc: DocumentModel): string {
  const textBlocks = doc.blocks.filter((block) => block.type === "text");
  if (textBlocks.length === 0) return "";
  if (textBlocks.length === 1) return textBlocks[0]!.text;
  return textBlocks
    .map((block) => block.text)
    .filter((text) => text.length > 0)
    .join("\n");
}

/** Builds the encrypted metadata payload for an archive snapshot. */
export function buildArchiveMeta(doc: DocumentModel, archivedAt: number): ArchiveMeta {
  let preview = "";
  let charCount = 0;
  let mediaCount = 0;

  for (const block of doc.blocks) {
    if (block.type === "media") {
      mediaCount += 1;
      continue;
    }
    charCount += Array.from(block.text).length;
    if (preview === "" && block.text.length > 0) {
      for (const line of block.text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          preview = Array.from(trimmed).slice(0, MAX_ARCHIVE_PREVIEW_CHARS).join("");
          break;
        }
      }
    }
  }

  return {
    schemaVersion: ARCHIVE_META_SCHEMA_VERSION,
    archivedAt,
    preview,
    charCount,
    mediaCount,
    label: null,
  };
}

/** Deterministic JSON serialization with fixed key order. */
export function serializeArchiveMeta(meta: ArchiveMeta): string {
  return JSON.stringify({
    schemaVersion: meta.schemaVersion,
    archivedAt: meta.archivedAt,
    preview: meta.preview,
    charCount: meta.charCount,
    mediaCount: meta.mediaCount,
    label: meta.label,
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/** Validates decrypted archive metadata; empty array means valid. */
export function validateArchiveMeta(input: unknown): string[] {
  const issues: string[] = [];
  if (!isPlainObject(input)) return ["archiveMeta: not an object"];
  if (input.schemaVersion !== ARCHIVE_META_SCHEMA_VERSION) {
    issues.push(`archiveMeta.schemaVersion: unsupported (${String(input.schemaVersion)})`);
  }
  if (!isSafeNonNegativeInt(input.archivedAt)) {
    issues.push("archiveMeta.archivedAt: must be a non-negative integer");
  }
  if (typeof input.preview !== "string") {
    issues.push("archiveMeta.preview: must be a string");
  } else if (Array.from(input.preview).length > 512) {
    issues.push("archiveMeta.preview: too long");
  }
  if (!isSafeNonNegativeInt(input.charCount)) {
    issues.push("archiveMeta.charCount: must be a non-negative integer");
  }
  if (!isSafeNonNegativeInt(input.mediaCount)) {
    issues.push("archiveMeta.mediaCount: must be a non-negative integer");
  }
  if (
    input.label !== null &&
    (typeof input.label !== "string" || Array.from(input.label).length > 200)
  ) {
    issues.push("archiveMeta.label: must be null or a short string");
  }
  return issues;
}
