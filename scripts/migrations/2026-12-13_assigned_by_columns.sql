-- 2026-12-13_assigned_by_columns.sql
-- Purpose: Track who submitted/assigned each walk-in enquiry.
-- assigned_by_user_id / assigned_by_name are written from the authenticated session
-- at lead-creation time (POST /api/walkin_enquiries). They are distinct from:
--   assigned_to / assigned_to_user_id  — the sales manager / employee who owns the lead
--   assigned_receptionist / _user_id   — only set on self-assign flows, null otherwise
-- These two new columns are always set regardless of which role created the lead.

ALTER TABLE walkin_enquiries
  ADD COLUMN IF NOT EXISTS assigned_by_user_id INTEGER REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS assigned_by_name    VARCHAR(255);

-- Backfill 1: rows where the receptionist FK is set — use that as the assigner.
-- (These are self-assigned receptionist leads where the FK was already written.)
UPDATE walkin_enquiries
SET
  assigned_by_user_id = assigned_receptionist_user_id,
  assigned_by_name    = assigned_receptionist
WHERE assigned_by_user_id IS NULL
  AND assigned_receptionist_user_id IS NOT NULL;

-- Backfill 2: older rows where only the name string is stored (pre-FK migration).
-- Resolve the name to a user id where possible; fall back to name-only.
UPDATE walkin_enquiries w
SET
  assigned_by_user_id = u.id,
  assigned_by_name    = w.assigned_receptionist
FROM users u
WHERE w.assigned_by_user_id IS NULL
  AND w.assigned_receptionist IS NOT NULL
  AND LOWER(TRIM(u.name)) = LOWER(TRIM(w.assigned_receptionist))
  AND u.organization_id    = w.organization_id
  AND u.deleted_at IS NULL;

-- Backfill 3: name-only rows that could not be resolved to a user id.
UPDATE walkin_enquiries
SET assigned_by_name = assigned_receptionist
WHERE assigned_by_user_id IS NULL
  AND assigned_by_name    IS NULL
  AND assigned_receptionist IS NOT NULL;

-- Index for filtering/grouping by assigner.
CREATE INDEX IF NOT EXISTS idx_we_assigned_by_user_id
  ON walkin_enquiries (assigned_by_user_id);
