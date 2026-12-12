// CP Feedback reads and writes shared by both API surfaces:
//
//   /api/channel-partners/{id}/feedback   — CP-scoped (CP Chat's Feedback tab)
//   /api/cp-feedback?leadId=              — lead-scoped (the lead's CP Feedback panel)
//
// Sync model is CP Chat's (see /api/channel-partners/[id]/chat):
//   * a full load returns the newest page plus { cursor, fingerprint };
//   * ?since=<cursor> returns only threads whose last_activity_at moved after the
//     cursor (minus a 5-second overlap for late commits; the client dedupes by id),
//     plus a fresh { cursor, fingerprint };
//   * the fingerprint hashes what the delta cannot see — which threads the viewer
//     may read (reassignment) and the lead fields shown on each card — so a change
//     there makes the client do one full reload.
//
// Every query is organization-scoped and filtered by readableThreadSql(), the SQL
// twin of canReadThread().

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { cpJoinSql, ownedBySourcingSql } from "@/lib/sourcingOwnership";
import { resolveLeadDestination } from "@/lib/leadOrigin";
import {
  ACCESS_COLUMNS_SQL,
  CP_FEEDBACK_PAGE_DEFAULT,
  CP_FEEDBACK_PAGE_MAX,
  decodeCursor,
  errorResponse,
  fail,
  isMissingTable,
  parsePositiveInt,
  FEEDBACK_FROM_SQL,
  FEEDBACK_SELECT_SQL,
  assembleEntries,
  canCreateCpFeedback,
  canCreateOnLead,
  canReadThread,
  encodeCursor,
  loadReadableThread,
  loadThread,
  notifyThread,
  paramList,
  readableThreadSql,
  type FeedbackCursor,
  type FeedbackEntryDto,
  type FeedbackViewer,
  type ThreadRow,
} from "@/lib/cpFeedback";

export type FeedbackScope = { cpId: number } | { leadId: number };

/** Same window CP Chat uses. */
export const DELTA_OVERLAP = "5 seconds";
/** Server-clock cursor format, identical to CP Chat's. */
export const ISO_SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
/** A delta never returns more than this; past it the client should full-reload. */
export const DELTA_MAX = 100;

export type Outcome<T> = { ok: true; data: T } | { ok: false; status: number; message: string };
const no = (status: number, message: string): Outcome<never> => ({ ok: false, status, message });

/** A lead plus the columns that decide access to it, organization-scoped. */
export async function loadLeadAccess(orgId: string, leadId: number) {
  const rows = await query(
    `SELECT w.id, w.channel_partner_id, cp.id AS cp_id_in_org, ${ACCESS_COLUMNS_SQL}
       FROM walkin_enquiries w
       LEFT JOIN channel_partners cp
         ON cp.id = w.channel_partner_id AND cp.organization_id = w.organization_id
      WHERE w.id = $1 AND w.organization_id = $2
      LIMIT 1`,
    [leadId, orgId]
  );
  return rows[0] ?? null;
}

/**
 * May the viewer open this scope at all? A CP or lead in another organization,
 * or one the viewer may not see, is a 404 — indistinguishable from not existing.
 */
export async function checkScope(v: FeedbackViewer, scope: FeedbackScope): Promise<Outcome<true>> {
  if ("cpId" in scope) {
    const cps = await query<{ assigned_sourcing_manager_id: number | null }>(
      `SELECT assigned_sourcing_manager_id FROM channel_partners
        WHERE id = $1 AND organization_id = $2 LIMIT 1`,
      [scope.cpId, v.orgId]
    );
    if (!cps[0]) return no(404, "Not found.");
    if (v.role === "sourcing manager" && Number(cps[0].assigned_sourcing_manager_id) !== v.userId) {
      // Effectively owning one of this CP's leads is enough to open it (the lead's
      // own assignment first, the partner's as the fallback: sourcingOwnership.ts);
      // the row filter then narrows to those leads.
      const own = await query(
        `SELECT 1 FROM walkin_enquiries w
           ${cpJoinSql("w", "cp")}
          WHERE w.organization_id = $1 AND w.channel_partner_id = $2 AND ${ownedBySourcingSql("$3")}
          LIMIT 1`,
        [v.orgId, scope.cpId, v.userId]
      );
      if (own.length === 0) return no(404, "Not found.");
    }
    return { ok: true, data: true };
  }
  const lead = await loadLeadAccess(v.orgId, scope.leadId);
  if (!lead || !canReadThread(v, { ...lead, author_user_id: -1 })) return no(404, "Not found.");
  return { ok: true, data: true };
}

function scopeWhere(v: FeedbackViewer, scope: FeedbackScope) {
  const { values, p } = paramList([v.orgId]);
  const where = [
    "f.organization_id = $1",
    "cpId" in scope ? `f.channel_partner_id = ${p(scope.cpId)}` : `f.lead_id = ${p(scope.leadId)}`,
    readableThreadSql(v, p),
  ];
  return { values, p, where };
}

/** Server clock (the next ?since=) and a hash of what deltas cannot carry. */
export async function syncState(v: FeedbackViewer, scope: FeedbackScope) {
  const { values, where } = scopeWhere(v, scope);
  const rows = await query<{ cursor: string; fingerprint: string }>(
    `SELECT
       to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor,
       md5(coalesce((
         SELECT string_agg(concat_ws(':', f.id, w.name, w.sr_no, w.configuration, w.property_type,
                                     w.budget, w.sales_budget, w.status, w.assigned_to_user_id,
                                     w.assigned_to, w.lead_interest_status, w.planning_purchase,
                                     w.use_type, w.purpose, w.loan_planned, w.loan_planned_confirmed,
                                     cp.name, cp.company_name),
                           ',' ORDER BY f.id)
         ${FEEDBACK_FROM_SQL}
          WHERE ${where.join(" AND ")}
       ), '')) AS fingerprint`,
    values
  );
  return rows[0];
}

/** One page of threads, newest first, keyset-paginated (initial load / "Load older"). */
export async function listPage(
  v: FeedbackViewer, scope: FeedbackScope, cursor: FeedbackCursor | null, limit: number
): Promise<{ items: FeedbackEntryDto[]; nextCursor: string | null }> {
  const { values, p, where } = scopeWhere(v, scope);
  if (cursor) where.push(`(f.created_at, f.id) < (${p(cursor.t)}::timestamptz, ${p(cursor.id)}::uuid)`);
  const rows = await query<ThreadRow>(
    `${FEEDBACK_SELECT_SQL}
      WHERE ${where.join(" AND ")}
      ORDER BY f.created_at DESC, f.id DESC
      LIMIT ${p(limit + 1)}`,
    values
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: await assembleEntries(v, page),
    nextCursor: hasMore && last ? encodeCursor({ t: String(last.cursor_ts), id: last.id }) : null,
  };
}

/**
 * Threads with activity after `since` (minus the overlap), oldest activity
 * first. `truncated` means more changed than one delta carries: full-reload.
 */
export async function listDelta(v: FeedbackViewer, scope: FeedbackScope, since: string) {
  const { values, p, where } = scopeWhere(v, scope);
  where.push(`f.last_activity_at > ${p(since)}::timestamptz - interval '${DELTA_OVERLAP}'`);
  const rows = await query<ThreadRow>(
    `${FEEDBACK_SELECT_SQL}
      WHERE ${where.join(" AND ")}
      ORDER BY f.last_activity_at ASC, f.id ASC
      LIMIT ${p(DELTA_MAX + 1)}`,
    values
  );
  const truncated = rows.length > DELTA_MAX;
  return { items: await assembleEntries(v, truncated ? rows.slice(0, DELTA_MAX) : rows), truncated };
}

/**
 * Start a thread. Organization, author and role come from the viewer; the CP is
 * derived from the lead, and `expectCpId` (the CP in the URL, or the client's
 * claim) must match it.
 */
export async function createFeedback(
  v: FeedbackViewer, leadId: number, expectCpId: number | null, comment: string,
  /** The Sourcing Manager the sender was shown. When given, a changed owner is refused (409). */
  expectSourcingManagerId: number | null = null,
): Promise<Outcome<FeedbackEntryDto>> {
  if (!canCreateCpFeedback(v.role)) return no(403, "Your role cannot submit CP feedback.");
  const lead = await loadLeadAccess(v.orgId, leadId);
  if (!lead) return no(404, "Lead not found.");
  if (!canCreateOnLead(v, { ...lead, author_user_id: -1 })) return no(403, "You do not have access to this lead.");
  if (lead.channel_partner_id == null) return no(422, "This lead is not linked to a Channel Partner.");
  if (expectCpId && expectCpId !== Number(lead.channel_partner_id)) {
    return no(422, "This lead is not linked to that Channel Partner.");
  }
  if (lead.cp_id_in_org == null) return no(404, "Channel Partner not found.");

  // Re-validated on EVERY write, from the stored lead, whatever the browser showed: the lead must
  // really have come through a Channel Partner, and its effective Sourcing Manager must still be an
  // active Sourcing Manager of this organization. Ownership can change between render and send.
  const dest = await resolveLeadDestination(v.orgId, leadId);
  if (!dest || dest.origin !== "cp") return no(422, "This lead did not come through a Channel Partner, so it cannot be sent to a Sourcing Manager. Add a follow-up instead.");
  if (!dest.sourcingManager) {
    return no(422, dest.noManagerReason === "inactive"
      ? "The Sourcing Manager assigned to this lead is no longer active."
      : "No Sourcing Manager is assigned to this lead.");
  }
  if (expectSourcingManagerId !== null && expectSourcingManagerId !== dest.sourcingManager.id) {
    return no(409, "The Sourcing Manager for this lead has changed. Check the recipient and send again.");
  }

  // One statement: the row and its integrity triggers commit or fail together.
  const inserted = await query<{ id: string }>(
    `INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [v.orgId, lead.channel_partner_id, leadId, v.userId, v.role, comment]
  );
  const thread = await loadThread(v, inserted[0].id);
  if (!thread) return no(500, "Internal Server Error");
  const [entry] = await assembleEntries(v, [thread]);
  await notifyThread(v, thread, {
    kind: "cp_feedback",
    messageId: thread.id,
    title: `CP Feedback · ${thread.cp_name ?? "Channel Partner"}`,
    body: `Lead #${thread.lead_sr_no ?? thread.lead_id} ${thread.lead_name ?? ""}: ${comment}`,
  });
  return { ok: true, data: entry };
}

/**
 * Soft-delete a thread: its author, or an Admin. `expectCpId` pins the thread to
 * the CP in the URL so one CP's route cannot delete another CP's feedback.
 */
export async function deleteFeedback(
  v: FeedbackViewer, feedbackId: string, expectCpId: number | null
): Promise<Outcome<FeedbackEntryDto>> {
  const thread = await loadReadableThread(v, feedbackId);
  if (!thread) return no(404, "Not found.");
  if (expectCpId && Number(thread.channel_partner_id) !== expectCpId) return no(404, "Not found.");
  const mine = Number(thread.author_user_id) === v.userId;
  if (!mine && v.role !== "admin") return no(403, "You can only delete your own feedback.");
  if (thread.is_deleted) return no(409, "This feedback was already deleted.");

  await query(
    `UPDATE cp_feedback SET deleted_at = NOW(), deleted_by = $1
      WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
    [v.userId, feedbackId, v.orgId]
  );
  const fresh = await loadReadableThread(v, feedbackId);
  const [entry] = await assembleEntries(v, fresh ? [fresh] : []);
  return { ok: true, data: entry };
}

/**
 * GET for either surface, after the caller has resolved the scope:
 *   ?since=<cursor>  delta  → { items, cursor, fingerprint, truncated }
 *   ?cursor=<page>   older  → { items, nextCursor }
 *   (neither)        full   → { items, nextCursor, cursor, fingerprint }
 */
export async function handleFeedbackGet(
  v: FeedbackViewer, scope: FeedbackScope, sp: URLSearchParams
): Promise<NextResponse> {
  let limit = CP_FEEDBACK_PAGE_DEFAULT;
  if (sp.has("limit")) {
    const n = parsePositiveInt(sp.get("limit"));
    if (!n) return fail(422, "limit must be a positive integer.");
    limit = Math.min(n, CP_FEEDBACK_PAGE_MAX);
  }
  const since = sp.get("since");
  if (since !== null && !ISO_SINCE.test(since)) return fail(422, "Invalid since cursor.");
  const cursor = decodeCursor(sp.get("cursor"));
  if (cursor === "invalid") return fail(422, "Invalid cursor.");
  if (since && cursor) return fail(422, "Use either since or cursor, not both.");

  try {
    const access = await checkScope(v, scope);
    if (!access.ok) return fail(access.status, access.message);

    if (since) {
      const [delta, state] = await Promise.all([listDelta(v, scope, since), syncState(v, scope)]);
      return NextResponse.json({ success: true, data: { ...delta, ...state } });
    }
    if (cursor) {
      return NextResponse.json({ success: true, data: await listPage(v, scope, cursor, limit) });
    }
    const [page, state] = await Promise.all([listPage(v, scope, null, limit), syncState(v, scope)]);
    return NextResponse.json({ success: true, data: { ...page, ...state } });
  } catch (err) {
    // Before the migrations are applied the feature is simply empty, not broken.
    if (isMissingTable(err)) {
      return NextResponse.json({ success: true, data: { items: [], nextCursor: null, setupPending: true } });
    }
    return errorResponse(err, "GET");
  }
}
