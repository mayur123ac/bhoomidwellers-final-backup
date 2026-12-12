# CP Feedback and Follow-up: architecture audit

| | |
|---|---|
| Date | 2026-12-08 |
| Scope | Audit only. No code, schema, API or UI was changed. This file is the only change. |
| Code audited | Working tree of branch `test/site-visit-insights` (base commit `c59f198`), **including uncommitted work** |
| Database audited | Neon **test** branch `ep-soft-sea-a1wc9bxj`, read-only transaction, schema and aggregate counts only |
| Production | **Not queried.** Everything about production is UNCONFIRMED here. |

Paths are relative to `frontend/`. **UNCONFIRMED** marks anything not verified from code or the test database. Findings come from reading code; behaviour was not exercised in a running app.

**Uncommitted and not in `c59f198`:** the Site Visit Report integration (report card in Follow-ups, report message in CP Feedback, `src/lib/cpFeedbackReport.ts`, `src/lib/siteVisitReportView.ts`). Its migration `2026-12-09_cp_feedback_site_visit_report.sql` is **not applied** to the test database (`cp_feedback.site_visit_report_id` is absent).

---

## 1. Executive summary

1. **The two systems share nothing at the data level.** Follow-up is `follow_ups` + `follow_up_attachments` + `lead_reminders`. CP Feedback is four `cp_feedback*` tables. No foreign key or code path links them.
2. **"Follow-up" is two things.** `follow_ups` is an append-only activity log (notes, calls, system events). It has no status, no owner and no completion. Scheduling and completion live only in `lead_reminders`.
3. **`follow_ups` is load-bearing.** At least 15 code paths write it and about 20 read it (dashboards, notifications, deal stage, analytics, AI assistant, public v1 API). Some parse the message text.
4. **CP Feedback is the stronger messaging layer:** threads, replies, quotes, reactions, edit, soft delete, per-user read state, delta sync, per-thread authorization, database tenant triggers.
5. **Their access rules differ sharply.** CP Feedback is authorized per thread. The follow-up and reminder write routes only require a signed-in user in the organization (§11).
6. **Recommendation:** one **unified timeline and composer in the UI, with the stores kept separate**. Compose the view at read time; make the user choose the audience of each message. No data migration.
7. **Fix first:** the follow-up access gaps and the reminder popup problem (§12) should be addressed before the two feeds are put side by side.

---

## 2. CP Feedback architecture

### 2.1 Database

Migrations: `scripts/migrations/2026-12-06_cp_feedback.sql`, `2026-12-06_cp_feedback_activity.sql`, `2026-12-09_cp_feedback_site_visit_report.sql`.

| Table | Primary key | Important columns | Foreign keys (verified on test) | Test rows |
|---|---|---|---|---|
| `cp_feedback` (thread root = first message) | `id` uuid | `organization_id`, `channel_partner_id`, `lead_id`, `author_user_id`, `author_role`, `comment` (1–2000 chars), `created_at`, `edited_at`, `deleted_at`, `deleted_by`, `last_activity_at` | organization, channel_partner, lead (`walkin_enquiries`), author, deleted_by: all `ON DELETE RESTRICT` | 7 |
| `cp_feedback_replies` | `id` uuid | `feedback_id`, `quoted_reply_id`, `author_user_id`, `author_role`, `comment` (1–2000), `created_at`, `edited_at`, `deleted_at` | feedback (CASCADE), quoted reply (SET NULL), organization, author | 2 |
| `cp_feedback_reactions` | `id` uuid | exactly one of `feedback_id` / `reply_id`, `user_id`, `reaction` (`up`/`down`) | feedback, reply, user (CASCADE), organization | 0 |
| `cp_feedback_reads` | (`user_id`, `feedback_id`) | `last_read_at` | user, feedback (CASCADE), organization | 9 |

Triggers (verified): insert validation that the lead belongs to that CP and organization; immutability guard on identity columns; child organization checks; `last_activity_at` maintenance on edits, replies and reactions.

| Topic | How it works |
|---|---|
| Sender | `author_user_id` plus `author_role` frozen at write time |
| Recipient | **No recipient column.** Audience is derived by rule (§2.4) |
| Lead | `lead_id` (required) |
| CP | `channel_partner_id` (required, fixed at creation) |
| Sourcing Manager | Not stored. Read live from `walkin_enquiries.sourcing_manager_id` and `channel_partners.assigned_sourcing_manager_id` |
| Tenant | `organization_id` on all four tables, plus triggers |
| Attachments | None |
| Metadata | None, apart from the pending `site_visit_report_id` |
| Read state | Per user, per thread (`cp_feedback_reads`) |
| Delivery tracking | None. Push is fire-and-forget; `src/lib/fcm/sendPush.ts` only reads `device_tokens` |
| Status | None beyond edited / deleted |

**Migration state:** the repository has no migration runner or ledger, so state is inferred from schema.

| Migration | Test `ep-soft-sea` | Production |
|---|---|---|
| 12-06 CP Feedback + activity | Present (verified) | UNCONFIRMED (project notes record it as applied on 2026-12-06) |
| 12-07 Site visit insights | Present (verified) | UNCONFIRMED (notes: not applied) |
| 12-08 Enquiry details | Present | UNCONFIRMED (notes: not applied, held for audit-retention review) |
| 12-09 Report link | **Not applied** (verified) | UNCONFIRMED (never applied by this work) |

### 2.2 APIs and services

All routes use `gateViewer()` (`src/lib/cpFeedback.ts`): signed in, role in {admin, site head, sales manager, senior sales manager, sourcing manager}, organization from the session. Unreadable threads answer 404. Success shape is `{ success: true, data }`; errors `{ success: false, message }`. Missing tables give an empty result with `setupPending` on reads and 503 on writes.

| Route file (`src/app/api/…`) | Method | Purpose and input | Returns | Tables | Extra rule |
|---|---|---|---|---|---|
| `cp-feedback/route.ts` | GET | Exactly one of `cpId`/`leadId`; `limit` ≤ 50, `cursor` or `since` | `items`, `nextCursor`, `cursor`, `fingerprint`, `truncated` | feedback, replies, reactions, reads, lead, CP, users | scope check + per-thread SQL filter |
| | POST | `{leadId, cpId?, comment}` | new thread, 201 | `cp_feedback` | create roles + `canEditLead`; 422 if lead has no CP |
| `cp-feedback/[id]/route.ts` | GET / PATCH / DELETE | read; `{comment}` edit; soft delete | thread | `cp_feedback` | edit: author; delete: author or admin; report messages not editable (uncommitted) |
| `cp-feedback/[id]/replies/route.ts` | POST | `{comment, quotedReplyId?}` | thread, 201 | replies | any reader of the thread |
| `cp-feedback/[id]/replies/[replyId]/route.ts` | PATCH / DELETE | edit / soft delete reply | thread | replies | author; delete also admin |
| `cp-feedback/[id]/reactions/route.ts` | PUT | `{reaction: "up"\|"down"\|null, replyId?}` | thread | reactions | any reader |
| `cp-feedback/read/route.ts` | POST | `{feedbackIds[]}` (≤100) | `{marked}` | reads | only readable threads |
| `cp-feedback/unread/route.ts` | GET | none | `{total, byCp, byLead}` | feedback, replies, reads | participant threads only |
| `channel-partners/[id]/feedback/route.ts` | GET / POST / DELETE | CP-scoped form of the same | same | same | CP scope check |

| Service | Role |
|---|---|
| `src/lib/cpFeedback.ts` | Roles, `canReadThread`, `readableThreadSql`, SQL allow-list, DTO assembly, `notifyThread`, error mapping |
| `src/lib/cpFeedbackSync.ts` | Paging, delta, fingerprint, create, delete |
| `src/lib/cpFeedbackReport.ts` (uncommitted) | Posts and renders Site Visit Report messages |
| `src/lib/leadDeletion.ts` | Deletes `cp_feedback` rows before the lead |

No server actions exist anywhere in `src/` for either system.

### 2.3 Frontend

```
Dashboards: app/dashboard/page.tsx, sales/page.tsx, receptionist/page.tsx
└─ components/leads/LeadDetailsPanel.tsx
   ├─ LeadDetailsHeader.tsx        "CP Feedback" button (desktop ~l.447, mobile ~l.518)
   └─ LeadCpFeedbackPanel.tsx      right column when rightPanel === "smchat"
      └─ cpFeedback/CpFeedbackThread.tsx ── useCpFeedback.ts
         └─ cpFeedback/ReportMessage.tsx (uncommitted)

app/dashboard/sourcing/page.tsx, components/AdminCpChatWrapper.tsx
└─ components/CpChatPanel.tsx      "Feedback" tab + unread badges
   └─ CpFeedbackThread (scope = CP)
```

- **Button visibility:** `lead.source === "Channel Partner"` (header) and a CP Feedback role (`LeadDetailsPanel.tsx:123`). Receptionists never see it.
- **Open:** toggles the right column between Deal Stage, Follow-ups and CP Feedback.
- **Load / sync:** one full load, then `?since=` deltas through `src/lib/hooks/useDeltaPolling.ts` (2 s, backing off to 5 s and 10 s when idle; full refresh every 5 minutes or when the fingerprint changes).
- **Send:** optimistic, with retry and discard.
- **Unread badges:** `useCpFeedbackUnread` polls `/api/cp-feedback/unread` every 30 s.
- **Lead details:** each card shows an allow-list (lead number, name, configuration, budget, timeline, use, interest, owner, status). No phone, email or documents.
- **State:** local React state in the hook; no global store. No Supabase Realtime or SSE.

### 2.4 Business workflow and relationships

1. Admin, Site Head, Sales Manager or Senior SM opens a CP-sourced lead and writes feedback. Server requires `canEditLead` and `walkin_enquiries.channel_partner_id`.
2. The row stores lead, CP and author.
3. `notifyThread` pushes to: author, CP's Sourcing Manager, lead's Sourcing Manager and repliers, except the actor, each re-checked against current access.
4. The Sourcing Manager reads it in CP Chat → Feedback and replies.

Who can read a thread: admin and site head (organization-wide); the author; a Sourcing Manager assigned to the CP **or** the lead; a Sales Manager or Senior SM who can edit the lead.

**The Channel Partner never receives anything.** This is internal staff messaging *about* a CP. No `channel partner` user accounts exist in the test database.

```mermaid
flowchart LR
  subgraph Existing
  L[walkin_enquiries] -- channel_partner_id --> CP[channel_partners]
  CP -- assigned_sourcing_manager_id --> SMp[Sourcing Manager: partner level]
  L -- sourcing_manager_id --> SMl[Sourcing Manager: enquiry level]
  L -- assigned_to_user_id --> SM[Sales Manager]
  F[cp_feedback] -- lead_id --> L
  F -- channel_partner_id --> CP
  end
```

Both Sourcing Manager links grant access and both are notified. In test data, 523 leads have a CP, none lack a Sourcing Manager, and 5 have two different ones.

```mermaid
flowchart LR
  subgraph "Existing: CP Feedback data flow"
  U[SM / Site Head / Admin] --> UI[CpFeedbackThread]
  UI -->|POST /api/cp-feedback| API[createFeedback]
  API --> DB[(cp_feedback)]
  API --> N[notifyThread] -->|FCM| S[Sourcing Manager]
  S --> TAB[CP Chat: Feedback tab]
  TAB -->|poll ?since=| API2[GET routes] --> DB
  TAB -->|reply| R[(cp_feedback_replies)]
  end
```

---

## 3. Follow-up architecture

### 3.1 Database

| Table | PK | Important columns | Foreign keys (verified) | Test rows |
|---|---|---|---|---|
| `follow_ups` | `id` serial | `lead_id`, `message` (no DB length limit), `created_by_name`, `created_by_id`, `created_by_role`, `follow_up_type` (`note`, `call`, `internal_message`, `sm_reply`), `sent_to_role`, `sent_to_user_id`, `parent_follow_up_id`, `read_at`, `followup_date` (varchar), `site_visit_date` (varchar), `client_message_id`, `organization_id` (nullable), `created_at` | organization (RESTRICT), `created_by_id` (SET NULL). **No FK on `lead_id`** | 1384 |
| `follow_up_attachments` | `id` | `follow_up_id`, `uploaded_by`, `file_name`, `mime_type`, `file_size`, `r2_object_key`, `organization_id` | **None** | 3 |
| `lead_reminders` | `id` | `lead_id`, `assigned_user_id`, `created_by_id`, `reminder_type` (follow_up, callback, site_visit, payment, document), `note`, `remind_at`, `status` (pending, notified, completed, cancelled), `notified_at`, `completed_at`, `cancelled_at`, `deleted_at`, `deleted_by` | lead (no cascade), organization, creator, assignee (CASCADE), deleter | 16 |
| `organization_followup_deletion_permissions` | `organization_id` | `delete_roles[]` | none; also created at runtime by `src/lib/followUpDeletionPermissions.ts` | — |
| `site_visits` | `id` | `lead_id`, `visit_date`, `status`, `created_by_id` | lead (CASCADE), organization, creator | 179 |
| `caller_follow_ups` | — | separate caller-module log | not audited further | 0 |

Unique index `(organization_id, client_message_id)` gives retry safety on `POST /api/followups`.

**Scheduling, next date, completion**

| Concept | Where it actually lives |
|---|---|
| Scheduled follow-up | `lead_reminders.remind_at` |
| Completion | `lead_reminders.status` / `completed_at` |
| Owner | `lead_reminders.assigned_user_id`, always the creator (the API takes no assignee) |
| "Next follow-up date" | No dedicated field. `follow_ups.followup_date` has 0 non-empty rows in test; CP Chat derives "next follow-up" from it, so it shows none there |
| Next site visit | `follow_ups.site_visit_date` (234 rows) and `site_visits` |
| "N days no contact" | Derived from the latest `follow_ups.created_at` in `src/lib/notifications/feed.ts` |

**Site Visit Report relationship:** submitting a report writes a `follow_ups` note (no `report_id` column, text only), possibly a `site_visits` row, and `follow_ups.site_visit_date`. `site_visit_reports.next_site_visit_id` links to the visit. No report ↔ reminder link exists.

**Test data health**

| Measure | Value |
|---|---|
| `follow_ups` with no matching lead | **88** |
| Cross-organization lead mismatch | 0 |
| By leading text (approximate classification) | visit report 604, other/typed 510, lifecycle 226, reminder 31, loan 13 |
| `internal_message` / `sm_reply` rows | 0 |
| Reminders `pending` more than 10 minutes overdue | **5 of 5** pending (whether any cron targets this database is UNCONFIRMED) |

### 3.2 APIs

"Session only" means `requireSession()` plus organization scoping, with **no role or lead-ownership check**. `src/middleware.ts` does CSRF checks on `/api/*` and no role gating.

| Route file (`src/app/api/…`) | Method | Input | Returns | Tables | Authorization |
|---|---|---|---|---|---|
| `followups/route.ts` | GET | `lead_id?`, `assignedToMe=1?` | all or one lead's rows | `follow_ups` | Session only. Without parameters returns **every follow-up in the organization** |
| | POST | `leadId`, `message`, `salesManagerName`/`createdBy`, `siteVisitDate`, `clientMessageId` | row, 201 | `follow_ups`, deal-stage outbox | Session only. **Display author name comes from the request body** |
| | POST (`follow_up_type: internal_message`) | `leadId`, `message` ≤500 | 201 | `follow_ups`, `users` | receptionist only; recipient resolved from the lead's `assigned_to` name |
| | POST (`sm_reply`) | `parent_follow_up_id` | 201 | `follow_ups` | only the addressed user (role sales manager/admin) |
| `followups/[id]/route.ts` | DELETE | — | `followUpId` | `follow_ups`, attachments, R2, audit log | per-organization role list (admin always). **Hard delete**; no lead check |
| `followups/read/route.ts` | PATCH | `leadId` | marked ids | `follow_ups.read_at` | own internal messages only |
| `followups/unread-count/route.ts` | GET | — | count + previews | `follow_ups` | own internal messages |
| `followups/attachments/route.ts` | POST | multipart `follow_up_id`, files | attachment rows | attachments, R2 | Session only |
| `followups/attachments/[id]/route.ts` | GET / DELETE | — | signed URL (300 s) | attachments, R2 | GET session only; DELETE uploader or admin |
| `followups/attachments/by-follow-ups/route.ts` | POST | `follow_up_ids[]` ≤500 | metadata | attachments | Session only |
| `leads/[id]/follow-ups/route.ts` | GET / POST | body `leadId` | rows | `follow_ups` | Session only. **Ignores the path id**; GET returns the whole organization; GET errors echo `error.message`. No caller found in `src/` (external callers UNCONFIRMED) |
| `v1/followups/route.ts` | GET | `leadId`, paging | rows, excluding addressed messages | `follow_ups` | API key scope `followups:read` |
| `settings/followup-deletion-permissions/route.ts` | settings | roles | roles | permissions table | admin settings (not re-audited) |
| `reminders/route.ts` | POST | `leadId`, `remindAt` (future, ≤90 days), `note` ≤500, `reminderType` | reminder, 201 | `lead_reminders`, `follow_ups` | Session only; lead must be in the organization |
| | GET | `lead_id?`, `status?`, `assigned_to?`, paging | reminders with lead name and **unmasked phone** | reminders, leads, users | admin/site head see all; others only their own |
| `reminders/[id]/route.ts` | PATCH | `action`: complete, cancel, reschedule | reminder | reminders, `follow_ups` | owner or admin; reschedule owner only |
| | DELETE | — | reminder | same | owner or admin; soft delete |
| `reminders/process/route.ts` | GET / POST | `limit` | report | reminders, `follow_ups` | cron secret, token, or admin session |

**Other writers of `follow_ups`**

| File | Writes |
|---|---|
| `src/lib/siteVisitInsightsDb.ts` | Visit report note |
| `src/app/api/call-sessions/[id]/complete/route.ts` | `call` row (JSON message) |
| `src/app/api/call-recordings/[id]/route.ts` | Updates a call row's message |
| `src/webhooks/bolna.webhook.ts` | AI call rows |
| `src/app/api/site-visits/route.ts` | Visit scheduled / status notes |
| `src/app/api/loan/route.ts` | Loan updates |
| `src/app/api/leads/{lost,restore,transfer}/route.ts`, `src/app/api/lost-lead/route.ts` | Lifecycle notes |
| `src/app/api/whatsapp-logs/route.ts` | WhatsApp note (session only; **does not check the lead exists**) |
| `src/services/reminder.service.ts` | "Reminder is due" note (no `created_by_id`) |
| `src/lib/import/engine.ts`, `src/lib/ingestion/bulkInsertLeads.ts` | Imported history |
| Client posts to `/api/followups` | `BookingFormModal.tsx`, `leads/LeadPersonalInfo.tsx`, `dashboard/SiteVisitOverview.tsx`, dashboard pages |

**Readers that must not break:** `notifications/feed.ts`, `monitoring/daily-stats`, `monitoring/employee-performance`, `hr/analytics`, `leads/[id]/revisit-history`, `channel-partners/[id]/chat` (next date and counts only), `channel-partners/[id]/overview` (full note text), `ai-assistant/hydrate.ts`, `sm-ai-chat`, `lib/admin-ai/services.ts`, `v1/followups`, `lib/import/engine.ts`, `lib/leadDeletion.ts`.

**Services and utilities**

| File | Role |
|---|---|
| `src/services/reminder.service.ts` | Marks due reminders notified, adds a note, dispatches channels |
| `src/lib/reminderEvents.ts` | Reminder broadcasts and channel registry |
| `src/lib/fcm/reminderPushHandler.ts` | Push for due reminders |
| `src/lib/fcm/feedPushHandler.ts` | "Follow-up Added" push |
| `src/lib/followUpEvents.ts` | `broadcastFollowUp()` is an **empty function** (old SSE removed) |
| `src/lib/supabase/broadcast.ts` | Supabase Realtime broadcast on `org:<id>` |
| `src/lib/followUpSync.ts` | Realtime subscription, 4 s per-lead polling, merge |
| `src/lib/followUpAttachments.ts` | File validation and rows |
| `src/lib/followUpDeletionPermissions.ts` | Delete roles |
| `src/lib/siteVisitInsights.ts` | Reserved note headings, `isSalesFormNote()` |

**Validation:** empty check on notes; 500-char limit on internal messages only; reserved report headings rejected; file type, size and count limits; reminder date window.

### 3.3 Frontend

```
Dashboards (own follow-up state, send, delete, reminder handlers)
├─ leads/LeadDetailsPanel.tsx
│  ├─ LeadDetailsHeader.tsx        "Follow-ups" button + count
│  └─ LeadFollowUpPanel.tsx
│     ├─ (enquiry summary bubble)
│     ├─ siteVisitInsights/FollowUpSiteVisitReports.tsx (uncommitted)
│     ├─ ManualCallBubble.tsx
│     ├─ FollowUpAttachments.tsx
│     └─ FollowUpComposer.tsx      clock icon → reminder
├─ ReminderModal.tsx               create, list, complete, cancel, reschedule
└─ ReminderDuePopup.tsx ── hooks/useOverdueReminders.ts
```

| Area | Detail |
|---|---|
| Lead Detail | `LeadDetailsPanel` used by `dashboard/page.tsx` (3 places), `sales/page.tsx`, `receptionist/page.tsx` |
| Other composers | Dashboard pages also post notes from their own views (e.g. `receptionist/page.tsx` ~l.6056) |
| Data fetching | Admin and receptionist load all follow-ups; sales uses `?assignedToMe=1`; open lead polls every 4 s |
| State | Page-level `useState`; `useAdminData` in two pages; optimistic send keyed by `clientMessageId` |
| Dashboards | Lead tables derive Property Type, Budget, Status from note text; `RevenueIntelligenceView.tsx` and `employees/page.tsx` read all follow-ups |
| Hooks | `useFollowUpAttachments.ts`, `useFollowUpDeletionPermission.ts` |
| Reminder UI | `ReminderModal`, `ReminderDuePopup`, notification centre via `lib/notifications/feed.ts` |

### 3.4 Business workflow

1. **Note:** Sales Manager types in the composer → `POST /api/followups` → row + deal-stage "contacted" event → realtime broadcast → push to the assigned manager if someone else wrote it. Files upload afterwards against the new id.
2. **Schedule:** clock icon → `ReminderModal` → `POST /api/reminders` → reminder row (assigned to self) and a "reminder set" note in one transaction.
3. **Trigger:** `vercel.json` runs `/api/reminders/process` every minute → status `notified`, "due" note, realtime event, push.
4. **Complete / cancel / reschedule:** `PATCH /api/reminders/{id}` → status change and a matching note.
5. **History:** the notes themselves. Reminder rows keep the latest state only; a reschedule overwrites `remind_at`.

```mermaid
flowchart LR
  subgraph "Existing: Follow-up data flow"
  U[Sales Manager] --> C[FollowUpComposer]
  C -->|POST /api/followups| A[followups route] --> F[(follow_ups)]
  A --> O[(deal_stage_outbox)]
  A --> RT[Supabase broadcast org channel]
  A --> P[FCM to assigned SM]
  C -->|files| AT[(follow_up_attachments + R2)]
  U --> RM[ReminderModal] -->|POST /api/reminders| LR[(lead_reminders)]
  RM -.note.-> F
  CRON[cron every minute] --> PR[reminder.service] --> LR
  PR -.due note.-> F
  SYS[loan, visits, calls, lifecycle, import] --> F
  F --> D[dashboards, notifications, analytics, AI, v1 API]
  end
```

---

## 4. Database table comparison

| | CP Feedback | Follow-up |
|---|---|---|
| Tables | `cp_feedback`, `_replies`, `_reactions`, `_reads` | `follow_ups`, `follow_up_attachments`, `lead_reminders`, delete-permission table |
| Id type | uuid | integer |
| Lead link | FK, RESTRICT | `follow_ups`: none. `lead_reminders`: FK |
| CP link | FK, required | none (only through the lead) |
| Sourcing Manager | live lookup | none |
| Organization | required + triggers | nullable on `follow_ups`; no trigger |
| Author | `author_user_id` required | name required, id optional |
| Delete | soft | follow-up hard; reminder soft |
| Edit history | `edited_at` flag only | none |

## 5. API comparison

| Capability | CP Feedback | Follow-up |
|---|---|---|
| List | `GET /api/cp-feedback`, `GET /api/channel-partners/[id]/feedback` | `GET /api/followups`, `GET /api/leads/[id]/follow-ups`, `GET /api/v1/followups` |
| Create | `POST /api/cp-feedback` | `POST /api/followups` (and the legacy leads route) |
| Reply | `…/[id]/replies` | `sm_reply` type |
| Edit | `PATCH` thread / reply | none |
| Delete | `DELETE` (soft) | `DELETE /api/followups/[id]` (hard) |
| Read state | `…/read`, `…/unread` | `followups/read`, `followups/unread-count` |
| Reactions | `…/[id]/reactions` | none |
| Files | none | `followups/attachments*` |
| Schedule | none | `reminders*` |

## 6. Frontend comparison

| | CP Feedback | Follow-up |
|---|---|---|
| Panel | `LeadCpFeedbackPanel.tsx` | `LeadFollowUpPanel.tsx` |
| Thread | `CpFeedbackThread.tsx` | inline list in the panel |
| Composer | inside the thread | `FollowUpComposer.tsx` |
| Data hook | `useCpFeedback.ts` | page-level state + `followUpSync.ts` |
| Sourcing Manager view | `CpChatPanel.tsx` Feedback tab | `CpChatPanel` / `AssignedChannelPartnersView.tsx` via the CP overview API |
| Tests | `CpFeedbackThread.test.tsx`, two API suites | attachment, deletion-permission and reminder suites |

### Direct comparison

| # | Dimension | CP Feedback | Follow-up |
|---|---|---|---|
| 1 | Purpose | Staff ↔ Sourcing Manager discussion about a CP's lead | Lead activity log and personal reminders |
| 2 | Roles | admin, site head, SM, SSM, sourcing manager | any signed-in user (API); UI on admin, sales, receptionist dashboards |
| 3 | Tables | 4 | 3 + permissions |
| 4 | Foreign keys | complete | partial (§4) |
| 5 | APIs | 8 route files | 9 follow-up + 3 reminder route files |
| 6 | Components | §2.3 | §3.3 |
| 7 | Message storage | thread + replies | flat rows; one-level parent for internal messages |
| 8 | Lead | required | required by convention |
| 9 | CP | required | none |
| 10 | Sourcing Manager | central | not addressed |
| 11 | Scheduling | none | reminders |
| 12 | Reminders | none | yes |
| 13 | Notifications | push to participants, access re-checked | push to assigned SM; reminder push; in-app feed |
| 14 | Attachments | none | yes |
| 15 | Read/unread | per user, all messages | only internal messages |
| 16 | History | thread, soft delete | full log, hard delete possible |
| 17 | Status | none | reminders only |
| 18 | Realtime | 2 s delta polling | Supabase broadcast + 4 s polling |
| 19 | RBAC | per thread | mostly session only |
| 20 | Tenant | app + database triggers | application filters |

**Duplicate functionality:** two lead-linked message stores with composers, optimistic send, replies and read markers; two different "conversation between staff" features (`internal_message`/`sm_reply` vs CP Feedback).

**Overlap:** both can carry customer progress to colleagues; both push on new messages; both now present Site Visit Report information.

**Unique to CP Feedback:** threading, quoting, reactions, editing, soft delete, per-user read state, per-thread authorization, CP and Sourcing Manager routing, delta sync.

**Unique to Follow-up:** reminders and completion, attachments, calls and recordings, system events, deal-stage evidence, analytics, public API, works for leads without a CP.

**Must not break:** the `• Label: value` lines parsed from visit-report notes; `follow_ups.created_at` as "last contact"; the `follow_up_created` deal-stage event; `follow_ups.site_visit_date` for notifications; the unit test that forbids CP Feedback code from reading follow-up, visit, reminder or chat tables; lead deletion order.

**Data consistency problems**

| Problem | Evidence |
|---|---|
| Button shows for leads CP Feedback cannot post on | 96 of 619 leads with source "Channel Partner" have no `channel_partner_id` (server answers 422) |
| Orphaned follow-ups | 88 rows |
| Assignment by name vs id | 6 leads have `assigned_to` but no id; follow-up push and internal messages resolve by **name** |
| Two Sourcing Managers on one lead | 5 leads |
| CP changed after a thread starts | thread keeps its original CP |
| Next follow-up date | column unused in test data |
| Report details in two places | text note in `follow_ups` and structured report; the note is a snapshot per submit |

---

## 7. Existing workflow diagrams

CP Feedback: §2.4. Follow-up: §3.4. Lead → CP → Sourcing Manager: §2.4.

**Site Visit Report → CP Feedback** (implemented, uncommitted, migration not applied):

```mermaid
sequenceDiagram
  participant S as SM / Site Head / Admin
  participant R as saveReport (one transaction)
  participant DB as Database
  participant M as Sourcing Manager
  S->>R: Submit report
  R->>DB: report, flats, financials
  R->>DB: follow_ups note (existing behaviour)
  alt first submit AND lead has a CP AND role may write CP Feedback
    R->>DB: cp_feedback row with site_visit_report_id (unique)
  else edit of a submitted report
    R->>DB: bump last_activity_at only
  end
  R-->>S: saved (commit)
  R->>M: push after commit
  M->>DB: reads card, built from the report at read time
```

Receptionist submissions post no message; older reports are not backfilled; own contribution and the financial profile are never included. Until the migration is applied, nothing is posted.

---

## 8. Proposed unified architecture (PROPOSED, not built)

### 8.1 The three options

| | A. CP Feedback messages carry follow-up data | B. Follow-up rows linked to CP conversations | C. Shared interaction model |
|---|---|---|---|
| Fit with schema | Poor: `channel_partner_id` is required, yet 506 of 1029 test leads have no CP | Partial: needs a link column and a rule for which rows link | Good if the sharing happens at read time |
| Migration | 1,384 rows rewritten; ~15 writers and ~20 readers repointed; text parsers kept alive | Add columns; backfill decisions per row; dual writes | **C1 (physical new table):** copy everything, dual-write for a period. **C2 (read-time composition):** none |
| Exposure risk | High: internal notes become visible to Sourcing Managers | High if linking is automatic | Low: each item keeps its own rule |
| Duplicates | During migration | Likely (same text in two tables) | None in C2 |
| Rollback | Very hard | Medium | C2: switch the UI back |
| Verdict | Reject | Not recommended | **Recommend C2** |

### 8.2 Recommended design: one timeline, separate stores

```mermaid
flowchart TB
  subgraph "PROPOSED"
  P[Lead Detail: single Follow-ups panel]
  P --> T[New read API: lead timeline]
  T -->|team rule| F[(follow_ups)]
  T -->|team rule| LR[(lead_reminders)]
  T -->|canReadThread| CF[(cp_feedback + replies)]
  T -->|report access rules| SV[(site_visit_reports)]
  P --> CMP{Composer: choose audience}
  CMP -->|Team note| A1[POST /api/followups]
  CMP -->|Share with Sourcing Manager| A2[POST /api/cp-feedback]
  CMP -->|Remind me| A3[POST /api/reminders]
  A2 --> CF
  CF --> SMV[Sourcing Manager: CP Chat Feedback tab, unchanged]
  end
```

Principles:

1. **Existing write APIs stay.** Only the reading is combined.
2. **Audience is explicit and defaults to "Team note".** Nothing moves into CP Feedback automatically, except the report message that already does.
3. **Each source applies its own access rule** on the server. A merged response never widens access.
4. **The timeline reader is a new module.** `cpFeedback*` files keep their no-follow-up rule.
5. **Sourcing Managers keep their current view.** They do not get the team timeline.
6. **CP threads stay threads** (a card with replies inside the timeline), reusing `CpFeedbackThread` pieces.
7. **Remove the button, keep the capability:** move its unread badge to the Follow-ups button; show the "Share with Sourcing Manager" choice only when `channel_partner_id` is set and the role may create.
8. **Reports:** show one report card per report. Hide the matching auto-note and CP message visually, or collapse them into the card. Reliable matching needs a report id on the note (see schema changes).

Follow-up features map as: creation → composer; scheduling, reminders, completion → `lead_reminders`; history → merged timeline; next follow-up date → earliest open reminder; customer interaction → notes, calls, reports.

```mermaid
flowchart LR
  subgraph "PROPOSED: report in the unified timeline"
  R[Submit report] --> DB[(site_visit_reports)]
  R --> N[(follow_ups note, unchanged)]
  R --> M[(cp_feedback linked message, existing infrastructure)]
  DB --> CARD[One report card in the timeline]
  M --> SM[Sourcing Manager thread]
  M -.replies.-> CARD
  end
```

---

## 9. Data flow diagrams

| Required diagram | Section |
|---|---|
| Existing CP Feedback | §2.4 |
| Existing Follow-up | §3.4 |
| Proposed unified | §8.2 |
| Lead → CP → Sourcing Manager | §2.4 |
| Site Visit Report → CP Feedback | §7 (existing, uncommitted), §8.2 (proposed) |

---

## 10. Migration strategy

**Reuse as they are:** all four `cp_feedback*` tables, `follow_ups`, `follow_up_attachments`, `lead_reminders`, `site_visit_*`.
**Keep separate:** `follow_ups` and `cp_feedback` (different audiences); `lead_reminders` (state machine); `cp_chat_messages`/`cp_visits` (partner-level chat); `caller_follow_ups`.
**Drop nothing.** No table was shown to be unused.

| Schema change | Needed for | When |
|---|---|---|
| Apply 12-09 report link | Report messages | Before relying on them |
| `follow_ups.site_visit_report_id` (nullable) | De-duplicating note and card | Optional, phase 3 |
| Index review for the merged read | Performance (Neon round trips dominate) | Measure first |
| FK on `follow_ups.lead_id` | Integrity | Only after the 88 orphans are reviewed; separate task |

**Records to migrate:** none for C2. Optional, with approval: link 96 CP-sourced leads to a partner; review orphans. No backfill of report messages is recommended.

**Backward compatibility:** keep every existing endpoint and response shape; keep `/api/v1/followups`; keep CP Chat Feedback; keep note text formats; keep push deep-link strings until they are fixed together.

**Rollback:** put the new panel behind a setting so the two old panels can return without data work.

---

## 11. Security and RBAC assessment

| # | Finding | Severity | Evidence |
|---|---|---|---|
| S1 | Any signed-in organization user can read **all** follow-ups | High | `followups/route.ts` GET; `leads/[id]/follow-ups` GET |
| S2 | Any signed-in user can post notes or reminders on any lead in the organization | High | `followups` POST, `reminders` POST: no `canEditLead` |
| S3 | Note author name is taken from the request | High | `followups/route.ts` POST (`salesManagerName`/`createdBy`); `created_by_id` is correct |
| S4 | Attachments: any organization user can upload to or download from any follow-up | High | `followups/attachments*` |
| S5 | Reminder events broadcast the **customer phone** to the whole organization channel, bypassing phone masking; `GET /api/reminders` returns it unmasked | High | `reminderEvents.ts`, `reminders/route.ts` |
| S6 | Follow-up text broadcast org-wide, including addressed internal messages | Medium | `followups/route.ts`; channel access policy UNCONFIRMED |
| S7 | Sourcing Managers can read full follow-up notes for their CP's leads | Medium | `channel-partners/[id]/overview` returns `f.message`, while the CP chat route deliberately excludes it because notes contain amounts |
| S8 | `whatsapp-logs` POST writes a note for an unchecked `lead_id` | Medium | `whatsapp-logs/route.ts` |
| S9 | Error text returned to clients | Low | `followups/read`, `unread-count`, `leads/[id]/follow-ups`, CP overview |

**CP Feedback:** per-thread authorization, 404 on unreadable ids, tenant triggers. No gap found in this reading. Note that Sales Manager comments are included in report messages to the Sourcing Manager (design choice awaiting confirmation).

**Tenant isolation:** CP Feedback is enforced in application and database. Follow-ups rely on application filters; `organization_id` is nullable (0 null rows in test) and there is no lead FK. The reminder processor joins leads and users without an organization condition.

**Unification-specific RBAC risks:** receptionists see follow-ups but not CP Feedback; Sourcing Managers must not receive team notes; a single composer makes "sent to the wrong audience" the main new risk.

---

## 12. Risks and dependencies

**Functional problems found (by reading code, not reproduced)**

| # | Problem | Evidence |
|---|---|---|
| F1 | A due reminder is pushed into **every** subscribed admin and sales dashboard in the organization: the popup does not filter by `assignedUserId` | `useAdminData(pushReminder)` in `dashboard/page.tsx` and `sales/page.tsx`; `useOverdueReminders.pushReminder`. Depends on Realtime delivering (UNCONFIRMED) |
| F2 | Push deep links `?leadId=` and `?cpFeedback=` are not read by any dashboard (only `?tab=` is) | `cpFeedback.ts` `deepLinkFor`, FCM handlers, `dashboard/page.tsx` |
| F3 | Follow-up and reminder pushes link to `/dashboard`, which middleware redirects for Sales Managers, losing the query | `middleware.ts` |
| F4 | Reminder pushes and realtime events are sent inside the processor transaction, before commit | `reminder.service.ts` |
| F5 | The due-row `FOR UPDATE SKIP LOCKED` runs outside a transaction; duplicates are prevented only by the status check | same |
| F6 | `broadcastFollowUp` is a no-op still called by several routes | `followUpEvents.ts` |
| F7 | Section headers of the Site Visit form no longer collapse in the working tree; 15 form tests fail | observed 2026-12-08 |

**Migration and integration risks**

| Risk | Note |
|---|---|
| Duplicate messages | Report note + report card + CP message in one view; same text typed to both audiences |
| Duplicate follow-ups | Legacy leads route has no idempotency; reminder actions add notes automatically |
| Duplicate reminders | No uniqueness rule on `lead_reminders` |
| Missing relationships | `follow_ups.lead_id`, `follow_up_attachments.follow_up_id`, report ↔ note, reminder ↔ note |
| Ordering and paging | Two id types and two sync methods (4 s polling vs 2 s cursor) |
| Performance | Merged read adds database round trips |
| Historical data | Keep all rows; lead deletion already removes follow-ups, reminders and CP Feedback for that lead |
| API dependencies | Public v1 follow-ups; note-text parsers in dashboards and monitoring |
| Uncommitted work | The branch carries unrelated uncommitted changes in files this work would touch |

---

## 13. Recommended implementation phases

| Phase | Content | Schema |
|---|---|---|
| 0 | Decide the open questions. Fix S1–S5 and F1 as their own change with tests | none |
| 1 | Server timeline reader with per-source access rules; tests for role and tenant isolation | none |
| 2 | Single panel: timeline, audience selector, reminder action; remove the button; move the badge. Behind a setting | none |
| 3 | Report card de-duplication; apply 12-09 where approved | 12-09; optional note link |
| 4 | Fix deep links; retire the legacy leads follow-up route after confirming no external caller | none |
| 5 | Optional data cleanup (orphans, unlinked CP leads, FK) | with approval |

---

## 14. Unresolved questions and missing information

**Decisions needed**

1. Does the recommended "one view, separate stores" match what you meant by combining them?
2. Default audience: "Team note" (recommended) or "Share with Sourcing Manager" on CP leads?
3. May receptionists see CP threads in the merged view? Today: no.
4. Should Sourcing Managers keep reading follow-up notes through the CP overview (S7)?
5. Should follow-ups be restricted to people who can access the lead? Some staff may rely on today's open access, including receptionists on duty.
6. Should reminders be assignable to someone else?
7. Is a real "next follow-up date" field wanted, or is the earliest open reminder enough?
8. Should `internal_message` / `sm_reply` remain? No such rows exist in test data.
9. Should Sales Manager comments stay in the Sourcing Manager's report message?

**Missing information (UNCONFIRMED)**

| Item | Why |
|---|---|
| Production schema, row counts, migration state | Production was not queried |
| Whether Supabase Realtime delivers events, and its channel authorization policy | Configured outside this repository's audited files |
| Whether the reminder cron runs in any deployed environment | Needs deployment settings |
| External or mobile callers of legacy endpoints | Not visible in `src/` |
| Whether push notifications reach devices | Needs a device test |
| `caller_follow_ups` flow and deletion-permission settings route | Only noted, not audited in depth |
