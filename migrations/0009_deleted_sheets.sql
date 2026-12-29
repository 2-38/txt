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
