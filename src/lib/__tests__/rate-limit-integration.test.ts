// @vitest-environment node
//
// Rate-limit integration tests using the ACTUAL checkLoginRateLimit() function
// through the real transaction() helper against local PostgreSQL.
//
// Requires DATABASE_URL to be set. All tests skip automatically without it.
//
// Run with: DATABASE_URL=... npx vitest run src/lib/__tests__/rate-limit-integration.test.ts

import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { LOGIN_RATE_LIMIT_ENABLED } from "@/lib/loginSecurity";

const DATABASE_URL = process.env.DATABASE_URL;
// Blocking is switched off (LOGIN_RATE_LIMIT_ENABLED = false), so every
// assertion below about 429s describes behaviour that no longer happens.
// Gated rather than deleted: flipping the switch back on revives the coverage.
const SKIP = !DATABASE_URL || !LOGIN_RATE_LIMIT_ENABLED;

// Raw pool for setup/teardown only — the tests themselves use the real
// checkLoginRateLimit which goes through db.ts transaction().
let Pool: any;
let rawPool: any;

async function initRawPool() {
  if (SKIP) return;
  const pg = await import("pg");
  Pool = pg.Pool;
  rawPool = new Pool({ connectionString: DATABASE_URL, max: 10 });
}

async function ensureTable() {
  if (SKIP) return;
  await rawPool.query(`
    CREATE TABLE IF NOT EXISTS failed_login_attempts (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      identifier VARCHAR(255) NOT NULL,
      ip_address VARCHAR(64),
      user_agent TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      alerted_at TIMESTAMPTZ
    )
  `);
  await rawPool.query(`
    CREATE INDEX IF NOT EXISTS idx_fla_identifier_created
      ON failed_login_attempts (identifier, created_at)
  `);
  await rawPool.query(`
    CREATE INDEX IF NOT EXISTS idx_fla_ip_created
      ON failed_login_attempts (ip_address, created_at)
      WHERE ip_address IS NOT NULL
  `);
}

async function cleanup(prefix: string) {
  if (SKIP) return;
  await rawPool.query(
    `DELETE FROM failed_login_attempts WHERE identifier LIKE $1`,
    [`${prefix}%`]
  );
}

describe.skipIf(SKIP)("checkLoginRateLimit integration (real transaction())", () => {
  beforeAll(async () => {
    await initRawPool();
    await ensureTable();
  });

  afterAll(async () => {
    if (rawPool) await rawPool.end();
  });

  afterEach(async () => {
    await cleanup("integ-test-");
  });

  // ════════════════════════════════════════════════════════════════════════
  // 1. 100 concurrent same-identifier through the REAL function
  // ════════════════════════════════════════════════════════════════════════

  it("100 concurrent same-identifier — real checkLoginRateLimit serializes correctly", async () => {
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const identifier = "integ-test-same-id";
    const ip = "192.168.100.1";

    const results = await Promise.all(
      Array.from({ length: 100 }, () => checkLoginRateLimit(identifier, ip))
    );

    // Count how many were blocked (threshold = 5)
    const blocked = results.filter(r => r !== null).length;
    const unblocked = results.filter(r => r === null).length;

    // Exactly 4 should pass (counts 1-4), 96 should be blocked (counts 5-100)
    expect(unblocked).toBe(4);
    expect(blocked).toBe(96);

    // All blocked results should have reason "identifier" (threshold 5 < IP threshold 20)
    for (const r of results) {
      if (r !== null) {
        expect(r.blocked).toBe(true);
        expect(r.reason).toBe("identifier");
        expect(r.retryAfterSeconds).toBeGreaterThan(0);
      }
    }

    // Verify exact row count in DB
    const rows = await rawPool.query(
      `SELECT COUNT(*)::int AS cnt FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );
    expect(rows.rows[0].cnt).toBe(100);
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════════
  // 2. 100 different identifiers, same IP — real IP threshold
  // ════════════════════════════════════════════════════════════════════════

  it("100 different identifiers sharing IP — IP threshold at 20", async () => {
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const ip = "192.168.100.2";

    const results = await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        checkLoginRateLimit(`integ-test-spray-${i}`, ip)
      )
    );

    // Per-identifier: each identifier has count 1, never reaching threshold 5
    // Per-IP: counts 1..100; first 19 unblocked, 20th onward blocked
    const blocked = results.filter(r => r !== null);
    const unblocked = results.filter(r => r === null);

    expect(unblocked.length).toBe(19);
    expect(blocked.length).toBe(81);

    // All blocked should cite IP as the reason
    for (const r of blocked) {
      expect(r!.reason).toBe("ip");
    }
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════════
  // 3. Mixed scenario — identifier and IP thresholds independent
  // ════════════════════════════════════════════════════════════════════════

  it("mixed: 10 same-identifier + 10 unique-identifiers on same IP", async () => {
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const sharedId = "integ-test-mixed-shared";
    const ip = "192.168.100.3";

    // 10 requests for the shared identifier
    const sharedResults = await Promise.all(
      Array.from({ length: 10 }, () => checkLoginRateLimit(sharedId, ip))
    );

    // First 4 pass, 5th onward blocked by identifier threshold
    const sharedBlocked = sharedResults.filter(r => r !== null);
    const sharedUnblocked = sharedResults.filter(r => r === null);
    expect(sharedUnblocked.length).toBe(4);
    expect(sharedBlocked.length).toBe(6);

    // 10 unique identifiers on the same IP (total IP count now 11-20)
    const uniqueResults = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        checkLoginRateLimit(`integ-test-mixed-uniq-${i}`, ip)
      )
    );

    // IP count after shared requests = 10; unique requests add 11..20
    // The 20th IP attempt triggers IP threshold
    const uniqueBlocked = uniqueResults.filter(r => r !== null);
    expect(uniqueBlocked.length).toBe(1); // only the 20th
    expect(uniqueBlocked[0]!.reason).toBe("ip");
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════════
  // 4. Cleanup: clearFailedLogins removes probes
  // ════════════════════════════════════════════════════════════════════════

  it("clearFailedLogins removes all rows for an identifier", async () => {
    const { checkLoginRateLimit, clearFailedLogins } = await import("@/lib/loginSecurity");
    const identifier = "integ-test-cleanup";

    // Create 3 probe rows
    for (let i = 0; i < 3; i++) {
      await checkLoginRateLimit(identifier, "192.168.100.4");
    }

    const before = await rawPool.query(
      `SELECT COUNT(*)::int AS cnt FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );
    expect(before.rows[0].cnt).toBe(3);

    await clearFailedLogins(identifier);

    const after = await rawPool.query(
      `SELECT COUNT(*)::int AS cnt FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );
    expect(after.rows[0].cnt).toBe(0);
  });

  // ════════════════════════════════════════════════════════════════════════
  // 5. Retry-After window is correct
  // ════════════════════════════════════════════════════════════════════════

  it("retryAfterSeconds is within the 15-minute window", async () => {
    const { checkLoginRateLimit } = await import("@/lib/loginSecurity");
    const identifier = "integ-test-retry";

    // Push past threshold sequentially
    for (let i = 0; i < 5; i++) {
      await checkLoginRateLimit(identifier, "192.168.100.5");
    }

    const result = await checkLoginRateLimit(identifier, "192.168.100.5");
    expect(result).not.toBeNull();
    expect(result!.retryAfterSeconds).toBeGreaterThan(800); // close to 15 minutes
    expect(result!.retryAfterSeconds).toBeLessThanOrEqual(901); // at most 15 min + 1s
  });

  // ════════════════════════════════════════════════════════════════════════
  // 6. Overlapping success/failure — clearFailedLogins mid-burst
  // ════════════════════════════════════════════════════════════════════════

  it("successful login clears probes mid-burst without affecting new attempts", async () => {
    const { checkLoginRateLimit, clearFailedLogins } = await import("@/lib/loginSecurity");
    const identifier = "integ-test-overlap";
    const ip = "192.168.100.6";

    // 4 failed attempts (just under threshold)
    for (let i = 0; i < 4; i++) {
      const r = await checkLoginRateLimit(identifier, ip);
      expect(r).toBeNull();
    }

    // Successful login — clears all probes
    await clearFailedLogins(identifier);

    // Next attempt starts from count 1 — should NOT be blocked
    const afterClear = await checkLoginRateLimit(identifier, ip);
    expect(afterClear).toBeNull();

    // Verify only 1 row remains
    const rows = await rawPool.query(
      `SELECT COUNT(*)::int AS cnt FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );
    expect(rows.rows[0].cnt).toBe(1);
  });
});
