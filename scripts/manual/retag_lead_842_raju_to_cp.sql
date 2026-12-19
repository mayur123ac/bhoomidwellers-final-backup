-- ═══════════════════════════════════════════════════════════════════════════
-- Lead sr_no 842 "Raju iranna kumbhar" (9967173913) -> Channel Partner
--   CP company : Gruham
--   CP contact : Purendra
--   Sourcing Manager: INHERITED from the partner record (not set on the lead)
--
-- Ownership resolves as COALESCE(w.sourcing_manager_id,
--                                cp.assigned_sourcing_manager_id)
-- so leaving w.sourcing_manager_id NULL auto-tags whoever owns the partner,
-- now and after any future reassignment.
-- ═══════════════════════════════════════════════════════════════════════════


-- ───────────────────────────────────────────────────────────────────────────
-- A. Confirm the lead. Expect exactly 1 row. Note its id.
-- ───────────────────────────────────────────────────────────────────────────
SELECT w.id, w.sr_no, w.name, w.phone, w.source, w.source_other, w.status,
       w.cp_name, w.cp_company, w.cp_phone, w.channel_partner_id,
       w.assigned_to, w.sourcing_manager_id,
       o.name AS org_name, w.organization_id
  FROM walkin_enquiries w
  JOIN organizations o ON o.id = w.organization_id
 WHERE w.sr_no = 842 AND w.phone = '9967173913';


-- ───────────────────────────────────────────────────────────────────────────
-- B. Does Gruham / Purendra already exist?
--    channel_partners.name = CONTACT PERSON, company_name = FIRM, so search
--    both. More than one row here means a decision, not an auto-pick.
-- ───────────────────────────────────────────────────────────────────────────
SELECT cp.id, cp.name, cp.company_name, cp.phone, cp.status,
       cp.assigned_sourcing_manager_id,
       sm.name AS sourcing_manager_name, sm.role AS sm_role, sm.is_active,
       (SELECT count(*) FROM walkin_enquiries w
         WHERE w.channel_partner_id = cp.id) AS lead_count
  FROM channel_partners cp
  LEFT JOIN users sm ON sm.id = cp.assigned_sourcing_manager_id
 WHERE cp.organization_id = (SELECT organization_id FROM walkin_enquiries
                              WHERE sr_no = 842 AND phone = '9967173913')
   AND (cp.company_name ILIKE '%gruham%' OR cp.name ILIKE '%purendra%')
 ORDER BY cp.id ASC;


-- ═══════════════════════════════════════════════════════════════════════════
-- C — PARTNER EXISTS (B returned a row). Link + inherit.
-- ═══════════════════════════════════════════════════════════════════════════
BEGIN;

WITH params AS (
  SELECT
    842::int                AS sr_no,
    '9967173913'::text      AS lead_phone,
    0::int                  AS partner_id,        -- << cp.id from B
    'Purendra'::text        AS cp_name,
    'Gruham'::text          AS cp_company
),
lead AS (
  SELECT w.id, w.organization_id
    FROM walkin_enquiries w, params p
   WHERE w.sr_no = p.sr_no AND w.phone = p.lead_phone
),
partner AS (
  SELECT cp.id, cp.phone
    FROM channel_partners cp, params p, lead l
   WHERE cp.id = p.partner_id
     AND cp.organization_id = l.organization_id   -- tenant check
)
UPDATE walkin_enquiries w
   SET source             = 'Channel Partner',
       source_other       = NULL,
       cp_name            = p.cp_name,
       cp_company         = p.cp_company,
       cp_phone           = COALESCE(NULLIF(btrim(pt.phone), ''), w.cp_phone),
       channel_partner_id = pt.id
       -- sourcing_manager_id deliberately NOT set: inherits from the partner.
  FROM params p, partner pt
 WHERE w.sr_no = p.sr_no
   AND w.phone = p.lead_phone
RETURNING w.id, w.sr_no, w.name, w.source, w.cp_name, w.cp_company,
          w.cp_phone, w.channel_partner_id, w.sourcing_manager_id, w.assigned_to;

COMMIT;
-- ROLLBACK;


-- ═══════════════════════════════════════════════════════════════════════════
-- D — PARTNER DOES NOT EXIST (B returned nothing). Create + link.
--
-- The new row has NO sourcing manager, so the lead will show an unassigned
-- SM until someone owns Purendra. Assign from Channel Partner Management, or
-- add assigned_sourcing_manager_id below.
-- ═══════════════════════════════════════════════════════════════════════════
BEGIN;

WITH params AS (
  SELECT
    842::int                AS sr_no,
    '9967173913'::text      AS lead_phone,
    'Purendra'::text        AS cp_name,
    'Gruham'::text          AS cp_company,
    NULL::text              AS cp_phone,          -- << FILL IN if known
    'manual retag'::text    AS actor
),
lead AS (
  SELECT w.id, w.organization_id
    FROM walkin_enquiries w, params p
   WHERE w.sr_no = p.sr_no AND w.phone = p.lead_phone
),
created AS (
  INSERT INTO channel_partners
    (name, company_name, phone, default_commission_rate,
     created_by, updated_by, organization_id, status)
  SELECT p.cp_name, p.cp_company, p.cp_phone, NULL,
         p.actor, p.actor, l.organization_id, 'active'
    FROM params p, lead l
   -- Safe to re-run: skip if this person is already registered.
   WHERE NOT EXISTS (
     SELECT 1 FROM channel_partners x
      WHERE x.organization_id = l.organization_id
        AND btrim(regexp_replace(lower(regexp_replace(btrim(x.name), '\s+', ' ', 'g')),
                                 '[[:punct:]]+$', ''))
          = btrim(regexp_replace(lower(regexp_replace(btrim(p.cp_name), '\s+', ' ', 'g')),
                                 '[[:punct:]]+$', ''))
   )
   AND NOT EXISTS (
     SELECT 1 FROM channel_partners x
      WHERE x.organization_id = l.organization_id
        AND p.cp_phone IS NOT NULL
        AND right(regexp_replace(COALESCE(x.phone,''), '\D', '', 'g'), 10)
          = right(regexp_replace(p.cp_phone, '\D', '', 'g'), 10)
   )
  RETURNING id
)
UPDATE walkin_enquiries w
   SET source             = 'Channel Partner',
       source_other       = NULL,
       cp_name            = p.cp_name,
       cp_company         = p.cp_company,
       cp_phone           = p.cp_phone,
       channel_partner_id = (SELECT id FROM created)
  FROM params p
 WHERE w.sr_no = p.sr_no
   AND w.phone = p.lead_phone
   AND EXISTS (SELECT 1 FROM created)   -- no source flip without a partner
RETURNING w.id, w.sr_no, w.name, w.source, w.cp_name, w.cp_company,
          w.cp_phone, w.channel_partner_id;

COMMIT;
-- ROLLBACK;


-- ───────────────────────────────────────────────────────────────────────────
-- E. Verify — effective_sourcing_manager is the auto-tagged one.
-- ───────────────────────────────────────────────────────────────────────────
SELECT w.id, w.sr_no, w.name AS lead_name, w.source,
       w.assigned_to AS sales_owner,
       w.cp_name, w.cp_company, w.cp_phone,
       cp.id AS partner_id, cp.name AS partner_name, cp.company_name,
       sm.name AS effective_sourcing_manager
  FROM walkin_enquiries w
  LEFT JOIN channel_partners cp
         ON cp.id = w.channel_partner_id
        AND cp.organization_id = w.organization_id
  LEFT JOIN users sm
         ON sm.id = COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)
 WHERE w.sr_no = 842 AND w.phone = '9967173913'
   AND TRIM(w.source) = ANY (ARRAY['Channel Partner','CP']);
