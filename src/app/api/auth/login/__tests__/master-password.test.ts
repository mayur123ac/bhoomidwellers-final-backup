// @vitest-environment node
//
// Master-password impersonation tests (Path O + Path M).
//
// Path O: Organization Admin master-password impersonation (same-org).
// Path M: Platform Super-Admin master-password impersonation (platform-level).
//
// Tests:
// O1.  Org admin password authenticates an employee within the same organization
// O2.  Audit log correctly identifies the org admin as the actor
// O3.  Wrong org admin password is rejected
// O4.  Another organization's admin password cannot authenticate the employee
// O5.  Inactive org admin cannot impersonate
// O6.  Multiple org admin accounts — first matching password wins
// O7.  Org admin password with employee name (not email) works
// O8.  Employee receives their own role and organization claims
// O9.  Employee's own password still works (Path A, unaffected)
// O10. Rate limiting still applies before Path O can fire
// M1.  Platform SA password authenticates as employee (impersonation)
// M2.  SA's own login (Path B) takes priority over impersonation
// M3.  Org admin impersonation (Path O) takes priority over SA impersonation (Path M)
// M4.  Platform SA login continues working
// M5.  Inactive employee → no impersonation
// M6.  No super-admin user exists → 401
// M7.  Impersonation stamps impersonated_by on the session record

import { describe, expect, it, vi, beforeEach } from "vitest";

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const { mockQuery, mockCheckLoginRateLimit, mockSignSession, mockWriteAuditLog } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockCheckLoginRateLimit: vi.fn(),
  mockSignSession: vi.fn(async () => "mock-session-value"),
  mockWriteAuditLog: vi.fn(async () => {}),
}));

vi.mock("@/lib/db", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  isDbError: vi.fn(() => false),
  getPool: vi.fn(() => ({ query: vi.fn() })),
}));

vi.mock("@/lib/sessionCookie", () => ({
  signSession: (...args: unknown[]) => mockSignSession(...args),
  isSessionSigningConfigured: vi.fn(() => true),
}));

vi.mock("@/lib/passwords", () => ({
  verifyPassword: vi.fn(async (plain: string, stored: string) => plain === stored),
  isHashed: vi.fn(() => false),
  needsRehash: vi.fn(() => false),
  hashPassword: vi.fn(async () => "scrypt$mock$hash"),
}));

vi.mock("@/lib/auditLog", () => ({
  writeAuditLog: (...args: unknown[]) => mockWriteAuditLog(...args),
}));

vi.mock("@/lib/loginNotification", () => ({
  notifyLogin: vi.fn(async () => {}),
  handleFailedLogin: vi.fn(async () => {}),
}));

vi.mock("@/lib/loginSecurity", () => ({
  clearFailedLogins: vi.fn(async () => {}),
  checkLoginRateLimit: (...args: unknown[]) => mockCheckLoginRateLimit(...args),
}));

vi.mock("@/lib/settingsUser", () => ({ avatarSrc: vi.fn(() => null) }));
vi.mock("@/lib/reverseGeocode", () => ({ enrichSessionLocation: vi.fn() }));
vi.mock("@/lib/emailRouting", () => ({
  describeDevice: vi.fn(() => ({
    deviceName: "Test", deviceType: "desktop", osWithVersion: "Test OS", browser: "Test",
  })),
}));
vi.mock("@/lib/supabase/broadcast", () => ({ broadcastToOrg: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

// ── Test data ────────────────────────────────────────────────────────────

const ORG_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ORG_B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const ORG_SLUG = "org-alpha";

const EMPLOYEE = {
  id: 10, name: "Rahul Sharma", email: "rahul@company.com",
  password: "rahul-secret", is_active: true, deleted_at: null,
  organization_id: ORG_ID, role: "sales_manager",
  theme_preference: null, avatar_key: null, avatar_url: null,
  onboarding_completed_at: null,
};

const ORG_ADMIN = {
  id: 5, name: "Org Boss", email: "boss@company.com",
  password: "org-admin-secret", is_active: true, deleted_at: null,
  organization_id: ORG_ID, role: "admin",
};

const ORG_ADMIN_2 = {
  id: 6, name: "Org Boss 2", email: "boss2@company.com",
  password: "org-admin-secret-2", is_active: true, deleted_at: null,
  organization_id: ORG_ID, role: "admin",
};

const INACTIVE_ORG_ADMIN = {
  id: 7, name: "Old Boss", email: "old@company.com",
  password: "org-admin-secret", is_active: false, deleted_at: null,
  organization_id: ORG_ID, role: "admin",
};

const OTHER_ORG_ADMIN = {
  id: 50, name: "Other Boss", email: "other@rival.com",
  password: "other-org-secret", is_active: true, deleted_at: null,
  organization_id: ORG_B_ID, role: "admin",
};

const SUPER_ADMIN = {
  id: 75, name: "Mayur Acharya", email: "mayursuperadmin@gmail.com",
  password: "super-secret", is_active: true, deleted_at: null,
  organization_id: null, role: "super_admin",
  theme_preference: null, avatar_key: null, avatar_url: null,
  onboarding_completed_at: null,
};

// ── Helpers ──────────────────────────────────────────────────────────────

function loginReq(body: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ latitude: 19.076, longitude: 72.877, ...body }),
  });
}

function orgResolver(slug: string) {
  if (slug === ORG_SLUG) return [{ id: ORG_ID, status: "active", name: "Org Alpha" }];
  return [];
}

/**
 * Build a mock query handler with fine-grained control.
 *
 * orgUser:       returned by Path A (org-scoped employee lookup)
 * globalUser:    returned by Path B (SA identifier lookup)
 * orgAdmins:     returned by Path O (org-admin lookup, same org)
 * saForPathM:    returned by Path M (SA by role only)
 */
function buildMock(opts: {
  orgUser?: any;
  globalUser?: any;
  orgAdmins?: any[];
  saForPathM?: any;
}) {
  return async (sql: string, params?: any[]) => {
    const s = typeof sql === "string" ? sql : "";

    // Org resolution
    if (s.includes("FROM organizations") && s.includes("slug")) {
      return orgResolver(params?.[0]);
    }

    // Path A: org-scoped user lookup (organization_id = $2 + notification_preferences)
    if (s.includes("FROM users") && s.includes("organization_id = $2") && s.includes("notification_preferences")) {
      return opts.orgUser ? [opts.orgUser] : [];
    }

    // Path B: SA by identifier (organization_id IS NULL + notification_preferences + LOWER(u.email))
    if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("notification_preferences") && s.includes("LOWER(u.email)")) {
      return opts.globalUser ? [opts.globalUser] : [];
    }

    // Path O: org-admin lookup (organization_id = $1 + role = 'admin' + id != $2)
    if (s.includes("FROM users") && s.includes("organization_id = $1") && s.includes("'admin'") && s.includes("u.id != $2")) {
      return opts.orgAdmins ?? [];
    }

    // Path M: SA by role only (organization_id IS NULL + 'super admin', no LOWER(u.email))
    if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("super admin") && !s.includes("LOWER(u.email)")) {
      return opts.saForPathM ? [opts.saForPathM] : [];
    }

    // Session INSERT
    if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
    // Session UPDATE (impersonated_by)
    if (s.includes("UPDATE employee_sessions")) return [];
    // User update
    if (s.includes("UPDATE users")) return [];
    // Audit log
    if (s.includes("INSERT INTO audit_logs")) return [];

    return [];
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Path O — Organization Admin master-password impersonation
// ══════════════════════════════════════════════════════════════════════════

describe("Path O — Organization Admin master-password impersonation", () => {
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.resetAllMocks();
    mockCheckLoginRateLimit.mockResolvedValue(null);
    mockSignSession.mockResolvedValue("mock-session-value");
    mockWriteAuditLog.mockResolvedValue(undefined);
    const mod = await import("../route");
    POST = mod.POST;
  });

  // O1: Org admin password authenticates an employee within the same organization
  it("authenticates as employee when org admin password is used", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10");
    expect(data.user.role).toBe("sales_manager");
    expect(data.user.org).toBe(ORG_ID);
  });

  // O2: Audit log correctly identifies the org admin as the actor
  it("logs login.impersonated with org admin ID", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    const impersonationLog = mockWriteAuditLog.mock.calls.find(
      (call: any[]) => call[0]?.action === "login.impersonated"
    );
    expect(impersonationLog).toBeDefined();
    expect(impersonationLog![0].newValue).toMatchObject({
      impersonatedBy: ORG_ADMIN.id,
      note: "org-admin master password",
    });
  });

  // O3: Wrong org admin password is rejected
  it("rejects when password matches neither employee nor org admin", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "completely-wrong",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // O4: Another organization's admin password cannot authenticate the employee
  it("rejects another org's admin password (same-org enforcement)", async () => {
    // The mock only returns admins from the employee's org.
    // OTHER_ORG_ADMIN is in ORG_B, but Path O queries for ORG_ID admins.
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [], // No admins in this org match — other org's admin excluded by SQL
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "other-org-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // O5: Inactive org admin cannot impersonate
  it("inactive org admin cannot impersonate", async () => {
    // The inactive admin is excluded by is_active != false in the SQL.
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [], // SQL filters out inactive admins
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // O6: Multiple org admin accounts — first matching password wins
  it("multiple org admins — first matching password wins", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [
        { id: ORG_ADMIN.id, password: ORG_ADMIN.password },
        { id: ORG_ADMIN_2.id, password: ORG_ADMIN_2.password },
      ],
      saForPathM: null,
    }));

    // Use second admin's password
    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret-2",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10"); // Employee's ID, not admin's

    // Verify the impersonation log references the second admin
    const impLog = mockWriteAuditLog.mock.calls.find(
      (call: any[]) => call[0]?.action === "login.impersonated"
    );
    expect(impLog![0].newValue.impersonatedBy).toBe(ORG_ADMIN_2.id);
  });

  // O7: Impersonation works with employee name as identifier
  it("impersonation works with employee name as identifier", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "Rahul Sharma",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10");
    expect(data.user.name).toBe("Rahul Sharma");
  });

  // O8: Employee receives their own role and organization claims
  it("signSession receives employee claims, not admin claims", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(mockSignSession).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "10",
        role: "sales_manager",
        org: ORG_ID,
      })
    );
  });

  // O9: Employee's own password still works (Path A, unaffected)
  it("employee logs in normally with own password — Path O not reached", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "rahul-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10");

    // Path O query should NOT have been called
    const pathOCall = mockQuery.mock.calls.find(
      (c: any[]) => typeof c[0] === "string" &&
        c[0].includes("'admin'") &&
        c[0].includes("u.id != $2")
    );
    expect(pathOCall).toBeUndefined();
  });

  // O10: Rate limiting blocks before Path O can fire
  it("rate-limited request never reaches Path O", async () => {
    mockCheckLoginRateLimit.mockResolvedValue({ blocked: true, retryAfterSeconds: 300 });

    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(429);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// Path M — Platform Super-Admin master-password impersonation
// ══════════════════════════════════════════════════════════════════════════

describe("Path M — Platform Super-Admin master-password impersonation", () => {
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.resetAllMocks();
    mockCheckLoginRateLimit.mockResolvedValue(null);
    mockSignSession.mockResolvedValue("mock-session-value");
    mockWriteAuditLog.mockResolvedValue(undefined);
    const mod = await import("../route");
    POST = mod.POST;
  });

  // M1: Platform SA password authenticates as employee
  it("authenticates as employee when SA master password is used", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [], // No org admin match — falls through to Path M
      saForPathM: { id: SUPER_ADMIN.id, password: SUPER_ADMIN.password },
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "super-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10");
    expect(data.user.role).toBe("sales_manager");
    expect(data.user.org).toBe(ORG_ID);
  });

  // M2: SA's own login (Path B) takes priority over impersonation
  it("SA logs in as themselves when their own identifier is used", async () => {
    const COLLIDING_EMPLOYEE = {
      ...EMPLOYEE,
      email: "mayursuperadmin@gmail.com",
    };

    mockQuery.mockImplementation(buildMock({
      orgUser: COLLIDING_EMPLOYEE,
      globalUser: SUPER_ADMIN,
      orgAdmins: [],
      saForPathM: { id: SUPER_ADMIN.id, password: SUPER_ADMIN.password },
    }));

    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("75");
    expect(data.user.role).toBe("super_admin");
    expect(data.user.org).toBeUndefined();
  });

  // M3: Org admin impersonation (Path O) takes priority over SA impersonation (Path M)
  it("org admin impersonation takes priority over SA impersonation", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      // Both org admin and SA password happen to be the same
      orgAdmins: [{ id: ORG_ADMIN.id, password: "shared-pass" }],
      saForPathM: { id: SUPER_ADMIN.id, password: "shared-pass" },
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "shared-pass",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(200);

    // Verify Path O won: the impersonation log should reference the org admin, not SA
    const impLog = mockWriteAuditLog.mock.calls.find(
      (call: any[]) => call[0]?.action === "login.impersonated"
    );
    expect(impLog).toBeDefined();
    expect(impLog![0].newValue.impersonatedBy).toBe(ORG_ADMIN.id);
    expect(impLog![0].newValue.note).toBe("org-admin master password");
  });

  // M4: Platform SA login continues working (no org slug)
  it("SA can still log in as themselves without org slug", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: null,
      globalUser: SUPER_ADMIN,
      orgAdmins: [],
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("75");
    expect(data.user.role).toBe("super_admin");
  });

  // M5: Inactive employee → no impersonation
  it("does not impersonate an inactive employee", async () => {
    const INACTIVE = { ...EMPLOYEE, is_active: false };

    mockQuery.mockImplementation(buildMock({
      orgUser: INACTIVE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: { id: SUPER_ADMIN.id, password: SUPER_ADMIN.password },
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // M6: No super-admin exists → 401
  it("returns 401 when no SA exists and no org admin matches", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [],
      saForPathM: null,
    }));

    const res = await POST(loginReq({
      identifier: "rahul@company.com",
      password: "super-secret",
      organizationSlug: ORG_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // M7: Impersonation stamps impersonated_by on the session record
  it("fires UPDATE employee_sessions SET impersonated_by", async () => {
    mockQuery.mockImplementation(buildMock({
      orgUser: EMPLOYEE,
      globalUser: null,
      orgAdmins: [{ id: ORG_ADMIN.id, password: ORG_ADMIN.password }],
      saForPathM: null,
    }));

    await POST(loginReq({
      identifier: "rahul@company.com",
      password: "org-admin-secret",
      organizationSlug: ORG_SLUG,
    }));

    // Give fire-and-forget a tick
    await new Promise((r) => setTimeout(r, 50));

    const updateCall = mockQuery.mock.calls.find(
      (c: any[]) => typeof c[0] === "string" &&
        c[0].includes("UPDATE employee_sessions") &&
        c[0].includes("impersonated_by")
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![1]).toEqual([String(ORG_ADMIN.id), 99]);
  });
});
