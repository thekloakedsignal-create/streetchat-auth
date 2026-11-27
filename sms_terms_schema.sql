-- StreetChat SMS terms acceptance (2026-11-27): one record per account that
-- the person has seen the SMS Terms & Privacy Policy. The page shows the
-- SMS terms once per signed-in account, before chat opens; this flag is
-- what makes it "once". Safe to re-run: columns are added only if missing.
ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_terms_accepted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_terms_version TEXT;
