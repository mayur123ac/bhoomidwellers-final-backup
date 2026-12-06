// POST /api/cp-feedback/{id}/replies  { comment, quotedReplyId? }
//
// A reply is always tagged to one feedback thread (the swipe-to-reply target),
// which is what carries it back to the right lead and the right Sales Manager.
// `quotedReplyId` is set when a specific earlier reply was swiped; it must be in
// the same thread. Anyone who may read the thread may reply (D3).

import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import {
  assembleEntries,
  errorResponse,
  fail,
  gateViewer,
  isUuid,
  loadReadableThread,
  notifyThread,
  validateComment,
} from "@/lib/cpFeedback";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const { id } = await params;

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return fail(422, "Invalid request body.");
  const comment = validateComment(body.comment);
  if (!comment.ok) return fail(422, comment.message);
  const quotedProvided = body.quotedReplyId !== undefined && body.quotedReplyId !== null && body.quotedReplyId !== "";
  if (quotedProvided && !isUuid(body.quotedReplyId)) return fail(422, "quotedReplyId is invalid.");

  try {
    const thread = await loadReadableThread(v, id);
    if (!thread) return fail(404, "Not found.");
    if (thread.is_deleted) return fail(409, "You cannot reply to deleted feedback.");

    if (quotedProvided) {
      const quoted = await query(
        `SELECT 1 FROM cp_feedback_replies
          WHERE id = $1 AND feedback_id = $2 AND organization_id = $3 LIMIT 1`,
        [body.quotedReplyId, id, v.orgId]
      );
      if (quoted.length === 0) return fail(422, "The tagged message is not in this thread.");
    }

    const inserted = await query<{ id: string }>(
      `INSERT INTO cp_feedback_replies (organization_id, feedback_id, quoted_reply_id, author_user_id, author_role, comment)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [v.orgId, id, quotedProvided ? body.quotedReplyId : null, v.userId, v.role, comment.value]
    );

    const [entry] = await assembleEntries(v, [thread]);

    await notifyThread(v, thread, {
      kind: "cp_feedback_reply",
      messageId: inserted[0].id,
      title: `Reply · Lead #${thread.lead_sr_no ?? thread.lead_id} ${thread.lead_name ?? ""}`.trim(),
      body: `${v.name || "Someone"}: ${comment.value}`,
    });

    return NextResponse.json({ success: true, data: entry }, { status: 201 });
  } catch (err) {
    return errorResponse(err, "POST reply");
  }
}
