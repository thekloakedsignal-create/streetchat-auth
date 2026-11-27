-- StreetChat onboarding (2026-11-27): hint question, Terms of Service
-- acceptance, and the optional, separate SMS opt-in.
-- Safe to re-run: every column is added only if it does not exist yet.
-- A phone number is a communication channel, not identity: it is stored
-- only when SMS consent was given, never as part of account creation.
ALTER TABLE users ADD COLUMN IF NOT EXISTS hint_question TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_number TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_consent_at TIMESTAMPTZ;
