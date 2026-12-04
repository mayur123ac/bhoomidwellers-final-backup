// @vitest-environment node
//
// Tests for organization-scoped employee email/username uniqueness in
// /api/employees (the old dashboard endpoint).
//
// Covers:
//   1. Same-org duplicate email rejected (POST)
//   2. Cross-org duplicate email accepted (POST)
//   3. Same-org duplicate username rejected (POST)
//   4. Cross-org duplicate username accepted (POST)
//   5. Case-insensitive email collision rejected (POST)
//   6. Case-insensitive username collision rejected (POST)
//   7. PUT unchanged email succeeds
//   8. PUT conflicting email rejected
//   9. PUT conflicting username rejected
//  10. Cross-tenant employee modification rejected (PUT)
//  11. Postgres 23505 returns 409 (POST)
//  12. Postgres 23505 returns 409 (PUT)

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Hoisted mocks ────────────────────────────────────────────────────────────

const { mockQuery, mockOrgId } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockOrgId: vi.fn(() => "org-aaa"),
}));

vi.mock("@/lib/db", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  isDbError: vi.fn(() => false),
}));

vi.mock("@/lib/tenantContext", () => ({
  getOrganizationId: () => mockOrgId(),
}));

vi.mock("@/lib/serverAuth", () => ({
  requireRole: vi.fn(async () => ({
    isAuthorized: true,
    session: { _id: "1", name: "Admin", role: "admin", isActive: true, org: "org-aaa" },
    error: null,
    status: 200,
  })),
}));

vi.mock("@/lib/passwords", () => ({
  hashPassword: vi.fn(async () => "hashed"),
  verifyPassword: vi.fn(async () => true),
  isHashed: vi.fn(() => false),
  needsRehash: vi.fn(() => false),
}));

vi.mock("@/lib/renameUserReferences", () => ({
  propagateUserRename: vi.fn(async () => {}),
}));

// ── Helpers ──────────────────────────────────────────────────────────────────

function postReq(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/employees", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function putReq(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/employees", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const VALID_POST = {
  name: "Test User",
  username: "testuser",
  email: "test@example.com",
  password: "password123",
  role: "Sales Manager",
};

// ── Tests ────────────────────────────────────────────────────────────────────

describe("/api/employees — org-scoped uniqueness", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockOrgId.mockReturnValue("org-aaa");
  });

  // ── POST ──

  it("1. rejects same-org duplicate email", async () => {
    // Email check returns a hit
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(email)")) return [{ id: 99 }];
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    const res = await POST(postReq(VALID_POST));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.message).toContain("Email");
  });

  it("2. accepts cross-org duplicate email", async () => {
    // Email and username checks pass (different org), INSERT succeeds
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) return [];
      if (sql.includes("LOWER(username)") && sql.includes("organization_id")) return [];
      if (sql.includes("INSERT")) return [{ id: 50, name: "Test", email: "test@example.com", role: "Sales Manager", organization_id: "org-aaa" }];
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    const res = await POST(postReq(VALID_POST));
    expect(res.status).toBe(201);
  });

  it("3. rejects same-org duplicate username", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(email)")) return [];
      if (sql.includes("LOWER(username)")) return [{ id: 99 }];
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    const res = await POST(postReq(VALID_POST));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.message).toContain("Username");
  });

  it("4. cross-org duplicate username accepted", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(email)")) return [];
      if (sql.includes("LOWER(username)")) return [];
      if (sql.includes("INSERT")) return [{ id: 51, name: "Test", email: "t@e.com", role: "Sales Manager", organization_id: "org-aaa" }];
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    const res = await POST(postReq(VALID_POST));
    expect(res.status).toBe(201);
  });

  it("5. rejects case-insensitive email collision", async () => {
    // The SQL uses LOWER(), so this should catch TEST@EXAMPLE.COM vs test@example.com
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) return [{ id: 99 }];
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    const res = await POST(postReq({ ...VALID_POST, email: "TEST@EXAMPLE.COM" }));
    expect(res.status).toBe(409);
  });

  it("6. rejects case-insensitive username collision", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(email)")) return [];
      if (sql.includes("LOWER(username)") && sql.includes("organization_id")) return [{ id: 99 }];
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    const res = await POST(postReq({ ...VALID_POST, username: "TESTUSER" }));
    expect(res.status).toBe(409);
  });

  // ── PUT ──

  it("7. PUT unchanged email succeeds", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      // Username conflict check — no conflict
      if (sql.includes("LOWER(username)") && sql.includes("id !=")) return [];
      // Email conflict check — no conflict (self excluded)
      if (sql.includes("LOWER(email)") && sql.includes("id !=")) return [];
      // Old name lookup
      if (sql.includes("SELECT name FROM users")) return [{ name: "Old Name" }];
      // UPDATE
      if (sql.includes("UPDATE users SET")) return [{
        id: 10, name: "Old Name", username: "u", email: "same@e.com",
        role: "Admin", is_active: true, organization_id: "org-aaa",
      }];
      return [];
    });
    const { PUT } = await import("@/app/api/employees/route");
    const res = await PUT(putReq({
      userId: 10,
      editData: { name: "Old Name", username: "u", email: "same@e.com", role: "Admin" },
    }));
    expect(res.status).toBe(200);
  });

  it("8. PUT conflicting email rejected", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(username)") && sql.includes("id !=")) return [];
      if (sql.includes("LOWER(email)") && sql.includes("id !=")) return [{ id: 99 }];
      return [];
    });
    const { PUT } = await import("@/app/api/employees/route");
    const res = await PUT(putReq({
      userId: 10,
      editData: { name: "X", email: "taken@e.com", role: "Admin" },
    }));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.message).toContain("Email");
  });

  it("9. PUT conflicting username rejected", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(username)") && sql.includes("id !=")) return [{ id: 99 }];
      return [];
    });
    const { PUT } = await import("@/app/api/employees/route");
    const res = await PUT(putReq({
      userId: 10,
      editData: { name: "X", username: "taken", role: "Admin" },
    }));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.message).toContain("Username");
  });

  it("10. cross-tenant employee modification rejected", async () => {
    // UPDATE returns 0 rows because organization_id doesn't match
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(username)") && sql.includes("id !=")) return [];
      if (sql.includes("LOWER(email)") && sql.includes("id !=")) return [];
      if (sql.includes("SELECT name FROM users")) return [];
      if (sql.includes("UPDATE users SET")) return [];
      return [];
    });
    const { PUT } = await import("@/app/api/employees/route");
    const res = await PUT(putReq({
      userId: 999,
      editData: { name: "Hacked", email: "h@e.com", role: "Admin" },
    }));
    expect(res.status).toBe(404);
  });

  // ── 23505 handling ──

  it("11. Postgres 23505 on POST returns 409", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(email)")) return [];
      if (sql.includes("LOWER(username)")) return [];
      if (sql.includes("INSERT")) {
        const err: any = new Error("unique_violation");
        err.code = "23505";
        err.constraint = "users_org_email_unique_idx";
        throw err;
      }
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    const res = await POST(postReq(VALID_POST));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.message).toContain("Email");
  });

  it("12. Postgres 23505 on PUT returns 409", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("LOWER(username)") && sql.includes("id !=")) return [];
      if (sql.includes("LOWER(email)") && sql.includes("id !=")) return [];
      if (sql.includes("SELECT name FROM users")) return [{ name: "Old" }];
      if (sql.includes("UPDATE users SET")) {
        const err: any = new Error("unique_violation");
        err.code = "23505";
        err.constraint = "users_org_username_unique_idx";
        throw err;
      }
      return [];
    });
    const { PUT } = await import("@/app/api/employees/route");
    const res = await PUT(putReq({
      userId: 10,
      editData: { name: "X", username: "dup", email: "x@e.com", role: "Admin" },
    }));
    expect(res.status).toBe(409);
    const data = await res.json();
    expect(data.message).toContain("Username");
  });

  // ── Verify org_id comes from server, not body ──

  it("email check uses server-side orgId, not request body", async () => {
    const calls: { sql: string; params: any[] }[] = [];
    mockQuery.mockImplementation(async (sql: string, params: any[]) => {
      calls.push({ sql, params });
      if (sql.includes("LOWER(email)")) return [{ id: 1 }];
      return [];
    });
    const { POST } = await import("@/app/api/employees/route");
    await POST(postReq({ ...VALID_POST, organizationId: "org-EVIL" }));
    // The email query must use "org-aaa" (from mockOrgId), not "org-EVIL"
    const emailQuery = calls.find(c => c.sql.includes("LOWER(email)"));
    expect(emailQuery).toBeTruthy();
    expect(emailQuery!.params).toContain("org-aaa");
    expect(emailQuery!.params).not.toContain("org-EVIL");
  });
});
