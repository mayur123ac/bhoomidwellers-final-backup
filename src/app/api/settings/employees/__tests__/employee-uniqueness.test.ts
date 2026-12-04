// @vitest-environment node
//
// Tests for organization-scoped employee email/username uniqueness in
// /api/settings/employees (the Settings panel endpoint).
//
// Covers:
//   1.  Same-org duplicate email rejected (POST)
//   2.  Cross-org duplicate email accepted (POST)
//   3.  Case-insensitive email collision rejected (POST)
//   4.  PATCH unchanged email succeeds
//   5.  PATCH conflicting email rejected (409)
//   6.  Cross-tenant employee modification rejected (PATCH)
//   7.  Postgres 23505 returns 409 (POST)
//   8.  Postgres 23505 returns 409 (PATCH)
//   9.  Super-admin NULL-org bypasses org-scoped email check (POST)
//  10.  Soft-deleted employee does not block new creation (POST)
//  11.  Missing organization context — super-admin can still create

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Hoisted mocks ────────────────────────────────────────────────────────────

let mockSession: any = null;
let mockUserId: number | null = null;
let mockQueryResults: any;
let mockQueryCalls: { sql: string; params: any[] }[] = [];

vi.mock("@/lib/serverAuth", () => ({
  requireRoles: vi.fn(async (roles: string[]) => {
    if (!mockSession) {
      return {
        ok: false,
        response: new Response(
          JSON.stringify({ success: false, message: "Unauthorized" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        ),
      };
    }
    if (!roles.some((r) => r === mockSession.role || (r === "super_admin" && mockSession.role === "super_admin"))) {
      return {
        ok: false,
        response: new Response(
          JSON.stringify({ success: false, message: "Forbidden" }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        ),
      };
    }
    return { ok: true, session: mockSession, userId: mockUserId };
  }),
  invalidateRevocationCache: vi.fn(),
}));

vi.mock("@/lib/passwordReset", () => ({
  sessionRevocationNow: vi.fn(() => new Date("2026-11-30T12:00:01Z")),
}));

vi.mock("@/lib/db", () => ({
  query: vi.fn(async (sql: string, params: any[]) => {
    mockQueryCalls.push({ sql, params });
    return typeof mockQueryResults === "function"
      ? (mockQueryResults as any)(sql, params)
      : mockQueryResults;
  }),
}));

vi.mock("@/lib/email/EmailService", () => ({
  EmailService: {
    sendEmployeeInvitation: vi.fn(async () => ({ delivered: false })),
  },
}));

vi.mock("@/lib/email/config", () => ({
  isMailConfigured: vi.fn(() => false),
  readSenderConfig: vi.fn(() => ({
    fromName: "Test", fromEmail: "t@t.com", replyTo: "t@t.com",
    supportEmail: "t@t.com", appUrl: "https://app.test.com", companyName: "Test",
  })),
}));

vi.mock("@/lib/settingsUser", () => ({
  joinName: (first: string, last: string) => [first, last].filter(Boolean).join(" "),
  avatarSrc: () => null,
  initialsFor: (name: string) => (name || "?")[0],
}));

vi.mock("@/lib/renameUserReferences", () => ({
  propagateUserRename: vi.fn(async () => {}),
}));

// ── Import after mocks ──────────────────────────────────────────────────────

import { POST, PATCH } from "../route";

const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

function adminSession(org: string | null = ORG_A) {
  mockSession = { role: "admin", org, name: "Test Admin" };
  mockUserId = 1;
}

function superAdminSession() {
  mockSession = { role: "super_admin", org: null, name: "Platform Admin" };
  mockUserId = 99;
}

function makeReq(method: string, body?: any) {
  const url = "http://localhost/api/settings/employees";
  const init: RequestInit = {
    method,
    headers: { "Content-Type": "application/json" },
  };
  if (body) init.body = JSON.stringify(body);
  return new Request(url, init) as any;
}

async function json(res: Response) {
  return res.json();
}

// ── Helpers ──────────────────────────────────────────────────────────────────

beforeEach(() => {
  mockSession = null;
  mockUserId = null;
  mockQueryResults = [];
  mockQueryCalls = [];
  vi.clearAllMocks();
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe("/api/settings/employees — org-scoped email uniqueness", () => {

  // 1. Same-org duplicate email rejected (POST)
  it("POST rejects same-org duplicate email", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) return [{ id: 50 }];
      return [];
    }) as any;

    const res = await POST(makeReq("POST", {
      firstName: "New", lastName: "Emp", email: "dupe@test.com", role: "admin",
    }));
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.message).toContain("email already exists");
  });

  // 2. Cross-org duplicate email accepted (POST)
  it("POST accepts cross-org duplicate email", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      // org-scoped check: no match within ORG_A
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) return [];
      if (sql.includes("INSERT INTO users")) return [{ id: 60 }];
      return [];
    }) as any;

    const res = await POST(makeReq("POST", {
      firstName: "Cross", lastName: "Org", email: "shared@test.com", role: "admin",
    }));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.success).toBe(true);
  });

  // 3. Case-insensitive email collision rejected (POST)
  it("POST rejects case-insensitive email collision", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) return [{ id: 50 }];
      return [];
    }) as any;

    const res = await POST(makeReq("POST", {
      firstName: "Case", lastName: "Test", email: "DUPE@TEST.COM", role: "admin",
    }));
    expect(res.status).toBe(409);
  });

  // 4. PATCH unchanged email succeeds
  it("PATCH unchanged email succeeds", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      // Ownership check
      if (sql.includes("AND organization_id =") && sql.includes("deleted_at IS NULL LIMIT 1"))
        return [{ id: 10, organization_id: ORG_A }];
      // Email conflict check — no conflict (self excluded by id != $2)
      if (sql.includes("LOWER(email)") && sql.includes("id !=")) return [];
      // Existing name/role lookup
      if (sql.includes("SELECT name, role FROM users")) return [{ name: "Old Name", role: "admin" }];
      // UPDATE
      if (sql.includes("UPDATE users SET")) return [];
      return [];
    }) as any;

    const res = await PATCH(makeReq("PATCH", {
      id: 10, firstName: "Old", lastName: "Name", email: "same@test.com", role: "admin",
    }));
    expect(res.status).toBe(200);
  });

  // 5. PATCH conflicting email rejected (409)
  it("PATCH conflicting email rejected with 409", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      // Ownership check
      if (sql.includes("AND organization_id =") && sql.includes("deleted_at IS NULL LIMIT 1"))
        return [{ id: 10, organization_id: ORG_A }];
      // Email conflict — another employee has this email
      if (sql.includes("LOWER(email)") && sql.includes("id !=")) return [{ id: 99 }];
      return [];
    }) as any;

    const res = await PATCH(makeReq("PATCH", {
      id: 10, firstName: "X", lastName: "Y", email: "taken@test.com", role: "admin",
    }));
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.message).toContain("Email");
  });

  // 6. Cross-tenant employee modification rejected (PATCH)
  it("PATCH rejects cross-tenant employee modification", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      // Ownership check fails — employee not in ORG_A
      if (sql.includes("AND organization_id =") && sql.includes("deleted_at IS NULL LIMIT 1"))
        return [];
      return [];
    }) as any;

    const res = await PATCH(makeReq("PATCH", {
      id: 20, firstName: "Hacked", lastName: "Name", email: "h@test.com",
    }));
    expect(res.status).toBe(404);
  });

  // 7. Postgres 23505 returns 409 (POST)
  it("POST catches Postgres 23505 and returns 409", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) return [];
      if (sql.includes("INSERT INTO users")) {
        const err: any = new Error("unique_violation");
        err.code = "23505";
        err.constraint = "users_org_email_unique_idx";
        throw err;
      }
      return [];
    }) as any;

    const res = await POST(makeReq("POST", {
      firstName: "Race", lastName: "Cond", email: "race@test.com", role: "admin",
    }));
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.message).toContain("email");
  });

  // 8. Postgres 23505 returns 409 (PATCH)
  it("PATCH catches Postgres 23505 and returns 409", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      if (sql.includes("AND organization_id =") && sql.includes("deleted_at IS NULL LIMIT 1"))
        return [{ id: 10, organization_id: ORG_A }];
      if (sql.includes("LOWER(email)") && sql.includes("id !=")) return [];
      if (sql.includes("SELECT name, role FROM users")) return [{ name: "Old", role: "admin" }];
      if (sql.includes("UPDATE users SET")) {
        const err: any = new Error("unique_violation");
        err.code = "23505";
        err.constraint = "users_org_username_unique_idx";
        throw err;
      }
      return [];
    }) as any;

    const res = await PATCH(makeReq("PATCH", {
      id: 10, firstName: "X", lastName: "Y", email: "x@test.com", role: "admin",
    }));
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.message).toContain("username");
  });

  // 9. Super-admin NULL-org bypasses org-scoped email check (POST)
  it("POST by super-admin with null org skips org-scoped check", async () => {
    superAdminSession();
    mockQueryResults = vi.fn(async (sql: string) => {
      // The org-scoped check should NOT run because orgId is null
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) {
        throw new Error("Should not run org-scoped email check for super-admin with null org");
      }
      if (sql.includes("INSERT INTO users")) return [{ id: 70 }];
      return [];
    }) as any;

    const res = await POST(makeReq("POST", {
      firstName: "Platform", lastName: "User", email: "platform@test.com", role: "admin",
    }));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.success).toBe(true);
  });

  // 10. Soft-deleted employee does not block new creation
  it("POST allows email of soft-deleted employee", async () => {
    adminSession(ORG_A);
    mockQueryResults = vi.fn(async (sql: string) => {
      // The duplicate check includes deleted_at IS NULL, so soft-deleted won't match
      if (sql.includes("LOWER(email)") && sql.includes("organization_id") && sql.includes("deleted_at IS NULL"))
        return [];
      if (sql.includes("INSERT INTO users")) return [{ id: 80 }];
      return [];
    }) as any;

    const res = await POST(makeReq("POST", {
      firstName: "Reuse", lastName: "Email", email: "deleted@test.com", role: "admin",
    }));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.success).toBe(true);
  });

  // 11. POST email check uses session org, not request body
  it("POST email check uses authenticated orgId from session", async () => {
    adminSession(ORG_A);
    mockQueryCalls = [];
    mockQueryResults = vi.fn(async (sql: string) => {
      if (sql.includes("LOWER(email)") && sql.includes("organization_id")) return [{ id: 1 }];
      return [];
    }) as any;

    await POST(makeReq("POST", {
      firstName: "X", lastName: "Y", email: "x@test.com", role: "admin",
      organizationId: ORG_B, // attempt to override — must be ignored
    }));

    // The email duplicate query must use ORG_A (from session), not ORG_B
    const emailQuery = mockQueryCalls.find(
      (c) => c.sql.includes("LOWER(email)") && c.sql.includes("organization_id")
    );
    expect(emailQuery).toBeTruthy();
    expect(emailQuery!.params).toContain(ORG_A);
    expect(emailQuery!.params).not.toContain(ORG_B);
  });
});
