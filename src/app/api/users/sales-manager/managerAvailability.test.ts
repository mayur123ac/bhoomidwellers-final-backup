// @vitest-environment node
//
// Tests for manager assignment availability.
//
// Business rules under test:
//   • RE-ENABLED (2026-12-19): Sales Manager busy/available tracking
//     (lib/salesManagerAvailability.ts) is back on. GET /api/users/sales-manager
//     returns assignmentAvailability: "available" | "busy" for every SM/SSM,
//     BUSY = an active receptionist_submitted lead whose Sales Manager Feedback
//     form (walkin_enquiries.sales_form_submitted_at) is not yet submitted.
//   • GET /api/users/site-head is UNCHANGED: assignmentAvailability is
//     "available" | "busy", BUSY = an active receptionist_submitted lead whose
//     sales form is not yet submitted.
//   • Availability is independent of login presence (Online/Offline).
//   • SSMs are included in the sales-manager endpoint.
//   • Both endpoints are org-scoped (tenant isolation).

import { describe, expect, it, vi, beforeEach } from "vitest";

// ── Static mocks ──────────────────────────────────────────────────────────────

vi.mock("@/lib/serverAuth", () => ({
  requireSession: vi.fn(async () => ({
    ok: true,
    userId: 1,
    session: { _id: "1", name: "Receptionist", role: "receptionist" },
    response: undefined,
  })),
  requireRoles: vi.fn(),
}));

vi.mock("@/lib/tenantContext", () => ({
  getOrganizationId: vi.fn(async () => "org-abc"),
}));

// Session cleanup is throttled in the real module, so it may or may not issue a
// query. Mock it so the only db.query call is the listing SELECT.
vi.mock("@/lib/sessionCleanup", () => ({
  expireStaleSessionsThrottled: vi.fn(async () => undefined),
}));

vi.mock("@/lib/db", () => ({
  query: vi.fn(),
}));

import { query } from "@/lib/db";
import { expireStaleSessionsThrottled } from "@/lib/sessionCleanup";
import {
  SALES_MANAGER_BUSY_TRACKING_ENABLED,
  isBusyTrackingBypassedForRole,
  salesManagerAvailabilitySql,
  LEGACY_ASSIGNMENT_AVAILABILITY_SQL,
} from "@/lib/salesManagerAvailability";

const mockQuery = vi.mocked(query);

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Build a mock manager row as the DB would return it. */
function makeManagerRow(overrides: Record<string, any> = {}) {
  return {
    id: 10,
    name: "Amit SM",
    username: "amit",
    email: "amit@test.com",
    phone: null,
    whatsapp_number: null,
    presence: "ONLINE",
    assignmentAvailability: null,
    role: "sales manager",
    ...overrides,
  };
}

const lastSql = () => String(mockQuery.mock.calls.at(-1)?.[0] ?? "");

// ── Central switch ────────────────────────────────────────────────────────────

describe("salesManagerAvailability — central switch", () => {
  it("[T-S1] switch is on", () => {
    expect(SALES_MANAGER_BUSY_TRACKING_ENABLED).toBe(true);
  });

  it("[T-S2] bypass does NOT apply to Sales Manager / Senior Sales Manager while the switch is on", () => {
    for (const r of ["sales manager", "Sales Manager", "sales_manager", "SENIOR_SALES_MANAGER", " senior sales manager "]) {
      expect(isBusyTrackingBypassedForRole(r)).toBe(false);
    }
  });

  it("[T-S3] bypass does NOT apply to Site Head or other roles either", () => {
    for (const r of ["site head", "site_head", "Site Head", "receptionist", "admin", "", null, undefined]) {
      expect(isBusyTrackingBypassedForRole(r as any)).toBe(false);
    }
  });

  it("[T-S4] legacy busy SQL is the live SQL", () => {
    expect(LEGACY_ASSIGNMENT_AVAILABILITY_SQL).toContain("sales_form_submitted_at  IS NULL");
    expect(LEGACY_ASSIGNMENT_AVAILABILITY_SQL).toContain("THEN 'busy'");
    expect(salesManagerAvailabilitySql()).toBe(LEGACY_ASSIGNMENT_AVAILABILITY_SQL);
  });
});

// ── GET /api/users/sales-manager ──────────────────────────────────────────────

describe("GET /api/users/sales-manager — busy tracking enabled", () => {
  let GET: () => Promise<Response>;

  beforeEach(async () => {
    mockQuery.mockReset();
    vi.mocked(expireStaleSessionsThrottled).mockClear();
    const mod = await import("./route");
    GET = mod.GET;
  });

  it("[T-A1] SQL reads sales_form_submitted_at and classifies busy/available", async () => {
    mockQuery.mockResolvedValueOnce([makeManagerRow()] as any);

    const res = await GET();
    expect(res.status).toBe(200);
    const sql = lastSql();
    expect(sql).toContain("sales_form_submitted_at  IS NULL");
    expect(sql).toContain("THEN 'busy'");
  });

  it("[T-A2] manager is reported with a real availability (BUSY/AVAILABLE badge shown)", async () => {
    mockQuery.mockResolvedValueOnce([makeManagerRow({ assignmentAvailability: "available" })] as any);

    const json = await (await GET()).json();
    expect(json.success).toBe(true);
    expect(json.data[0].assignmentAvailability).toBe("available");
  });

  it("[T-A3] presence is still computed independently", async () => {
    mockQuery.mockResolvedValueOnce([makeManagerRow({ presence: "OFFLINE" })] as any);

    const json = await (await GET()).json();
    expect(json.data[0].presence).toBe("OFFLINE");
    expect(lastSql()).toContain("employee_sessions");
  });

  it("[T-A4] Senior Sales Managers included; active-only filter kept", async () => {
    mockQuery.mockResolvedValueOnce([
      makeManagerRow({ role: "senior sales manager", name: "Senior SM" }),
    ] as any);

    const json = await (await GET()).json();
    expect(json.data.some((m: any) => m.role === "senior sales manager")).toBe(true);
    const sql = lastSql();
    expect(sql).toContain("'senior sales manager'");
    expect(sql).toContain("u.is_active = true");
  });

  it("[T-A5] org-scoped: cleanup and SELECT both receive the org id", async () => {
    mockQuery.mockResolvedValueOnce([makeManagerRow()] as any);

    await GET();
    expect(expireStaleSessionsThrottled).toHaveBeenCalledWith("org-abc");
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0][1]?.[0]).toBe("org-abc");
    expect(lastSql()).toContain("u.organization_id = $1");
  });
});

// ── GET /api/users/site-head (unchanged behaviour) ────────────────────────────

describe("GET /api/users/site-head — assignmentAvailability unchanged", () => {
  let GET: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    mockQuery.mockReset();
    const mod = await import("../site-head/route");
    GET = mod.GET;
  });

  const req = () => new Request("http://localhost/api/users/site-head");

  it("[T-A6] site-head SQL still uses the sales-form busy rule", async () => {
    mockQuery.mockResolvedValueOnce([makeManagerRow({ role: "site_head", assignmentAvailability: "available" })] as any);

    await GET(req());
    const sql = lastSql();
    expect(sql).toContain("sales_form_submitted_at  IS NULL");
    expect(sql).toContain("THEN 'busy'");
    expect(sql).toContain("u.sales_form_exception = true THEN 'available'");
  });

  it("[T-A7] site head available", async () => {
    mockQuery.mockResolvedValueOnce([makeManagerRow({ role: "site_head", assignmentAvailability: "available" })] as any);
    const json = await (await GET(req())).json();
    expect(json.data[0].assignmentAvailability).toBe("available");
  });

  it("[T-A8] site head busy, orthogonal to presence", async () => {
    mockQuery.mockResolvedValueOnce([
      makeManagerRow({ role: "site_head", presence: "OFFLINE", assignmentAvailability: "busy" }),
    ] as any);
    const json = await (await GET(req())).json();
    expect(json.data[0].presence).toBe("OFFLINE");
    expect(json.data[0].assignmentAvailability).toBe("busy");
  });

  it("[T-A9] org id passed to the site-head SELECT", async () => {
    mockQuery.mockResolvedValueOnce([makeManagerRow({ role: "site_head" })] as any);
    await GET(req());
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0][1]?.[0]).toBe("org-abc");
  });
});
