-- Migration: a constraint added inside a DO block is still audited
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_escrows_trade') THEN
    ALTER TABLE escrows ADD CONSTRAINT fk_escrows_trade FOREIGN KEY (trade_id) REFERENCES trades(id);
  END IF;
END $$;
