// app/api/attendance/checkout/route.ts
//
// POST /api/attendance/checkout
//
// "Done for the Day" — records the employee's self-declared end-of-work time
// by writing logout_time to today's attendance_records row.
//
// IMPORTANT — employee_sessions is intentionally NOT touched here.
// The heartbeat route treats a session row with is_active = false as a forced
// logout signal. Closing the session here would therefore log the user out of
// the CRM, which is not what "Done for the Day" means.
//
// Idempotent: if logout_time is already set, returns the existing value with
// success: true and no DB mutation.
//
// Canonical projection: if the employee has a canonical_employee_id and active
// sharing rules, the checkout is fanned out to projection rows in target orgs
// atomically within the same transaction (Option C lifecycle guarantee).

import { NextResponse } from "next/server";
import { query, transaction } from "@/lib/db";
import { requireRole, getSessionUserId } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { broadcastEvent } from "@/lib/eventBus";
import { broadcastToOrg } from "@/lib/supabase/broadcast";
import {
  getProjectionTargets,
  createCanonicalEvent,
  fanOutCheckout,
  ProjectionTarget,
} from "@/lib/attendanceProjection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  try {
    const auth = await requireRole([
      "admin",
      "site_head", "site head",
      "sales manager", "sales_manager",
      "receptionist",
      "sourcing_manager", "sourcing manager",
      "caller", "telecaller",
      "channel partner manager",
    ]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const userId = getSessionUserId(auth.session);
    if (userId === null) {
      return NextResponse.json(
        { success: false, message: "Cannot determine current user" },
        { status: 400 }
      );
    }

    const orgId = await getOrganizationId();

    // Find today's attendance record (first punch, same IST-day logic as mark/status/remark).
    const rows = await query<{
      id: number;
      login_time: string;
      logout_time: string | null;
      working_track: number | null;
    }>(
      `SELECT id, login_time, logout_time, working_track
         FROM attendance_records
        WHERE employee_id      = $1
          AND organization_id  = $2
          AND DATE(login_time AT TIME ZONE 'Asia/Kolkata')
              = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date
          AND (is_projection IS NOT TRUE)
        ORDER BY id ASC
        LIMIT 1`,
      [userId, orgId]
    );

    if (rows.length === 0) {
      return NextResponse.json(
        { success: false, message: "No attendance record found for today. Please mark attendance first." },
        { status: 404 }
      );
    }

    const record = rows[0];

    if (record.logout_time) {
      return NextResponse.json({
        success: true,
        message: "Already checked out for today.",
        logoutTime: record.logout_time,
        workingTrack: record.working_track ?? null,
        alreadyCompleted: true,
      });
    }

    // Fetch canonical identity and projection targets BEFORE the transaction
    // (read-only; targets don't change mid-transaction).
    let canonicalId: string | null = null;
    let projTargets: ProjectionTarget[] = [];

    const canonicalRows = await query<{ canonical_employee_id: string | null }>(`
      SELECT canonical_employee_id FROM users WHERE id = $1 AND organization_id = $2
    `, [userId, orgId]);
    canonicalId = canonicalRows[0]?.canonical_employee_id ?? null;

    if (canonicalId) {
      projTargets = await getProjectionTargets(canonicalId, orgId);
    }

    let logoutTime: string = new Date().toISOString();
    let workingTrack: number | null = null;

    await transaction(async (client) => {
      // Complete the active attendance period (if one exists).
      await client.query(
        `UPDATE attendance_periods
            SET completed_at     = CURRENT_TIMESTAMP,
                duration_seconds = EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - started_at))::integer,
                updated_at       = CURRENT_TIMESTAMP
          WHERE attendance_id = $1 AND completed_at IS NULL`,
        [record.id]
      );

      // Write logout_time and working_track on the source record.
      // working_track = gross span (logout - submitted_at); net hours are in periods.
      const updated = await client.query<{ logout_time: string; working_track: number }>(
        `UPDATE attendance_records
            SET logout_time        = CURRENT_TIMESTAMP,
                working_track      = EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - (submitted_at AT TIME ZONE 'UTC')))::integer,
                completion_source  = 'manual'
          WHERE id = $1 AND organization_id = $2
          RETURNING logout_time, working_track`,
        [record.id, orgId]
      );

      logoutTime = updated.rows[0]?.logout_time ?? new Date().toISOString();
      workingTrack = updated.rows[0]?.working_track ?? null;

      // Write canonical event and fan-out to projections inside the same transaction.
      if (canonicalId && projTargets.length > 0) {
        const attendanceDate = new Date(record.login_time).toISOString().slice(0, 10);
        const eventId = await createCanonicalEvent(
          client,
          "ATTENDANCE_CHECKED_OUT",
          canonicalId,
          attendanceDate,
          orgId,
          userId,
          {
            loginTime: record.login_time,
            logoutTime,
            workingSeconds: workingTrack ?? undefined,
          }
        );

        // Link source record to the canonical event
        await client.query(
          `UPDATE attendance_records SET canonical_event_id = $1 WHERE id = $2`,
          [eventId, record.id]
        );

        await fanOutCheckout(
          client,
          projTargets,
          record.login_time,
          logoutTime,
          workingTrack ?? 0
        );
      }
    });

    broadcastEvent(orgId, { type: "ATTENDANCE_SYNC", userId }, ["admin", "site_head"]);
    broadcastToOrg(orgId, "activity.attendance_sync", { type: "ATTENDANCE_SYNC", userId });

    return NextResponse.json({
      success: true,
      message: "Checked out successfully.",
      logoutTime: logoutTime!,
      workingTrack,
      alreadyCompleted: false,
    });
  } catch (err) {
    console.error("POST /api/attendance/checkout error:", err);
    return NextResponse.json(
      { success: false, message: "Internal Server Error" },
      { status: 500 }
    );
  }
}
