import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { getServerSession } from "@/lib/serverAuth";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getServerSession();
  if (!session?.role) {
    return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });
  }

  const userId = session._id ?? (session as any).id;
  if (!userId) {
    return NextResponse.json({ success: false }, { status: 401 });
  }

  try {
    const orgId = await getOrganizationId();
    const rows = await query(
      `SELECT cp.id AS cp_id,
              cp.name AS cp_name,
              cp.assigned_sourcing_manager_id,
              sm.name AS new_sm_name,
              cp.assigned_sourcing_manager_at,
              cp.assigned_sourcing_manager_by AS assigned_by
         FROM channel_partners cp
         LEFT JOIN users sm
           ON sm.id = cp.assigned_sourcing_manager_id
          AND sm.organization_id = cp.organization_id
        WHERE cp.organization_id = $1
          AND cp.assigned_sourcing_manager_id = $2
          AND cp.assigned_sourcing_manager_at > NOW() - INTERVAL '60 seconds'
        ORDER BY cp.assigned_sourcing_manager_at DESC
        LIMIT 10`,
      [orgId, userId]
    );

    return NextResponse.json({ success: true, data: rows });
  } catch (err: any) {
    console.error("[GET /api/channel-partners/recent-reassignments]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}
