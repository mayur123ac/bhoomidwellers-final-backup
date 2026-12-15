-- 2026-12-15_hr_org_access.sql
--
-- HR Global Access Foundation
--
-- Creates hr_org_access: explicit, server-validated authorization grants
-- that allow HR users to access employee data across multiple organizations.
--
-- Design (Option 2 from audit):
--   Each row is a grant: this HR user may access this organization.
--   requireHR() reads these rows; routes use WHERE organization_id = ANY($ids).
--   Super Admin manages grants; HR never sees or modifies them.
--
-- Auto-seed:  all existing active HR users → all existing organizations.
-- Auto-grant: a database trigger adds all active HR users to every new org
--             so manual assignment is never needed for new orgs.
--
-- Safety:
--   All CREATE TABLE / CREATE INDEX use IF NOT EXISTS.
--   INSERT uses ON CONFLICT DO NOTHING (idempotent).
--   Wrapped in a transaction — rolls back on any error.
--   No destructive changes. No data modification. No existing columns touched.

BEGIN;

-- ── 1. hr_org_access table ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS hr_org_access (
  hr_user_id      INTEGER  NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organization_id UUID     NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  granted_by      INTEGER  REFERENCES users(id),
  granted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hr_user_id, organization_id)
);

CREATE INDEX IF NOT EXISTS idx_hr_org_access_hr_user
  ON hr_org_access (hr_user_id);

CREATE INDEX IF NOT EXISTS idx_hr_org_access_org
  ON hr_org_access (organization_id);


-- ── 2. Seed existing HR users with all current organizations ─────────────────
--
-- Any user whose role normalizes to 'hr' (case-insensitive) gets access to
-- every organization currently in the system. Inactive users and deleted users
-- are excluded; they can be re-granted if re-activated.

INSERT INTO hr_org_access (hr_user_id, organization_id)
SELECT u.id, o.id
FROM users u
CROSS JOIN organizations o
WHERE lower(trim(u.role)) = 'hr'
  AND u.is_active = true
  AND (u.deleted_at IS NULL)
ON CONFLICT (hr_user_id, organization_id) DO NOTHING;


-- ── 3. Trigger: auto-grant new organizations to all active HR users ──────────
--
-- When a Super Admin creates a new organization, every active HR user
-- automatically receives access to it. This prevents the need to manually
-- assign each new org to HR after creation.

CREATE OR REPLACE FUNCTION fn_auto_grant_hr_new_org()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO hr_org_access (hr_user_id, organization_id)
  SELECT u.id, NEW.id
  FROM users u
  WHERE lower(trim(u.role)) = 'hr'
    AND u.is_active = true
    AND (u.deleted_at IS NULL)
  ON CONFLICT (hr_user_id, organization_id) DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_hr_org_access_new_org ON organizations;
CREATE TRIGGER trg_hr_org_access_new_org
  AFTER INSERT ON organizations
  FOR EACH ROW
  EXECUTE FUNCTION fn_auto_grant_hr_new_org();

COMMIT;
