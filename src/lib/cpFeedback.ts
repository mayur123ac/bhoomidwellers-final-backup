// lib/cpFeedback.ts — lead-linked CP Feedback: authorization, SQL fragments,
// response mapping and notifications.
//
// Design: frontend/docs/cp-feedback/architecture.md
//
// Separation rule: nothing in this module reads or writes follow_ups,
// lead_reminders, site_visits, cp_chat_messages or cp_visits. Feedback is only
// what someone explicitly submitted to /api/cp-feedback.
//
// Authorization is decided from server-side data only: the session (role, user
// id, name), getOrganizationId(), and the lead / CP rows. Nothing in a request
// body or query string can widen it.

import { NextResponse } from "next/server";
import { query, isDbError } from "@/lib/db";
import { requireRoles } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { normalizeRole } from "@/lib/cpRbac";
import { canEditLead, ORG_WIDE_LEAD_ROLES, ownedLeadSql } from "@/lib/leadAuth";
import { effectiveSourcingManagerId, isEffectiveSourcingOwner, ownedBySourcingSql } from "@/lib/sourcingOwnership";
import { resolveSender, type CpSender } from "@/lib/cpChat";
import { sendPushToUser } from "@/lib/fcm/sendPush";
import { loadReportCards, type FeedbackReportCard } from "@/lib/cpFeedbackReport";

// ── Roles ───────────────────────────────────────────────────────────────────

/** May start a feedback thread on a lead they can access (D1: Admin included). */
const CREATE_ROLES = new Set(["admin", "site head", "sales manager", "senior sales manager"]);
/** May open the feature at all. What they can see is narrowed per thread below. */
const USE_ROLES = new Set([...CREATE_ROLES, "sourcing manager"]);

export const CP_FEEDBACK_USE_ROLES = [...USE_ROLES];
export const CP_FEEDBACK_MAX_LEN = 2000;
export const CP_FEEDBACK_PAGE_DEFAULT = 20;
export const CP_FEEDBACK_PAGE_MAX = 50;

export const canCreateCpFeedback = (role: unknown) => CREATE_ROLES.has(normalizeRole(role));
export const canUseCpFeedback = (role: unknown) => USE_ROLES.has(normalizeRole(role));

export interface FeedbackViewer {
  orgId: string;
  userId: number;
  /** Normalized ("sales manager"). */
  role: string;
  name: string;
}

export function makeViewer(session: { role?: string; name?: string }, userId: number, orgId: string): FeedbackViewer {
  return { orgId, userId, role: normalizeRole(session.role), name: (session.name ?? "").toString() };
}

const isOrgWide = (v: FeedbackViewer) => ORG_WIDE_LEAD_ROLES.has(v.role);
const isSourcing = (v: FeedbackViewer) => v.role === "sourcing manager";

// ── Thread access ───────────────────────────────────────────────────────────

/** The columns that decide who may see a feedback thread. */
export interface ThreadAccessRow {
  author_user_id: number;
  lead_assigned_to_user_id: number | null;
  lead_assigned_receptionist_user_id: number | null;
  lead_overseeing_site_head_user_id: number | null;
  lead_assigned_to: string | null;
  lead_assigned_receptionist: string | null;
  lead_overseeing_site_head: string | null;
  /** Enquiry-level Sourcing Manager (D2). */
  lead_sourcing_manager_id: number | null;
  /** Partner-level Sourcing Manager. */
  cp_assigned_sourcing_manager_id: number | null;
}

/** The lead's ownership columns, in the shape canEditLead() expects. */
function leadOwnership(row: ThreadAccessRow) {
  return {
    assigned_to_user_id: row.lead_assigned_to_user_id,
    assigned_receptionist_user_id: row.lead_assigned_receptionist_user_id,
    overseeing_site_head_user_id: row.lead_overseeing_site_head_user_id,
    assigned_to: row.lead_assigned_to,
    assigned_receptionist: row.lead_assigned_receptionist,
    overseeing_site_head: row.lead_overseeing_site_head,
  };
}

/**
 * Who may read a thread (and therefore reply to and react on it):
 *  - Admin, Site Head: any thread in the organization.
 *  - The feedback's author, always.
 *  - Sourcing Manager: they are the lead's EFFECTIVE Sourcing Manager (0a-1B): the
 *    lead's own assignment first, the partner's only when the lead has none. A
 *    partner's other Sourcing Managers, and a previous owner, do not qualify.
 *  - Sales Manager / Senior SM: they own the lead (canEditLead, ID first).
 */
export function canReadThread(v: FeedbackViewer, row: ThreadAccessRow): boolean {
  if (!USE_ROLES.has(v.role)) return false;
  if (isOrgWide(v)) return true;
  if (Number(row.author_user_id) === v.userId) return true;
  if (isSourcing(v)) {
    return isEffectiveSourcingOwner(v.userId, row.lead_sourcing_manager_id, row.cp_assigned_sourcing_manager_id);
  }
  return canEditLead({
    sessionRole: v.role, sessionUserId: v.userId, sessionName: v.name, lead: leadOwnership(row),
  });
}

/** Whether `v` may start a new thread on this lead. */
export function canCreateOnLead(v: FeedbackViewer, lead: ThreadAccessRow): boolean {
  if (!CREATE_ROLES.has(v.role)) return false;
  return canEditLead({
    sessionRole: v.role, sessionUserId: v.userId, sessionName: v.name, lead: leadOwnership(lead),
  });
}

/**
 * The same rule as canReadThread, as a SQL predicate over aliases
 * f (cp_feedback), w (walkin_enquiries), cp (channel_partners).
 * `p` registers a parameter and returns its placeholder.
 */
export function readableThreadSql(v: FeedbackViewer, p: (value: unknown) => string): string {
  if (!USE_ROLES.has(v.role)) return "FALSE";
  if (isOrgWide(v)) return "TRUE";
  const me = p(v.userId);
  if (isSourcing(v)) {
    return `(f.author_user_id = ${me} OR ${ownedBySourcingSql(me)})`;
  }
  return `(f.author_user_id = ${me} OR ${ownedLeadSql("w", me, p(v.name.trim().toLowerCase()))})`;
}

/** canEditLead() as SQL. The single definition lives in leadAuth.ts (moved in 0a-1A so the follow-up routes can share it). */
export { ownedLeadSql };

/** Minimal parameter collector for building SQL with numbered placeholders. */
export function paramList(initial: unknown[] = []) {
  const values = [...initial];
  const p = (value: unknown) => { values.push(value); return `$${values.length}`; };
  return { values, p };
}

// ── SQL fragments ───────────────────────────────────────────────────────────

const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;
/** timestamptz → explicit UTC ISO string; bypasses the pg driver's local-time parsing. */
export const isoSql = (col: string) => `TO_CHAR(${col} AT TIME ZONE 'UTC', ${ISO})`;

/** Ownership / visibility columns, aliased to ThreadAccessRow. */
export const ACCESS_COLUMNS_SQL = `
  w.assigned_to_user_id            AS lead_assigned_to_user_id,
  w.assigned_receptionist_user_id  AS lead_assigned_receptionist_user_id,
  w.overseeing_site_head_user_id   AS lead_overseeing_site_head_user_id,
  w.assigned_to                    AS lead_assigned_to,
  w.assigned_receptionist          AS lead_assigned_receptionist,
  w.overseeing_site_head           AS lead_overseeing_site_head,
  w.sourcing_manager_id            AS lead_sourcing_manager_id,
  cp.assigned_sourcing_manager_id  AS cp_assigned_sourcing_manager_id`;

/**
 * The lead fields a feedback card shows — an allow-list. Phone, email, address,
 * documents and money are never selected. Each mirrors what the lead header
 * already displays, read from columns (never parsed out of follow-up text).
 */
export const LEAD_COLUMNS_SQL = `
  w.id                                                         AS lead_id,
  w.sr_no                                                      AS lead_sr_no,
  w.name                                                       AS lead_name,
  COALESCE(NULLIF(btrim(w.property_type), ''), w.configuration) AS lead_configuration,
  COALESCE(NULLIF(btrim(w.sales_budget), ''), w.budget)        AS lead_budget,
  w.planning_purchase                                          AS lead_timeline,
  COALESCE(NULLIF(btrim(w.use_type), ''), w.purpose)           AS lead_use,
  w.lead_interest_status                                       AS lead_interest,
  COALESCE(ou.name, w.assigned_to)                             AS lead_owner,
  w.status                                                     AS lead_status,
  COALESCE(NULLIF(btrim(w.loan_planned_confirmed), ''), w.loan_planned) AS lead_loan`;

/** FROM clause shared by every feedback read. All joins are organization-scoped. */
export const FEEDBACK_FROM_SQL = `
  FROM cp_feedback f
  JOIN channel_partners cp ON cp.id = f.channel_partner_id AND cp.organization_id = f.organization_id
  JOIN walkin_enquiries w  ON w.id  = f.lead_id            AND w.organization_id  = f.organization_id
  LEFT JOIN users au ON au.id = f.author_user_id     AND au.organization_id = f.organization_id
  LEFT JOIN users ou ON ou.id = w.assigned_to_user_id AND ou.organization_id = w.organization_id`;

export const FEEDBACK_SELECT_SQL = `
  SELECT f.id, f.channel_partner_id, f.author_user_id, f.author_role,
         CASE WHEN f.deleted_at IS NULL THEN f.comment END AS comment,
         ${isoSql("f.created_at")} AS created_at,
         ${isoSql("f.edited_at")}  AS edited_at,
         (f.deleted_at IS NOT NULL) AS is_deleted,
         f.created_at::text        AS cursor_ts,
         f.last_activity_at::text  AS activity_ts,
         -- via to_jsonb so reads keep working before the 2026-12-09 migration
         to_jsonb(f) ->> 'site_visit_report_id' AS site_visit_report_id,
         au.name AS author_name, au.role AS author_current_role,
         cp.name AS cp_name, cp.company_name AS cp_company,
         ${LEAD_COLUMNS_SQL},
         ${ACCESS_COLUMNS_SQL}
  ${FEEDBACK_FROM_SQL}`;

// ── Cursor ──────────────────────────────────────────────────────────────────

export interface FeedbackCursor { t: string; id: string }

export function encodeCursor(c: FeedbackCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

export function decodeCursor(raw: string | null): FeedbackCursor | null | "invalid" {
  if (!raw) return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof c?.t !== "string" || !isUuid(c?.id) || Number.isNaN(Date.parse(c.t))) return "invalid";
    return { t: c.t, id: c.id };
  } catch {
    return "invalid";
  }
}

// ── Validation ──────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export function parsePositiveInt(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Trimmed comment, or an error message. */
export function validateComment(raw: unknown): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== "string") return { ok: false, message: "Comment is required." };
  const value = raw.trim();
  if (!value) return { ok: false, message: "Comment cannot be empty." };
  if (value.length > CP_FEEDBACK_MAX_LEN) {
    return { ok: false, message: `Comment must be ${CP_FEEDBACK_MAX_LEN} characters or fewer.` };
  }
  return { ok: true, value };
}

// ── Response shapes ─────────────────────────────────────────────────────────

export interface ReactionSummary { up: number; down: number; mine: "up" | "down" | null }

export interface FeedbackReplyDto {
  id: string;
  feedbackId: string;
  comment: string | null;
  deleted: boolean;
  edited: boolean;
  author: CpSender & { id: number };
  createdAt: string;
  quoted: { id: string; authorLabel: string; excerpt: string | null } | null;
  mine: boolean;
  canEdit: boolean;
  canDelete: boolean;
  reactions: ReactionSummary;
}

export interface FeedbackEntryDto {
  id: string;
  cp: { id: number; name: string | null; companyName: string | null };
  lead: {
    id: number; leadNo: string; name: string | null;
    configuration: string | null; budget: string | null; timeline: string | null;
    use: string | null; interest: string | null; owner: string | null;
    status: string | null; loan: string | null;
  };
  comment: string | null;
  /** Set when this message announces a Site Visit Report (null once deleted). */
  report: FeedbackReportCard | null;
  deleted: boolean;
  edited: boolean;
  author: CpSender & { id: number };
  createdAt: string;
  mine: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canReply: boolean;
  reactions: ReactionSummary;
  replies: FeedbackReplyDto[];
  /** Messages in this thread, not written by the viewer, newer than their read marker. */
  unread: number;
}

const blank = (v: unknown): string | null => {
  const s = (v ?? "").toString().trim();
  return s && s.toLowerCase() !== "pending" ? s : null;
};

function author(id: number, currentRole: unknown, name: unknown, storedRole: unknown) {
  // Prefer the role stored at write time: it is what the author was when they wrote it.
  return { id: Number(id), ...resolveSender(storedRole ?? currentRole, name) };
}

const emptyReactions = (): ReactionSummary => ({ up: 0, down: 0, mine: null });

/**
 * Load replies, reactions and read markers for a page of threads, and assemble
 * the response. Everything is organization-scoped; the thread ids were already
 * authorized by the caller's query.
 */
/**
 * A row from FEEDBACK_SELECT_SQL. The access columns are typed; the display
 * columns are read with explicit String()/Number() conversions where used.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ThreadRow = ThreadAccessRow & { id: string; is_deleted: boolean; channel_partner_id: number; lead_id: number } & Record<string, any>;

export async function assembleEntries(
  v: FeedbackViewer,
  rows: ThreadRow[],
  // The unified interactions API sets this so a Site Visit Report read failure
  // costs the cards, not the threads. Default (false): behaviour unchanged.
  opts: { tolerateReportFailure?: boolean } = {},
): Promise<FeedbackEntryDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map(r => r.id);

  const reportIds = rows.filter(r => !r.is_deleted && r.site_visit_report_id).map(r => Number(r.site_visit_report_id));

  const [reportCards, replyRows, reactionRows, readRows] = await Promise.all([
    opts.tolerateReportFailure
      ? loadReportCards(v.orgId, reportIds).catch(() => new Map<string, FeedbackReportCard>())
      : loadReportCards(v.orgId, reportIds),
    query(
      `SELECT r.id, r.feedback_id, r.quoted_reply_id, r.author_user_id, r.author_role,
              CASE WHEN r.deleted_at IS NULL THEN r.comment END AS comment,
              ${isoSql("r.created_at")} AS created_at,
              (r.edited_at IS NOT NULL) AS is_edited,
              (r.deleted_at IS NOT NULL) AS is_deleted,
              u.name AS author_name, u.role AS author_current_role
         FROM cp_feedback_replies r
         LEFT JOIN users u ON u.id = r.author_user_id AND u.organization_id = r.organization_id
        WHERE r.organization_id = $1 AND r.feedback_id = ANY($2::uuid[])
        ORDER BY r.created_at ASC, r.id ASC`,
      [v.orgId, ids]
    ),
    query(
      `SELECT x.feedback_id, x.reply_id, x.reaction, count(*)::int AS n, bool_or(x.user_id = $3) AS mine
         FROM cp_feedback_reactions x
        WHERE x.organization_id = $1
          AND (x.feedback_id = ANY($2::uuid[])
               OR x.reply_id IN (SELECT id FROM cp_feedback_replies
                                  WHERE organization_id = $1 AND feedback_id = ANY($2::uuid[])))
        GROUP BY x.feedback_id, x.reply_id, x.reaction`,
      [v.orgId, ids, v.userId]
    ),
    query(
      `SELECT feedback_id, ${isoSql("last_read_at")} AS last_read_at
         FROM cp_feedback_reads
        WHERE organization_id = $1 AND user_id = $2 AND feedback_id = ANY($3::uuid[])`,
      [v.orgId, v.userId, ids]
    ),
  ]);

  const reactionKey = (fid: string | null, rid: string | null) => (rid ? `r:${rid}` : `f:${fid}`);
  const reactions = new Map<string, ReactionSummary>();
  for (const x of reactionRows) {
    const k = reactionKey(x.feedback_id, x.reply_id);
    const s = reactions.get(k) ?? emptyReactions();
    if (x.reaction === "up") s.up = x.n; else if (x.reaction === "down") s.down = x.n;
    if (x.mine) s.mine = x.reaction;
    reactions.set(k, s);
  }
  const lastRead = new Map<string, number>(readRows.map(r => [r.feedback_id, Date.parse(r.last_read_at)]));

  const repliesByThread = new Map<string, typeof replyRows>();
  for (const r of replyRows) {
    const list = repliesByThread.get(r.feedback_id) ?? [];
    list.push(r);
    repliesByThread.set(r.feedback_id, list);
  }

  const isAdmin = v.role === "admin";

  return rows.map(row => {
    const threadReplies = repliesByThread.get(row.id) ?? [];
    const byId = new Map(threadReplies.map(r => [r.id, r]));
    const readAt = lastRead.get(row.id) ?? 0;
    const unreadFrom = (authorId: number, createdAt: string, deleted: boolean) =>
      !deleted && Number(authorId) !== v.userId && Date.parse(createdAt) > readAt ? 1 : 0;

    let unread = unreadFrom(row.author_user_id, row.created_at, row.is_deleted);

    const replies: FeedbackReplyDto[] = threadReplies.map(r => {
      unread += unreadFrom(r.author_user_id, r.created_at, r.is_deleted);
      const mine = Number(r.author_user_id) === v.userId;
      const q = r.quoted_reply_id ? byId.get(r.quoted_reply_id) : null;
      return {
        id: r.id,
        feedbackId: r.feedback_id,
        comment: r.comment,
        deleted: !!r.is_deleted,
        edited: !!r.is_edited,
        author: author(r.author_user_id, r.author_current_role, r.author_name, r.author_role),
        createdAt: r.created_at,
        quoted: q
          ? {
              id: q.id,
              authorLabel: author(q.author_user_id, q.author_current_role, q.author_name, q.author_role).label,
              excerpt: q.comment ? String(q.comment).slice(0, 140) : null,
            }
          : null,
        mine,
        canEdit: mine && !r.is_deleted,
        canDelete: (mine || isAdmin) && !r.is_deleted,
        reactions: reactions.get(reactionKey(null, r.id)) ?? emptyReactions(),
      };
    });

    const mine = Number(row.author_user_id) === v.userId;
    return {
      id: row.id,
      cp: { id: Number(row.channel_partner_id), name: row.cp_name ?? null, companyName: row.cp_company ?? null },
      lead: {
        id: Number(row.lead_id),
        leadNo: `#${row.lead_sr_no ?? row.lead_id}`,
        name: row.lead_name ?? null,
        configuration: blank(row.lead_configuration),
        budget: blank(row.lead_budget),
        timeline: blank(row.lead_timeline),
        use: blank(row.lead_use),
        interest: blank(row.lead_interest),
        owner: blank(row.lead_owner),
        status: blank(row.lead_status),
        loan: blank(row.lead_loan),
      },
      comment: row.comment,
      report: row.is_deleted ? null : reportCards.get(`${row.site_visit_report_id}:${row.lead_id}`) ?? null,
      deleted: !!row.is_deleted,
      edited: row.edited_at != null,
      author: author(row.author_user_id, row.author_current_role, row.author_name, row.author_role),
      createdAt: row.created_at,
      mine,
      // A report message mirrors a submitted report, so its text is not editable.
      canEdit: mine && !row.is_deleted && !row.site_visit_report_id,
      canDelete: (mine || isAdmin) && !row.is_deleted,
      canReply: !row.is_deleted,
      reactions: reactions.get(reactionKey(row.id, null)) ?? emptyReactions(),
      replies,
      unread,
    };
  });
}

/** Load one thread's row (organization-scoped), or null. Authorization is the caller's job. */
export async function loadThread(v: FeedbackViewer, feedbackId: string): Promise<ThreadRow | null> {
  if (!isUuid(feedbackId)) return null;
  const rows = await query(
    `${FEEDBACK_SELECT_SQL}
      WHERE f.organization_id = $1 AND f.id = $2
      LIMIT 1`,
    [v.orgId, feedbackId]
  );
  return rows[0] ?? null;
}

/** Load a thread the viewer may read, or null (404 — never confirm it exists). */
export async function loadReadableThread(v: FeedbackViewer, feedbackId: string): Promise<ThreadRow | null> {
  const row = await loadThread(v, feedbackId);
  return row && canReadThread(v, row) ? row : null;
}

// ── Errors ──────────────────────────────────────────────────────────────────

export const fail = (status: number, message: string) =>
  NextResponse.json({ success: false, message }, { status });

/**
 * The one gate every CP Feedback route calls: an allowed role, a resolvable
 * user id, and the organization from the session — never from the request.
 */
export async function gateViewer(): Promise<
  { ok: true; viewer: FeedbackViewer } | { ok: false; response: NextResponse }
> {
  const gate = await requireRoles(CP_FEEDBACK_USE_ROLES);
  if (!gate.ok) return gate;
  if (gate.userId == null) return { ok: false, response: fail(401, "Cannot determine current user.") };
  let orgId: string;
  try {
    orgId = await getOrganizationId();
  } catch {
    return { ok: false, response: fail(401, "Cannot determine your organization.") };
  }
  if (!orgId) return { ok: false, response: fail(401, "Cannot determine your organization.") };
  return { ok: true, viewer: makeViewer(gate.session, gate.userId, orgId) };
}

/** Postgres "undefined_table": the migration has not been applied to this database. */
/**
 * The CP Feedback schema is not (fully) on this database: a table is missing, or
 * the activity column from 2026-12-06_cp_feedback_activity.sql is. Both
 * migrations ship together; either gap means "not set up", never a 500.
 */
export const isMissingTable = (err: unknown) => {
  const e = err as { code?: string; message?: string };
  return e?.code === "42P01" || (e?.code === "42703" && /last_activity_at/.test(e?.message ?? ""));
};

/**
 * One error mapping for every CP Feedback route. Order matters: isDbError()
 * treats any Postgres error code as an outage, so the specific codes come first.
 */
export function errorResponse(err: unknown, label: string) {
  const code = (err as { code?: string })?.code;
  if (isMissingTable(err)) {
    return fail(503, "CP Feedback is not set up on this database yet.");
  }
  if (code === "23514") {
    // An integrity trigger fired — e.g. the lead was re-linked to another CP
    // between the API's check and the INSERT.
    return fail(422, "This lead is no longer linked to that Channel Partner.");
  }
  console.error(`[cp-feedback] ${label}:`, err);
  if (isDbError(err)) return fail(503, "Service temporarily unavailable.");
  return fail(500, "Internal Server Error");
}

// ── Notifications (D6) ──────────────────────────────────────────────────────

function deepLinkFor(role: string, thread: { channel_partner_id: number; lead_id: number }): string {
  const r = normalizeRole(role);
  if (r === "sourcing manager") return `/dashboard/sourcing?cpFeedback=${thread.channel_partner_id}`;
  if (r === "sales manager" || r === "senior sales manager") return `/dashboard/sales?leadId=${thread.lead_id}`;
  return `/dashboard?leadId=${thread.lead_id}`;
}

/**
 * Push a CP Feedback event to everyone in the thread except the actor:
 * the feedback author, the CP's Sourcing Manager, the lead's Sourcing Manager
 * and anyone who has replied — each re-checked with canReadThread() against
 * their CURRENT role, so a reassigned employee stops getting pushes.
 *
 * Never throws: a failed push must not fail the write that triggered it.
 */
export async function notifyThread(
  v: FeedbackViewer,
  thread: ThreadRow,
  event: { kind: "cp_feedback" | "cp_feedback_reply"; title: string; body: string; messageId: string }
): Promise<void> {
  try {
    const replierRows = await query<{ author_user_id: number }>(
      `SELECT DISTINCT author_user_id FROM cp_feedback_replies
        WHERE organization_id = $1 AND feedback_id = $2`,
      [v.orgId, thread.id]
    );
    const candidates = new Set<number>(
      [
        thread.author_user_id,
        // Only the lead's effective Sourcing Manager, never every manager of the partner.
        effectiveSourcingManagerId(thread.lead_sourcing_manager_id, thread.cp_assigned_sourcing_manager_id),
        ...replierRows.map(r => r.author_user_id),
      ]
        .map(Number)
        .filter(id => Number.isInteger(id) && id > 0 && id !== v.userId)
    );
    if (candidates.size === 0) return;

    const users = await query<{ id: number; name: string; role: string }>(
      `SELECT id, name, role FROM users
        WHERE organization_id = $1 AND id = ANY($2::int[]) AND is_active = true`,
      [v.orgId, [...candidates]]
    );

    await Promise.all(
      users
        .filter(u => canReadThread(makeViewer(u, u.id, v.orgId), thread))
        .map(u =>
          sendPushToUser(u.id, v.orgId, {
            notificationId: `${event.kind}:${event.messageId}`,
            title: event.title,
            body: event.body.slice(0, 160),
            deepLink: deepLinkFor(u.role, thread),
            data: {
              kind: event.kind,
              feedbackId: String(thread.id),
              leadId: String(thread.lead_id),
              cpId: String(thread.channel_partner_id),
            },
          })
        )
    );
  } catch (err) {
    console.error("[cp-feedback] notify failed (non-fatal):", err);
  }
}
