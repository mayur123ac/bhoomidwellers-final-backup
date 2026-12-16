-- Update next_action on site_visit_reports to new option set.
-- Drop old constraint first, then migrate values, then add new constraint.

ALTER TABLE site_visit_reports
  DROP CONSTRAINT IF EXISTS site_visit_reports_next_action_check;

UPDATE site_visit_reports
  SET next_action = CASE next_action
    WHEN 'follow_up'      THEN 'followup'
    WHEN 'not_interested' THEN 'not_interested'
    ELSE NULL
  END
  WHERE next_action IS NOT NULL
    AND next_action NOT IN ('followup','scheduled_callback','scheduled_next_visit','not_sure_followup','not_interested');

ALTER TABLE site_visit_reports
  ADD CONSTRAINT site_visit_reports_next_action_check
    CHECK (next_action IS NULL OR next_action IN
      ('followup','scheduled_callback','scheduled_next_visit','not_sure_followup','not_interested'));

-- Add columns for new next-step sub-fields
ALTER TABLE site_visit_reports
  ADD COLUMN IF NOT EXISTS notify_followup BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS callback_at TIMESTAMPTZ;
