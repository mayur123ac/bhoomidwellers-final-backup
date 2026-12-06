// /api/channel-partners/{id}/feedback — CP Feedback for one Channel Partner.
//
//   GET     [?since=<cursor>] [?cursor=<page>&limit=]   initial load, delta, older page
//   POST    { leadId, comment }                          new feedback on one of this CP's leads
//   DELETE  ?feedbackId=<uuid>  (or body { feedbackId }) soft delete: author or Admin
//
// Same sync contract as /api/channel-partners/{id}/chat (cursor = server clock,
// 5-second overlap, fingerprint → full reload), but its own data: CP Feedback is
// never mixed with chat messages, follow-ups or visit notes.
//
// Every request is gated by role and resolved against the session's
// organization. The CP in the URL is checked against that organization and the
// viewer's access before anything is read or written; a CP the viewer cannot
// see is a 404.

import { NextRequest, NextResponse } from "next/server";
import { errorResponse, fail, gateViewer, isUuid, parsePositiveInt, validateComment } from "@/lib/cpFeedback";
import { checkScope, createFeedback, deleteFeedback, handleFeedbackGet } from "@/lib/cpFeedbackSync";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

async function cpIdFrom(params: Ctx["params"]) {
  const { id } = await params;
  return parsePositiveInt(id);
}

export async function GET(req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const cpId = await cpIdFrom(params);
  if (!cpId) return fail(400, "Invalid partner id.");
  return handleFeedbackGet(g.viewer, { cpId }, req.nextUrl.searchParams);
}

export async function POST(req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const cpId = await cpIdFrom(params);
  if (!cpId) return fail(400, "Invalid partner id.");

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return fail(422, "Invalid request body.");
  const leadId = parsePositiveInt(body.leadId);
  if (!leadId) return fail(422, "leadId must be a positive integer.");
  const comment = validateComment(body.comment ?? body.message);
  if (!comment.ok) return fail(422, comment.message);

  try {
    const access = await checkScope(v, { cpId });
    if (!access.ok) return fail(access.status, access.message);
    const r = await createFeedback(v, leadId, cpId, comment.value);
    if (!r.ok) return fail(r.status, r.message);
    return NextResponse.json({ success: true, data: r.data }, { status: 201 });
  } catch (err) {
    return errorResponse(err, "POST cp-scoped");
  }
}

export async function DELETE(req: NextRequest, { params }: Ctx) {
  const g = await gateViewer();
  if (!g.ok) return g.response;
  const v = g.viewer;
  const cpId = await cpIdFrom(params);
  if (!cpId) return fail(400, "Invalid partner id.");

  let feedbackId: unknown = req.nextUrl.searchParams.get("feedbackId");
  if (!feedbackId) feedbackId = (await req.json().catch(() => null))?.feedbackId;
  if (!isUuid(feedbackId)) return fail(422, "feedbackId is required.");

  try {
    const access = await checkScope(v, { cpId });
    if (!access.ok) return fail(access.status, access.message);
    const r = await deleteFeedback(v, feedbackId, cpId);
    if (!r.ok) return fail(r.status, r.message);
    return NextResponse.json({ success: true, data: r.data });
  } catch (err) {
    return errorResponse(err, "DELETE cp-scoped");
  }
}
