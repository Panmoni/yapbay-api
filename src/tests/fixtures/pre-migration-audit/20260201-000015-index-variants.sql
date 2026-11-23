-- Migration: a DESC index and a composite index in another order still cover their keys
CREATE TABLE IF NOT EXISTS trade_ratings (
  id SERIAL PRIMARY KEY,
  trade_id INTEGER NOT NULL REFERENCES trades(id),
  account_id INTEGER NOT NULL,
  rater_id INTEGER NOT NULL,
  CONSTRAINT fk_ratings_pair FOREIGN KEY (rater_id, account_id) REFERENCES account_pairs(a, b)
);
CREATE INDEX IF NOT EXISTS public.idx_trade_ratings_trade ON trade_ratings (trade_id DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_trade_ratings_pair ON trade_ratings (account_id, rater_id);
