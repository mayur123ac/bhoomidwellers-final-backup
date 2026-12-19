-- HR "Delete employee" (lib/employeeRemoval.ts): a deleted employee stays as a
-- hidden row (users.deleted_at IS NOT NULL) so payroll, calls, chats and leads
-- keep pointing at a real name. Without this migration that hidden row keeps
-- its email and username "taken" in the organization forever, so the same
-- person could never be re-hired with their own email.
--
-- What changes:
--   users_org_email_unique_idx     (organization_id, lower(email))    now ignores deleted rows
--   users_org_username_unique_idx  (organization_id, lower(username)) now ignores deleted rows
--   users_org_username_key         dropped: the case-insensitive index above already
--                                  enforces the same rule (and more) for live rows
--   idx_users_employee_code_org_unique  unchanged on purpose: employee codes are
--                                  never reused, even after a deletion
--
-- Safety: the new indexes are strictly looser than the old ones, so they cannot
-- fail to build on existing data. No code uses ON CONFLICT on any of them
-- (checked 2026-12-19). Runs in one transaction; the users table is small.
-- Idempotent: safe to re-run.
--
-- Preflight (informational): how many rows are already deleted.
--   SELECT count(*) FILTER (WHERE deleted_at IS NOT NULL) AS deleted, count(*) AS total FROM users;
--
-- Rollback (only valid while no deleted row shares an email/username with a live row
-- in the same organization):
--   BEGIN;
--   DROP INDEX IF EXISTS users_org_email_unique_idx;
--   CREATE UNIQUE INDEX users_org_email_unique_idx ON users (organization_id, lower(email::text))
--     WHERE organization_id IS NOT NULL;
--   DROP INDEX IF EXISTS users_org_username_unique_idx;
--   CREATE UNIQUE INDEX users_org_username_unique_idx ON users (organization_id, lower(username::text))
--     WHERE organization_id IS NOT NULL;
--   ALTER TABLE users ADD CONSTRAINT users_org_username_key UNIQUE (organization_id, username);
--   COMMIT;

BEGIN;

DROP INDEX IF EXISTS users_org_email_unique_idx;
CREATE UNIQUE INDEX users_org_email_unique_idx
  ON users (organization_id, lower(email::text))
  WHERE organization_id IS NOT NULL AND deleted_at IS NULL;

DROP INDEX IF EXISTS users_org_username_unique_idx;
CREATE UNIQUE INDEX users_org_username_unique_idx
  ON users (organization_id, lower(username::text))
  WHERE organization_id IS NOT NULL AND deleted_at IS NULL;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_org_username_key;

COMMIT;

-- Verify:
--   SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'users' AND indexname LIKE 'users_org_%';
--   Expect two rows, both ending in "AND (deleted_at IS NULL)", and no users_org_username_key.
