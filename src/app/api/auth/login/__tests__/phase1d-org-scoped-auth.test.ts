// @vitest-environment node
//
// Phase 1D — Organization-scoped authentication tests.
//
// Tests:
//  1. Correct email + correct org + correct password → 200
//  2. Correct email + wrong org → 401
//  3. Same email in two orgs → each authenticates independently
//  4. Cross-org authentication blocked
//  5. Name-based login scoped to org
//  6. Verified alternative email scoped to org
//  7. Inactive org rejected
//  8. Nonexistent org rejected
//  9. Missing organizationSlug for normal user → 401 (generic)
// 10. Frontend-supplied org UUID ignored (slug re-resolved)
// 11. Session org matches user's organization_id
// 12. Super-admin login works without org slug
// 13. Failed login does not create session
// 14. Rate limiting uses org-scoped key
// 15. Deleted user excluded
// 16. SQL scoping verification
//
// Hardening tests (MEDIUM findings):
// H1. Employee email without slug = unknown email (same 401)
// H2. Inactive user + correct password → generic 401
// H3. Inactive user + incorrect password → same generic 401
// H4. Inactive user never gets session cookie or record
// H5. Super-admin logs in despite email collision with employee
// H6. Normal employee cannot authenticate through Path B
// H7. Super-admin session has correct claims (revocation-compatible)
// H8. Org-scoped employee login unaffected by Path B changes
//
// Super-admin fallback tests:
// SA1. Super-admin logs in after selecting an active org
// SA2. Super-admin session has org:undefined even when org slug provided
// SA3. Path B SQL includes role normalization filter
// SA4. Non-super-admin NULL-org user blocked by Path B role check
// SA5. Identity collision: SA fallback succeeds when employee password fails
// SA6. Identity collision: employee takes priority when password matches
// SA7. Super-admin rate limit key is plain identifier with org selected
// SA8. Super-admin rate limit is consistent across org selections
// SA9. Path A failure is logged before Path B fallback
// SA10. Inactive employee falls through to Path B super-admin
// SA11. Super-admin via org slug does not create org-scoped session
// SA12. Employee login unaffected by fallback restructuring

import { describe, expect, it, vi, beforeEach } from "vitest";

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const { mockQuery, mockCheckLoginRateLimit, mockSignSession } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockCheckLoginRateLimit: vi.fn(),
  mockSignSession: vi.fn(async () => "mock-session-value"),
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

vi.mock("@/lib/auditLog", () => ({ writeAuditLog: vi.fn(async () => {}) }));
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

const ORG_A_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ORG_A_SLUG = "org-alpha";
const ORG_B_ID = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const ORG_B_SLUG = "org-beta";

const USER_A = {
  id: 10, name: "Alice", email: "alice@example.com",
  password: "alice-pass", is_active: true, deleted_at: null,
  organization_id: ORG_A_ID, role: "admin",
  theme_preference: null, avatar_key: null, avatar_url: null,
};

const USER_B_SAME_EMAIL = {
  id: 20, name: "Alice B", email: "alice@example.com",
  password: "alice-b-pass", is_active: true, deleted_at: null,
  organization_id: ORG_B_ID, role: "sales_manager",
  theme_preference: null, avatar_key: null, avatar_url: null,
};

const SUPER_ADMIN = {
  id: 75, name: "Mayur Acharya", email: "mayursuperadmin@gmail.com",
  password: "super-secret", is_active: true, deleted_at: null,
  organization_id: null, role: "super_admin",
  theme_preference: null, avatar_key: null, avatar_url: null,
};

/** A NULL-org user who is NOT a super-admin — should be blocked by Path B. */
const NULL_ORG_NON_SA = {
  id: 99, name: "Rogue User", email: "rogue@example.com",
  password: "rogue-pass", is_active: true, deleted_at: null,
  organization_id: null, role: "admin",
  theme_preference: null, avatar_key: null, avatar_url: null,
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
  if (slug === ORG_A_SLUG) return [{ id: ORG_A_ID, status: "active" }];
  if (slug === ORG_B_SLUG) return [{ id: ORG_B_ID, status: "active" }];
  return [];
}

function standardMock(opts: {
  orgUser?: any;
  globalUser?: any;
  suspendedOrg?: boolean;
}) {
  return async (sql: string, params?: any[]) => {
    const s = typeof sql === "string" ? sql : "";
    // Org resolution by slug
    if (s.includes("FROM organizations") && s.includes("slug")) {
      const slug = params?.[0];
      if (opts.suspendedOrg && slug === ORG_A_SLUG)
        return [{ id: ORG_A_ID, status: "suspended" }];
      return orgResolver(slug);
    }
    // Org-scoped user lookup (Path A: has organization_id = $2)
    if (s.includes("FROM users") && s.includes("organization_id = $2") && s.includes("notification_preferences")) {
      return opts.orgUser ? [opts.orgUser] : [];
    }
    // Platform-only user lookup (Path B: has organization_id IS NULL)
    if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("notification_preferences")) {
      return opts.globalUser ? [opts.globalUser] : [];
    }
    if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
    if (s.includes("UPDATE users")) return [];
    if (s.includes("FROM organizations") && s.includes("status")) return [{ status: "active" }];
    return [];
  };
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("Phase 1D — Organization-scoped authentication", () => {
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.resetAllMocks();
    mockCheckLoginRateLimit.mockResolvedValue(null);
    mockSignSession.mockResolvedValue("mock-session-value");
    const mod = await import("../route");
    POST = mod.POST;
  });

  // ── 1. Correct credentials with org ─────────────────────────────────

  it("authenticates with correct email + org + password", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10");
    expect(data.user.org).toBe(ORG_A_ID);
  });

  // ── 2. Correct email + wrong org ────────────────────────────────────

  it("rejects correct email at wrong organization", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: null }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_B_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // ── 3. Same email in two orgs ───────────────────────────────────────

  it("same email authenticates independently per org", async () => {
    // Login to org A
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));
    const resA = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));
    expect(resA.status).toBe(200);
    const dataA = await resA.json();
    expect(dataA.user.org).toBe(ORG_A_ID);

    // Login to org B with DIFFERENT password
    mockQuery.mockImplementation(standardMock({ orgUser: USER_B_SAME_EMAIL }));
    const resB = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-b-pass",
      organizationSlug: ORG_B_SLUG,
    }));
    expect(resB.status).toBe(200);
    const dataB = await resB.json();
    expect(dataB.user.org).toBe(ORG_B_ID);
  });

  // ── 4. Cross-org auth blocked ───────────────────────────────────────

  it("cannot use org A password to log into org B", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_B_SAME_EMAIL }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass", // org A's password, not org B's
      organizationSlug: ORG_B_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // ── 5. Name-based login scoped to org ───────────────────────────────

  it("name-based login is scoped to organization", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    const res = await POST(loginReq({
      identifier: "Alice",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
  });

  // ── 6. Alternative email scoped ─────────────────────────────────────

  it("alternative email lookup is scoped to organization", async () => {
    // The mock returns USER_A when org-scoped lookup matches
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    const res = await POST(loginReq({
      identifier: "alice-alt@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    // Result depends on whether user is found — the important thing
    // is the query includes organization_id
    const orgScopedCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("organization_id") &&
        c[0].includes("alternative_email")
    );
    expect(orgScopedCall).toBeDefined();
  });

  // ── 7. Inactive org rejected ────────────────────────────────────────

  it("rejects login to suspended organization", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A, suspendedOrg: true }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.message).toContain("suspended");
  });

  // ── 8. Nonexistent org rejected ─────────────────────────────────────

  it("rejects login to nonexistent organization", async () => {
    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      if (typeof sql === "string" && sql.includes("FROM organizations") && sql.includes("slug"))
        return [];
      return [];
    });

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: "does-not-exist",
    }));

    expect(res.status).toBe(401);
  });

  // ── 9. Missing slug for normal user ─────────────────────────────────

  it("rejects normal employee login without organizationSlug with generic 401", async () => {
    // Path B only queries organization_id IS NULL, so the employee is
    // never found — indistinguishable from a nonexistent account.
    mockQuery.mockImplementation(standardMock({ globalUser: null }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      // No organizationSlug
    }));

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data.message).toBe("Invalid credentials.");
  });

  // ── 10. Frontend UUID ignored ───────────────────────────────────────

  it("ignores frontend-supplied organization_id — uses slug resolution", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
      organization_id: "evil-injected-uuid", // should be ignored
    }));

    expect(res.status).toBe(200);

    // Verify the org lookup used the slug, not the injected UUID
    const orgCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].includes("FROM organizations") && c[0].includes("slug")
    );
    expect(orgCall?.[1]).toEqual([ORG_A_SLUG]);
  });

  // ── 11. Session org matches user ────────────────────────────────────

  it("session org is taken from authenticated user row, not client", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    // signSession was called with userData that has org from user row
    expect(mockSignSession).toHaveBeenCalledWith(
      expect.objectContaining({ org: ORG_A_ID })
    );
  });

  // ── 12. Super-admin login works ─────────────────────────────────────

  it("super-admin can log in without organizationSlug", async () => {
    mockQuery.mockImplementation(standardMock({ globalUser: SUPER_ADMIN }));

    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      // No organizationSlug
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user.role).toBe("super_admin");
    expect(data.user.org).toBeUndefined();
  });

  // ── 13. Failed login no session ─────────────────────────────────────

  it("failed login does not issue a session cookie", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "wrong-password",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(401);
    expect(mockSignSession).not.toHaveBeenCalled();
  });

  // ── 14. Rate limiting uses org-scoped key ───────────────────────────

  it("rate limit identifier includes org slug", async () => {
    mockCheckLoginRateLimit.mockResolvedValue(null);
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(mockCheckLoginRateLimit).toHaveBeenCalledWith(
      `${ORG_A_SLUG}/alice@example.com`,
      expect.any(String)
    );
  });

  it("rate limit identifier is plain for super-admin (no org)", async () => {
    mockCheckLoginRateLimit.mockResolvedValue(null);
    mockQuery.mockImplementation(standardMock({ globalUser: SUPER_ADMIN }));

    await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
    }));

    expect(mockCheckLoginRateLimit).toHaveBeenCalledWith(
      "mayursuperadmin@gmail.com",
      expect.any(String)
    );
  });

  // ── 15. Deleted user excluded ───────────────────────────────────────

  it("does not authenticate a deleted user", async () => {
    // Org-scoped lookup returns nothing (deleted_at IS NULL filter excludes)
    mockQuery.mockImplementation(standardMock({ orgUser: null }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(401);
  });

  // ── SQL scoping verification ────────────────────────────────────────

  it("org-scoped query includes organization_id in WHERE clause", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    // Find the user lookup query
    const userCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("FROM users") &&
        c[0].includes("notification_preferences") &&
        c[0].includes("organization_id")
    );
    expect(userCall).toBeDefined();
    // Second param ($2) should be the org UUID
    expect(userCall?.[1]?.[1]).toBe(ORG_A_ID);
  });

  it("org-scoped query includes deleted_at IS NULL", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    const userCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("FROM users") &&
        c[0].includes("deleted_at IS NULL")
    );
    expect(userCall).toBeDefined();
  });

  // ══════════════════════════════════════════════════════════════════════
  // Hardening: account enumeration (Finding 1)
  // ══════════════════════════════════════════════════════════════════════

  it("employee email without org slug returns same 401 as unknown email", async () => {
    // Path B restricts to organization_id IS NULL — employee is never found.
    // Both an employee email and a nonexistent email must return identical 401.
    mockQuery.mockImplementation(standardMock({ globalUser: null }));

    const resEmployee = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
    }));
    const resUnknown = await POST(loginReq({
      identifier: "nobody@example.com",
      password: "anything",
    }));

    expect(resEmployee.status).toBe(401);
    expect(resUnknown.status).toBe(401);
    const bodyA = await resEmployee.json();
    const bodyB = await resUnknown.json();
    expect(bodyA.message).toBe("Invalid credentials.");
    expect(bodyB.message).toBe("Invalid credentials.");
  });

  // ══════════════════════════════════════════════════════════════════════
  // Hardening: inactive-account normalization (Finding 2)
  // ══════════════════════════════════════════════════════════════════════

  it("inactive user with correct password returns generic 401", async () => {
    const INACTIVE_USER = { ...USER_A, is_active: false };
    mockQuery.mockImplementation(standardMock({ orgUser: INACTIVE_USER }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data.message).toBe("Invalid credentials.");
  });

  it("inactive user with incorrect password returns same generic 401", async () => {
    const INACTIVE_USER = { ...USER_A, is_active: false };
    mockQuery.mockImplementation(standardMock({ orgUser: INACTIVE_USER }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "wrong-password",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(401);
    const data = await res.json();
    expect(data.message).toBe("Invalid credentials.");
  });

  it("inactive user never receives a session cookie or session record", async () => {
    const INACTIVE_USER = { ...USER_A, is_active: false };
    mockQuery.mockImplementation(standardMock({ orgUser: INACTIVE_USER }));

    await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    // signSession is never called
    expect(mockSignSession).not.toHaveBeenCalled();
    // No INSERT INTO employee_sessions
    const sessionInsert = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].includes("INSERT INTO employee_sessions")
    );
    expect(sessionInsert).toBeUndefined();
  });

  // ══════════════════════════════════════════════════════════════════════
  // Hardening: deterministic super-admin fallback (Finding 3)
  // ══════════════════════════════════════════════════════════════════════

  it("super-admin logs in when a tenant employee has the same email", async () => {
    // Both SUPER_ADMIN and USER_A have different emails in test data,
    // so create a collision scenario with a custom mock.
    const COLLIDING_EMPLOYEE = {
      ...USER_A,
      email: "mayursuperadmin@gmail.com", // same as super-admin
    };

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return orgResolver(params?.[0]);
      // Path B: organization_id IS NULL — only the super-admin matches
      if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("notification_preferences")) {
        return [SUPER_ADMIN];
      }
      // Path A: org-scoped — returns the employee
      if (s.includes("FROM users") && s.includes("organization_id = $2") && s.includes("notification_preferences")) {
        return [COLLIDING_EMPLOYEE];
      }
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    // Super-admin login (no org slug) must succeed
    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user.role).toBe("super_admin");
    expect(data.user.org).toBeUndefined();
  });

  it("normal employee cannot authenticate through Path B", async () => {
    // Even if the employee email is provided without an org slug,
    // Path B's organization_id IS NULL filter excludes them.
    mockQuery.mockImplementation(standardMock({ globalUser: null }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      // No organizationSlug — hits Path B
    }));

    expect(res.status).toBe(401);

    // Verify Path B query includes organization_id IS NULL
    const pathBCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("FROM users") &&
        c[0].includes("organization_id IS NULL") &&
        c[0].includes("notification_preferences")
    );
    expect(pathBCall).toBeDefined();
  });

  it("super-admin still passes existing revocation checks", async () => {
    // Super-admin logs in through Path B — verify the session is signed
    // with the correct claims (no org, correct role and id).
    mockQuery.mockImplementation(standardMock({ globalUser: SUPER_ADMIN }));

    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
    }));

    expect(res.status).toBe(200);
    expect(mockSignSession).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "75",
        role: "super_admin",
        org: undefined,
      })
    );
  });

  it("org-scoped employee login remains unaffected by Path B changes", async () => {
    // Path A is unchanged: org slug → org-scoped lookup → password → session.
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10");
    expect(data.user.org).toBe(ORG_A_ID);

    // Verify Path A query uses organization_id = $2, not IS NULL
    const pathACall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("FROM users") &&
        c[0].includes("organization_id = $2") &&
        c[0].includes("notification_preferences")
    );
    expect(pathACall).toBeDefined();
  });

  // ══════════════════════════════════════════════════════════════════════
  // Super-admin fallback tests (SA1–SA12)
  // ══════════════════════════════════════════════════════════════════════

  // SA1: Super-admin logs in after selecting an active org from dropdown
  it("super-admin can log in after selecting an active organization", async () => {
    // No employee exists in org-alpha with the super-admin's email,
    // so Path A returns empty → Path B finds the super-admin.
    mockQuery.mockImplementation(standardMock({ orgUser: null, globalUser: SUPER_ADMIN }));

    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user.role).toBe("super_admin");
  });

  // SA2: Super-admin session always has org:undefined even when org slug was provided
  it("super-admin session has org:undefined even when org slug was provided", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: null, globalUser: SUPER_ADMIN }));

    await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(mockSignSession).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "75",
        role: "super_admin",
        org: undefined,
      })
    );
  });

  // SA3: Path B SQL includes role normalization filter
  it("Path B SQL enforces super-admin role in query", async () => {
    mockQuery.mockImplementation(standardMock({ globalUser: SUPER_ADMIN }));

    await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
    }));

    const pathBCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("organization_id IS NULL") &&
        c[0].includes("notification_preferences")
    );
    expect(pathBCall).toBeDefined();
    // Verify role normalization is in the SQL text
    const sql = pathBCall![0] as string;
    expect(sql).toContain("LOWER(BTRIM(REPLACE(u.role");
    expect(sql).toContain("super admin");
  });

  // SA4: Non-super-admin NULL-org user cannot authenticate through Path B
  it("non-super-admin NULL-org user is blocked by Path B role filter", async () => {
    // The mock returns NULL_ORG_NON_SA for Path B, but in production the
    // SQL role check would exclude this row. We verify the SQL contains
    // the role filter, then simulate the production behavior by returning
    // an empty result (since the DB would filter it out).
    mockQuery.mockImplementation(standardMock({ globalUser: null }));

    const res = await POST(loginReq({
      identifier: "rogue@example.com",
      password: "rogue-pass",
    }));

    expect(res.status).toBe(401);

    // Also verify Path B SQL text has the role check
    const pathBCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("organization_id IS NULL") &&
        c[0].includes("BTRIM(REPLACE")
    );
    expect(pathBCall).toBeDefined();
  });

  // SA5: Identity collision — employee and super-admin share email,
  //      employee password fails, Path B fallback succeeds for super-admin
  it("super-admin fallback succeeds when employee password fails (identity collision)", async () => {
    const COLLIDING_EMPLOYEE = {
      ...USER_A,
      email: "mayursuperadmin@gmail.com",
      password: "employee-password",
    };

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return orgResolver(params?.[0]);
      if (s.includes("FROM users") && s.includes("organization_id = $2") && s.includes("notification_preferences")) {
        return [COLLIDING_EMPLOYEE];
      }
      if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("notification_preferences")) {
        return [SUPER_ADMIN];
      }
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    // Password is super-admin's, not the employee's
    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user.role).toBe("super_admin");
    expect(data.user.org).toBeUndefined();
  });

  // SA6: Identity collision — employee password takes priority when it matches
  it("employee takes priority over super-admin when employee password matches", async () => {
    const COLLIDING_EMPLOYEE = {
      ...USER_A,
      email: "mayursuperadmin@gmail.com",
      password: "shared-pass",
    };
    const SA_WITH_SHARED = {
      ...SUPER_ADMIN,
      password: "shared-pass",
    };

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return orgResolver(params?.[0]);
      if (s.includes("FROM users") && s.includes("organization_id = $2") && s.includes("notification_preferences")) {
        return [COLLIDING_EMPLOYEE];
      }
      if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("notification_preferences")) {
        return [SA_WITH_SHARED];
      }
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "shared-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    // Employee wins because Path A succeeds first
    expect(data.user._id).toBe("10");
    expect(data.user.org).toBe(ORG_A_ID);
  });

  // SA7: Super-admin rate limit key is plain identifier when org is selected
  it("checks plain-identifier rate limit when org slug is provided", async () => {
    mockCheckLoginRateLimit.mockResolvedValue(null);
    mockQuery.mockImplementation(standardMock({ orgUser: null, globalUser: SUPER_ADMIN }));

    await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_A_SLUG,
    }));

    // Should have been called with BOTH the org-scoped key AND the plain key
    expect(mockCheckLoginRateLimit).toHaveBeenCalledWith(
      `${ORG_A_SLUG}/mayursuperadmin@gmail.com`,
      expect.any(String)
    );
    expect(mockCheckLoginRateLimit).toHaveBeenCalledWith(
      "mayursuperadmin@gmail.com",
      expect.any(String)
    );
  });

  // SA8: Super-admin rate limit is consistent across different org selections
  it("plain-identifier rate limit blocks super-admin across different orgs", async () => {
    // First call: org-scoped key passes, plain-identifier key is BLOCKED
    mockCheckLoginRateLimit.mockImplementation(async (key: string) => {
      if (key === "mayursuperadmin@gmail.com") {
        return { blocked: true, retryAfterSeconds: 300 };
      }
      return null;
    });

    mockQuery.mockImplementation(standardMock({ orgUser: null, globalUser: SUPER_ADMIN }));

    // Even though org-alpha's rate limit is fine, the plain-identifier
    // bucket is exhausted — request is rejected.
    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(429);
  });

  // SA9: Path A failure is logged before Path B fallback
  it("logs Path A failure before attempting Path B fallback", async () => {
    const { handleFailedLogin } = await import("@/lib/loginNotification");
    const { writeAuditLog } = await import("@/lib/auditLog");

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return orgResolver(params?.[0]);
      if (s.includes("FROM users") && s.includes("organization_id = $2") && s.includes("notification_preferences")) {
        return [USER_A]; // Path A finds the employee
      }
      if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("notification_preferences")) {
        return [SUPER_ADMIN]; // Path B finds super-admin
      }
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    // Use super-admin's password (wrong for Path A employee)
    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "super-secret",
      organizationSlug: ORG_A_SLUG,
    }));

    // Path A failure should be logged
    expect(handleFailedLogin).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_A.id })
    );
    expect(writeAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_A.id,
        action: "login.failed",
      })
    );
  });

  // SA10: Inactive employee falls through to Path B super-admin
  it("inactive employee falls through to Path B super-admin fallback", async () => {
    const INACTIVE_EMPLOYEE = { ...USER_A, is_active: false, email: "mayursuperadmin@gmail.com" };

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return orgResolver(params?.[0]);
      if (s.includes("FROM users") && s.includes("organization_id = $2") && s.includes("notification_preferences")) {
        return [INACTIVE_EMPLOYEE];
      }
      if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("notification_preferences")) {
        return [SUPER_ADMIN];
      }
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    const res = await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user.role).toBe("super_admin");
    expect(data.user.org).toBeUndefined();
  });

  // SA11: Super-admin via org slug does not create org-scoped session
  it("super-admin session via org slug has NULL organization_id", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: null, globalUser: SUPER_ADMIN }));

    await POST(loginReq({
      identifier: "mayursuperadmin@gmail.com",
      password: "super-secret",
      organizationSlug: ORG_B_SLUG,
    }));

    // signSession must receive org:undefined (from NULL organization_id)
    expect(mockSignSession).toHaveBeenCalledWith(
      expect.objectContaining({ org: undefined })
    );

    // The employee_sessions INSERT uses u.organization_id from the users
    // table, so it will be NULL for the super-admin row.
    const sessionInsert = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].includes("INSERT INTO employee_sessions")
    );
    expect(sessionInsert).toBeDefined();
    // First param ($1) is user.id = 75 (super-admin)
    expect(sessionInsert?.[1]?.[0]).toBe(75);
  });

  // SA12: Employee login is completely unaffected by the fallback restructuring
  it("employee login with correct password never triggers Path B", async () => {
    mockQuery.mockImplementation(standardMock({ orgUser: USER_A, globalUser: SUPER_ADMIN }));

    const res = await POST(loginReq({
      identifier: "alice@example.com",
      password: "alice-pass",
      organizationSlug: ORG_A_SLUG,
    }));

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.user._id).toBe("10");
    expect(data.user.org).toBe(ORG_A_ID);

    // Path B query should NOT have been executed (Path A succeeded)
    const pathBCall = mockQuery.mock.calls.find(
      (c) => typeof c[0] === "string" &&
        c[0].includes("FROM users") &&
        c[0].includes("organization_id IS NULL") &&
        c[0].includes("notification_preferences")
    );
    expect(pathBCall).toBeUndefined();
  });
});
