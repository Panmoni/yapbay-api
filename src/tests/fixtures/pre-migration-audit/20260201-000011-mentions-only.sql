-- Migration: add notes.title. Comments may say DROP TABLE trades or TRUNCATE notes.
/* DELETE FROM notes; */
ALTER TABLE notes ADD COLUMN IF NOT EXISTS title TEXT;
COMMENT ON COLUMN notes.title IS 'never TRUNCATE or DROP TABLE this';

-- DOWN
ALTER TABLE notes DROP COLUMN IF EXISTS title;
