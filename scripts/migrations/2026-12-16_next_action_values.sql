-- Update next_action CHECK constraint on site_visit_insights to reflect new option set.
-- Old: follow_up, negotiation, second_visit, booking, not_interested
-- New: followup, interested, not_interested, not_sure_followup

ALTER TABLE site_visit_insights
  DROP CONSTRAINT IF EXISTS site_visit_insights_next_action_check;

ALTER TABLE site_visit_insights
  ADD CONSTRAINT site_visit_insights_next_action_check
    CHECK (next_action IS NULL OR next_action IN
      ('followup','scheduled_callback','scheduled_next_visit','not_sure','not_interested'));

-- Add columns for new next-step sub-fields
ALTER TABLE site_visit_insights
  ADD COLUMN IF NOT EXISTS notify_followup BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS callback_at TIMESTAMPTZ;
