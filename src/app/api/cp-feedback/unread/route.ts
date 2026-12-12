// GET /api/cp-feedback/unread
//
// Unread counts for the badges (D6): messages in threads the viewer takes part
// in, not written by them, newer than their read marker for that thread.
//
// "Takes part in" = wrote the feedback, is the lead's effective Sourcing Manager
// (sourcingOwnership.ts), or has replied. It is intersected with the normal read rule, so a
// reassigned employee stops seeing badges for threads they can no longer open.
//
//   → { total, byCp: { [cpId]: n }, byLead: { [leadId]: n } }

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import {
  FEEDBACK_FROM_SQL,
  errorResponse,
  gateViewer,
  isMissingTable,
  paramList,
  readableThreadSql,
} from "@/lib/cpFeedback";
import { ownedBySourcingSql } from "@/lib/sourcingOwnership";

export const dynamic = "force-dynamic";

export async function GET() {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;

  try {
    const { values, p } = paramList([v.orgId, v.userId]);
    const rows = await query<{ channel_partner_id: number; lead_id: number; n: number }>(
      `WITH threads AS (
         SELECT f.id, f.channel_partner_id, f.lead_id
         ${FEEDBACK_FROM_SQL}
          WHERE f.organization_id = $1
            AND ${readableThreadSql(v, p)}
            AND (f.author_user_id = $2
                 OR ${ownedBySourcingSql("$2")}
                 OR EXISTS (SELECT 1 FROM cp_feedback_replies mr
                             WHERE mr.feedback_id = f.id AND mr.author_user_id = $2))
       ),
       messages AS (
         SELECT t.id AS thread_id, t.channel_partner_id, t.lead_id, f.created_at, f.author_user_id
           FROM threads t JOIN cp_feedback f ON f.id = t.id
          WHERE f.deleted_at IS NULL
         UNION ALL
         SELECT t.id, t.channel_partner_id, t.lead_id, r.created_at, r.author_user_id
           FROM threads t JOIN cp_feedback_replies r ON r.feedback_id = t.id
          WHERE r.deleted_at IS NULL
       )
       SELECT m.channel_partner_id, m.lead_id, count(*)::int AS n
         FROM messages m
         LEFT JOIN cp_feedback_reads rd ON rd.feedback_id = m.thread_id AND rd.user_id = $2
        WHERE m.author_user_id <> $2
          AND (rd.last_read_at IS NULL OR m.created_at > rd.last_read_at)
        GROUP BY m.channel_partner_id, m.lead_id`,
      values
    );

    const byCp: Record<string, number> = {};
    const byLead: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      byCp[r.channel_partner_id] = (byCp[r.channel_partner_id] ?? 0) + r.n;
      byLead[r.lead_id] = (byLead[r.lead_id] ?? 0) + r.n;
      total += r.n;
    }
    return NextResponse.json({ success: true, data: { total, byCp, byLead } });
  } catch (err) {
    if (isMissingTable(err)) {
      return NextResponse.json({ success: true, data: { total: 0, byCp: {}, byLead: {} } });
    }
    return errorResponse(err, "GET unread");
  }
}
