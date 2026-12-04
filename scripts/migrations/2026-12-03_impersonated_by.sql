-- 2026-12-03: Add impersonated_by to employee_sessions for master-password tracking.
--
-- When an Organization Admin (Path O) or Platform Super-Admin (Path M) uses
-- their password to log in as another employee, the session record stores who
-- initiated the impersonation. The column is nullable — NULL means a normal
-- (non-impersonated) session.

ALTER TABLE employee_sessions
  ADD COLUMN IF NOT EXISTS impersonated_by TEXT;

COMMENT ON COLUMN employee_sessions.impersonated_by IS
  'User ID of the admin who initiated this session via master-password impersonation (Path O: org admin, Path M: platform SA). NULL for normal sessions.';
