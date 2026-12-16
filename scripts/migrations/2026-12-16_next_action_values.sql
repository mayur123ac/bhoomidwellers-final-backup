-- Update next_action CHECK constraint on site_visit_insights to reflect new option set.
-- Old: follow_up, negotiation, second_visit, booking, not_interested
-- New: followup, interested, not_interested, not_sure_followup

ALTER TABLE site_visit_insights
  DROP CONSTRAINT IF EXISTS site_visit_insights_next_action_check;

ALTER TABLE site_visit_insights
  ADD CONSTRAINT site_visit_insights_next_action_check
    CHECK (next_action IS NULL OR next_action IN
      ('followup','interested','not_interested','not_sure_followup'));
