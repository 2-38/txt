-- Read-only past backups (archives) and their media references (spec §12.1).
-- Additive migration: safe to apply before deploying the new Worker.

CREATE TABLE IF NOT EXISTS document_archives (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  document_id       TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_sync_epoch INTEGER NOT NULL,
  source_revision   INTEGER NOT NULL,
  format_version    INTEGER NOT NULL,
  key_version       INTEGER NOT NULL,
  meta_nonce        BLOB NOT NULL CHECK (length(meta_nonce) = 12),
  meta_ciphertext   BLOB NOT NULL,
  body_nonce        BLOB NOT NULL CHECK (length(body_nonce) = 12),
  body_ciphertext   BLOB NOT NULL,
  body_bytes        INTEGER NOT NULL CHECK (body_bytes > 0),
  payload_hash32    BLOB NOT NULL CHECK (length(payload_hash32) = 32),
  created_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_archives_account_created
  ON document_archives(account_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_archives_doc_source
  ON document_archives(document_id, source_sync_epoch, source_revision);

CREATE TABLE IF NOT EXISTS archive_media (
  archive_id  TEXT NOT NULL REFERENCES document_archives(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  media_id    TEXT NOT NULL,
  PRIMARY KEY (archive_id, media_id),
  FOREIGN KEY (document_id, media_id) REFERENCES media(document_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_archive_media_ref
  ON archive_media(document_id, media_id);
