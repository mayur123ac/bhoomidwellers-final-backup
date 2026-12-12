// lib/interactions/followUpSource.ts — follow_ups (+ follow_up_attachments) as interaction items.
//
// Staff viewers get what GET /api/followups already gives them for a lead they may
// read: every type, the stored message verbatim. A Sourcing Manager gets the
// sourcingProjection allow-list: note / call / voice_call only, loan, booking and
// reminder notes reduced, phones and e-mails masked, no recording key, no
// attachment names. Attachment *metadata* is staff-only and says nothing about
// download rights (the download route has its own check).

import { query } from "../db";
import { paramList } from "../cpFeedback";
import { SITE_VISIT_NOTE_MARKER } from "../siteVisitInsights";
import { SM_VISIBLE_FOLLOWUP_TYPES, projectFollowUp } from "../sourcingProjection";
import { compositeId, type InteractionItem, type ListOpts, type TimelineSourceModule, type VersionFragment, type VersionOpts, type VersionRow, type ViewerCtx } from "./types";
import { afterPosition, epochMs, fetchLimit, isoOrNull, manifestFetchLimit, numericIds, sinceBound, throughBoundary, toMs } from "./common";

const TYPE_SQL = `COALESCE(NULLIF(lower(btrim(f.follow_up_type)), ''), 'note')`;

const ATT_SQL = `COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', a.id, 'fileName', a.file_name, 'mimeType', a.mime_type,
                                        'fileSize', a.file_size) ORDER BY a.id)
      FROM follow_up_attachments a
     WHERE a.follow_up_id = f.id AND a.organization_id = f.organization_id), '[]'::jsonb)`;

const ATT_COUNT_SQL = `(SELECT count(*) FROM follow_up_attachments a
                         WHERE a.follow_up_id = f.id AND a.organization_id = f.organization_id)::int`;

const isSm = (ctx: ViewerCtx) => ctx.role === "sourcing manager";

// Follow-ups sort by their creation time in both orders (they have no later activity column).
const MS = epochMs("f.created_at");

function visibility(ctx: ViewerCtx, push: (v: unknown) => string): string {
  if (!isSm(ctx)) return "";
  return ` AND ${TYPE_SQL} = ANY(${push([...SM_VISIBLE_FOLLOWUP_TYPES])}::text[])`;
}

/** The attachments table is created lazily; without it every follow-up simply has none. */
async function withAttachments<T>(run: (att: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (err) {
    if ((err as { code?: string })?.code === "42P01") return run(false);
    throw err;
  }
}

/**
 * Which Site Visit Report does a report-announcing note belong to? Computed per row, in
 * SQL, so the answer never depends on which page the note or the report landed on.
 *
 * The note has no report id, so the relationship is the strongest deterministic one the
 * existing data offers, and only for notes that start with the reserved heading (which
 * /api/followups refuses to accept from a user, so only the report writer can create one):
 *   - same organization and lead, report status 'submitted', and
 *   - first submission: the report's submitted_at equals the note's created_at exactly
 *     (the writer stamps both with the transaction's NOW(), microsecond-identical), or
 *   - an update: the report was updated by the note's author within 5 s after the note
 *     (the writer stamps updated_at with clock_timestamp() inside the same transaction).
 * A later edit moves updated_at, so an OLD "updated" note then no longer pairs and simply
 * stays visible as an ordinary note: the rule can only fail towards showing more.
 */
const DUP_REPORT_SQL = (markerParam: string) => `CASE WHEN starts_with(ltrim(f.message), ${markerParam}) THEN (
    SELECT r.id FROM site_visit_reports r
     WHERE r.organization_id = f.organization_id AND r.lead_id = f.lead_id AND r.status = 'submitted'
       AND (r.submitted_at = f.created_at
            OR (r.updated_by_id IS NOT DISTINCT FROM f.created_by_id AND f.created_by_id IS NOT NULL
                AND r.updated_at >= f.created_at AND r.updated_at < f.created_at + interval '5 seconds'))
     ORDER BY (r.submitted_at = f.created_at) DESC, r.id DESC LIMIT 1) END`;
const NOTE_HEADING = `🏢 ${SITE_VISIT_NOTE_MARKER}`;

/** The attachments table is created lazily; the report link needs site_visit_reports.updated_by_id. */
async function withFallbacks<T>(run: (att: boolean, dup: boolean) => Promise<T>): Promise<T> {
  const attempts: [boolean, boolean][] = [[true, true], [true, false], [false, false]];
  let last: unknown;
  for (const [att, dup] of attempts) {
    try {
      return await run(att, dup);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== "42P01" && code !== "42703") throw err;
      last = err;
    }
  }
  throw last;
}

const versionOf = (ms: number, attachments: number) => `${ms}:${attachments}`;

const TYPE_TITLES: Record<string, string> = {
  note: "Note", call: "Call", voice_call: "AI voice call", internal_message: "Internal message", sm_reply: "Reply",
};

export const followUpSource: TimelineSourceModule = {
  source: "followup",

  async list(ctx, opts: ListOpts) {
    const sm = isSm(ctx);
    const ids = opts.ids ? numericIds(opts.ids) : null;
    if (ids && ids.length === 0) return [];

    const rows = await withFallbacks(async (att, dup) => {
      const values: unknown[] = [ctx.orgId, ctx.leadId];
      const push = (v: unknown) => (values.push(v), `$${values.length}`);
      let where = `f.organization_id = $1 AND f.lead_id = $2`;
      where += visibility(ctx, push);
      if (ids) where += ` AND f.id = ANY(${push(ids)}::int[])`;
      else {
        if (opts.cursor) where += ` AND ${afterPosition("followup", MS, "f.id", opts.cursor, push)}`;
        where += sinceBound(MS, opts.sinceMs, push);
      }
      const limit = ids ? ids.length : fetchLimit(opts);
      const dupSql = dup ? DUP_REPORT_SQL(push(NOTE_HEADING)) : "NULL::int";
      return query(
        `SELECT f.id, f.message, f.created_by_name, f.created_by_id, f.created_by_role, f.follow_up_type,
                f.site_visit_date, f.followup_date, f.sent_to_role, f.parent_follow_up_id,
                ${MS} AS ms,
                ${att ? ATT_SQL : "'[]'::jsonb"} AS attachments,
                ${att ? ATT_COUNT_SQL : "0"} AS att_n,
                ${dupSql} AS dup_report_id
           FROM follow_ups f
          WHERE ${where}
          ORDER BY ${MS} DESC, f.id DESC
          LIMIT ${limit}`,
        values,
      );
    });

    const items: InteractionItem[] = [];
    for (const r of rows) {
      const ms = toMs(r.ms);
      const type = String(r.follow_up_type ?? "note").trim().toLowerCase() || "note";
      const attN = Number(r.att_n) || 0;
      let content: string | null;
      let title: string;
      let redacted = false;
      const meta: Record<string, unknown> = {};
      // The server's answer to "is this note just the announcement of a report card?".
      if (r.dup_report_id != null) meta.duplicateOf = compositeId("site_visit_report", r.dup_report_id);
      if (sm) {
        const p = projectFollowUp({ ...r, follow_up_type: type });
        if (!p) continue; // defence in depth: the SQL already filtered the type
        content = p.message;
        title = p.kind === "note" ? "Note" : TYPE_TITLES[type] ?? "Note";
        redacted = p.redacted;
        meta.kind = p.kind;
        meta.attachmentCount = attN;
      } else {
        content = r.message ?? null;
        title = TYPE_TITLES[type] ?? "Note";
        meta.followUpType = type;
        meta.siteVisitDate = r.site_visit_date ?? null;
        meta.followUpDate = r.followup_date ?? null;
        meta.parentId = r.parent_follow_up_id ?? null;
        meta.attachments = r.attachments ?? [];
      }
      items.push({
        id: compositeId("followup", r.id),
        source: "followup",
        sourceId: String(r.id),
        leadId: ctx.leadId,
        type: sm ? smType(type) : (TYPE_TITLES[type] ? type : "other"),
        title,
        content,
        author: {
          id: sm ? null : (r.created_by_id ?? null),
          name: r.created_by_name ?? null,
          role: sm ? null : (r.created_by_role ?? null),
        },
        createdAt: isoOrNull(ms),
        updatedAt: null,
        version: versionOf(ms, attN),
        redacted,
        meta,
        sort: { createdMs: ms, activityMs: ms },
      });
    }
    return items;
  },

  versionFragment: (ctx, opts, p) => followUpFragment(ctx, opts, p, true),

  async versions(ctx, opts: VersionOpts): Promise<VersionRow[]> {
    return withAttachments(async (att) => {
      const { values, p } = paramList();
      const frag = followUpFragment(ctx, opts, p, att);
      return (await query(frag.sql, values)).map(frag.parse);
    });
  },
};

/** The manifest query; `att` is false only when the lazily created attachments table is missing. */
function followUpFragment(ctx: ViewerCtx, opts: VersionOpts, p: (v: unknown) => string, att: boolean): VersionFragment {
  let where = `f.organization_id = ${p(ctx.orgId)} AND f.lead_id = ${p(ctx.leadId)}` + visibility(ctx, p);
  if (opts.through) where += ` AND ${throughBoundary("followup", MS, "f.id", opts.through, p)}`;
  return {
    sql: `(SELECT 'followup'::text AS src, f.id::text AS id, ${MS} AS sort_ms,
                   ${att ? ATT_COUNT_SQL : "0"}::bigint AS a, NULL::bigint AS b, NULL::bigint AS c, NULL::bigint AS d
              FROM follow_ups f WHERE ${where}
             ORDER BY ${MS} DESC, f.id DESC LIMIT ${manifestFetchLimit(opts)})`,
    parse: (r) => ({
      id: compositeId("followup", String(r.id)),
      version: versionOf(toMs(r.sort_ms), Number(r.a) || 0),
      sortMs: toMs(r.sort_ms),
    }),
  };
}

/** A Sourcing Manager's type is the projection kind's parent type, never the raw one. */
function smType(type: string): string {
  return SM_VISIBLE_FOLLOWUP_TYPES.has(type) ? type : "other";
}

