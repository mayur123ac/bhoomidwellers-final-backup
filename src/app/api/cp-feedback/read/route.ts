// POST /api/cp-feedback/read  { feedbackIds: uuid[] }
//
// Marks threads as read for the current user (the unread badges, D6). Only
// threads the viewer may read are marked; any other id is silently ignored, so
// the response cannot confirm that an id exists.

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import {
  FEEDBACK_FROM_SQL,
  errorResponse,
  fail,
  gateViewer,
  isMissingTable,
  isUuid,
  paramList,
  readableThreadSql,
} from "@/lib/cpFeedback";

export const dynamic = "force-dynamic";

const MAX_IDS = 100;

export async function POST(req: Request) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;

  const body = await req.json().catch(() => null);
  const ids = body?.feedbackIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS || !ids.every(isUuid)) {
    return fail(422, `feedbackIds must be 1–${MAX_IDS} feedback ids.`);
  }

  try {
    const { values, p } = paramList([v.orgId, v.userId, [...new Set(ids)]]);
    const rows = await query(
      `INSERT INTO cp_feedback_reads (user_id, feedback_id, organization_id, last_read_at)
       SELECT $2, f.id, f.organization_id, NOW()
       ${FEEDBACK_FROM_SQL}
        WHERE f.organization_id = $1 AND f.id = ANY($3::uuid[]) AND ${readableThreadSql(v, p)}
       ON CONFLICT (user_id, feedback_id)
       DO UPDATE SET last_read_at = GREATEST(cp_feedback_reads.last_read_at, EXCLUDED.last_read_at)
       RETURNING feedback_id`,
      values
    );
    return NextResponse.json({ success: true, data: { marked: rows.length } });
  } catch (err) {
    if (isMissingTable(err)) return NextResponse.json({ success: true, data: { marked: 0 } });
    return errorResponse(err, "POST read");
  }
}
