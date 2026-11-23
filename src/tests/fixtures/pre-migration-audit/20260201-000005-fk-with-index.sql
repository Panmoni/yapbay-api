-- Migration: trade comments, with the index on trade_id
CREATE TABLE IF NOT EXISTS trade_comments (
  id SERIAL PRIMARY KEY,
  trade_id INTEGER NOT NULL REFERENCES trades(id),
  account_id INTEGER NOT NULL,
  body TEXT,
  CONSTRAINT fk_trade_comments_account FOREIGN KEY (account_id) REFERENCES accounts(id),
  UNIQUE (account_id, trade_id)
);
CREATE INDEX IF NOT EXISTS idx_trade_comments_trade ON trade_comments(trade_id);
