// app/api/attendance/remark/route.ts
//
// POST /api/attendance/remark
//
// "Remark Attendance" — starts a new work period for today after a previous
// checkout. Creates a new attendance_periods row and clears logout_time on
// the daily attendance_records anchor so the badge transitions back to ACTIVE.
//
// Preconditions:
//   1. Attendance already marked today (attendance_records row exists)
//   2. Day is completed (logout_time IS NOT NULL)
//   3. No active period exists (the partial UNIQUE index enforces this)
//
// Canonical projection: if the employee has a canonical_employee_id and active
// sharing rules, the remark is fanned out to projection rows in target orgs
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
  fanOutRemark,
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

    // Find today's source attendance record (first punch, not a projection).
    const rows = await query<{
      id: number;
      login_time: string;
      logout_time: string | null;
    }>(
      `SELECT id, login_time, logout_time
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
        { success: false, message: "No attendance record for today. Mark attendance first." },
        { status: 404 }
      );
    }

    const record = rows[0];

    if (!record.logout_time) {
      return NextResponse.json(
        { success: false, message: "Day is still active. Complete the current period first." },
        { status: 409 }
      );
    }

    // Fetch canonical identity and projection targets BEFORE the transaction.
    let canonicalId: string | null = null;
    let projTargets: ProjectionTarget[] = [];

    const canonicalRows = await query<{ canonical_employee_id: string | null }>(`
      SELECT canonical_employee_id FROM users WHERE id = $1 AND organization_id = $2
    `, [userId, orgId]);
    canonicalId = canonicalRows[0]?.canonical_employee_id ?? null;

    if (canonicalId) {
      projTargets = await getProjectionTargets(canonicalId, orgId);
    }

    let periodNumber: number;
    let startedAt: string;

    await transaction(async (client) => {
      // Get the next period number for the source record.
      const nextNumRes = await client.query<{ n: number }>(`
        SELECT COALESCE(MAX(period_number), 0) + 1 AS n
        FROM attendance_periods
        WHERE attendance_id = $1
      `, [record.id]);
      const n = nextNumRes.rows[0].n;

      // Insert new period for the source record.
      // The partial UNIQUE index on (attendance_id) WHERE completed_at IS NULL
      // rejects this if an active period already exists.
      const newPeriodRes = await client.query<{ period_number: number; started_at: string }>(`
        INSERT INTO attendance_periods
          (attendance_id, organization_id, employee_id, period_number, started_at)
        VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
        RETURNING period_number,
          TO_CHAR(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS started_at
      `, [record.id, orgId, userId, n]);

      if (newPeriodRes.rows.length === 0) {
        throw new Error("Failed to create new period.");
      }

      periodNumber = newPeriodRes.rows[0].period_number;
      startedAt = newPeriodRes.rows[0].started_at;

      // Clear logout on the source record.
      await client.query(`
        UPDATE attendance_records
        SET logout_time = NULL, working_track = NULL
        WHERE id = $1 AND organization_id = $2
      `, [record.id, orgId]);

      // Write canonical event and fan-out to projections inside the same transaction.
      if (canonicalId && projTargets.length > 0) {
        const attendanceDate = new Date(record.login_time).toISOString().slice(0, 10);
        const eventId = await createCanonicalEvent(
          client,
          "ATTENDANCE_RESUMED",
          canonicalId,
          attendanceDate,
          orgId,
          userId,
          { loginTime: record.login_time }
        );

        // Link source record to the canonical event (most recent event wins)
        await client.query(
          `UPDATE attendance_records SET canonical_event_id = $1 WHERE id = $2`,
          [eventId, record.id]
        );

        await fanOutRemark(
          client,
          projTargets,
          record.login_time,
          startedAt
        );
      }
    });

    broadcastEvent(orgId, { type: "ATTENDANCE_SYNC", userId }, ["admin", "site_head"]);
    broadcastToOrg(orgId, "activity.attendance_sync", { type: "ATTENDANCE_SYNC", userId });

    return NextResponse.json({
      success: true,
      message: `Period ${periodNumber!} started.`,
      periodNumber: periodNumber!,
      startedAt: startedAt!,
    });
  } catch (err: unknown) {
    // The partial UNIQUE index violation means an active period already exists
    const pgErr = err as { code?: string; constraint?: string };
    if (pgErr?.code === "23505" && pgErr?.constraint?.includes("one_active")) {
      return NextResponse.json(
        { success: false, message: "An active period already exists." },
        { status: 409 }
      );
    }
    console.error("POST /api/attendance/remark error:", err);
    return NextResponse.json(
      { success: false, message: "Internal Server Error" },
      { status: 500 }
    );
  }
}
