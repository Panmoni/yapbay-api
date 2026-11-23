-- Migration: index trades.created_at
CREATE INDEX IF NOT EXISTS idx_trades_created ON trades(created_at);
