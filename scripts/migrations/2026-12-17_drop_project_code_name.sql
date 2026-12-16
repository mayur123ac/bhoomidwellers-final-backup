-- Drop project_code_name column from site_visit_reports
-- This field has been removed from the form and API.

ALTER TABLE site_visit_reports DROP COLUMN IF EXISTS project_code_name;
