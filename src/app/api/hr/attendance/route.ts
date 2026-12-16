import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireHR } from "@/lib/serverAuth";

export const dynamic = "force-dynamic";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(req: NextRequest) {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  try {
    const { searchParams } = new URL(req.url);
    const dateParam = searchParams.get("date");

    const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    const targetDate = dateParam && ISO_DATE.test(dateParam) ? dateParam : todayIst;
    const isToday = targetDate === todayIst;

    // All active employees across authorized orgs
    const employees = await query<any>(
      `SELECT u.id, u.name, u.email, u.organization_id,
              COALESCE(NULLIF(TRIM(u.role),''),'—') AS role,
              o.name AS org_name
         FROM users u
         JOIN organizations o ON o.id = u.organization_id
        WHERE u.is_active = true
          AND u.organization_id = ANY($1::uuid[])
        ORDER BY o.name ASC, u.name ASC`,
      [authorizedOrgIds]
    );

    if (employees.length === 0) {
      return NextResponse.json({ success: true, data: { date: targetDate, isToday, rows: [], summary: [] } });
    }

    const orgIds = authorizedOrgIds;

    // Sessions aggregated per employee for target date
    const sessions = await query<any>(
      `SELECT s.user_id,
              s.organization_id,
              MIN(s.session_start) AS first_login,
              MAX(CASE WHEN s.is_active THEN NULL ELSE s.session_end END) AS last_logout,
              BOOL_OR(s.is_active) AS still_active,
              COALESCE(SUM(EXTRACT(EPOCH FROM (
                COALESCE(s.session_end,
                  LEAST(NOW(), (($1::date + 1) AT TIME ZONE 'Asia/Kolkata'))
                ) - s.session_start
              ))), 0)::bigint AS worked_seconds
         FROM employee_sessions s
        WHERE s.organization_id = ANY($2::uuid[])
          AND DATE(s.session_start AT TIME ZONE 'Asia/Kolkata') = $1::date
        GROUP BY s.user_id, s.organization_id`,
      [targetDate, orgIds]
    );

    // Attendance marks per employee for target date
    const marks = await query<any>(
      `SELECT DISTINCT ON (ar.employee_id, ar.organization_id)
              ar.employee_id,
              ar.organization_id,
              ar.attendance_status,
              ar.login_time AT TIME ZONE 'Asia/Kolkata' AS login_time,
              ar.logout_time AT TIME ZONE 'Asia/Kolkata' AS logout_time
         FROM attendance_records ar
        WHERE ar.organization_id = ANY($1::uuid[])
          AND DATE(ar.login_time) = $2::date
        ORDER BY ar.employee_id, ar.organization_id, ar.id ASC`,
      [orgIds, targetDate]
    );

    // Index by user_id
    const sessionByUser = new Map<number, any>();
    for (const s of sessions) sessionByUser.set(s.user_id, s);
    const markByUser = new Map<number, any>();
    for (const m of marks) markByUser.set(m.employee_id, m);

    // Build rows
    const rows = employees.map((emp: any) => {
      const s = sessionByUser.get(emp.id);
      const m = markByUser.get(emp.id);

      const attendanceStatus = m?.attendance_status
        ? m.attendance_status
        : s?.still_active
          ? "Pending"
          : "Absent";

      const workedSeconds = s ? Number(s.worked_seconds) : 0;
      const loginTime = s?.first_login ? new Date(s.first_login).toISOString() : (m?.login_time ? new Date(m.login_time).toISOString() : null);
      const logoutTime = s?.last_logout ? new Date(s.last_logout).toISOString() : (m?.logout_time ? new Date(m.logout_time).toISOString() : null);
      const stillActive = !!s?.still_active;

      return {
        employeeId: emp.id,
        employeeName: emp.name,
        email: emp.email,
        role: emp.role,
        orgId: emp.organization_id,
        orgName: emp.org_name,
        attendanceStatus,
        loginTime,
        logoutTime,
        workedSeconds,
        stillActive,
      };
    });

    // Per-org summary
    const orgMap = new Map<string, { orgName: string; total: number; present: number; absent: number; pending: number }>();
    for (const r of rows) {
      if (!orgMap.has(r.orgId)) orgMap.set(r.orgId, { orgName: r.orgName, total: 0, present: 0, absent: 0, pending: 0 });
      const o = orgMap.get(r.orgId)!;
      o.total++;
      const st = r.attendanceStatus.toLowerCase();
      if (st.includes("present")) o.present++;
      else if (st === "absent") o.absent++;
      else o.pending++;
    }

    const summary = Array.from(orgMap.entries()).map(([orgId, v]) => ({ orgId, ...v }));

    return NextResponse.json({ success: true, data: { date: targetDate, isToday, rows, summary } });
  } catch (err: any) {
    console.error("[hr/attendance]", err);
    return NextResponse.json({ success: false, message: "Failed to load attendance data." }, { status: 500 });
  }
}
