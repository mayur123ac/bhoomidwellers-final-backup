import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { requireSession, getSessionUserId } from "@/lib/serverAuth";
import { normalizeRole } from "@/lib/cpRbac";
import { ownedLeadSql } from "@/lib/leadAuth";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const gate = await requireSession();
    if (!gate.ok) return gate.response;

    const role = normalizeRole(gate.session.role);

    if (role === "sourcing manager") {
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

    // Fix 5: receptionists see stats only for their own leads, mirroring the
    // myReception=1 predicate on the main listing endpoint. Identity comes from
    // the signed session cookie — never from the request.
    const isReceptionist = role === "receptionist";
    const params: any[] = [orgId];
    let ownershipClause = "";

    if (isReceptionist) {
      const sessionUserId = getSessionUserId(gate.session);
      const sessionName = String(gate.session.name ?? "").trim().toLowerCase();
      if (sessionUserId != null) {
        params.push(sessionUserId);
        params.push(sessionName);
        ownershipClause = ` AND ${ownedLeadSql("w", `$${params.length - 1}`, `$${params.length}`)}`;
      }
    }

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
       FROM walkin_enquiries w
       WHERE w.organization_id = $1${ownershipClause}`,
      params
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
