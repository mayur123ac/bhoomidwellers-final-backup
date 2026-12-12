# CP Feedback: API and data architecture

**Status:** proposal for review. Nothing in this document has been built: no table, no migration, no route, no UI change.
**Date:** 2026-12-06
**Scope:** lead-linked feedback about a Channel Partner (CP), written by Sales Managers and Site Heads and read by the Sourcing Manager who owns that CP.

---

## 1. What exists today

### 1.1 Tables and columns (read from the live schema on ep-long-cloud, read-only)

| Table | Columns that matter here | Notes |
|---|---|---|
| `walkin_enquiries` (the leads table; `public.leads` is unused) | `id integer`, `sr_no integer`, `organization_id uuid`, `name`, `status`, `channel_partner_id integer`, `sourcing_manager_id integer`, `assigned_to` / `assigned_to_user_id`, `assigned_receptionist` / `assigned_receptionist_user_id`, `overseeing_site_head_user_id`, `configuration`, `property_type`, `budget`, `sales_budget`, `planning_purchase`, `purpose`, `use_type`, `lead_interest_status`, `loan_planned`, `loan_planned_confirmed`, `is_lost_lead` | 505 of 999 leads have a `channel_partner_id`. |
| `channel_partners` | `id integer`, `organization_id uuid`, `name`, `company_name`, `status`, `assigned_sourcing_manager_id integer`, `assigned_sourcing_manager_at`, `assigned_sourcing_manager_by` | |
| `users` | `id integer`, `organization_id uuid`, `name`, `role` | Role strings are mixed case (`"Sales Manager"`, `"site_head"`); always compare through `normalizeRole()`. |
| `organizations` | `id uuid` | |
| `cp_feedback` | — | **Does not exist.** No other table has a field typed as CP feedback (checked 2026-12-06). |

### 1.2 How a lead is linked to a CP

`walkin_enquiries.channel_partner_id → channel_partners.id`, both scoped by `organization_id`. A lead has at most one CP. `lead.source === "Channel Partner"` is what the UI uses to decide `isCpSourced`.

### 1.3 How a Sourcing Manager is linked to a CP

There are two levels (see `lib/sourcingAssignment.ts`, `/api/cp-enquiries`):

- **Partner level:** `channel_partners.assigned_sourcing_manager_id`. This decides which CPs appear in a Sourcing Manager's CP Chat. Only Admin can reassign it (`canAssignPartners`).
- **Enquiry level:** `walkin_enquiries.sourcing_manager_id`. This lets one lead be routed to a different Sourcing Manager. The effective owner is `COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)`.

CP Chat isolation (`loadPartner` in `api/channel-partners/[id]/chat/route.ts`) uses the **partner level** only. It returns 404, not 403, when a Sourcing Manager asks for another Sourcing Manager's CP, so the response doesn't confirm the CP exists.

### 1.4 Reusable pieces

| Piece | Where | Use in this feature |
|---|---|---|
| `requireRoles`, `getServerSession`, `getSessionUserId` | `lib/serverAuth.ts` | Session gate, including the revocation check; user id comes from the session. |
| `getOrganizationId()` | `lib/tenantContext.ts` | The organisation always comes from here, never from the request. |
| `canViewPartners`, `canViewAllPartners`, `normalizeRole` | `lib/cpRbac.ts` | CP visibility; Sourcing Manager is the one role limited to their own CPs. |
| `canEditLead`, `ORG_WIDE_LEAD_ROLES` | `lib/leadAuth.ts` | Lead ownership, checking user ids first. Admin and Site Head are org-wide. |
| `resolveSender` | `lib/cpChat.ts` | "Sales Manager · Name" label and colour for display. |
| `isDbError` | `lib/db.ts` | Return 503 when the database is unavailable. |
| Allow-list SELECT pattern | `lib/cpChat.ts` (`BOOKING_CARD_FIELDS`) | Name exact columns; never select a whole lead row and remove fields. |
| `DELETABLE_TABLES` list | `lib/leadDeletion.ts` | Hard-deleting a lead walks an explicit list of child tables. |

### 1.5 Conventions to follow

- **Migrations:** `frontend/scripts/migrations/YYYY-MM-DD_name.sql`. Additive, idempotent, wrapped in `BEGIN/COMMIT`, with a rollback block. There is no migration runner; migrations are applied by hand per environment.
- **New CP tables use** `id UUID DEFAULT gen_random_uuid()`. FKs use `ON UPDATE CASCADE ON DELETE RESTRICT`; the organisation FK goes to `organizations(id)` (see `2026-08-20_cp_chat_and_visits.sql`).
- **Responses:** `{ success: true, data }` or `{ success: false, message }`, with 401/403/404/422 and 503 for database errors.

### 1.6 Findings that change the requested workflow

1. **Sales Managers cannot open CP Chat.** `middleware.ts` keeps them inside `/dashboard/sales`, and that panel does not host `CpChatPanel`. CP Chat is only mounted for Admin/Site Head (`/dashboard` → `AdminCpChatWrapper`) and Sourcing Managers (`/dashboard/sourcing`). Step 3 of the requested workflow ("user opens CP Chat → Feedback") is therefore impossible for a Sales Manager without new routing.
2. **A "CP Feedback" entry point already exists, and it shows made-up data.** `LeadDetailsHeader.tsx:441/511` shows a **CP Feedback** button on every CP-sourced lead. It opens `SourcingManagerChat.tsx`, which displays hardcoded conversations (`buildMockMessages`: "Please share feedback on the CP referral quality…" plus a fake Sourcing Manager reply). That is live today and should be replaced by this feature.
3. **The dashboards read Timeline, Use and Loan by parsing follow-up text** (`extractField("Planning to Purchase")` on the "Detailed Salesform Submitted" follow-up). Those values also exist as real columns written by `/api/sales-form-submit` (`planning_purchase`, `use_type`, `loan_planned_confirmed`, …). This feature reads **only the columns**, so it has no dependency on follow-ups.
4. **Leads can be hard-deleted** (`lib/leadDeletion.ts`) through an explicit list of child tables. A new table holding a `lead_id` must be added to that list, or lead deletion will fail on the FK.

---

## 2. Workflow

Entry point for submitting: the existing **CP Feedback** button on a CP-sourced lead (finding 2). The lead is already selected, and the server derives its CP.

```
Sales Manager / Site Head                    Server                              Sourcing Manager
───────────────────────────                  ──────                              ────────────────
Lead #795 (CP-sourced) → "CP Feedback"
  panel loads   ── GET /api/cp-feedback?leadId=795 ─▶ checks lead access, lists feedback on this lead
  types comment ── POST /api/cp-feedback {leadId, cpId?, comment} ─▶
                                               1. session → userId, role
                                               2. getOrganizationId() → orgId
                                               3. lead in org? CP-sourced? caller may access lead?
                                               4. cpId (if sent) === lead.channel_partner_id
                                               5. INSERT cp_feedback (snapshots cp id + author role)
                                                                                  CP Chat → Ashish → Feedback
                                               ◀── GET /api/cp-feedback?cpId=42 ── (only if Ashish is theirs)
```

The feedback row keeps the lead and CP it was written against, even if the lead's CP changes later.

---

## 3. Database design

### 3.1 Proposed migration: `frontend/scripts/migrations/2026-12-XX_cp_feedback.sql`

```sql
-- Additive only. Idempotent. Creates one table; touches nothing existing.
BEGIN;

CREATE TABLE IF NOT EXISTS cp_feedback (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     UUID        NOT NULL
    REFERENCES organizations(id)    ON UPDATE CASCADE ON DELETE RESTRICT,
  channel_partner_id  INTEGER     NOT NULL
    REFERENCES channel_partners(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  lead_id             INTEGER     NOT NULL
    REFERENCES walkin_enquiries(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  author_user_id      INTEGER     NOT NULL
    REFERENCES users(id)            ON UPDATE CASCADE ON DELETE RESTRICT,
  author_role         TEXT        NOT NULL,
  comment             TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cp_feedback_comment_length_check') THEN
    ALTER TABLE cp_feedback ADD CONSTRAINT cp_feedback_comment_length_check
      CHECK (char_length(btrim(comment)) BETWEEN 1 AND 2000);
  END IF;
END $$;

-- Integrity backstop for the API's checks: the lead, the CP and the feedback
-- must all be in one organisation, and the lead must belong to that CP at the
-- moment of writing. INSERT only, so a later change of the lead's CP does not
-- invalidate history. Same approach as the attendance_periods parent-validation
-- trigger.
CREATE OR REPLACE FUNCTION cp_feedback_validate_parent() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM walkin_enquiries w
      JOIN channel_partners cp ON cp.id = w.channel_partner_id
     WHERE w.id = NEW.lead_id
       AND w.organization_id  = NEW.organization_id
       AND cp.organization_id = NEW.organization_id
       AND w.channel_partner_id = NEW.channel_partner_id
  ) THEN
    RAISE EXCEPTION 'cp_feedback: lead % is not linked to CP % in organisation %',
      NEW.lead_id, NEW.channel_partner_id, NEW.organization_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cp_feedback_validate_parent ON cp_feedback;
CREATE TRIGGER trg_cp_feedback_validate_parent
  BEFORE INSERT ON cp_feedback
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_validate_parent();

-- Sourcing Manager's Feedback tab: one CP, newest first, keyset-paginated.
CREATE INDEX IF NOT EXISTS idx_cp_feedback_org_cp_created
  ON cp_feedback (organization_id, channel_partner_id, created_at DESC, id DESC);

-- The lead's CP Feedback panel: one lead, newest first.
CREATE INDEX IF NOT EXISTS idx_cp_feedback_org_lead_created
  ON cp_feedback (organization_id, lead_id, created_at DESC);

COMMIT;

-- ROLLBACK (manual):
-- BEGIN;
-- DROP TRIGGER IF EXISTS trg_cp_feedback_validate_parent ON cp_feedback;
-- DROP FUNCTION IF EXISTS cp_feedback_validate_parent();
-- DROP TABLE IF EXISTS cp_feedback;
-- COMMIT;
```

### 3.2 Why each field differs from the brief, or exists at all

| Field | Decision | Reason |
|---|---|---|
| `id UUID` | UUID, not integer | Matches `cp_chat_messages` and `cp_visits`. Non-sequential ids also make `GET /api/cp-feedback/{id}` harder to probe; the authorisation check is still what protects it. |
| `channel_partner_id` | Named this, not `cp_id` | The column name every existing table uses. Stored, not derived, so the original CP survives a later change to the lead's CP. |
| `author_role` | Snapshot of the role at submission | `users.role` can change (promotion, transfer). The feedback should keep saying "Sales Manager" if that is who wrote it. |
| `organization_id` | Stored | Every tenant-scoped query and index starts with it; this matches the 90-table convention. |
| `updated_at` | **Left out of v1** | v1 is append-only, like `cp_visits`. Add `edited_at` and an edit endpoint only if editing is approved (see §9). |
| Lead metadata | **Not stored** | Joined at read time from `walkin_enquiries`, so the Sourcing Manager sees the lead's current state. Storing it would duplicate data and go stale. |
| `author_user_id → users` | `ON DELETE RESTRICT` | Feedback must keep its author. Users are deactivated, not deleted. |
| `lead_id → walkin_enquiries` | `ON DELETE RESTRICT`, plus an entry in `lib/leadDeletion.ts` | Deleting a lead stays an explicit, audited purge that includes its feedback. Nothing else can remove feedback by accident. |
| `channel_partner_id → channel_partners` | `ON DELETE RESTRICT` | A CP with feedback cannot disappear underneath it. CP deletion is Admin-only already. |

### 3.3 Why no third index

An `(organization_id, author_user_id, created_at)` index would support a "feedback I wrote" view, which isn't proposed. It can be added later; each index costs on every write.

---

## 4. API contracts

All routes:
- live under `frontend/src/app/api/cp-feedback/`;
- set `export const dynamic = "force-dynamic"`;
- take the organisation from `getOrganizationId()` and the user from the session;
- ignore any `organizationId`, `authorUserId` or `authorRole` in the request.

### 4.1 Lead fields returned (allow-list, mapped to real columns)

| Field | SQL source | Matches the lead header today |
|---|---|---|
| `id` | `w.id` | |
| `leadNo` | `'#' \|\| COALESCE(w.sr_no, w.id)` | Same `#sr_no` form the CP Chat cards use |
| `name` | `w.name` | |
| `configuration` | `COALESCE(NULLIF(w.property_type,''), w.configuration)` | `lead.propType \|\| lead.configuration` |
| `budget` | `COALESCE(NULLIF(w.sales_budget,''), w.budget)` | `salesBudget`, else `budget` |
| `timeline` | `w.planning_purchase` | `planningPurchase` (the column, not the follow-up text) |
| `use` | `COALESCE(NULLIF(w.use_type,''), w.purpose)` | `typeOfUse \|\| useType`, falling back to purpose |
| `interest` | `w.lead_interest_status` | `leadInterestStatus` |
| `owner` | `COALESCE(ou.name, w.assigned_to)`, where `ou` = `users` on `w.assigned_to_user_id` in the same org | `assignedTo` |
| `status` | `w.status` | |
| `loan` | `COALESCE(NULLIF(w.loan_planned_confirmed,''), w.loan_planned)` | Salesform value, else intake value |

A missing value is returned as `null`. The client shows `"Pending"`, as the lead header already does. Phone, email, address, documents and money fields are never selected.

**Interest and NGD:** the header shows "NGD" when `status = 'NON GENUINE DEMAND (NGD)'`. The API returns `interest` and `status` unchanged, and the client applies the same label rule through a small shared helper, so the rule exists in one place.

### 4.2 `POST /api/cp-feedback`: create

**Roles:** Sales Manager, Senior Sales Manager, Site Head. Admin is open: see decision D1.

Request (JSON):
```json
{ "leadId": 795, "cpId": 42, "comment": "The CP has not provided the required customer documents despite multiple follow-ups." }
```
- `leadId`: required, positive integer.
- `cpId`: optional. If sent, it must equal the lead's `channel_partner_id`. The server always uses the lead's value.
- `comment`: required. Trimmed length must be 1–2000.

Checks, in order. The writes run inside `transaction()`:
1. `requireRoles([...])` → 401 / 403.
2. `orgId = getOrganizationId()`, `userId = getSessionUserId(session)`. If either is missing → 401.
3. Validate the body → 422 with a field-specific message.
4. Load the lead with `SELECT … FROM walkin_enquiries WHERE id = $1 AND organization_id = $2`, including the six ownership columns `canEditLead` needs. No row → **404** ("Lead not found"); a lead in another org looks the same as no lead.
5. `canEditLead({ sessionRole, sessionUserId, sessionName, lead })` is false → **403**.
6. `lead.channel_partner_id IS NULL` → **422** ("This lead is not linked to a Channel Partner").
7. `cpId` sent and different from `lead.channel_partner_id` → **422** ("Lead #795 is not linked to this Channel Partner").
8. Check `channel_partners` with `id = lead.channel_partner_id AND organization_id = orgId`. Missing → 404.
9. `INSERT … RETURNING`, with `author_role = normalizeRole(session.role)`. The trigger rechecks steps 4, 7 and 8 in the database.
10. Return **201** with the same entry shape as GET (§4.4).

Lost or Closing leads: feedback is **allowed**. It is about the CP, not a change to the deal, and the same reasoning already lets follow-ups be written on locked leads (`api/followups/route.ts`). See decision D4.

### 4.3 `GET /api/cp-feedback`: list

Exactly one of `cpId` or `leadId` is required. Both together, or neither → 422.

Query: `?cpId=42&limit=20&cursor=<opaque>` or `?leadId=795&limit=20&cursor=<opaque>`
- `limit`: default 20, max 50.
- Order: `created_at DESC, id DESC`, which is deterministic.
- Pagination is keyset, not offset. The cursor is base64url of `{"t":"<created_at ISO>","id":"<uuid>"}`, and the next page is `WHERE (created_at, id) < ($t, $id)`. This is stable while new feedback arrives.

**Who sees what with `cpId`:**

| Role | Rule |
|---|---|
| Sourcing Manager | Only if `channel_partners.assigned_sourcing_manager_id = me`; otherwise **404**. Same rule as `loadPartner`. They see all feedback on that CP, including feedback written before they were assigned. |
| Admin, Site Head | Any CP in the org (org-wide, as in `ORG_WIDE_LEAD_ROLES`). |
| Sales Manager | The CP must be visible to them (`canViewAllPartners`). Results are additionally filtered to **feedback on leads they own** (same FK-first ownership as `canEditLead`, expressed in SQL), so lead details for other people's leads never reach them. |
| Others | 403. |

**Who sees what with `leadId`** (the lead panel): the caller must pass `canEditLead` for that lead, or be a Sourcing Manager who owns the lead's CP. Otherwise 404 or 403, following the same order as §4.2.

Response `200`:
```json
{
  "success": true,
  "data": {
    "items": [ /* FeedbackEntry, §4.4 */ ],
    "nextCursor": "eyJ0IjoiMjAyNi0xMi0wNlQwOTowMDowMC4wMDBaIiwiaWQiOiI…In0"
  }
}
```
`nextCursor` is `null` on the last page.

### 4.4 `FeedbackEntry`: response shape

```json
{
  "id": "6f1c2a9e-1d0b-4b8e-9c1e-2f7f5b0c7d11",
  "cp": { "id": 42, "name": "Ashish", "companyName": "Krishna Realty" },
  "lead": {
    "id": 795,
    "leadNo": "#795",
    "name": "Khushi",
    "configuration": "2 BHK",
    "budget": "30 LAKH",
    "timeline": null,
    "use": "Personal use",
    "interest": null,
    "owner": "Vinesh Singh",
    "status": "ASSIGNED",
    "loan": null
  },
  "comment": "The CP has not provided the required customer documents despite multiple follow-ups.",
  "author": {
    "id": 57,
    "name": "Vinesh Singh",
    "role": "sales manager",
    "label": "Sales Manager · Vinesh Singh",
    "tone": "orange"
  },
  "createdAt": "2026-12-06T09:00:00.000Z"
}
```
- **`author`** comes from `resolveSender(users.role, users.name, cp_feedback.author_role)`, so it uses the same label and colour as CP Chat. If the user record cannot be resolved, the stored `author_role` is used.
- **`budget`** is the normalised CRM value (`N LAKH` / `N CRORE`, after the 2026-10-25 normalisation). The brief's "₹25 Lakh - ₹30 Lakh" is not a format the CRM stores.
- **`createdAt`** is produced with `TO_CHAR(... AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` on a `timestamptz`, avoiding the pg-driver timezone problem documented in `my-sessions`.

### 4.5 `GET /api/cp-feedback/{id}`: one entry

- Validate `id` as a UUID; invalid → 404, so it gives no different answer than a missing record.
- Load with `organization_id = orgId`.
- Apply the §4.3 rule for that entry's `channel_partner_id`, and its `lead_id` for Sales Managers.
- **Any failure is 404**, whether the record doesn't exist, belongs to another org, or belongs to a CP or lead the caller can't see. Response: `{ success: true, data: FeedbackEntry }`.

### 4.6 `GET /api/cp-feedback/leads?cpId=`: eligible leads (deferred)

**Not needed for v1.** Submission starts from a lead that is already open (finding 2), so the server derives the CP from it. The only existing source for this list, `/api/channel-partners/[id]/overview`, is **not safe to reuse**: for a Sales Manager it returns every lead of the CP, including other owners' customers with phone and email, because Sales Managers pass `canViewAllPartners`.

If a CP-first picker is approved later, the contract would be:

```
GET /api/cp-feedback/leads?cpId=42  →  200 { success, data: { items: [{ id, leadNo, name, status, owner }] } }
```

- Only leads with `channel_partner_id = cpId`, in the org, that the caller passes `canEditLead` for (in SQL).
- Allow-listed columns only.

### 4.7 Errors

| Status | When | Body |
|---|---|---|
| 401 | No session, revoked session, or unresolvable user or org | `{ success:false, message:"Unauthorized" }` |
| 403 | Role not allowed at all, or same-org lead the caller doesn't own (POST) | `{ success:false, message:"You do not have access to this lead." }` |
| 404 | Lead, CP or feedback not found, in another org, or not visible to this caller (GET) | `{ success:false, message:"Not found" }` |
| 422 | Body or query invalid, lead has no CP, `cpId` doesn't match, comment empty or too long | `{ success:false, message:"<specific reason>" }` |
| 503 | `isDbError(err)` | `{ success:false, message:"Service temporarily unavailable." }` |
| 500 | Anything else; logged with `console.error`, no details returned | `{ success:false, message:"Internal Server Error" }` |

The database trigger's `check_violation` (23514) maps to **422**. It can only fire if the lead's CP changed between steps 4 and 9.

---

## 5. RBAC and tenant isolation

| | Create | Read by `cpId` | Read by `leadId` | Read by `id` |
|---|---|---|---|---|
| Sales Manager / Sr SM | Own leads (`canEditLead`) | CP visible; **only entries on own leads** | Own lead | Same as by `cpId` |
| Site Head | Any lead in org | Any CP in org | Any lead in org | Any in org |
| Sourcing Manager | **No** | Only CPs assigned to them; else 404 | Lead whose CP is theirs | Same as by `cpId` |
| Admin | D1 | Any in org | Any in org | Any in org |
| Receptionist, Caller, others | No | No (403) | No | No |

Rules that apply everywhere:
1. **Organisation:** `organization_id = getOrganizationId()` is on every SELECT and INSERT; values supplied by the client are ignored.
2. **Identity:** the author comes from the session (`getSessionUserId`), never from the body. Ownership is checked by user id first; the name fallback only applies to old rows that have no FK, exactly as `canEditLead` does.
3. **No existence oracle:** reads answer 404 for both "not found" and "not yours".
4. **Revocation:** `requireRoles` delegates to the revocation check, so a revoked session cannot submit.
5. **No new disclosure to CPs:** feedback is internal. `cp_feedback` is never read by the CP-facing thread projection in `api/channel-partners/[id]/chat`, and CP Chat messages are never read here.

---

## 6. Separation from other features

- **Separate table and separate routes.** Nothing reads or writes `follow_ups`, `lead_reminders`, `site_visits`, `cp_chat_messages` or `cp_visits`, and nothing in those features reads `cp_feedback`.
- **No backfill and no classification of existing records.** The tab starts empty and fills only with explicitly submitted feedback.
- **Replies: one-way comments in v1.** If replies are approved, they get their own resource, never CP Chat messages:
  - Table `cp_feedback_replies (id uuid, organization_id, feedback_id → cp_feedback ON DELETE RESTRICT, author_user_id, author_role, comment, created_at)`.
  - Routes `GET/POST /api/cp-feedback/{id}/replies`, authorised exactly like `GET /api/cp-feedback/{id}` (anyone who can read the entry can reply; D3).

---

## 7. Frontend integration (contract only; not built)

### Sales Manager / Site Head: lead details panel

1. Open a CP-sourced lead and press **CP Feedback** (the existing button).
2. Replace the mock `SourcingManagerChat` with a real panel:
   - Header: the lead's CP name, from the existing lead payload.
   - List: `GET /api/cp-feedback?leadId={lead.id}`.
   - Composer: posts to `POST /api/cp-feedback` with `{ leadId, comment }`. On 201, the returned entry is added to the top of the list. On 4xx, the text is put back and the server's `message` is shown, matching the current CP Chat composer.
3. The lead header already shows the lead's details, so the panel doesn't repeat them.

### Sourcing Manager: CP Chat → CP → Feedback

1. The existing `FeedbackThread` is already built and currently receives `NO_FEEDBACK`.
2. When the Feedback tab opens for a CP, call `GET /api/cp-feedback?cpId={cpId}` and reset the list when the CP changes. Use a "Load older" control driven by `nextCursor`. No polling in v1; the list refreshes each time the tab opens.
3. Card layout:
   ```
   Lead #795 · Khushi                                   ← 13px, medium
   2 BHK · 30 LAKH · Timeline: Pending · Personal use    ← 11–12px, secondary colour,
   Interest: Pending · Owner: Vinesh Singh                  wraps; null → "Pending"
   Status: ASSIGNED · Loan: Pending
   ─────────
   The CP has not provided the required customer          ← 15px, regular, primary
   documents despite multiple follow-ups.
   Sales Manager · Vinesh Singh · 6 Dec 2026, 2:30 PM     ← 10–11px, author colour from `tone`
   ```
4. Admin and Site Head can see the same tab, because `AdminCpChatWrapper` mounts the same panel.

---

## 8. Tests (Vitest, mocking `@/lib/db` / `serverAuth` / `tenantContext` the same way `mySessions.test.ts` and the `chat/__tests__` suites do)

**POST**
1. A Sales Manager who owns the lead creates feedback → 201. The inserted `organization_id`, `author_user_id` and `author_role` come from the session even when the body tries to set them.
2. The response includes the lead allow-list and no phone or email.
3. The lead has no CP → 422.
4. `cpId` doesn't match the lead's CP → 422; no INSERT is issued (assert the row count).
5. The lead belongs to another organisation → 404; no INSERT.
6. A Sales Manager who doesn't own the lead → 403; no INSERT. Cover both ownership by FK and by the name fallback.
7. Site Head on any lead in the org → 201. Site Head on a lead in another org → 404.
8. Sourcing Manager, Receptionist or Caller → 403.
9. Empty comment, whitespace-only, 2001 characters, or a missing `leadId` / non-integer → 422.
10. Database unavailable → 503.

**GET by `cpId`**

11. Sourcing Manager on their own CP → 200. On another Sourcing Manager's CP → 404 (not 403).
12. Sales Manager sees only entries on their own leads from a CP with mixed owners.
13. Site Head and Admin see everything for the CP; a CP id from another org → 404.
14. Lead fields map correctly: `property_type` beats `configuration`, `sales_budget` beats `budget`, `loan_planned_confirmed` beats `loan_planned`, and owner comes from the user record before the name string.
15. Missing optional lead fields come back as `null`, with no crash and no "undefined".
16. Pagination: 45 entries with `limit=20` → pages of 20, 20 and 5, with no duplicates or gaps. Entries with the same `created_at` are ordered by `id`, and the cursor is stable when a new entry is inserted between pages.

**GET by `id`**

17. Authorised → 200. Wrong org, CP not theirs, a Sales Manager who doesn't own the lead, malformed UUID, or a missing record → 404 every time.

**Database (one-off script run against a branch database, not production)**

18. The trigger rejects an INSERT whose lead isn't linked to the CP, or whose org doesn't match.
19. `deleteLead` removes `cp_feedback` rows for that lead and nothing else.

**Separation**

20. The CP Chat route's SQL never mentions `cp_feedback`, and the feedback routes' SQL never mentions `follow_ups`, `site_visits` or `cp_chat_messages`. This is checked against the actual SQL text the route sends, the same technique as `mySessions.test.ts`.

---

## 9. Decisions needed before implementation

| # | Question | Recommendation |
|---|---|---|
| D1 | Can **Admin** submit feedback? | Read yes, write no in v1; the brief names only Sales Manager and Site Head. |
| D2 | Should a Sourcing Manager who owns a single lead through **enquiry-level** routing see feedback on that lead, even though the CP belongs to another Sourcing Manager? | No for v1. CP Chat is partner-level, and they could not navigate to that CP anyway. |
| D3 | **Replies:** one-way only, or a separate replies resource? | One-way for v1. Replies are designed in §6 and can be added later without changing anything else. |
| D4 | Allow feedback on **Lost / Closing** leads? | Yes; it's about the CP, not the deal. |
| D5 | **Edit/delete** by the author? | No in v1 (append-only). If needed later, add `edited_at` and author-only edit within e.g. 15 minutes, and soft-delete for Admin. |
| D6 | Should the Sourcing Manager get a **notification** on new feedback? | Not in v1. Later it can be a derived entry in the server-built notification feed, with no new table. |
| D7 | **Migration rollout:** branch first, then production? | Apply to the branch database and test there. Production (ep-long-cloud) only after approval; the code must handle the table being missing (return an empty list, and 503 on POST) until it is applied. |

---

## 10. Files to create or change (at implementation time)

| File | Change |
|---|---|
| `frontend/scripts/migrations/2026-12-XX_cp_feedback.sql` | **New.** §3.1. |
| `frontend/src/lib/cpFeedback.ts` | **New.** Lead allow-list SELECT fragment; `toFeedbackEntry(row)`; cursor encode/decode; `canReadCpFeedback(session, cp)` built on `cpRbac` and `leadAuth`. |
| `frontend/src/app/api/cp-feedback/route.ts` | **New.** `GET` list, `POST` create. |
| `frontend/src/app/api/cp-feedback/[id]/route.ts` | **New.** `GET` one entry. |
| `frontend/src/app/api/cp-feedback/__tests__/*.test.ts` | **New.** §8. |
| `frontend/src/lib/leadDeletion.ts` | Add `{ table: "cp_feedback", column: "lead_id" }` before `walkin_enquiries`. |
| `frontend/src/components/CpChatPanel.tsx` | Replace `NO_FEEDBACK` with a fetch by `cpId`; update the `FeedbackThread` card to the §7 layout and add "Load older". |
| `frontend/src/components/leads/SourcingManagerChat.tsx` | Remove the mock conversation; build the real lead-level feedback list and composer (or a new `LeadCpFeedbackPanel.tsx` it renders). |
| `frontend/src/components/leads/LeadDetailsPanel.tsx` | Pass whatever the new panel needs (it already receives `lead`). |

**Not touched:** follow-ups, reminders, site visits, CP Chat messages and their routes, `middleware.ts`, `cpRbac.ts` role sets, `leadAuth.ts` rules.

---

## 11. Implementation status (2026-12-06)

Sections 1–10 are the original proposal. This section records what was decided and built. Where the two differ, this section is correct.

### 11.1 Decisions

| # | Decision | Built as |
|---|----------|----------|
| D1 | Admin may submit feedback | `CREATE_ROLES` = Admin, Site Head, Sales Manager, Senior Sales Manager. Admin and Site Head may post on any lead in the organization. Sales Managers may post only on leads they own. |
| D2 | A Sourcing Manager who owns the lead at enquiry level sees its feedback | A Sourcing Manager can read a thread if the CP is assigned to them (`channel_partners.assigned_sourcing_manager_id`) or the lead is (`walkin_enquiries.sourcing_manager_id`). |
| D3 | Replies, with WhatsApp-style tagging | `cp_feedback_replies.quoted_reply_id`. Swipe a message right, or choose Reply from its menu, to tag it. The tagged message must be in the same thread; this is enforced by both the API and a trigger. |
| D4 | Feedback is allowed on Lost and Closing leads | There is no status check. |
| D5 | Authors edit their own messages; long-press menu | Long-press or right-click opens: Reply, Edit (own message only), Delete (own message, or Admin), 👍 and 👎. Delete is a soft delete. The message is shown as "This message was deleted", and edited messages are marked "Edited". |
| D6 | Notifications | Push notifications go to every thread participant who can still read the thread, never to the person who acted. There are also in-app unread badges. CP feedback does **not** yet appear in the Sales/Admin notification bell; that is a follow-up. |
| D7 | Apply to the test branch only | **Not applied yet.** The stored credentials for the test branch (`ep-floral-fog`) fail authentication. The migration has been checked against local PostgreSQL 18 (see 11.4). |

### 11.2 Tables (`scripts/migrations/2026-12-06_cp_feedback.sql`)

- **`cp_feedback`**: one row per thread, linked to a lead and its CP.
- **`cp_feedback_replies`**: replies within a thread. A reply may quote another reply in the same thread.
- **`cp_feedback_reactions`**: thumbs up or down. Each user has at most one reaction per message.
- **`cp_feedback_reads`**: per-user read markers, which drive the unread badges.

The migration also adds triggers that enforce:

- The lead is linked to the CP.
- Every row belongs to the same organization as the rows it references.
- Columns that must not change after insert cannot be updated: organization, author, role, created_at, lead/CP, and the parent thread.

`lib/leadDeletion.ts` deletes `cp_feedback` rows when a lead is deleted. Replies, reactions and read markers are removed by cascade.

### 11.3 Routes

| Route | Purpose |
|-------|---------|
| `GET /api/cp-feedback?cpId=\|leadId=&limit&cursor` | List threads, paged by a keyset cursor |
| `POST /api/cp-feedback` `{leadId, cpId?, comment}` | Create a thread |
| `GET / PATCH / DELETE /api/cp-feedback/{id}` | Read, edit or delete a thread |
| `POST /api/cp-feedback/{id}/replies` `{comment, quotedReplyId?}` | Reply |
| `PATCH / DELETE /api/cp-feedback/{id}/replies/{replyId}` | Edit or delete a reply |
| `PUT /api/cp-feedback/{id}/reactions` `{replyId?, reaction: up\|down\|null}` | Set, change or clear a reaction |
| `POST /api/cp-feedback/read` `{feedbackIds}` | Mark threads as read |
| `GET /api/cp-feedback/unread` | `{total, byCp, byLead}` for the badges |

### 11.4 UI

- **`components/cpFeedback/CpFeedbackThread.tsx` + `useCpFeedback.ts`.** The shared thread component. It refreshes every 10 s and marks threads read after each load. A "Load older feedback" button pages back through the cursor.
- **CP Chat → Feedback tab.** Scoped to the CP and reply-only, so the composer stays disabled until a message is tagged. An unread badge appears on the tab and on each CP in the rail.
- **Lead → CP Feedback button.** Opens `leads/LeadCpFeedbackPanel.tsx`, which replaces the mock `SourcingManagerChat.tsx` (deleted; it showed hard-coded sample messages). The button is shown only to roles that can use the feature and only on CP-sourced leads, and it carries an unread badge.

### 11.5 Tests

- `src/app/api/cp-feedback/__tests__/cpFeedback.unit.test.ts`: 18 tests covering the access rules, cursor handling, comment validation and the separation guard. The guard checks that no CP Feedback file mentions `follow_ups`, `site_visits`, `lead_reminders`, `cp_chat_messages` or `cp_visits`.
- `src/app/api/cp-feedback/__tests__/cpFeedback.integration.test.ts`: 15 tests that run the routes end to end against **real Postgres**.
  - Opt-in: set `CP_FEEDBACK_TEST_DATABASE_URL` to a localhost database. Any non-local host is refused.
  - The suite applies the migration twice to prove it is idempotent.
  - It covers RBAC, cross-tenant 404s, D1–D5, the unread counts and the triggers.
- `src/components/cpFeedback/CpFeedbackThread.test.tsx`: 6 tests covering the empty state, reply-only mode, swipe-to-tag, menu permissions, reactions and creating feedback.

### 11.6 Known limits

- **CP Chat rail and enquiry-level Sourcing Managers.** A Sourcing Manager who owns a lead at enquiry level but not its CP can open that lead's feedback from the lead panel. However, that CP does not appear in their CP Chat rail, because the rail lists only partners assigned to them.
- **Sales Managers and CP Chat.** Middleware confines Sales Managers to `/dashboard/sales`, which has no CP Chat. They use the lead panel.

### 11.7 Sync rebuilt on CP Chat's engine (2026-12-06, second pass)

- **Shared engine.** The polling loop was extracted from `CpChatPanel` without changing its behaviour into `lib/hooks/useDeltaPolling.ts`. It covers:
  - 2 s while active, slowing to 5 s and then 10 s when idle;
  - exponential back-off up to 30 s on errors;
  - stopping on 401, 403 or 404;
  - no requests while the tab is hidden, and an immediate poll when it becomes visible;
  - a full refresh every 5 minutes.

  CP Chat and CP Feedback both use it; there is no second polling loop.
- **Delta contract (same as CP Chat).**
  - A full load returns `{ items, nextCursor, cursor, fingerprint }`.
  - `?since=<cursor>` returns `{ items, cursor, fingerprint, truncated }`, containing only threads whose `last_activity_at` is after the cursor minus 5 s. The client dedupes by id.
  - When the fingerprint changes, the client does one full reload. The fingerprint hashes the set of threads the viewer may read and the lead fields shown on each card. When more than 100 threads changed (`truncated`), the client also does a full reload.
- **`last_activity_at`** (`2026-12-06_cp_feedback_activity.sql`). Triggers update it whenever a thread is edited or soft-deleted, and whenever a reply or reaction is added, changed or removed. The update happens in the same transaction as the write. Both delta scans are indexed.
- **CP-scoped API: `/api/channel-partners/{id}/feedback`.**
  - `GET` supports the full load, `?since=` and `?cursor=`.
  - `POST {leadId, comment}`: the lead must belong to this CP.
  - `DELETE ?feedbackId=`: author or Admin only, and only for a thread on the CP in the URL.

  `/api/cp-feedback` (lead scope) goes through the same `lib/cpFeedbackSync.ts`.
- **Optimistic sends.** New feedback and replies appear immediately as "Sending…". On success they are replaced by the server's copy, matched by its real id, so nothing is duplicated. On failure they stay on screen as "Not sent · Retry · Discard".
- **Not denormalised.** Customer name, configuration and budget are read from the lead (the allow-list in §4.1) rather than copied into feedback rows, so a card always shows the lead's current values. The fingerprint is what refreshes the cards when those values change.
- **Known costs.**
  - Each poll runs two queries: the delta and the cursor/fingerprint.
  - The fingerprint query aggregates every thread on the CP that the viewer can read. That is cheap at today's volumes but grows with the number of threads per CP. If it becomes slow, replace it with a per-CP version counter.
  - Unread badges still use their own 30 s poll of `/api/cp-feedback/unread`.

## Site Visit Report messages (2026-12-08)

The first submit of a Site Visit Report on a lead with a Channel Partner posts one message in CP Feedback, in the same transaction as the report. Admin, Site Head, Sales Manager and Senior Sales Manager submissions post; receptionist submissions do not.

- **Storage:** `cp_feedback.site_visit_report_id` (migration `2026-12-09_cp_feedback_site_visit_report.sql`), unique per report. No report content is copied.
- **Card:** built at read time by `lib/cpFeedbackReport.ts` from an explicit column list. Visibility is the thread's own rule (`canReadThread`).
- **Money:** budget, quoted prices, customer offers and special offers are included. Own contribution and the financial profile are never selected.
- **Edits:** updating the report refreshes the card (`last_activity_at`) without a new message or push. The message text cannot be edited. Deleting it keeps its slot, so it is not re-posted.
- **No backfill:** reports submitted before the migration get no message.
- **Before the migration:** reports submit and CP Feedback works as before; nothing is posted.
