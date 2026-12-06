// PUT /api/cp-feedback/{id}/reactions  { replyId?: uuid, reaction: "up" | "down" | null }
//
// Thumbs up / down on the feedback itself (no replyId) or on one of its replies.
// One reaction per user per message: setting a new one replaces the old one,
// null removes it. Anyone who may read the thread may react.

import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import {
  assembleEntries,
  errorResponse,
  fail,
  gateViewer,
  isUuid,
  loadReadableThread,
} from "@/lib/cpFeedback";

export const dynamic = "force-dynamic";

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const { id } = await params;

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return fail(422, "Invalid request body.");
  const reaction = body.reaction;
  if (reaction !== "up" && reaction !== "down" && reaction !== null) {
    return fail(422, 'reaction must be "up", "down" or null.');
  }
  const replyProvided = body.replyId !== undefined && body.replyId !== null && body.replyId !== "";
  if (replyProvided && !isUuid(body.replyId)) return fail(422, "replyId is invalid.");
  const replyId: string | null = replyProvided ? body.replyId : null;

  try {
    const thread = await loadReadableThread(v, id);
    if (!thread) return fail(404, "Not found.");

    if (replyId) {
      const rows = await query<{ is_deleted: boolean }>(
        `SELECT (deleted_at IS NOT NULL) AS is_deleted FROM cp_feedback_replies
          WHERE id = $1 AND feedback_id = $2 AND organization_id = $3 LIMIT 1`,
        [replyId, id, v.orgId]
      );
      if (!rows[0]) return fail(404, "Not found.");
      if (rows[0].is_deleted) return fail(409, "You cannot react to a deleted message.");
    } else if (thread.is_deleted) {
      return fail(409, "You cannot react to a deleted message.");
    }

    if (reaction === null) {
      await query(
        replyId
          ? `DELETE FROM cp_feedback_reactions WHERE organization_id = $1 AND user_id = $2 AND reply_id = $3`
          : `DELETE FROM cp_feedback_reactions WHERE organization_id = $1 AND user_id = $2 AND feedback_id = $3`,
        [v.orgId, v.userId, replyId ?? id]
      );
    } else if (replyId) {
      await query(
        `INSERT INTO cp_feedback_reactions (organization_id, reply_id, user_id, reaction)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, reply_id) WHERE reply_id IS NOT NULL
         DO UPDATE SET reaction = EXCLUDED.reaction, created_at = NOW()`,
        [v.orgId, replyId, v.userId, reaction]
      );
    } else {
      await query(
        `INSERT INTO cp_feedback_reactions (organization_id, feedback_id, user_id, reaction)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, feedback_id) WHERE feedback_id IS NOT NULL
         DO UPDATE SET reaction = EXCLUDED.reaction, created_at = NOW()`,
        [v.orgId, id, v.userId, reaction]
      );
    }

    const [entry] = await assembleEntries(v, [thread]);
    return NextResponse.json({ success: true, data: entry });
  } catch (err) {
    return errorResponse(err, "PUT reaction");
  }
}
