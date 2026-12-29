-- Which extra sheets were deleted: the random id and whose it was, and nothing
-- of what was on them. The rows go with the account.
CREATE TABLE deleted_sheets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE
);
CREATE INDEX idx_deleted_sheets_account ON deleted_sheets(account_id);

-- The request that made a sheet may arrive once more, long after it was given
-- up. It must not bring back a sheet that was deleted meanwhile. Enforced here,
-- so that Workers of the version before keep to it as well: for them, too, no
-- row was written, and they answer 409.
CREATE TRIGGER deleted_sheet_stays_deleted
BEFORE INSERT ON sheets
WHEN EXISTS (SELECT 1 FROM deleted_sheets WHERE id = NEW.id)
BEGIN
  SELECT RAISE(IGNORE);
END;

-- The attachments of a deleted sheet outlive it until they are collected, and
-- are nobody's meanwhile. Without their sheet they would look like main's own:
-- this tells them apart, and goes with them.
CREATE TABLE deleted_sheet_media (
  media_id TEXT PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE
);

CREATE TRIGGER deleted_sheet_media_not_in_main
BEFORE INSERT ON document_media
WHEN EXISTS (SELECT 1 FROM deleted_sheet_media WHERE media_id = NEW.media_id)
BEGIN
  SELECT RAISE(ABORT, 'attachment of a deleted sheet cannot reference main');
END;

CREATE TRIGGER deleted_sheet_media_not_in_archive
BEFORE INSERT ON archive_media
WHEN EXISTS (SELECT 1 FROM deleted_sheet_media WHERE media_id = NEW.media_id)
BEGIN
  SELECT RAISE(ABORT, 'attachment of a deleted sheet cannot reference a main archive');
END;
