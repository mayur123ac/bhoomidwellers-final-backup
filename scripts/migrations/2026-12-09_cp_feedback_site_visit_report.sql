-- Link a CP Feedback message to the submitted Site Visit Report it announces.
--
-- The message stores only this link. The report card is built from the report
-- when the thread is read, so nothing is copied and an edited report never
-- produces a second message.
--
-- Requires 2026-12-06_cp_feedback.sql, 2026-12-06_cp_feedback_activity.sql and
-- 2026-12-07_site_visit_insights.sql. Additive and safe to re-run.

BEGIN;

ALTER TABLE cp_feedback
  ADD COLUMN IF NOT EXISTS site_visit_report_id INTEGER
  REFERENCES site_visit_reports(id) ON DELETE SET NULL;

-- One message per report. A soft-deleted message still holds its slot, so a
-- deleted card is never silently re-created.
CREATE UNIQUE INDEX IF NOT EXISTS uq_cp_feedback_site_visit_report
  ON cp_feedback (organization_id, site_visit_report_id)
  WHERE site_visit_report_id IS NOT NULL;

-- The linked report must be a SUBMITTED report of the same lead and organization,
-- and the link can only ever be cleared, never re-pointed.
CREATE OR REPLACE FUNCTION cp_feedback_validate_report_link() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.site_visit_report_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.site_visit_report_id IS DISTINCT FROM OLD.site_visit_report_id THEN
      RAISE EXCEPTION 'cp_feedback: the report link cannot be changed'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM site_visit_reports r
     WHERE r.id = NEW.site_visit_report_id
       AND r.organization_id = NEW.organization_id
       AND r.lead_id = NEW.lead_id
       AND r.status = 'submitted'
  ) THEN
    RAISE EXCEPTION 'cp_feedback: report % is not a submitted report of lead % in organization %',
      NEW.site_visit_report_id, NEW.lead_id, NEW.organization_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_cp_feedback_validate_report_link ON cp_feedback;
CREATE TRIGGER trg_cp_feedback_validate_report_link
  BEFORE INSERT OR UPDATE OF site_visit_report_id ON cp_feedback
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_validate_report_link();

COMMIT;
