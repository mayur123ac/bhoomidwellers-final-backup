-- ═══════════════════════════════════════════════════════════════════════════
-- Lead 820 "Pankaj" (9987151056, Parwati) — source 'Other' -> Channel Partner
--   CP company : Gharjunction
--   CP contact : Krishna Bhatia
--   Sourcing Manager: Akash Yadav
--
-- NOTE: 820 is walkin_enquiries.sr_no (the business lead number shown in the
-- UI), NOT the primary key. sr_no is recalculated when leads are deleted, so
-- every statement below also matches on phone + org as a safety net.
-- ═══════════════════════════════════════════════════════════════════════════


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 1 — Confirm the lead. Expect exactly 1 row.
-- ───────────────────────────────────────────────────────────────────────────
SELECT w.id, w.sr_no, w.name, w.phone, w.source, w.source_other,
       w.status, w.is_lost_lead,
       w.cp_name, w.cp_company, w.cp_phone, w.channel_partner_id,
       w.assigned_to, w.sourcing_manager_id,
       o.name AS org_name, w.organization_id, w.created_at
  FROM walkin_enquiries w
  JOIN organizations o ON o.id = w.organization_id
 WHERE w.sr_no = 820
   AND w.phone = '9987151056'
   AND o.name ILIKE 'Parwati%';


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 2 — Is Gharjunction already a registered partner in Parwati?
--
-- THIS IS THE IMPORTANT ONE. If a Gharjunction row already exists, the lead
-- must link to it. Creating a second one splits the partner's lead count and
-- commission attribution across two records.
-- ───────────────────────────────────────────────────────────────────────────
SELECT cp.id, cp.name, cp.company_name, cp.phone, cp.status,
       cp.assigned_sourcing_manager_id,
       sm.name AS sourcing_manager_name,
       cp.assigned_sales_manager_id,
       (SELECT count(*) FROM walkin_enquiries w
         WHERE w.channel_partner_id = cp.id) AS current_lead_count
  FROM channel_partners cp
  LEFT JOIN users sm ON sm.id = cp.assigned_sourcing_manager_id
 WHERE cp.organization_id = (SELECT id FROM organizations WHERE name ILIKE 'Parwati%' LIMIT 1)
   AND (cp.company_name ILIKE '%gharjunction%'
     OR cp.name         ILIKE '%gharjunction%'
     OR cp.name         ILIKE '%krishna%bhatia%')
 ORDER BY cp.id ASC;


-- STEP 2b — Akash Yadav's user id, for reference.
SELECT id, name, role, is_active
  FROM users
 WHERE organization_id = (SELECT id FROM organizations WHERE name ILIKE 'Parwati%' LIMIT 1)
   AND name ILIKE '%akash%yadav%';


-- ═══════════════════════════════════════════════════════════════════════════
-- STEP 3 — Pick ONE of 3A / 3B depending on what step 2 returned.
-- ═══════════════════════════════════════════════════════════════════════════

-- ───────────────────────────────────────────────────────────────────────────
-- 3A — Gharjunction ALREADY EXISTS (step 2 returned a row).  <<< likely case
--
-- Links the lead to that partner and copies their registered phone onto the
-- lead. Does NOT touch the partner's stored name/company — the registry is the
-- source of truth and a lead must not rewrite it.
-- ───────────────────────────────────────────────────────────────────────────
BEGIN;

WITH params AS (
  SELECT
    820::int                     AS sr_no,
    '9987151056'::text           AS lead_phone,
    7::int                       AS partner_id,      -- << cp.id from STEP 2
    'Krishna Bhatia'::text       AS cp_name,
    'Gharjunction'::text         AS cp_company
),
org AS (
  SELECT id FROM organizations WHERE name ILIKE 'Parwati%' LIMIT 1
),
partner AS (
  SELECT cp.id, cp.phone
    FROM channel_partners cp, params p, org
   WHERE cp.id = p.partner_id
     AND cp.organization_id = org.id
)
UPDATE walkin_enquiries w
   SET source             = 'Channel Partner',
       source_other       = NULL,              -- stale 'Other' free-text label
       cp_name            = p.cp_name,
       cp_company         = p.cp_company,
       cp_phone           = COALESCE(NULLIF(btrim(pt.phone), ''), w.cp_phone),
       channel_partner_id = pt.id
  FROM params p, org, partner pt
 WHERE w.sr_no = p.sr_no
   AND w.phone = p.lead_phone
   AND w.organization_id = org.id
RETURNING w.id, w.sr_no, w.name, w.source, w.cp_name, w.cp_company,
          w.cp_phone, w.channel_partner_id, w.sourcing_manager_id, w.assigned_to;

-- Expect 1 row, channel_partner_id set, cp_phone populated.
COMMIT;
-- ROLLBACK;


-- ───────────────────────────────────────────────────────────────────────────
-- 3B — Gharjunction does NOT exist yet (step 2 returned nothing).
--
-- Creates the partner, then links. Fill in cp_phone: the partner's phone is
-- the only high-confidence identity key, and the app refuses new CP enquiries
-- without one (CP_PHONE_REQUIRED). Leaving it NULL means this partner can only
-- ever be re-matched by name, which is how duplicates get made.
-- ───────────────────────────────────────────────────────────────────────────
BEGIN;

WITH params AS (
  SELECT
    820::int                     AS sr_no,
    '9987151056'::text           AS lead_phone,
    'Krishna Bhatia'::text       AS cp_name,
    'Gharjunction'::text         AS cp_company,
    NULL::text                   AS cp_phone,       -- << FILL THIS IN
    'manual retag'::text         AS actor
),
org AS (
  SELECT id FROM organizations WHERE name ILIKE 'Parwati%' LIMIT 1
),
target AS (
  SELECT w.id
    FROM walkin_enquiries w, params p, org
   WHERE w.sr_no = p.sr_no
     AND w.phone = p.lead_phone
     AND w.organization_id = org.id
),
created AS (
  INSERT INTO channel_partners
    (name, company_name, phone, default_commission_rate,
     created_by, updated_by, organization_id, status)
  SELECT p.cp_name, p.cp_company, p.cp_phone, NULL,
         p.actor, p.actor, org.id, 'active'
    FROM params p, org
   WHERE EXISTS (SELECT 1 FROM target)      -- no orphan partner on a bad match
  RETURNING id
)
UPDATE walkin_enquiries w
   SET source             = 'Channel Partner',
       source_other       = NULL,
       cp_name            = p.cp_name,
       cp_company         = p.cp_company,
       cp_phone           = p.cp_phone,
       channel_partner_id = (SELECT id FROM created)
  FROM params p, org
 WHERE w.sr_no = p.sr_no
   AND w.phone = p.lead_phone
   AND w.organization_id = org.id
RETURNING w.id, w.sr_no, w.name, w.source, w.cp_name, w.cp_company,
          w.cp_phone, w.channel_partner_id;

COMMIT;
-- ROLLBACK;


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 4 — Akash Yadav as Sourcing Manager.
--
-- Ownership resolves as COALESCE(w.sourcing_manager_id,
--                                cp.assigned_sourcing_manager_id).
-- So set it on the PARTNER, not the lead: the lead then inherits Akash, and a
-- later whole-CP reassign moves this lead along with Gharjunction's others.
-- Stamping w.sourcing_manager_id instead pins this lead and a whole-CP
-- reassign would skip it.
--
-- Guarded with "IS NULL" so it can never steal an existing owner. If step 2
-- already showed Akash as the owner, SKIP THIS ENTIRELY — the lead inherits
-- him the moment channel_partner_id is set.
-- ───────────────────────────────────────────────────────────────────────────
UPDATE channel_partners cp
   SET assigned_sourcing_manager_id =
         (SELECT u.id FROM users u
           WHERE u.organization_id = cp.organization_id
             AND u.name ILIKE '%akash%yadav%'
             AND u.is_active = true
             AND REPLACE(LOWER(TRIM(u.role)), '_', ' ') = 'sourcing manager'
           LIMIT 1),
       assigned_sourcing_manager_at = now(),
       assigned_sourcing_manager_by = 'manual retag'
 WHERE cp.id = 7                                   -- << cp.id
   AND cp.organization_id = (SELECT id FROM organizations WHERE name ILIKE 'Parwati%' LIMIT 1)
   AND cp.assigned_sourcing_manager_id IS NULL
RETURNING cp.id, cp.name, cp.assigned_sourcing_manager_id;


-- ───────────────────────────────────────────────────────────────────────────
-- STEP 5 — Verify. Should return 1 row with partner + effective_sm = Akash.
-- ───────────────────────────────────────────────────────────────────────────
SELECT w.sr_no, w.name AS lead_name, w.source, w.assigned_to AS sales_owner,
       w.cp_name, w.cp_company, w.cp_phone,
       cp.id AS partner_id, cp.name AS partner_name, cp.company_name,
       sm.name AS effective_sourcing_manager
  FROM walkin_enquiries w
  LEFT JOIN channel_partners cp
         ON cp.id = w.channel_partner_id
        AND cp.organization_id = w.organization_id
  LEFT JOIN users sm
         ON sm.id = COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)
 WHERE w.sr_no = 820
   AND w.phone = '9987151056'
   AND TRIM(w.source) = ANY (ARRAY['Channel Partner','CP']);   -- the CP-view gate
