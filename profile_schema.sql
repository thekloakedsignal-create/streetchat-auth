-- StreetChat profile: optional facts and preferences on the user's own
-- account row in Neon. Everything is optional; an empty profile is fine.
-- The photo is a small data URL (the page downscales it before sending).
-- Document bytes also move to Neon: user_files gains a data column, so
-- Important Documents no longer needs object storage that was never set up.

ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS age INTEGER;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pets TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS theme TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS language TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS voice TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo TEXT;

ALTER TABLE user_files ADD COLUMN IF NOT EXISTS data BYTEA;
ALTER TABLE user_files ALTER COLUMN bucket DROP NOT NULL;
ALTER TABLE user_files ALTER COLUMN storage_key DROP NOT NULL;
