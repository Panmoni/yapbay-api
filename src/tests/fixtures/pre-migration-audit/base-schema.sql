-- Minimal schema the pre-migration-audit fixtures run against.
CREATE TABLE accounts (
  id SERIAL PRIMARY KEY,
  wallet_address VARCHAR(64) UNIQUE NOT NULL,
  nickname VARCHAR(255)
);

CREATE TABLE trades (
  id SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_trades_account ON trades(account_id);

CREATE TABLE escrows (
  id SERIAL PRIMARY KEY,
  trade_id INTEGER NOT NULL
);

CREATE TABLE notes (
  id SERIAL PRIMARY KEY,
  body TEXT
);
