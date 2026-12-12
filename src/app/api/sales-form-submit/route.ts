// app/api/sales-form-submit/route.ts
//
// RETIRED (2026-12-08). The Sales Form was replaced by Site Visit & Customer
// Insights; its one canonical writer is lib/siteVisitInsightsDb.saveReport,
// reached through POST /api/leads/[id]/site-visit-reports and
// PUT /api/site-visit-reports/[id].
//
// This route used to write a free-text "📝 Detailed Salesform Submitted" note,
// the legacy walkin_enquiries columns, a site_visits row and the deal-stage
// events. Every one of those hand-offs is now performed by saveReport (the
// legacy columns and note lines are kept for the dashboards, the walk-in queue
// and the deal stage), so keeping this route would only leave a second,
// differently-validated writer. It answers 410 Gone and touches nothing: no
// session lookup, no database access, so it cannot be used to write or probe.
//
// Historical notes written by this route stay in follow_ups and are still
// parsed by the lead tables (see isSalesFormNote / SALES_NOTE_PREFIXES).
import { NextResponse } from "next/server";

const GONE_HEADERS = {
  Deprecation: "true",
  Link: '</api/leads/{id}/site-visit-reports>; rel="successor-version"',
  "Cache-Control": "no-store",
};

const gone = () =>
  NextResponse.json(
    {
      success: false,
      code: "GONE",
      message:
        "The Sales Form has been replaced by Site Visit & Customer Insights. Reload the page and use Site Visit Report on the lead.",
    },
    { status: 410, headers: GONE_HEADERS },
  );

export async function POST() {
  return gone();
}
