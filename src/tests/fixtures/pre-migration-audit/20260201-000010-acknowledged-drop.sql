-- Migration: drop accounts.nickname, acknowledged
-- audit-ack: destructive nickname has been unread since the profile rewrite
ALTER TABLE accounts DROP COLUMN IF EXISTS nickname;
