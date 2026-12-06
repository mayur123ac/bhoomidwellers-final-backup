// @vitest-environment node
//
// Regression tests for GET /api/attendance/my-sessions — IST date filter on
// attendance_records.
//
// Bug (fixed 2026-12-06): the attendance join filtered with
//   DATE(ar_inner.login_time AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
// login_time is TIMESTAMPTZ and the Neon session TimeZone is GMT, so that
// double conversion shifts the instant BACK 5h30m and dates every record
// marked before 11:00 AM IST onto the previous day. The join then missed, and
// the CASE fell through to 'Pending' while /api/attendance/status (which uses
// the correct single conversion) said marked=true.
//
// `query` is mocked by a tiny emulator that reads the date-filter expression
// out of the SQL the route actually sends and evaluates it with PostgreSQL's
// semantics for a GMT session. So these tests exercise the route's real SQL
// text: reverting the fix makes the morning-attendance tests fail.

import { describe, expect, it, vi, beforeEach } from "vitest";

// ── Mocks ──────────────────────────────────────────────────────────────────

vi.mock("@/lib/db", () => ({
  query: vi.fn(),
  isDbError: vi.fn(() => false),
  getPool: vi.fn(() => ({ query: vi.fn() })),
}));

vi.mock("@/lib/serverAuth", () => ({
  requireRole: vi.fn(async () => ({
    isAuthorized: true,
    session: { _id: "57", name: "Vinesh Singh", email: "v@test.com", role: "sales_manager" },
  })),
  getSessionUserId: vi.fn(() => 57),
}));

vi.mock("@/lib/tenantContext", () => ({
  getOrganizationId: vi.fn(async () => "org-A"),
}));

vi.mock("@/lib/sessionCleanup", () => ({
  expireStaleSessionsThrottled: vi.fn(async () => undefined),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import { query } from "@/lib/db";
const mockQuery = vi.mocked(query);

// ── PostgreSQL date semantics (session TimeZone = GMT, as on Neon) ─────────

const IST_MS = 5.5 * 3600_000;
const gmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** DATE(tz AT TIME ZONE 'Asia/Kolkata') — the IST wall-clock date. */
const istDate = (iso: string) => gmtDate(Date.parse(iso) + IST_MS);
/** DATE(tz AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata') under GMT — instant shifted −5:30. */
const doubleCastDate = (iso: string) => gmtDate(Date.parse(iso) - IST_MS);

/** Resolve the attendance_records date expression the route's SQL uses. */
function attendanceDateFn(sql: string): (iso: string) => string {
  if (/DATE\(ar_inner\.login_time AT TIME ZONE 'UTC' AT TIME ZONE 'Asia\/Kolkata'\)/.test(sql)) return doubleCastDate;
  if (/DATE\(ar_inner\.login_time AT TIME ZONE 'Asia\/Kolkata'\)/.test(sql)) return istDate;
  if (/DATE\(ar_inner\.login_time\)/.test(sql)) return (iso) => gmtDate(Date.parse(iso));
  throw new Error("Test emulator: unrecognised attendance date filter in my-sessions SQL");
}

// ── Fixture DB ─────────────────────────────────────────────────────────────

type User = { id: number; name: string; email: string; role: string; organization_id: string };
type Session = { id: number; user_id: number; organization_id: string; session_start: string; is_active: boolean; session_end?: string | null };
type Attendance = { id: number; employee_id: number; organization_id: string; attendance_status: string; login_time: string; submitted_at: string | null; logout_time?: string | null };

let db: { users: User[]; sessions: Session[]; attendance: Attendance[]; now: string };

const VINESH: User = { id: 57, name: "Vinesh Singh", email: "v@test.com", role: "Sales Manager", organization_id: "org-A" };

function installEmulator() {
  mockQuery.mockImplementation((async (sql: string, params: unknown[] = []) => {
    // ── my-sessions main query ──
    if (sql.includes("FROM employee_sessions es") && sql.includes("attendance_records ar_inner")) {
      const [userKey, dateStr, orgId] = params;
      const arDate = attendanceDateFn(sql);

      // DISTINCT ON (employee_id) … ORDER BY employee_id, id ASC, scoped to org + date
      const arByEmployee = new Map<number, Attendance>();
      for (const a of [...db.attendance].sort((x, y) => x.id - y.id)) {
        if (a.organization_id !== orgId || arDate(a.login_time) !== dateStr) continue;
        if (!arByEmployee.has(a.employee_id)) arByEmployee.set(a.employee_id, a);
      }

      const byId = /WHERE es\.user_id = \$1/.test(sql);
      return db.sessions
        .map((s) => ({ s, u: db.users.find((u) => u.id === s.user_id)! }))
        .filter(({ s, u }) =>
          u &&
          (byId ? s.user_id === userKey : u.name.toLowerCase() === String(userKey).toLowerCase()) &&
          s.organization_id === orgId &&
          u.organization_id === orgId &&
          istDate(s.session_start) === dateStr)
        .sort((a, b) => Date.parse(a.s.session_start) - Date.parse(b.s.session_start))
        .map(({ s, u }) => {
          const ar = arByEmployee.get(u.id);
          return {
            session_id: s.id,
            user_id: s.user_id,
            name: u.name,
            email: u.email,
            role: u.role,
            session_start: s.session_start,
            session_end: s.session_end ?? null,
            session_is_active: s.is_active,
            attendance_status: ar ? ar.attendance_status : s.is_active ? "Pending" : "Absent",
            attendance_working_track: null,
            attendance_login_time: ar?.login_time ?? null,
            attendance_marked_at: ar?.submitted_at ?? null,
            attendance_completed_at: ar?.logout_time ?? null,
            attendance_span_seconds: null,
            total_periods: 0,
            session_duration_seconds: 60,
          };
        });
    }

    // ── /api/attendance/status: today's first record ──
    if (sql.includes("today_ist")) {
      const [employeeId, orgId] = params;
      const today = istDate(db.now);
      const ar = [...db.attendance]
        .sort((x, y) => x.id - y.id)
        .find((a) => a.employee_id === employeeId && a.organization_id === orgId && istDate(a.login_time) === today);
      return [{
        today_ist: today,
        id: ar?.id ?? null,
        login_time: ar?.login_time ?? null,
        submitted_at: ar?.submitted_at ?? null,
        logout_time: ar?.logout_time ?? null,
        attendance_status: ar?.attendance_status ?? null,
        working_track: null,
      }];
    }

    // ── /api/attendance/status: periods ──
    if (sql.includes("FROM attendance_periods")) return [];

    throw new Error("Test emulator: unexpected SQL\n" + sql.slice(0, 200));
  }) as never);
}

async function callMySessions(date: string) {
  const { GET } = await import("./my-sessions/route");
  const res = await GET(new Request(`http://localhost:3000/api/attendance/my-sessions?date=${date}`));
  return { res, data: await res.json() };
}

async function callStatus() {
  const { GET } = await import("./status/route");
  const res = await GET();
  return { res, data: await res.json() };
}

beforeEach(() => {
  mockQuery.mockReset();
  db = { users: [VINESH], sessions: [], attendance: [], now: "2026-12-06T07:44:00.000Z" };
  installEmulator();
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe("GET /api/attendance/my-sessions — IST attendance date", () => {
  it("1. morning attendance (10:40 AM IST = 05:10 UTC) is Present on the IST date", async () => {
    db.sessions.push({ id: 3667, user_id: 57, organization_id: "org-A", session_start: "2026-12-06T05:10:45.526Z", is_active: true });
    db.attendance.push({ id: 603, employee_id: 57, organization_id: "org-A", attendance_status: "Present", login_time: "2026-12-06T05:10:45.526Z", submitted_at: "2026-12-06T05:11:43.096Z" });

    const { res, data } = await callMySessions("2026-12-06");
    expect(res.status).toBe(200);
    expect(data.sessions).toHaveLength(1);
    expect(data.sessions[0].attendance_status).toBe("Present");
    expect(data.sessions[0].attendance_marked_at).not.toBeNull();
  });

  it("2. late-morning attendance (11:30 AM IST) is Present", async () => {
    db.sessions.push({ id: 1, user_id: 57, organization_id: "org-A", session_start: "2026-12-06T06:00:00.000Z", is_active: true });
    db.attendance.push({ id: 1, employee_id: 57, organization_id: "org-A", attendance_status: "Present", login_time: "2026-12-06T06:00:00.000Z", submitted_at: "2026-12-06T06:00:05.000Z" });

    const { data } = await callMySessions("2026-12-06");
    expect(data.sessions[0].attendance_status).toBe("Present");
  });

  it("3. midnight boundary: 12:10 AM IST (18:40 UTC previous day) belongs to the IST date", async () => {
    const login = "2026-12-05T18:40:00.000Z"; // 2026-12-06 00:10 IST
    db.sessions.push({ id: 1, user_id: 57, organization_id: "org-A", session_start: login, is_active: true });
    db.attendance.push({ id: 1, employee_id: 57, organization_id: "org-A", attendance_status: "Present", login_time: login, submitted_at: login });

    const today = await callMySessions("2026-12-06");
    expect(today.data.sessions[0].attendance_status).toBe("Present");

    const yesterday = await callMySessions("2026-12-05");
    expect(yesterday.data.sessions).toHaveLength(0);
  });

  it("4. active session with no attendance record → Pending", async () => {
    db.sessions.push({ id: 1, user_id: 57, organization_id: "org-A", session_start: "2026-12-06T05:10:00.000Z", is_active: true });

    const { data } = await callMySessions("2026-12-06");
    expect(data.sessions[0].attendance_status).toBe("Pending");
    expect(data.sessions[0].attendance_marked_at).toBeNull();
  });

  it("5. inactive session with no attendance record → Absent", async () => {
    db.sessions.push({ id: 1, user_id: 57, organization_id: "org-A", session_start: "2026-12-06T05:10:00.000Z", is_active: false, session_end: "2026-12-06T06:00:00.000Z" });

    const { data } = await callMySessions("2026-12-06");
    expect(data.sessions[0].attendance_status).toBe("Absent");
  });

  it("6. attendance marked, session offline → still Present", async () => {
    db.sessions.push({ id: 1, user_id: 57, organization_id: "org-A", session_start: "2026-12-06T05:10:45.000Z", is_active: false, session_end: "2026-12-06T07:00:00.000Z" });
    db.attendance.push({ id: 603, employee_id: 57, organization_id: "org-A", attendance_status: "Present", login_time: "2026-12-06T05:10:45.000Z", submitted_at: "2026-12-06T05:11:43.000Z" });

    const { data } = await callMySessions("2026-12-06");
    expect(data.sessions[0].attendance_status).toBe("Present");
  });

  it("7. tenant isolation: another user's or another org's record is never joined", async () => {
    const OTHER_ORG_TWIN: User = { id: 99, name: "Vinesh Singh", email: "x@other.com", role: "Sales Manager", organization_id: "org-B" };
    const COLLEAGUE: User = { id: 58, name: "Colleague", email: "c@test.com", role: "Sales Manager", organization_id: "org-A" };
    db.users.push(OTHER_ORG_TWIN, COLLEAGUE);
    db.sessions.push({ id: 1, user_id: 57, organization_id: "org-A", session_start: "2026-12-06T05:10:00.000Z", is_active: true });
    // Present records exist for a colleague and for user 57 in another org — neither may leak in.
    db.attendance.push({ id: 10, employee_id: 58, organization_id: "org-A", attendance_status: "Present", login_time: "2026-12-06T05:00:00.000Z", submitted_at: "2026-12-06T05:00:00.000Z" });
    db.attendance.push({ id: 11, employee_id: 57, organization_id: "org-B", attendance_status: "Present", login_time: "2026-12-06T05:00:00.000Z", submitted_at: "2026-12-06T05:00:00.000Z" });

    const { data } = await callMySessions("2026-12-06");
    expect(data.sessions).toHaveLength(1);
    expect(data.sessions[0].user_id).toBe(57);
    expect(data.sessions[0].attendance_status).toBe("Pending");

    // The org predicate on the attendance subquery is still in the SQL.
    const sql = String(mockQuery.mock.calls.find((c) => String(c[0]).includes("ar_inner"))![0]);
    expect(sql).toMatch(/ar_inner\.organization_id = \$3/);
  });

  it("8. header (/status) and page (/my-sessions) agree for a 10:40 AM IST punch", async () => {
    db.now = "2026-12-06T07:44:00.000Z"; // 1:14 PM IST
    db.sessions.push({ id: 3691, user_id: 57, organization_id: "org-A", session_start: "2026-12-06T05:10:45.526Z", is_active: true });
    db.attendance.push({ id: 603, employee_id: 57, organization_id: "org-A", attendance_status: "Present", login_time: "2026-12-06T05:10:45.526Z", submitted_at: "2026-12-06T05:11:43.096Z" });

    const status = await callStatus();
    const page = await callMySessions("2026-12-06");

    expect(status.data.marked).toBe(true);
    expect(page.data.sessions[0].attendance_status).toBe("Present");
  });

  it("both SQL branches (id lookup and name fallback) use the single IST conversion", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const src = readFileSync(join(__dirname, "my-sessions", "route.ts"), "utf8");
    expect(src.match(/DATE\(ar_inner\.login_time AT TIME ZONE 'Asia\/Kolkata'\) = \$2::date AND ar_inner\.organization_id = \$3/g)).toHaveLength(2);
    expect(src).not.toMatch(/AT TIME ZONE 'UTC'\s+AT TIME ZONE 'Asia\/Kolkata'/);
  });
});

describe("test emulator sanity (documents the original bug)", () => {
  it("old double conversion dates a 10:40 AM IST punch onto the previous day", () => {
    const oldSql = "DATE(ar_inner.login_time AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')";
    const newSql = "DATE(ar_inner.login_time AT TIME ZONE 'Asia/Kolkata')";
    expect(attendanceDateFn(oldSql)("2026-12-06T05:10:45.526Z")).toBe("2026-12-05");
    expect(attendanceDateFn(newSql)("2026-12-06T05:10:45.526Z")).toBe("2026-12-06");
  });
});
