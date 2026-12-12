-- 2026-12-07 Site Visit & Customer Insights
--
-- Replaces the flat "Sales Form" (eight columns written straight onto
-- walkin_enquiries) with a structured visit report:
--
--   walkin_enquiries (lead)
--     └─ site_visit_reports            one row per visit (many per lead)
--          ├─ site_visit_report_flats  one row per flat shown (many per visit),
--          │                           carrying that flat's price / offer / comments
--          ├─ site_visit_financials    1:1, kept apart so it can be access-controlled
--          └─ site_visit_price_history append-only audit of price/offer/budget changes
--
-- Additive only: no existing table or column is altered or dropped. The legacy
-- walkin_enquiries columns (property_type, sales_budget, lead_interest_status,
-- use_type, planning_purchase, loan_planned_confirmed, sales_form_submitted_at)
-- stay and are still written on submit, so every existing filter, analytic and
-- the walk-in queue keep working. sales_remark is kept but no longer written.
--
-- Enumerations are stable lowercase keys; labels live in src/lib/siteVisitInsights.ts.
-- Idempotent: safe to run twice.

BEGIN;

-- ── Visit report ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS site_visit_reports (
  id                       SERIAL PRIMARY KEY,
  organization_id          UUID        NOT NULL,
  lead_id                  INTEGER     NOT NULL REFERENCES walkin_enquiries(id) ON DELETE CASCADE,
  status                   TEXT        NOT NULL DEFAULT 'draft'
                                       CHECK (status IN ('draft', 'submitted')),

  -- Section 1: site visit details
  project_id               INTEGER     REFERENCES inventory_projects(id) ON DELETE SET NULL,
  project_name             TEXT,       -- denormalised, survives project rename/delete
  visit_date               DATE        NOT NULL DEFAULT CURRENT_DATE,
  duration_value           NUMERIC(6,1) CHECK (duration_value IS NULL OR duration_value > 0),
  duration_unit            TEXT        CHECK (duration_unit IS NULL OR duration_unit IN ('minutes', 'hours')),
  project_visit_count      INTEGER     CHECK (project_visit_count IS NULL OR project_visit_count > 0),
  visit_planned_by         TEXT        CHECK (visit_planned_by IS NULL OR visit_planned_by IN ('customer', 'sales_manager')),

  -- Section 2: preferences that apply to the whole visit (flat-level ones live on the flat)
  direction_vastu          TEXT[]      NOT NULL DEFAULT '{}'
                                       CHECK (direction_vastu <@ ARRAY['north','south','east','west','no_preference']::TEXT[]),
  building_preferences     TEXT[]      NOT NULL DEFAULT '{}'
                                       CHECK (building_preferences <@ ARRAY['amenities','parking','security','lift','clubhouse','open_space','other']::TEXT[]),
  building_preferences_other TEXT,
  preferred_view           TEXT,
  future_preferred_location TEXT,
  previous_site_visits     TEXT,
  developer_connection     TEXT        CHECK (developer_connection IS NULL OR developer_connection IN ('yes', 'no', 'not_sure')),
  competitor_plans         TEXT[]      NOT NULL DEFAULT '{}'
                                       CHECK (competitor_plans <@ ARRAY['other_builder','other_project','site_visit_scheduled','comparing_prices']::TEXT[]),
  competitor_details       TEXT,

  -- Section 3: visit-level money (flat-level quote/offer live on the flat)
  customer_budget_amount   NUMERIC(12,2) CHECK (customer_budget_amount IS NULL OR customer_budget_amount > 0),
  customer_budget_unit     TEXT        CHECK (customer_budget_unit IS NULL OR customer_budget_unit IN ('lakh', 'crore')),
  own_contribution_amount  NUMERIC(12,2) CHECK (own_contribution_amount IS NULL OR own_contribution_amount >= 0),
  own_contribution_unit    TEXT        CHECK (own_contribution_unit IS NULL OR own_contribution_unit IN ('lakh', 'crore')),
  special_offers           TEXT,
  registration_plan        TEXT        CHECK (registration_plan IS NULL OR registration_plan IN
                                         ('immediate','within_30_days','within_60_days','later','not_decided')),

  -- Section 5: customer background (enquiry source / preferred location are read
  -- from walkin_enquiries, never copied here)
  decision_maker_name      TEXT,
  family_members           INTEGER     CHECK (family_members IS NULL OR family_members BETWEEN 0 AND 50),
  current_residence        TEXT        CHECK (current_residence IS NULL OR current_residence IN
                                         ('rented','owned','with_family','other','not_disclosed')),
  desired_configurations   TEXT[]      NOT NULL DEFAULT '{}'
                                       CHECK (desired_configurations <@ ARRAY['1bhk','1_5bhk','2bhk','2_5bhk','3bhk','3_5bhk','4bhk','other']::TEXT[]),

  -- Section 6: internal sales feedback (kept apart from customer comments)
  supervisor_user_id       INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  sm_assessment            TEXT        CHECK (sm_assessment IS NULL OR sm_assessment IN ('interested','neutral','not_interested','ngd')),
  objections               TEXT[]      NOT NULL DEFAULT '{}'
                                       CHECK (objections <@ ARRAY['price','location','configuration','floor','view','amenities','loan','family_approval','other']::TEXT[]),
  objection_other          TEXT,
  next_action              TEXT        CHECK (next_action IS NULL OR next_action IN
                                         ('follow_up','negotiation','second_visit','booking','not_interested')),
  sm_comments              TEXT,

  -- Section 7: follow-up & next visit
  next_visit_planned       BOOLEAN,
  next_visit_at            TIMESTAMPTZ,
  next_visit_planned_by    TEXT        CHECK (next_visit_planned_by IS NULL OR next_visit_planned_by IN ('customer', 'sales_manager')),
  followup_remarks         TEXT,
  -- The site_visits row scheduled for the next visit, when one was created.
  next_site_visit_id       INTEGER     REFERENCES site_visits(id) ON DELETE SET NULL,

  -- Audit
  created_by_id            INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_by_name          TEXT        NOT NULL,
  updated_by_id            INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_at             TIMESTAMPTZ,

  CONSTRAINT svr_submitted_has_time CHECK (status <> 'submitted' OR submitted_at IS NOT NULL),
  CONSTRAINT svr_next_visit_consistent CHECK (next_visit_planned IS TRUE OR next_visit_at IS NULL),
  CONSTRAINT svr_no_pref_exclusive CHECK (
    NOT ('no_preference' = ANY(direction_vastu)) OR cardinality(direction_vastu) = 1)
);

CREATE INDEX IF NOT EXISTS idx_svr_org_lead     ON site_visit_reports (organization_id, lead_id, visit_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_svr_org_project  ON site_visit_reports (organization_id, project_id) WHERE project_id IS NOT NULL;
-- At most one open draft per author per lead: "Save Draft" resumes it instead of piling up copies.
CREATE UNIQUE INDEX IF NOT EXISTS uq_svr_one_draft_per_author
  ON site_visit_reports (lead_id, created_by_id) WHERE status = 'draft';

-- ── Flats shown during the visit ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS site_visit_report_flats (
  id                       SERIAL PRIMARY KEY,
  organization_id          UUID        NOT NULL,
  report_id                INTEGER     NOT NULL REFERENCES site_visit_reports(id) ON DELETE CASCADE,
  position                 INTEGER     NOT NULL DEFAULT 0,

  inventory_unit_id        INTEGER     REFERENCES inventory_units(id) ON DELETE SET NULL,
  wing                     TEXT,
  flat_no                  TEXT,
  configuration            TEXT        CHECK (configuration IS NULL OR configuration IN
                                         ('1bhk','1_5bhk','2bhk','2_5bhk','3bhk','3_5bhk','4bhk','other')),
  configuration_other      TEXT,
  flat_preferences         TEXT[]      NOT NULL DEFAULT '{}'
                                       CHECK (flat_preferences <@ ARRAY['higher_floor','lower_floor','garden_view','road_view','corner_flat','balcony','ventilation','other']::TEXT[]),
  flat_preferences_other   TEXT,
  customer_comments        TEXT,

  quoted_price_amount      NUMERIC(12,2) CHECK (quoted_price_amount IS NULL OR quoted_price_amount > 0),
  quoted_price_unit        TEXT        CHECK (quoted_price_unit IS NULL OR quoted_price_unit IN ('lakh', 'crore')),
  offered_unit_id          INTEGER     REFERENCES inventory_units(id) ON DELETE SET NULL,
  offered_wing             TEXT,
  offered_flat_no          TEXT,
  customer_offer_amount    NUMERIC(12,2) CHECK (customer_offer_amount IS NULL OR customer_offer_amount > 0),
  customer_offer_unit      TEXT        CHECK (customer_offer_unit IS NULL OR customer_offer_unit IN ('lakh', 'crore')),

  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_svrf_report ON site_visit_report_flats (report_id, position, id);

-- ── Financial profile (1:1, access-controlled separately) ───────────────────
CREATE TABLE IF NOT EXISTS site_visit_financials (
  report_id                INTEGER     PRIMARY KEY REFERENCES site_visit_reports(id) ON DELETE CASCADE,
  organization_id          UUID        NOT NULL,
  not_disclosed            BOOLEAN     NOT NULL DEFAULT false,
  work_profile             TEXT        CHECK (work_profile IS NULL OR work_profile IN
                                         ('salaried','business','self_employed','professional','retired','other','not_disclosed')),
  job_location             TEXT,
  monthly_income_amount    NUMERIC(12,2) CHECK (monthly_income_amount IS NULL OR monthly_income_amount > 0),
  monthly_income_unit      TEXT        CHECK (monthly_income_unit IS NULL OR monthly_income_unit IN ('thousand', 'lakh')),
  loan_eligibility         TEXT        CHECK (loan_eligibility IS NULL OR loan_eligibility IN
                                         ('eligible','not_eligible','not_checked','not_required','not_disclosed')),
  cibil_score              INTEGER     CHECK (cibil_score IS NULL OR cibil_score BETWEEN 300 AND 900),
  preferred_bank           TEXT        CHECK (preferred_bank IS NULL OR preferred_bank IN
                                         ('hdfc','icici','sbi','axis','kotak','other','not_decided')),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── Price / offer audit (append-only) ───────────────────────────────────────
-- flat_id is deliberately NOT a foreign key: history must outlive a flat entry
-- that is later removed from the report. flat_label keeps it readable.
CREATE TABLE IF NOT EXISTS site_visit_price_history (
  id                       SERIAL PRIMARY KEY,
  organization_id          UUID        NOT NULL,
  report_id                INTEGER     NOT NULL REFERENCES site_visit_reports(id) ON DELETE CASCADE,
  flat_id                  INTEGER,
  flat_label               TEXT,
  field                    TEXT        NOT NULL CHECK (field IN
                                         ('quoted_price','customer_offer','customer_budget','own_contribution')),
  old_amount               NUMERIC(12,2),
  old_unit                 TEXT,
  new_amount               NUMERIC(12,2),
  new_unit                 TEXT,
  changed_by_id            INTEGER     REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name          TEXT,
  changed_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_svph_report ON site_visit_price_history (report_id, changed_at, id);

-- ── Tenant integrity (defence in depth; the API checks too) ─────────────────
-- A report must belong to its lead's organization; children to their report's.
CREATE OR REPLACE FUNCTION svr_validate_org() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE parent_org UUID;
BEGIN
  IF TG_TABLE_NAME = 'site_visit_reports' THEN
    SELECT organization_id INTO parent_org FROM walkin_enquiries WHERE id = NEW.lead_id;
  ELSE
    SELECT organization_id INTO parent_org FROM site_visit_reports WHERE id = NEW.report_id;
  END IF;
  IF parent_org IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'site visit report organization mismatch (%)', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'site_visit_report_flats' THEN
    IF NEW.inventory_unit_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM inventory_units u WHERE u.id = NEW.inventory_unit_id AND u.organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'inventory unit belongs to another organization' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.offered_unit_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM inventory_units u WHERE u.id = NEW.offered_unit_id AND u.organization_id = NEW.organization_id) THEN
      RAISE EXCEPTION 'offered unit belongs to another organization' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_svr_validate_org ON site_visit_reports;
CREATE TRIGGER trg_svr_validate_org BEFORE INSERT OR UPDATE OF organization_id, lead_id
  ON site_visit_reports FOR EACH ROW EXECUTE FUNCTION svr_validate_org();

DROP TRIGGER IF EXISTS trg_svrf_validate_org ON site_visit_report_flats;
CREATE TRIGGER trg_svrf_validate_org BEFORE INSERT OR UPDATE
  ON site_visit_report_flats FOR EACH ROW EXECUTE FUNCTION svr_validate_org();

DROP TRIGGER IF EXISTS trg_svf_validate_org ON site_visit_financials;
CREATE TRIGGER trg_svf_validate_org BEFORE INSERT OR UPDATE OF organization_id, report_id
  ON site_visit_financials FOR EACH ROW EXECUTE FUNCTION svr_validate_org();

DROP TRIGGER IF EXISTS trg_svph_validate_org ON site_visit_price_history;
CREATE TRIGGER trg_svph_validate_org BEFORE INSERT
  ON site_visit_price_history FOR EACH ROW EXECUTE FUNCTION svr_validate_org();

-- A submitted report is never turned back into a draft, and its lead never changes.
CREATE OR REPLACE FUNCTION svr_guard_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'submitted' AND NEW.status = 'draft' THEN
    RAISE EXCEPTION 'a submitted site visit report cannot return to draft' USING ERRCODE = 'check_violation';
  END IF;
  -- created_by_id may only change to NULL: that is the ON DELETE SET NULL
  -- cascade when the author's user row is deleted (created_by_name keeps the
  -- attribution). Any other change of author is refused.
  IF NEW.lead_id <> OLD.lead_id OR NEW.organization_id <> OLD.organization_id
     OR (NEW.created_by_id IS DISTINCT FROM OLD.created_by_id AND NEW.created_by_id IS NOT NULL)
     OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'site visit report ownership fields are immutable' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_svr_guard_immutable ON site_visit_reports;
CREATE TRIGGER trg_svr_guard_immutable BEFORE UPDATE
  ON site_visit_reports FOR EACH ROW EXECUTE FUNCTION svr_guard_immutable();

-- Price history is append-only.
CREATE OR REPLACE FUNCTION svph_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- The one permitted update: ON DELETE SET NULL on changed_by_id when the
  -- user is deleted. Every other column must be unchanged (changed_by_name
  -- keeps the attribution).
  IF NEW.changed_by_id IS NULL AND OLD.changed_by_id IS NOT NULL
     AND (to_jsonb(NEW) - 'changed_by_id') = (to_jsonb(OLD) - 'changed_by_id') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'site_visit_price_history is append-only' USING ERRCODE = 'check_violation';
END $$;

DROP TRIGGER IF EXISTS trg_svph_append_only ON site_visit_price_history;
CREATE TRIGGER trg_svph_append_only BEFORE UPDATE
  ON site_visit_price_history FOR EACH ROW EXECUTE FUNCTION svph_append_only();

-- ── Purchase intent (added 2026-12-08) ──────────────────────────────────────
-- The old Sales Form's Use Type / Planning to Purchase / Loan Planned. Kept on
-- the report as stable keys; on submit they are mirrored onto the legacy
-- walkin_enquiries columns (use_type, planning_purchase, loan_planned_confirmed)
-- with the exact strings the old form stored. ADD COLUMN IF NOT EXISTS so a
-- database that already ran the part above picks these up on a re-run.
ALTER TABLE site_visit_reports
  ADD COLUMN IF NOT EXISTS use_type TEXT
    CHECK (use_type IS NULL OR use_type IN ('self_use', 'investment')),
  ADD COLUMN IF NOT EXISTS planning_purchase TEXT
    CHECK (planning_purchase IS NULL OR planning_purchase IN
      ('immediately', 'within_3_months', '3_6_months', 'after_6_months', 'just_looking')),
  ADD COLUMN IF NOT EXISTS loan_planned TEXT
    CHECK (loan_planned IS NULL OR loan_planned IN ('yes', 'no', 'not_decided', 'not_disclosed'));

COMMIT;
