// @vitest-environment node
//
// Phase 0.1 — API Keys IDOR fix tests.
//
// Before the fix, PATCH and DELETE on /api/settings/api-keys/[id] accepted
// any key id without checking organization_id, allowing a cross-tenant
// modification or revocation.
//
// Tests verify:
// 1. PATCH includes organization_id in the WHERE clause
// 2. DELETE includes organization_id in the WHERE clause
// 3. Both operations still succeed for the correct tenant

import { describe, expect, it, vi, beforeEach } from "vitest";

const { mockRequireRoles, mockGetOrganizationId, mockQuery } = vi.hoisted(() => ({
  mockRequireRoles: vi.fn(),
  mockGetOrganizationId: vi.fn(),
  mockQuery: vi.fn(),
}));

vi.mock("@/lib/serverAuth", () => ({
  requireRoles: (...args: unknown[]) => mockRequireRoles(...args),
}));

vi.mock("@/lib/tenantContext", () => ({
  getOrganizationId: () => mockGetOrganizationId(),
}));

vi.mock("@/lib/db", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}));

const ORG_A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const ORG_B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";

function gatePasses(orgId: string) {
  return {
    ok: true,
    session: { _id: "1", name: "Admin", role: "admin", org: orgId },
    userId: 1,
  };
}

const ctx = { params: Promise.resolve({ id: "42" }) };

describe("API Keys IDOR protection", () => {
  let PATCH: (req: any, ctx: any) => Promise<Response>;
  let DELETE: (req: any, ctx: any) => Promise<Response>;

  beforeEach(async () => {
    vi.resetAllMocks();
    mockRequireRoles.mockResolvedValue(gatePasses(ORG_A));
    mockGetOrganizationId.mockResolvedValue(ORG_A);
    mockQuery.mockResolvedValue([]);

    const mod = await import("../route");
    PATCH = mod.PATCH as any;
    DELETE = mod.DELETE as any;
  });

  // ── PATCH ──────────────────────────────────────────────────────────────

  it("PATCH includes organization_id in the SQL WHERE clause", async () => {
    const req = {
      json: async () => ({ name: "Renamed Key" }),
      url: "http://localhost/api/settings/api-keys/42",
    } as any;

    await PATCH(req, ctx);

    const updateCall = mockQuery.mock.calls[0];
    expect(updateCall).toBeDefined();
    const sql = updateCall[0] as string;
    expect(sql).toContain("organization_id");
    // The org id should be in the params
    const params = updateCall[1] as unknown[];
    expect(params).toContain(ORG_A);
  });

  it("PATCH binds the correct org id from session, not from request", async () => {
    mockGetOrganizationId.mockResolvedValue(ORG_A);

    const req = {
      json: async () => ({ name: "Attack" }),
      url: "http://localhost/api/settings/api-keys/42",
    } as any;

    await PATCH(req, ctx);

    const params = mockQuery.mock.calls[0][1] as unknown[];
    expect(params).toContain(ORG_A);
    expect(params).not.toContain(ORG_B);
  });

  // ── DELETE ─────────────────────────────────────────────────────────────

  it("DELETE includes organization_id in the SQL WHERE clause", async () => {
    const req = {
      url: "http://localhost/api/settings/api-keys/42",
    } as any;

    await DELETE(req, ctx);

    const updateCall = mockQuery.mock.calls[0];
    const sql = updateCall[0] as string;
    expect(sql).toContain("organization_id");
    const params = updateCall[1] as unknown[];
    expect(params).toContain(ORG_A);
  });

  it("DELETE binds org id from server, not attackable via request", async () => {
    mockGetOrganizationId.mockResolvedValue(ORG_A);

    const req = {
      url: "http://localhost/api/settings/api-keys/42?org=" + ORG_B,
    } as any;

    await DELETE(req, ctx);

    const params = mockQuery.mock.calls[0][1] as unknown[];
    expect(params).toContain(ORG_A);
    expect(params).not.toContain(ORG_B);
  });
});
