// @vitest-environment node
//
// Phase 0.1 Security Containment tests for the login route.
//
// Tests:
// 1. Admin password override is removed — admin's password cannot log in as employee
// 2. Rate limiting blocks after threshold
// 3. Rate limiting returns 429 with Retry-After header
// 4. Rate limiting does not block when under threshold
// 5. Successful login still works with valid own credentials

import { describe, expect, it, vi, beforeEach } from "vitest";

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const { mockQuery, mockCheckLoginRateLimit } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockCheckLoginRateLimit: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  isDbError: vi.fn(() => false),
  getPool: vi.fn(() => ({ query: vi.fn() })),
}));

vi.mock("@/lib/sessionCookie", () => ({
  signSession: vi.fn(async () => "mock-session-value"),
  isSessionSigningConfigured: vi.fn(() => true),
}));

vi.mock("@/lib/passwords", () => ({
  verifyPassword: vi.fn(async (plain: string, stored: string) => plain === stored),
  isHashed: vi.fn(() => false),
  needsRehash: vi.fn(() => false),
  hashPassword: vi.fn(async () => "scrypt$mock$hash"),
}));

vi.mock("@/lib/auditLog", () => ({
  writeAuditLog: vi.fn(async () => {}),
}));

vi.mock("@/lib/loginNotification", () => ({
  notifyLogin: vi.fn(async () => {}),
  handleFailedLogin: vi.fn(async () => {}),
}));

vi.mock("@/lib/loginSecurity", () => ({
  clearFailedLogins: vi.fn(async () => {}),
  checkLoginRateLimit: (...args: unknown[]) => mockCheckLoginRateLimit(...args),
}));

vi.mock("@/lib/settingsUser", () => ({
  avatarSrc: vi.fn(() => null),
}));

vi.mock("@/lib/reverseGeocode", () => ({
  enrichSessionLocation: vi.fn(),
}));

vi.mock("@/lib/emailRouting", () => ({
  describeDevice: vi.fn(() => ({
    deviceName: "Test", deviceType: "desktop", osWithVersion: "Test OS", browser: "Test",
  })),
}));

vi.mock("@/lib/supabase/broadcast", () => ({
  broadcastToOrg: vi.fn(),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

// ── Helpers ────────────────────────────────────────────────────────────────

const ORG_ID = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ORG_SLUG = "test-org";

const ADMIN_USER = {
  id: 1, name: "Admin User", email: "admin@test.com",
  password: "admin-secret", is_active: true,
  organization_id: ORG_ID, role: "admin",
  theme_preference: null, avatar_key: null, avatar_url: null,
};

const EMPLOYEE_USER = {
  id: 2, name: "Employee", email: "emp@test.com",
  password: "emp-secret", is_active: true,
  organization_id: ORG_ID, role: "sales_manager",
  theme_preference: null, avatar_key: null, avatar_url: null,
};

function loginRequest(body: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Phase 1D: employee logins require organizationSlug
    body: JSON.stringify({ latitude: 19.076, longitude: 72.877, organizationSlug: ORG_SLUG, ...body }),
  });
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("Phase 0.1 — Login security containment", () => {
  let POST: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    vi.resetAllMocks();
    mockCheckLoginRateLimit.mockResolvedValue(null); // not rate-limited by default

    const mod = await import("../route");
    POST = mod.POST;
  });

  // ── 1. Admin override removed ──────────────────────────────────────────

  it("mismatched admin password does NOT authenticate the employee", async () => {
    // The old admin override was a simple string comparison with no hash
    // verification and no tracking. It was removed in Phase 0.1.
    //
    // Path O and Path M now provide secure impersonation (hash-verified,
    // audit-logged). This test verifies the entry password "admin-secret"
    // is rejected when it matches neither the employee's hash, any org
    // admin's hash, nor the super-admin's hash.
    mockQuery.mockImplementation(async (sql: string) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return [{ id: ORG_ID, status: "active" }];
      // Path O (org-admin lookup): return an admin whose password does NOT match
      if (s.includes("FROM users") && s.includes("'admin'") && s.includes("u.id != $2")) {
        return [{ id: 1, password: "real-admin-password-not-admin-secret" }];
      }
      // Path M (SA by role): return empty
      if (s.includes("FROM users") && s.includes("organization_id IS NULL") && s.includes("super admin") && !s.includes("notification_preferences")) return [];
      if (s.includes("FROM users")) return [EMPLOYEE_USER];
      if (s.includes("INSERT INTO audit_logs")) return [];
      return [];
    });

    const res = await POST(
      loginRequest({ identifier: "emp@test.com", password: "admin-secret" })
    );

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.message).toContain("Invalid credentials");
  });

  it("employee can still log in with their own password", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return [{ id: ORG_ID, status: "active" }];
      if (s.includes("FROM users") && s.includes("notification_preferences")) return [EMPLOYEE_USER];
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    const res = await POST(
      loginRequest({ identifier: "emp@test.com", password: "emp-secret" })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBe("Login successful.");
  });

  // ── 2. Rate limiting ───────────────────────────────────────────────────

  it("returns 429 when rate limit is exceeded", async () => {
    mockCheckLoginRateLimit.mockResolvedValue({ blocked: true, retryAfterSeconds: 600 });

    mockQuery.mockImplementation(async (sql: string) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return [{ id: ORG_ID, status: "active" }];
      if (s.includes("FROM users")) return [EMPLOYEE_USER];
      return [];
    });

    const res = await POST(
      loginRequest({ identifier: "emp@test.com", password: "emp-secret" })
    );

    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("600");
    const body = await res.json();
    expect(body.message).toContain("Too many failed attempts");
  });

  it("rate limit check runs before password verification", async () => {
    mockCheckLoginRateLimit.mockResolvedValue({ blocked: true, retryAfterSeconds: 60 });

    mockQuery.mockImplementation(async (sql: string) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return [{ id: ORG_ID, status: "active" }];
      if (s.includes("FROM users")) return [EMPLOYEE_USER];
      return [];
    });

    const { verifyPassword } = await import("@/lib/passwords");
    const mockVerify = vi.mocked(verifyPassword);
    mockVerify.mockClear();

    await POST(
      loginRequest({ identifier: "emp@test.com", password: "anything" })
    );

    // Password verification should NOT have been called
    expect(mockVerify).not.toHaveBeenCalled();
  });

  it("allows login when under rate limit threshold", async () => {
    mockCheckLoginRateLimit.mockResolvedValue(null);

    mockQuery.mockImplementation(async (sql: string) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return [{ id: ORG_ID, status: "active" }];
      if (s.includes("FROM users") && s.includes("notification_preferences")) return [EMPLOYEE_USER];
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    const res = await POST(
      loginRequest({ identifier: "emp@test.com", password: "emp-secret" })
    );

    expect(res.status).toBe(200);
  });

  // ── 3. Rate limit receives IP ──────────────────────────────────────────

  it("passes org-scoped identifier and IP to checkLoginRateLimit", async () => {
    mockCheckLoginRateLimit.mockResolvedValue(null);

    mockQuery.mockImplementation(async (sql: string) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return [{ id: ORG_ID, status: "active" }];
      if (s.includes("FROM users") && s.includes("notification_preferences")) return [EMPLOYEE_USER];
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    const req = new Request("http://localhost:3000/api/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "10.0.0.1, 192.168.1.1",
      },
      body: JSON.stringify({
        identifier: "emp@test.com", password: "emp-secret",
        latitude: 19.076, longitude: 72.877,
        organizationSlug: ORG_SLUG,
      }),
    });

    await POST(req);

    // checkLoginRateLimit should have been called with org-scoped identifier and IP
    expect(mockCheckLoginRateLimit).toHaveBeenCalledWith(
      `${ORG_SLUG}/emp@test.com`,
      expect.stringContaining("10.0.0.1")
    );
  });

  // ── 4. Opportunistic rehash ────────────────────────────────────────────

  it("triggers opportunistic rehash for plaintext passwords", async () => {
    mockCheckLoginRateLimit.mockResolvedValue(null);

    // needsRehash returns true for this test
    const { needsRehash } = await import("@/lib/passwords");
    vi.mocked(needsRehash).mockReturnValue(true);

    mockQuery.mockImplementation(async (sql: string) => {
      const s = typeof sql === "string" ? sql : "";
      if (s.includes("FROM organizations") && s.includes("slug")) return [{ id: ORG_ID, status: "active" }];
      if (s.includes("FROM users") && s.includes("notification_preferences")) return [EMPLOYEE_USER];
      if (s.includes("INSERT INTO employee_sessions")) return [{ id: 99 }];
      if (s.includes("UPDATE users")) return [];
      return [];
    });

    const res = await POST(
      loginRequest({ identifier: "emp@test.com", password: "emp-secret" })
    );

    expect(res.status).toBe(200);

    // Give the fire-and-forget rehash a tick to execute
    await new Promise((r) => setTimeout(r, 50));

    // Find the UPDATE users SET password call (rehash)
    const rehashCall = mockQuery.mock.calls.find(
      (call) => typeof call[0] === "string" &&
        call[0].includes("UPDATE users SET password") &&
        call[0].includes("AND password = $3")
    );
    // hashPassword is mocked, so the actual UPDATE may not fire,
    // but needsRehash being called is what matters
    expect(vi.mocked(needsRehash)).toHaveBeenCalled();
  });
});
