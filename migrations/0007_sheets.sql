-- Keep the main document and its existing foreign keys in place.
CREATE TABLE sheets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  sync_epoch INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 0,
  encrypted_revision INTEGER NOT NULL DEFAULT 0,
  format_version INTEGER NOT NULL,
  key_version INTEGER NOT NULL,
  mutation_id TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  last_payload_hash32 BLOB NOT NULL,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1))
);
CREATE INDEX idx_sheets_account ON sheets(account_id, created_at, id);

ALTER TABLE media ADD COLUMN sheet_id TEXT REFERENCES sheets(id) ON DELETE CASCADE;
CREATE INDEX idx_media_sheet ON media(sheet_id);
CREATE TABLE sheet_media (
  document_id TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  PRIMARY KEY (document_id, media_id)
);
CREATE INDEX idx_sheet_media_ref ON sheet_media(media_id);

CREATE TABLE sheet_shares (
  id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('read', 'edit')),
  public_key BLOB NOT NULL CHECK (length(public_key) = 65),
  UNIQUE (sheet_id, mode)
);

-- Legacy Workers can still save the main document during a rollout. Their
-- media queries use document_id alone, so enforce the boundary in D1 too.
CREATE TRIGGER main_media_ownership
BEFORE INSERT ON document_media
WHEN EXISTS (SELECT 1 FROM media WHERE id = NEW.media_id AND sheet_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'additional sheet attachment cannot reference main');
END;

CREATE TRIGGER archive_media_ownership
BEFORE INSERT ON archive_media
WHEN EXISTS (SELECT 1 FROM media WHERE id = NEW.media_id AND sheet_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'additional sheet attachment cannot reference a main archive');
END;

CREATE TRIGGER sheet_media_ownership
BEFORE INSERT ON sheet_media
WHEN NOT EXISTS (SELECT 1 FROM media WHERE id = NEW.media_id AND sheet_id = NEW.document_id)
BEGIN
  SELECT RAISE(ABORT, 'attachment belongs to another sheet');
END;

CREATE TRIGGER protect_referenced_sheet_media
BEFORE UPDATE OF state ON media
WHEN OLD.state = 'ready' AND NEW.state = 'deleting'
  AND EXISTS (SELECT 1 FROM sheet_media WHERE media_id = OLD.id)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- Legacy main saves must not start the grace period for a live sheet reference.
CREATE TRIGGER protect_referenced_sheet_media_grace
BEFORE UPDATE OF unreferenced_at ON media
WHEN NEW.unreferenced_at IS NOT NULL
  AND EXISTS (SELECT 1 FROM sheet_media WHERE media_id = OLD.id)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- A single owner-verified checkpoint per sheet. Ciphertext retains its
-- original document AAD and revision. It is never delivered to guests.
CREATE TABLE sheet_recovery (
  id TEXT PRIMARY KEY REFERENCES sheets(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  sync_epoch INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  encrypted_revision INTEGER NOT NULL,
  format_version INTEGER NOT NULL,
  key_version INTEGER NOT NULL,
  mutation_id TEXT NOT NULL,
  nonce BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE sheet_recovery_media (
  document_id TEXT NOT NULL REFERENCES sheet_recovery(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  PRIMARY KEY (document_id, media_id)
);
CREATE INDEX idx_sheet_recovery_media_ref ON sheet_recovery_media(media_id);

CREATE TRIGGER protect_checkpoint_media
BEFORE UPDATE OF state ON media
WHEN OLD.state = 'ready' AND NEW.state = 'deleting'
  AND EXISTS (SELECT 1 FROM sheet_recovery_media WHERE media_id = OLD.id)
BEGIN
  SELECT RAISE(IGNORE);
END;
