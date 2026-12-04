/**
 * Tests for POST /api/auth/organization/select — Phase 1B
 *
 * Validates:
 *   - Valid slug returns public org info
 *   - Missing/empty/malformed slugs rejected
 *   - Nonexistent org returns 404
 *   - Suspended org returns 403
 *   - SQL injection attempts are safe (parameterized queries)
 *   - No session cookie created
 *   - No sensitive data in response
 *   - Rate limiting enforced
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Mocks ─────────────────────────────────────────────────────────────────────

let mockQueryResult: any[] = [];

vi.mock("@/lib/db", () => ({
  query: vi.fn(async () => mockQueryResult),
  isDbError: vi.fn(() => false),
}));

import { query } from "@/lib/db";
const mockQuery = vi.mocked(query);

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRequest(body: any, ip = "10.0.0.1") {
  return new Request("http://localhost:3000/api/auth/organization/select", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  }) as any;
}

function makeInvalidJsonRequest(ip = "10.0.0.1") {
  return new Request("http://localhost:3000/api/auth/organization/select", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": ip,
    },
    body: "not json{",
  }) as any;
}

// ── Import handler ────────────────────────────────────────────────────────────

// Use dynamic import so mocks are in place first. The module's rate-limit
// state is shared across tests in the same process, so each test suite uses
// a unique IP prefix to avoid cross-contamination.
let POST: (req: any) => Promise<Response>;

beforeEach(async () => {
  mockQueryResult = [];
  mockQuery.mockClear();
  // Re-import to reset module-level state would be ideal but vitest caches;
  // instead each test uses a distinct IP to avoid rate-limit bleed.
  if (!POST) {
    const mod = await import("../route");
    POST = mod.POST;
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Test suites ───────────────────────────────────────────────────────────────

describe("POST /api/auth/organization/select", () => {
  // ── Success ─────────────────────────────────────────────────────────────
  describe("valid organization", () => {
    it("returns public org info for a valid active slug", async () => {
      mockQueryResult = [{
        id: "uuid-123",
        name: "Bhoomi Dwellers",
        slug: "bhoomi-dwellers",
        status: "active",
      }];

      const res = await POST(makeRequest({ slug: "bhoomi-dwellers" }, "1.0.0.1"));
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.organization).toEqual({
        id: "uuid-123",
        name: "Bhoomi Dwellers",
        slug: "bhoomi-dwellers",
      });
    });

    it("normalizes slug to lowercase and trims", async () => {
      mockQueryResult = [{
        id: "uuid-456",
        name: "Test Corp",
        slug: "test-corp",
        status: "active",
      }];

      await POST(makeRequest({ slug: "  Test-Corp  " }, "1.0.0.2"));

      expect(mockQuery).toHaveBeenCalledWith(
        expect.any(String),
        ["test-corp"]
      );
    });

    it("does not include status in response", async () => {
      mockQueryResult = [{
        id: "uuid-789",
        name: "Active Org",
        slug: "active-org",
        status: "active",
      }];

      const res = await POST(makeRequest({ slug: "active-org" }, "1.0.0.3"));
      const data = await res.json();

      expect(data.organization.status).toBeUndefined();
    });

    it("does not set any cookies", async () => {
      mockQueryResult = [{
        id: "uuid-100",
        name: "No Cookie Org",
        slug: "no-cookie",
        status: "active",
      }];

      const res = await POST(makeRequest({ slug: "no-cookie" }, "1.0.0.4"));

      // NextResponse.json does not set cookies by default.
      // Verify no Set-Cookie header is present.
      expect(res.headers.get("set-cookie")).toBeNull();
    });
  });

  // ── Validation failures ─────────────────────────────────────────────────
  describe("input validation", () => {
    it("rejects missing slug", async () => {
      const res = await POST(makeRequest({}, "2.0.0.1"));
      const data = await res.json();

      expect(res.status).toBe(400);
      expect(data.success).toBe(false);
      expect(data.message).toContain("required");
    });

    it("rejects null slug", async () => {
      const res = await POST(makeRequest({ slug: null }, "2.0.0.2"));
      expect(res.status).toBe(400);
    });

    it("rejects empty string slug", async () => {
      const res = await POST(makeRequest({ slug: "" }, "2.0.0.3"));
      expect(res.status).toBe(400);
    });

    it("rejects whitespace-only slug", async () => {
      const res = await POST(makeRequest({ slug: "   " }, "2.0.0.4"));
      expect(res.status).toBe(400);
    });

    it("rejects slug with invalid characters", async () => {
      const res = await POST(makeRequest({ slug: "org with spaces" }, "2.0.0.5"));
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.message).toContain("Invalid");
    });

    it("rejects slug with uppercase after normalization that has invalid chars", async () => {
      // "My_Org" normalizes to "my_org" which still has underscores
      const res = await POST(makeRequest({ slug: "My_Org" }, "2.0.0.6"));
      expect(res.status).toBe(400);
    });

    it("rejects slug starting with hyphen", async () => {
      const res = await POST(makeRequest({ slug: "-bad-slug" }, "2.0.0.7"));
      expect(res.status).toBe(400);
    });

    it("rejects slug ending with hyphen", async () => {
      const res = await POST(makeRequest({ slug: "bad-slug-" }, "2.0.0.8"));
      expect(res.status).toBe(400);
    });

    it("rejects slug longer than 64 characters", async () => {
      const longSlug = "a".repeat(65);
      const res = await POST(makeRequest({ slug: longSlug }, "2.0.0.9"));
      expect(res.status).toBe(400);
    });

    it("rejects non-string slug", async () => {
      const res = await POST(makeRequest({ slug: 12345 }, "2.0.0.10"));
      expect(res.status).toBe(400);
    });

    it("rejects malformed JSON body", async () => {
      const res = await POST(makeInvalidJsonRequest("2.0.0.11"));
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.message).toContain("Invalid");
    });
  });

  // ── Nonexistent and inactive organizations ──────────────────────────────
  describe("nonexistent and inactive orgs", () => {
    it("returns 404 for nonexistent org", async () => {
      mockQueryResult = [];

      const res = await POST(makeRequest({ slug: "does-not-exist" }, "3.0.0.1"));
      const data = await res.json();

      expect(res.status).toBe(404);
      expect(data.success).toBe(false);
      expect(data.message).toContain("not found");
    });

    it("returns 403 for suspended org", async () => {
      mockQueryResult = [{
        id: "uuid-sus",
        name: "Suspended Corp",
        slug: "suspended-corp",
        status: "suspended",
      }];

      const res = await POST(makeRequest({ slug: "suspended-corp" }, "3.0.0.2"));
      const data = await res.json();

      expect(res.status).toBe(403);
      expect(data.success).toBe(false);
      expect(data.message).toContain("inactive");
    });

    it("returns 403 for archived org", async () => {
      mockQueryResult = [{
        id: "uuid-arc",
        name: "Archived Corp",
        slug: "archived-corp",
        status: "archived",
      }];

      const res = await POST(makeRequest({ slug: "archived-corp" }, "3.0.0.3"));
      const data = await res.json();

      expect(res.status).toBe(403);
      expect(data.success).toBe(false);
    });
  });

  // ── SQL injection safety ────────────────────────────────────────────────
  describe("SQL injection safety", () => {
    it("passes slug as parameterized value, not concatenated", async () => {
      mockQueryResult = [];
      const injection = "'; DROP TABLE organizations; --";

      // The slug format regex rejects this before it hits the DB
      const res = await POST(makeRequest({ slug: injection }, "4.0.0.1"));
      expect(res.status).toBe(400);

      // Verify query was NOT called (rejected at validation)
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it("a valid-looking slug with SQL keywords is parameterized", async () => {
      mockQueryResult = [];
      // "select-from" is a valid slug format but won't match any org
      await POST(makeRequest({ slug: "select-from" }, "4.0.0.2"));

      // Verify it reached the DB with parameterized query
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining("$1"),
        ["select-from"]
      );
    });
  });

  // ── No sensitive information ────────────────────────────────────────────
  describe("no sensitive information exposed", () => {
    it("does not expose employee information", async () => {
      mockQueryResult = [{
        id: "uuid-sec",
        name: "Secure Org",
        slug: "secure-org",
        status: "active",
      }];

      const res = await POST(makeRequest({ slug: "secure-org" }, "5.0.0.1"));
      const data = await res.json();

      // Only id, name, slug should be present
      const orgKeys = Object.keys(data.organization).sort();
      expect(orgKeys).toEqual(["id", "name", "slug"]);
    });

    it("query only selects id, name, slug, status from organizations", async () => {
      mockQueryResult = [];
      await POST(makeRequest({ slug: "any-org" }, "5.0.0.2"));

      if (mockQuery.mock.calls.length > 0) {
        const sql = mockQuery.mock.calls[0][0] as string;
        // Should not select * or other sensitive columns
        expect(sql).not.toContain("SELECT *");
        // Should select specific columns only
        expect(sql).toContain("id");
        expect(sql).toContain("name");
        expect(sql).toContain("slug");
        expect(sql).toContain("status");
      }
    });
  });

  // ── Rate limiting ───────────────────────────────────────────────────────
  describe("rate limiting", () => {
    it("blocks after 15 requests from the same IP within 1 minute", async () => {
      mockQueryResult = [];
      const testIp = "6.0.0.1";

      // First 15 should succeed (404 because no org, but not 429)
      for (let i = 0; i < 15; i++) {
        const res = await POST(makeRequest({ slug: "test-org" }, testIp));
        expect(res.status).not.toBe(429);
      }

      // 16th should be rate limited
      const res = await POST(makeRequest({ slug: "test-org" }, testIp));
      const data = await res.json();

      expect(res.status).toBe(429);
      expect(data.message).toContain("Too many requests");
    });

    it("does not rate limit different IPs", async () => {
      mockQueryResult = [];

      // Exhaust one IP
      for (let i = 0; i < 16; i++) {
        await POST(makeRequest({ slug: "test-org" }, "7.0.0.1"));
      }

      // Different IP should still work
      const res = await POST(makeRequest({ slug: "test-org" }, "7.0.0.2"));
      expect(res.status).not.toBe(429);
    });
  });

  // ── Error handling ──────────────────────────────────────────────────────
  describe("error handling", () => {
    it("returns 500 on database error", async () => {
      mockQuery.mockRejectedValueOnce(new Error("connection refused"));

      const res = await POST(makeRequest({ slug: "db-error-org" }, "8.0.0.1"));
      const data = await res.json();

      expect(res.status).toBe(500);
      expect(data.success).toBe(false);
      expect(data.message).toContain("Something went wrong");
    });
  });
});
