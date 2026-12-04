// @vitest-environment node
//
// Verifies that authentication endpoints return 503 (not 500) when the
// database is unavailable. A 503 tells the client the outage is transient
// and distinguishes it from application bugs (500) and auth failures (401).
//
// Tests:
//  1. GET /api/auth/organizations → 503 on DB error
//  2. POST /api/auth/organization/select → 503 on DB error
//  3. POST /api/auth/login → 503 on DB error
//  4. GET /api/attendance/status → 503 on DB error
//  5. DB errors are never misclassified as 401

import { describe, expect, it, vi, beforeEach } from "vitest";

// ── Hoisted mocks ────────────────────────────────────────────────────────────

const { mockQuery, mockIsDbError } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockIsDbError: vi.fn(() => true), // default: treat thrown errors as DB errors
}));

vi.mock("@/lib/db", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  isDbError: (...args: unknown[]) => mockIsDbError(...args),
  getPool: vi.fn(() => ({ query: vi.fn() })),
}));

vi.mock("@/lib/sessionCookie", () => ({
  signSession: vi.fn(async () => "mock"),
  isSessionSigningConfigured: vi.fn(() => true),
  verifySession: vi.fn(() => ({
    _id: "1", name: "Test", role: "admin", isActive: true, org: "org-uuid",
  })),
}));

vi.mock("@/lib/passwords", () => ({
  verifyPassword: vi.fn(async () => true),
  isHashed: vi.fn(() => false),
  needsRehash: vi.fn(() => false),
  hashPassword: vi.fn(async () => "hash"),
}));

vi.mock("@/lib/auditLog", () => ({ writeAuditLog: vi.fn(async () => {}) }));
vi.mock("@/lib/loginNotification", () => ({
  notifyLogin: vi.fn(async () => {}),
  handleFailedLogin: vi.fn(async () => {}),
}));
vi.mock("@/lib/loginSecurity", () => ({
  clearFailedLogins: vi.fn(async () => {}),
  checkLoginRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/settingsUser", () => ({ avatarSrc: vi.fn(() => null) }));
vi.mock("@/lib/reverseGeocode", () => ({ enrichSessionLocation: vi.fn() }));
vi.mock("@/lib/emailRouting", () => ({
  describeDevice: vi.fn(() => ({
    deviceName: "Test", deviceType: "desktop", osWithVersion: "Test", browser: "Test",
  })),
}));
vi.mock("@/lib/supabase/broadcast", () => ({ broadcastToOrg: vi.fn() }));
vi.mock("@/lib/tenantContext", () => ({
  getOrganizationId: vi.fn(async () => "org-uuid"),
}));
vi.mock("@/lib/serverAuth", () => ({
  requireRole: vi.fn(async () => ({
    isAuthorized: true,
    session: { _id: "1", name: "Test", role: "admin", isActive: true, org: "org-uuid" },
    error: null,
    status: 200,
  })),
  getSessionUserId: vi.fn(() => 1),
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

// ── Helpers ──────────────────────────────────────────────────────────────────

const DB_ERROR = new Error("Connection terminated unexpectedly");

function jsonReq(url: string, body?: Record<string, unknown>): Request {
  if (!body) {
    return new Request(url, { method: "GET" });
  }
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "1.2.3.4" },
    body: JSON.stringify(body),
  });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("503 on database unavailability", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockIsDbError.mockReturnValue(true);
    mockQuery.mockRejectedValue(DB_ERROR);
  });

  it("GET /api/auth/organizations returns 503 on DB error", async () => {
    const { GET } = await import("@/app/api/auth/organizations/route");
    const req = new Request("http://localhost/api/auth/organizations", {
      headers: { "x-forwarded-for": "1.2.3.4" },
    }) as any;

    const res = await GET(req);
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.message).toContain("temporarily unavailable");
  });

  it("POST /api/auth/organization/select returns 503 on DB error", async () => {
    const { POST } = await import("@/app/api/auth/organization/select/route");
    const req = new Request("http://localhost/api/auth/organization/select", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "1.2.3.4" },
      body: JSON.stringify({ slug: "test-org" }),
    }) as any;

    const res = await POST(req);
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.message).toContain("temporarily unavailable");
  });

  it("POST /api/auth/login returns 503 on DB error", async () => {
    const { POST } = await import("@/app/api/auth/login/route");

    const res = await POST(jsonReq("http://localhost/api/auth/login", {
      identifier: "test@example.com",
      password: "pass",
      organizationSlug: "test-org",
      latitude: 19.0,
      longitude: 72.0,
    }));

    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.message).toContain("temporarily unavailable");
  });

  it("GET /api/attendance/status returns 503 on DB error", async () => {
    // requireRole succeeds (session is valid), but the actual query fails
    const { GET } = await import("@/app/api/attendance/status/route");

    const res = await GET();
    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.message).toContain("temporarily unavailable");
  });

  it("DB error in login is never misclassified as 401", async () => {
    // The login route's org resolution query throws — this must be 503, not 401.
    const { POST } = await import("@/app/api/auth/login/route");

    const res = await POST(jsonReq("http://localhost/api/auth/login", {
      identifier: "test@example.com",
      password: "pass",
      organizationSlug: "test-org",
      latitude: 19.0,
      longitude: 72.0,
    }));

    // Must NOT be 401 (which would mean "invalid credentials")
    expect(res.status).not.toBe(401);
    // Must be 503
    expect(res.status).toBe(503);
  });
});
