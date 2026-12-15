ALTER TABLE site_visit_reports
  ADD COLUMN IF NOT EXISTS other_project_name TEXT;
