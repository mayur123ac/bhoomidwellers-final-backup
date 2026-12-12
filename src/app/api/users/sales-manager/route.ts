// app/api/users/sales-manager/route.ts
//
// Returns active Sales Managers for the current organization. Same response
// shape as /api/users/sourcing-manager so SearchableSelect works identically.
import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireSession } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { expireStaleSessionsThrottled } from "@/lib/sessionCleanup";
import { salesManagerAvailabilitySql } from "@/lib/salesManagerAvailability";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const gate = await requireSession();
    if (!gate.ok) return gate.response;

    const orgId = await getOrganizationId();

    // Expire stale sessions (throttled + sargable, shared with /attendance/live).
    // Runs before the SELECT so the presence subquery reads up-to-date state.
    await expireStaleSessionsThrottled(orgId);

    const managers = await query(
      `SELECT u.id, u.name, u.username, u.email,
              u.whatsapp_number AS phone, u.whatsapp_number,
              u.sales_form_exception,
              CASE
                WHEN EXISTS (
                  SELECT 1 FROM employee_sessions es
                   WHERE es.user_id = u.id
                     AND es.organization_id = $1
                     AND es.is_active = true
                ) THEN 'ONLINE'
                ELSE 'OFFLINE'
              END AS presence,
              -- Busy/Available is temporarily disabled for Sales Managers: this is
              -- NULL ("not tracked") while the switch in salesManagerAvailability.ts
              -- is off. The legacy CASE expression lives there for restoration.
              ${salesManagerAvailabilitySql()} AS "assignmentAvailability"
         FROM users u
        WHERE REPLACE(LOWER(TRIM(u.role)), '_', ' ') IN ('sales manager', 'senior sales manager')
          AND u.is_active = true
          AND u.organization_id = $1
        ORDER BY
          CASE WHEN EXISTS (
            SELECT 1 FROM employee_sessions es
             WHERE es.user_id = u.id
               AND es.organization_id = $1
               AND es.is_active = true
          ) THEN 0 ELSE 1 END,
          u.name ASC`,
        [orgId]
    );

    return NextResponse.json({ success: true, data: managers }, { status: 200 });
  } catch (error: any) {
    console.error("GET /api/users/sales-manager error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to fetch sales managers", data: [] },
      { status: 500 }
    );
  }
}
