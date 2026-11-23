-- Fixture: a DROP COLUMN that carries the acknowledgement marker.
-- breaking-change-ack: no released code reads this column since v1.4
ALTER TABLE accounts DROP COLUMN IF EXISTS phone_country_code;
