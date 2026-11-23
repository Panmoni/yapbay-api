-- Fixture: additive change that only mentions breaking words in comments,
-- strings and the DOWN section. A note saying DROP TABLE here is harmless.
/* RENAME in a block comment is harmless too. */
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS nickname VARCHAR(255);
ALTER TABLE accounts ALTER COLUMN nickname DROP NOT NULL;
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_nickname_check;
COMMENT ON COLUMN accounts.nickname IS 'never DROP COLUMN or rename this';

-- DOWN
ALTER TABLE accounts DROP COLUMN IF EXISTS nickname;
