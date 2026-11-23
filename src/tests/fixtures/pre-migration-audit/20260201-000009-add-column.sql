-- Migration: add accounts.bio
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS bio TEXT;
