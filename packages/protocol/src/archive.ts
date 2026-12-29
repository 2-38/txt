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
import type { DocumentModel, MediaInfo, MediaKind } from "./document.ts";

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

const MEDIA_KIND_LABEL: Record<MediaKind, string> = {
  image: "画像",
  video: "動画",
  audio: "音声",
};

/**
 * Plaintext placeholder for a media block on clipboard copy (spec §8).
 * Never emits fileKey, noncePrefix, or other internal key material.
 */
export function formatMediaPlaceholder(
  info: Pick<MediaInfo, "kind" | "name"> | undefined,
  fallbackKind?: string,
): string {
  const kind = info?.kind ?? (fallbackKind as MediaKind | undefined);
  const label = (kind && MEDIA_KIND_LABEL[kind]) || "添付";
  const name = info?.name?.trim() ?? "";
  return name.length > 0 ? `[${label}: ${name}]` : `[${label}]`;
}

/**
 * Extracts plaintext from a DocumentModel for clipboard copy (spec §8).
 * Text blocks are preserved; media blocks become `[画像: ファイル名]` etc.
 */
export function extractPlainText(doc: DocumentModel): string {
  if (doc.blocks.length === 0) return "";
  if (doc.blocks.length === 1 && doc.blocks[0]!.type === "text") {
    return doc.blocks[0]!.text;
  }
  const parts: string[] = [];
  for (const block of doc.blocks) {
    if (block.type === "text") {
      if (block.text.length > 0) parts.push(block.text);
    } else {
      parts.push(formatMediaPlaceholder(doc.media[block.mediaId]));
    }
  }
  return parts.join("\n");
}

/** What `take` keeps of the first line of which it keeps anything, cut; "" when there is none. */
function firstLine(doc: DocumentModel, take: (line: string) => string): string {
  for (const block of doc.blocks) {
    if (block.type === "media") continue;
    for (const line of block.text.split("\n")) {
      const kept = take(line.trim());
      if (kept) return Array.from(kept).slice(0, MAX_ARCHIVE_PREVIEW_CHARS).join("");
    }
  }
  return "";
}

/** Builds the encrypted metadata payload for an archive snapshot. */
export function buildArchiveMeta(doc: DocumentModel, archivedAt: number): ArchiveMeta {
  let charCount = 0;
  let mediaCount = 0;

  for (const block of doc.blocks) {
    if (block.type === "media") {
      mediaCount += 1;
      continue;
    }
    charCount += Array.from(block.text).length;
  }

  return {
    schemaVersion: ARCHIVE_META_SCHEMA_VERSION,
    archivedAt,
    preview: firstLine(doc, (line) => line),
    charCount,
    mediaCount,
    label: null,
  };
}

/** What a list needs of a sheet (spec §21). */
export interface SheetContent {
  /** First line with something to see; "" when there is none. */
  preview: string;
  /** What follows it, on one line and as short: tells sheets with the same first line from each other. */
  more: string;
  hasMedia: boolean;
  /** Nothing at all in it, not even a space. */
  blank: boolean;
}

/**
 * Zero-width spaces, joiners and the like alone are no name, so a name begins
 * at the first thing to see: the cut could otherwise leave only what is not.
 */
const FROM_VISIBLE = /[^\s\p{Default_Ignorable_Code_Point}].*/su;

/** The text from its first visible sign on, on one line, and no more of it than is asked for. */
function visibleStart(doc: DocumentModel, length: number): { first: string; rest: string } {
  const start = { first: "", rest: "" };
  for (const block of doc.blocks) {
    if (block.type === "media") continue;
    for (const line of block.text.split("\n")) {
      const signs = Array.from(FROM_VISIBLE.exec(line.trim())?.[0] ?? "");
      const from = start.first ? 0 : length;
      if (!start.first) start.first = signs.slice(0, length).join("");
      const more = signs.slice(from).join("");
      if (more) start.rest = Array.from(start.rest ? `${start.rest} ${more}` : more).slice(0, length).join("");
      if (Array.from(start.rest).length >= length) return start;
    }
  }
  return start;
}

export function describeDocument(doc: DocumentModel): SheetContent {
  const { first, rest } = visibleStart(doc, MAX_ARCHIVE_PREVIEW_CHARS);
  return {
    preview: first,
    more: rest,
    hasMedia: doc.blocks.some((block) => block.type === "media"),
    blank: isEmptyDocumentModel(doc),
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
