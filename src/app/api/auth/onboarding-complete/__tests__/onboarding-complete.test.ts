// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

let mockSession: any = null;
let mockQueryCalls: { sql: string; params: any[] }[] = [];

vi.mock("@/lib/serverAuth", () => ({
  getServerSession: vi.fn(async () => mockSession),
}));

vi.mock("@/lib/db", () => ({
  query: vi.fn(async (sql: string, params: any[]) => {
    mockQueryCalls.push({ sql, params });
    return [];
  }),
}));

import { POST } from "../route";

function makeReq() {
  return new Request("http://localhost/api/auth/onboarding-complete", {
    method: "POST",
  });
}

describe("POST /api/auth/onboarding-complete", () => {
  beforeEach(() => {
    mockSession = null;
    mockQueryCalls = [];
    vi.clearAllMocks();
  });

  it("returns 401 when not authenticated", async () => {
    mockSession = null;
    const res = await POST(makeReq());
    expect(res.status).toBe(401);
  });

  it("returns 401 when session has no _id", async () => {
    mockSession = { role: "admin" };
    const res = await POST(makeReq());
    expect(res.status).toBe(401);
  });

  it("marks onboarding complete for authenticated user", async () => {
    mockSession = { _id: "42", role: "admin" };
    const res = await POST(makeReq());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);

    expect(mockQueryCalls.length).toBe(1);
    expect(mockQueryCalls[0].sql).toContain("onboarding_completed_at");
    expect(mockQueryCalls[0].params).toEqual([42]);
  });

  it("only updates if onboarding_completed_at IS NULL (idempotent)", async () => {
    mockSession = { _id: "7", role: "receptionist" };
    await POST(makeReq());
    expect(mockQueryCalls[0].sql).toContain("AND onboarding_completed_at IS NULL");
  });

  it("returns 401 for non-numeric _id", async () => {
    mockSession = { _id: "not-a-number", role: "admin" };
    const res = await POST(makeReq());
    expect(res.status).toBe(401);
  });
});
