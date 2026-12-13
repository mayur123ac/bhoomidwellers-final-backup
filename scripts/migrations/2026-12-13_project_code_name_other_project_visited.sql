-- 2026-12-13 Replace "Number of Project Visits" with "Other Project Visited" (boolean)
-- and add "Project Code Name" text field to site_visit_reports.
-- project_visit_count is kept (not dropped) so existing data is preserved.
BEGIN;

ALTER TABLE site_visit_reports
  ADD COLUMN IF NOT EXISTS project_code_name   TEXT,
  ADD COLUMN IF NOT EXISTS other_project_visited BOOLEAN;

COMMIT;
