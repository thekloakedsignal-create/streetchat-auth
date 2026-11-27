-- StreetChat side-menu data layer (piece 2).
--
-- All tables are per-user: every row carries user_id REFERENCES users(id)
-- ON DELETE CASCADE, so deleting a user removes their stars, goals,
-- contacts, appointments, and journal entries with them. Personal data
-- lives here only — never in the public RAG chunks.
--
-- Tables:
--   starred_resources  saved RAG resources (a document and/or a chunk)
--   goals              housing-plan / short-term / long-term goals
--   goal_progress      notes attached to a goal
--   contacts           address book (case worker, clinic, shelter, ...)
--   appointments       calendar entries with optional SMS reminders

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS starred_resources (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    document_id INT REFERENCES documents(id) ON DELETE CASCADE,
    chunk_id INT REFERENCES chunks(id) ON DELETE CASCADE,
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (document_id IS NOT NULL OR chunk_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_starred_user_created ON starred_resources (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS goals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('housing-plan', 'short-term', 'long-term')),
    target_date DATE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'paused')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_goals_user_created ON goals (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS goal_progress (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    goal_id UUID NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
    note TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_goal_progress_goal_created ON goal_progress (goal_id, created_at DESC);

CREATE TABLE IF NOT EXISTS contacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    phone TEXT,
    role TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_contacts_user_created ON contacts (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS appointments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    address TEXT,
    appt_at TIMESTAMPTZ NOT NULL,
    contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
    notes TEXT,
    remind_via TEXT NOT NULL DEFAULT 'sms' CHECK (remind_via IN ('sms', 'web', 'none')),
    remind_at TIMESTAMPTZ,
    reminder_sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_appointments_user_appt ON appointments (user_id, appt_at);
CREATE INDEX IF NOT EXISTS idx_appointments_due ON appointments (remind_at) WHERE remind_via = 'sms' AND reminder_sent_at IS NULL;
