ALTER TABLE site_visit_reports
  ADD COLUMN IF NOT EXISTS banker_connected TEXT,
  ADD COLUMN IF NOT EXISTS job_designation  TEXT;
