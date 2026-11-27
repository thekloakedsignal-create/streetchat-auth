-- StreetChat unified identity: one account per person, shared by web and SMS.
-- No email, no phone number, no social login, no passkey, no device binding.
-- Identity is the username (first + last name, case-insensitive) plus a
-- personally chosen phrase, stored only as an Argon2id hash.
-- Phone numbers are communication channels, never identity: they live nowhere
-- in this table. Recovery contacts are deliberately absent: no independent
-- recovery method exists yet, and none may become a barrier to initial access.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Normalized username: trimmed, single spaces, all lowercase.
    -- Uniqueness is enforced on this normalized form, so "Jane Doe",
    -- "jane doe" and "JANE DOE" are the same account.
    username TEXT NOT NULL UNIQUE,
    -- Display name as the person wrote it, e.g. "Jane Doe".
    display_name TEXT NOT NULL,
    -- Argon2id hash of the personal phrase. Never plaintext.
    password_hash TEXT NOT NULL,
    middle_initial TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ,
    -- Login-attempt protection, kept in the database so it works the same
    -- for web and SMS: after 5 consecutive failures the account pauses
    -- for 15 minutes. A successful login resets the counter.
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    -- Onboarding (2026-11-27): a hint question the person wrote to remind
    -- themselves of their secret phrase (a prompt, never the phrase), the
    -- Terms of Service acceptance record, and the optional, separate SMS
    -- opt-in. A phone number is a communication channel, not identity: it
    -- is stored only when SMS consent was given.
    hint_question TEXT,
    terms_accepted_at TIMESTAMPTZ,
    terms_version TEXT,
    phone_number TEXT,
    sms_consent_at TIMESTAMPTZ,
    -- SMS terms (2026-11-27): when this account last saw the SMS Terms &
    -- Privacy Policy. The page shows them once per signed-in account,
    -- before chat opens; this is what makes it "once".
    sms_terms_accepted_at TIMESTAMPTZ,
    sms_terms_version TEXT
);

CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (lower(username));
CREATE INDEX IF NOT EXISTS idx_users_status ON users (status);
