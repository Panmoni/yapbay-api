-- Migration: trade comments, missing the index on trade_id
CREATE TABLE IF NOT EXISTS trade_comments (
  id SERIAL PRIMARY KEY,
  trade_id INTEGER NOT NULL REFERENCES trades(id),
  body TEXT
);
