-- Migration: index trades.created_at without blocking writes
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_trades_created ON trades(created_at);
