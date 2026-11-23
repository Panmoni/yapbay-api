-- Migration: quoted identifiers do not hide a foreign key
CREATE TABLE IF NOT EXISTS "trade_flags" (
  "id" SERIAL PRIMARY KEY,
  "trade_id" INTEGER NOT NULL REFERENCES trades(id)
);
