-- 2026-12-08 Walk-in enquiry details inside Site Visit & Customer Insights
--
-- The feedback form now shows the walk-in enquiry's customer details and lets
-- the Sales Manager correct them. The lead (walkin_enquiries) stays the single
-- canonical copy; this migration only adds:
--
--   site_visit_reports.enquiry_snapshot   what the enquiry said when the report
--                                         was saved, and what this report
--                                         corrected (versioned JSON, see below)
--   lead_enquiry_corrections              append-only audit: one row per field
--                                         corrected, with who and when
--
-- Additive only: nothing existing is altered or dropped. Requires
-- 2026-12-07_site_visit_insights.sql. Idempotent: safe to run twice.
--
-- enquiry_snapshot (schemaVersion 1):
--   { "schemaVersion": 1, "revision": n, "capturedAt": iso,
--     "original":    { <EnquiryEditable as the lead held it before this report's first correction> },
--     "corrections": { "<field>": { "from": ..., "to": ..., "at": iso, "by": "<name>" } },
--     "pending":     true while the report is a draft (corrections not yet applied to the lead) }

BEGIN;

ALTER TABLE site_visit_reports
  ADD COLUMN IF NOT EXISTS enquiry_snapshot JSONB;

CREATE TABLE IF NOT EXISTS lead_enquiry_corrections (
  id                 SERIAL PRIMARY KEY,
  organization_id    UUID        NOT NULL,
  lead_id            INTEGER     NOT NULL REFERENCES walkin_enquiries(id) ON DELETE CASCADE,
  report_id          INTEGER     REFERENCES site_visit_reports(id) ON DELETE SET NULL,
  field              TEXT        NOT NULL CHECK (field IN
                       ('name','email','address','pinCode','city','occupation','budget',
                        'configuration','preferredLocation','purpose','loanPlanned')),
  old_value          TEXT,
  new_value          TEXT,
  changed_by_id      INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name    TEXT        NOT NULL,
  changed_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lec_org_lead ON lead_enquiry_corrections (organization_id, lead_id, changed_at DESC, id DESC);

-- A correction must belong to its lead's organization.
CREATE OR REPLACE FUNCTION lec_validate_org() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE parent_org UUID;
BEGIN
  SELECT organization_id INTO parent_org FROM walkin_enquiries WHERE id = NEW.lead_id;
  IF parent_org IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'lead enquiry correction organization mismatch' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_lec_validate_org ON lead_enquiry_corrections;
CREATE TRIGGER trg_lec_validate_org BEFORE INSERT
  ON lead_enquiry_corrections FOR EACH ROW EXECUTE FUNCTION lec_validate_org();

-- Append-only. The only permitted updates are the ON DELETE SET NULL cascades
-- (author user deleted, or the draft-era report link cleared); every other
-- column must stay as written.
CREATE OR REPLACE FUNCTION lec_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'changed_by_id' - 'report_id') = (to_jsonb(OLD) - 'changed_by_id' - 'report_id')
     AND (NEW.changed_by_id IS NULL OR NEW.changed_by_id IS NOT DISTINCT FROM OLD.changed_by_id)
     AND (NEW.report_id IS NULL OR NEW.report_id IS NOT DISTINCT FROM OLD.report_id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'lead_enquiry_corrections is append-only' USING ERRCODE = 'check_violation';
END $$;

DROP TRIGGER IF EXISTS trg_lec_append_only ON lead_enquiry_corrections;
CREATE TRIGGER trg_lec_append_only BEFORE UPDATE
  ON lead_enquiry_corrections FOR EACH ROW EXECUTE FUNCTION lec_append_only();

COMMIT;
