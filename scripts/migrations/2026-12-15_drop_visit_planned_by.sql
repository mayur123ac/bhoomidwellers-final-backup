-- Remove visit_planned_by and next_visit_planned_by columns from site_visit_reports.
-- These fields were removed from the form UX (2026-12-15) as they added no
-- actionable insight and created friction during data entry.
-- The columns are nullable so existing rows are unaffected; dropped columns
-- release schema surface without touching any data.

ALTER TABLE site_visit_reports
  DROP COLUMN IF EXISTS visit_planned_by,
  DROP COLUMN IF EXISTS next_visit_planned_by;
