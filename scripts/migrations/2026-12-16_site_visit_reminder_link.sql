-- Link auto-created reminders back to the site visit report that spawned them.
ALTER TABLE lead_reminders
  ADD COLUMN IF NOT EXISTS source_report_id INTEGER REFERENCES site_visit_reports(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_lead_reminders_source_report
  ON lead_reminders (source_report_id)
  WHERE source_report_id IS NOT NULL;
