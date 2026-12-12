// PUT    /api/site-visit-reports/[id] — update: { report, action, expectedUpdatedAt }
// DELETE /api/site-visit-reports/[id] — discard the caller's own draft (submitted reports are history)
import { NextRequest, NextResponse } from "next/server";
import { normalizeReport } from "@/lib/siteVisitInsights";
import { normalizeEnquiryCorrections } from "@/lib/enquiryDetails";
import { saveReport, deleteDraft, leadIdOfReport } from "@/lib/siteVisitInsightsDb";
import { viewerFromSession, positiveId, svErrorResponse } from "@/lib/siteVisitInsightsHttp";

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const who = await viewerFromSession();
  if (!who.ok) return who.res;
  const reportId = positiveId((await params).id);
  if (!reportId) return NextResponse.json({ success: false, message: "Invalid report id." }, { status: 400 });
  try {
    const body = await req.json().catch(() => null);
    const action = body?.action === "submit" ? "submit" : body?.action === "draft" ? "draft" : null;
    if (!action) return NextResponse.json({ success: false, message: 'action must be "draft" or "submit".' }, { status: 400 });
    const parsed = normalizeReport(body?.report, action);
    // Walk-in enquiry corrections ride along with the report and are applied in its transaction.
    const enquiry = normalizeEnquiryCorrections(body?.enquiry?.corrections);
    if (!parsed.ok || !enquiry.ok) {
      const errors = { ...(parsed.ok ? {} : parsed.errors), ...(enquiry.ok ? {} : enquiry.errors) };
      return NextResponse.json({ success: false, message: "Please check the highlighted fields.", code: "VALIDATION", errors }, { status: 400 });
    }
    // The lead comes from the stored report, never from the request.
    const leadId = await leadIdOfReport(who.v, reportId);
    const data = await saveReport({
      v: who.v, leadId, reportId, input: parsed.value, action, enquiry: enquiry.value,
      expectedUpdatedAt: typeof body?.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : null,
    });
    return NextResponse.json({ success: true, data });
  } catch (err) {
    return svErrorResponse(err, "PUT site-visit-reports/[id]");
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const who = await viewerFromSession();
  if (!who.ok) return who.res;
  const reportId = positiveId((await params).id);
  if (!reportId) return NextResponse.json({ success: false, message: "Invalid report id." }, { status: 400 });
  try {
    return NextResponse.json({ success: true, data: await deleteDraft(who.v, reportId) });
  } catch (err) {
    return svErrorResponse(err, "DELETE site-visit-reports/[id]");
  }
}
