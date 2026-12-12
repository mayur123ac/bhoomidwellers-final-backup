// GET  /api/leads/[id]/site-visit-reports — the lead's visit reports (+ the caller's drafts)
// POST /api/leads/[id]/site-visit-reports — create a report: { report, action: "draft" | "submit" }
//
// Replaces POST /api/sales-form-submit, which is retired (410 Gone).
import { NextRequest, NextResponse } from "next/server";
import { normalizeReport } from "@/lib/siteVisitInsights";
import { normalizeEnquiryCorrections } from "@/lib/enquiryDetails";
import { getLeadReports, saveReport } from "@/lib/siteVisitInsightsDb";
import { viewerFromSession, positiveId, svErrorResponse } from "@/lib/siteVisitInsightsHttp";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const who = await viewerFromSession();
  if (!who.ok) return who.res;
  const leadId = positiveId((await params).id);
  if (!leadId) return NextResponse.json({ success: false, message: "Invalid lead id." }, { status: 400 });
  try {
    return NextResponse.json({ success: true, data: await getLeadReports(who.v, leadId) });
  } catch (err) {
    return svErrorResponse(err, "GET site-visit-reports");
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const who = await viewerFromSession();
  if (!who.ok) return who.res;
  const leadId = positiveId((await params).id);
  if (!leadId) return NextResponse.json({ success: false, message: "Invalid lead id." }, { status: 400 });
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
    const data = await saveReport({ v: who.v, leadId, input: parsed.value, action, enquiry: enquiry.value });
    return NextResponse.json({ success: true, data }, { status: 201 });
  } catch (err) {
    return svErrorResponse(err, "POST site-visit-reports");
  }
}
