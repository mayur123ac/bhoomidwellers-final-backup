-- ═══════════════════════════════════════════════════════════════════════════
-- Retag an existing walk-in enquiry as a Channel Partner entry.
--
-- There is no app path for this: `source` is not in the PATCH allow-list in
-- src/app/api/walkin_enquiries/[id]/route.ts, so the only way is by hand.
--
-- What makes a lead a "CP entry" (all of these matter):
--   1. source = 'Channel Partner'   -- the gate /api/cp-enquiries filters on
--                                      (CP_SOURCE_VALUES = 'Channel Partner','CP')
--   2. cp_name / cp_company / cp_phone populated
--   3. channel_partner_id -> a channel_partners row, matched by the LAST 10
--      DIGITS of the phone, org-scoped. This is what gives the partner their
--      lead_count in Active CP Info.
--
-- Mirrors resolveChannelPartnerId() in src/lib/cpCommissionEngine.ts.
-- ═══════════════════════════════════════════════════════════════════════════


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 0 — Look at the lead first. Read-only. Confirm it is the right row.
-- ───────────────────────────────────────────────────────────────────────────
SELECT id, name, phone, source, status, is_lost_lead,
       cp_name, cp_company, cp_phone, channel_partner_id,
       assigned_to, assigned_to_user_id, sourcing_manager_id,
       organization_id, created_at
  FROM walkin_enquiries
 WHERE id = 123;                       -- << lead id


-- Does a partner with this phone already exist in that org?
SELECT id, name, company_name, phone, status,
       assigned_sourcing_manager_id, assigned_sales_manager_id
  FROM channel_partners
 WHERE right(regexp_replace(COALESCE(phone,''), '\D', '', 'g'), 10)
     = right(regexp_replace('9876543210',       '\D', '', 'g'), 10)   -- << CP phone
   AND organization_id = '00000000-0000-0000-0000-000000000000'       -- << org uuid
 ORDER BY id ASC;


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 1 — The retag. Edit the six values in `params`, then run.
--
-- Find-or-create on the partner: reuses an existing row when the last 10
-- digits of the phone match, otherwise creates one. Never overwrites an
-- existing partner's name/company — the phone is the identity, and a typo on
-- one lead must not rewrite the master record.
-- ───────────────────────────────────────────────────────────────────────────
BEGIN;

WITH params AS (
  SELECT
    123::int                                     AS lead_id,
    '00000000-0000-0000-0000-000000000000'::uuid AS org_id,
    'Partner Name'::text                         AS cp_name,
    'Partner Company Pvt Ltd'::text              AS cp_company,
    '9876543210'::text                           AS cp_phone,
    'manual retag'::text                         AS actor
),
norm AS (
  SELECT p.*, right(regexp_replace(p.cp_phone, '\D', '', 'g'), 10) AS phone_norm
    FROM params p
),
-- The lead must exist in this org, or we create nothing at all.
target AS (
  SELECT w.id
    FROM walkin_enquiries w, norm n
   WHERE w.id = n.lead_id
     AND w.organization_id = n.org_id
),
existing AS (
  SELECT cp.id
    FROM channel_partners cp, norm n
   WHERE right(regexp_replace(COALESCE(cp.phone,''), '\D', '', 'g'), 10) = n.phone_norm
     AND cp.organization_id = n.org_id
   ORDER BY cp.id ASC
   LIMIT 1
),
created AS (
  INSERT INTO channel_partners
    (name, company_name, phone, default_commission_rate,
     created_by, updated_by, organization_id, status)
  SELECT COALESCE(NULLIF(btrim(n.cp_name), ''),
                  NULLIF(btrim(n.cp_company), ''),
                  'Unnamed CP'),
         NULLIF(btrim(n.cp_company), ''),
         n.cp_phone,
         NULL,
         n.actor, n.actor, n.org_id, 'active'
    FROM norm n
   WHERE NOT EXISTS (SELECT 1 FROM existing)
     AND EXISTS     (SELECT 1 FROM target)     -- no orphan partner on a bad lead id
  RETURNING id
),
partner AS (
  SELECT id FROM existing
  UNION ALL
  SELECT id FROM created
)
UPDATE walkin_enquiries w
   SET source             = 'Channel Partner',
       cp_name            = NULLIF(btrim(n.cp_name), ''),
       cp_company         = NULLIF(btrim(n.cp_company), ''),
       cp_phone           = n.cp_phone,
       channel_partner_id = (SELECT id FROM partner LIMIT 1)
  FROM norm n
 WHERE w.id = n.lead_id
   AND w.organization_id = n.org_id
RETURNING w.id, w.name, w.source, w.cp_name, w.cp_company,
          w.cp_phone, w.channel_partner_id, w.sourcing_manager_id;

-- Expect exactly 1 row back, with channel_partner_id set. Then:
COMMIT;
-- ROLLBACK;   -- if it returned 0 rows or the wrong lead


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 2 (optional) — Sourcing Manager ownership.
--
-- The CP views resolve the owner as
--     COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)
-- (effectiveSmSql in src/lib/sourcingOwnership.ts).
--
-- So LEAVING w.sourcing_manager_id NULL is usually what you want: the lead
-- then INHERITS whoever owns the partner, and a later whole-CP reassign moves
-- it along with the rest. Stamping it pins the lead to one manager, and a
-- whole-CP reassign will skip it.
--
-- Only run this if the partner has no owner yet and you want to set one:
UPDATE channel_partners
   SET assigned_sourcing_manager_id = 42,                -- << users.id of the SM
       assigned_sourcing_manager_at = now(),
       assigned_sourcing_manager_by = 'manual retag'
 WHERE id = 7                                            -- << channel_partner_id from step 1
   AND organization_id = '00000000-0000-0000-0000-000000000000'
   AND assigned_sourcing_manager_id IS NULL;             -- never steal an existing owner


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 3 — Verify it shows up where it should.
-- ───────────────────────────────────────────────────────────────────────────
SELECT w.id, w.name, w.source, w.cp_name, w.cp_phone,
       cp.id   AS partner_id,
       cp.name AS partner_name,
       COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id) AS effective_sm
  FROM walkin_enquiries w
  LEFT JOIN channel_partners cp
         ON cp.id = w.channel_partner_id
        AND cp.organization_id = w.organization_id
 WHERE w.id = 123
   AND TRIM(w.source) = ANY (ARRAY['Channel Partner','CP']);   -- the CP-view gate
