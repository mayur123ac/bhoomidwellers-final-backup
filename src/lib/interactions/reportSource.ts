// lib/interactions/reportSource.ts — submitted Site Visit Reports as interaction items.
//
// The card is built by the existing loadReportCards(): an explicit column list and
// the "cp" audience, so own contribution and site_visit_financials are never read
// for ANY viewer of this API (staff keep the full report through the existing
// report API; the timeline never widens what a report shows).
//
// De-duplication: when a readable CP Feedback thread already announces a report
// (cp_feedback.site_visit_report_id, the verified link), the report is carried by
// that thread's `report` card and is NOT emitted again here. A report with no such
// thread (lead without a Channel Partner, thread deleted, viewer not on CP
// Feedback) is emitted as its own item. Drafts are never shown.

import { query } from "../db";
import { canUseCpFeedback, paramList } from "../cpFeedback";
import { loadReportCards } from "../cpFeedbackReport";
import { compositeId, type InteractionItem, type ListOpts, type SortOrder, type TimelineSourceModule, type VersionFragment, type VersionOpts, type VersionRow, type ViewerCtx } from "./types";
import { afterPosition, epochMs, fetchLimit, isoOrNull, manifestFetchLimit, numericIds, sinceBound, throughBoundary, toMs } from "./common";

// Created = when the report was submitted; activity = its last update (never before creation).
const CREATED = epochMs("COALESCE(r.submitted_at, r.created_at)");
const UPDATED = epochMs("COALESCE(r.updated_at, r.submitted_at, r.created_at)");
const sortExpr = (o: SortOrder) => (o === "activity" ? UPDATED : CREATED);

const versionOf = (updatedMs: number) => `${updatedMs}`;

/** NOT EXISTS predicate: no readable, undeleted CP thread already carries this report. */
function notAnnounced(ctx: ViewerCtx): string {
  // Viewers who can read threads on a lead they may access see the thread; others do not.
  if (!canUseCpFeedback(ctx.role)) return "";
  return ` AND NOT EXISTS (
      SELECT 1 FROM cp_feedback f
       WHERE f.organization_id = r.organization_id AND f.lead_id = r.lead_id
         AND f.deleted_at IS NULL
         AND (to_jsonb(f) ->> 'site_visit_report_id') = r.id::text)`;
}

export const reportSource: TimelineSourceModule = {
  source: "site_visit_report",

  async list(ctx, opts: ListOpts) {
    const ids = opts.ids ? numericIds(opts.ids) : null;
    if (ids && ids.length === 0) return [];
    const values: unknown[] = [ctx.orgId, ctx.leadId];
    const push = (v: unknown) => (values.push(v), `$${values.length}`);
    const MS = sortExpr(opts.order);
    let where = `r.organization_id = $1 AND r.lead_id = $2 AND r.status = 'submitted'` + notAnnounced(ctx);
    if (ids) where += ` AND r.id = ANY(${push(ids)}::int[])`;
    else {
      if (opts.cursor) where += ` AND ${afterPosition("site_visit_report", MS, "r.id", opts.cursor, push)}`;
      where += sinceBound(UPDATED, opts.sinceMs, push);
    }
    const rows = await query(
      `SELECT r.id, r.project_name, r.created_by_id, r.created_by_name,
              ${CREATED} AS created_ms,
              ${UPDATED} AS updated_ms
         FROM site_visit_reports r
        WHERE ${where}
        ORDER BY ${MS} DESC, r.id DESC
        LIMIT ${ids ? ids.length : fetchLimit(opts)}`,
      values,
    );
    if (rows.length === 0) return [];
    const cards = await loadReportCards(ctx.orgId, rows.map((r) => Number(r.id)));

    return rows.flatMap((r): InteractionItem[] => {
      const card = cards.get(`${r.id}:${ctx.leadId}`);
      if (!card) return []; // not (or no longer) a submitted report on this lead
      const createdMs = toMs(r.created_ms);
      const updatedMs = toMs(r.updated_ms);
      return [{
        id: compositeId("site_visit_report", r.id),
        source: "site_visit_report",
        sourceId: String(r.id),
        leadId: ctx.leadId,
        type: "site_visit_report",
        title: r.project_name ? `Site Visit Report · ${r.project_name}` : "Site Visit Report",
        content: null,
        author: {
          id: ctx.role === "sourcing manager" ? null : (r.created_by_id ?? null),
          name: r.created_by_name ?? null,
          role: null,
        },
        createdAt: isoOrNull(createdMs),
        updatedAt: card.updatedAt,
        version: versionOf(updatedMs),
        redacted: false,
        meta: { reportId: Number(r.id), card },
        sort: { createdMs, activityMs: updatedMs },
      }];
    });
  },

  versionFragment(ctx, opts: VersionOpts, p): VersionFragment {
    const MS = sortExpr(opts.order);
    let where = `r.organization_id = ${p(ctx.orgId)} AND r.lead_id = ${p(ctx.leadId)} AND r.status = 'submitted'` + notAnnounced(ctx);
    if (opts.through) where += ` AND ${throughBoundary("site_visit_report", MS, "r.id", opts.through, p)}`;
    return {
      sql: `(SELECT 'site_visit_report'::text AS src, r.id::text AS id, ${MS} AS sort_ms,
                     ${UPDATED} AS a, NULL::bigint AS b, NULL::bigint AS c, NULL::bigint AS d
                FROM site_visit_reports r WHERE ${where}
               ORDER BY ${MS} DESC, r.id DESC LIMIT ${manifestFetchLimit(opts)})`,
      parse: (r) => ({
        id: compositeId("site_visit_report", String(r.id)),
        version: versionOf(toMs(r.a)),
        sortMs: toMs(r.sort_ms),
      }),
    };
  },

  async versions(ctx, opts: VersionOpts): Promise<VersionRow[]> {
    const { values, p } = paramList();
    const frag = reportSource.versionFragment(ctx, opts, p);
    return (await query(frag.sql, values)).map(frag.parse);
  },
};
