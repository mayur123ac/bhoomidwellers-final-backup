# Unified Lead Interaction: implementation plan

Merging Follow-up and CP Feedback into one Lead Interaction experience: API comparison, failure analysis and implementation blueprint.

| | |
|---|---|
| Date | 2026-12-08 |
| Status | **Plan only.** Nothing from the merge is implemented. Each phase starts only after an explicit `approved: <phase>`. Done so far: N1 (commit `2a9ebd4`, not pushed) and the 0a-1 characterization harness and baseline (uncommitted). |
| Updated | 2026-12-08: **Sourcing Manager correction.** Six CRM roles; the CP overview is preserved and extended; Sourcing Managers see generic follow-ups through a privacy projection; three separate surfaces A, B and C (sections 11.7–11.9). |
| Reviewed | 2026-12-08: **Final architecture review.** Changes from it:<br>• a per-lead history path for lead-level owners, and an entry point for non-CP leads (11.10);<br>• exactly six roles enforced at the API, with legacy values refused (11.11);<br>• a field-level projection matrix that separates confirmed redaction from best-effort masking (11.9);<br>• manifest-based sync instead of page-1 refresh (10.1);<br>• decisions split into confirmed, recommended and needing approval (2.2, 20).<br>Documentation only: no code, schema, migration or git change. |
| Builds on | `docs/CP_FEEDBACK_FOLLOWUP_ARCHITECTURE_AUDIT.md` (same folder, unchanged). Where the code differs from the audit, this document follows the code. |
| Code inspected | Working tree of branch `test/site-visit-insights` (base commit `c59f198`), **including 82 uncommitted entries** |
| Database inspected | Neon **test** branch `ep-soft-sea`, read-only transactions only (schema, indexes, aggregate counts, query plans) |
| Production | **Not queried.** Every production fact below is UNKNOWN. Test findings do not describe production. |

Paths are relative to `frontend/`.

### How each claim is verified

Every finding carries one of these labels.

| Label | Meaning |
|---|---|
| **Code** | Confirmed by reading the code at the cited `file:line`. Not executed. |
| **Test DB** | Confirmed by a read-only query on the test branch. |
| **Ran** | Confirmed by running something. Used only where stated. |
| **UNKNOWN** | Could not be verified from the repository or the test database. The row says how to verify it. |

No runtime behaviour is claimed as verified unless it is labelled **Ran**.

---

## 1. Executive summary

1. **Recommended architecture:** one timeline and one composer, composed at read time. Follow-ups, reminders, CP Feedback threads and Site Visit Reports **stay in their own tables and keep their own write APIs**. A new read-only route, `GET /api/leads/[id]/interactions`, merges them. It applies one server-side access rule and returns a different projection for staff and for Sourcing Managers.
2. **Why not merge the tables:**
   - `cp_feedback.channel_partner_id` is a required foreign key, yet 506 of 1,029 test leads have no Channel Partner.
   - 33 server files and 31 client files depend on `follow_ups`, and some of them parse its text.
   - The two stores differ in delete semantics (hard vs soft) and id types (integer vs uuid).
3. **Your confirmed business rule** (section 2): the *effective* Sourcing Manager sees the generic follow-up history of their own leads, including ordinary notes not written through CP Feedback. They see it through a server-side **privacy projection** (section 11.9):
   - loan notes as a status summary only;
   - calls without the customer phone or the recording key;
   - reminders as the next date and type only;
   - report cards without financials;
   - internal messages excluded.

   Redaction is guaranteed only for structured fields and fixed note templates. Free text that staff typed is masked on a best-effort basis and can still carry a figure or a number (section 11.9, D32).

   The composer decides whether a message is a plain follow-up or a CP Feedback thread that notifies the Sourcing Manager and lets them reply:
   - Sales Manager: the main box is locked to the Sourcing Manager, with a separate "Add customer note" action (Option A, from your IDE prompt).
   - Admin and Site Head: a toggle, default OFF.
4. **Three separate surfaces** (section 11.8). The CRM has exactly six roles: Receptionist, Sales Manager, Site Head, Admin, HR and Sourcing Manager.
   - **A. General follow-up API** (`GET /api/followups`, `GET /api/leads/[id]/follow-ups`). Fixed in 0a-1A.
     - Admin and Site Head read the whole organization.
     - A Sales Manager reads the leads `canEditLead` allows.
     - HR and Sourcing Managers are refused.
     - Receptionist organization-wide is the working default and **needs your explicit approval** (D12).
   - **B. Sourcing Manager CP overview** (`GET /api/channel-partners/[id]/overview`). **Preserved**: it is how Sourcing Managers see follow-up history today, in the Follow-ups tab and CP Chat. 0a-1B keeps its entry rule and its response fields, and adds a per-lead effective-owner filter and the projection. A Sourcing Manager who owns a lead but not its partner reads that lead through a new per-lead history path in the CP enquiry drawer (section 11.10, D26).
   - **C. Shared timeline UI.** One component mounted in Lead Details (staff), the Sourcing Manager's CP enquiry drawer and Sourcing Manager CP Chat. The Follow-ups tab moves onto it. Phases 1–2. The server sends each audience its own projection; the browser never fetches unrestricted data to filter it.

   Sourcing Managers have no Lead Details: middleware confines them to `/dashboard/sourcing` (`src/middleware.ts:160`). Their access to B or C is never a reason to open A to them.

   **Exactly six roles, enforced at the API** (section 11.11). Today any role string passes routes that call only `requireSession`, and middleware does not role-check `/api/*`. Each route this plan touches gets a central six-role gate in the step that touches it. Legacy values (senior sales manager, caller, telecaller, closing manager, channel partner manager, super admin) get 403.
5. **Fix before merging (Phase 0a, approvable step by step: 0a-1A reads and leaks, 0a-1B the Sourcing Manager overview and CP Feedback rule, 0a-2 writes):**
   - Any signed-in role, Sourcing Managers included, can read every follow-up in the organization. That data includes loan financials and raw customer phone numbers.
   - Reminder events broadcast customer phone numbers organization-wide.
   - The CP overview returns unmasked phone numbers and, to a partner-level Sourcing Manager, every lead of the partner with unfiltered follow-up text.
   - The overview's staff branch gives a Sales Manager every follow-up of every partner lead, which would undo the 0a-1A narrowing (D28).
   - `cp-enquiries` returns the customer's phone, email, address, occupation and employer unmasked to Sourcing Managers.
   - Attachments and authorship are unchecked.
6. **One urgent bug outside this scope:** every Channel Partner edit and reassignment failed in the uncommitted code (`src/app/api/channel-partners/[id]/route.ts:291`, N1). **Ran** on a disposable local database: 4 of 12 cases failed with `operator does not exist: uuid = integer`. After the one-line fix all 12 pass. It was a separate change, not part of the merge, and is committed as `2a9ebd4` (not pushed).
7. **Database changes:** none needed for Phases 0–2. Later phases propose:
   - applying the existing 12-09 migration
   - an optional report link on `follow_ups`
   - a `client_message_id` idempotency key on CP Feedback

   Every one of these needs approval.

---

## 2. Product requirement and confirmed decisions

### 2.1 The requirement

- Remove the separate CP Feedback button from Lead Details.
- Put Follow-up and CP Feedback in one Interaction panel.
- Let the relevant Sourcing Manager see the lead's follow-up history. **This is a hard business rule, not an option.**
- Keep CP Feedback's messaging: threads, replies, quoting, reactions, editing, read state and unread badges.
- Bring reminders, calls, attachments and Site Visit Reports into the timeline.
- Keep the Sourcing Manager's existing CP Chat, and keep `GET /api/channel-partners/[id]/overview` working and backward compatible (correction of 2026-12-08).
- Lose no history and break no dependent feature.

### 2.2 Decisions: confirmed, recommended, needing approval

Three separate lists. **Only the first is decided.** Sources:
- **IDE prompt:** your "IDE prompt: Unified Lead Interaction implementation", 2026-12-08, section 1 "Confirmed business rules".
- **Correction:** your "Important Architecture Correction", 2026-12-08.
- **Answers:** your answers to my three questions, 2026-12-08.
- **Review:** your "Final Architecture Review", 2026-12-08.

#### Confirmed by you

| Topic | Decision | Source |
|---|---|---|
| CRM roles | Exactly six: Receptionist, Sales Manager, Site Head, Admin, HR, Sourcing Manager. Unsupported legacy role values must not reach protected APIs. No new role is created (D8) | Correction; Review |
| Sourcing Manager rule | **Effective owner** `COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)` in the same organization, applied per lead: lead-level first, partner-level as fallback. It governs follow-up records, unread counts, attachments and notifications | IDE prompt; Correction |
| 5 mismatched test leads | The lead-level Sourcing Manager wins. No automatic data correction; a read-only listing for your review (D13) | IDE prompt |
| Visibility | The effective Sourcing Manager sees the generic follow-up history of their own leads, including ordinary notes not written through CP Feedback. Per lead only; never every lead under a partner | IDE prompt; Correction |
| Privacy projection | • Loan notes: status summary only (D4).<br>• Calls: no raw customer phone, no recording key.<br>• Report fields: the existing financial restrictions stay (D2).<br>• Attachments: only when the parent activity and the attachment both pass authorization.<br>• `internal_message`, `sm_reply`: excluded unless separately approved (D7).<br>• Reminders: next date and type only; Sourcing Managers cannot write reminders. | Correction |
| CP overview (B) | Not removed, disabled or replaced. Existing consumers keep working; response fields stay backward compatible | Correction |
| Overview entry | Partner-level entry, with a per-lead effective-owner filter inside (D22) | Answers |
| Gated steps | 0a-1A, 0a-1B, 0a-2 and 0b each wait for your approval. The overview's Sourcing Manager work is its own step, 0a-1B | IDE prompt; Answers |
| CP Feedback rule switch | From "either" to the effective owner, in the same step as the overview (D23) | Answers |
| General follow-up API (A) | Admin and Site Head organization-wide; Sales Manager `canEditLead`; HR 403; Sourcing Manager 403. Kept separate from B and C. **The Receptionist row is not in this list** (see below) | Correction |
| Shared timeline (C) | One component in Lead Details, the Sourcing Manager's CP enquiry drawer and Sourcing Manager CP Chat. The Follow-ups tab is refactored onto it. The server returns the audience's projection; the browser never filters | Correction |
| Sourcing Manager writes | Replies to shared threads only. No follow-up notes, no reminders, no new threads | IDE prompt |
| Composer | • Sales Manager: Option A. On leads with an effective Sourcing Manager and a partner, the main box is locked to the Sourcing Manager: blue, labelled "Sending to Sourcing Manager: [name]", it saves a CP Feedback thread. A neutral "Add customer note" action saves a follow-up.<br>• Admin and Site Head: a toggle, default OFF, reset to OFF after every send (D21).<br>• Receptionists cannot start threads.<br>• Blue always has a text label.<br>• A reply inside a thread goes to that thread. | IDE prompt |
| Notifications | The effective Sourcing Manager only, never both. `notifyThread` skips inactive users | IDE prompt |
| Feature flag | An environment kill switch, default OFF, plus an optional per-organization setting. Flag OFF renders today's UI exactly | IDE prompt |
| CP Feedback idempotency | A nullable `client_message_id` with partial unique indexes, in Phase 4, after your migration approval (D16) | IDE prompt |

#### Recommended implementation choices (mine, not confirmed)

Each takes effect only at the gate of its step, and you can overrule it there.

| Choice | Section |
|---|---|
| One module for the rule (`sourcingOwnership.ts`) and one pure projection module (`sourcingProjection.ts`), shared by B, the history path and C | 9.2 |
| The projection works on an allow-list and fails safe: a forged prefix can only cause over-redaction | 11.9 |
| A central six-role gate (`src/lib/crmRoles.ts`) in front of every route this plan touches | 11.11 |
| Sync by per-source manifest reconciliation, not page-1 refresh (D33) | 10.1 |
| Overview booking rows kept as they are: they carry no amount (**Code** `overview/route.ts:148-152`). `expected_disbursement_date` stays because CP Chat reads it | 11.9 |
| The per-lead history path is a new read route under `cp-enquiries`, not a lead-scoped mode of the overview (D26) | 11.10 |

#### Needs your approval

The full list, with what each answer changes, is in section 20.3: D1, D3, D5, D6, D9–D12, D14, D15, D17–D19, D24–D33.

Three items your earlier messages stated, which your review asks not to label as confirmed without explicit approval:
- **D3, the exact first-2 + last-4 phone mask.** Your IDE prompt lists it among confirmed rules.
- **D12, Receptionist organization-wide read.** Your correction's table says "for now".
- **D5, staff seeing every open reminder on a lead.** A default in your IDE prompt.

Until you confirm them they stay under "needs approval". The same goes for D19 (slim payload), which your IDE prompt sets as a default to use until you answer.

### 2.3 Conflicts between the confirmed rule and the code

These were found by checking the rule against the code. Each needs a decision (section 20). None is resolved silently.

| # | Conflict | Evidence | Proposal |
|---|---|---|---|
| C1 | The toggle would show on leads that CP Feedback cannot store. `cp_feedback.channel_partner_id` is NOT NULL, has a foreign key and is validated by a trigger, and `POST /api/cp-feedback` returns 422 when the lead has no CP. An effective Sourcing Manager can exist without a CP: 3 non-CP leads in test have a lead-level Sourcing Manager, and 96 CP-source leads have no partner linked. | Code: `src/lib/cpFeedbackSync.ts:186`. Test DB: counts. | Show the toggle only when the lead has an effective Sourcing Manager **and** a `channel_partner_id`. Elsewhere the Sourcing Manager still reads follow-ups. A schema change to allow CP-less threads is **not** proposed. |
| C2 | "No redactions" changes two field-level restrictions that exist today. (a) The Site Visit Report's financial profile and own contribution are denied to Sourcing Managers: `canSeeFinancials`, and the "cp" audience card. (b) Phone numbers follow each organization's phone policy. In test, `LEAD_PHONE` is off for Sourcing Managers in 1 of 3 organizations. | Code: `src/lib/siteVisitInsightsDb.ts:84`, `src/lib/siteVisitReportView.ts`, `src/lib/phoneAccess.ts:209-290`. Test DB: `phone_number_access_policies` aggregate. | **(a) Resolved by the correction (confirmed):** report cards use the existing `cp` audience, so no financial profile and no own contribution (D2 = no). The same facts also sit in legacy notes and in `cp-enquiries` fields; section 11.9 lists where the restriction is enforced and where it is only best effort.<br>**(b) Needs your approval (D3):**<br>• option (a): the organization's policy through `resolvePhone`;<br>• option (c): a fixed first-2 + last-4 mask whatever the policy.<br>Staff keep the organization's policy, and partner phones stay on the policy (`CP_ENQUIRY`), either way. |
| C3 | Reminder visibility would be lopsided. The Sourcing Manager would see the next date and type of every open reminder on the lead, while non-admin staff see only their own reminders. | Code: `src/app/api/reminders/route.ts:204-217` | D5, **needs your approval** (your IDE prompt's default: yes, staff with lead access see all open reminders on the lead, read-only). |
| C4 | The sourcing dashboard lists CP-source leads only. A Sourcing Manager who is the effective owner of a non-CP lead has nowhere to open it. | Code: `src/app/api/cp-enquiries/route.ts:321-331`, `cp-enquiries/[id]/route.ts:97-100` | D6, **needs your approval** (your IDE prompt's default: yes). The concrete entry point is in section 11.10. |
| C7 | The lead-level owner of a lead whose partner belongs to another Sourcing Manager has no follow-up history anywhere: the overview's partner-level entry refuses them. | Code: `overview/route.ts:86-95`; section 11.10 | D26, **needs your approval**: a per-lead history route in the drawer, in 0a-1B. |
| C8 | The overview's staff branch returns every follow-up of every partner lead to a Sales Manager, which would undo the 0a-1A narrowing of A. | Code: `overview/route.ts:86-95` narrows only the Sourcing Manager | D28, **needs your approval**: limit `followUps` and `siteVisits` to `canEditLead` leads for Sales Managers. |
| C5 | "Lead-level wins" already decides access for the 5 mismatched leads. The data review only checks that each lead-level stamp is correct. | Test DB: 5 rows | No automatic data change. |
| C6 | The 0a-1A fix to `GET /api/followups` must not take follow-up history away from Sourcing Managers. | Design; correction of 2026-12-08 | **Resolved: three separate surfaces** (section 11.8).<br>• A, the general API, refuses Sourcing Managers (0a-1A).<br>• They read through B, the preserved CP overview, from 0a-1B.<br>• Later they also read through C: the interactions route behind the shared timeline, from Phase 1.<br>B and C use one projection module. Access to B or C never widens A. |

---

## 3. Existing architecture summary

| | Follow-up | CP Feedback |
|---|---|---|
| Tables | `follow_ups`, `follow_up_attachments`, `lead_reminders`, `organization_followup_deletion_permissions` | `cp_feedback`, `cp_feedback_replies`, `cp_feedback_reactions`, `cp_feedback_reads` |
| Shape | Flat append-only log, plus a separate reminder state machine | Threads with replies, quotes, reactions and per-user read markers |
| Ids | integer | uuid |
| Delete | Follow-ups: hard delete. Reminders: soft delete. | Soft delete |
| Writers | 17 server files (section 7) | 1 service (`src/lib/cpFeedbackSync.ts`) plus the report hook (`src/lib/cpFeedbackReport.ts`, uncommitted) |
| Access | Mostly "any signed-in user in the organization" | Per-thread rule (`canReadThread`) |
| Sync | Supabase broadcast on `org:<id>` plus a 4 s per-lead poll | Delta polling every 2 s, backing off to 30 s, with a full refresh every 5 min |
| UI | `LeadFollowUpPanel` inside `LeadDetailsPanel` (admin, sales and receptionist dashboards) | `LeadCpFeedbackPanel` (Lead Details), `CpChatPanel` Feedback tab (sourcing dashboard) |

No foreign key or code path links the two systems. The one exception is the uncommitted Site Visit Report integration, which writes to both.

**Current Follow-up architecture:**

```mermaid
flowchart LR
  subgraph EXISTING_FOLLOWUP["Existing: Follow-up"]
    D["Admin / Sales / Receptionist dashboards<br/>page-level followUps state"] --> LP["LeadFollowUpPanel"]
    LP -->|"POST /api/followups"| FR["followups route"]
    FR --> FU[("follow_ups")]
    FR --> OB[("deal_stage_outbox")]
    FR -->|"broadcastToOrg followup.created"| RT["Supabase org channel"]
    FR -->|"FCM to assignee resolved by name"| P1["Push"]
    LP -->|"files"| AT[("follow_up_attachments + R2")]
    D --> RM["ReminderModal"] -->|"POST /api/reminders"| LR[("lead_reminders")]
    RM -.->|"system note"| FU
    CRON["Vercel cron every minute"] --> PR["reminder.service"] --> LR
    PR -.->|"due note"| FU
    PR -->|"broadcastToOrg reminder.due + FCM"| RT
    SYS["loan, calls, visits, lifecycle, WhatsApp, import, reports"] --> FU
    FU --> RD["dashboards, feed, analytics, AI, v1 API, CP overview"]
    D -->|"poll GET /api/followups?lead_id every 4 s"| FR
  end
```

**Current CP Feedback architecture:**

```mermaid
flowchart LR
  subgraph EXISTING_CPF["Existing: CP Feedback"]
    U["Admin / Site Head / Sales Manager"] --> LCP["LeadCpFeedbackPanel"] --> TH["CpFeedbackThread + useCpFeedback"]
    TH -->|"POST /api/cp-feedback"| SYNC["cpFeedbackSync.createFeedback"]
    SYNC --> CF[("cp_feedback")]
    SYNC --> N["notifyThread: author, partner SM, lead SM, repliers"]
    N -->|"FCM"| SM["Sourcing Manager"]
    SM --> CHAT["CpChatPanel Feedback tab"] --> TH2["CpFeedbackThread scope cpId"]
    TH2 -->|"GET /api/channel-partners/id/feedback?since"| SYNC2["handleFeedbackGet"]
    SYNC2 --> CF
    TH2 -->|"POST replies"| RP[("cp_feedback_replies")]
    TH -->|"POST read"| RD[("cp_feedback_reads")]
    REP["saveReport, uncommitted"] -.->|"report message, needs 12-09"| CF
  end
```

---

## 4. Complete CP Feedback API inventory

All eight route files were read (**Code**). Every CP Feedback route except the read-only overview goes through `gateViewer()` in `src/lib/cpFeedback.ts`. That helper does three things:
- calls `requireRoles(USE_ROLES)`, which also runs the deactivation and revocation check;
- requires a numeric user id;
- requires an organization.

`USE_ROLES` = admin, site head, sales manager, senior sales manager, sourcing manager. `CREATE_ROLES` = the same list without the sourcing manager.

Anything the viewer may not read answers **404, never 403**, so ids cannot be probed (`cp-feedback/[id]/route.ts:7`).

### 4.1 Contract

| ID | Method and route | Purpose | Callers | Input and validation | Response and codes | Tables |
|---|---|---|---|---|---|---|
| CF1 | `GET` `POST` `/api/cp-feedback` | List the threads of exactly one scope; create a thread | `useCpFeedback.ts` (lead scope, from `LeadCpFeedbackPanel`) | GET: exactly one of `cpId` or `leadId`; `limit` ≤ 50; `cursor` (base64url `{t,id}`) or `since` (ISO); a bad cursor or `since` returns 422. POST: `{ leadId, cpId?, comment }`, checked by `validateComment`. | `{ success, data }`; 401/403 from the gate; 404 when out of scope; 422 on validation or when the lead has no CP (`cpFeedbackSync.ts:186`); 503 for setup-pending or database errors | `cp_feedback` (write); reads `walkin_enquiries`, `channel_partners`, `users`; `assembleEntries` reads replies, reactions, reads and report cards |
| CF2 | `GET` `PATCH` `DELETE` `/api/cp-feedback/[id]` | One thread; the author edits it; the author or an admin deletes it | `useCpFeedback.ts` | PATCH `{ comment }`. A non-author gets 403. A deleted thread gets 409. A Site Visit Report message gets 409 (`[id]/route.ts:56`). | `{ success, data: entry }`; 404 when not readable | `cp_feedback` (UPDATE `comment`, `edited_at`; soft delete) |
| CF3 | `POST` `/api/cp-feedback/[id]/replies` | Reply, optionally quoting an earlier reply in the same thread | `useCpFeedback.ts` | `{ comment, quotedReplyId? }`. The quoted reply must be in the same thread (otherwise 422). A deleted thread gets 409. | `{ success, data: entry }` | `cp_feedback_replies` (INSERT). A trigger bumps `cp_feedback.last_activity_at` (`2026-12-06_cp_feedback_activity.sql:71`). |
| CF4 | `PATCH` `DELETE` `/api/cp-feedback/[id]/replies/[replyId]` | The author edits a reply; the author or an admin deletes it | `useCpFeedback.ts` | `{ comment }` | `{ success, data }` | `cp_feedback_replies` (soft delete) |
| CF5 | `PUT` `/api/cp-feedback/[id]/reactions` | Thumbs up or down on the thread or on one reply; `null` removes it | `useCpFeedback.ts` | `{ replyId?: uuid, reaction: "up" \| "down" \| null }`; anything else gets 422 | `{ success, data: entry }` | `cp_feedback_reactions` (upsert, one per user per message) |
| CF6 | `POST` `/api/cp-feedback/read` | Mark threads read | `useCpFeedback.ts` | Up to 100 uuids | `{ success }` | `cp_feedback_reads` (upsert with `GREATEST`) |
| CF7 | `GET` `/api/cp-feedback/unread` | Unread count for the badge | `useCpFeedback.ts` (every 30 s) | none | `{ success, data }` | `cp_feedback`, `cp_feedback_reads`, `cp_feedback_replies` |
| CF8 | `GET` `POST` `DELETE` `/api/channel-partners/[id]/feedback` | The partner-scoped list for the sourcing dashboard's CP Chat | `CpChatPanel` Feedback tab, via `CpFeedbackThread` with `scope=cpId` | GET is the same as CF1 with `cpId` fixed. **POST has no caller in the repository**: the client creates threads through CF1. DELETE goes to `deleteFeedback`. | as CF1 | as CF1 |

### 4.2 Behaviour

| ID | Auth | Tenant | Lead and Sourcing Manager access | Pagination and sync | Push | Realtime | Transaction | Errors | Idempotency | Tests | Risk if the merge breaks it |
|---|---|---|---|---|---|---|---|---|---|---|---|
| CF1 | GET: `USE_ROLES`. POST: `CREATE_ROLES`, so a Sourcing Manager **cannot** create threads. | `organization_id` from the session | `checkScope`: for `cpId`, a Sourcing Manager must be the partner's Sourcing Manager or own an enquiry-level lead. Then `readableThreadSql` per thread: org-wide role, author, Sourcing Manager under **either** rule, or `canEditLead`. | Keyset `(created_at, id)` DESC. Delta: `last_activity_at > since − 5 s`, at most 100 rows (`cpFeedbackSync.ts`). | `notifyThread` sends FCM to the author, the partner's Sourcing Manager, the lead's Sourcing Manager and repliers, minus the actor, each filtered by `canReadThread`. **Inactive users are not filtered** (N12). | None. The client polls through `useDeltaPolling`: 2 s, backing off to 30 s, full refresh every 5 min. | One INSERT, then notify (no explicit transaction) | `errorResponse`: 42P01/42703 → 503; 23514 → 422; database errors → 503 | **None.** The client keeps a `tempId` only, so a retry can create a duplicate (N8). | `cpFeedback.integration` (25), `cpFeedback.unit` (9), `CpFeedbackThread.test` (10) | **High.** Toggle ON posts here. |
| CF2 | `USE_ROLES`; edit by author only; delete by author or admin | session org | `loadReadableThread` (same rule as CF1) | n/a | none | none | single statement | as CF1 | n/a (edit is naturally idempotent) | `cpFeedback.integration` | Medium: thread card actions |
| CF3 | `USE_ROLES`, so a **Sourcing Manager can reply** | session org | `loadReadableThread` | The thread's `last_activity_at` moves, so the delta picks it up | `notifyThread` (`kind: cp_feedback_reply`) | none | INSERT, then notify | as CF1 | **None** (N8) | `cpFeedback.integration` | **High.** This is the Sourcing Manager's only write. |
| CF4 | `USE_ROLES`; author edits; author or admin deletes | session org | `loadReadableThread` | trigger | none | none | single statement | as CF1 | n/a | `cpFeedback.integration` | Medium |
| CF5 | `USE_ROLES` (anyone who may read the thread) | session org | `loadReadableThread` | trigger | none | none | upsert | as CF1 | Naturally idempotent | `cpFeedback.integration` | Low |
| CF6 | `USE_ROLES` | session org | Only threads the viewer may read are marked | n/a | none | none | upsert | as CF1 | `GREATEST` makes it idempotent | `cpFeedback.integration` | Medium: badge accuracy |
| CF7 | `USE_ROLES` | session org | Counts threads where the viewer is a **participant** (author, partner Sourcing Manager, lead Sourcing Manager, replier). This is narrower than read access. | 30 s poll | none | none | read | as CF1 | n/a | `cpFeedback.integration` | **High.** The badge moves into the merged panel. The participant rule changes under the effective-owner decision. |
| CF8 | `USE_ROLES` (POST: `CREATE_ROLES`) | session org | `checkScope` with `cpId` | as CF1 | as CF1 | as CF1 | as CF1 | as CF1 | none | `cpFeedback.integration` | **High.** This is the Sourcing Manager's existing CP Chat, and it must keep working unchanged. |

The architecture rule that `src/lib/cpFeedback*` never reads `follow_ups`, `site_visits`, `lead_reminders`, `cp_chat_messages` or `cp_visits` is enforced by a unit test that greps the source (`cpFeedback.unit`). The merge must keep it: the timeline imports CP Feedback, never the reverse.

---

## 5. Complete Follow-up API inventory

Every route below calls `requireSession()` (deactivation and revocation checked), except where noted. `requireSession` reads the role and organization from the signed cookie (`src/lib/serverAuth.ts`). All entries are **Code** unless labelled otherwise.

### 5.1 Contract

| ID | Method and route | Purpose | Callers | Input and validation | Response and codes | Tables |
|---|---|---|---|---|---|---|
| FU1 | `GET` `/api/followups` (`route.ts:297`) | List follow-ups | Whole organization: `dashboard/page.tsx:355`, `receptionist/page.tsx:1449`, `employees/page.tsx:556`, `RevenueIntelligenceView.tsx:65`. `?assignedToMe=1`: `sales/page.tsx:395`. `?lead_id=`: `followUpSync.ts:220` (every 4 s). | `lead_id`, `assignedToMe`; nothing else | gzip JSON through `jsonCompressed`; DTO uses string `_id` and `leadId` | `follow_ups` (read) |
| FU2 | `POST` `/api/followups` (`route.ts:352`) | Add a note, a receptionist `internal_message` or a Sales Manager `sm_reply` | 12+ call sites: `dashboard/page.tsx` (4048, 4176, 5400, 5434, 6508, 6543, 8563, 8603), `receptionist/page.tsx` (2327, 2417, 6056, 6082), `sales/page.tsx` (2034, 2169, 3778, 3805), `SiteVisitOverview.tsx:179`, `BookingFormModal.tsx:1374`, `LeadPersonalInfo.tsx:104` | Only `message == null` is rejected, so **an empty string is accepted** (N7). The author is `salesManagerName \|\| createdBy \|\| "sales"` **from the body** (S3). `internal_message`: receptionist only, ≤ 500 characters. `sm_reply`: sales manager or admin, and the parent must be addressed to the caller. Uncommitted: `looksLikeReservedSalesNote` rejects notes that imitate a report. | `{ success, data }`; 400/403 | `follow_ups` (INSERT), `deal_stage_outbox` (`follow_up_created`) |
| FU3 | `DELETE` `/api/followups/[id]` | Delete a follow-up and its attachments | `dashboard/page.tsx` (3697, 4991, 6135), `sales/page.tsx:1439` | `canDeleteFollowUp(org, role)` (per-organization role setting) | 200 / 403 / 404 | **R2 objects first**, then one transaction deletes `follow_up_attachments` and `follow_ups`; `audit_logs` |
| FU4 | `POST` `/api/followups/attachments` | Upload files to a follow-up | `FollowUpAttachments.tsx`, `useFollowUpAttachments.ts:64` | multipart | `{ success, data }` | **R2 upload first**, then one INSERT per file into `follow_up_attachments` (**no transaction**) |
| FU5 | `GET` `DELETE` `/api/followups/attachments/[id]` | GET: presigned R2 URL (300 s). DELETE: remove the file. | `FollowUpAttachments.tsx` | path id (integer) | GET: `{ url }`. DELETE: uploader or admin only. | `follow_up_attachments`; DELETE removes the **R2 object first**, then the row |
| FU6 | `POST` `/api/followups/attachments/by-follow-ups` | Attachment metadata for a list of follow-ups | `useFollowUpAttachments.ts` | ≤ 500 follow-up ids | `{ success, data: attachment[] }` (a flat list; the client groups it) | `follow_up_attachments` |
| FU7 | `PATCH` `/api/followups/read` | Mark your own `internal_message` rows read | `dashboard/page.tsx` (4167, 5128, 6282), `sales/page.tsx:1673` | ids | returns `err.message` on failure | `follow_ups` (UPDATE read columns) |
| FU8 | `GET` `/api/followups/unread-count` | Unread internal messages | **No caller in `src/`** (N9) | none | returns `err.message` on failure | `follow_ups` |
| FU9 | `GET` `POST` `/api/leads/[id]/follow-ups` | Legacy per-lead variant | **No caller in `src/`** (N9) | GET **ignores `[id]`** and returns the whole organization (`SELECT *`). POST takes `leadId` from the body, rejects an empty message, author from the body. | GET leaks `error.message` | `follow_ups` (no outbox, no broadcast, no idempotency) |
| FU10 | `GET` `/api/v1/followups` | Public API for integrations | External API-key holders; documented on `settings/developer-api` | `withApiKey(..., "followups:read")`; `leadId` required; `limit`/`offset` | raw columns, including `message`; excludes addressed messages | `follow_ups` |
| FU11 | `GET` `POST` `/api/settings/followup-deletion-permissions` | Which roles may delete follow-ups | `settings/workspace/page.tsx`, `useFollowUpDeletionPermission.ts` | POST: `requireRoles(["admin"])` | `{ data }` | `organization_followup_deletion_permissions` |
| FU12 | `GET` `/api/channel-partners/[id]/overview` | Partner profile with all of its enquiries, visit notes and follow-ups. **Preserved** (section 11.7). 0a-1B adds the Sourcing Manager per-lead filter and projection. Every response field is kept; two fields are added. | `AssignedChannelPartnersView.tsx:139` (Follow-ups tab at 272/805), `CpChatPanel.tsx:834` | integer partner id | Leaks `err.message`. Returns `w.phone`, `w.alt_phone`, `w.email`, `cp.phone`, **without `resolvePhone`** (N3). Visit notes and follow-ups capped at 100 each. | `channel_partners`, `walkin_enquiries`, `site_visits`, `follow_ups` |
| RM1 | `GET` `POST` `/api/reminders` | List reminders; create one | `ReminderModal.tsx` (466, 502, 523), `useOverdueReminders.ts` (29, 46), `dashboard/page.tsx` (4062, 5414, 6522), `receptionist/page.tsx:2399`, `sales/page.tsx:2194` | POST: due time in the future and within 90 days; note cut to 500 characters; type defaults to `follow_up`; always assigned to the caller | GET: `leadPhone` **unmasked** (S5). Admin, site head and super admin see every reminder; others see their own. | `lead_reminders`, plus a `follow_ups` note "🔔 Follow-up reminder set for …" |
| RM2 | `PATCH` `DELETE` `/api/reminders/[id]` | Complete, cancel, reschedule; soft delete | `ReminderModal.tsx`, `ReminderDuePopup`, `useOverdueReminders.ts` | Owner or admin; reschedule by owner only; 409 on a finished reminder | `{ success, data }` | `lead_reminders` (`UPDATE … WHERE status IN ('pending','notified')`), plus a `follow_ups` note |
| RM3 | `GET` `POST` `/api/reminders/process` | Fire due reminders | Vercel cron; `x-reminder-token`; admin session (POST only) | cron secret or token | counts | `lead_reminders`, `follow_ups` (due note, no `created_by_id`) |

FU12 uses `getServerSession()` (`overview/route.ts:37`), which verifies the cookie signature but not deactivation or revocation. Only `requireSession` does that (`serverAuth.ts`). A deactivated user can therefore read this endpoint until the cookie expires. **Code.**

### 5.2 Behaviour

| ID | Auth | Tenant | Lead and Sourcing Manager access | Pagination and sync | Push | Realtime | Transaction | Errors | Idempotency | Tests | Risk if the merge breaks it |
|---|---|---|---|---|---|---|---|---|---|---|---|
| FU1 | Any signed-in role, **Sourcing Manager and HR included** (N5) | session org | **None**: the whole organization, or any `lead_id` | None; the whole list in one response | none | Clients merge `followup.created` events from `org:<id>`. Per-lead poll every 4 s. | read | generic | n/a | **None** (N17) | **Critical.** Four dashboards build their lead tables from it, and some parse its text. |
| FU2 | Any signed-in role; extra checks for the two special types | session org | **None**: `lead_id` is not checked against the caller's leads (S2) | n/a | FCM to the lead's assignee, **resolved by name** (`pushFollowUp`) | `broadcastToOrg followup.created`; `broadcastFollowUp` is a **no-op** still called | INSERT + outbox in one transaction | generic | `ON CONFLICT (organization_id, client_message_id) WHERE client_message_id IS NOT NULL DO UPDATE` returns the existing row. Only `dashboard/page.tsx` and `sales/page.tsx` send `clientMessageId`. A retry still **re-pushes**, because the push id contains `Date.now()` (`feedPushHandler.ts:72`, N8). | Only `siteVisitReports.integration` (reserved headings) | **Critical.** Toggle OFF posts here. |
| FU3 | Role allowed by the organization's deletion setting | session org | **None** (no lead check) | n/a | none | `followup.deleted` on the org channel | R2 first, then the transaction. A crash in between leaves rows that point at deleted files. | generic | Deleting twice returns 404 | `followup-deletion-permissions` (47, lib) | Medium |
| FU4 | Any signed-in role | session org | **None** (S4) | n/a | none | none | **None**: R2 first, then per-file INSERT. A failure leaves orphan objects. | generic | **None** | `follow-up-attachments` (64, lib only) | Medium |
| FU5 | GET: any signed-in role, **by enumerable integer id** (S4). DELETE: uploader or admin. | session org | **None** | n/a | none | none | DELETE: R2 first, then the row. A failure leaves a row pointing at nothing. | generic | n/a | lib only | Medium |
| FU6 | Any signed-in role | session org | **None** | ≤ 500 ids | none | none | read | generic | n/a | lib only | Medium: the timeline needs attachments |
| FU7 | Any signed-in role; own rows only | session org | own rows | n/a | none | `broadcastFollowUp` no-op | single UPDATE | **leaks `err.message`** | yes | none | Low |
| FU8 | Any signed-in role | session org | own rows | n/a | none | none | read | **leaks `err.message`** | n/a | none | None (no caller) |
| FU9 | Any signed-in role | session org | **None** | none | none | none | single INSERT | **leaks `error.message`** | none | `siteVisitReports.integration` (reserved headings only) | None (no caller), but it is still reachable |
| FU10 | API key with `followups:read` | key's org | any lead in the organization | `limit`/`offset` | none | none | read | generic | n/a | none | Medium: external integrations depend on the shape |
| FU11 | GET: any role. POST: admin. | session org | n/a | n/a | none | none | upsert | generic | yes | `followup-deletion-permissions` | Low |
| FU12 | `getServerSession` plus `canViewPartners`. A Sourcing Manager is allowed only when `cp.assigned_sourcing_manager_id` is them, otherwise 404. This is the **partner-only** rule. | session org | All of the partner's enquiries, including those whose lead-level Sourcing Manager is someone else (N3) | Fixed caps of 100 | none | none | read | **leaks `err.message`** | n/a | none | **High.** The Sourcing Manager's Follow-ups tab and CP Chat read it today. It is preserved; a 0a-1B contract test pins every field either consumer reads. |
| RM1 | Any signed-in role | session org | GET: by role (see above). POST: **no lead check**. | GET: `page`/`limit` ≤ 200 | none | `broadcastReminderCreated` on the **org** channel, **including `leadPhone`** (S5) | Reminder + note in one transaction. **No try/catch.** | Unhandled errors become a generic 500 | **None** | `reminder-atomic` (16), `reminder-get-auth` (8), `reminder-phase1` (22) | High |
| RM2 | Owner or admin | session org | through the reminder | n/a | none | `reminder.updated` on the org channel, with the phone | Transaction: guarded UPDATE + note | 409 on a finished reminder | The status guard makes a repeat a 409 | `reminder-delete` (21), `reminder-atomic` | High |
| RM3 | Cron secret, token or admin session | all orgs | n/a | Batch | FCM to the assignee | `reminder.due` on the **org** channel, with the phone. Every client in the organization raises the popup (**F1**: `dashboard/page.tsx:602`, `sales/page.tsx:559` do not filter by assignee). | The `SELECT … FOR UPDATE SKIP LOCKED` runs **outside** a transaction, so the lock is released at once (**F5**). Broadcast and external dispatch run **inside** the per-row transaction (**F4**). | per row | Guarded by status | `reminder-phase1` | High |

### 5.3 Indirect writers and readers of `follow_ups`

`follow_ups` is written and read far beyond its own routes. All of these are found by `grep` (**Code**).

| Kind | Count | Files |
|---|---|---|
| INSERT | 17 | `call-sessions/[id]/complete`, `followups/route`, `leads/[id]/follow-ups`, `leads/lost`, `leads/restore`, `leads/transfer`, `loan`, `lost-lead`, `reminders/[id]`, `reminders`, `site-visits`, `lib/import/engine`, `lib/ingestion/bulkInsertLeads`, `lib/siteVisitInsightsDb`, `services/reminder.service`, Bolna webhook, `whatsapp-logs` |
| UPDATE | 3 | `call-recordings/[id]`, `followups/read`, `followups/route` |
| DELETE | 3 | `followups/[id]`, `lib/import/engine`, `lib/leadDeletion` |
| Other server readers | 13 | `ai-assistant/hydrate`, `channel-partners/[id]/chat` (deliberately reads only `followup_date`), `channel-partners/[id]/overview`, `followups/attachments` (existence check), `followups/unread-count`, `hr/analytics`, `leads/[id]/revisit-history`, `monitoring/daily-stats`, `monitoring/employee-performance`, `sm-ai-chat`, `v1/followups`, `admin-ai/services`, `lib/notifications/feed` |

Two writers put sensitive content into the free-text `message`:
- **Loan** (`loan/route.ts:163-193`): bank, amounts requested and approved, CIBIL, agent name and contact, employment type, monthly income, existing EMIs, PAN/Aadhaar/salary/bank/property document status, and notes. The author is taken from the body.
- **Calls** (`call-sessions/[id]/complete/route.ts:81-110`): a JSON message with `phone_number`, the recording key, size and type. It is also broadcast org-wide (around line 159).

Ten places parse the message text and would break if its format changed: `ai-assistant/llm.ts`, `revisit-history`, the `walkin_enquiries` route, `dashboard/page.tsx`, `receptionist/page.tsx`, `sales/page.tsx`, `LeadFollowUpPanel`, `apiResponse.ts`, `lib/notifications/feed`, `lib/siteVisitInsights`. **The merge must not change any message text.**

---

## 6. API contract comparison and capability matrix

### 6.1 Field-by-field contract

Column types come from `information_schema` on the test branch (**Test DB**). Production types are UNKNOWN; verify them with the same read-only query before Phase 1, because the local database has drifted before (memory: `local-db-timezone-masks-bugs`).

| Aspect | Follow-up | CP Feedback | Reminder | Site Visit Report | Unified DTO (proposed) |
|---|---|---|---|---|---|
| Primary key | `integer`; the list DTO sends it as string `_id` | `uuid` (threads and replies) | `integer` | `integer` | `sourceId: string`, `key = "<source>:<sourceId>"` |
| Lead id | `lead_id integer NOT NULL`; DTO `leadId` is a string | `lead_id integer NOT NULL`; the entry exposes `lead.id` as a number | `lead_id integer NOT NULL` | `lead_id integer NOT NULL` | `leadId: string` |
| Lead query parameter | `lead_id` | `leadId` or `cpId` | by caller | by lead | path `[id]` |
| Organization | `organization_id uuid`, **nullable** (0 nulls in test) | `uuid NOT NULL` | `uuid NOT NULL` | `uuid NOT NULL` | not exposed |
| Author | `created_by_id integer NULL` (FK, ON DELETE SET NULL; 31 test rows NULL), `created_by_name varchar NOT NULL`, `created_by_role text NULL` | `author_user_id integer NOT NULL`, `author_role` | `created_by_id NOT NULL`, `created_by_name`; owner `assigned_user_id NOT NULL` | `created_by_id NULL`, `created_by_name NOT NULL` | `author: { id: string \| null, name, role \| null }` |
| Kind | `follow_up_type text` (test: 1,378 `note`, 6 `call`; **0** `internal_message` or `sm_reply`) | thread, reply, report message (`site_visit_report_id`, after 12-09) | `reminder_type` | status `draft` or `submitted` | `kind` enum (section 10) |
| Addressing | `sent_to_role`, `sent_to_user_id`, `parent_follow_up_id` (0 rows use them in test) | thread participants | assignee | none | `addressedTo?` (subject to the open decision in section 20) |
| Created at | `timestamptz`, **nullable** (0 nulls in test) | `timestamptz NOT NULL` | `timestamptz NOT NULL`; due `remind_at timestamptz` | `created_at`, `submitted_at timestamptz`; `visit_date date` | `at: string` (UTC ISO, emitted by `isoSql`) |
| Edit | not editable through the API | `edited_at` (author) | reschedule | draft edits; a submitted report can be edited again, which adds a note each time (N19) | `editedAt?` |
| Delete | **hard** delete | **soft** (`deleted_at`) | **soft** (`deleted_at`, status `cancelled`) | none | `deleted: boolean` (tombstone for soft deletes; hard deletes disappear) |
| Read state | `read_at` (for addressed internal messages only) | `cp_feedback_reads` per user | n/a | n/a | `unread?: boolean` for threads only |
| Client idempotency | `client_message_id text` + partial unique `(organization_id, client_message_id)` | **none** (Phase 4 proposal) | none | 20 s double-submit guard | `clientMessageId?` echoed back |
| Pagination | none (whole list) | keyset cursor base64url `{t,id}`; `since` ISO | `page`/`limit` ≤ 200 | none | composite cursor (section 10) |
| Error shape | `{ success: false, message }`; some leak `err.message` | `{ success: false, message }` via `fail`; setup-pending 503 | `{ success: false, message }`, or an unhandled 500 (POST has no try/catch) | `{ success: false, message }` | `{ success: false, message }` plus per-source `status` |
| Attachments | `follow_up_attachments` (integer ids, `uploaded_by integer`, `r2_object_key`) | none | none | none | `attachments[]` on follow-up items only |

### 6.2 Capability matrix

| Capability | Follow-up today | CP Feedback today | Unified panel (proposed) |
|---|---|---|---|
| Free-text note | yes | yes (thread) | yes: toggle decides the store |
| Reply to a specific message | `sm_reply` (sales manager only, addressed parent) | yes, any reader, with quoting | thread replies only |
| Reactions | no | yes | threads only |
| Edit own message | no | yes | threads only (unchanged) |
| Delete | per-org role setting, hard | author or admin, soft | unchanged per source |
| Attachments | yes | no | follow-ups only (unchanged) |
| Read receipts and unread badge | internal messages only | yes | threads only |
| Notifications | FCM to the assignee by name; org broadcast | FCM to participants | the effective owner only, active users only, from 0a-1B |
| Reminders | separate API, plus a note | none | shown as reminder items. A Sourcing Manager sees only the next date and type, read-only. |
| Site Visit Report | a note per submit or edit | a report card message (after 12-09) | one card per report (section 15) |
| Sourcing Manager can read | **every row in the organization** through FU1 (unintended, N5), and every follow-up of their partners' leads through FU12 | threads under the either-rule | generic follow-ups of the effective owner's leads only, through the projection (section 11.9):<br>• the preserved CP overview, B, from 0a-1B;<br>• for a lead they own whose partner belongs to someone else, the per-lead history path in the CP enquiry drawer, from 0a-1B (D26);<br>• the timeline, C, from Phase 1.<br>Never through FU1, which refuses them in 0a-1A. Threads under the effective-owner rule from 0a-1B. |
| Sourcing Manager can write | technically yes through FU2 (no role check) | replies only | replies only (FU2's lead check refuses Sourcing Managers from 0a-2) |

---

## 7. Dependency and consumer inventory

### 7.1 Client consumers

"Phase" is the first phase that changes something this consumer depends on. Every regression test below is **proposed, not run**.

| # | Consumer | Uses | Phase | Regression test (proposed) |
|---|---|---|---|---|
| 1 | `src/app/dashboard/page.tsx` | FU1 (org list), FU2, FU3, FU7, RM1, `reminder.due` handler (602), `followup.created` merge | 0a-1A, 0a-2, 2, 4 | Lead table still builds from FU1 for admin, site head and sales; popup shows only own reminders; `followup.created` triggers a refetch of that lead |
| 2 | `src/app/dashboard/sales/page.tsx` | FU1 `assignedToMe`, FU2, FU3, FU7, RM1, handler (559) | 0a-1A, 0a-2, 2 | Same as 1 for the sales manager |
| 3 | `src/app/dashboard/receptionist/page.tsx` | FU1, FU2, RM1 | 0a-1A, 0a-2 | Under D12 (a), which needs approval, the receptionist still reads the whole organization; under D12 (b), only their leads. Writes within `canEditLead` (0a-2) |
| 4 | `src/app/dashboard/employees/page.tsx` | FU1 (org list) | 0a-1A | Admin still loads it (the page is admin-only in middleware) |
| 5 | `RevenueIntelligenceView.tsx` | FU1 (org list) | 0a-1A | Admin still loads it |
| 6 | `SiteVisitOverview.tsx` | FU2 | 0a-2 | Author comes from the session, text unchanged |
| 7 | `BookingFormModal.tsx` | FU2 | 0a-2 | Same |
| 8 | `LeadPersonalInfo.tsx` | FU2 | 0a-2 | Same |
| 9 | `src/lib/followUpSync.ts` | FU1 `?lead_id` every 4 s | 2 | Flag OFF: unchanged; flag ON: replaced by the timeline poller, no double polling |
| 10 | `LeadDetailsPanel.tsx` | host of `rightPanel` | 2 | Flag OFF: identical render; flag ON: one panel |
| 11 | `LeadDetailsHeader.tsx` | CP Feedback button (448, 518) | 2 | Button hidden only when the flag is ON |
| 12 | `LeadFollowUpPanel` | list + composer; parses notes | 2 | Flag OFF unchanged |
| 13 | `LeadCpFeedbackPanel` | CF1–CF7 | 2 | Not mounted when the flag is ON |
| 14 | `CpFeedbackThread` | thread UI | 2, 4 | Reused as the thread card; existing 10 tests keep passing |
| 15 | `ReportMessage` / `ReportCards` | report card | 3 | Existing 7 tests keep passing |
| 16 | `useCpFeedback.ts` | CF1–CF8 | 2, 4 | Optimistic send and retry; idempotency key in Phase 4 |
| 17 | `useDeltaPolling.ts` | polling engine | 2 | Back-off and stop-on-401/403/404 unchanged |
| 18 | `CpChatPanel.tsx` (sourcing page and staff dashboard) | CF8, FU12 (834): reads `partner`, `enquiries`, `bookings`; never `followUps` or `siteVisits` | 0a-1A, 0a-1B, 2 | Feedback tab unchanged. **Field-compatibility contract test** (0a-1B): every overview field it reads is still present. Enquiry phones masked: 2+4 for Sourcing Managers, policy for staff. Phase 2 mounts the timeline in CP Chat |
| 19 | `AssignedChannelPartnersView.tsx` | FU12 (139; Follow-ups tab 272/805) | 0a-1A, 0a-1B, 2 | Same contract test. The Follow-ups tab lists projected generic follow-ups of effectively owned leads only. Phase 2 renders the tab with the shared timeline and removes its browser phone mask |
| 20 | `ChannelPartnerEnquiriesTable` | Sourcing lead drawer (lines 1039–1193). It makes no API call and shows no history today | 0a-1B, 2 | 0a-1B:<br>• the customer fields it shows follow section 11.9 (D3, D30);<br>• if D26: a read-only History section from `GET /api/cp-enquiries/[id]/history`, and the lead's CP Feedback threads through CF1 `?leadId=`;<br>• if D6: non-CP leads open with a "No partner" badge.<br>Phase 2: the shared timeline replaces the History section, after line 1189 |
| 21 | `FollowUpAttachments.tsx` | FU4, FU5 | 0a-2 | Upload, download, delete still work for permitted users; refused for others |
| 22 | `useFollowUpAttachments.ts` | FU6 | 0a-2, 1 | Batch load still works |
| 23 | `useFollowUpDeletionPermission.ts` | FU11 | none | n/a |
| 24 | `ReminderModal.tsx` | RM1, RM2 | 0a-2, 3 | Create, complete, reschedule still work on own leads |
| 25 | `ReminderDuePopup` | RM3 events | 0a-1A | Pops for the assignee only |
| 26 | `useOverdueReminders.ts` | RM1 | 0a-1A | Same |
| 27 | `NotificationCenterView` | feed | 4 | Deep links open the right host |
| 28 | `FollowUpSiteVisitReports` | reports in follow-ups (uncommitted) | 3 | Replaced by the timeline card only when the flag is ON |
| 29 | `settings/workspace/page.tsx` | FU11 | none | n/a |
| 30 | `settings/developer-api/page.tsx` | FU10 documentation | none | n/a |
| 31 | `src/app/dashboard/sourcing/page.tsx` | sourcing host; "CP Linked with Leads" tab (`assigned-cps`, line 55) | 0a-1B, 2 | 0a-1B: if D6, the tab lists non-CP leads the Sourcing Manager owns, with a badge and a filter chip. Phase 2: hosts the Sourcing Manager timeline; middleware unchanged |

### 7.2 Server dependents

| Group | Files | Phase | Regression test (proposed) |
|---|---|---|---|
| `follow_ups` writers (section 5.3) | 17 | 0a-2 only, for FU2 and the loan and call authors | Characterization tests pin each message format before any change |
| `follow_ups` updaters and deleters | 3 + 3 | 0a-2 (FU3 order unchanged; attachment order N10) | Row-count assertions |
| Other `follow_ups` readers | 13 | 0a-1B for the overview only (projection; stored text unchanged); the rest none | Parser fixtures for the 10 text parsers |
| CP Feedback library and routes | `cpFeedback.ts`, `cpFeedbackSync.ts`, `cpFeedbackReport.ts`, 8 routes | 0a-1B (effective-owner rule, inactive users skipped), 4 (idempotency) | Existing 25 + 9 + 12 tests, plus the new rule cases |
| Sourcing CP routes | `channel-partners/[id]/overview`, `cp-enquiries` (list and `[id]`), `cp-enquiries/[id]/assignment-history` | 0a-1A (overview session, phones, error text), 0a-1B | Overview characterization first, run twice; field-compatibility contract test |
| Reminders | 3 routes, `reminder.service.ts`, `reminderEvents.ts` | 0a-1A (F1 channel), 3 | Existing 67 reminder tests, plus channel tests |
| Events and push | `followUpEvents.ts`, `feedPushHandler.ts`, `reminderPushHandler.ts`, `supabase/broadcast.ts` | 0a-1A, 4 | Push id stability; per-user channel |
| Access | `middleware.ts` (unchanged), `phoneAccess.ts`, `canEditLead`, new `sourcingOwnership.ts`, new `crmRoles.ts` | 0a-1A (`crmRoles.ts`), 0a-1B, 1 | Route matrix per role; the unsupported-role inputs of section 11.11 |
| Sourcing per-lead history | new `cp-enquiries/[id]/history` (D26) | 0a-1B | The owner table of section 11.10 |

**Totals:** 31 client consumers and about 52 server files, so **83 dependents** were inventoried. Of these, **27 client consumers and about 40 server files** change behaviour in some phase and need a regression test, so roughly **67 regression dependencies**. The rest only need the existing suites to stay green.

---

## 8. Database relationships and data integrity

All facts in this section are **Test DB** (read-only, `ep-soft-sea`). Production is UNKNOWN; verify with the same queries once a read-only production check is authorized.

### 8.1 Foreign keys

| Table | Key | Target | On delete | Consequence |
|---|---|---|---|---|
| `follow_ups` | `lead_id` | **no foreign key** | n/a | 88 follow-ups point at leads that no longer exist (orphans) |
| `follow_ups` | `created_by_id` | `users` | SET NULL | Author can vanish; `created_by_name` remains |
| `follow_ups` | `organization_id` | `organizations` | RESTRICT | |
| `follow_up_attachments` | `follow_up_id` | **no foreign key** | n/a | 2 attachment rows point at follow-ups that no longer exist |
| `lead_reminders` | `lead_id` | `walkin_enquiries` | NO ACTION | Blocks lead deletion while reminders exist |
| `lead_reminders` | `assigned_user_id` | `users` | **CASCADE** | Deleting a user deletes their reminders |
| `cp_feedback` | `lead_id`, `channel_partner_id`, `author_user_id` | `walkin_enquiries`, `channel_partners`, `users` | RESTRICT | Blocks lead, partner and user hard deletes (import rollback N11) |
| `cp_feedback_replies`, `_reactions`, `_reads` | `feedback_id` | `cp_feedback` | CASCADE | |
| `site_visit_reports` | `lead_id` | `walkin_enquiries` | **CASCADE** | Deleting a lead deletes its reports (memory: audit-retention review pending) |

### 8.2 Indexes that serve a per-lead timeline

| Source | Index | Covers |
|---|---|---|
| `follow_ups` | `idx_follow_ups_org_lead_created (organization_id, lead_id, created_at DESC)` | the per-lead page |
| `follow_ups` | `idx_follow_ups_lead_created_at` and `idx_follow_ups_lead_id_created_at` | a **duplicate pair**; dropping one is **not** proposed here |
| `follow_ups` | partial unique `(organization_id, client_message_id)` | idempotency |
| `lead_reminders` | `idx_lead_reminders_lead (organization_id, lead_id, status)` | per-lead reminders |
| `cp_feedback` | `idx_cp_feedback_org_lead_created`, `…_org_lead_activity` | per-lead threads and delta |
| `follow_up_attachments` | `idx_fua_org_follow_up` | attachments by follow-up |
| `site_visit_reports` | `idx_svr_org_lead (organization_id, lead_id, visit_date DESC, id DESC)` | per-lead reports |

No new index is needed for Phases 1–2 on test data. Production needs the same check.

### 8.3 Counts

| Measure | Test value |
|---|---|
| `follow_ups` rows | 1,384 (1,378 `note`, 6 `call`) |
| follow-ups per lead | p50 2, p95 6, p99 14, max 26 (602 leads) |
| identical `created_at` within a lead | 0 |
| follow-ups with no `created_by_id` | 31 |
| empty message | 1 |
| orphan follow-ups (lead missing) | 88 |
| `follow_up_attachments` | 3, of which 2 point at a missing follow-up |
| `lead_reminders` | 16: 5 pending (all more than 10 minutes overdue), 10 completed, 1 cancelled and deleted; 4 assigned to someone other than the lead owner (N20) |
| `cp_feedback` threads | 7 (3 soft-deleted); 2 replies |
| `site_visit_reports` | 1 submitted |
| CP-linked leads | 523: 490 stamped with a lead-level Sourcing Manager, 33 inheriting from the partner, 5 **mismatched** |
| CP-source leads with no partner | 96 |
| non-CP leads with a lead-level Sourcing Manager | 3 |
| effective Sourcing Manager inactive or wrong role | 0 |
| threads whose lead's partner has since changed | 0 |
| users by role | admin 7, hr 2, receptionist 9, sales manager 19, site head 6, sourcing manager 12, super admin 1, **senior sales manager 0** |

Why 5 pending reminders are overdue on test is UNKNOWN: whether any cron targets this branch was not checked. Verify in the Vercel project settings.

### 8.4 Integrity rules the timeline must respect

1. Orphans (follow-ups whose lead is gone, attachments whose follow-up is gone) are **excluded by the join** to the lead, not deleted. A cleanup migration is a separate, reviewed change.
2. Rows with a NULL author render as "Unknown author" and are never attributed to the current owner.
3. Tenant isolation: every source query filters `organization_id = $org` **and** joins the lead in the same organization.
4. Soft-deleted CP Feedback threads keep their tombstone, as `CpFeedbackThread` shows today. Hard-deleted follow-ups disappear at the next manifest check, on whatever page they were loaded (section 10.1).

---

## 9. Proposed unified architecture

### 9.1 Options considered

| Option | What it means | Verdict | Why |
|---|---|---|---|
| A. One table | Move everything into a new `lead_interactions` table, or into `follow_ups` | **Rejected** | CP Feedback requires a partner (C1). 33 server files and 10 text parsers read `follow_ups`. Hard vs soft delete and integer vs uuid ids differ. Your brief forbids a new table "merely because it appears architecturally cleaner". |
| B. Dual write | CP Feedback also writes a follow-up, or the reverse | **Rejected** | Makes one system depend on the other's tables, which your brief forbids. Two writes can disagree after a partial failure. |
| C1. Merge in the browser | The panel calls the existing list APIs and merges them | **Rejected** | Access and redaction would be decided by the client, and the browser must never fetch unrestricted data to filter it (correction of 2026-12-08). Doubles the polling. |
| **C2. Merge on the server at read time** | A new read-only route composes each source through its own module, under one access rule | **Recommended** | No data moves. Writes keep their APIs and side effects. The server decides the audience, and each source can fail on its own. |

### 9.2 Module boundaries

```
src/lib/crmRoles.ts            CRM_ROLES (the six) + requireCrmSession(allowed): the API role gate (0a-1A; section 11.11)
src/lib/sourcingOwnership.ts   EFFECTIVE_SM_SQL + isEffectiveOwner: the one effective-owner rule (0a-1B)
src/app/api/cp-enquiries/[id]/history/route.ts   per-lead projected history for the effective owner (0a-1B, D26; section 11.10)
src/lib/interactions/
  sourcingProjection.ts   pure, no DB: the Sourcing Manager projection (section 11.9); built in 0a-1B for the overview
  access.ts           resolveLeadAccess(viewer, leadId): audience, effective SM, canShareWithSm, write rights; uses sourcingOwnership.ts
  followUpSource.ts   per-lead keyset page of follow_ups, attachments joined with LATERAL; sourcing audience via sourcingProjection.ts
  reminderSource.ts   open reminders on the lead (scope per decision C3)
  cpThreadSource.ts   delegates to cpFeedbackSync.listPage / listDelta with the lead scope; no SQL of its own
  reportSource.ts     delegates to the siteVisitInsightsDb loaders and cpFeedbackReport.loadReportCards
  timeline.ts         merge, order, cursor, dedupe by key
  manifest.ts         per-source version tokens, window digests and id + version lists (section 10.1)
src/app/api/leads/[id]/interactions/route.ts   GET ?cursor= | ?since= | ?manifest= | ?ids= &limit=
```

Rules:
- **One direction only.** `interactions/*` may import `cpFeedbackSync` and the report loaders. `cpFeedback*` must never import `interactions/*`, and the existing grep test is extended to check this. `cpFeedback*` may import `sourcingOwnership.ts`, which reads no follow-up table.
- **One projection.** The overview (B) and the interactions route (C) both call `sourcingProjection.ts`. Neither keeps its own copy of the redaction rules.
- **No new write API.** Toggle OFF posts through the page's existing `onSendFollowUp` (FU2), so page state, outbox events, pushes and the lead-table parsers keep working. Toggle ON posts through `useCpFeedback` (CF1). Replies go to CF3.
- **`reportSource` must not loosen the report write gate.** `loadLead` calls `canUseSiteVisitInsights`, which excludes Sourcing Managers (`siteVisitInsightsDb.ts`). The Sourcing Manager projection is a separate read path behind `access.ts`; the write gate is untouched.
- **The path segment is `[id]`,** because the sibling route already uses it (N16).

### 9.3 Proposed unified timeline

```mermaid
flowchart LR
  subgraph PROPOSED_TIMELINE["Proposed: one timeline, separate stores"]
    STAFF["Staff host: Lead Details"] --> TL["LeadInteractionTimeline audience prop"]
    SMH["Sourcing hosts: CP enquiry drawer, CP Chat"] --> TL
    FT["Sourcing Follow-ups tab in AssignedChannelPartnersView"] --> TL
    FT -->|"GET /api/channel-partners/id/overview (B)"| OV["overview: per-lead filter, projected items"]
    OV --> PJ["sourcingProjection.ts: one projection for B and C"]
    TL -->|"GET /api/leads/id/interactions"| R["interactions route"]
    R --> AC["access.ts: effective owner from sourcingOwnership.ts"]
    R -.->|"sourcing audience"| PJ
    AC --> FS["followUpSource"] --> FU[("follow_ups + attachments")]
    AC --> RS["reminderSource"] --> LR[("lead_reminders")]
    AC --> CS["cpThreadSource"] --> CFS["cpFeedbackSync.listPage"] --> CF[("cp_feedback tables")]
    AC --> SS["reportSource"] --> SV[("site_visit_reports")]
    FS --> M["timeline.ts merge by key"]
    RS --> M
    CS --> M
    SS --> M
    M --> R
    TL -->|"toggle OFF: POST /api/followups"| W1["existing follow-up write"]
    TL -->|"toggle ON: POST /api/cp-feedback"| W2["existing CP Feedback write"]
    TL -->|"reply: POST /api/cp-feedback/id/replies"| W3["existing reply write"]
  end
```

### 9.4 API request and data flow

```mermaid
sequenceDiagram
  participant UI as LeadInteractionTimeline
  participant API as GET /api/leads/id/interactions
  participant ACC as access.ts
  participant SRC as source modules
  participant DB as Postgres
  UI->>API: page 1 (no cursor)
  API->>ACC: requireSession, then resolveLeadAccess(viewer, leadId)
  ACC->>DB: lead + partner + effective SM + phone policy (1 query)
  alt no access
    API-->>UI: 404
  else staff or sourcing audience
    par at most 3 in parallel
      SRC->>DB: follow_ups page + attachments (LATERAL)
      SRC->>DB: cp_feedback page (listPage)
      SRC->>DB: reports + open reminders
    end
    SRC->>DB: assembleEntries for threads (replies, reactions, reads, cards)
    API-->>UI: items, nextCursor, per-source status, serverTime
  end
  loop every poll
    UI->>API: since = previous serverTime, reminder digest
    API-->>UI: changed items merged by key, open-reminder strip if its digest changed
  end
  loop every 30 s, on focus, on a realtime hint, when a source recovers
    UI->>API: manifest = per-source window and digest of what the client holds
    API-->>UI: per source nothing if equal, else id + version list or reset
    UI->>API: ids = new or changed items
  end
  Note over UI,API: ids missing from a manifest are removed on any loaded page (section 10.1)
```

### 9.5 Notification and reminder processing

```mermaid
flowchart TB
  subgraph PROPOSED_NOTIFY["Proposed: who is told what"]
    A["Toggle OFF: follow-up saved"] --> B["existing push to the lead assignee"]
    A --> C["followup.created on org channel, staff hosts only"]
    A -.->|"no notification"| SM1["effective Sourcing Manager reads it on next poll"]
    D["Toggle ON: CP thread saved"] --> E["notifyThread"]
    E --> F{"recipient is the effective SM, the author or a replier, active, and can read the thread?"}
    F -->|"yes"| G["FCM push + unread badge"]
    F -->|"no"| H["skipped"]
    I["Reminder due: reminder.service"] --> J["per-user channel org:id:user:assignee"]
    J --> K["ReminderDuePopup for the assignee only"]
    I --> L["FCM push to the assignee"]
    I -.->|"phone no longer in the payload"| J
  end
```

The reminder change (per-user channel, no phone in the payload) is Phase 0a-1A. The notification rule change (effective owner only, inactive users skipped) is Phase 0a-1B.

---

## 10. Normalized interaction DTO

```ts
type InteractionSource = "follow_up" | "cp_thread" | "site_visit_report" | "reminder";

type InteractionKind =
  | "note" | "call" | "voice_call" | "internal_message" | "sm_reply" | "system"   // follow_ups.follow_up_type, unchanged values
  | "cp_thread"
  | "site_visit_report"
  | "reminder";

interface InteractionItem {
  key: string;            // `${source}:${sourceId}`; unique across sources (uuid and integer never collide)
  source: InteractionSource;
  sourceId: string;       // always a string, whatever the column type
  kind: InteractionKind;
  leadId: string;
  at: string;             // UTC ISO-8601 with "Z", emitted by isoSql; the sort key
  author: { id: string | null; name: string; role: string | null };  // NULL id renders "Unknown author"
  text: string | null;    // staff: verbatim, never rewritten or re-parsed. Sourcing: the projection of section 11.9
  redacted?: boolean;     // sourcing audience only: true when the projection cut or replaced part of the text
  version: string;        // per-source change token (section 10.1); compared by the manifest check
  editedAt?: string;
  deleted?: boolean;      // tombstone for soft-deleted threads
  clientMessageId?: string;
  attachments?: { id: string; fileName: string; mimeType: string; size: number }[];  // follow_up only; URLs fetched on demand
                                                                                     // sourcing: only on follow-ups the projection shows
  reminder?:
    | { status: string; remindAt: string; type: string; note: string | null; assignedTo: { id: string; name: string } }  // staff
    | { remindAt: string; type: string };                                                                                // sourcing: next date and type only
  thread?: unknown;       // the existing CP Feedback entry from assembleEntries, unchanged
  report?: unknown;       // the existing report card, unchanged
  can: { reply: boolean; edit: boolean; delete: boolean };           // decided by the server
}

interface InteractionsResponse {
  success: true;
  audience: "staff" | "sourcing";                                     // decided by the server
  lead: {
    id: string;
    effectiveSourcingManager: { id: string; name: string } | null;
    channelPartnerId: string | null;
    canShareWithSm: boolean;     // effective SM exists AND channelPartnerId is set (C1)
    canWriteNote: boolean;       // false for the sourcing audience
  };
  items: InteractionItem[];
  openReminders: InteractionItem[];  // the strip above the timeline
  sources: Record<InteractionSource, "ok" | "unavailable" | "setup_pending">;
  nextCursor: string | null;
  serverTime: string;                // the next `since`
  remindersDigest: string;           // md5 of the open-reminder set; the strip is sent only when it differs from the client's
  manifest?: Partial<Record<Exclude<InteractionSource, "reminder">,
    | { equal: true }
    | { equal: false; items: { sourceId: string; version: string }[] }   // the full id + version list of the window
    | { reset: true }>>;                                                  // window above the cap: reload page 1
}

// Request parameters, one mode per request:
//   ?cursor=<composite>                     older page
//   ?since=<serverTime>&reminders=<digest>  delta + strip
//   ?manifest=<base64url JSON { [source]: { from: {t, id}, digest } }>  reconciliation
//   ?ids=<source:sourceId,…>                refetch named items (at most 100)
```

| Concern | Rule |
|---|---|
| Ids | Every id is a string. `key` is the only identity the client uses. |
| Timestamps | Emitted by SQL as UTC ISO with `Z` (`isoSql`), never through the `pg` Date parser, because Node runs in IST locally and Neon sessions are UTC (memory: `local-db-timezone-masks-bugs`). |
| Position of each source | follow-up: `created_at`. Thread: `created_at`; new replies update the card in place. Report: `submitted_at` (drafts are not shown). Reminders: in the `openReminders` strip, while their history is already in the existing system notes, so nothing is shown twice. |
| Order | `at` DESC, then `source`, then `sourceId` DESC. Deterministic, and it matches each source's own keyset. |
| Pagination | Composite cursor: base64url JSON with one keyset `{t, id}` per source, or `done`. Each request reads `limit + 1` after each source's cursor, merges, keeps `limit`, and advances only the sources it consumed. `limit` defaults to 30 and is capped at 50. |
| Delta | One poller. `?since=` returns items created or changed after `since − 5 s` (follow-ups by `created_at`, threads by `last_activity_at`, reports by `updated_at`). Results merge by `key`. The delta only adds and updates; it never removes. |
| Reconciliation | **Replaces the page-1 refresh** (D33, section 10.1). A manifest check every 30 s, on focus, on a realtime hint and when a source recovers. It compares per-source digests over everything the client holds, so deletions, in-place edits and late commits are found on any loaded page. |
| Dedupe | By `key`. The 5 s overlap guarantees repeats; merging by `key` makes them harmless. |
| Optimistic send | Follow-up: the existing `clientMessageId`; the echoed row replaces the optimistic one. Thread: the existing `tempId` until Phase 4 adds `client_message_id`. |
| Retry | Follow-up: safe (FU2 returns the existing row). Thread: no automatic retry before Phase 4; after a network error the composer says "may have been sent" and refreshes. |
| Deleted | Soft-deleted threads and replies arrive as tombstones through the delta. Hard-deleted follow-ups are removed by the next manifest check, on any page. `followup.deleted` only makes that check run sooner. |
| Access lost | If the viewer loses access to the lead (reassignment, deactivation), the route answers 404 and the host clears the panel. An item that stops being visible inside a lead they still own is removed by the manifest check. |
| Partial failure | Sources load with `Promise.allSettled`. A failed source is reported in `sources` and the panel shows a banner; the others still render. **Absence is never deletion:** the client keeps a failed source's items and skips its manifest until it answers again. |
| Global sequence | **Not proposed.** No new sequence or table. |
| Sourcing audience | The server applies `sourcingProjection.ts` before the response is built. Excluded kinds never reach the client, and never count in a manifest. `redacted` tells the UI to show a small "summary" marker, never to fetch more. |

### 10.1 Sync, deletion and staleness (recommended, D33)

This replaces the "Delta (v1)" rule of the first plan and of your IDE prompt (section 3.5), which refetched page 1 every 5 minutes. A page-1 refetch cannot see a follow-up deleted on page 3. And `follow_ups` has no `updated_at` or `deleted_at` column (**Test DB**), so no delta can report its edits or deletions. The design below needs **no schema change**.

**Three mechanisms, each with one job.**

| Mechanism | Job | When |
|---|---|---|
| Delta (`?since=`) | New and changed items, quickly | every poll: 4 s, backing off like `useDeltaPolling`, stopping on 401, 403 and 404 |
| Manifest check (`?manifest=`, then `?ids=`) | Exact reconciliation of everything the client holds:<br>• removes deleted items, and items no longer visible to the viewer;<br>• refetches items edited in place;<br>• adds late commits. | every 30 s, on window focus, on reconnect, when a failed source answers again, and at once on a realtime hint (`followup.deleted`, `reminder.*`) |
| Open-reminder digest | The reminders strip, replaced whole when it changes | every poll (a few rows) |

**Realtime is a hint, never a source of truth.** It only makes a poll or a check run sooner. The org-channel listeners do not connect today (memory `realtime-listeners-wrong-storage-key`), and the sourcing hosts have no realtime at all. Every scenario below must converge with realtime switched off.

**Version token per source.** Computed in SQL; no new column.

| Source | Changes it must catch | Version token | Delta key |
|---|---|---|---|
| Follow-up | • Hard delete: FU3, `lib/import/engine`, `lib/leadDeletion`.<br>• Edits in place: `call-recordings/[id]` rewrites the call JSON (**Code** `route.ts:162`); `followups/read` and FU1 set `read_at`.<br>• An attachment added or removed. | `md5(message ‖ read_at ‖ follow_up_type ‖ sorted attachment ids)` | `created_at` |
| CP thread | Edit, soft delete, replies, reply edits and deletes, reactions | `last_activity_at`. Triggers bump it on every one of these (**Code** `2026-12-06_cp_feedback_activity.sql:45-84`) | `last_activity_at` (existing `listDelta`) |
| Site Visit Report | An edit of a submitted report (N19); status | `updated_at ‖ status`. `saveReport` sets `updated_at` (**Code** `siteVisitInsightsDb.ts:550`) | `updated_at` |
| Reminder (strip) | Complete, cancel, soft delete, reschedule, notified | digest over `id ‖ status ‖ remind_at ‖ updated_at` of the open set. The `set_updated_at_lead_reminders` trigger keeps `updated_at` current (**Code** `2026-09-02_lead_reminders.sql:60`) | not windowed: the strip is replaced whole |

**Manifest protocol.**
1. For each source, the client sends the window it holds and a digest. The window runs from its oldest loaded keyset to now. The digest is an `md5` over the sorted `sourceId:version` pairs of the items it holds in that window.
2. The server computes the same digest over the rows the viewer may see in that window. It applies the audience's inclusion rule first, so kinds a Sourcing Manager may not see never count.
3. If the digests are equal, the server returns nothing for that source. If they differ, it returns that source's `{ sourceId, version }` list for the window.
4. The client removes every item whose id is missing. It fetches by id (`?ids=`) every item that is new or has a different version.
5. If a source's window holds more than 500 items, the server returns `reset: true`. The client drops the older pages and reloads page 1, and the panel says "History refreshed".

**Scenarios.**

| Scenario | How the stale item is removed or updated | Worst-case delay |
|---|---|---|
| Follow-up hard-deleted on an older page | missing from the manifest, so removed | ≤ 30 s; at once after `followup.deleted` on staff hosts |
| CP thread soft-deleted | the delta returns the tombstone (the trigger bumps `last_activity_at` when `deleted_at` changes); the card shows "deleted", as `CpFeedbackThread` does | one poll |
| Reply soft-deleted | the same: the reply trigger bumps the parent thread | one poll |
| Reminder completed, cancelled or deleted | it leaves the open set, the strip digest changes, and the strip is replaced. Its history stays in the existing system note, which arrives through the delta | one poll |
| Reminder rescheduled | `remind_at` and `updated_at` change, so the strip is replaced | one poll |
| Site Visit Report edited | the delta on `updated_at`; the manifest version catches a missed one | one poll, at most 30 s |
| Late commit (a transaction open longer than the 5 s overlap) | the delta can miss it; the next manifest check finds a new id in the window and fetches it | ≤ 30 s |
| Missed realtime event | no effect on correctness: the next poll or check catches up | one poll, at most 30 s |
| Source temporarily failing | the response marks it `unavailable`. The client keeps that source's items untouched, never treats absence as deletion, shows a banner, and skips that source's manifest. It checks the source as soon as it answers again | recovery plus one check |
| Item no longer visible inside a lead the viewer still owns | missing from the manifest, so removed | ≤ 30 s |
| Whole lead no longer visible (reassignment, deactivation) | the route answers 404; the host clears the panel | one poll |
| Follow-up edited in place (a recording attached later, `read_at` set) | the version changes, so the item is refetched by id | ≤ 30 s |

**Not used.**
- **`audit_logs` as a tombstone source.** It has no `organization_id` column (**Test DB**), so it cannot be read per tenant safely, and not every hard deleter writes to it.
- **A tombstone table, or `updated_at`/`deleted_at` on `follow_ups`.** These are schema changes and are not proposed. If measured manifest cost is too high, one of them comes back as a separate migration proposal.

**Cost.** A manifest check is one aggregate query per source, at most 3 in parallel, on the existing per-lead indexes (section 8.2). Per-lead windows are small: the test p99 is 14 follow-ups (**Test DB**). Round trips stay at or below 5 per request (section 14.3). The 30 s interval is a starting value, to be measured.

**B and the history path do not poll.** The overview (B) and the 0a-1B history path are fetched whole when opened and on focus. Each response is a complete snapshot, so neither can hold a stale item beyond one view.

```mermaid
flowchart TB
  subgraph SYNC["Proposed: timeline sync"]
    T["poll timer, focus, reconnect, realtime hint"] --> Q{"what is due?"}
    Q -->|"every poll"| DL["GET interactions?since=serverTime"]
    Q -->|"every 30 s or on a hint"| MF["GET interactions?manifest=window digests"]
    DL --> MG["merge by key: add and update only"]
    DL --> RD{"reminder digest changed?"}
    RD -->|"yes"| RS["replace the strip whole"]
    MF --> CMP{"digest equal for this source?"}
    CMP -->|"yes"| OK["nothing to do"]
    CMP -->|"no"| IDS["id + version list for the window"]
    IDS --> DROP["remove ids not listed, on any page"]
    IDS --> REF["GET interactions?ids= for new or changed items"]
    CMP -->|"window above 500"| RST["reset: reload page 1"]
    DL -->|"source unavailable"| KEEP["keep its items, show a banner, check it on recovery"]
  end
```

---

## 11. Sourcing Manager visibility and authorization model ★ review first

### 11.1 The rules in the code today

| Where | Rule | Evidence |
|---|---|---|
| Sourcing dashboard lead list (`/api/cp-enquiries`) | **Effective owner** (`COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)`, the local constant `EFFECTIVE_SM`); CP-source leads only, so a non-CP lead stamped to a Sourcing Manager is listed nowhere. Customer phone, alt phone, email, address, occupation and employer (`w.organization`) returned **unmasked**: only the partner phones go through `resolvePhones`. A 500 returns `err.message` | **Code** `cp-enquiries/route.ts:61`, `70-75`, `321-331`, `362` |
| Sourcing lead details (`/api/cp-enquiries/[id]`) | **Lead-level only**; non-CP sources answer 404. The same customer fields unmasked. A 500 returns `err.message` | **Code** `cp-enquiries/[id]/route.ts:31-36`, `97-111`, `126` |
| Lead assignment history (`/api/cp-enquiries/[id]/assignment-history`) | **Lead-level only** | **Code** `assignment-history/route.ts:55` |
| Phone masking (`CP_LINKED_LEAD`) | Lead-level Sourcing Manager **or** effective owner | **Code** `phoneAccess.ts:221` |
| CP Feedback read, unread, notify, scope check | **Either** the partner's or the lead's Sourcing Manager | **Code** `cpFeedback.ts:90-124`, `535`; `unread/route.ts:37-42`; `checkScope` in `cpFeedbackSync.ts:79-95` |
| CP overview (Follow-ups tab, CP Chat) | **Partner only**: `cp.assigned_sourcing_manager_id` = me, and then every lead of the partner, every follow-up type, raw phones and email | **Code** `overview/route.ts:86-95` |
| CP overview, staff branch | Admin, Site Head, Sales Manager and Receptionist open any partner and get every lead with every follow-up and visit note. For a Sales Manager this is wider than A after 0a-1A (D28). HR is refused: it is not in `cpRbac` `VIEW_ROLES` | **Code** `overview/route.ts:41-46`, `86-95`; `cpRbac.ts:23` |
| API role gate | None beyond each route's own list. `requireSession` admits any role string in a valid cookie. Middleware role-checks `/dashboard` pages only; for `/api/*` it runs the CSRF check and passes the request on | **Code** `serverAuth.ts:182`, `middleware.ts:21`, `60-61` |
| Partner detail, CP chat, chat attachments and downloads | **Partner only**. These hold partner-level data, not lead history, and stay partner-level | **Code** `channel-partners/[id]/route.ts`, `channel-partners/[id]/chat` and its attachment routes |
| Follow-up attachments, call recordings | Session and organization only; no lead check | **Code** FU5 (S4); `call-recordings/[id]/route.ts` |
| `GET /api/followups` | **None**: any signed-in role reads the whole organization | **Code** `followups/route.ts:297` (N5) |
| `GET /api/walkin_enquiries` | Refuses Sourcing Managers | **Code** `walkin_enquiries/route.ts:96` |
| Middleware | Sourcing Managers are confined to `/dashboard/sourcing` | **Code** `middleware.ts:160` |
| Staff lead access | `canEditLead`: admin and site head org-wide; otherwise the user id matches `assigned_to_user_id`, `assigned_receptionist_user_id` or `overseeing_site_head_user_id`, with a name fallback only when that id column is NULL | **Code** `leadAuth.ts:69` |

So five different rules (effective, lead-level, either, partner-only, none) decide what a Sourcing Manager sees today, and the one with the widest reach (`GET /api/followups`) has no rule at all. 0a-1A refuses Sourcing Managers on `GET /api/followups`. 0a-1B moves every lead-history route a Sourcing Manager uses onto the effective rule. Partner-level routes stay partner-level.

**N21, found while reading these routes:** `GET /api/channel-partners/[id]` has no organization filter. It selects `WHERE cp.id = $1` (`channel-partners/[id]/route.ts:96`), so a staff role allowed to view all partners can read another organization's partner by id. **Code**, not run. It is not part of the merge; it needs its own approved fix (section 13.1).

### 11.2 The rule you confirmed

```
effective_sm(lead) = COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)
                     -- cp joined on w.channel_partner_id within the same organization

A Sourcing Manager may open lead L only when ALL of these hold:
  viewer.role = 'sourcing manager'
  viewer.organization_id = L.organization_id
  effective_sm(L) = viewer.id
  the session passes requireSession (active user, session not revoked)
```

It is written **once**, in `src/lib/sourcingOwnership.ts` (0a-1B), as the function `isEffectiveOwner` and the matching SQL fragment `EFFECTIVE_SM_SQL`. `src/lib/interactions/access.ts` imports it in Phase 1. These all use it:

| Consumer | When |
|---|---|
| CP overview: per-lead filter inside the partner-level entry (D22) | 0a-1B |
| CP Feedback read, unread, notify and `checkScope` (replacing the either-rule, D23) | 0a-1B |
| `cp-enquiries/[id]` and `assignment-history` (replacing lead-level only) | 0a-1B |
| Sourcing dashboard list | already uses it; switched to the shared fragment in 0a-1B (refactor, no behaviour change; non-CP leads only if D6) |
| The per-lead history route `cp-enquiries/[id]/history` (D26) | 0a-1B |
| CP Feedback's `checkScope` for `cpId`: "effectively owns at least one lead of this partner", replacing "owns an enquiry-level lead" (`cpFeedbackSync.ts:84-94`) | 0a-1B |
| The new interactions route | Phase 1 |

**What switching CP Feedback from "either" to "effective" changes (Test DB):** only leads where both Sourcing Managers are set and differ are affected. There are 5 such leads, and **none of them has a CP Feedback thread** (0 of 7 threads). On those 5 leads the partner-level Sourcing Manager loses access and stops receiving notifications; the lead-level one keeps both. 4 of the 5 leads have follow-ups (7 rows in total) that today are visible to the partner-level Sourcing Manager through the overview. Production counts are UNKNOWN.

### 11.3 Per-role matrix (proposed)

The CRM has exactly six roles. "Unchanged" means the role keeps exactly the access it has through existing APIs. Cells marked **decide** are open in section 20.

| Question | Admin | Site Head | Sales Manager | Receptionist | HR | Sourcing Manager (effective owner) |
|---|---|---|---|---|---|---|
| **A.** General follow-up API (0a-1A) | org-wide | org-wide | `canEditLead`; another lead's `?lead_id` → 404 | org-wide for now: **needs approval** (D12) | **403** | **403** |
| **B.** CP overview (0a-1B) | staff branch: any partner, every lead | staff branch: any partner, every lead | staff branch; `followUps` and `siteVisits` limited to `canEditLead` leads if D28 | staff branch: any partner, every lead (follows D12) | **403** today and after (not in `cpRbac` `VIEW_ROLES`) | own partners only; inside, only leads they effectively own, projected (section 11.7) |
| **B′.** Per-lead history (0a-1B, D26) | 403: staff use Lead Details | 403 | 403 | 403 | 403 | leads they effectively own, including leads whose partner belongs to someone else (section 11.10) |
| **C.** Which leads' timelines? (Phase 1) | all in org | all in org | `canEditLead` | same as A: follows D12 (**needs approval**) | none | only leads where they are the effective owner |
| Where is the timeline shown? (Phase 2) | Lead Details | Lead Details | Lead Details (sales dashboard) | Lead Details | nowhere | CP enquiry drawer, CP Chat, and the Follow-ups tab |
| Generic follow-up notes, including those written before they were assigned | yes | yes | yes | yes | no | **yes, full history, projected**: templates reduced to allow-listed lines; typed text shown with best-effort masking (D32) |
| Call rows | yes | yes | yes | yes | no | duration and "recording available"; no phone, no recording key; playback is D24. AI voice-call summary hidden if D31 |
| Customer address, occupation, employer | yes | yes | yes | yes | no | hidden if D30 |
| Loan notes (bank, amounts, CIBIL, income) | yes | yes | yes | yes | no | **status summary only** (D4) |
| Booking note `• Amount:` line | yes | yes | yes | yes | no | **dropped** |
| Reminder notes in the history | yes | yes | yes | yes | no | header only: type and date |
| Attachments | yes | yes | yes | yes | no | metadata on follow-ups they can see; download only after the 0a-2 lead check |
| Site Visit Report card | yes | yes | yes | yes | no | the existing `cp` audience card |
| Report financial profile and own contribution | per `canSeeFinancials` | per `canSeeFinancials` | per `canSeeFinancials` | per `canSeeFinancials` | no | **no** (D2) |
| Raw customer phone | per org phone policy | per policy | per policy | per policy | no | **never raw**. Mask per D3, which **needs approval**: the org policy, or a fixed first 2 + last 4 |
| Reminders strip | all on the lead | all on the lead | own only today; all on the lead if D5 (**needs approval**) | own only today; same | no | next date and type only, read-only (confirmed) |
| `internal_message` / `sm_reply` rows (0 in test) | unchanged | unchanged | unchanged | unchanged | no | **excluded** (D7) |
| CP Feedback threads on the lead | yes | yes | yes (`canEditLead`) | **no** (not in `USE_ROLES`; D10) | no | yes, as the effective owner (0a-1B) |
| Write a follow-up note | yes | yes | yes, `canEditLead` (0a-2) | yes, `canEditLead` (0a-2) | no (0a-2) | **no** |
| Start a shared thread (toggle ON) | yes | yes | yes | **no** (not in `CREATE_ROLES`) | no | **no** |
| Reply in a shared thread | yes | yes | yes | no | no | **yes** |
| Notified of a new shared thread | if author or replier | if author or replier | if author or replier | no | no | **yes, as the effective owner** |
| Create or change reminders | yes | yes | own | own | no (0a-2) | **no** |

Values outside the six are not CRM roles (D8, confirmed). These are senior sales manager, caller, telecaller, closing manager, channel partner manager and super admin. They are treated as **unsupported inputs**:
- **Central gate.** Every route this plan touches refuses them with 403 through the central gate (section 11.11), from the step that touches the route. Super admin gets a 500 on A today (no organization in the session); it becomes a 403.
- **Middleware is not enough.** It role-checks `/dashboard` pages, not `/api/*` (**Code** `middleware.ts:21`, `60-61`). An API request with such a role reaches the route today.
- **In-scope allow-lists lose these values,** including CP Feedback's `USE_ROLES` and `CREATE_ROLES` and its client mirror (0a-1B), and the report write and financial lists (0a-2). No new role is added.
- **Out-of-scope lists** are inventoried in section 11.11 and wait for D27: attendance, deal stage, lead assignment, signup and the platform pickers.

HR loses the organization-wide follow-up read in 0a-1A (N5). This breaks no page: middleware confines HR to `/dashboard/hr`, which makes no follow-up call, and `/dashboard/employees` is admin-only (**Code**).

### 11.4 Edge cases

| Case | Behaviour |
|---|---|
| Lead reassigned to another Sourcing Manager | The old one gets 404 at the next request; the host clears the panel. Threads they wrote stay, attributed to them. |
| Partner reassigned | Leads that **inherit** move with the partner; leads with their own stamp stay (memory: `cp-reassign-intake-stamps`). Today every CP intake stamps the lead-level Sourcing Manager, so most leads do not move. |
| Sourcing Manager deactivated | `requireSession` refuses them, on the overview too from 0a-1A. 0a-1B also drops them from `notifyThread` (N12). |
| A lead under my partner is stamped to another Sourcing Manager | From 0a-1B the overview hides it from me (the partner-level owner), with its visit notes, follow-ups, bookings and CP Feedback threads. The lead-level owner sees it in their `cp-enquiries` list, opens it in the drawer, and reads its history through the per-lead path and its threads through CF1 `?leadId=` (D26). They never get the partner's overview (section 11.10). |
| I am the effective owner of a lead with no partner | Listed under "CP Linked with Leads" with a "No partner" badge, if D6 is approved. Drawer and history work; there is no CP Feedback and no CP Chat (C1). Without D6 no screen shows the lead (section 11.10). |
| A session carries a role outside the six | 403 `ROLE_NOT_SUPPORTED` on every route this plan touches (section 11.11). |
| Booking with no lead | Hidden from Sourcing Managers in the overview, because ownership is decided per lead. |
| Role changed through `/api/employees` | Sessions are **not** revoked (N13), so the old role keeps working until the cookie expires. 0a-2: revoke on role change there too, matching `/api/settings/employees`. |
| User moved to another organization | UNKNOWN whether the product supports it. The org check on every query denies cross-org reads either way. |
| Old leads owned by name only | `canEditLead`'s name fallback applies to staff (6 leads in test use it). Sourcing Manager access is **id only**; no name fallback. |
| Follow-ups with no author id (31 in test) | Shown as "Unknown author", never attributed to the current owner. |
| Orphans | Excluded by the lead join, so nobody sees them in the timeline. |
| No effective Sourcing Manager (0 CP-linked leads in test) | No Sourcing Manager sees the lead; the toggle is hidden. |
| Effective Sourcing Manager but no partner (C1) | They read the timeline; the toggle is hidden because a thread cannot be stored. |

### 11.5 Sensitive fields under the corrected rule

| Field | Where it lives | Sourcing Manager today | Under the corrected rule (section 11.9) | Phase |
|---|---|---|---|---|
| Loan figures, CIBIL, income, document status | free text in loan follow-ups | readable through FU1 (unintended, N5) and the overview | status summary only: "Loan required" and "Status" | 0a-1A (FU1), 0a-1B (overview) |
| Customer phone in call rows | JSON inside the follow-up message | readable through FU1 and the overview | dropped; the call shows its duration and "recording available" | 0a-1A, 0a-1B |
| Recording key | JSON inside the follow-up message | readable through FU1 and the overview | dropped. Playback only after the recording route checks lead access (D24) | 0a-1B; D24 |
| Customer phone and email on the lead | `walkin_enquiries.phone`, `alt_phone`, `email` | unmasked in the overview (N3), in `cp-enquiries` and in `cp-enquiries/[id]` (N24) | phones: the D3 mask (**needs approval**). Email: first character + `•••` + `@domain` | 0a-1A puts the overview on the policy; 0a-1B applies the Sourcing Manager mask everywhere |
| Customer address, occupation, employer | `walkin_enquiries.address`, `occupation`, `organization` | unmasked in `cp-enquiries` and `[id]` (N24). Occupation and employer carry the same facts as the report's work profile and job location, which the report denies | hidden, if D30 is approved | 0a-1B |
| AI voice-call summary | `voice_call` rows | readable through FU1 and the overview | headline only, if D31 is approved | 0a-1B |
| WhatsApp preview, legacy `• Remark:` line | `📱` notes; legacy salesform notes | readable | dropped, if D31 is approved | 0a-1B |
| Booking amount | the `• Amount:` line in the booking note | readable | line dropped | 0a-1B |
| Reminder note text | after the first `": "` in reminder notes | readable | dropped; the header (type and date) stays | 0a-1B |
| `internal_message`, `sm_reply` | `follow_ups` rows (0 in test) | readable through FU1 and the overview | excluded | 0a-1A, 0a-1B |
| Report financial profile and own contribution | `site_visit_reports` | denied | denied (D2) | unchanged |
| Free text that mentions anything | typed notes, visit notes, lost reasons, import feedback | readable | shown, with phone-like, PAN-like, Aadhaar-like and account-like strings and emails masked. **Best effort, not a guarantee.** A figure typed as words or as a short number gets through, so the report's financial restriction does **not** hold for free text (D32) | 0a-1B |

### 11.6 Sourcing Manager visibility

```mermaid
flowchart TB
  subgraph SM_VISIBILITY["Proposed: Sourcing Manager visibility"]
    S["Sourcing Manager request"] --> RS{"requireSession: active, not revoked?"}
    RS -->|"no"| X1["401"]
    RS -->|"yes"| RG{"crmRoles.ts: one of the six, allowed here?"}
    RG -->|"no"| X0["403 ROLE_NOT_SUPPORTED or FORBIDDEN"]
    RG -->|"yes, CP overview (B)"| CPO{"caller is the partner's Sourcing Manager, same org?"}
    CPO -->|"no"| X3["404"]
    CPO -->|"yes"| PL["keep only leads where COALESCE lead SM, partner SM = caller"]
    RG -->|"yes, per-lead history (B prime) or timeline (C)"| L["load lead + partner in caller's org"]
    L --> E{"COALESCE lead SM, partner SM = caller?"}
    E -->|"no"| X2["404, never 403"]
    E -->|"yes"| P["sourcingProjection.ts"]
    PL --> P
    P --> F1["structured fields and fixed templates: confirmed redaction"]
    P --> F8["typed free text: best-effort masking only"]
    P --> F7["calls: duration, recording available; loan: status summary; reminder notes: header"]
    P --> F2["attachment metadata on visible parents; download after the 0a-2 check"]
    P --> F3["reminders: next date and type, read-only"]
    P --> F4["report cards: cp audience, no financials"]
    P --> F5["CP threads: read + reply"]
    P --> F6["customer phones: the D3 mask"]
    P -.->|"excluded"| XX["internal_message, sm_reply, unknown types"]
    P -.->|"never"| N1["notes, reminders, new threads"]
  end
```

### 11.7 B: the Sourcing Manager CP overview (preserved)

`GET /api/channel-partners/[id]/overview` is **not removed, disabled or replaced**. It is how Sourcing Managers see follow-up history today. It is corrected and extended, and stays backward compatible.

**Today (Code).**
- It uses `getServerSession`, so a deactivated user is not refused.
- Its gate is partner-level only (`overview/route.ts:86-95`). It then returns **every** lead of the partner:
  - raw `client_phone`, `alt_phone` and `email`;
  - raw `site_visits.notes`;
  - every `follow_ups` row with no type filter. That includes internal messages, call JSON with `phone_number` and the recording key, and loan notes with bank, amounts, CIBIL and income.
- A 500 returns `err.message`.

**Its two consumers (Code).**
- `AssignedChannelPartnersView` (sourcing only). Its Follow-ups tab is a flat plain-text list; calls show as raw JSON; the phone is masked in the browser.
- `CpChatPanel` (sourcing page and staff dashboard). It reads `partner`, `enquiries` and `bookings`, never `followUps` or `siteVisits`. Its enquiry modal shows the raw `client_phone`.

**Fields at least one consumer reads.** These must stay, with the same names and types:

| List | Fields read |
|---|---|
| `partner` | every field except `assigned_sourcing_manager_email`, `assigned_sourcing_manager_phone`, `assigned_sourcing_manager_active` |
| `enquiries` | every field except `enquiry_date`, `alt_phone`, `loan_planned`, `sourcing_manager_id`, `sourcing_manager_name` |
| `siteVisits` | every field except `lead_id`, `created_at` |
| `followUps` | every field except `lead_id` |
| `bookings`, `counts` | every field |
| `truncated` | every field except `bookings` |

No field is removed, including the ones no consumer reads.

| Step | Change |
|---|---|
| 0a-1A | Both branches: the central six-role gate (section 11.11) with the existing `cpRbac` view list behind it; `requireSession` instead of `getServerSession`; phones and email through `resolvePhone`; a generic error message. Access rule unchanged. |
| 0a-1B | **Sourcing Manager branch only:**<br>• Entry unchanged: the caller must be the partner's Sourcing Manager, in the same organization, otherwise 404 (D22).<br>• Every list (`enquiries`, `siteVisits`, `followUps`, `bookings`) keeps only leads where the caller is the effective owner, using `EFFECTIVE_SM_SQL`. Bookings are filtered by their `lead_id`; bookings with no lead are hidden.<br>• Follow-ups and visit notes go through `sourcingProjection.ts` (section 11.9). Enquiry phones get the D3 mask and email the fixed email mask.<br>• `counts` and `truncated` are computed after filtering.<br>• Additive fields only: `followUps[].kind` and `followUps[].redacted`. The `follow_up_type` column is added to the internal SELECT so the projection can classify rows; it is not sent. |
| 0a-1B, staff branch | **D28, needs approval.** For a Sales Manager, `followUps` and `siteVisits` keep only leads passing `canEditLead`, so B cannot undo the 0a-1A narrowing of A. Admin and Site Head are unchanged. Receptionist is unchanged and follows D12. No staff screen changes: `CpChatPanel`, the only staff consumer, never reads those two lists (**Code**). HR stays 403. |
| 0a-1B, lead-level owners | The overview does not serve them: a Sourcing Manager who owns a lead but not its partner still gets 404 here. They use `GET /api/cp-enquiries/[id]/history` (section 11.10, D26). |
| Phase 2 | The Follow-ups tab renders the shared timeline from the projected items and drops its browser phone mask. |

The same step switches CP Feedback from the either-rule to the effective owner (D23), so the overview and CP Feedback never disagree about who owns a lead.

### 11.8 Three surfaces: A, B and C

These are three separate access decisions. Access to one never justifies access to another.

**A. General follow-up API:** `GET /api/followups` and `GET /api/leads/[id]/follow-ups`. Step 0a-1A.

| Role | GET |
|---|---|
| Admin | Organization-wide |
| Site Head | Organization-wide |
| Receptionist | Organization-wide, for now. **Needs your explicit approval** (D12) |
| Sales Manager | Leads passing `canEditLead` (in SQL, through `ownedLeadSql`). `?lead_id` of another lead → 404 |
| HR | 403 |
| Sourcing Manager | 403 |
| Any value outside the six (senior sales manager, caller, telecaller, closing manager, channel partner manager, super admin) | 403 `ROLE_NOT_SUPPORTED` from the central gate (section 11.11) |

- `/api/leads/[id]/follow-ups` also starts filtering by its `[id]`.
- Writes follow the 0a-2 rule: `canEditLead` or an organization-wide role (D12, **needs approval** at the 0a-2 gate).
- The Sourcing Manager's access to B or C is **never** used to justify access to A.

**B. Sourcing Manager CP overview:** `GET /api/channel-partners/[id]/overview`. Preserved and extended in 0a-1B (section 11.7).
- Entry is partner-level; every list inside is filtered per lead by the effective owner.
- The projection comes from section 11.9. Response fields are kept; two fields are added.
- CP Feedback (read, unread, notify, scope check) switches to the effective owner in the same step, and `notifyThread` skips inactive users.
- For a Sales Manager the staff branch's follow-ups and visit notes are limited to `canEditLead` leads if D28 is approved, so B never reads more than A.

**B′. Per-lead history:** `GET /api/cp-enquiries/[id]/history`. New in 0a-1B if D26 is approved (section 11.10). It serves the effective owner of one lead, including a lead-level owner who does not own the partner. It returns that lead only, through the same projection, and nothing about the partner.

**C. Shared timeline UI:** Phases 1 and 2.
- **One component, `LeadInteractionTimeline`, in three hosts:** Lead Details (staff), the Sourcing Manager's CP enquiry drawer (per lead) and Sourcing Manager CP Chat. The Follow-ups tab in `AssignedChannelPartnersView` is refactored onto the same component.
- **The server returns an audience-specific projection:** the interactions route per lead, the overview per partner. The browser never fetches unrestricted data to filter it. A unified frontend grants nothing by itself.
- **Reused, not rebuilt:**
  - `ReportSections` / `buildReportSections` with the `cp` audience, `ReportMessage` and `isSalesFormNote`;
  - the bubble loop of `LeadFollowUpPanel`, driven by capability flags;
  - `ManualCallBubble` in a read-only mode;
  - `FollowUpAttachments` with delete hidden and prefetched data.
- **Never in the sourcing audience:** `FollowUpComposer`; delete and retry; `EnquiryDetailsBubble` (it shows raw phones); `tel:` links, WhatsApp and `CallingButtons`.

```mermaid
flowchart LR
  subgraph ABC["Three surfaces, three decisions"]
    SM["Sourcing Manager"] -.->|"403 from 0a-1A"| A["A: GET /api/followups, /api/leads/id/follow-ups"]
    STAFF["Admin, Site Head, Receptionist, Sales Manager"] --> A
    SM --> B["B: GET /api/channel-partners/id/overview"]
    SM --> BP["B prime: GET /api/cp-enquiries/id/history"]
    SM --> C["C: GET /api/leads/id/interactions, sourcing audience"]
    STAFF --> C2["C: same route, staff audience"]
    STAFF -.->|"Sales Manager: canEditLead leads only, D28"| B
    GATE["crmRoles.ts: six roles only"] -.-> A
    GATE -.-> B
    GATE -.-> BP
    GATE -.-> C
    B --> OWN["sourcingOwnership.ts: effective owner per lead"]
    BP --> OWN
    C --> OWN
    B --> PJ["sourcingProjection.ts"]
    BP --> PJ
    C --> PJ
    PJ --> UI["LeadInteractionTimeline: renders what it is given"]
    C2 --> UI
  end
```

### 11.9 The Sourcing Manager projection: field-level matrix

`src/lib/interactions/sourcingProjection.ts` is pure: it does no database access. Three callers use it: the overview (0a-1B), the per-lead history path (0a-1B, D26) and the interactions route (Phase 1).

**Guarantee levels.** Every row below carries one:
- **Confirmed redaction.** The value comes from a structured column, or from a fixed template that the server parses. Anything outside the allow-list is dropped. A test can prove it.
- **Best-effort masking.** Free text. The projection masks:
  - phone-like digit runs (7 or more digits, with spaces, dashes or a `+91`/`0` prefix);
  - emails;
  - PAN-like strings (`AAAAA9999A`);
  - Aadhaar-like 12-digit groups;
  - account-like runs of 9–18 digits.

  A value written any other way gets through: in words, split across lines, as a short number ("cibil 765", "1.2 L"), or as a name. **No test can prove free text clean, and the plan does not claim it.**
- **Kept, reviewed.** Shown as stored; the content was checked and is not restricted.
- **Excluded.** Never sent.

**Why templates keep only allow-listed lines.** Only two markers in a follow-up are trustworthy: `follow_up_type`, and the reserved report headings that `POST /api/followups` refuses in typed notes from the uncommitted change onward. Every other prefix can be typed by anyone, and older typed notes may already imitate a heading. So template rows keep only allow-listed lines. A forged note shrinks to its allowed lines, which is over-redaction; it never shows more text than the template allows.

#### Follow-up rows

| Kind (how it is detected) | Written by (**Code**) | What it contains | The Sourcing Manager sees | Guarantee |
|---|---|---|---|---|
| `internal_message`, `sm_reply` (type) | FU2 | person-to-person messages | nothing | Excluded (D7, confirmed) |
| Any type outside {`note`, `call`, `voice_call`} | — | unknown | nothing | Excluded |
| `call` (type; JSON message) | `call-sessions/[id]/complete/route.ts:81-110`; `call-recordings/[id]/route.ts:162` rewrites it | `phone_number`, `recording_r2_key`, size, mime, `call_session_id`, duration, the caller's typed `note` | "Call · {m}m {s}s" and "recording available", rebuilt from the parsed JSON; every other key dropped. If the JSON does not parse: "Call" only. The typed `note` is masked | Confirmed for the phone and the key; best effort for the note |
| `voice_call` (type) | Bolna webhook, `webhooks/bolna.webhook.ts:160-207` | a headline (status and duration), then an AI summary of the conversation | the headline only (D31 (a), recommended). The summary is model-written free text and can repeat budget, income or loan figures | Confirmed if D31 (a); best effort if (b) |
| Loan note: the message **contains** `🏦 Loan Update` | `loan/route.ts:163-180` | bank, amount requested and approved, CIBIL, agent and agent contact, employment type, monthly income, existing EMIs, PAN, Aadhaar, salary, bank and property document status, free notes | "🏦 Loan Update: Loan required: X · Status: Y". X comes only from {Yes, No, Not Sure} and Y only from {Approved, In Progress, Rejected}; anything else shows "—". Every other line is dropped | Confirmed (D4, confirmed) |
| Booking note: starts with `📋 Booking Application Submitted` | the browser, through FU2 (`BookingFormModal.tsx:1381`) | author, booking number, flat, floor, **amount**, date | the header and the `• Booking No:`, `• Flat:` and `• Date:` lines only. `• Amount:` and any other line are dropped | Confirmed for the template |
| Visit-report note: starts with `🏢 Site Visit & Customer Insights` | `saveReport`, through `timelineMessage` (`siteVisitInsights.ts:422-458`) | visit, flats shown, property type, location, budget, use type, planning to purchase, loan planned, lead status, next visit. It never contains the financial profile, own contribution or SM comments | those labelled lines only; any other line dropped | Confirmed. The budget is the same value the `cp` audience card already shows (`siteVisitCpFeedback.integration` lines 253–255) |
| Legacy salesform note: starts with `📝 Detailed Salesform Submitted:` | the retired `sales-form-submit` (now 410). Template read with `git show HEAD:` | property type, location, budget, use type, planning to purchase, loan planned, lead status, **`• Remark:` (free text)**, site visit requested | the labelled lines except `• Remark:`, which is dropped (D31) | Confirmed |
| Reminder notes: `🔔 …`, `✅ Reminder completed`, `❌ Reminder cancelled`, `🗑️ Reminder deleted` | reminder routes, `reminder.service` | type, date, then the reminder's own note after the first `": "` | the header only: type and date | Confirmed. The cut is at the first `": "`, and the date labels contain none |
| Field-edit note `✏️ {label} — Edited {date}` | `LeadPersonalInfo.tsx:111` | the field's label, never its value | verbatim | Kept, reviewed |
| WhatsApp log `📱 WhatsApp sent by {name}: "{preview}"` | `whatsapp-logs/route.ts:29` | the sender, and the start of the message sent to the customer | `📱 WhatsApp sent by {name}` only (D31) | Confirmed if D31 (a) |
| Typed notes, lost and restore reasons, transfer, visit scheduled and status, reopen, import and bulk-ingestion feedback | staff through FU2; `leads/lost`, `restore`, `transfer`, `site-visits`; `lib/import/engine.ts:701,884`; `lib/ingestion/bulkInsertLeads.ts:170` | anything a person typed | verbatim, masked | **Best effort** (D32) |

#### Report restrictions against legacy notes

The report denies the Sourcing Manager its financial profile and own contribution (**Code** `siteVisitInsightsDb.ts:110-157`). The financial profile covers work profile, job location, monthly income, loan eligibility, CIBIL and preferred bank. The same facts also live elsewhere:

| Where the same facts live | Status under this plan |
|---|---|
| Loan note: income, CIBIL, bank, employment type | **Enforced**: reduced to the status summary |
| `walkin_enquiries.occupation` and `.organization` (employer), returned by `cp-enquiries` today | **Enforced only if D30 is approved.** Until then they are exposed |
| `voice_call` summary, WhatsApp preview, legacy `• Remark:` line | **Enforced only if D31 is approved** |
| Typed notes, visit notes, lost reasons | **Not enforced.** Best effort only (D32) |

So the plan claims the report's financial restriction holds for structured fields and fixed templates only. It does not claim it holds for anything a person typed.

#### Other fields

| Surface | Field | The Sourcing Manager sees | Guarantee | Step |
|---|---|---|---|---|
| Overview `enquiries`; `cp-enquiries` list and `[id]`; history | `client_phone`, `alt_phone` | D3, **needs approval**: (a) the org policy through `resolvePhone` (`CP_LINKED_LEAD`), or (c) the first 2 + last 4 of the last 10 digits (`98••••3210`) | Confirmed either way (structured) | 0a-1A puts the overview on the policy; 0a-1B everywhere |
| Same | `email` | first character + `•••` + `@domain` | Confirmed | 0a-1B |
| `cp-enquiries` list and `[id]` | `address` | null, shown as "—" (D30) | Confirmed if D30 (a) | 0a-1B |
| Same | `occupation`, `organization` (employer) | null (D30). These carry the report's work profile and job location | Confirmed if D30 (a) | 0a-1B |
| Overview `enquiries`; `cp-enquiries` | `budget`, `loan_planned`, `configuration`, `purpose`, `preferred_location`, `city`, `pin_code`, `status`, names, ids, dates, assignee names | as stored | Kept, reviewed. The `cp` card and the 🏢 note already show budget and loan planned | — |
| Overview `partner` | `phone`, `email` | `resolvePhone(…, "CP_ENQUIRY")` with the org policy | Confirmed | 0a-1A |
| Overview `partner` | `pan_number`, `gst_number`, `rera_registration_no` | as stored, to the partner's owner only (D29) | Kept, reviewed; **needs approval** | — |
| Overview `partner` | `assigned_sourcing_manager_*`, address, owner contact, audit columns | as stored | Kept, reviewed (partner-level data; the caller owns the partner) | — |
| Overview `siteVisits` | `notes` | masked | Best effort | 0a-1B |
| Overview `siteVisits` | dates, status, `created_by`, `role`, `client_name` | as stored | Kept, reviewed | — |
| Overview `bookings` | `id`, `booking_number`, `lead_id`, `created_at`, `booking_status`, `booking_date`, `expected_registration_date`, `expected_disbursement_date` | as stored, only for leads they effectively own | Kept, reviewed. No amount is selected (**Code** `overview/route.ts:148-152`). The disbursement date shows that a loan exists, not its size, and CP Chat reads it | 0a-1B (row filter) |
| Report card (Phase 1) | the `cp` audience | unchanged: no financial profile, no own contribution | Confirmed (D2) | 1 |
| Reminder strip (Phase 1) | `{ remindAt, type }` | those two only | Confirmed | 1 |
| Attachments | metadata | only on follow-ups the projection shows as a typed note or a call. Hidden on loan, booking, report, reminder and excluded parents. File names masked | Confirmed for the parent rule; best effort for file names, which can carry a name or a number | 1 |
| Attachments | download | only after the 0a-2 route check: organization, the parent's lead, the viewer, and the parent kind visible to them | Confirmed | 0a-2 |
| Call recordings | playback | none until D24 | Confirmed | — |

Separate stores (WhatsApp conversations, `caller_follow_ups`) are out of scope (D25).

#### Test fixtures

All values are synthetic, seeded on disposable databases only. No real customer data is used.

| Fixture | Planted in | Expected for the Sourcing Manager |
|---|---|---|
| PAN-like `ABCDE1234F` | typed note, loan note, attachment file name, partner `pan_number` | masked in notes and file names; absent from the loan note; partner PAN as stored (D29) |
| Aadhaar-like `1234 5678 9012` | typed note, loan note | masked; absent from the loan note |
| Bank-account-like 14 digits | typed note, loan note's notes line | masked; absent from the loan note |
| CIBIL: `CIBIL Score: 765` in the loan note, `cibil 765` typed | loan note, typed note | absent from the loan note. In the typed note it **stays visible**: this test pins the best-effort limit so nobody reads it as a guarantee |
| Income and EMI: `Monthly Income: 85000`, `EMI 12,500` | loan note, typed note, voice summary | absent from the loan note and, with D31 (a), from the voice row. The typed note keeps the short figure: the same limit test |
| Phones: `9876543210`, `+91 98765 43210`, `98765-43210`, `09876543210` | `client_phone`, `alt_phone`, typed note, call JSON, visit note, WhatsApp preview | structured fields: the D3 mask; call JSON: absent; free text: masked |
| Emails: `a.b+c@example.test` | `email`, typed note | masked |
| Recording key `recordings/<org>/<session>.webm` | call JSON | absent. A deep scan finds neither `recording_r2_key` nor the value |
| Loan amounts: `Amount Requested: 45,00,000` | loan note | absent |
| Booking amount: `• Amount: 12500000` | booking note | line absent |
| Address, occupation, employer | `walkin_enquiries` | null with D30 (a) |
| Forged headings: typed notes starting `🏦 Loan Update`, `📋 Booking Application Submitted`, `🏢 Site Visit & Customer Insights` with extra lines | typed notes | reduced to allow-listed lines; never more text than the original |

**Deep-scan test.** Serialise the whole JSON response (overview, history, `cp-enquiries`, and later the interactions route). Assert that none of the seeded sensitive values appears, except the two short figures that the limit test expects.

### 11.10 How each Sourcing Manager reaches a lead: partner-level and lead-level owner

**The case.** Partner P is assigned to Sourcing Manager **A**. Lead L under P is stamped to Sourcing Manager **B** (`w.sourcing_manager_id = B`), so B is L's effective owner. Intake stamps most CP leads (memory `cp-reassign-intake-stamps`). In test, 5 leads have two different owners (**Test DB**).

**Today (Code):**

| Surface | A (owns the partner) | B (owns the lead, not the partner) |
|---|---|---|
| "CP Linked with Leads" list, `GET /api/cp-enquiries` | not L (effective rule, `cp-enquiries/route.ts:327-331`) | L |
| Drawer, `GET /api/cp-enquiries/[id]` | L → 403 (lead-level rule, `[id]/route.ts:106-111`) | L |
| Overview and Follow-ups tab for P | **every** lead, L included, with L's follow-ups | 404 (partner-level entry) |
| CP Chat for P | yes | no (partner-level) |
| CP Feedback threads on L | readable (either-rule) | readable (either-rule), but no screen shows them, because CP Chat for P is closed to B |
| L's follow-up history | through the overview | **nowhere** |

So L's effective owner has no history of L anywhere, while the partner's owner sees L's history although L is not theirs.

**Proposed (D26, needs approval; recommended in 0a-1B):**

| Surface | A after 0a-1B | B after 0a-1B |
|---|---|---|
| List | not L (unchanged) | L (unchanged) |
| Drawer, `cp-enquiries/[id]` | L → 404 (effective rule; 404, so ids cannot be probed) | L, customer fields per 11.9 |
| Overview for P | P without L: L's enquiry, visit notes, follow-ups and bookings are filtered out | still 404. B gets no partner profile and no other lead of P |
| **L's history:** new `GET /api/cp-enquiries/[id]/history` | 404 | L only: L's projected follow-ups and visit notes, in the overview's `followUps` and `siteVisits` item shape, so the Follow-ups tab renderer is reused |
| CP Feedback threads on L | hidden (effective rule, D23) | read and reply through the existing CF1 `?leadId=L` scope, mounted in the drawer |
| CP Chat for P | yes (partner-level, unchanged) | no (unchanged) |
| Phase 2 | — | the drawer's History section becomes the shared timeline (C) for every Sourcing Manager |

**Why a per-lead route, not a lead-scoped overview.** The overview is a partner document: the partner's identity, a summary of every lead, and bookings. Opening it to B, even filtered, would show B the partner profile and counts. The history route returns one lead and nothing about the partner. It uses the same rule (`isEffectiveOwner`) and the same projection, so it adds no new access rule.

**Route contract (proposed):**
- `GET /api/cp-enquiries/[id]/history`, behind the central gate with Sourcing Manager as the only allowed role. Staff use Lead Details and get 403.
- 404 unless the caller is the effective owner of lead `[id]` in their own organization. That covers a missing lead, another organization's lead and a lead owned by someone else.
- Response: `{ success, data: { leadId, followUps, siteVisits, truncated } }`, newest first, 100 of each at most. Every item goes through the projection and carries `kind` and `redacted`.
- No writes and no polling: fetched when the drawer opens and on focus.
- Phase 1's interactions route later covers the same need. The history route stays until Phase 5 retires it, with your approval.

**Non-CP leads (D6, needs approval; your IDE prompt's default is yes).**

A lead with no partner but a lead-level Sourcing Manager is effectively owned, yet no sourcing screen shows it. There are 3 such leads in test; production is UNKNOWN.
- The list keeps only CP sources: `TRIM(w.source)` must match a CP value (**Code** `cp-enquiries/route.ts:321-323`).
- `[id]` answers 404 for non-CP sources (**Code** `[id]/route.ts:97-100`).
- CP-source leads with no partner linked (96 in test) are already listed when the caller is their lead-level owner, because the partner join is a LEFT JOIN (**Code** `cp-enquiries/route.ts:109`).

The entry point if D6 is approved:
- The "CP Linked with Leads" tab (`assigned-cps`, `sourcing/page.tsx:55`) lists those leads, with a "No partner" badge and a filter chip.
- The list's Sourcing Manager branch becomes `(CP source AND effective owner = me) OR w.sourcing_manager_id = me`. Staff branches are unchanged.
- `cp-enquiries/[id]` and `/history` accept a non-CP lead only for its Sourcing Manager owner. Staff keep the 404 for non-CP leads, because they use Lead Details.
- These leads have no CP Feedback (C1: a thread needs a partner) and no CP Chat.

If D6 is refused, those leads stay invisible to Sourcing Managers. The confirmed rule then grants access that no screen uses (section 20.4, U2).

```mermaid
flowchart TB
  subgraph ENTRY["Proposed: how each Sourcing Manager reaches lead L"]
    A["A: owns partner P"] --> LA["CP Linked with Leads: only leads A effectively owns"]
    A --> OVA["overview for P: L filtered out"]
    A --> CHA["CP Chat for P"]
    B["B: stamped on lead L"] --> LB["CP Linked with Leads: L listed"]
    NC["non-CP lead stamped to B, if D6"] --> LB
    LB --> DR["drawer: GET /api/cp-enquiries/L"]
    DR --> HI["History: GET /api/cp-enquiries/L/history"]
    DR --> TH["CP Feedback for L: GET /api/cp-feedback?leadId=L"]
    B -.->|"404"| OVB["overview for P"]
    HI --> OWN{"isEffectiveOwner of L?"}
    OWN -->|"no"| X["404"]
    OWN -->|"yes"| PJ["sourcingProjection.ts: L only"]
  end
```

**Tests (0a-1B).** One seeded partner P owned by A, lead L stamped to B, an inheriting lead M (no stamp), and, with D6, a non-CP lead N stamped to B.

| Case | A (owns the partner) | B (owns the lead) |
|---|---|---|
| List | L absent, M present | L present, M absent |
| `cp-enquiries/[id]` for L | 404 | 200, fields per 11.9 |
| `cp-enquiries/[id]/history` for L | 404 | 200: only L's rows, projected. Assert every returned `lead_id` is L |
| `cp-enquiries/[id]/history` for M | 200 | 404 |
| Overview for P | 200. L and every row of L absent; `counts` exclude L | 404 |
| CF1 `?leadId=L` | 404 | 200 with L's threads |
| CF1 `?cpId=P` | no thread on L | only threads on L |
| CF7 unread | L's threads not counted | counted |
| `notifyThread` on a new thread on L | not notified | notified |
| Non-CP lead N (if D6) | 404 everywhere | listed; drawer 200; history 200; no thread option |
| A third Sourcing Manager C | 404 for L, M, N and P | — |
| Another organization's lead or partner | 404 | 404 |
| B deactivated, or B's session revoked | — | refused by `requireSession` |

### 11.11 Exactly six roles: allow-list inventory and deny by default

**Today (Code):**
- `requireSession` admits any role string in a valid cookie (`serverAuth.ts:182`). Every follow-up, reminder and attachment route calls it with no role list. A session whose role is `caller`, `telecaller`, `closing manager`, `channel partner manager` or `senior sales manager` therefore passes them.
- `requireRoles` normalises case, spaces and underscores, then checks a list (`serverAuth.ts:254`). Nothing refuses a legacy value that a list happens to name.
- Middleware role-checks `/dashboard` pages only. For `/api/*` it runs the CSRF check and passes the request on (`middleware.ts:21`, `60-61`).
- Super admin is a platform role with no organization (memory `super-admin-is-platform-level`). `/api/platform/*` checks it through `requireSuperAdmin`, but several tenant routes also accept it by name.

**Allow-lists that name a value outside the six.** "In scope" means this plan touches the file.

| File:line | List | Values outside the six | In scope | Change | Step |
|---|---|---|---|---|---|
| `lib/cpFeedback.ts:27-29` | `CREATE_ROLES`, `USE_ROLES` | senior sales manager | yes | remove | 0a-1B |
| `components/cpFeedback/useCpFeedback.ts:259-260` | client copy of the same sets | senior sales manager | yes | remove (display only; the server decides) | 0a-1B |
| `lib/cpFeedback.ts:523` | push deep-link target | senior sales manager | yes | remove | 0a-1B |
| `channel-partners/[id]/chat/route.ts:958` | admin action in CP Chat | super admin | yes (a CP Chat host) | remove | 0a-1B |
| `reminders/route.ts:205` | whole-site reminder read | super admin | yes | remove | 0a-1A |
| `reminders/process/route.ts:37` | manual run with a session | super admin | yes | remove; the cron secret and the token are unchanged | 0a-1A |
| `reminders/[id]/route.ts:92`, `299` | admin override | super admin | yes | remove | 0a-2 |
| `lib/siteVisitInsights.ts:451`, `454` | `SITE_VISIT_WRITE_ROLES`, `FINANCIAL_ROLES` | senior sales manager | yes (report card) | remove | 0a-2 |
| `lib/siteVisitInsightsDb.ts:48` | `SUPERVISOR_ROLES` | senior sales manager | yes | remove. The label map at line 46 stays, because it only renders old rows | 0a-2 |
| `lib/leadAuth.ts:18-32` | `LEAD_ASSIGNABLE_ROLES`, `RECEPTIONIST_ASSIGNABLE_TARGETS` | senior sales manager | no (lead assignment) | listed only (D27) | — |
| `lib/salesManagerAvailability.ts:28-31` | busy-tracking bypass | senior sales manager | no | listed only (D27) | — |
| `leads/deal-stages/route.ts:71`, `74`; `leads/[id]/deal-stage/route.ts:89`, `239`, `241`; `DealStageTimeline.tsx:178` | deal-stage gates | super admin, senior sales manager | no | listed only (D27) | — |
| `sm-ai-chat/route.ts:41` | `SM_ROLES` | senior sales manager | no | listed only (D27) | — |
| `hr/analytics/route.ts:235`, `users/sales-manager/route.ts:43` | report filters, not gates | senior sales manager, management | no | listed only | — |
| `attendance/` mark, status, heartbeat, log-activity, checkout, my-periods, my-sessions, remark | attendance gates | caller, telecaller, channel partner manager | no | listed only (D27). The caller dashboard depends on them | — |
| `auth/signup/route.ts:40-50`, `platform/organizations/route.ts:87` | role pickers | caller, closing manager, senior sales manager | no | listed only (D27). They still create such accounts | — |
| `middleware.ts:168` | caller dashboard branch | caller | no | listed only (D27) | — |

**Proposed central gate (recommended; its scope is D27).**
- **New `src/lib/crmRoles.ts`:**
  - `CRM_ROLES`: the six normalised names.
  - `toCrmRole(raw)`: returns one of the six, or `null`.
  - `requireCrmSession(allowed?)`: runs `requireSession`; answers 403 `ROLE_NOT_SUPPORTED` when the role is not one of the six; answers 403 `FORBIDDEN` when it is not in `allowed`; then checks that the session carries an organization.
- **No new role.** Normalisation is the existing one (trim, lower case, `_` → space). So `Site_Head` and `site head` both pass, and `Senior_Sales_Manager` is refused.
- **Applied in the step that touches each route:**
  - 0a-1A: FU1, FU9 GET, FU7, FU8, RM1 GET, the RM3 session path, the overview.
  - 0a-1B: CP Feedback (`gateViewer`), the `cp-enquiries` list, `[id]` and `assignment-history`, the new history route.
  - 0a-2: FU2–FU6, FU9 POST, RM1 POST, RM2, `/api/loan`, call recordings.
  - Phase 1: the interactions route.
- **Local lists stay underneath** and lose their legacy values, so a route that forgets the gate still refuses them.
- **Super admin** is refused on every tenant route above, because it has no organization. It keeps `/api/platform/*`. On FU1 it moves from 500 to 403.

**Not proposed without approval (D27):** putting the gate in front of every tenant `/api/*` route, or in middleware. That would cut the caller dashboard and the attendance routes for caller, telecaller and channel partner manager accounts, and the signup and platform pickers still create such accounts. Count users by role on production first (D18). Test has 0 senior sales managers and no caller, telecaller, closing manager or channel partner manager account (**Test DB**, section 8.3); production is UNKNOWN.

**Negative tests.** They run in 0a-1A, 0a-1B and 0a-2, on every route the step touches. Each uses a signed session whose role column holds an unsupported string. These strings are inputs, not roles: no fixture behaves differently per value, and no role code is added.

| Input role string | Expected |
|---|---|
| `senior sales manager`, `Senior_Sales_Manager`, ` SENIOR SALES MANAGER ` | 403 `ROLE_NOT_SUPPORTED`; zero rows returned; zero rows written (row counts asserted, not just status) |
| `caller`, `telecaller`, `closing manager`, `channel partner manager`, `management` | the same |
| `super admin` with no organization; `super_admin` with an organization stamped | the same, never 500 |
| `""`, `admin2`, `administrator`, `sourcing`, `hr manager` | the same |
| Positive controls: `Admin`, `site_head`, `Sales Manager`, `sourcing_manager`, `HR`, `Receptionist` | the result the A, B, B′ and C tables give that role |

A unit test also reads every role list in the in-scope files and fails if a value outside the six appears.

---

## 12. Failure-mode and risk register ★ review first

Risk ids carry an `R-` prefix so they never clash with the audit's S1–S9 and F1–F7.

**Status** is one of:
- **Existing** — confirmed in the code (or test DB) today, before any merge work.
- **Regression risk** — could be introduced by the merge; prevented by the design and tests listed.
- **Needs runtime** — the code suggests it, but only running it can confirm.
- **UNKNOWN** — cannot be checked without access we do not have.
- **N/A** — considered and does not apply.

Severity: Critical, High, Medium, Low. Probability is how likely it is to occur in normal use.

### A. Security and authorization

| ID | Scenario | Root cause | Affected | Impact | Sev | Prob | Detection | Prevention | Recovery | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| R-A1 | Any signed-in user, Sourcing Managers and HR included, reads every follow-up in the organization, including loan figures and call-row phone numbers | FU1 checks the session only (N5, S1) | FU1, 4 dashboards | Customer financial and contact data exposed to unrelated staff | Critical | High | Role-matrix route test | 0a-1A: the A table (section 11.8): org-wide for admin, site head and receptionist; `canEditLead` for the sales manager; everyone else refused | None for past reads | Existing (Code). **Ran**: in the 0a-1 baseline every seeded organization role, HR and Sourcing Manager included, read all of the organization's rows |
| R-A2 | A user writes a note, reminder or attachment on a lead they cannot open | No lead check in FU2, RM1 POST, FU4 (S2) | FU2, RM1, FU4 | Tampering, misleading history | High | Medium | Route tests | 0a-2: `canEditLead` or org-wide role before insert | Delete the rows by hand | Existing (Code) |
| R-A3 | Author name spoofed | Author taken from the request body in FU2, FU9 and `/api/loan` (S3) | `follow_ups.created_by_name` | Wrong attribution, audit trail unreliable | High | Medium | Route test posting a fake name | 0a-2: author from the session | Past rows cannot be corrected reliably | Existing (Code) |
| R-A4 | Attachment downloaded by guessing an integer id | FU5 GET checks the session and org only (S4) | FU5 | Documents from other leads exposed within the org | High | Medium | Route test | 0a-2: join through the follow-up to the lead and check access (staff: `canEditLead` or org-wide; Sourcing Manager: effective owner and parent kind visible) | None for past reads | Existing (Code) |
| R-A5 | Reminder events carry the customer phone to every client in the org | `broadcastReminderCreated/Due/Updated` on `org:<id>` (S5) | RM1–RM3 | Phone numbers reach users who cannot open the lead | High | High | Inspect the realtime payload | 0a-1A: per-user channel (N15), no phone in payload | None for past events | Existing (Code) |
| R-A6 | The CP overview returns unmasked phones and email, every lead of the partner with unfiltered follow-up text (loan figures, call phones, recording keys, internal messages), and accepts deactivated sessions | No `resolvePhone`; partner-only rule; no type filter; `getServerSession` (N3) | FU12, CP Chat, Follow-ups tab | Contact and financial data beyond the owner's leads and the phone policy | High | High | Route test; deep scan of the JSON for seeded digits and `recording_r2_key` | 0a-1A: `resolvePhone`, `requireSession`, generic error, the six-role gate. 0a-1B: effective-owner filter per lead, the projection (11.9), the D3 mask | n/a | Existing (Code) |
| R-A7 | Internal error text returned to the client | `err.message` in FU7, FU8, FU9, FU12 | 4 routes | Schema details leak | Low | Medium | grep | 0a-1A: generic messages | n/a | Existing (Code) |
| R-A8 | A demoted user keeps the old role until the cookie expires | `/api/employees` does not revoke sessions on role change (N13) | All routes | Stale privileges | Medium | Low | Test: change role, reuse cookie | 0a-2: revoke as `/api/settings/employees` does | Force logout | Existing (Code) |
| R-A9 | A Sourcing Manager sees another Sourcing Manager's lead in the overview or the timeline | Wrong rule, or filtering in the client | Overview (0a-1B), new route | Cross-owner exposure | Critical | Low | Matrix test: a non-owner gets 404; the partner-level owner does not see a lead stamped to someone else | Server-only audience; single rule in `sourcingOwnership.ts`; no client filter | Revert 0a-1B / Flag OFF | Regression risk |
| R-A10 | The Sourcing Manager projection lets through something it should cut: loan detail, a phone, a recording key, report financials or an internal message | A kind not on the allow-list, or a projection built from the staff one | Overview, new route | Exposure against an existing restriction | High | Medium | Projection unit tests per row of the field-level matrix; the fixtures of 11.9; deep-scan integration test; snapshot test | Allow-list projection that fails safe (11.9); one module for B, B′ and C; report financials stay off (D2) | Revert 0a-1B / Flag OFF | Regression risk |
| R-A11 | Switching CP Feedback to the effective rule removes the partner-level Sourcing Manager's access on mismatched leads | Intended rule change (0a-1B) | 5 leads in test, 0 threads | Someone loses a view they had | Medium | Certain | Pre-switch count query | Announce; run the count on production first; ship with the overview filter so the two agree | Revert the rule | Regression risk (intended) |
| R-A12 | A user thinks "Team note only" hides the note from the Sourcing Manager | Under your rule the Sourcing Manager reads every note; the label suggests privacy | Composer | Something meant to be internal is read by the Sourcing Manager | High | Medium | Usability check | Label "Team note: the Sourcing Manager can read it but is not notified"; the toggle resets to OFF after each send | None for past reads | Regression risk |
| R-A13 | A message meant as a team note is sent to the Sourcing Manager as a thread | Toggle left ON | Composer | Wrong-audience notification | Medium | Medium | Usability check | Clear ON indicator naming the Sourcing Manager; reset after send | Author deletes the thread (soft) | Regression risk |
| R-A14 | Senior Sales Managers are sent to `/` by middleware | No branch for the role (N14) | Middleware | Role cannot work; 0 users in test | Low | UNKNOWN in production | Count users by role on production (D18) | D8 confirmed: not a CRM role. The central gate refuses it on every route this plan touches; it is removed from the in-scope allow-lists, CP Feedback's included (11.11). Out-of-scope lists wait for D27 | n/a | Existing (Code) |
| R-A15 | A sensitive value written in an ordinary note reaches the Sourcing Manager | Free text cannot be redacted reliably | Overview, new route | Partial exposure | Medium | Medium | The fixtures of 11.9, including the limit test that pins what still gets through | Templates reduced to allow-listed lines; mask phone-, PAN-, Aadhaar- and account-like strings and emails; document the limit; never claim the report restriction holds for free text | None for past reads | Regression risk. Residual **not yet accepted**: needs your approval (D32) |
| R-A16 | A Sourcing Manager screen breaks because an overview field changed | Overview response edited in 0a-1B | `AssignedChannelPartnersView`, `CpChatPanel` | Broken tab or chat | Medium | Low | Contract test: every field either consumer reads is present (section 11.7) | Additive changes only | Revert 0a-1B | Regression risk |
| R-A17 | Another organization's partner is read by id | `GET /api/channel-partners/[id]` has no organization filter (N21) | Partner detail | Cross-tenant read of partner data | High | Low | Route test with two organizations | Separate fix, needs approval; not part of the merge | n/a | Existing (Code) |
| R-A18 | A Sales Manager reads, through the overview's staff branch, follow-ups of partner leads they cannot open | Staff branch unfiltered (N23) | FU12 | Undoes the 0a-1A narrowing of A | High | Medium | Route test: a Sales Manager reads a partner lead outside `canEditLead` | D28: limit `followUps` and `siteVisits` to `canEditLead` leads for Sales Managers (0a-1B) | n/a | Existing (Code) |
| R-A19 | A session with a role outside the six reads or writes follow-ups, reminders or attachments | `requireSession` admits any role; middleware does not role-check `/api/*` (N22) | FU1–FU9, RM1–RM3 | Unsupported accounts act as staff | High | Low (no such account in test; production UNKNOWN) | The negative role tests (11.11) | The central gate in each step (11.11); legacy values removed from in-scope lists | n/a | Existing (Code) |
| R-A20 | The effective owner has no screen for a lead's history | Lead-level owner without the partner; non-CP leads unlisted (N25) | Sourcing dashboard | The confirmed rule is not met | Medium | Certain (5 + 3 leads in test) | The owner tests (11.10) | D26 history path; D6 entry point | n/a | Existing (Code) |
| R-A21 | `cp-enquiries` gives Sourcing Managers the customer's phone, email, address, occupation and employer | Only partner phones are resolved (`cp-enquiries/route.ts:61`) (N24) | List, `[id]`, drawer | Contact data exposed; the report's work-profile restriction bypassed | High | High | Deep-scan test | 0a-1B: the D3 mask, the email mask, D30 | n/a | Existing (Code) |
| R-A22 | An AI voice-call summary, a WhatsApp preview or a legacy Remark line carries figures or numbers | Model-written or customer-facing free text | Overview, history, timeline | Partial exposure | Medium | Medium | The fixtures of 11.9 | D31: headline only | n/a | Regression risk |
| R-A23 | An attachment file name carries a name or a number | Uploader-chosen names | Timeline metadata | Partial exposure | Low | Medium | Fixture | Hidden on loan, booking, report and reminder parents; names masked (best effort) | n/a | Regression risk |

### B. Data integrity

| ID | Scenario | Root cause | Affected | Impact | Sev | Prob | Detection | Prevention | Recovery | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| R-B1 | Follow-ups and attachments point at rows that no longer exist | No foreign key on `follow_ups.lead_id` or `follow_up_attachments.follow_up_id` | 88 follow-ups, 2 attachments (test) | Ghost history | Low | Certain (test) | Integrity query | Timeline joins the lead; cleanup only through a reviewed migration | n/a | Existing (Test DB) |
| R-B2 | Upload or delete stops halfway | R2 before DB on upload (no transaction) and on delete (N10) | FU3, FU4, FU5 | Orphan objects, or rows pointing at nothing | Medium | Low | Integrity query against R2 listing | 0a-2: on delete, DB row first then R2; on upload, insert in one transaction after the upload and remove the object if it fails | Manual cleanup | Existing (Code) |
| R-B3 | Empty follow-up saved | FU2 checks `message == null` only (N7) | FU2 | Noise | Low | Low | Route test | 0a-2: reject blank text | Delete | Existing (Code); 1 row in test |
| R-B4 | Import rollback leaves data behind or fails | It skips attachments, reminders and CP Feedback; RESTRICT/NO ACTION keys block lead deletion (N11) | `import/engine.ts` | Partial rollback | Medium | Low | Integration test | Out of scope for the merge; listed for a separate fix | Manual | Existing (Code) |
| R-B5 | A report shows three times: note, card and CP message | Every submit and every edit adds a note; first submit adds a CP message (N19) | Timeline | Clutter, confusion | Medium | High | Fixture test | Phase 3: one card per report; the notes stay in the table but are folded into the card in the timeline | Flag OFF | Regression risk |
| R-B6 | Deleting a user deletes their reminders | `lead_reminders.assigned_user_id` ON DELETE CASCADE | Reminders | Lost reminders | Medium | Low | FK query | Out of scope; users are normally deactivated, not deleted | Restore from backup | Existing (Test DB) |
| R-B7 | Changing note text breaks lead tables, AI and analytics | 10 parsers read the message text | 10 files | Broken tables | High | Medium if text changes | Parser fixtures | No message text changes anywhere in this plan | Revert | Regression risk |
| R-B8 | A retry creates a duplicate thread or reply | No idempotency key on CP Feedback (N8) | CF1, CF3 | Duplicates, double notifications | Medium | Medium | Retry test | Phase 4: nullable `client_message_id` + partial unique index; until then no automatic retry | Author deletes | Existing (Code) |
| R-B9 | `follow_ups.organization_id` or `created_at` is NULL in production | Both columns are nullable (0 NULLs in test) | Timeline, tenant filter | Rows missing or mis-ordered | Medium | UNKNOWN | Count query on production | Filter by org (a NULL org is excluded); order NULL `created_at` last | n/a | UNKNOWN (production) |

### C. Concurrency and sync

| ID | Scenario | Root cause | Affected | Impact | Sev | Prob | Detection | Prevention | Recovery | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| R-C1 | Several pollers hit the server for one panel | `followUpSync` (4 s) + CP delta (2 s) + unread (30 s) + the new poll | Lead Details | Load, flicker | Medium | High | Network panel count | With the flag ON, the panel's own poller replaces `followUpSync` and the CP delta for that lead | Flag OFF | Regression risk |
| R-C2 | Page state and timeline disagree | The composer writes through page-level `onSendFollowUp`; the timeline fetches separately | Lead Details, lead table | Missing or duplicate items | Medium | Medium | Component test | Merge by `key` and `clientMessageId`; page state still updated so the lead table stays right | Refresh | Regression risk |
| R-C3 | The delta misses a row that committed late | `created_at` is set at transaction start, before commit | New route | Item appears at the next manifest check, within 30 s | Low | Low | Delayed-commit test (17.7) | 5 s overlap; the manifest check finds any new id in the loaded window (10.1) | Automatic | Regression risk |
| R-C4 | A hard-deleted or in-place-edited follow-up lingers, on any loaded page | `follow_ups` has no `updated_at` or `deleted_at`; a delta cannot see deletions or edits | New route | Stale item | Low | Low | Scenario tests (17.7) | Manifest check every 30 s, on focus and on hints: ids missing from the window are removed, changed versions refetched (10.1). Page-1 refresh is not relied on | Automatic | Regression risk |
| R-C5 | Two processor runs fire the same reminder | `FOR UPDATE SKIP LOCKED` runs outside a transaction (F5) | RM3 | Double popup and push | Medium | Low | Concurrency test | Phase 3: one transaction per claim | n/a | Existing (Code); Needs runtime |
| R-C6 | An event is sent for a change that is then rolled back | Broadcast and dispatch inside the transaction (F4) | RM3 | Phantom notification | Low | Low | Fault-injection test | Phase 3: send after commit | n/a | Existing (Code); Needs runtime |
| R-C7 | Items out of order around midnight or in another timezone | `pg` parses timestamps in the Node timezone (IST locally, UTC on Neon) | New route | Wrong order | Medium | Medium | Test in both timezones | `isoSql` in SQL, never `Date` in Node | Fix and redeploy | Regression risk |
| R-C8 | Two people edit the same thread at once | Last write wins on edit | CF2 | Minor | Low | Low | n/a | Unchanged | n/a | N/A |
| R-C9 | A failing source looks like a deletion | The client treats items absent from a failed response as gone | Timeline | History vanishes for a while | Medium | Low | Fault-injection test (17.7) | Absence is never deletion: the source's items are kept and its manifest is skipped while it is `unavailable` | Automatic on recovery | Regression risk |
| R-C10 | The reminder strip shows a reminder that was completed, cancelled, deleted or rescheduled | The strip is not reconciled | Strip | Wrong next date | Low | Medium | Scenario tests (17.7) | Strip digest every poll; the strip is replaced whole | Automatic | Regression risk |
| R-C11 | A realtime event is missed | The org listeners do not connect today; networks drop | Staff hosts | Delay only | Low | High | Every sync test also runs with realtime off | Realtime is a hint; correctness comes from the delta and the manifest | Automatic | Regression risk |
| R-C12 | Manifest checks cost too much on a long history | The window grows as the user scrolls back | New route | Load | Low | Low | Round trips counted; window cap | At most 3 aggregate queries in parallel; reset above 500 items per source; interval tunable | Automatic | Needs runtime |

### D. Notifications and realtime

| ID | Scenario | Root cause | Affected | Impact | Sev | Prob | Detection | Prevention | Recovery | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| R-D1 | Every user in the org gets the reminder-due popup | Dashboards do not filter by assignee (F1) | `dashboard/page.tsx:602`, `sales/page.tsx:559` | Noise, data exposure | High | High | Two-user test | 0a-1A: per-user channel plus an assignee check | n/a | Existing (Code) |
| R-D2 | A follow-up retry sends the push twice | Push id contains `Date.now()` (N8) | FU2 | Duplicate push | Low | Medium | Retry test | Phase 4: push id from the follow-up id | n/a | Existing (Code) |
| R-D3 | Inactive users are notified | `notifyThread` does not check `is_active` (N12) | CF1, CF3 | Push to a departed employee's device | Medium | Low | Test | 0a-1B | n/a | Existing (Code) |
| R-D4 | A different set of people is notified after the rule switch | Either → effective | `notifyThread` | Expected change | Low | Certain | Test | Announce | Revert | Regression risk (intended) |
| R-D5 | A push deep link does not open the lead | `dashboard/page.tsx:804` reads only `tab` (F2) | CP Feedback pushes | Lands on the dashboard | Medium | High | Manual | Phase 4: read `leadId` and open the right host | n/a | Existing (Code); Needs runtime |
| R-D6 | The follow-up push goes to the wrong person | `pushFollowUp` resolves the assignee **by name** | FU2 | Wrong recipient on name collisions | Medium | Low | Test with two equal names | Phase 4: resolve by `assigned_to_user_id` | n/a | Existing (Code); Needs runtime |
| R-D7 | Toggle OFF notifies the Sourcing Manager | Wrong wiring | Composer | Breaks the confirmed rule | Medium | Low | Test | Toggle OFF uses FU2 only | Flag OFF | Regression risk |
| R-D8 | Dead realtime call kept | `broadcastFollowUp` is a no-op still called from 5 places | Code health | Confusion | Low | n/a | grep | Phase 5 cleanup | n/a | Existing (Code) |

### E. Performance and availability

| ID | Scenario | Root cause | Affected | Impact | Sev | Prob | Detection | Prevention | Recovery | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| R-E1 | The timeline is slow to open | Neon round trips (about 82 ms each, a past measurement, not re-measured) multiplied by query waves | New route | Slow panel | Medium | Medium | Server timing header | About 3 waves; attachments joined with LATERAL | Flag OFF | Needs runtime |
| R-E2 | The connection pool runs out | Pool max 25; per-request parallel queries × concurrent users | All routes | 503s | High | Low | Pool metrics | At most 3 parallel queries per request | Flag OFF | Needs runtime |
| R-E3 | FU1 keeps growing | No pagination on the organization-wide list | 4 dashboards | Slow load | Medium | Medium | Response size | Out of scope (only scoped in 0a-1A) | n/a | Existing (Code) |
| R-E4 | One failed source blanks the panel | `Promise.all` would fail everything | New route | Empty panel | Medium | Low | Fault-injection test | `Promise.allSettled`; per-source status; `statement_timeout` | Automatic | Regression risk |
| R-E5 | CP Feedback tables are missing in an environment | Migration not applied | New route | 503 | Medium | Low | `setup_pending` status | Source status, not a failure | Apply the migration | Regression risk |
| R-E6 | Production volume is much larger than test | Only test data was measured | Query plans | Unknown | Medium | UNKNOWN | EXPLAIN on production (read-only, needs authorization) | Indexes exist on every source | n/a | UNKNOWN |

### F. Migration, rollout and compatibility

| ID | Scenario | Root cause | Affected | Impact | Sev | Prob | Detection | Prevention | Recovery | Status |
|---|---|---|---|---|---|---|---|---|---|---|
| R-F1 | Report messages never reach CP Feedback | 12-09 not applied anywhere (N19) | Phase 3 | Feature silently off | Medium | Certain until applied | Column check | Apply to test, then production with approval | n/a | Existing |
| R-F2 | Phase 3 builds on uncommitted work | 82 uncommitted entries on the branch | Everything | Lost or mixed work | High | Medium | `git status` | Branch cleanup before Phase 3 (your action) | Stash or patch backup | Existing |
| R-F3 | Production schema differs from test | Production not queried | All phases | Failures only in production | High | UNKNOWN | Read-only schema diff | Authorized read-only check before each migration | n/a | UNKNOWN |
| R-F4 | Client and server disagree on the flag | Flag read in two places | Hosts | Mixed UI | Medium | Low | Test | The server returns the flag in the response; the client follows it | Flag OFF | Regression risk |
| R-F5 | Turning the flag OFF loses something | Writes changed by the merge | All | Data loss | High | Low | Rollback drill | Writes do not change; OFF only swaps the read UI | n/a | Regression risk |
| R-F6 | External integrations break | `v1/followups` shape changed | FU10 | Integration failure | Medium | Low | Contract test | FU10 untouched | Revert | Regression risk |
| R-F7 | Endpoints with no caller stay reachable | FU8 and FU9 (N9) | Security surface | FU9 GET returns the whole org | Medium | Low | grep | 0a-1A: fix FU9 GET scoping; Phase 5: retire both once usage is confirmed absent | n/a | Existing (Code) |
| R-F8 | The Phase 4 migration locks a table | Index build on a busy table | `cp_feedback`, `cp_feedback_replies` | Write stall | Low | Low | Lock monitoring | Nullable column add (metadata only); `CREATE UNIQUE INDEX CONCURRENTLY` | Drop the index | Regression risk |
| R-F9 | Every Channel Partner edit fails | `$` lost in the uncommitted `updateSql` (N1) | `channel-partners/[id]` PATCH | Partner edits and reassignment broken | High | Certain if shipped | Integration test | Fixed separately; 3 regression cases added | n/a | **Ran**: reproduced (500, `uuid = integer`), fixed, 12/12 pass on a disposable DB |

---

## 13. Confirmed existing security issues

### 13.1 Re-checked in the working tree

The audit's findings S1–S9 and F1–F6 were re-read against the current code. Every one is still present (**Code**). F7 (the form's collapsible sections) comes from memory and was not re-run.

| ID | Issue | Severity | Planned in |
|---|---|---|---|
| S1 / N5 | Any signed-in role reads all follow-ups in the organization, through FU1 and FU9's GET | High (Critical given N6) | 0a-1A |
| S2 | Notes, reminders and attachments can be written on any lead in the organization | High | 0a-2 |
| S3 | Note author name comes from the request body (also `/api/loan`) | High | 0a-2 |
| S4 | Attachments can be uploaded to or downloaded from any follow-up by integer id | High | 0a-2 |
| S5 | Reminder events broadcast the customer phone org-wide; `GET /api/reminders` returns it unmasked | High | 0a-1A |
| S6 | `followup.created` broadcasts the full row, including text, on the org channel | Medium | 0a-1A (D19 = yes as the default in use; needs approval) |
| S7 | The overview returns full note text, of every type, to the partner-level Sourcing Manager for every partner lead | Medium | 0a-1A (phones, session), 0a-1B (per-lead filter and projection) |
| S8 | `whatsapp-logs` POST writes a note for an unchecked `lead_id` | Medium | Separate fix; not part of the merge |
| S9 | Error text returned to clients | Low | 0a-1A |
| N3 | Overview phones and email unmasked; `getServerSession` accepts deactivated users | High | 0a-1A (policy, session); 0a-1B (fixed mask for Sourcing Managers) |
| N6 | Loan figures and call-row phones live in note text | High (data placement) | Projection for Sourcing Managers (11.9); stored text unchanged |
| N13 | Role change through `/api/employees` keeps old sessions | Medium | 0a-2 |
| N21 | `GET /api/channel-partners/[id]` reads a partner by id with no organization filter | High | Separate fix; needs approval; not part of the merge |
| N22 | Routes that call only `requireSession` accept any role string, values outside the six included; middleware role-checks pages only (`serverAuth.ts:182`, `middleware.ts:21`, `60-61`) | High | Central gate: 0a-1A, 0a-1B, 0a-2 per route (11.11) |
| N23 | The overview's staff branch gives a Sales Manager every follow-up and visit note of every partner lead (`overview/route.ts:86-95`) | High | 0a-1B, if D28 |
| N24 | `cp-enquiries` (list and `[id]`) returns customer phone, alt phone, email, address, occupation and employer unmasked, and `err.message` on 500 (`cp-enquiries/route.ts:61`, `70-75`, `362`; `[id]/route.ts:31-36`, `126`) | High | 0a-1B (D3, D30, error text) |
| N25 | A lead-level owner whose partner belongs to someone else has no history path, and non-CP leads stamped to a Sourcing Manager are listed nowhere | Medium | 0a-1B, if D26 and D6 |
| F1 | Reminder-due popup shown to every dashboard in the org | High | 0a-1A |

**S6 is planned for Phase 0a-1A with D19 = yes, the default your IDE prompt says to use until you answer. D19 still needs your approval.** If FU1 is scoped but `followup.created` still carries the full row on the org channel, every client subscribed to that channel still receives every note's text, so the N5 fix would be incomplete. The call-session completion broadcast (`call-sessions/[id]/complete/route.ts`, around line 159) does the same with the phone number. Two options:
- **(a)** Slim the org payload to `{ id, leadId }` and let clients refetch that lead's follow-ups. This changes how the three dashboards merge the event.
- **(b)** Leave the payload until Phase 2 and accept the gap for now.

Recommended and in use as the default: **(a)**. The org listeners in five hooks never connect today, because they read the wrong localStorage key, but two other hooks do join `org:<id>` and receive every broadcast (**Code**). The key must not be fixed before (a) and the client refetch have landed.

### 13.2 The 18 known issues, revisited

| # | Issue | Still present? | Evidence | Label | Planned in |
|---|---|---|---|---|---|
| 1 | Follow-up APIs check the session only | Yes | FU1–FU9 call `requireSession` with no lead check | Code | 0a-1A (reads), 0a-2 (writes) |
| 2 | Organization-wide GET | Yes, and wider than thought: HR and Sourcing Managers are not refused (N5) | `followups/route.ts:297` | Code; **Ran** (0a-1 baseline) | 0a-1A |
| 3 | `leads/[id]/follow-ups` ignores the path id | Yes | GET has no parameters | Code; **Ran** (0a-1 baseline) | 0a-1A (scope) / 5 (retire) |
| 4 | Author from the body | Yes, also in `/api/loan` | `followups/route.ts`, `loan/route.ts:163` | Code | 0a-2 |
| 5 | Attachment gaps (auth, ordering, orphans) | Yes; 2 orphan rows | FU4, FU5; test DB | Code + Test DB | 0a-2 |
| 6 | Reminder phone unmasked | Yes | `reminders/route.ts` GET | Code | 0a-1A |
| 7 | Reminder events org-wide | Yes | `reminderEvents.ts` | Code | 0a-1A |
| 8 | Overview returns follow-ups | Yes, plus unmasked phones (N3). The overview is **kept**: it is the Sourcing Manager's follow-up view | `overview/route.ts` | Code | 0a-1A, 0a-1B |
| 9 | Mismatched Sourcing Managers | Yes: 5 leads | test DB | Test DB | 0b |
| 10 | Orphan follow-ups | Yes: 88 | test DB | Test DB | excluded by join; cleanup later |
| 11 | Overdue pending reminders | Yes: 5, all more than 10 minutes overdue | test DB; whether a cron targets the test branch is UNKNOWN | Test DB | check cron config |
| 12 | Different polling rates | Yes: 4 s, 2 s delta, 30 s unread | `followUpSync.ts`, `useDeltaPolling.ts`, `useCpFeedback.ts` | Code | 2 |
| 13 | `broadcastFollowUp` is a no-op still called | Yes: 5 call sites | `followUpEvents.ts:41` | Code | 5 |
| 14 | Deep links not read | Yes | `dashboard/page.tsx:804` | Code | 4 |
| 15 | Reminder transaction boundaries | Yes (F4, F5) | `reminder.service.ts` | Code | 3 |
| 16 | Report note, card and CP message triplicated | Yes | `siteVisitInsightsDb.ts:635`, `764-766` | Code | 3 |
| 17 | Site Visit Report integration uncommitted | Yes | `git status` | Code | before 3 |
| 18 | 12-09 unapplied | Yes, on every shared database checked (test); production UNKNOWN | test DB column check | Test DB | before 3 |

---

## 14. Performance and scalability

No number below is a target or a promise. Every figure is either a past measurement (labelled) or a test-data plan, and **test data is far smaller than production**.

### 14.1 What is known

| Fact | Source |
|---|---|
| Neon round trip about 82 ms, execution about 0.4 ms: round trips dominate | Memory `neon-rtt-is-the-real-bottleneck` (earlier session, not re-measured) |
| Pool max 25 | Memory `db-connection-stability` |
| Follow-ups per lead: p99 14, max 26 | Test DB |
| Per-lead follow-up page: bitmap scan on `idx_follow_ups_org_lead_created`, about 0.4 ms | Test DB EXPLAIN (stale stats, tiny tables) |
| Reminders by lead used `idx_lead_reminders_user` with a filter, about 1.3 ms | Test DB EXPLAIN |
| CP threads by lead: `idx_cp_feedback_org_lead_created`, about 0.12 ms | Test DB EXPLAIN |
| Reports by lead: `idx_svr_org_lead`, about 0.03 ms | Test DB EXPLAIN |
| Attachments by follow-up: `idx_fua_org_follow_up`, about 0.27 ms | Test DB EXPLAIN |
| FU1 whole org: sequential scan | Test DB EXPLAIN |

### 14.2 Design rules

1. **Count round trips, not joins.** A page load is about three waves:
   - access: one query for the lead, partner, effective Sourcing Manager and phone policy;
   - sources: follow-ups with attachments (LATERAL), CP threads, reports with open reminders, at most 3 in parallel;
   - `assembleEntries` for the threads.
2. **At most 3 parallel queries per request**, so one request never holds more than 3 of the 25 pooled connections.
3. **Bounded pages:** `limit` 30 by default, 50 at most. Attachment URLs are fetched only when opened.
4. **One poller per open panel:**
   - starts at 4 s, the same as today's `followUpSync`;
   - backs off like `useDeltaPolling` and stops on 401, 403 or 404;
   - runs a manifest check every 30 s, on focus and on realtime hints (section 10.1). There is no page-1 refresh.
   With the flag ON this replaces `followUpSync` and the lead-scoped CP delta, so the number of requests per open panel goes down.
5. **No server cache.** Results depend on the viewer.
6. **`statement_timeout`** per source, so one slow source becomes `unavailable` instead of holding the request.

### 14.3 What must be measured (proposed, not run)

| Measurement | How | Pass condition |
|---|---|---|
| Round trips per page, per delta and per manifest check | Count queries in an integration test | ≤ 5 each |
| Manifest check cost on a long history | Synthetic lead with 600 follow-ups on a disposable database | Recorded; the 30 s interval and the 500 cap are revisited from the numbers |
| Server time per wave | `Server-Timing` header in a staging build | Recorded before and after; no target set until measured |
| Pool wait under load | Load script against a disposable database | No pool timeouts at the measured peak |
| Query plans on production-sized data | Read-only EXPLAIN on production, **needs authorization** | Index scans on every source |
| Requests per open panel | Browser network log, flag OFF vs ON | ON ≤ OFF |

---

## 15. Site Visit Report integration plan

### 15.1 What the uncommitted code does now (Code)

- `saveReport` (`siteVisitInsightsDb.ts`) inserts a `follow_ups` note on **every** submit and on every edit of a submitted report (line 635, `timelineMessage`). The lead tables parse that note's `• Label: value` lines, so the note is load-bearing.
- In the **same transaction**, the first submit posts a CP Feedback report message (`postReportFeedback`, line 766), if the role may create CP Feedback. A later submit only bumps the existing message (`touchReportFeedback`, line 764). A failure in that insert rolls the report back.
- After commit, `announceReport` pushes the message (line 776). It never throws.
- 12-09 adds `cp_feedback.site_visit_report_id` with the partial unique index `uq_cp_feedback_site_visit_report (organization_id, site_visit_report_id)` and a validation trigger. It is not applied anywhere, so today nothing is posted to CP Feedback.
- Own contribution and the financial profile never go to CP Feedback (`cpFeedbackReport.ts`, the "cp" audience card).

### 15.2 Proposed

| Topic | Proposal |
|---|---|
| Messaging | **No new messaging system.** The report's CP Feedback message is the card's discussion: replies to it show under the card. |
| One card per report | Source `site_visit_report`, positioned at `submitted_at`. Drafts are not shown. |
| Legacy notes | Kept in `follow_ups`, unchanged, because the parsers need them. In the timeline they fold into the card ("3 updates"). |
| How a note is matched to its report | Recommended: an optional nullable `follow_ups.site_visit_report_id`, written by `saveReport` from Phase 3 on. Old notes stay unlinked and show as ordinary notes. Text matching is **not** proposed: it is fragile. Needs approval (section 20). |
| CP message | Rendered as the card's thread, not as a separate thread card. Dedupe by `site_visit_report_id`. |
| Transaction | Keep the CP insert inside the report transaction (current behaviour). Both live in the same database, so atomicity is cheap; the cost is that a CP Feedback failure blocks a report submit. |
| Retry | The unique index makes a repeated post impossible; the 20 s double-submit guard returns the existing report. |
| Financial fields | Staff: per `canSeeFinancials`. Sourcing Manager: the "cp" audience card, with no financials (D2 = no). |
| Before Phase 3 | Commit or split the report work; apply 12-09 to test, then to production with approval, after a read-only production schema check. |

### 15.3 Site Visit Report integration

```mermaid
flowchart LR
  subgraph PROPOSED_SVR["Proposed: Site Visit Report in the timeline"]
    F["Site Visit form submit"] --> SR["saveReport (one transaction)"]
    SR --> R[("site_visit_reports")]
    SR -->|"legacy note, text unchanged, optional report link"| FU[("follow_ups")]
    SR -->|"first submit, after 12-09"| CF[("cp_feedback with site_visit_report_id")]
    SR -.->|"after commit"| AN["announceReport push"]
    R --> RS["reportSource"]
    FU --> FS["followUpSource: linked notes fold into the card"]
    CF --> CS["cpThreadSource: report message becomes the card's discussion"]
    RS --> CARD["one card per report"]
    FS --> CARD
    CS --> CARD
    CARD --> TL["timeline: staff card or cp-audience card"]
  end
```

---

## 16. Backward compatibility

### 16.1 What does not change

- **Every write API keeps its contract:** FU2–FU7, FU11, CF1–CF8, RM1–RM3. The composer calls them as the old panels do.
- **`/api/v1/followups`** (FU10): untouched.
- **Follow-up message text:** not one writer changes its text, so the 10 parsers keep working.
- **Outbox events, deal-stage hooks, pushes:** unchanged until Phase 4, and then only the push id and the recipient lookup.
- **CP Chat:** the sourcing dashboard's Feedback tab keeps working on CF8.
- **CP overview (FU12):** kept, with every response field. 0a-1B only adds `followUps[].kind` and `followUps[].redacted`, and filters the Sourcing Manager's lists per lead.
- **Flag OFF:** today's UI exactly, in every host.
- **Historical data:** nothing is moved, rewritten or deleted. Orphans, NULL authors and legacy notes are shown as they are, or excluded by the lead join.

### 16.2 Deliberate breaking changes, with their consumers

| Change | Phase | Consumers (section 7) | How they keep working |
|---|---|---|---|
| FU1 refuses roles without a need, and scopes the sales manager to their leads | 0a-1A | 1–5, 9 | Characterization tests first (baseline run). The A table (section 11.8, D20): admin and site head org-wide; receptionist per D12 (needs approval); sales manager by `canEditLead`; HR, Sourcing Manager and every value outside the six refused. No consumer page is used by a refused role (**Code**). |
| FU2, RM1 POST and FU4 refuse leads the caller cannot open | 0a-2 | 1–3, 6–8, 21, 24 | Those callers only act on leads already open in front of the user. Strict `canEditLead` or an org-wide role (D12). |
| FU2 and the loan route take the author from the session | 0a-2 | 1–3, 6–8 | The body field is ignored, not rejected, so no caller breaks. |
| Reminder events move to the per-user channel and lose the phone | 0a-1A | 1, 2, 25, 26 | The popup subscribes to the user channel (`useRealtimeUser`). |
| `followup.created` payload slimmed to ids (D19 = yes) | 0a-1A | 1–3 | Dashboards refetch that lead's follow-ups on the event. |
| Overview phones masked by policy; deactivated sessions refused | 0a-1A | 18, 19 | Admins can widen the policy per organization. |
| Overview, Sourcing Manager branch: per-lead effective-owner filter, projection, the D3 mask; two additive fields | 0a-1B | 18, 19, 20 | Every field either consumer reads is kept (contract test). Only the 5 mismatched leads in test move between owners. |
| Overview, staff branch: a Sales Manager's `followUps` and `siteVisits` limited to `canEditLead` leads (D28) | 0a-1B | 18 | `CpChatPanel`, the only staff consumer, never reads those two lists (**Code**) |
| `cp-enquiries` list and `[id]`: customer phones (D3), email, address, occupation and employer (D30) per section 11.9 for Sourcing Managers; `[id]` and `assignment-history` on the effective rule; generic error text | 0a-1B | 20, 31 | The drawer shows masked values and "—". Inheriting leads (33 in test) become readable to their effective owner in `[id]` and `assignment-history`; a lead stamped to someone else becomes 404 for the partner owner. |
| New `GET /api/cp-enquiries/[id]/history`; drawer History and lead-scope CP Feedback sections (D26) | 0a-1B | 20 | Additive |
| Non-CP leads in the Sourcing Manager's list, drawer and history (D6) | 0a-1B | 20, 31 | Additive rows, with a "No partner" badge |
| Central six-role gate; legacy values removed from in-scope allow-lists, CP Feedback's included | 0a-1A, 0a-1B, 0a-2 | 13, 14, 16 | No consumer runs under such a role. Middleware sends senior sales managers to `/`, and the caller dashboard calls none of these routes (**Code**: no `fetch` to `/api/followups`, `/api/reminders`, `/api/cp-feedback` or `/api/channel-partners` in `dashboard/caller/page.tsx`). Production role counts are UNKNOWN (D18) |
| CP Feedback read, unread, notify and scope check use the effective owner; inactive users skipped | 0a-1B | 13, 14, 16, 18 | Affects only leads with two different Sourcing Managers (5 in test, 0 threads). |

### 16.3 Old entry points

Kept until Phase 5 and removed only with approval: the CP Feedback button and `LeadCpFeedbackPanel` (hidden only when the flag is ON), `FollowUpSiteVisitReports`, `followUpSync` for the panel, FU8, FU9 and `broadcastFollowUp`.

---

## 17. Test strategy and test matrix

**Every test in this section is proposed. None has been run** except two: the N1 reproduction, and the 0a-1 characterization baseline. Integration tests run only on disposable local databases, never on a shared Neon branch.

### 17.1 First: characterization tests (before any change)

| Test | Pins down | Status |
|---|---|---|
| GET `/api/followups`, each mode (org, `lead_id`, `assignedToMe`) × each role; GET `/api/leads/[id]/follow-ups` | Status code, row count, DTO keys and types (string `_id`, `leadId`), gzip header | **Ran** (0a-1 baseline) |
| POST `/api/followups`: note, `internal_message`, `sm_reply` | Inserted row, `created_by_name` source, outbox row count, push call count, broadcast payload | **Ran** (0a-1 baseline) |
| POST with a repeated `clientMessageId` | Same row returned; exactly one row and one outbox event | **Ran** (0a-1 baseline) |
| POST with an empty or blank message | Current behaviour (accepted), so the 0a-2 change is visible as a diff | **Ran** (0a-1 baseline) |
| CP overview today (before 0a-1B) | Status, list contents and fields, `counts`, `truncated`, for the partner-level owner, a lead-level owner, a non-owner Sourcing Manager, staff and another organization | Proposed; run twice on fresh disposable databases before 0a-1B changes anything |
| CP Feedback today (before 0a-1B) | Read, unread and push recipients under the either-rule, on a mismatched lead | Proposed; same |

The 0a-1 baseline passed 87 of 87 cases on the unchanged code. Two runs on fresh disposable databases gave identical output (**Ran**).

### 17.2 Matrix

| Phase | Area | Cases |
|---|---|---|
| N1 | Channel Partner PATCH | Plain edit updates exactly one row in the caller's org; reassignment writes the partner row and one history row per inheriting lead; tenant isolation |
| 0a-1A | FU1 scope | The A table, each role × mode. HR and Sourcing Manager go from 200 to 403; the Receptionist row follows D12; the sales manager's `?lead_id` of another lead → 404; another organization's lead → no rows |
| 0a-1A | Roles | The central gate on the 0a-1A routes: every unsupported input of section 11.11 → 403 `ROLE_NOT_SUPPORTED`, zero rows; super admin 500 → 403; positive controls unchanged |
| 0a-1A | Reminders | Events go to `org:<id>:user:<assignee>` only; payload has no phone; popup ignores reminders of other users |
| 0a-1A | Realtime | `followup.created` and the call-completion broadcast carry ids only (D19) |
| 0a-1A | Overview | Phones per policy; deactivated session refused; no internal error text |
| 0a-1B | Overview, Sourcing Manager | The cases in section 17.4 |
| 0a-1B | Entry points | The owner table of section 11.10: partner owner A and lead owner B on one partner, an inheriting lead, a non-CP lead (if D6), a third Sourcing Manager, another organization |
| 0a-1B | Projection | Unit tests for every row of the field-level matrix (11.9), including forged prefixes, which may only over-redact; the fixtures of 11.9; the limit test that pins what free-text masking lets through |
| 0a-1B | Contract | Every overview field either consumer reads is present, for staff and for the Sourcing Manager |
| 0a-1B | Overview, staff | If D28: a Sales Manager's `followUps` and `siteVisits` hold only `canEditLead` leads; Admin, Site Head and Receptionist unchanged; HR 403 |
| 0a-1B | CP Feedback rule | Effective owner reads, counts unread and is notified; partner-level Sourcing Manager on a mismatched lead does not; inactive users are skipped |
| 0a-1B | Roles | Gate on CP Feedback, `cp-enquiries` and the history route: the inputs of 11.11; senior sales manager gone from `USE_ROLES`, `CREATE_ROLES` and the client copy; the list-scan unit test |
| 0a-1B | `cp-enquiries` | Phones (D3), email, address, occupation and employer (D30) per 11.9 for Sourcing Managers; `[id]` and `assignment-history` follow the effective rule; no `err.message` on 500 |
| 0a-2 | Writes | FU2, RM1 POST, FU4 on a lead the caller cannot open → refused, **no row written** (assert row counts, not just status) |
| 0a-2 | Author | A fake `createdBy` in the body is ignored |
| 0a-2 | Attachments | Download by id of another lead's file → 404; a Sourcing Manager downloads only from follow-ups the projection shows; delete removes the row before the object; a failed upload leaves no row |
| 0a-2 | Sessions | Role change through `/api/employees` revokes sessions |
| 0a-2 | Roles | Gate on the write routes: every unsupported input → 403 and **zero rows written** (row counts); senior sales manager gone from the report write and financial lists |
| 1 | `access.ts` truth table | Lead SM set / unset × partner SM set / unset × equal / different × active / inactive × same / other org × each role |
| 1 | Route | Staff vs sourcing projection snapshot (the same module as 0a-1B); non-owner Sourcing Manager → 404; other org → 404 |
| 1 | Pagination | Merge across 4 sources with no gaps and no duplicates, including equal timestamps; cursor round trip |
| 1 | Sync | Every scenario of section 17.7, each also run with realtime switched off |
| 1 | Resilience | One source throws → others render, `sources` shows `unavailable`; CP tables missing → `setup_pending` |
| 1 | Time | Same results with the Node process in `Asia/Kolkata` and in `UTC` |
| 1 | Integrity | Orphans excluded; NULL author shown as "Unknown author" |
| 1 | Cost | Round trips per page ≤ 5 (counted) |
| 1 | Architecture | The grep test fails if any `cpFeedback*` file imports `interactions/*` |
| 2 | Composer | Sales Manager (Option A): on leads with an effective Sourcing Manager and a partner the main box is locked, labelled and posts CF1 only; "Add customer note" posts FU2 only. Admin and Site Head: toggle default OFF, resets after send, OFF calls FU2 only, ON calls CF1 only. Receptionist: no thread option. No effective Sourcing Manager or no partner: a normal follow-up box (D1). A reply goes to its thread |
| 2 | Sourcing hosts | Drawer, CP Chat and Follow-ups tab render the shared timeline from server-projected items; no note composer; reply only inside threads; no reminder actions; no `tel:`, WhatsApp or calling buttons; no browser phone mask left |
| 2 | Flag | OFF renders the old panels unchanged (snapshot); ON renders one panel and one poller |
| 2 | Sync | Optimistic follow-up replaced by the echo through `clientMessageId`; no duplicate in page state |
| 3 | Reports | One card per report; linked notes fold into it; works with and without 12-09; Sourcing Manager sees the cp-audience card |
| 3 | Reminders | Open-reminder strip; F5: two concurrent processor runs fire once; F4: no event when the transaction rolls back |
| 4 | Idempotency | Repeated `client_message_id` on a thread or reply returns the first row; one notification |
| 4 | Push | Follow-up push id stable across retries; recipient resolved by user id |
| 4 | Deep links | `?leadId=` opens Lead Details; for a Sourcing Manager it opens the sourcing host |

### 17.3 Existing suites that must stay green

`cpFeedback.integration` (25), `cpFeedback.unit` (9), `CpFeedbackThread.test` (10), `siteVisitCpFeedback.integration` (12), `chatSummary`, `chat-delta-sync`, `cpRegistration.integration`, the 0a-1 characterization suite (updated only where a step deliberately flips a case), `siteVisitReports.integration` (41), `ReportCards.test` (7), `reminder-atomic` (16), `reminder-delete` (21), `reminder-get-auth` (8), `reminder-phase1` (22), `follow-up-attachments` (64), `followup-deletion-permissions` (47), `leadDeletion.fk-ordering` (2), `recording-permissions` (45), `security-phase01` (23), `admin-ai/services.scoping` (18), the deal-stage tests, `employee-performance` route (25), `leads/transfer` p1security (3), `lost-lead` p1security (7), `whatsappConversations` (38).

Known coupling (**Code**): `chatSummary.test.ts:44` matches a regex on the route source, and `chat-delta-sync.test.ts` uses sequential query mocks. A 0a-1B change to those routes must keep both green, or update them only where the change is deliberate. `siteVisitCpFeedback.integration` (lines 253–255) expects the `cp` audience report card to keep its budget, price and feedback lines; the projection reuses that card unchanged and does not hide CP Feedback report messages.

### 17.4 Sourcing Manager cases required by the correction

| Required case | Test | Step |
|---|---|---|
| A Sourcing Manager can open the existing overview of their own partner | Overview integration suite | 0a-1B |
| They see ordinary generic follow-up notes, including notes not written through CP Feedback | Same | 0a-1B |
| They see permitted call and site-visit activity: the call summary, visit notes, the `📅` and `🏢` notes | Same | 0a-1B |
| Loan and financial detail is redacted: loan notes become the status summary, the booking amount line is gone; report cards use the `cp` audience | Same; report cards in Phase 1 | 0a-1B, 1 |
| No raw phone or recording key anywhere: a deep scan of the whole JSON for the seeded digits and `recording_r2_key` | Same, and the `cp-enquiries` suite | 0a-1B |
| Another Sourcing Manager, or one who is not the partner's owner, gets 404 | Same | 0a-1B |
| Lead-level beats partner-level: the partner's owner does not see a lead stamped to someone else; that Sourcing Manager sees it in `cp-enquiries` | Same | 0a-1B |
| They still see CP Feedback threads and replies as the effective owner; the partner-level owner loses mismatched leads; unread and push follow the rule | `cpFeedback` suites, extended | 0a-1B |
| `AssignedChannelPartnersView` and `CpChatPanel` keep working | Contract test: every field either consumer reads is present. Component checks in Phase 2 | 0a-1B, 2 |
| `GET /api/followups` refuses Sourcing Managers | The 0a-1 characterization suite, flipped from 200 to 403 | 0a-1A |
| Another organization is refused | Both suites | 0a-1A, 0a-1B |
| The partner-level owner and the lead-level override owner each see exactly their own leads, and the lead-level owner gets that lead's history without the partner overview | The owner table of section 11.10 | 0a-1B |
| A non-CP lead stamped to a Sourcing Manager is reachable from the sourcing dashboard | Same table, row N | 0a-1B, if D6 |

### 17.5 Unsupported role values

The inputs and expected results are in section 11.11. Each step runs them against every route it touches:

| Step | Routes |
|---|---|
| 0a-1A | FU1 (each mode), FU9 GET, FU7, FU8, RM1 GET, the RM3 session path, the overview |
| 0a-1B | CF1–CF8, `cp-enquiries` list, `[id]`, `assignment-history`, `[id]/history` |
| 0a-2 | FU2–FU6, FU9 POST, RM1 POST, RM2, `/api/loan`, call recordings: also asserting zero rows written |
| 1 | the interactions route |

The positive controls (each of the six roles, in mixed case and with underscores) run in the same suites, so normalisation cannot regress silently.

### 17.6 Projection fixtures

| Test | What it proves |
|---|---|
| Unit test per row of the field-level matrix (11.9) | Each kind and field produces exactly the stated output |
| Forged headings | A typed note that imitates a template shrinks to the allow-listed lines and never shows more |
| Deep scan of the whole JSON (overview, history, `cp-enquiries`, later interactions) | None of the seeded PAN-like, Aadhaar-like, account-like, phone, email, recording-key, loan-amount or booking-amount values appears |
| Limit test | `cibil 765` and `EMI 12,500` typed into a note **are still visible**. The test is named so nobody reads free-text masking as a guarantee |
| Snapshot per audience | The staff and sourcing outputs for the same seeded lead differ exactly as the matrix says |

### 17.7 Sync scenarios

All Phase 1, on disposable databases, with a fake clock where needed, and each also run with realtime switched off.

| Scenario | Test |
|---|---|
| Hard delete on an older page | Load 3 pages; delete a page-3 follow-up through FU3. The next manifest check removes it; page 1 is untouched |
| Hard delete through a library path | Same, deleting through `lib/leadDeletion` and the import rollback |
| Thread soft-deleted | Delete through CF2. The next delta returns the tombstone; the card shows "deleted" |
| Reply soft-deleted | Delete through CF4. The thread is refetched with the reply's tombstone |
| Reminder completed, cancelled or deleted | Change it through RM2. The next poll's strip digest differs and the strip no longer lists it; the system note arrives through the delta |
| Reminder rescheduled | Reschedule through RM2. The strip shows the new date |
| Report edited | Edit a submitted report. The delta returns the card with a new version |
| Late commit | Hold a follow-up insert open for 10 s, past the 5 s overlap, then commit. Assert that the delta missed it and the manifest check added it |
| In-place edit | Attach a recording through `call-recordings/[id]`. The version changes and the item is refetched |
| Missed realtime | No realtime at all. Every scenario above still converges |
| Source failing | Make one source throw. Its items stay; `sources` shows `unavailable`; nothing is removed. When it recovers, a manifest check reconciles a deletion made in the meantime |
| Visibility lost inside a lead | Change a row in the test database so the sourcing projection excludes it. The manifest removes it for the Sourcing Manager only |
| Whole lead lost | Reassign the lead's Sourcing Manager. The next poll is 404 and the host clears |
| Oversized window | Seed 600 follow-ups and load past 500. The manifest answers `reset`; the client reloads page 1 |
| Cost | Round trips per delta and per manifest check ≤ 5 (counted) |
| Time zones | The same results with Node in `Asia/Kolkata` and in `UTC` |

---

## 18. Migration and rollout plan

### 18.1 Phases

| Phase | Content | Database change | Gate |
|---|---|---|---|
| **N1** | Fix the Channel Partner PATCH placeholders, with a regression test | none | **Done:** commit `2a9ebd4`, not pushed |
| **0a-1A** | Reads and leaks. Characterization tests first (**done**: baseline 87/87, two identical runs). Then:<br>• A: FU1 and FU9 GET per the A table (S1/N5, D20; the Receptionist row per D12);<br>• the central six-role gate (`crmRoles.ts`) on these routes, with the negative role tests; super admin removed from the reminder read and manual-run lists (N22, section 11.11);<br>• reminders: per-user channel, no phone, GET masking, popup filter (S5, F1);<br>• D19 slim payloads at the `followup.created` and call-completion sites, plus the client refetch (default in use; D19 needs approval);<br>• the overview's `requireSession`, `resolvePhone` and generic error (N3);<br>• generic error text (S9). | none | `approved: 0a-1 changes` |
| **0a-1B** | The Sourcing Manager overview, entry points and CP Feedback rule:<br>1. characterization of today's overview, `cp-enquiries` and CP Feedback, run twice on fresh disposable databases;<br>2. `sourcingOwnership.ts` and `sourcingProjection.ts` (the field-level matrix, 11.9); the six-role gate on CP Feedback and `cp-enquiries`;<br>3. the overview's Sourcing Manager branch (section 11.7), and the staff branch for Sales Managers if D28;<br>4. `cp-enquiries` (list and `[id]`) customer fields per 11.9 (D3, D30) and generic error text (N24);<br>5. the effective rule in `cp-enquiries/[id]` and `assignment-history`;<br>6. if D26: `GET /api/cp-enquiries/[id]/history`, and the drawer's History and lead-scope CP Feedback sections (11.10); if D6: non-CP leads in the list, drawer and history;<br>7. the CP Feedback switch (read, unread, notify, scope check), with inactive users skipped; senior sales manager removed from its lists and the client copy. | none | `approved: 0a-1B`, plus answers to D3, D26, D28, D30, D31, D32 (and D6 if non-CP leads go in) |
| **0a-2** | Writes:<br>• lead check on FU2, RM1 POST and FU4 (S2, D12);<br>• the six-role gate on the write routes; senior sales manager removed from the report write and financial lists;<br>• author from the session (S3);<br>• blank messages rejected (N7);<br>• attachments lead-checked for download and delete, with the right order (S4, N10);<br>• `/api/employees` revocation (N13). | none | its own approval |
| **0b** | Remaining decisions in section 20; the 5-row review (a read-only listing for you) | none (any data correction only with separate approval) | blocks Phase 1 |
| **1** | `src/lib/interactions/*` and `GET /api/leads/[id]/interactions`, reusing `sourcingOwnership.ts`, `sourcingProjection.ts` and `crmRoles.ts`; the sync of section 10.1 (D33); tests on disposable databases | none | 0b |
| **2** | `LeadInteractionTimeline` in three hosts (Lead Details, the Sourcing Manager's CP enquiry drawer, Sourcing Manager CP Chat) and the Follow-ups tab; composer toggle; CP Feedback button hidden and badge moved when the flag is ON | none | 1; flag mechanism (D17) |
| **3** | Reports and reminders in the timeline; F4/F5 | 12-09 (existing file); optional `follow_ups.site_visit_report_id` (D15) | 2; branch cleanup; read-only production schema check (D18); migration approval |
| **4** | CP Feedback idempotency; stable push id; push recipient by user id; deep links. (The effective-owner rule and the notify filter moved to 0a-1B.) | nullable `client_message_id` on `cp_feedback` and `cp_feedback_replies`, with partial unique indexes built `CONCURRENTLY` | 2; migration approval |
| **5** | Retire old entry points once usage is confirmed absent | none | approval of each removal |

Not proposed at any phase: a new interaction table, a foreign key on `follow_ups.lead_id`, dropping any index (including the duplicate pair), a global sequence, renaming any column, or deleting any data.

### 18.2 Feature flag

- **Kill switch:** an environment variable, read on the server, default OFF. With it OFF, the route answers 404 and every host renders today's UI.
- **Per organization (optional):** a setting that turns the panel on for one organization at a time. Where it is stored is decided in D17; the existing `organization_settings` table is the likely home and must be checked first.
- The route returns the effective flag in its response. The client follows the server and never decides on its own (R-F4).

### 18.3 Rollout steps

1. Deploy Phase 1 with the flag OFF. Shadow-compare on test: for each lead, the route's follow-up and thread counts must equal the counts from FU1 `?lead_id` and CF1 for an admin viewer.
2. Turn the flag ON for one organization on test; run the section 17 matrix by hand for each role.
3. Production: apply migrations only after a read-only schema check and your approval; turn the flag ON for one organization; watch for a week; then the rest.

### 18.4 Monitoring and integrity checks

| Signal | Where |
|---|---|
| Per-source `unavailable` and `setup_pending` rates | Route logs |
| 4xx and 5xx rates on the new route, on FU1 after 0a-1A and on the overview after 0a-1B | Vercel logs |
| Requests per open panel; pool wait | Logs and `Server-Timing` |
| Row counts of `follow_ups`, `cp_feedback`, `lead_reminders` before and after each deploy | Read-only query; only normal growth expected, because no phase rewrites data |
| Orphan count stays at its baseline | Read-only query |

---

## 19. Rollback plan

No phase moves or rewrites data, so no rollback needs a data restore.

| Phase | Rollback | Data impact |
|---|---|---|
| N1 | Revert the one line | none |
| 0a-1A, 0a-2 | Each fix is its own change and can be reverted alone | none |
| 0a-1B | Revert the step: the overview's Sourcing Manager branch returns to today's partner-level list, CP Feedback to the either-rule. The history route and the drawer sections are removed. The two new modules stay unused | none |
| 1 | Flag OFF (the route answers 404); remove the files | none |
| 2 | Flag OFF: hosts render the old panels | none |
| 3 | Flag OFF. 12-09 and the link column stay in place, nullable and unused; dropping them needs separate approval | none |
| 4 | Revert the idempotency, push and deep-link changes. `client_message_id` stays nullable and unused; the indexes can be dropped | none |
| 5 | Restore the removed entry point from git | none |

```mermaid
flowchart TB
  subgraph ROLLBACK["Rollback paths"]
    P["problem detected"] --> K{"which phase?"}
    K -->|"1, 2 or 3"| FL["set the env kill switch OFF"]
    FL --> OLD["hosts render today's panels; route answers 404"]
    K -->|"0a-1A or 0a-2"| RV["revert the single fix"]
    K -->|"0a-1B"| RB["revert overview branch and CP Feedback rule"]
    K -->|"4"| RR["revert idempotency, push and deep links"]
    RR --> COL["client_message_id stays nullable, unused"]
    RB --> D
    K -->|"migration"| MG["leave the additive column in place"]
    MG -.->|"drop only with approval"| DROP["DROP COLUMN / INDEX"]
    OLD --> D["no data restored: writes never changed"]
    RV --> D
    COL --> D
  end
```

---

## 20. Decisions ★ review first

Three lists. **Only 20.1 is decided.** Section 2.2 gives the source of each confirmed item.

### 20.1 Confirmed by you

| ID | Decision | Source |
|---|---|---|
| D2 (C2) | The Sourcing Manager does not see the report's financial profile or own contribution; report cards use the existing `cp` audience | Correction ("preserve existing financial access restrictions") |
| D4 | Loan notes: status summary only | Correction (it replaces the IDE prompt's default "yes, with phones masked") |
| D7 | `internal_message` and `sm_reply`: excluded unless separately approved | Correction |
| D8 | Exactly six CRM roles. Values outside them are unsupported inputs that must not reach protected APIs. No new role | Correction; Review. The mechanism is a recommendation (20.2) |
| D13 | The 5 mismatched leads: lead-level wins; a read-only listing for you; no automatic correction | IDE prompt |
| D16 | `client_message_id` on `cp_feedback` and `cp_feedback_replies`, Phase 4, after your migration approval | IDE prompt |
| D20 | General follow-up API: Admin and Site Head organization-wide; Sales Manager `canEditLead`; HR 403; Sourcing Manager 403. **The Receptionist row is D12 and is not confirmed** | Correction |
| D21 | Admin and Site Head toggle resets to OFF after every send | IDE prompt |
| D22 | Overview entry: partner-level, with a per-lead effective-owner filter inside | Answers |
| D23 | CP Feedback switches to the effective owner in the same step as the overview (0a-1B) | Answers |

### 20.2 Recommended implementation choices (not confirmed)

The ones that change behaviour are also listed in 20.3, where you approve them.

| Choice | Section | Also a decision |
|---|---|---|
| `sourcingOwnership.ts`, one rule; `sourcingProjection.ts`, one pure projection for B, B′ and C | 9.2 | — |
| Allow-list projection that fails safe; template rows keep only allow-listed lines | 11.9 | — |
| Central six-role gate `crmRoles.ts` on every route this plan touches | 11.11 | D27 (scope) |
| Manifest reconciliation for sync; no page-1 refresh | 10.1 | D33 |
| Per-lead history route under `cp-enquiries` rather than a lead-scoped overview | 11.10 | D26 |
| Overview booking rows unchanged (no amounts selected) | 11.9 | — |
| Overview partner identity fields unchanged for the owner | 11.9 | D29 |

### 20.3 Needs your approval

| ID | Question | Options | Recommendation | What the answer changes in the implementation | Blocks |
|---|---|---|---|---|---|
| D1 (C1) | The composer on leads with an effective Sourcing Manager but no partner | (a) a normal follow-up box, no thread option; (b) allow CP-less threads | (a). Your IDE prompt states it in section 1 and lists it as an open default in section 2 | (a): nothing new. (b): a schema change on `cp_feedback` | Phase 2 |
| D3 (C2) | Customer phones for Sourcing Managers | (a) the organization's policy through `resolvePhone`; (c) a fixed first 2 + last 4 whatever the policy | (c), as your IDE prompt describes. **Not confirmed**, per your review | (a): masking differs per organization, and an organization that allows raw phones shows them to Sourcing Managers; tests follow each policy. (c): one mask in `sourcingProjection.ts`; tests pin `98••••3210` on every surface | 0a-1B |
| D5 (C3) | Staff see every open reminder on a lead, read-only | (a) yes; (b) own only, as today | (a), your IDE prompt's default. **Not confirmed** | (a): `reminderSource` returns all open reminders on the lead to staff with lead access, so staff never see less than the Sourcing Manager. (b): staff see their own; the Sourcing Manager sees all, as date and type only | Phase 3 |
| D6 (C4) | Non-CP leads owned by a Sourcing Manager in the sourcing dashboard | (a) yes, in "CP Linked with Leads" with a "No partner" badge; (b) no | (a), your IDE prompt's default | (a): the list's Sourcing Manager branch, `[id]` and history accept them (11.10). (b): they stay invisible (U2) | 0a-1B |
| D9 | The lead's Sales Manager as a CP Feedback participant | yes / no | yes, Phase 4 (your default) | yes: `notifyThread` and unread include them | Phase 4 |
| D10 | Receptionists read CP threads | yes / no | no, unchanged | yes would add receptionist to `USE_ROLES` | Phase 2 |
| D11 | Thread position in the timeline | (a) at creation, updated in place; (b) at latest activity | (a), with an unread marker | ordering only | Phase 2 |
| D12 | Receptionist: read scope on A, and the write rule | Read: (a) organization-wide for now; (b) `canEditLead`. Write: (a) strict `canEditLead`; (b) also the receptionist desk on any lead | Read (a), as your correction's table says "for now". Write (a), asking you before blocking the desk, as your IDE prompt says. **Not confirmed**, per your review | Read (a): receptionists keep FU1 organization-wide, and their staff branch of B is unchanged. Read (b): FU1 filters receptionists by `assigned_receptionist_user_id`, so the receptionist dashboard's follow-up-derived columns (consumer 3) show only their leads. Write: decides whether 0a-2 refuses desk notes on other people's leads | 0a-1A (read), 0a-2 (write) |
| D14 | Apply 12-09 | test, then production | test first; production after D18 and your approval | report messages start reaching CP Feedback | Phase 3 |
| D15 | Optional `follow_ups.site_visit_report_id` | add / don't | add (nullable, additive) | linked notes fold into the report card | Phase 3 |
| D17 | Where the per-organization flag lives | `organization_settings` / env only | check `organization_settings`; env only until then | where the flag is read | Phase 2 |
| D18 | A read-only production check: schema, migration state, role counts, the 5-row count, NULL counts | yes / no | yes, before 0a-1A ships to production | replaces UNKNOWN with facts; needed for D27 | D27, Phase 3 |
| D19 | Slim the `followup.created` org payload | (a) yes, in 0a-1A; (b) defer to Phase 2 | (a). Your IDE prompt sets it as the default to use until you answer | (a): dashboards refetch the lead on the event. (b): FU1's fix leaks through realtime until Phase 2 | 0a-1A |
| D24 | Recording playback for Sourcing Managers | (a) after the recording route checks the lead and the effective owner; (b) never | (a), only after that check exists | (a): a playback button in the sourcing call row | Phase 1 |
| D25 | WhatsApp conversations and `caller_follow_ups` in the timeline | include, each with its own projection / leave out | leave out | none now | none |
| D26 | Per-lead history path for lead-level owners (11.10) | (a) `GET /api/cp-enquiries/[id]/history` plus the drawer's History and lead-scope CP Feedback sections, in 0a-1B; (b) wait for Phase 1–2 | (a) | (a): one read route, two drawer sections, the owner tests. (b): lead-level owners see no history of their own leads until Phase 2 | 0a-1B |
| D27 | Scope of the six-role gate | (a) every route this plan touches; (b) every tenant `/api` route, or middleware | (a) now; (b) only after D18 | (b) refuses caller, telecaller and channel partner manager accounts on attendance and the caller dashboard. The signup and platform pickers would then have to stop offering those roles | 0a-1A |
| D28 | The overview's staff branch for Sales Managers | (a) `followUps` and `siteVisits` limited to `canEditLead` leads; (b) unchanged | (a) | (a): no staff screen changes, because CP Chat does not read those lists. (b): B undoes A for Sales Managers (R-A18) | 0a-1B |
| D29 | Partner PAN, GST and RERA in the overview for the owning Sourcing Manager | (a) keep; (b) mask | (a). These are partner identifiers that the owner registered, and CP Chat reads them | (b): CP Chat shows masked values | 0a-1B |
| D30 | Customer address, occupation and employer in `cp-enquiries` for Sourcing Managers | (a) null; (b) keep | (a). Occupation and employer are the report's work profile and job location | (a): the drawer shows "—" for these three fields | 0a-1B |
| D31 | Free text inside system notes: the `voice_call` AI summary, the WhatsApp preview, the legacy `• Remark:` line | (a) drop it, keep the header; (b) show it with best-effort masking | (a) | (a): confirmed redaction for these rows. (b): best effort only | 0a-1B |
| D32 | Accept the free-text residual | (a) accept: typed notes shown with best-effort masking, the limit documented and tested; (b) show typed notes as "Note by X on date" only | (a). Option (b) contradicts your confirmed rule that ordinary notes must not disappear | (a): R-A15 accepted as a residual. (b): Sourcing Managers lose the content of typed notes | 0a-1B |
| D33 | The sync strategy (10.1) | (a) manifest reconciliation; (b) the page-1 refresh of your IDE prompt, section 3.5 | (a). Your review rules out (b) for deletions outside page 1 | (a): `version`, `manifest`, `?ids=` and `remindersDigest` in the route; the scenario tests of 17.7 | Phase 1 |

### 20.4 Unresolved issues

| # | Issue | Consequence if nothing is decided | Resolved by |
|---|---|---|---|
| U1 | Lead-level owners have no history path | They see nothing of their own leads until Phase 2 | D26 |
| U2 | Non-CP leads owned by a Sourcing Manager are listed nowhere | The confirmed rule grants access that no screen uses | D6 |
| U3 | The overview's staff branch for Sales Managers | The 0a-1A narrowing of A can be bypassed through B | D28 |
| U4 | Legacy role values on routes outside this plan | They keep working there: attendance, deal stage, lead assignment, signup | D27 after D18 |
| U5 | Free text | Figures typed into notes reach Sourcing Managers | D32 |
| U6 | Customer occupation, employer and address | The report's work-profile restriction is bypassed through `cp-enquiries` | D30 |
| U7 | Production facts | Role counts, schema, NULL counts and the mismatch count stay UNKNOWN | D18 |
| U8 | N21: partner read by id without an organization filter | Cross-tenant read of partner data | A separate approved fix |
| U9 | Receptionist read scope | The A table is not final for receptionists | D12 |
| U10 | The exact phone mask | 0a-1B cannot pin the mask in its tests | D3 |
| U11 | Staff reminder visibility | The Phase 3 strip design stays open | D5 |
| U12 | The realtime listeners read the wrong storage key | Realtime stays a hint only; the key must not be fixed before D19 lands | D19 |

---

## 21. Implementation task breakdown

File counts are **estimates** from the inventory, not commitments.

| Phase | Tasks | Depends on | New files | Modified files | Test files |
|---|---|---|---|---|---|
| N1 | Fix `channel-partners/[id]/route.ts:291`; add regression cases | none | 0 | 3 (with bulk-assign and `sourcingAssignment.ts`) | 1 (existing suite extended). **Done:** `2a9ebd4` |
| 0a-1A | 1. Characterization tests for GET/POST `/api/followups` (**done**). 2. FU1 and FU9 GET per the A table (Receptionist per D12). 3. `crmRoles.ts` and the gate on the 0a-1A routes; super admin out of the reminder lists. 4. Reminders: per-user channel, no phone, GET masking; popup filter in two dashboards. 5. D19 slim payloads and the client refetch. 6. Overview: gate, `resolvePhone`, `requireSession`, error text. 7. Error text in FU7/FU8. | `approved: 0a-1 changes`; D12 (read), D19, D27 | 1 (`crmRoles.ts`) | about 13: `followups/route.ts`, `leads/[id]/follow-ups`, `followups/read`, `followups/unread-count`, `reminderEvents.ts`, `reminders/route.ts`, `reminders/process/route.ts`, `call-sessions/[id]/complete`, `overview/route.ts`, `dashboard/page.tsx`, `sales/page.tsx`, `useOverdueReminders.ts`, and `reminders/[id]` (events only) | 2 written (harness and suite); about 3 more (role negatives included) |
| 0a-1B | 1. Overview, `cp-enquiries` and CP Feedback characterization, run twice. 2. `sourcingOwnership.ts`, `sourcingProjection.ts` (field-level matrix). 3. Gate on CP Feedback and `cp-enquiries`. 4. Overview Sourcing Manager branch; staff branch per D28. 5. `cp-enquiries` customer fields and error text (list and `[id]`). 6. Effective rule in `cp-enquiries/[id]` and `assignment-history`. 7. History route and drawer sections (D26); non-CP leads (D6). 8. CP Feedback rule switch, inactive-user filter, senior sales manager out of its lists. | `approved: 0a-1B`; D3, D26, D28, D30, D31, D32 (D6 for non-CP leads) | 3 (`sourcingOwnership.ts`, `sourcingProjection.ts`, `cp-enquiries/[id]/history/route.ts`) | about 13: `overview/route.ts`, `cp-enquiries/route.ts`, `cp-enquiries/[id]/route.ts`, `assignment-history/route.ts`, `cpFeedback.ts`, `cpFeedbackSync.ts`, `cp-feedback/unread/route.ts`, `useCpFeedback.ts`, `channel-partners/[id]/chat/route.ts`, `ChannelPartnerEnquiriesTable.tsx`, `AssignedChannelPartnersView.tsx` (renderer reuse only), `sourcing/page.tsx` (D6), and a test-only seam if needed | about 6 (overview suite, owner-table suite, projection unit and fixture tests, contract test, role negatives, `cpFeedback` suites extended) |
| 0a-2 | 1. FU2, RM1 POST, FU4 lead check. 2. Gate on the write routes; senior sales manager out of the report lists. 3. Author from session in FU2, FU9 POST and the loan route. 4. Blank rejection. 5. Attachments: lead check, delete order, upload transaction. 6. `/api/employees` revocation. | its own approval; D12 (write) | 0 | about 12: `followups/route.ts`, `leads/[id]/follow-ups`, `loan/route.ts`, 3 attachment routes, `followups/[id]`, `reminders/route.ts`, `reminders/[id]`, `employees/route.ts`, `siteVisitInsights.ts`, `siteVisitInsightsDb.ts` | about 4 |
| 0b | Remaining decisions in section 20; 5-row listing | 0a not required | 0 | 0 | 0 |
| 1 | `access.ts`, `followUpSource.ts`, `reminderSource.ts`, `cpThreadSource.ts`, `reportSource.ts`, `timeline.ts`, `manifest.ts`, `types.ts`; the route with the sync of 10.1. Reuses `sourcingOwnership.ts`, `sourcingProjection.ts` and `crmRoles.ts` | 0b; D33 | about 9 | 1–2 (an export from `cpFeedbackSync.ts`; the grep test) | about 3 |
| 2 | `LeadInteractionTimeline`, composer, toggle, `useInteractions`, item renderers; mount in `LeadDetailsPanel`, the CP enquiry drawer and CP Chat; refactor the Follow-ups tab onto it; hide the header button; flag helper | 1, D17 | about 5 | 5–7: `LeadDetailsPanel.tsx`, `LeadDetailsHeader.tsx`, `ChannelPartnerEnquiriesTable`, `CpChatPanel.tsx`, `AssignedChannelPartnersView.tsx`, `followUpSync.ts` guard | about 3 |
| 3 | Report cards and folded notes; open-reminder strip; F4/F5 | 2, branch cleanup, D14, D15, D18 | 0–1 migration | 3–4: `reportSource.ts`, `siteVisitInsightsDb.ts`, `reminder.service.ts`, `FollowUpSiteVisitReports` guard | about 2 |
| 4 | Idempotency; push id; recipient by id; deep links | 2, migration approval | 1 migration | about 7: `cpFeedbackSync.ts`, `cp-feedback/route.ts`, `replies/route.ts`, `useCpFeedback.ts`, `feedPushHandler.ts`, `dashboard/page.tsx`, `sales/page.tsx` | about 2 |
| 5 | Retire FU8, FU9, `broadcastFollowUp`, old panels | all, approval | 0 | about 6 | 0 |

**Totals (estimate):** about 21 new files, about 68 modified file-touches across about 52 distinct files (roughly 17 frontend and 35 backend), about 26 test files, and 2–3 migrations, all additive.

---

## 22. Final recommendation

1. **N1 is done** (`2a9ebd4`, not pushed).
2. **Approve 0a-1A, then 0a-1B, then 0a-2, each on its own.** Together they close real exposures that exist today (R-A1, R-A5, R-A6, R-A18, R-A19, R-A21, R-D1) whether or not the merge goes ahead. The 0a-1 characterization baseline is in place.
   - Before 0a-1A: answer D12 (read), D19 and D27.
   - Before 0a-1B: answer D3, D26, D28, D30, D31 and D32, and D6 if non-CP leads go in.
   - D20 is confirmed except its Receptionist row.
3. **Keep the surfaces separate.**
   - A, the general follow-up API, follows its own role table.
   - B, the CP overview, stays the Sourcing Manager's follow-up view, filtered per lead and projected.
   - B′, the per-lead history, serves the lead-level owner of one lead, and nothing about the partner.
   - C, the shared timeline, renders only what the server sends.
   - Every one of them sits behind the six-role gate.
4. **Decide the rest of 0b**, including D24, D25 and D33.
5. **Then build Option C2:** one read-only route, one access rule, one projection module, one shared component in three hosts, and the existing write APIs behind an explicit, default-OFF toggle.
6. **Before Phase 3:** clean up the branch, authorize a read-only production check, and apply 12-09 to test and then production with your approval.

Nothing in this plan moves, rewrites or deletes data. Every phase can be switched off with one environment variable.
