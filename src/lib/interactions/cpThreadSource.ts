// lib/interactions/cpThreadSource.ts — CP Feedback threads (with replies) as interaction items.
//
// Reuses the CP Feedback implementation as-is: the same SELECT, the same
// readableThreadSql() access predicate (admin / site head org-wide; author;
// effective Sourcing Manager; owning Sales Manager) and the same assembleEntries()
// that builds replies, reactions, unread and the report card. Nothing is copied
// into another table and no write path is touched.
//
// One item per thread; its replies are nested in meta.replies. The thread's
// created and last-activity positions are both returned so ordering by either
// needs no schema change. last_activity_at is bumped by DB triggers on every
// reply, edit, delete and reaction, so it is a complete change token.

import { query } from "../db";
import {
  FEEDBACK_SELECT_SQL, assembleEntries, makeViewer, paramList, readableThreadSql, isUuid,
} from "../cpFeedback";
import { compositeId, type InteractionItem, type ListOpts, type SortOrder, type TimelineSourceModule, type VersionFragment, type VersionOpts, type VersionRow, type ViewerCtx } from "./types";
import { afterPosition, epochMs, fetchLimit, isoOrNull, manifestFetchLimit, sinceBound, throughBoundary, toMs } from "./common";

const viewerOf = (ctx: ViewerCtx) => makeViewer({ role: ctx.role, name: ctx.name }, ctx.userId, ctx.orgId);

// The last field says whether the thread's Site Visit Report card is present, so a
// thread loaded while reports were unreadable (no card) is refreshed on recovery.
const versionOf = (activityMs: number, replies: number, deleted: boolean, card: boolean) =>
  `${activityMs}:${replies}:${deleted ? 1 : 0}:${card ? 1 : 0}`;

// The columns the interactions API needs beyond FEEDBACK_SELECT_SQL, added to its select list.
// Activity falls back to creation when a thread has no last_activity_at, in SQL and JS alike.
const CREATED = epochMs("f.created_at");
const ACTIVITY = epochMs("COALESCE(f.last_activity_at, f.created_at)");
const sortExpr = (o: SortOrder) => (o === "activity" ? ACTIVITY : CREATED);
const EXTRA_COLS = `${CREATED} AS created_ms, ${ACTIVITY} AS activity_ms,`;
const SELECT_SQL = FEEDBACK_SELECT_SQL.includes("SELECT f.id,")
  ? FEEDBACK_SELECT_SQL.replace("SELECT f.id,", `SELECT f.id, ${EXTRA_COLS}`)
  : (() => { throw new Error("FEEDBACK_SELECT_SQL changed shape"); })();

function whereFor(ctx: ViewerCtx, p: (v: unknown) => string, extra: string) {
  const v = viewerOf(ctx);
  return `f.organization_id = ${p(ctx.orgId)} AND f.lead_id = ${p(ctx.leadId)}
          AND ${readableThreadSql(v, p)}${extra}`;
}

export const cpThreadSource: TimelineSourceModule = {
  source: "cp_feedback",

  async list(ctx, opts: ListOpts) {
    const v = viewerOf(ctx);
    const { values, p } = paramList();
    const ids = opts.ids ? opts.ids.filter(isUuid) : null;
    if (ids && ids.length === 0) return [];
    const MS = sortExpr(opts.order);

    let extra = "";
    if (ids) extra += ` AND f.id = ANY(${p(ids)}::uuid[])`;
    else {
      if (opts.cursor) extra += ` AND ${afterPosition("cp_feedback", MS, "f.id", opts.cursor, p)}`;
      extra += sinceBound(ACTIVITY, opts.sinceMs, p);
    }
    const limit = ids ? ids.length : fetchLimit(opts);
    const rows = await query(
      `${SELECT_SQL}
        WHERE ${whereFor(ctx, p, extra)}
        ORDER BY ${MS} DESC, f.id DESC
        LIMIT ${limit}`,
      values,
    );
    if (rows.length === 0) return [];

    const tm = new Map(rows.map((r) => [r.id, r]));
    const entries = await assembleEntries(v, rows, { tolerateReportFailure: true });

    return entries.map((e): InteractionItem => {
      const t = tm.get(e.id);
      const createdMs = toMs(t?.created_ms);
      const activityMs = toMs(t?.activity_ms);
      return {
        id: compositeId("cp_feedback", e.id),
        source: "cp_feedback",
        sourceId: e.id,
        leadId: ctx.leadId,
        type: e.report ? "cp_feedback_report" : "cp_feedback",
        title: e.report ? "Site Visit Report shared with Channel Partner" : "Channel Partner feedback",
        content: e.comment,
        author: {
          id: ctx.role === "sourcing manager" ? null : e.author.id,
          name: e.author.name || null,
          role: e.author.role || null,
        },
        createdAt: isoOrNull(createdMs),
        updatedAt: isoOrNull(activityMs),
        version: versionOf(activityMs, e.replies.length, e.deleted, !!e.report),
        redacted: false,
        meta: {
          cp: e.cp,
          deleted: e.deleted,
          edited: e.edited,
          mine: e.mine,
          canReply: e.canReply,
          canEdit: e.canEdit,
          canDelete: e.canDelete,
          reactions: e.reactions,
          unread: e.unread,
          reportId: e.report ? e.report.reportId : null,
          report: e.report,
          replies: e.replies,
        },
        sort: { createdMs, activityMs },
      };
    });
  },

  versionFragment(ctx, opts: VersionOpts, p): VersionFragment {
    const MS = sortExpr(opts.order);
    let extra = "";
    if (opts.through) extra += ` AND ${throughBoundary("cp_feedback", MS, "f.id", opts.through, p)}`;
    return {
      sql: `(SELECT 'cp_feedback'::text AS src, f.id::text AS id, ${MS} AS sort_ms,
                     ${ACTIVITY} AS a,
                     (SELECT count(*) FROM cp_feedback_replies r
                       WHERE r.organization_id = f.organization_id AND r.feedback_id = f.id)::bigint AS b,
                     (f.deleted_at IS NOT NULL)::int::bigint AS c,
                     (f.deleted_at IS NULL AND EXISTS (
                        SELECT 1 FROM site_visit_reports sr
                         WHERE sr.organization_id = f.organization_id AND sr.lead_id = f.lead_id
                           AND sr.status = 'submitted' AND sr.id::text = (to_jsonb(f) ->> 'site_visit_report_id')))::int::bigint AS d
                FROM cp_feedback f
                JOIN channel_partners cp ON cp.id = f.channel_partner_id AND cp.organization_id = f.organization_id
                JOIN walkin_enquiries w  ON w.id  = f.lead_id            AND w.organization_id  = f.organization_id
               WHERE ${whereFor(ctx, p, extra)}
               ORDER BY ${MS} DESC, f.id DESC
               LIMIT ${manifestFetchLimit(opts)})`,
      parse: (r) => ({
        id: compositeId("cp_feedback", String(r.id)),
        version: versionOf(toMs(r.a), Number(r.b) || 0, Number(r.c) === 1, Number(r.d) === 1),
        sortMs: toMs(r.sort_ms),
      }),
    };
  },

  async versions(ctx, opts: VersionOpts): Promise<VersionRow[]> {
    const { values, p } = paramList();
    const frag = cpThreadSource.versionFragment(ctx, opts, p);
    return (await query(frag.sql, values)).map(frag.parse);
  },
};
