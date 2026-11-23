-- Migration: tie escrows to trades
ALTER TABLE escrows
  ADD CONSTRAINT fk_escrows_trade FOREIGN KEY (trade_id) REFERENCES trades(id);
