-- 2026-12-14_canonical_employee_identity.sql
--
-- Option C: Shared attendance lifecycle, org-specific reporting.
--
-- A person employed at multiple organisations (e.g. Parwati Construction AND
-- APR Construction) has a single physical identity. When they mark attendance
-- at one org, the record is projected to every org that has opted in via an
-- attendance_sharing_rule. The source org controls the lifecycle (checkout,
-- remark, auto-complete). Target orgs get read-only projections and calculate
-- their own punctuality from the shared timestamps.
--
-- New tables:
--   canonical_employees          — identity anchor (one row per real person)
--   attendance_sharing_rules     — per-org opt-in: source → target
--   canonical_attendance_events  — lifecycle ledger (single source of truth)
--
-- Altered tables:
--   users                        — users.canonical_employee_id FK
--   attendance_records           — canonical_event_id, is_projection, nullable login_session_id

-- ── 1. Identity anchor ──────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS canonical_employees (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by_org_id UUID       REFERENCES organizations(id) ON DELETE SET NULL
);

COMMENT ON TABLE canonical_employees IS
  'One row per real person who works at multiple organisations. '
  'users.canonical_employee_id FK is the membership join.';

-- ── 2. Users: canonical identity FK ────────────────────────────────────────

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS canonical_employee_id UUID
    REFERENCES canonical_employees(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS users_canonical_employee_id_idx
  ON users(canonical_employee_id)
  WHERE canonical_employee_id IS NOT NULL;

-- ── 3. Sharing rules ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS attendance_sharing_rules (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  source_org_id UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  target_org_id UUID        NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  is_active     BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by    INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT attendance_sharing_rules_direction_unique UNIQUE (source_org_id, target_org_id),
  CONSTRAINT attendance_sharing_rules_no_self          CHECK  (source_org_id <> target_org_id)
);

COMMENT ON TABLE attendance_sharing_rules IS
  'Admin opt-in: employees from source_org whose canonical_employee_id also '
  'resolves to a user in target_org will have attendance projected there.';

-- ── 4. Canonical attendance events (lifecycle ledger) ───────────────────────

CREATE TABLE IF NOT EXISTS canonical_attendance_events (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_employee_id UUID       NOT NULL REFERENCES canonical_employees(id) ON DELETE RESTRICT,
  event_type           TEXT        NOT NULL CHECK (event_type IN (
                                     'ATTENDANCE_MARKED',
                                     'ATTENDANCE_CHECKED_OUT',
                                     'ATTENDANCE_RESUMED',
                                     'ATTENDANCE_AUTO_COMPLETED'
                                   )),
  attendance_date      DATE        NOT NULL,
  event_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source_org_id        UUID        NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  source_employee_id   INTEGER     NOT NULL REFERENCES users(id)         ON DELETE RESTRICT,
  -- Payload fields duplicated here so projections can be rebuilt without
  -- re-reading attendance_records / attendance_periods.
  login_time           TIMESTAMPTZ,
  logout_time          TIMESTAMPTZ,
  working_seconds      INTEGER,
  metadata             JSONB,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS canonical_attendance_events_employee_date_idx
  ON canonical_attendance_events(canonical_employee_id, attendance_date);

CREATE INDEX IF NOT EXISTS canonical_attendance_events_source_org_date_idx
  ON canonical_attendance_events(source_org_id, attendance_date);

-- ── 5. attendance_records: add canonical tracking columns ───────────────────

ALTER TABLE attendance_records
  ADD COLUMN IF NOT EXISTS canonical_event_id UUID
    REFERENCES canonical_attendance_events(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS is_projection BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS attendance_records_canonical_event_idx
  ON attendance_records(canonical_event_id)
  WHERE canonical_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS attendance_records_projection_lookup_idx
  ON attendance_records(organization_id, employee_id, is_projection)
  WHERE is_projection = TRUE;

-- ── 6. Make login_session_id nullable (projection rows have no target-org session) ──
--
-- The original migration (2026-08-18_attendance_tables.sql) created:
--   login_session_id INTEGER NOT NULL UNIQUE → employee_sessions(id)
--
-- Projection rows belong to a user who has no employee_session in the target
-- org (they logged in to the source org). We keep uniqueness but allow NULL.

ALTER TABLE attendance_records
  ALTER COLUMN login_session_id DROP NOT NULL;

-- Drop the implicit unique constraint created by the original migration.
-- PostgreSQL names it after the column by default: table_col_key.
ALTER TABLE attendance_records
  DROP CONSTRAINT IF EXISTS attendance_records_login_session_id_key;

-- Partial unique index: uniqueness only where a session exists (source rows).
-- NULL values do not conflict with each other under a partial unique index.
CREATE UNIQUE INDEX IF NOT EXISTS attendance_records_login_session_unique
  ON attendance_records(login_session_id)
  WHERE login_session_id IS NOT NULL;
