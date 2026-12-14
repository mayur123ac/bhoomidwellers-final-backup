import { NextRequest, NextResponse } from "next/server";
import { query, transaction } from "@/lib/db";
import { requireRole, getSessionUserId } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { broadcastEvent } from "@/lib/eventBus";
import { broadcastToOrg } from "@/lib/supabase/broadcast";
import { fanOutMark, createCanonicalEvent } from "@/lib/attendanceProjection";

export async function POST(req: NextRequest) {
    try {
        // Matches /api/attendance/status's allow-list: any role that can see its
        // own attendance state must also be able to punch in from the header
        // control, not just the four that historically had a My Attendance page.
        const auth = await requireRole(["admin", "site_head", "site head", "sales manager", "sales_manager", "receptionist", "sourcing_manager", "sourcing manager", "caller", "telecaller", "channel partner manager"]);
        if (!auth.isAuthorized) {
            return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
        }

        const sessionUserId = getSessionUserId(auth.session);
        if (sessionUserId === null) {
            return NextResponse.json({ success: false, message: "Cannot determine current user" }, { status: 400 });
        }

        const { session_id } = await req.json();

        // Always bind the record to the authenticated user. The employee_id written
        // here must match the one /api/attendance/status reads back, otherwise the
        // header badge can never see the record.
        const targetUserId = sessionUserId;
        const orgId = await getOrganizationId();

        // Find the active session for the user
        let sessionIdToUse = session_id;
        let loginTime: Date | null = null;

        if (!sessionIdToUse) {
            // Look for the most recent session TODAY (IST), regardless of
            // is_active.  Sessions expire after 5 minutes without a heartbeat,
            // but the employee is still authenticated (cookie valid 7 days) and
            // still working — blocking attendance because a heartbeat was late
            // is a false negative.  Restricting to today's IST date prevents a
            // stale multi-day-old session from being used.
            const todaySession = await query(`
                SELECT id, session_start
                FROM employee_sessions
                WHERE user_id = $1 AND organization_id = $2
                  AND DATE(session_start AT TIME ZONE 'Asia/Kolkata') = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date
                ORDER BY session_start DESC LIMIT 1
            `, [targetUserId, orgId]);

            if (todaySession.length === 0) {
                return NextResponse.json({ success: false, message: "No session found for today. Please log in again to mark attendance." }, { status: 404 });
            }
            sessionIdToUse = todaySession[0].id;
            loginTime = todaySession[0].session_start;
        }

        // Check if attendance already exists today (IST), computed DB-side so it does
        // not depend on the app server's clock/timezone. login_time is a genuine
        // `timestamptz` in production, so converting it with `AT TIME ZONE
        // 'Asia/Kolkata'` first (to a naive IST wall-clock value) before taking
        // DATE() is correct regardless of the DB session's own timezone (UTC on
        // Neon) — comparing the bare column instead would silently use the
        // session's zone and misdate logins near the IST day boundary.
        //
        // `ORDER BY id ASC` — not DESC — is what makes a punch sticky: some
        // employees already have more than one attendance_records row for the
        // same IST day in production (from sessions created before this check
        // existed, or edge cases it still doesn't fully close). Picking DESC
        // would surface whichever row happens to be newest and let a later
        // punch silently override the header's "marked at" time; ASC always
        // anchors the header to the employee's actual first punch of the day,
        // exactly like a logout/re-login must never move it.
        const existing = await query(`
            SELECT id, attendance_status, login_time, submitted_at AT TIME ZONE 'UTC' AS submitted_at FROM attendance_records
            WHERE employee_id = $1 AND organization_id = $2
              AND DATE(login_time AT TIME ZONE 'Asia/Kolkata') = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date
            ORDER BY id ASC
            LIMIT 1
        `, [targetUserId, orgId]);

        if (existing.length > 0) {
            return NextResponse.json({
                success: true,
                message: "Attendance already marked for today",
                employeeId: targetUserId,
                status: existing[0].attendance_status,
                timeIn: existing[0].submitted_at,
                markedAt: existing[0].submitted_at,
            }, { status: 200 });
        }

        // login_time is `timestamptz`, so this just stores the real instant —
        // either the active session's session_start, or (COALESCE) the moment
        // this INSERT runs, computed DB-side. No wall-clock conversion needed:
        // a timestamptz carries its own offset, so it reads back correctly
        // regardless of which timezone the Node process or DB session use.
        const result = await query(`
            INSERT INTO attendance_records (organization_id, employee_id, login_session_id, attendance_status, login_time)
            VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, CURRENT_TIMESTAMP))
            RETURNING id, attendance_status, login_time, submitted_at AT TIME ZONE 'UTC' AS submitted_at
        `, [orgId, targetUserId, sessionIdToUse, 'Present', loginTime]);

        if (result.length === 0) {
            // Already marked — return success anyway so frontend updates gracefully
            return NextResponse.json({
                success: true,
                message: "Attendance already marked for this session",
                employeeId: targetUserId,
                status: 'Present',
                timeIn: null,
            }, { status: 200 });
        }

        // Create the first attendance period.
        // started_at = submitted_at reinterpreted as UTC TIMESTAMPTZ.
        // ON CONFLICT guards against duplicate period if this INSERT races or retries.
        try {
            await query(`
                INSERT INTO attendance_periods (attendance_id, organization_id, employee_id, period_number, started_at)
                SELECT $1, $2, $3, 1, submitted_at AT TIME ZONE 'UTC'
                FROM attendance_records WHERE id = $1
                ON CONFLICT (attendance_id, period_number) DO NOTHING
            `, [result[0].id, orgId, targetUserId]);
        } catch (periodErr) {
            // Period creation failure is non-fatal: the attendance record is
            // already written. Log and continue — the remark flow degrades
            // gracefully (status route falls back to span-based calculation).
            console.error("attendance_periods INSERT failed (non-fatal):", periodErr);
        }

        // Push the punch to Admin/Site Head immediately — without this, their
        // Live Activity tracker only picks up the new login_time/attendance_status
        // on their next manual refresh, since heartbeats don't carry these fields.
        broadcastEvent(orgId, { type: "ATTENDANCE_SYNC", userId: targetUserId }, ["admin", "site_head"]);
        broadcastToOrg(orgId, "activity.attendance_sync", { type: "ATTENDANCE_SYNC", userId: targetUserId });

        // Best-effort canonical event + projection fan-out.
        // Runs after the source record commits, inside its own try/catch.
        // A projection failure does not fail the mark — the reconciliation cron
        // will back-fill missing projections.
        try {
            const canonicalRows = await query<{ canonical_employee_id: string | null }>(`
                SELECT canonical_employee_id FROM users WHERE id = $1 AND organization_id = $2
            `, [targetUserId, orgId]);
            const canonicalId = canonicalRows[0]?.canonical_employee_id ?? null;

            if (canonicalId) {
                const attendanceDate = result[0].login_time
                    ? new Date(result[0].login_time).toISOString().slice(0, 10)
                    : new Date().toISOString().slice(0, 10);

                let eventId: string | null = null;
                try {
                    await transaction(async (client) => {
                        eventId = await createCanonicalEvent(
                            client,
                            "ATTENDANCE_MARKED",
                            canonicalId,
                            attendanceDate,
                            orgId,
                            targetUserId,
                            { loginTime: result[0].login_time ?? null }
                        );
                        // Link the source record to the canonical event
                        await client.query(`
                            UPDATE attendance_records SET canonical_event_id = $1 WHERE id = $2
                        `, [eventId, result[0].id]);
                    });
                } catch (evErr) {
                    console.error("[attendance/mark] canonical event write failed:", evErr);
                }

                if (eventId) {
                    const sourceLoginTime = (result[0] as any).login_time ?? new Date().toISOString();
                    await fanOutMark(canonicalId, orgId, sourceLoginTime, eventId);
                }
            }
        } catch (projErr) {
            console.error("[attendance/mark] projection fan-out failed (non-fatal):", projErr);
        }

        return NextResponse.json({
            success: true,
            employeeId: targetUserId,
            status: result[0].attendance_status,
            timeIn: result[0].submitted_at,
            markedAt: result[0].submitted_at,
            data: result[0],
        });
    } catch (err: any) {
        console.error("Mark Attendance Error:", err);
        return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
    }
}
