// @vitest-environment node
//
// Phase 0.1 — Security containment tests for lib-level fixes.
//
// Tests:
// 1. requireRole() now delegates to requireRoles() (revocation check)
// 2. Invitation hashing uses canonical scrypt format
// 3. Rate limit function blocks after threshold (atomic insert+count)
// 4. Rate limit function allows under threshold
// 5. Rate limit failure policy behavior

import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  LOGIN_RATE_LIMIT_ENABLED,
  FAILED_LOGIN_THRESHOLD,
  FAILED_LOGIN_IP_THRESHOLD,
} from "@/lib/loginSecurity";

// ── Shared hoisted mocks ────────────────────────────────────────────────
const {
  mockVerifySession,
  mockSessionIsRevoked,
  mockQuery,
  mockTransaction,
  mockClientQuery,
} = vi.hoisted(() => ({
  mockVerifySession: vi.fn(),
  mockSessionIsRevoked: vi.fn(),
  mockQuery: vi.fn(),
  mockTransaction: vi.fn(),
  mockClientQuery: vi.fn(),
}));

vi.mock("@/lib/sessionCookie", () => ({
  verifySession: (...args: unknown[]) => mockVerifySession(...args),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "crm_session" ? { value: "mock-cookie" } : undefined,
  }),
  headers: async () => new Headers(),
}));

vi.mock("@/lib/db", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  transaction: (fn: Function) => mockTransaction(fn),
}));

vi.mock("@/lib/passwordReset", () => ({
  sessionIsRevoked: (...args: unknown[]) => mockSessionIsRevoked(...args),
}));

// ══════════════════════════════════════════════════════════════════════════
// 1. requireRole() delegation
// ══════════════════════════════════════════════════════════════════════════

describe("requireRole delegates to requireRoles", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  it("returns isAuthorized: true for a valid, unrevoked admin session", async () => {
    mockVerifySession.mockReturnValue({
      _id: "1", name: "Admin", role: "admin", isActive: true, iat: Date.now() / 1000,
    });
    mockSessionIsRevoked.mockReturnValue(false);
    mockQuery.mockResolvedValue([
      { password_changed_at: null, sessions_revoked_at: null },
    ]);

    const { requireRole } = await import("@/lib/serverAuth");
    const result = await requireRole(["admin"]);

    expect(result.isAuthorized).toBe(true);
    expect(result.session).toBeDefined();
    expect(result.session?.role).toBe("admin");
    expect(result.status).toBe(200);
  });

  it("returns isAuthorized: false (401) when no session", async () => {
    mockVerifySession.mockReturnValue(null);

    const { requireRole } = await import("@/lib/serverAuth");
    const result = await requireRole(["admin"]);

    expect(result.isAuthorized).toBe(false);
    expect(result.status).toBe(401);
  });

  it("returns isAuthorized: false (403) for wrong role", async () => {
    mockVerifySession.mockReturnValue({
      _id: "1", name: "Employee", role: "sales_manager", isActive: true, iat: Date.now() / 1000,
    });
    mockSessionIsRevoked.mockReturnValue(false);
    mockQuery.mockResolvedValue([
      { password_changed_at: null, sessions_revoked_at: null },
    ]);

    const { requireRole } = await import("@/lib/serverAuth");
    const result = await requireRole(["admin"]);

    expect(result.isAuthorized).toBe(false);
    expect(result.status).toBe(403);
  });

  it("returns isAuthorized: false (401) when session is revoked", async () => {
    mockVerifySession.mockReturnValue({
      _id: "1", name: "Admin", role: "admin", isActive: true, iat: 1000,
    });
    mockSessionIsRevoked.mockReturnValue(true);
    mockQuery.mockResolvedValue([
      { password_changed_at: new Date(), sessions_revoked_at: null },
    ]);

    const { requireRole } = await import("@/lib/serverAuth");
    const result = await requireRole(["admin"]);

    expect(result.isAuthorized).toBe(false);
    expect(result.status).toBe(401);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 2. Invitation hashing format — verified via unit test of hashPassword
// ══════════════════════════════════════════════════════════════════════════

describe("accept-invite uses canonical scrypt hash (unit)", () => {
  it("hashPassword produces scrypt$ format with 6 segments", async () => {
    const { hashPassword, verifyPassword, isHashed } = await import("@/lib/passwords");

    const hashed = await hashPassword("SecureP@ss1");

    expect(hashed).toMatch(/^scrypt\$/);
    expect(hashed.split("$")).toHaveLength(6);
    expect(isHashed(hashed)).toBe(true);
    expect(await verifyPassword("SecureP@ss1", hashed)).toBe(true);
    expect(await verifyPassword("wrong", hashed)).toBe(false);
  });

  it("accept-invite route imports hashPassword from @/lib/passwords", async () => {
    const { readFileSync } = await import("fs");
    const routeSrc = readFileSync(
      "src/app/api/settings/employees/accept-invite/route.ts",
      "utf8"
    );
    expect(routeSrc).toContain('import { hashPassword } from "@/lib/passwords"');
    expect(routeSrc).not.toContain("scryptSync");
    expect(routeSrc).not.toMatch(/`\$\{salt\}:\$\{hash\}`/);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 3. Rate limiting (atomic insert+count, per-identifier + per-IP)
// ══════════════════════════════════════════════════════════════════════════

// Attempts are unlimited: checkLoginRateLimit() short-circuits to null before
// any DB work, so it can no longer block on either threshold. The contract that
// replaced these assertions is covered by the suite immediately below.
describe.skipIf(!LOGIN_RATE_LIMIT_ENABLED)("checkLoginRateLimit", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  /**
   * Set up the transaction mock to simulate the dual-advisory-lock + INSERT +
   * COUNT pattern. The mock executes the callback with a fake client whose
   * .query() returns appropriate results for each call:
   *   1. Advisory lock on identifier (namespace 0)
   *   2. Advisory lock on IP (namespace 1) — only when IP is provided
   *   3. INSERT probe row
   *   4. COUNT query (returns id_cnt/ip_cnt)
   */
  function mockRateLimitResult(idCnt: number, ipCnt: number, minutesAgo = 5) {
    const oldest = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const queries: string[] = [];
    mockClientQuery.mockImplementation((sql: string) => {
      queries.push(sql);
      if (sql.includes("COUNT(*)")) {
        return {
          rows: [{
            id_cnt: String(idCnt), id_oldest: oldest,
            ip_cnt: String(ipCnt), ip_oldest: oldest,
          }],
        };
      }
      // Advisory locks + INSERT — return empty result
      return { rows: [{}] };
    });
    mockTransaction.mockImplementation(async (fn: Function) => {
      queries.length = 0;
      return fn({ query: mockClientQuery });
    });
    return queries;
  }

  it("returns null when both counts are under threshold", async () => {
    mockRateLimitResult(3, 5);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
    expect(result).toBeNull();
  });

  it("blocks on per-identifier threshold (5)", async () => {
    mockRateLimitResult(5, 2);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
    expect(result).not.toBeNull();
    expect(result!.blocked).toBe(true);
    expect(result!.reason).toBe("identifier");
    expect(result!.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("blocks on per-IP threshold (20)", async () => {
    mockRateLimitResult(2, 20);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
    expect(result).not.toBeNull();
    expect(result!.blocked).toBe(true);
    expect(result!.reason).toBe("ip");
  });

  it("per-identifier takes precedence when both are over threshold", async () => {
    mockRateLimitResult(6, 25);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
    expect(result!.reason).toBe("identifier");
  });

  it("computes correct retry window from oldest attempt", async () => {
    mockRateLimitResult(7, 0, 10);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
    expect(result).not.toBeNull();
    expect(result!.retryAfterSeconds).toBeGreaterThan(200);
    expect(result!.retryAfterSeconds).toBeLessThanOrEqual(310);
  });

  it("works without IP parameter (identifier-only)", async () => {
    mockRateLimitResult(5, 0);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com");
    expect(result).not.toBeNull();
    expect(result!.reason).toBe("identifier");
  });

  it("does not block on IP when IP is not provided", async () => {
    mockRateLimitResult(2, 999);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com");
    expect(result).toBeNull();
  });

  it("fails open on database error (default policy)", async () => {
    mockTransaction.mockRejectedValue(new Error("connection refused"));
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
    expect(result).toBeNull();
  });

  it("window expiry: unblocked after oldest attempt ages out", async () => {
    mockRateLimitResult(0, 0, 16);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
    expect(result).toBeNull();
  });

  it("uses transaction with dual advisory locks (identifier + IP)", async () => {
    const queries = mockRateLimitResult(3, 2);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    await checkLoginRateLimit("test@example.com", "1.2.3.4");

    // Verify transaction was called (not plain query)
    expect(mockTransaction).toHaveBeenCalledTimes(1);

    // With IP provided: 4 client.query calls:
    //   1. Advisory lock on identifier (namespace 0)
    //   2. Advisory lock on IP (namespace 1)
    //   3. INSERT probe
    //   4. COUNT
    expect(mockClientQuery).toHaveBeenCalledTimes(4);

    // First call: identifier advisory lock (namespace 0)
    expect(queries[0]).toContain("pg_advisory_xact_lock");

    // Second call: IP advisory lock (namespace 1)
    expect(queries[1]).toContain("pg_advisory_xact_lock");

    // Third call: INSERT probe
    expect(queries[2]).toContain("INSERT INTO failed_login_attempts");
    expect(queries[2]).toContain("__rate_limit_probe__");

    // Fourth call: COUNT
    expect(queries[3]).toContain("COUNT(*)");
    expect(queries[3]).toContain("identifier");
  });

  it("skips IP advisory lock when no IP is provided", async () => {
    const queries = mockRateLimitResult(3, 0);
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    await checkLoginRateLimit("test@example.com");

    // Without IP: 3 client.query calls (no IP lock)
    expect(mockClientQuery).toHaveBeenCalledTimes(3);

    // First: identifier lock, Second: INSERT, Third: COUNT
    expect(queries[0]).toContain("pg_advisory_xact_lock");
    expect(queries[1]).toContain("INSERT");
    expect(queries[2]).toContain("COUNT(*)");
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 3b. Unlimited login attempts (LOGIN_RATE_LIMIT_ENABLED = false)
//
// The current contract: no attempt is ever blocked, and the check costs
// nothing. Guards the switch itself — if someone flips it on without meaning
// to, the first assertion fails and says so.
// ══════════════════════════════════════════════════════════════════════════

describe("checkLoginRateLimit with blocking disabled", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("has blocking switched off", () => {
    expect(LOGIN_RATE_LIMIT_ENABLED).toBe(false);
  });

  it("never blocks, however many failures are already on record", async () => {
    // Would have blocked on both thresholds under the old behaviour.
    mockTransaction.mockImplementation(async () => {
      throw new Error("transaction() must not be reached when blocking is off");
    });
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");

    for (const attempt of [1, FAILED_LOGIN_THRESHOLD, FAILED_LOGIN_IP_THRESHOLD, 500]) {
      const result = await checkLoginRateLimit("test@example.com", "1.2.3.4");
      expect(result, `attempt ${attempt} should not be blocked`).toBeNull();
    }
  });

  it("does no database work at all", async () => {
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    await checkLoginRateLimit("test@example.com", "1.2.3.4");

    // No transaction, so no advisory locks and no probe INSERT — the NAT
    // serialization the locks caused is gone from the login path.
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("returns null even with no IP available", async () => {
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    expect(await checkLoginRateLimit("test@example.com")).toBeNull();
    expect(await checkLoginRateLimit("test@example.com", "")).toBeNull();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 4. recordFailedLogin upgrades probe row
// ══════════════════════════════════════════════════════════════════════════

describe("recordFailedLogin", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  it("upgrades probe row when one exists", async () => {
    // First call: UPDATE probe → returns 1 row (upgraded)
    mockQuery.mockResolvedValueOnce([{ id: 42 }]);
    // Second call: SELECT for count
    mockQuery.mockResolvedValueOnce([
      { created_at: new Date().toISOString(), ip_address: "1.2.3.4", user_agent: "Chrome", alerted_at: null },
    ]);

    const { recordFailedLogin } = await import("@/lib/loginSecurity");
    const result = await recordFailedLogin({
      userId: 5,
      identifier: "test@example.com",
      ip: "1.2.3.4",
      userAgent: "Chrome",
    });

    expect(result.count).toBe(1);
    // Verify UPDATE was called (not INSERT)
    const firstSql = mockQuery.mock.calls[0]?.[0] as string;
    expect(firstSql).toContain("UPDATE failed_login_attempts");
    expect(firstSql).toContain("__rate_limit_probe__");
  });

  it("falls back to INSERT when no probe exists", async () => {
    // First call: UPDATE probe → returns 0 rows (no probe)
    mockQuery.mockResolvedValueOnce([]);
    // Second call: INSERT fresh
    mockQuery.mockResolvedValueOnce([]);
    // Third call: SELECT for count
    mockQuery.mockResolvedValueOnce([
      { created_at: new Date().toISOString(), ip_address: "1.2.3.4", user_agent: "Chrome", alerted_at: null },
    ]);

    const { recordFailedLogin } = await import("@/lib/loginSecurity");
    const result = await recordFailedLogin({
      userId: 5,
      identifier: "test@example.com",
      ip: "1.2.3.4",
      userAgent: "Chrome",
    });

    expect(result.count).toBe(1);
    // Verify INSERT was called as fallback
    const secondSql = mockQuery.mock.calls[1]?.[0] as string;
    expect(secondSql).toContain("INSERT INTO failed_login_attempts");
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 5. Cron endpoint authorization
// ══════════════════════════════════════════════════════════════════════════

describe("cron deal-stage-process", () => {
  it("route exports only POST, not GET", async () => {
    const { readFileSync } = await import("fs");
    const routeSrc = readFileSync(
      "src/app/api/cron/deal-stage-process/route.ts",
      "utf8"
    );
    // Must export POST
    expect(routeSrc).toContain("export const POST");
    // Must NOT export GET
    expect(routeSrc).not.toMatch(/export\s+(const|async\s+function)\s+GET/);
  });

  it("deal-stage-process is NOT in vercel.json cron schedule", async () => {
    const { readFileSync } = await import("fs");
    const vercelJson = JSON.parse(readFileSync("vercel.json", "utf8"));
    const cronPaths = (vercelJson.crons ?? []).map((c: any) => c.path);
    expect(cronPaths).not.toContain("/api/cron/deal-stage-process");
  });
});

describe("cron reminders/process", () => {
  it("GET handler rejects session-based auth", async () => {
    const { readFileSync } = await import("fs");
    const routeSrc = readFileSync(
      "src/app/api/reminders/process/route.ts",
      "utf8"
    );
    // The handleGet function must check auth.via === "session"
    expect(routeSrc).toContain('auth.via === "session"');
    // And reject with 405 when session-only
    expect(routeSrc).toContain("405");
    // Both GET and POST are exported
    expect(routeSrc).toContain("export const GET");
    expect(routeSrc).toContain("export const POST");
  });

  it("reminders/process IS in vercel.json cron schedule", async () => {
    const { readFileSync } = await import("fs");
    const vercelJson = JSON.parse(readFileSync("vercel.json", "utf8"));
    const cronPaths = (vercelJson.crons ?? []).map((c: any) => c.path);
    expect(cronPaths).toContain("/api/reminders/process");
  });
});
