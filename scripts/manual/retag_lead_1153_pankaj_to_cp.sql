-- ═══════════════════════════════════════════════════════════════════════════
-- Lead 1153 (sr_no 820) "Pankaj" — source 'Others' -> 'Channel Partner'
--
-- Creates a NEW channel_partners row:
--     name         = Krishna Bhatia      (contact person)
--     company_name = Ghar Junction       (spelling matches existing rows 15/68)
--     owner        = Akash Yadav (users.id 125, Sourcing Manager)
--
-- Ghar Junction already has two partner rows, both owned by Ashish Singh (61):
--     id 15  Abhi          8652344725   6 leads
--     id 68  Abhay sharma  9004601712   0 leads
-- channel_partners is one row per CONTACT PERSON, so a third row for Krishna
-- Bhatia is correct. Consequence accepted: Ghar Junction will span two
-- Sourcing Managers.
--
-- << FILL IN cp_phone BEFORE RUNNING >>
-- ═══════════════════════════════════════════════════════════════════════════

BEGIN;

WITH params AS (
  SELECT
    1153::int                  AS lead_id,
    125::int                   AS sourcing_manager_id,   -- Akash Yadav
    'Krishna Bhatia'::text     AS cp_name,
    'Ghar Junction'::text      AS cp_company,
    NULL::text                 AS cp_phone,              -- << FILL THIS IN
    'manual retag'::text       AS actor
),
lead AS (
  SELECT w.id, w.organization_id
    FROM walkin_enquiries w, params p
   WHERE w.id = p.lead_id
),
-- Validates Akash is in the same org, active, and actually a Sourcing Manager.
-- Same predicate resolvePartnerOwner() uses. If this is empty, nothing happens.
sm AS (
  SELECT u.id
    FROM users u, params p, lead l
   WHERE u.id = p.sourcing_manager_id
     AND u.organization_id = l.organization_id
     AND u.is_active = true
     AND REPLACE(LOWER(TRIM(u.role)), '_', ' ') = 'sourcing manager'
),
created AS (
  INSERT INTO channel_partners
    (name, company_name, phone, default_commission_rate,
     created_by, updated_by, organization_id, status,
     assigned_sourcing_manager_id, assigned_sourcing_manager_at,
     assigned_sourcing_manager_by)
  SELECT p.cp_name, p.cp_company, p.cp_phone, NULL,
         p.actor, p.actor, l.organization_id, 'active',
         sm.id, now(), p.actor
    FROM params p, lead l, sm
   -- Guard 1: no partner with this normalized name already in the org.
   -- Makes the script safe to re-run.
   WHERE NOT EXISTS (
     SELECT 1 FROM channel_partners x
      WHERE x.organization_id = l.organization_id
        AND btrim(regexp_replace(lower(regexp_replace(btrim(x.name), '\s+', ' ', 'g')),
                                 '[[:punct:]]+$', ''))
          = btrim(regexp_replace(lower(regexp_replace(btrim(p.cp_name), '\s+', ' ', 'g')),
                                 '[[:punct:]]+$', ''))
   )
   -- Guard 2: no partner already holds this phone (last 10 digits, org-scoped).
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
       source_other       = NULL,            -- was 'Internet '
       cp_name            = p.cp_name,
       cp_company         = p.cp_company,
       cp_phone           = p.cp_phone,
       channel_partner_id = (SELECT id FROM created)
  FROM params p
 WHERE w.id = p.lead_id
   -- Never flip `source` without a partner to point at: if either guard above
   -- tripped, this updates 0 rows and the whole transaction is a no-op.
   AND EXISTS (SELECT 1 FROM created)
RETURNING w.id, w.sr_no, w.name, w.source, w.source_other,
          w.cp_name, w.cp_company, w.cp_phone, w.channel_partner_id,
          w.assigned_to, w.sourcing_manager_id;

-- Expect exactly 1 row, channel_partner_id set to the new partner.
-- 0 rows  =>  a guard tripped (name or phone already registered, or the
--             Sourcing Manager check failed). ROLLBACK and re-check step 2.
COMMIT;
-- ROLLBACK;


-- ───────────────────────────────────────────────────────────────────────────
-- VERIFY — should show the lead inside the CP-view gate, owned by Akash.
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
 WHERE w.id = 1153
   AND TRIM(w.source) = ANY (ARRAY['Channel Partner','CP']);


-- All three Ghar Junction rows, to confirm the split is what you expect.
SELECT cp.id, cp.name, cp.company_name, cp.phone,
       sm.name AS sourcing_manager,
       (SELECT count(*) FROM walkin_enquiries w
         WHERE w.channel_partner_id = cp.id) AS lead_count
  FROM channel_partners cp
  LEFT JOIN users sm ON sm.id = cp.assigned_sourcing_manager_id
 WHERE cp.organization_id = (SELECT organization_id FROM walkin_enquiries WHERE id = 1153)
   AND cp.company_name ILIKE '%ghar%junction%'
 ORDER BY cp.id;
