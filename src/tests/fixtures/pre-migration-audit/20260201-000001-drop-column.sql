-- Migration: drop accounts.nickname
ALTER TABLE accounts DROP COLUMN IF EXISTS nickname;
