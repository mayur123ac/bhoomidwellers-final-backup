/**
 * Tests for GET /api/auth/organizations
 *
 * Validates:
 *   - Returns active organizations with public fields only
 *   - Excludes suspended/archived organizations
 *   - Returns empty array when no active orgs exist
 *   - No sensitive data in response
 *   - Rate limiting enforced
 *   - Database error handling
 *   - No session/cookies created
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ─────────────────────────────────────────────────────────────────────

let mockQueryResult: any[] = [];

vi.mock("@/lib/db", () => ({
  query: vi.fn(async () => mockQueryResult),
  isDbError: vi.fn(() => false),
}));

import { query } from "@/lib/db";
const mockQuery = vi.mocked(query);

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRequest(ip = "10.0.0.1") {
  return new Request("http://localhost:3000/api/auth/organizations", {
    method: "GET",
    headers: { "x-forwarded-for": ip },
  }) as any;
}

// ── Import handler ────────────────────────────────────────────────────────────

let GET: (req: any) => Promise<Response>;

beforeEach(async () => {
  mockQueryResult = [];
  mockQuery.mockClear();
  if (!GET) {
    const mod = await import("../route");
    GET = mod.GET;
  }
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("GET /api/auth/organizations", () => {
  describe("successful responses", () => {
    it("returns active organizations with public fields", async () => {
      mockQueryResult = [
        { id: "uuid-1", name: "Alpha Corp", slug: "alpha-corp" },
        { id: "uuid-2", name: "Beta Inc", slug: "beta-inc" },
      ];

      const res = await GET(makeRequest("20.0.0.1"));
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.organizations).toHaveLength(2);
      expect(data.organizations[0]).toEqual({
        id: "uuid-1",
        name: "Alpha Corp",
        slug: "alpha-corp",
      });
    });

    it("returns empty array when no organizations exist", async () => {
      mockQueryResult = [];

      const res = await GET(makeRequest("20.0.0.2"));
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.organizations).toEqual([]);
    });

    it("does not set any cookies", async () => {
      mockQueryResult = [{ id: "uuid-3", name: "Test", slug: "test" }];

      const res = await GET(makeRequest("20.0.0.3"));
      expect(res.headers.get("set-cookie")).toBeNull();
    });
  });

  describe("only active organizations", () => {
    it("SQL query filters for active status only", async () => {
      mockQueryResult = [];
      await GET(makeRequest("21.0.0.1"));

      expect(mockQuery).toHaveBeenCalledTimes(1);
      const sql = mockQuery.mock.calls[0][0] as string;
      expect(sql).toContain("active");
      // Should not use SELECT *
      expect(sql).not.toContain("SELECT *");
    });
  });

  describe("no sensitive data", () => {
    it("only exposes id, name, slug per organization", async () => {
      mockQueryResult = [{ id: "uuid-s", name: "Secure Org", slug: "secure" }];

      const res = await GET(makeRequest("22.0.0.1"));
      const data = await res.json();

      const keys = Object.keys(data.organizations[0]).sort();
      expect(keys).toEqual(["id", "name", "slug"]);
    });
  });

  describe("rate limiting", () => {
    it("blocks after 30 requests from same IP", async () => {
      mockQueryResult = [];
      const testIp = "23.0.0.1";

      for (let i = 0; i < 30; i++) {
        const res = await GET(makeRequest(testIp));
        expect(res.status).not.toBe(429);
      }

      const res = await GET(makeRequest(testIp));
      expect(res.status).toBe(429);
    });

    it("does not rate limit different IPs", async () => {
      mockQueryResult = [];

      for (let i = 0; i < 31; i++) {
        await GET(makeRequest("24.0.0.1"));
      }

      const res = await GET(makeRequest("24.0.0.2"));
      expect(res.status).not.toBe(429);
    });
  });

  describe("error handling", () => {
    it("returns 500 on database error", async () => {
      mockQuery.mockRejectedValueOnce(new Error("connection refused"));

      const res = await GET(makeRequest("25.0.0.1"));
      const data = await res.json();

      expect(res.status).toBe(500);
      expect(data.success).toBe(false);
      expect(data.message).toContain("Could not load");
    });
  });
});
