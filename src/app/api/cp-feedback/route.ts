// /api/cp-feedback
//
//   GET  ?cpId=42 | ?leadId=795  [&since=…] [&cursor=…&limit=20]
//   POST { leadId, cpId?, comment }   — start a feedback thread
//
// Lead-linked feedback about a Channel Partner. The CP-scoped twin used by CP
// Chat is /api/channel-partners/{id}/feedback; both delegate to
// lib/cpFeedbackSync so they cannot drift. Organization, author and role come
// from the session; the CP is derived from the lead.

import { NextResponse } from "next/server";
import { errorResponse, fail, gateViewer, parsePositiveInt, validateComment } from "@/lib/cpFeedback";
import { createFeedback, handleFeedbackGet } from "@/lib/cpFeedbackSync";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const g = await gateViewer();
  if (!g.ok) return g.response;

  const sp = new URL(req.url).searchParams;
  const hasCp = sp.has("cpId");
  const hasLead = sp.has("leadId");
  if (hasCp === hasLead) return fail(422, "Provide exactly one of cpId or leadId.");
  const cpId = hasCp ? parsePositiveInt(sp.get("cpId")) : null;
  const leadId = hasLead ? parsePositiveInt(sp.get("leadId")) : null;
  if (hasCp && !cpId) return fail(422, "cpId must be a positive integer.");
  if (hasLead && !leadId) return fail(422, "leadId must be a positive integer.");

  return handleFeedbackGet(g.viewer, cpId ? { cpId } : { leadId: leadId as number }, sp);
}

export async function POST(req: Request) {
  const g = await gateViewer();
  if (!g.ok) return g.response;

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return fail(422, "Invalid request body.");
  const leadId = parsePositiveInt(body.leadId);
  if (!leadId) return fail(422, "leadId must be a positive integer.");
  const cpProvided = body.cpId !== undefined && body.cpId !== null && body.cpId !== "";
  const cpId = cpProvided ? parsePositiveInt(body.cpId) : null;
  if (cpProvided && !cpId) return fail(422, "cpId must be a positive integer.");
  const comment = validateComment(body.comment);
  if (!comment.ok) return fail(422, comment.message);

  try {
    const expectSm = parsePositiveInt(body.expectSourcingManagerId);
    const r = await createFeedback(g.viewer, leadId, cpId, comment.value, expectSm);
    if (!r.ok) return fail(r.status, r.message);
    return NextResponse.json({ success: true, data: r.data }, { status: 201 });
  } catch (err) {
    return errorResponse(err, "POST");
  }
}
