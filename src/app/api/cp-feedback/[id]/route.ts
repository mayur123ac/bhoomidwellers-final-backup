// /api/cp-feedback/{id}
//
//   GET     — one thread (feedback + replies + reactions)
//   PATCH   { comment } — the author edits their feedback (D5)
//   DELETE  — the author (or Admin) deletes it; soft delete, the thread stays
//
// Anything the viewer may not read answers 404 — never 403 — so this route
// cannot be used to probe which feedback ids exist.

import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import {
  assembleEntries,
  errorResponse,
  fail,
  gateViewer,
  loadReadableThread,
  validateComment,
} from "@/lib/cpFeedback";
import { deleteFeedback } from "@/lib/cpFeedbackSync";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const { id } = await params;
  try {
    const thread = await loadReadableThread(v, id);
    if (!thread) return fail(404, "Not found.");
    const [entry] = await assembleEntries(v, [thread]);
    return NextResponse.json({ success: true, data: entry });
  } catch (err) {
    return errorResponse(err, "GET one");
  }
}

export async function PATCH(req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const { id } = await params;

  const body = await req.json().catch(() => null);
  const comment = validateComment(body?.comment);
  if (!comment.ok) return fail(422, comment.message);

  try {
    const thread = await loadReadableThread(v, id);
    if (!thread) return fail(404, "Not found.");
    if (Number(thread.author_user_id) !== v.userId) return fail(403, "You can only edit your own feedback.");
    if (thread.is_deleted) return fail(409, "This feedback was deleted.");
    if (thread.site_visit_report_id) return fail(409, "A Site Visit Report message cannot be edited.");

    await query(
      `UPDATE cp_feedback SET comment = $1, edited_at = NOW()
        WHERE id = $2 AND organization_id = $3 AND author_user_id = $4 AND deleted_at IS NULL`,
      [comment.value, id, v.orgId, v.userId]
    );

    const fresh = await loadReadableThread(v, id);
    const [entry] = await assembleEntries(v, fresh ? [fresh] : []);
    return NextResponse.json({ success: true, data: entry });
  } catch (err) {
    return errorResponse(err, "PATCH");
  }
}

export async function DELETE(_req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const { id } = await params;
  try {
    const r = await deleteFeedback(g.viewer, id, null);
    if (!r.ok) return fail(r.status, r.message);
    return NextResponse.json({ success: true, data: r.data });
  } catch (err) {
    return errorResponse(err, "DELETE");
  }
}
