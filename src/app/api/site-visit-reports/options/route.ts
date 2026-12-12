// GET /api/site-visit-reports/options — dropdown data for the form in one round trip:
// projects, inventory units (wing / flat), and employees for "Supervisor present".
import { NextResponse } from "next/server";
import { getOptions } from "@/lib/siteVisitInsightsDb";
import { viewerFromSession, svErrorResponse } from "@/lib/siteVisitInsightsHttp";

export async function GET() {
  const who = await viewerFromSession();
  if (!who.ok) return who.res;
  try {
    return NextResponse.json({ success: true, data: await getOptions(who.v) });
  } catch (err) {
    return svErrorResponse(err, "GET site-visit-reports/options");
  }
}
