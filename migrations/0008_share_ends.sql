-- How many links of each kind of a sheet have been ended: turned off, or ended
-- by putting the sheet back. Replacing one is not counted, its id says enough.
-- A request for the first link of a kind says the number it knows. One that
-- arrives late must not undo that links were turned off meanwhile.
ALTER TABLE sheets ADD COLUMN read_shares_ended INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sheets ADD COLUMN edit_shares_ended INTEGER NOT NULL DEFAULT 0;

-- Counted here, so that what Workers of the version before end counts as well.
CREATE TRIGGER count_share_ends
AFTER DELETE ON sheet_shares
BEGIN
  UPDATE sheets
     SET read_shares_ended = read_shares_ended + (OLD.mode = 'read'),
         edit_shares_ended = edit_shares_ended + (OLD.mode = 'edit')
   WHERE id = OLD.sheet_id;
END;
