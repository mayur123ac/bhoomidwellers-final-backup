-- ═══════════════════════════════════════════════════════════════════════════
-- Gruham duplicate channel_partners cleanup
--
-- Current state (all four owned by Ashish Singh, users.id 61):
--   id 21  prashant       9930872180     44 leads
--   id 30  Pranshant      7977554136      2 leads
--   id 35  Purendra Jha   917208104508   50 leads
--   id 60  Purendra jha   7977554134      0 leads
--
-- Two separate questions, deliberately NOT treated the same:
--
--   35 vs 60 — normalized names IDENTICAL ('purendra jha'). 60 has 0 leads.
--              Almost certainly junk: its phone 7977554134 is one digit off
--              id 30's 7977554136, i.e. someone typed Pranshant's number while
--              registering a second Purendra row, so the phone match missed and
--              a new row was created. SAFE TO RETIRE once the audit is clean.
--
--   21 vs 30 — names are SIMILAR ('prashant' / 'Pranshant') but the phones are
--              completely unrelated. These may be two real people at Gruham.
--              DO NOT MERGE without confirming. Template in Phase 3.
--
-- ⚠ HARD CONSTRAINT: cp_feedback.channel_partner_id is IMMUTABLE
--   (cp_feedback_guard_immutable raises on any UPDATE that changes it).
--   Re-pointing a lead to another partner therefore STRANDS that lead's
--   existing feedback against the old partner forever. Phase 1 checks for this
--   before any lead is moved.
--
-- Nothing is deleted. Duplicates are retired with status='inactive' so every
-- FK (bookings, commissions, visits, chat, feedback) stays intact.
-- ═══════════════════════════════════════════════════════════════════════════


-- ───────────────────────────────────────────────────────────────────────────
-- PHASE 1 — AUDIT. Read-only. Run this first and read every column.
--
-- Full footprint of each Gruham row across all six referencing tables.
-- A duplicate is only safe to retire if its non-lead counts are all zero.
-- ───────────────────────────────────────────────────────────────────────────
SELECT cp.id, cp.name, cp.company_name, cp.phone, cp.status,
       sm.name AS sourcing_manager,
       (SELECT count(*) FROM walkin_enquiries     x WHERE x.channel_partner_id            = cp.id) AS leads,
       (SELECT count(*) FROM booking_applications x WHERE x.sourced_by_channel_partner_id = cp.id) AS bookings,
       (SELECT count(*) FROM cp_commissions       x WHERE x.channel_partner_id            = cp.id) AS commissions,
       (SELECT count(*) FROM cp_visits            x WHERE x.channel_partner_id            = cp.id) AS visits,
       (SELECT count(*) FROM cp_chat_messages     x WHERE x.channel_partner_id            = cp.id) AS chat_msgs,
       (SELECT count(*) FROM cp_feedback          x WHERE x.channel_partner_id            = cp.id) AS feedback
  FROM channel_partners cp
  LEFT JOIN users sm ON sm.id = cp.assigned_sourcing_manager_id
 WHERE cp.company_name ILIKE '%gruham%'
 ORDER BY cp.id;

-- Which leads sit on the two low-count rows, and do any carry feedback?
-- Any lead with feedback > 0 CANNOT be cleanly re-pointed. Leave it where it is.
SELECT w.id AS lead_id, w.sr_no, w.name, w.phone, w.source, w.status,
       w.channel_partner_id, w.assigned_to,
       (SELECT count(*) FROM cp_feedback f WHERE f.lead_id = w.id) AS feedback_rows
  FROM walkin_enquiries w
 WHERE w.channel_partner_id IN (30, 60)
 ORDER BY w.channel_partner_id, w.id;


-- ───────────────────────────────────────────────────────────────────────────
-- PHASE 2 — Retire id 60 (duplicate of 35).
--
-- Run ONLY if Phase 1 showed id 60 with leads/bookings/commissions/visits/
-- chat_msgs/feedback ALL ZERO. The guards below enforce that independently,
-- so if anything is attached the statement updates 0 rows and does nothing.
-- ───────────────────────────────────────────────────────────────────────────
BEGIN;

UPDATE channel_partners cp
   SET status     = 'inactive',
       updated_by = 'duplicate of CP 35 - retired'
 WHERE cp.id = 60
   AND cp.status <> 'inactive'
   -- Keep the canonical row honest: 35 must still exist, in the same org,
   -- and carry the same normalized name. Otherwise this is not the pair we think.
   AND EXISTS (
     SELECT 1 FROM channel_partners keep
      WHERE keep.id = 35
        AND keep.organization_id = cp.organization_id
        AND btrim(regexp_replace(lower(regexp_replace(btrim(keep.name), '\s+', ' ', 'g')),
                                 '[[:punct:]]+$', ''))
          = btrim(regexp_replace(lower(regexp_replace(btrim(cp.name),   '\s+', ' ', 'g')),
                                 '[[:punct:]]+$', ''))
   )
   -- Nothing attached, on any of the six references.
   AND NOT EXISTS (SELECT 1 FROM walkin_enquiries     x WHERE x.channel_partner_id            = cp.id)
   AND NOT EXISTS (SELECT 1 FROM booking_applications x WHERE x.sourced_by_channel_partner_id = cp.id)
   AND NOT EXISTS (SELECT 1 FROM cp_commissions       x WHERE x.channel_partner_id            = cp.id)
   AND NOT EXISTS (SELECT 1 FROM cp_visits            x WHERE x.channel_partner_id            = cp.id)
   AND NOT EXISTS (SELECT 1 FROM cp_chat_messages     x WHERE x.channel_partner_id            = cp.id)
   AND NOT EXISTS (SELECT 1 FROM cp_feedback          x WHERE x.channel_partner_id            = cp.id)
RETURNING cp.id, cp.name, cp.company_name, cp.phone, cp.status, cp.updated_by;

-- 1 row  => retired.
-- 0 rows => something IS attached, or 35 no longer matches. ROLLBACK and
--           re-read Phase 1 rather than forcing it.
COMMIT;
-- ROLLBACK;


-- ═══════════════════════════════════════════════════════════════════════════
-- PHASE 3 — id 21 vs id 30. TEMPLATE ONLY. Do not run blind.
--
-- 'prashant' (9930872180) and 'Pranshant' (7977554136) have unrelated phone
-- numbers. Two readings, and only you can tell which:
--   (a) one person, double-registered under a second number  -> merge
--   (b) two different people at Gruham                       -> leave both
--
-- Confirm with the firm before running anything here. If (b), stop: there is
-- nothing to clean up, and merging would misattribute 2 leads' commission.
--
-- If (a), and Phase 1 showed id 30 has NO bookings, commissions, visits, chat
-- or feedback, and neither of its 2 leads has feedback_rows > 0:
-- ═══════════════════════════════════════════════════════════════════════════

-- BEGIN;
--
-- -- 3a. Move the leads to the canonical partner.
-- --     Blocked per-lead if that lead carries feedback: cp_feedback's
-- --     channel_partner_id cannot follow, so the lead would end up linked to 21
-- --     while its feedback still names 30.
-- UPDATE walkin_enquiries w
--    SET channel_partner_id = 21
--  WHERE w.channel_partner_id = 30
--    AND w.organization_id = (SELECT organization_id FROM channel_partners WHERE id = 21)
--    AND NOT EXISTS (SELECT 1 FROM cp_feedback f WHERE f.lead_id = w.id)
-- RETURNING w.id, w.sr_no, w.name, w.channel_partner_id;
--
-- -- 3b. Only retire 30 once NOTHING is left pointing at it.
-- UPDATE channel_partners cp
--    SET status = 'inactive',
--        updated_by = 'duplicate of CP 21 - retired'
--  WHERE cp.id = 30
--    AND NOT EXISTS (SELECT 1 FROM walkin_enquiries     x WHERE x.channel_partner_id            = cp.id)
--    AND NOT EXISTS (SELECT 1 FROM booking_applications x WHERE x.sourced_by_channel_partner_id = cp.id)
--    AND NOT EXISTS (SELECT 1 FROM cp_commissions       x WHERE x.channel_partner_id            = cp.id)
--    AND NOT EXISTS (SELECT 1 FROM cp_visits            x WHERE x.channel_partner_id            = cp.id)
--    AND NOT EXISTS (SELECT 1 FROM cp_chat_messages     x WHERE x.channel_partner_id            = cp.id)
--    AND NOT EXISTS (SELECT 1 FROM cp_feedback          x WHERE x.channel_partner_id            = cp.id)
-- RETURNING cp.id, cp.name, cp.status;
--
-- -- If 3b returns 0 rows, leads or records remain on 30. Leave it ACTIVE —
-- -- an inactive partner with live leads drops out of resolvePartnerOwner()
-- -- and those leads lose their sourcing manager.
-- COMMIT;
-- -- ROLLBACK;


-- ───────────────────────────────────────────────────────────────────────────
-- PHASE 4 — Verify. Re-run the Phase 1 audit; retired rows should read
-- 'inactive' with every count at zero, and the keepers' counts unchanged.
-- ───────────────────────────────────────────────────────────────────────────
SELECT cp.id, cp.name, cp.phone, cp.status, cp.updated_by,
       (SELECT count(*) FROM walkin_enquiries x WHERE x.channel_partner_id = cp.id) AS leads
  FROM channel_partners cp
 WHERE cp.company_name ILIKE '%gruham%'
 ORDER BY cp.id;
