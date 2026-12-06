// /api/cp-feedback/{id}/replies/{replyId}
//
//   PATCH  { comment } — the author edits their reply (D5)
//   DELETE             — the author (or Admin) deletes it; soft delete
//
// The reply must belong to the thread in the URL, and the thread must be
// readable by the viewer; otherwise 404.

import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import {
  assembleEntries,
  errorResponse,
  fail,
  gateViewer,
  isUuid,
  loadReadableThread,
  validateComment,
  type FeedbackViewer,
} from "@/lib/cpFeedback";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; replyId: string }> };

async function loadReply(v: FeedbackViewer, feedbackId: string, replyId: string) {
  if (!isUuid(replyId)) return null;
  const rows = await query<{ id: string; author_user_id: number; is_deleted: boolean }>(
    `SELECT id, author_user_id, (deleted_at IS NOT NULL) AS is_deleted
       FROM cp_feedback_replies
      WHERE id = $1 AND feedback_id = $2 AND organization_id = $3
      LIMIT 1`,
    [replyId, feedbackId, v.orgId]
  );
  return rows[0] ?? null;
}

export async function PATCH(req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const { id, replyId } = await params;

  const body = await req.json().catch(() => null);
  const comment = validateComment(body?.comment);
  if (!comment.ok) return fail(422, comment.message);

  try {
    const thread = await loadReadableThread(v, id);
    if (!thread) return fail(404, "Not found.");
    const reply = await loadReply(v, id, replyId);
    if (!reply) return fail(404, "Not found.");
    if (Number(reply.author_user_id) !== v.userId) return fail(403, "You can only edit your own reply.");
    if (reply.is_deleted) return fail(409, "This reply was deleted.");

    await query(
      `UPDATE cp_feedback_replies SET comment = $1, edited_at = NOW()
        WHERE id = $2 AND organization_id = $3 AND author_user_id = $4 AND deleted_at IS NULL`,
      [comment.value, replyId, v.orgId, v.userId]
    );

    const [entry] = await assembleEntries(v, [thread]);
    return NextResponse.json({ success: true, data: entry });
  } catch (err) {
    return errorResponse(err, "PATCH reply");
  }
}

export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const { id, replyId } = await params;

  try {
    const thread = await loadReadableThread(v, id);
    if (!thread) return fail(404, "Not found.");
    const reply = await loadReply(v, id, replyId);
    if (!reply) return fail(404, "Not found.");
    const mine = Number(reply.author_user_id) === v.userId;
    if (!mine && v.role !== "admin") return fail(403, "You can only delete your own reply.");
    if (reply.is_deleted) return fail(409, "This reply was already deleted.");

    await query(
      `UPDATE cp_feedback_replies SET deleted_at = NOW(), deleted_by = $1
        WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
      [v.userId, replyId, v.orgId]
    );

    const [entry] = await assembleEntries(v, [thread]);
    return NextResponse.json({ success: true, data: entry });
  } catch (err) {
    return errorResponse(err, "DELETE reply");
  }
}
