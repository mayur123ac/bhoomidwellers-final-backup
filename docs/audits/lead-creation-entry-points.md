# Lead creation entry points and duplicate policies

Audited 2026-12-08 on the test branch. Every lead is a row in `walkin_enquiries`
(`public.leads` is unused). Only **three** code paths run `INSERT INTO walkin_enquiries`:

| # | Entry point | Who | Insert site | Duplicate policy |
|---|---|---|---|---|
| 1 | `POST /api/walkin_enquiries`: receptionist walk-in form, manual creation by admin / Site Head / SM, CP enquiries (source = Channel Partner) | any logged-in org role | `src/app/api/walkin_enquiries/route.ts` | **24-hour phone rule under the (org, phone) advisory lock** (below) |
| 2 | `POST /api/walkin_enquiries/bulk-import`: Excel lead sheet | admin, Site Head, SM | `src/lib/ingestion/bulkInsertLeads.ts` | `ON CONFLICT (organization_id, external_ref) DO NOTHING`; rows without an external ref are **not** phone-deduplicated |
| 3 | `/api/import/*`: staged import (upload → review → commit, with rollback) | `requireRoles(ALLOWED_ROLES)` | `src/lib/import/engine.ts` | `runDedup` (`src/lib/import/dedup.ts`), org-scoped: external_ref 100, exact phone 95 → **update**; alt-phone cross match 85 / last-6-digit suffix 60 / multiple matches → **manual review**; plus `ON CONFLICT external_ref DO NOTHING` at commit |

### The 24-hour rule (entry point 1 only)

Inside the create transaction: `pg_advisory_xact_lock(hashtext('walkin_lead_phone'), hashtext('<org>:<last 10 digits>'))`
with a bounded wait (`LEAD_PHONE_LOCK_TIMEOUT_MS`, default 5 s). Then the latest
same-org lead with the same normalized phone (`RIGHT(regexp_replace(phone,'[^0-9]','','g'),10)`) decides:

| Age of latest lead | Result |
|---|---|
| < 15 s | 409 `DUPLICATE_LEAD`, reason `double_submit`, "Enquiry has already been submitted." |
| 15 s – 24 h | 409 `DUPLICATE_LEAD`, reason `within_24h`, "A lead with this phone number was already created today." |
| ≥ 24 h | created; becomes a returning lead (revisit) only when "Mark as Revisit" is ticked |
| lock wait exceeded | 503 `LEAD_LOCK_TIMEOUT`, `Retry-After: 2`, nothing saved |
| DB unreachable / timed out | 503 `DB_UNAVAILABLE`, `Retry-After: 5` |
| anything else | 500 `ENQUIRY_FAILED`, generic message (no DB text) |

The 409 body carries `duplicate: { leadId, leadNumber, createdAt, assignedTo }` only for roles
that can already list every org lead (all except Sourcing Manager). It never carries the
customer's name, phone or email, and the lookup is org-scoped, so another organization's lead
is never named. Contract: `src/lib/enquirySubmitOutcome.ts`.

### Paths that do not create leads (checked)

- `GET /api/v1/*` (API-key integrations): all read-only (`leads:read`, etc.); there is no external create API.
- `POST /api/webhooks/whatsapp`, `POST /api/webhooks/bolna`: do not touch `walkin_enquiries`.
- `POST /api/caller-leads`: writes the separate `caller_leads` calling list, not CRM leads.
- `POST /api/channel-partners`, `cpCommissionEngine`: create `channel_partners` rows, not leads.
- `GET /api/walkin_enquiries/check-match`: read-only pre-check used by the form.

### Known gaps (intentional, not changed)

- Neither bulk path takes the phone lock or applies the 24-hour rule. Entry point 2 can create
  a second lead for an existing phone when the row has no external ref. Entry point 3 routes
  phone matches to update or review instead. Both are admin-supervised batch operations.
- A bulk insert and a walk-in submission for the same phone at the same moment are not
  serialized against each other.
- Historical same-phone pairs (production: 31 pairs within 24 h, June–August 2026, none closer
  than 2 s) predate the lock and were left in place.
