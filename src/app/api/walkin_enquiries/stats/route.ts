import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { requireSession } from "@/lib/serverAuth";
import { normalizeRole } from "@/lib/cpRbac";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const gate = await requireSession();
    if (!gate.ok) return gate.response;

    if (normalizeRole(gate.session.role) === "sourcing manager") {
      return NextResponse.json(
        {
          success: false,
          message:
            "Sourcing Managers cannot list all leads. Use /api/cp-enquiries for your assigned channel partners.",
        },
        { status: 403 }
      );
    }

    const orgId = await getOrganizationId();

    const rows = await query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (
           WHERE created_at >= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
         )::int AS today,
         COUNT(*) FILTER (
           WHERE created_at >= date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata')
         )::int AS "thisMonth",
         COUNT(*) FILTER (
           WHERE lead_classification = 'RETURNING_LEAD'
         )::int AS returning
       FROM walkin_enquiries
       WHERE organization_id = $1`,
      [orgId]
    );

    const row = rows[0];

    return NextResponse.json({
      success: true,
      stats: {
        total: row.total,
        today: row.today,
        thisMonth: row.thisMonth,
        returning: row.returning,
      },
    });
  } catch (err) {
    console.error("[walkin_enquiries/stats] Error:", err);
    return NextResponse.json({ success: false }, { status: 500 });
  }
}
