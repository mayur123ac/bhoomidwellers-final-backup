// lib/employeeRemoval.ts — HR "Delete employee": hand over open work, then take
// the person out of the CRM while everything they did stays as history.
//
// Why not DELETE FROM users: 119 foreign keys point at users. 42 of them block a
// hard delete (payroll, calls, CP chats…), 27 cascade (pending reminders would
// vanish), and 50 are set to NULL (open leads and channel partners would silently
// lose their owner). So a deleted employee becomes a hidden "tombstone" row
// (users.deleted_at), which login, the HR directory and every assignment picker
// already ignore, and history keeps pointing at a real name.
//
// The flow has three steps, each backed by one export:
//   getRemovalReport  what blocks the deletion, what to check, what is kept,
//                     and what goes with the employee
//   transferOpenWork  hand one category of open work to someone else
//   removeEmployee    re-check under a row lock, then tombstone in one transaction
//
// HR works across organizations, so every statement here takes the organization
// explicitly. Nothing reads the session organization.

import type { PoolClient, QueryResult } from "pg";
import { isAssignableRole } from "@/lib/leadAuth";
import { recordPartnerReassignmentHistory } from "@/lib/sourcingAssignment";
import { isManagerEligible, processQueueForManager } from "@/lib/walkInQueue";
import { sessionRevocationNow } from "@/lib/passwordReset";

/** Anything that can run a parameterised query: a Pool or a PoolClient. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<QueryResult<any>>;
}

export interface RemovalActor {
  userId: number | null;
  name: string;
  role: string | null;
}

// ── Roles ─────────────────────────────────────────────────────────────────────

/** "Sales_Manager ", "sales manager" and "SALES MANAGER" all become "sales manager". */
export function normalizeRoleName(role: unknown): string {
  return String(role ?? "").trim().toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ");
}
const roleIs = (...names: string[]) => (role: string) => names.includes(normalizeRoleName(role));
const isSiteHead = (role: string) => normalizeRoleName(role).includes("site head");
const isSuperAdmin = (role: string) => normalizeRoleName(role) === "super admin";
const isHrCapable = roleIs("hr", "human resources", "admin");
const isReminderOwner = roleIs("admin", "site head", "receptionist", "sales manager", "senior sales manager");

// ── Shared SQL fragments ($1 = employee id, $2 = organization id) ────────────

const OPEN_LEAD = `COALESCE(w.is_lost_lead, false) = false
  AND LOWER(COALESCE(TRIM(w.status), '')) NOT IN ('closing', 'closed')`;

const LEAD_LABEL = `'#' || COALESCE(w.sr_no::text, w.id::text) || ' ' || COALESCE(w.name, '')`;

/**
 * Legacy leads carry only the owner's name (the id column is NULL). They count
 * as this employee's only when the name matches theirs AND no other current
 * employee in the organization has the same name.
 */
const nameOnlyMatch = (col: string) => `(
  ${col} IS NOT NULL
  AND LOWER(TRIM(${col})) = (SELECT LOWER(TRIM(me.name)) FROM users me WHERE me.id = $1::int)
  AND (SELECT COUNT(*) FROM users u2
        WHERE u2.organization_id = $2::uuid AND u2.deleted_at IS NULL
          AND LOWER(TRIM(u2.name)) = LOWER(TRIM(${col}))) = 1)`;

const OWNED_LEAD_WHERE = `w.organization_id = $2::uuid AND ${OPEN_LEAD}
  AND (w.assigned_to_user_id = $1::int
       OR (w.assigned_to_user_id IS NULL AND ${nameOnlyMatch("w.assigned_to")}))`;

function transferNote(what: string, actor: RemovalActor, fromName: string, toName: string): string {
  const role = actor.role ? ` (${actor.role})` : "";
  return (
    `🔄 ${what} changed by ${actor.name}${role}\n` +
    `• From: ${fromName}\n` +
    `• To: ${toName}\n\n` +
    `Reason: ${fromName} is being deleted from the CRM.`
  );
}

// ── Category registries ───────────────────────────────────────────────────────

interface TransferContext {
  client: PoolClient;
  fromUserId: number;
  fromName: string;
  orgId: string;
  /** null only for categories that allow "nobody". */
  to: { id: number; name: string } | null;
  actor: RemovalActor;
}

interface BlockingDef {
  key: string;
  title: string;
  description: string;
  /** Who may take this work over, in words, for the picker's hint. */
  receivers: string;
  eligible: (role: string) => boolean;
  /** "hr": HR users with access to the org may receive, even from another org. */
  scope?: "org" | "hr";
  /** When set, the work may also be handed to nobody, under this label. */
  clearLabel?: string;
  needs: string[];
  /** SELECT id, label, sort_key … — uses $1 (employee) and $2 (organization). */
  items: string;
  order?: "ASC" | "DESC";
  transfer: (ctx: TransferContext) => Promise<number>;
}

const BLOCKING: BlockingDef[] = [
  {
    key: "leads_owned",
    title: "Open leads they own",
    description: "Leads still being worked. Lost, booked (Closing) and Closed leads stay with them as history.",
    receivers: "Sales Manager, Site Head or Receptionist",
    eligible: (r) => isAssignableRole(r),
    needs: ["walkin_enquiries.assigned_to_user_id", "follow_ups.created_by_id", "lead_assignment_logs.lead_id"],
    items: `SELECT w.id, ${LEAD_LABEL} AS label, w.id AS sort_key FROM walkin_enquiries w WHERE ${OWNED_LEAD_WHERE}`,
    order: "DESC",
    transfer: async ({ client, fromUserId, fromName, orgId, to, actor }) => {
      const res = await client.query(
        `WITH moved AS (
           UPDATE walkin_enquiries w
              SET assigned_to = $3::text, assigned_to_user_id = $4::int,
                  assigned_at = NOW(), last_activity_at = NOW()
            WHERE ${OWNED_LEAD_WHERE}
            RETURNING w.id),
         fu AS (
           INSERT INTO follow_ups (lead_id, message, created_by_name, created_by_id, organization_id)
           SELECT id, $5::text, $6::text, $7::int, $2::uuid FROM moved RETURNING 1),
         lg AS (
           INSERT INTO lead_assignment_logs (lead_id, assigned_to, assigned_by, reason, organization_id)
           SELECT id, $3::text, $6::text, $8::text, $2::uuid FROM moved RETURNING 1)
         SELECT COUNT(*)::int AS n FROM moved`,
        [fromUserId, orgId, to!.name, to!.id, transferNote("Lead owner", actor, fromName, to!.name),
         actor.name, actor.userId, `Employee deleted: ${fromName}`]
      );
      return Number(res.rows[0]?.n ?? 0);
    },
  },
  {
    key: "leads_receptionist",
    title: "Open leads where they are the receptionist",
    description: "The front-desk contact on these leads.",
    receivers: "Receptionist",
    eligible: roleIs("receptionist"),
    needs: ["walkin_enquiries.assigned_receptionist_user_id", "follow_ups.created_by_id"],
    items: `SELECT w.id, ${LEAD_LABEL} AS label, w.id AS sort_key FROM walkin_enquiries w
             WHERE w.organization_id = $2::uuid AND ${OPEN_LEAD} AND w.assigned_receptionist_user_id = $1::int`,
    order: "DESC",
    transfer: async ({ client, fromUserId, fromName, orgId, to, actor }) => {
      const res = await client.query(
        `WITH moved AS (
           UPDATE walkin_enquiries w
              SET assigned_receptionist = $3::text, assigned_receptionist_user_id = $4::int, last_activity_at = NOW()
            WHERE w.organization_id = $2::uuid AND ${OPEN_LEAD} AND w.assigned_receptionist_user_id = $1::int
            RETURNING w.id),
         fu AS (
           INSERT INTO follow_ups (lead_id, message, created_by_name, created_by_id, organization_id)
           SELECT id, $5::text, $6::text, $7::int, $2::uuid FROM moved RETURNING 1)
         SELECT COUNT(*)::int AS n FROM moved`,
        [fromUserId, orgId, to!.name, to!.id, transferNote("Receptionist", actor, fromName, to!.name),
         actor.name, actor.userId]
      );
      return Number(res.rows[0]?.n ?? 0);
    },
  },
  {
    key: "leads_site_head",
    title: "Open leads they oversee as Site Head",
    description: "Leads escalated to them or placed under their supervision.",
    receivers: "Site Head",
    eligible: isSiteHead,
    needs: ["walkin_enquiries.overseeing_site_head_user_id", "follow_ups.created_by_id"],
    items: `SELECT w.id, ${LEAD_LABEL} AS label, w.id AS sort_key FROM walkin_enquiries w
             WHERE w.organization_id = $2::uuid AND ${OPEN_LEAD} AND w.overseeing_site_head_user_id = $1::int`,
    order: "DESC",
    transfer: async ({ client, fromUserId, fromName, orgId, to, actor }) => {
      const res = await client.query(
        `WITH moved AS (
           UPDATE walkin_enquiries w
              SET overseeing_site_head = $3::text, overseeing_site_head_user_id = $4::int, last_activity_at = NOW()
            WHERE w.organization_id = $2::uuid AND ${OPEN_LEAD} AND w.overseeing_site_head_user_id = $1::int
            RETURNING w.id),
         fu AS (
           INSERT INTO follow_ups (lead_id, message, created_by_name, created_by_id, organization_id)
           SELECT id, $5::text, $6::text, $7::int, $2::uuid FROM moved RETURNING 1)
         SELECT COUNT(*)::int AS n FROM moved`,
        [fromUserId, orgId, to!.name, to!.id, transferNote("Overseeing Site Head", actor, fromName, to!.name),
         actor.name, actor.userId]
      );
      return Number(res.rows[0]?.n ?? 0);
    },
  },
  {
    key: "cp_leads_sourced",
    title: "Open channel-partner leads they source",
    description: "Leads where they are the Sourcing Manager on the lead itself.",
    receivers: "Sourcing Manager",
    eligible: roleIs("sourcing manager"),
    needs: ["walkin_enquiries.sourcing_manager_id", "cp_assignment_history.lead_id"],
    items: `SELECT w.id, ${LEAD_LABEL} AS label, w.id AS sort_key FROM walkin_enquiries w
             WHERE w.organization_id = $2::uuid AND ${OPEN_LEAD} AND w.sourcing_manager_id = $1::int`,
    order: "DESC",
    transfer: async ({ client, fromUserId, orgId, to, actor }) => {
      const res = await client.query(
        `WITH moved AS (
           UPDATE walkin_enquiries w
              SET sourcing_manager_id = $3::int, sourcing_manager_assigned_at = NOW(),
                  sourcing_manager_assigned_by = $4::text
            WHERE w.organization_id = $2::uuid AND ${OPEN_LEAD} AND w.sourcing_manager_id = $1::int
            RETURNING w.id),
         h AS (
           INSERT INTO cp_assignment_history (
             lead_id, previous_sourcing_manager_id, new_sourcing_manager_id,
             assigned_by_user_id, assigned_by_name, assigned_by_role, action, assigned_at, organization_id)
           SELECT id, $1::int, $3::int, $5::int, $4::text, $6::text, 'reassigned', NOW(), $2::uuid FROM moved RETURNING 1)
         SELECT COUNT(*)::int AS n FROM moved`,
        [fromUserId, orgId, to!.id, actor.name, actor.userId, actor.role ? actor.role.slice(0, 100) : null]
      );
      return Number(res.rows[0]?.n ?? 0);
    },
  },
  {
    key: "cp_partners_sourcing",
    title: "Channel partners they manage (sourcing)",
    description: "Partners whose new enquiries route to them. Leads that inherit the partner's owner move too.",
    receivers: "Sourcing Manager",
    eligible: roleIs("sourcing manager"),
    needs: ["channel_partners.assigned_sourcing_manager_id", "cp_assignment_history.lead_id"],
    items: `SELECT cp.id, cp.name || COALESCE(' · ' || NULLIF(TRIM(cp.company_name), ''), '') AS label, cp.id AS sort_key
              FROM channel_partners cp
             WHERE cp.organization_id = $2::uuid AND cp.assigned_sourcing_manager_id = $1::int`,
    order: "DESC",
    transfer: async ({ client, fromUserId, orgId, to, actor }) => {
      // Lock first, so the history records the owner each partner really had.
      const prev = await client.query(
        `SELECT id FROM channel_partners
          WHERE organization_id = $2::uuid AND assigned_sourcing_manager_id = $1::int
          FOR UPDATE`,
        [fromUserId, orgId]
      );
      const ids: number[] = prev.rows.map((r: any) => r.id);
      if (ids.length === 0) return 0;
      await client.query(
        `UPDATE channel_partners
            SET assigned_sourcing_manager_id = $1::int, assigned_sourcing_manager_at = NOW(),
                assigned_sourcing_manager_by = $2::text, updated_by = $2::text
          WHERE id = ANY($3::int[]) AND organization_id = $4::uuid`,
        [to!.id, actor.name, ids, orgId]
      );
      await recordPartnerReassignmentHistory(client, {
        changes: ids.map((cpId) => ({ cpId, previousId: fromUserId })),
        newId: to!.id,
        actorUserId: actor.userId,
        actorName: actor.name,
        actorRole: actor.role,
        orgId,
      });
      return ids.length;
    },
  },
  {
    key: "cp_partners_sales",
    title: "Channel partners they manage (sales)",
    description: "Partners assigned to them as the Sales Manager.",
    receivers: "Sales Manager",
    eligible: roleIs("sales manager"),
    needs: ["channel_partners.assigned_sales_manager_id"],
    items: `SELECT cp.id, cp.name || COALESCE(' · ' || NULLIF(TRIM(cp.company_name), ''), '') AS label, cp.id AS sort_key
              FROM channel_partners cp
             WHERE cp.organization_id = $2::uuid AND cp.assigned_sales_manager_id = $1::int`,
    order: "DESC",
    transfer: async ({ client, fromUserId, orgId, to, actor }) => {
      const res = await client.query(
        `UPDATE channel_partners
            SET assigned_sales_manager_id = $3::int, assigned_sales_manager_at = NOW(),
                assigned_sales_manager_by = $4::text, updated_by = $4::text
          WHERE organization_id = $2::uuid AND assigned_sales_manager_id = $1::int`,
        [fromUserId, orgId, to!.id, actor.name]
      );
      return res.rowCount ?? 0;
    },
  },
  {
    key: "reminders",
    title: "Pending reminders",
    description: "Follow-up reminders still due. Without a hand-over nobody would be reminded.",
    receivers: "Admin, Site Head, Sales Manager or Receptionist",
    eligible: isReminderOwner,
    needs: ["lead_reminders.assigned_user_id"],
    items: `SELECT r.id,
                   '#' || COALESCE(w.sr_no::text, r.lead_id::text) || ' ' || COALESCE(w.name, '') || ' · '
                     || TO_CHAR(r.remind_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY, HH12:MI AM') AS label,
                   r.remind_at AS sort_key
              FROM lead_reminders r
              LEFT JOIN walkin_enquiries w ON w.id = r.lead_id AND w.organization_id = r.organization_id
             WHERE r.organization_id = $2::uuid AND r.assigned_user_id = $1::int
               AND r.status = 'pending' AND r.deleted_at IS NULL`,
    order: "ASC",
    transfer: async ({ client, fromUserId, orgId, to }) => {
      const res = await client.query(
        `UPDATE lead_reminders SET assigned_user_id = $3::int, updated_at = NOW()
          WHERE organization_id = $2::uuid AND assigned_user_id = $1::int
            AND status = 'pending' AND deleted_at IS NULL`,
        [fromUserId, orgId, to!.id]
      );
      return res.rowCount ?? 0;
    },
  },
  {
    key: "walkin_queue",
    title: "Walk-ins waiting in their queue",
    description: "Walk-ins queued for them while they were busy.",
    receivers: "Sales Manager",
    eligible: roleIs("sales manager"),
    needs: ["walk_in_assignment_queue.target_sm_user_id"],
    items: `SELECT q.id, '#' || COALESCE(w.sr_no::text, q.lead_id::text) || ' ' || COALESCE(w.name, '') AS label,
                   q.queued_at AS sort_key
              FROM walk_in_assignment_queue q
              LEFT JOIN walkin_enquiries w ON w.id = q.lead_id AND w.organization_id = q.organization_id
             WHERE q.organization_id = $2::uuid AND q.target_sm_user_id = $1::int AND q.status = 'pending'`,
    order: "ASC",
    transfer: async ({ client, fromUserId, orgId, to }) => {
      const res = await client.query(
        `UPDATE walk_in_assignment_queue SET target_sm_user_id = $3::int, target_sm_name = $4::text
          WHERE organization_id = $2::uuid AND target_sm_user_id = $1::int AND status = 'pending'`,
        [fromUserId, orgId, to!.id, to!.name]
      );
      const moved = res.rowCount ?? 0;
      if (moved > 0) {
        // If the new manager is free right now, hand them the oldest walk-in
        // straight away instead of waiting for their next form submission.
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext(concat('wiq_', $1::text, '_', $2::text)))`,
          [orgId, String(to!.id)]
        );
        if (await isManagerEligible(client, to!.id, orgId)) {
          await processQueueForManager(client, to!.id, to!.name, orgId);
        }
      }
      return moved;
    },
  },
  {
    key: "whatsapp",
    title: "Open WhatsApp conversations",
    description: "Customer chats assigned to them.",
    receivers: "Admin, Site Head, Sales Manager, Sourcing Manager or Receptionist",
    eligible: (r) => isReminderOwner(r) || roleIs("sourcing manager")(r),
    needs: ["whatsapp_conversations.assigned_user_id"],
    items: `SELECT c.id, COALESCE(NULLIF(TRIM(c.customer_profile_name), ''), c.customer_phone) AS label,
                   c.last_message_at AS sort_key
              FROM whatsapp_conversations c
             WHERE c.organization_id = $2::uuid AND c.assigned_user_id = $1::int AND c.status = 'open'`,
    order: "DESC",
    transfer: async ({ client, fromUserId, orgId, to }) => {
      const res = await client.query(
        `UPDATE whatsapp_conversations SET assigned_user_id = $3::int, updated_at = NOW()
          WHERE organization_id = $2::uuid AND assigned_user_id = $1::int AND status = 'open'`,
        [fromUserId, orgId, to!.id]
      );
      return res.rowCount ?? 0;
    },
  },
  {
    key: "direct_reports",
    title: "Team members reporting to them",
    description: "Employees whose reporting manager is this person.",
    receivers: "Any active employee",
    eligible: () => true,
    clearLabel: "No reporting manager",
    needs: ["users.reporting_manager_id"],
    items: `SELECT u.id, u.name || COALESCE(' · ' || NULLIF(TRIM(u.role), ''), '') AS label, u.name AS sort_key
              FROM users u
             WHERE u.organization_id = $2::uuid AND u.reporting_manager_id = $1::int AND u.deleted_at IS NULL`,
    order: "ASC",
    transfer: async ({ client, fromUserId, orgId, to }) => {
      const res = await client.query(
        `UPDATE users SET reporting_manager_id = $3::int, updated_at = NOW()
          WHERE organization_id = $2::uuid AND reporting_manager_id = $1::int AND deleted_at IS NULL`,
        [fromUserId, orgId, to?.id ?? null]
      );
      return res.rowCount ?? 0;
    },
  },
  {
    key: "hr_requests",
    title: "HR requests assigned to them",
    description: "Open employee requests in the HR inbox that they are handling.",
    receivers: "HR or Admin",
    eligible: isHrCapable,
    scope: "hr",
    clearLabel: "Unassigned (back to the HR inbox)",
    needs: ["hr_requests.assigned_hr_id"],
    items: `SELECT r.id, r.subject || ' · ' || REPLACE(r.status, '_', ' ') AS label, r.created_at AS sort_key
              FROM hr_requests r
             WHERE r.organization_id = $2::uuid AND r.assigned_hr_id = $1::int
               AND r.status NOT IN ('resolved', 'closed')`,
    order: "DESC",
    transfer: async ({ client, fromUserId, orgId, to }) => {
      const res = await client.query(
        `UPDATE hr_requests SET assigned_hr_id = $3::int, updated_at = NOW()
          WHERE organization_id = $2::uuid AND assigned_hr_id = $1::int
            AND status NOT IN ('resolved', 'closed')`,
        [fromUserId, orgId, to?.id ?? null]
      );
      return res.rowCount ?? 0;
    },
  },
  {
    key: "hr_compliance",
    title: "Document tasks assigned to them",
    description: "Unresolved compliance tasks they are responsible for chasing.",
    receivers: "HR or Admin",
    eligible: isHrCapable,
    scope: "hr",
    clearLabel: "Unassigned",
    needs: ["hr_compliance_tasks.assigned_hr_id"],
    items: `SELECT t.id, COALESCE(e.name, 'Employee') || ' · ' || REPLACE(t.document_type, '_', ' ') AS label,
                   t.deadline AS sort_key
              FROM hr_compliance_tasks t
              LEFT JOIN users e ON e.id = t.user_id
             WHERE t.organization_id = $2::uuid AND t.assigned_hr_id = $1::int AND t.resolved_at IS NULL`,
    order: "ASC",
    transfer: async ({ client, fromUserId, orgId, to }) => {
      const res = await client.query(
        `UPDATE hr_compliance_tasks SET assigned_hr_id = $3::int, updated_at = NOW()
          WHERE organization_id = $2::uuid AND assigned_hr_id = $1::int AND resolved_at IS NULL`,
        [fromUserId, orgId, to?.id ?? null]
      );
      return res.rowCount ?? 0;
    },
  },
];

const BLOCKING_BY_KEY = new Map(BLOCKING.map((c) => [c.key, c]));

interface CheckDef {
  key: string;
  title: string;
  description: string;
  needs: string[];
  items: string;
  order?: "ASC" | "DESC";
}

/** Things to settle before the deletion. Each needs an explicit tick, but never blocks once ticked. */
const CHECKS: CheckDef[] = [
  {
    key: "assets",
    title: "Company assets not returned",
    description: "Collect these before they leave. The assignment record is kept.",
    needs: ["employee_asset_assignments.returned_date", "company_assets.asset_name"],
    items: `SELECT a.id,
                   COALESCE(ca.asset_name, 'Asset #' || a.asset_id::text)
                     || COALESCE(' · ' || NULLIF(TRIM(ca.serial_number), ''), '') AS label,
                   a.assigned_date AS sort_key
              FROM employee_asset_assignments a
              LEFT JOIN company_assets ca ON ca.id = a.asset_id
             WHERE a.user_id = $1::int AND a.organization_id = $2::uuid AND a.returned_date IS NULL`,
  },
  {
    key: "payroll",
    title: "Payroll not yet approved",
    description: "Finish these payroll records. They stay on file after the deletion.",
    needs: ["payroll_records.status", "payroll_periods.period_year"],
    items: `SELECT p.id,
                   COALESCE(pp.period_year::text || '-' || LPAD(pp.period_month::text, 2, '0'),
                            'Period #' || p.payroll_period_id::text) || ' · ' || p.status AS label,
                   p.id AS sort_key
              FROM payroll_records p
              LEFT JOIN payroll_periods pp ON pp.id = p.payroll_period_id
             WHERE p.user_id = $1::int AND p.organization_id = $2::uuid AND p.status <> 'approved'`,
    order: "DESC",
  },
  {
    key: "incentives",
    title: "Incentives not yet paid",
    description: "Pending or approved incentives that haven't been paid out.",
    needs: ["employee_incentives.status"],
    items: `SELECT i.id, i.category || ' · ₹' || ROUND(i.amount)::text || ' · ' || i.status AS label,
                   i.created_at AS sort_key
              FROM employee_incentives i
             WHERE i.user_id = $1::int AND i.organization_id = $2::uuid AND i.status IN ('pending', 'approved')`,
    order: "DESC",
  },
  {
    key: "signed_in",
    title: "Signed in right now",
    description: "They will be signed out on every device the moment they are deleted.",
    needs: ["employee_sessions.session_end"],
    items: `SELECT s.id,
                   COALESCE(NULLIF(TRIM(s.login_device_name), ''), NULLIF(TRIM(s.device_info), ''), 'Session')
                     || ' · since ' || TO_CHAR(s.session_start AT TIME ZONE 'Asia/Kolkata', 'DD Mon, HH12:MI AM') AS label,
                   s.session_start AS sort_key
              FROM employee_sessions s
             WHERE s.user_id = $1::int AND s.is_active = true AND s.session_end IS NULL`,
    order: "DESC",
  },
];

interface HistoryDef {
  key: string;
  label: string;
  needs: string[];
  /** COUNT(*) source: "table alias WHERE …" — uses $1 (employee) only. */
  from: string;
}

/** Kept exactly as it is; shown so HR can see the deletion loses nothing. */
const HISTORY: HistoryDef[] = [
  { key: "payroll", label: "Payroll records", needs: ["payroll_records.user_id"], from: `payroll_records WHERE user_id = $1::int` },
  { key: "attendance", label: "Attendance days", needs: ["attendance_records.employee_id"], from: `attendance_records WHERE employee_id = $1::int` },
  { key: "calls", label: "Calls", needs: ["call_sessions.user_id"], from: `call_sessions WHERE user_id = $1::int` },
  { key: "follow_ups", label: "Follow-up notes written", needs: ["follow_ups.created_by_id"], from: `follow_ups WHERE created_by_id = $1::int` },
  { key: "leads_assigned_out", label: "Leads they assigned to others", needs: ["walkin_enquiries.assigned_by_user_id"], from: `walkin_enquiries WHERE assigned_by_user_id = $1::int` },
  {
    key: "leads_finished",
    label: "Lost, booked or closed leads they owned",
    needs: ["walkin_enquiries.assigned_to_user_id"],
    from: `walkin_enquiries w WHERE w.assigned_to_user_id = $1::int AND NOT (${OPEN_LEAD})`,
  },
  { key: "bookings", label: "Bookings created", needs: ["booking_applications.created_by_id"], from: `booking_applications WHERE created_by_id = $1::int` },
  { key: "site_visit_reports", label: "Site visit reports", needs: ["site_visit_reports.created_by_id"], from: `site_visit_reports WHERE created_by_id = $1::int` },
  { key: "cp_chat", label: "CP chat messages", needs: ["cp_chat_messages.sender_user_id"], from: `cp_chat_messages WHERE sender_user_id = $1::int` },
  { key: "cp_feedback", label: "CP feedback posts", needs: ["cp_feedback.author_user_id"], from: `cp_feedback WHERE author_user_id = $1::int` },
  { key: "cp_visits", label: "CP office visits", needs: ["cp_visits.visited_by"], from: `cp_visits WHERE visited_by = $1::int` },
  { key: "documents", label: "HR documents", needs: ["employee_documents.user_id"], from: `employee_documents WHERE user_id = $1::int` },
  { key: "leave", label: "Leave records", needs: ["employee_leave_records.user_id"], from: `employee_leave_records WHERE user_id = $1::int` },
  { key: "salary_history", label: "Salary history entries", needs: ["employee_salary_history.user_id"], from: `employee_salary_history WHERE user_id = $1::int` },
];

interface RemovedDef {
  key: string;
  label: string;
  needs: string[];
  /** COUNT(*) source — uses $1 (employee) only. */
  from: string;
  /** The change itself; $1 = employee. null = done by the users UPDATE below. */
  apply: string | null;
  /** apply also takes $2 = the acting user's id (may be NULL). */
  withActor?: boolean;
}

/** Login-only data that goes with the employee, plus open items that get closed. */
const REMOVED: RemovedDef[] = [
  {
    key: "sessions",
    label: "Active sign-ins (signed out now)",
    needs: ["employee_sessions.session_end_reason"],
    from: `employee_sessions WHERE user_id = $1::int AND is_active = true AND session_end IS NULL`,
    apply: `UPDATE employee_sessions
               SET is_active = false, session_end = COALESCE(session_end, NOW()),
                   session_end_reason = COALESCE(session_end_reason, 'employee_deleted')
             WHERE user_id = $1::int AND (is_active = true OR session_end IS NULL)`,
  },
  {
    key: "devices",
    label: "Remembered login devices",
    needs: ["known_login_devices.user_id"],
    from: `known_login_devices WHERE user_id = $1::int`,
    apply: `DELETE FROM known_login_devices WHERE user_id = $1::int`,
  },
  {
    key: "push_tokens",
    label: "Mobile notification tokens",
    needs: ["device_tokens.user_id"],
    from: `device_tokens WHERE user_id = $1::int`,
    apply: `DELETE FROM device_tokens WHERE user_id = $1::int`,
  },
  {
    key: "permissions",
    label: "Custom permissions",
    needs: ["user_permissions.user_id"],
    from: `user_permissions WHERE user_id = $1::int`,
    apply: `DELETE FROM user_permissions WHERE user_id = $1::int`,
  },
  {
    key: "hr_access",
    label: "HR access to organizations",
    needs: ["hr_org_access.hr_user_id"],
    from: `hr_org_access WHERE hr_user_id = $1::int`,
    apply: `DELETE FROM hr_org_access WHERE hr_user_id = $1::int`,
  },
  {
    key: "pincodes",
    label: "Pincode territory (freed for other Sourcing Managers)",
    needs: ["sourcing_manager_pincodes.user_id"],
    from: `sourcing_manager_pincodes WHERE user_id = $1::int`,
    apply: `DELETE FROM sourcing_manager_pincodes WHERE user_id = $1::int`,
  },
  {
    key: "invitations",
    label: "Pending invitations",
    needs: ["employee_invitations.consumed_at"],
    from: `employee_invitations WHERE user_id = $1::int AND consumed_at IS NULL`,
    apply: `DELETE FROM employee_invitations WHERE user_id = $1::int AND consumed_at IS NULL`,
  },
  {
    key: "email_codes",
    label: "Pending email-change codes",
    needs: ["email_change_otps.consumed_at"],
    from: `email_change_otps WHERE user_id = $1::int AND consumed_at IS NULL`,
    apply: `DELETE FROM email_change_otps WHERE user_id = $1::int AND consumed_at IS NULL`,
  },
  {
    key: "password_codes",
    label: "Pending password-change approvals",
    needs: ["password_change_authorizations.consumed_at"],
    from: `password_change_authorizations WHERE user_id = $1::int AND consumed_at IS NULL`,
    apply: `DELETE FROM password_change_authorizations WHERE user_id = $1::int AND consumed_at IS NULL`,
  },
  {
    key: "attendance_link",
    label: "Link Attendance membership (unlinked from their other accounts)",
    needs: ["users.canonical_employee_id"],
    from: `users WHERE id = $1::int AND canonical_employee_id IS NOT NULL`,
    apply: null,
  },
  {
    key: "compliance_about",
    label: "Open document tasks about them (closed)",
    needs: ["hr_compliance_tasks.resolved_by"],
    from: `hr_compliance_tasks WHERE user_id = $1::int AND resolved_at IS NULL`,
    apply: `UPDATE hr_compliance_tasks
               SET status = 'resolved', resolved_at = NOW(), resolved_by = $2::int, updated_at = NOW(),
                   notes = CONCAT_WS(E'\\n', NULLIF(notes, ''), 'Closed automatically: employee deleted from the CRM.')
             WHERE user_id = $1::int AND resolved_at IS NULL`,
    withActor: true,
  },
  {
    key: "requests_raised",
    label: "Open HR requests they raised (closed)",
    needs: ["hr_requests.requester_id"],
    from: `hr_requests WHERE requester_id = $1::int AND status NOT IN ('resolved', 'closed')`,
    apply: `UPDATE hr_requests SET status = 'closed', closed_at = NOW(), updated_at = NOW()
             WHERE requester_id = $1::int AND status NOT IN ('resolved', 'closed')`,
  },
];

// ── Schema awareness ─────────────────────────────────────────────────────────
// Production has drifted from local before (see neon-schema-drift). A category
// whose table is missing has nothing to hand over, so it is skipped instead of
// failing the whole page.

const ALL_NEEDS = Array.from(
  new Set(
    [...BLOCKING, ...CHECKS, ...HISTORY, ...REMOVED].flatMap((d) => d.needs).concat([
      "users.canonical_employee_id",
      "users.updated_at",
      "hr_org_access.hr_user_id",
      "audit_logs.action",
    ])
  )
);
const ALL_TABLES = Array.from(new Set(ALL_NEEDS.map((n) => n.split(".")[0])));

let schemaCache: { at: number; cols: Set<string> } | null = null;
const SCHEMA_TTL_MS = 5 * 60_000;

/** For tests that create tables after the first call. */
export function resetEmployeeRemovalSchemaCache(): void {
  schemaCache = null;
}

async function existingColumns(db: Queryable): Promise<Set<string>> {
  if (schemaCache && Date.now() - schemaCache.at < SCHEMA_TTL_MS) return schemaCache.cols;
  const res = await db.query(
    `SELECT table_name || '.' || column_name AS k
       FROM information_schema.columns
      WHERE table_schema = ANY(current_schemas(false)) AND table_name = ANY($1::text[])`,
    [ALL_TABLES]
  );
  const cols = new Set<string>(res.rows.map((r: any) => r.k));
  schemaCache = { at: Date.now(), cols };
  return cols;
}

const available = (cols: Set<string>, needs: string[]) => needs.every((n) => cols.has(n));

// ── Report ───────────────────────────────────────────────────────────────────

export interface RemovalTarget {
  id: number;
  name: string;
  role: string;
}

export interface BlockingItem {
  key: string;
  title: string;
  description: string;
  receivers: string;
  clearLabel: string | null;
  count: number;
  sample: string[];
  targets: RemovalTarget[];
}

export interface CheckItem {
  key: string;
  title: string;
  description: string;
  count: number;
  sample: string[];
}

export interface CountItem {
  key: string;
  label: string;
  count: number;
}

export interface HardStop {
  code: "SELF" | "SUPER_ADMIN" | "LAST_ADMIN";
  message: string;
}

export interface RemovalReport {
  employee: {
    id: number;
    name: string;
    email: string | null;
    role: string;
    isActive: boolean;
    organizationId: string;
    organizationName: string | null;
  };
  hardStops: HardStop[];
  blocking: BlockingItem[];
  checks: CheckItem[];
  history: CountItem[];
  removed: CountItem[];
  /** No hard stop and nothing left to hand over. Checks still need ticking. */
  canRemove: boolean;
}

interface EmployeeRow {
  id: number;
  name: string;
  email: string | null;
  role: string;
  is_active: boolean;
  deleted_at: Date | null;
  organization_id: string;
  organization_name: string | null;
  other_active_admins: number;
}

async function loadEmployee(
  db: Queryable,
  userId: number,
  orgId: string,
  lock: boolean
): Promise<EmployeeRow | null> {
  // FOR NO KEY UPDATE serialises removal against hand-overs without blocking
  // unrelated writes that merely reference this user (those take KEY SHARE).
  const res = await db.query(
    `SELECT u.id, u.name, u.email, COALESCE(u.role, '') AS role, COALESCE(u.is_active, false) AS is_active,
            u.deleted_at, u.organization_id, o.name AS organization_name,
            (SELECT COUNT(*) FROM users a
              WHERE a.organization_id = u.organization_id AND a.id <> u.id
                AND a.deleted_at IS NULL AND a.is_active = true
                AND REPLACE(LOWER(TRIM(a.role)), '_', ' ') = 'admin')::int AS other_active_admins
       FROM users u
       LEFT JOIN organizations o ON o.id = u.organization_id
      WHERE u.id = $1::int AND u.organization_id = $2::uuid
      ${lock ? "FOR NO KEY UPDATE OF u" : ""}`,
    [userId, orgId]
  );
  return (res.rows[0] as EmployeeRow | undefined) ?? null;
}

interface TargetRow {
  id: number;
  name: string;
  role: string;
  same_org: boolean;
}

async function loadTargets(
  db: Queryable,
  cols: Set<string>,
  orgId: string,
  excludeUserId: number,
  onlyUserId?: number
): Promise<TargetRow[]> {
  const viaHrAccess = cols.has("hr_org_access.hr_user_id")
    ? `OR u.id IN (SELECT a.hr_user_id FROM hr_org_access a WHERE a.organization_id = $1::uuid)`
    : "";
  const res = await db.query(
    `SELECT u.id, u.name, COALESCE(u.role, '') AS role, (u.organization_id = $1::uuid) AS same_org
       FROM users u
      WHERE u.deleted_at IS NULL AND u.is_active = true AND u.id <> $2::int
        AND (u.organization_id = $1::uuid ${viaHrAccess})
        ${onlyUserId != null ? "AND u.id = $3::int" : ""}
      ORDER BY LOWER(u.name), u.id`,
    onlyUserId != null ? [orgId, excludeUserId, onlyUserId] : [orgId, excludeUserId]
  );
  return res.rows as TargetRow[];
}

function eligibleFor(def: BlockingDef, t: TargetRow): boolean {
  if (isSuperAdmin(t.role)) return false;
  if (def.scope === "hr") return isHrCapable(t.role);
  return t.same_org && def.eligible(t.role);
}

const SAMPLE_SIZE = 5;

function countAndSample(alias: string, items: string, order: "ASC" | "DESC"): string {
  return `(SELECT json_build_object(
             'count', COUNT(*),
             'sample', COALESCE(json_agg(z.label ORDER BY z.rn) FILTER (WHERE z.rn <= ${SAMPLE_SIZE}), '[]'::json))
           FROM (SELECT q.label, ROW_NUMBER() OVER (ORDER BY q.sort_key ${order} NULLS LAST, q.id) AS rn
                   FROM (${items}) q) z) AS "${alias}"`;
}

async function buildReport(
  db: Queryable,
  emp: EmployeeRow,
  actorUserId: number | null
): Promise<RemovalReport> {
  const cols = await existingColumns(db);
  const blockingDefs = BLOCKING.filter((d) => available(cols, d.needs));
  const checkDefs = CHECKS.filter((d) => available(cols, d.needs));
  const historyDefs = HISTORY.filter((d) => available(cols, d.needs));
  const removedDefs = REMOVED.filter((d) => available(cols, d.needs));

  const parts = [
    "1 AS _ok",
    ...blockingDefs.map((d) => countAndSample(`b_${d.key}`, d.items, d.order ?? "DESC")),
    ...checkDefs.map((d) => countAndSample(`c_${d.key}`, d.items, d.order ?? "DESC")),
    ...historyDefs.map((d) => `(SELECT COUNT(*) FROM ${d.from})::int AS "h_${d.key}"`),
    ...removedDefs.map((d) => `(SELECT COUNT(*) FROM ${d.from})::int AS "r_${d.key}"`),
  ];

  // One round trip for every count: Neon's latency is per statement, not per join.
  const runSummary = () =>
    db.query(`SELECT ${parts.join(",\n")} FROM (SELECT $1::int AS _uid, $2::uuid AS _oid) _params`, [
      emp.id,
      emp.organization_id,
    ]);
  const runTargets = () => loadTargets(db, cols, emp.organization_id, emp.id);
  // A Pool can run both at once; a single client (inside a transaction) must not
  // be handed overlapping queries.
  const isPool = typeof (db as { totalCount?: unknown }).totalCount === "number";
  const [summary, targets] = isPool
    ? await Promise.all([runSummary(), runTargets()])
    : [await runSummary(), await runTargets()];
  const row = summary.rows[0] ?? {};

  const blocking: BlockingItem[] = blockingDefs.map((d) => {
    const v = row[`b_${d.key}`] ?? { count: 0, sample: [] };
    return {
      key: d.key,
      title: d.title,
      description: d.description,
      receivers: d.receivers,
      clearLabel: d.clearLabel ?? null,
      count: Number(v.count ?? 0),
      sample: Array.isArray(v.sample) ? v.sample.map(String) : [],
      targets: targets.filter((t) => eligibleFor(d, t)).map((t) => ({ id: t.id, name: t.name, role: t.role })),
    };
  });

  const checks: CheckItem[] = checkDefs.map((d) => {
    const v = row[`c_${d.key}`] ?? { count: 0, sample: [] };
    return {
      key: d.key,
      title: d.title,
      description: d.description,
      count: Number(v.count ?? 0),
      sample: Array.isArray(v.sample) ? v.sample.map(String) : [],
    };
  });

  const history = historyDefs.map((d) => ({ key: d.key, label: d.label, count: Number(row[`h_${d.key}`] ?? 0) }));
  const removed = removedDefs.map((d) => ({ key: d.key, label: d.label, count: Number(row[`r_${d.key}`] ?? 0) }));

  const hardStops: HardStop[] = [];
  if (actorUserId != null && Number(emp.id) === Number(actorUserId)) {
    hardStops.push({ code: "SELF", message: "You can't delete your own account." });
  }
  if (isSuperAdmin(emp.role)) {
    hardStops.push({ code: "SUPER_ADMIN", message: "A Super Admin can't be deleted from the HR panel." });
  }
  if (normalizeRoleName(emp.role) === "admin" && emp.is_active && Number(emp.other_active_admins) === 0) {
    hardStops.push({
      code: "LAST_ADMIN",
      message: `${emp.name} is the only active Admin of ${emp.organization_name ?? "this organization"}. Make someone else an Admin first.`,
    });
  }

  return {
    employee: {
      id: emp.id,
      name: emp.name,
      email: emp.email,
      role: emp.role,
      isActive: !!emp.is_active,
      organizationId: emp.organization_id,
      organizationName: emp.organization_name,
    },
    hardStops,
    blocking,
    checks,
    history,
    removed,
    canRemove: hardStops.length === 0 && blocking.every((b) => b.count === 0),
  };
}

/** The deletion report, or null when the employee doesn't exist in that org or is already deleted. */
export async function getRemovalReport(
  db: Queryable,
  args: { userId: number; orgId: string; actorUserId: number | null }
): Promise<RemovalReport | null> {
  const emp = await loadEmployee(db, args.userId, args.orgId, false);
  if (!emp || emp.deleted_at) return null;
  return buildReport(db, emp, args.actorUserId);
}

// ── Errors ───────────────────────────────────────────────────────────────────

export type RemovalErrorCode =
  | "NOT_FOUND"
  | "INVALID_CATEGORY"
  | "INVALID_TARGET"
  | "REASON_REQUIRED"
  | "NAME_MISMATCH"
  | "BLOCKED"
  | "ACK_REQUIRED";

export class EmployeeRemovalError extends Error {
  constructor(
    public readonly code: RemovalErrorCode,
    message: string,
    public readonly status: number,
    public readonly report?: RemovalReport
  ) {
    super(message);
    this.name = "EmployeeRemovalError";
  }
}

async function writeAudit(
  client: Queryable,
  args: {
    actor: RemovalActor;
    action: string;
    userId: number;
    oldValue: unknown;
    newValue: unknown;
    ip?: string | null;
    userAgent?: string | null;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO audit_logs (user_id, actor_name, action, entity_type, entity_id, old_value, new_value, ip_address, user_agent, created_at)
     VALUES ($1::int, $2::text, $3::text, 'user', $4::text, $5::text, $6::text, $7::text, $8::text, NOW())`,
    [
      args.actor.userId,
      args.actor.name.slice(0, 255),
      args.action,
      String(args.userId),
      args.oldValue == null ? null : JSON.stringify(args.oldValue),
      args.newValue == null ? null : JSON.stringify(args.newValue),
      args.ip ? args.ip.slice(0, 45) : null,
      args.userAgent ?? null,
    ]
  );
}

// ── Hand-over ────────────────────────────────────────────────────────────────

/**
 * Moves every open item of one category from the employee to `toUserId` (or to
 * nobody, where the category allows it). Must run inside a transaction.
 */
export async function transferOpenWork(
  client: PoolClient,
  args: {
    userId: number;
    orgId: string;
    category: string;
    toUserId: number | null;
    actor: RemovalActor;
    ip?: string | null;
    userAgent?: string | null;
  }
): Promise<{ moved: number; to: RemovalTarget | null }> {
  const def = BLOCKING_BY_KEY.get(args.category);
  const cols = await existingColumns(client);
  if (!def || !available(cols, def.needs)) {
    throw new EmployeeRemovalError("INVALID_CATEGORY", "Unknown hand-over category.", 400);
  }

  const emp = await loadEmployee(client, args.userId, args.orgId, true);
  if (!emp || emp.deleted_at) {
    throw new EmployeeRemovalError("NOT_FOUND", "Employee not found.", 404);
  }

  let to: RemovalTarget | null = null;
  if (args.toUserId == null) {
    if (!def.clearLabel) {
      throw new EmployeeRemovalError("INVALID_TARGET", `Pick a ${def.receivers} to take this over.`, 422);
    }
  } else {
    const [t] = await loadTargets(client, cols, args.orgId, args.userId, args.toUserId);
    if (!t || !eligibleFor(def, t)) {
      throw new EmployeeRemovalError(
        "INVALID_TARGET",
        `That person can't take this over. Pick an active ${def.receivers}.`,
        422
      );
    }
    to = { id: t.id, name: t.name, role: t.role };
  }

  const moved = await def.transfer({
    client,
    fromUserId: emp.id,
    fromName: emp.name,
    orgId: args.orgId,
    to: to ? { id: to.id, name: to.name } : null,
    actor: args.actor,
  });

  await writeAudit(client, {
    actor: args.actor,
    action: "employee.removal.transfer",
    userId: emp.id,
    oldValue: { category: def.key, fromUserId: emp.id, fromName: emp.name },
    newValue: { category: def.key, toUserId: to?.id ?? null, toName: to?.name ?? def.clearLabel, moved },
    ip: args.ip,
    userAgent: args.userAgent,
  });

  return { moved, to };
}

// ── Removal ──────────────────────────────────────────────────────────────────

const normalizeName = (s: unknown) => String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

export const MAX_REASON_LENGTH = 500;

/**
 * Deletes the employee from the CRM (tombstone). Re-checks everything under a
 * row lock, so work assigned to them after the page loaded still blocks.
 * Must run inside a transaction; the caller invalidates the revocation cache
 * after COMMIT.
 */
export async function removeEmployee(
  client: PoolClient,
  args: {
    userId: number;
    orgId: string;
    actor: RemovalActor;
    reason: string;
    confirmName: string;
    acknowledged: string[];
    ip?: string | null;
    userAgent?: string | null;
  }
): Promise<{ employee: RemovalReport["employee"]; removed: CountItem[]; history: CountItem[] }> {
  const reason = String(args.reason ?? "").trim();
  if (!reason) {
    throw new EmployeeRemovalError("REASON_REQUIRED", "Give a reason for deleting this employee.", 400);
  }
  if (reason.length > MAX_REASON_LENGTH) {
    throw new EmployeeRemovalError("REASON_REQUIRED", `Keep the reason under ${MAX_REASON_LENGTH} characters.`, 400);
  }

  const emp = await loadEmployee(client, args.userId, args.orgId, true);
  if (!emp || emp.deleted_at) {
    throw new EmployeeRemovalError("NOT_FOUND", "Employee not found.", 404);
  }
  if (normalizeName(args.confirmName) !== normalizeName(emp.name)) {
    throw new EmployeeRemovalError("NAME_MISMATCH", `Type "${emp.name}" exactly to confirm.`, 400);
  }

  const report = await buildReport(client, emp, args.actor.userId);
  if (!report.canRemove) {
    const msg = report.hardStops[0]?.message ?? "Hand over their open work first.";
    throw new EmployeeRemovalError("BLOCKED", msg, 409, report);
  }
  const acked = new Set(args.acknowledged ?? []);
  const missing = report.checks.filter((c) => c.count > 0 && !acked.has(c.key));
  if (missing.length > 0) {
    throw new EmployeeRemovalError(
      "ACK_REQUIRED",
      `Confirm you've handled: ${missing.map((c) => c.title.toLowerCase()).join(", ")}.`,
      409,
      report
    );
  }

  const cols = await existingColumns(client);
  for (const d of REMOVED) {
    if (d.apply && available(cols, d.needs)) {
      await client.query(d.apply, d.withActor ? [emp.id, args.actor.userId] : [emp.id]);
    }
  }

  const sets = [
    "deleted_at = NOW()",
    "is_active = false",
    "deactivated_at = COALESCE(deactivated_at, NOW())",
    "sessions_revoked_at = $3::timestamptz",
  ];
  if (cols.has("users.canonical_employee_id")) sets.push("canonical_employee_id = NULL");
  if (cols.has("users.updated_at")) sets.push("updated_at = NOW()");
  const upd = await client.query(
    `UPDATE users SET ${sets.join(", ")}
      WHERE id = $1::int AND organization_id = $2::uuid AND deleted_at IS NULL`,
    // $3 is cast where it is used ("sessions_revoked_at = $3::timestamptz").
    [emp.id, args.orgId, sessionRevocationNow()]
  );
  if ((upd.rowCount ?? 0) !== 1) {
    throw new EmployeeRemovalError("NOT_FOUND", "Employee not found.", 404);
  }

  await writeAudit(client, {
    actor: args.actor,
    action: "employee.removed",
    userId: emp.id,
    oldValue: {
      name: emp.name,
      email: emp.email,
      role: emp.role,
      isActive: emp.is_active,
      organizationId: emp.organization_id,
      organizationName: emp.organization_name,
    },
    newValue: {
      reason,
      acknowledged: report.checks.filter((c) => c.count > 0).map((c) => ({ key: c.key, count: c.count })),
      removed: report.removed.filter((r) => r.count > 0),
      historyKept: report.history.filter((h) => h.count > 0),
    },
    ip: args.ip,
    userAgent: args.userAgent,
  });

  return { employee: report.employee, removed: report.removed, history: report.history };
}
