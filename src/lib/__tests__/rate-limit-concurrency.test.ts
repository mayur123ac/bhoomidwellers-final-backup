// @vitest-environment node
//
// Rate-limit concurrency integration tests.
//
// These tests run against real PostgreSQL to verify that the advisory-lock
// approach correctly serializes concurrent rate-limit checks. They require
// DATABASE_URL to be set in the environment.
//
// Run with: DATABASE_URL=... npx vitest run src/lib/__tests__/rate-limit-concurrency.test.ts
//
// If DATABASE_URL is not set, all tests are skipped automatically.

import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import { LOGIN_RATE_LIMIT_ENABLED } from "@/lib/loginSecurity";

const DATABASE_URL = process.env.DATABASE_URL;
// Blocking is switched off (LOGIN_RATE_LIMIT_ENABLED = false), so the
// advisory-lock serialization these tests prove is no longer on the login path.
// Gated rather than deleted: flipping the switch back on revives the coverage.
const SKIP = !DATABASE_URL || !LOGIN_RATE_LIMIT_ENABLED;

// Dynamic imports to avoid loading pg when skipping
let Pool: any;
let pool: any;

async function initPool() {
  if (SKIP) return;
  const pg = await import("pg");
  Pool = pg.Pool;
  pool = new Pool({ connectionString: DATABASE_URL, max: 50 });
}

async function ensureTable() {
  if (SKIP) return;
  await pool.query(`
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
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_fla_identifier_created
      ON failed_login_attempts (identifier, created_at)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_fla_ip_created
      ON failed_login_attempts (ip_address, created_at)
      WHERE ip_address IS NOT NULL
  `);
}

async function cleanup(identifierPrefix: string) {
  if (SKIP) return;
  await pool.query(
    `DELETE FROM failed_login_attempts WHERE identifier LIKE $1`,
    [`${identifierPrefix}%`]
  );
}

/**
 * Simulate checkLoginRateLimit using raw SQL — same logic as the real function.
 * Returns the identifier and IP counts as seen by this transaction.
 */
async function simulateRateLimitCheck(
  identifier: string,
  ip: string | null,
  windowMinutes: number = 15,
): Promise<{ idCount: number; ipCount: number }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Lock 1: identifier
    await client.query(
      `SELECT pg_advisory_xact_lock(0, hashtext($1))`,
      [identifier]
    );

    // Lock 2: IP (if provided)
    if (ip) {
      await client.query(
        `SELECT pg_advisory_xact_lock(1, hashtext($1))`,
        [ip]
      );
    }

    // INSERT probe
    await client.query(
      `INSERT INTO failed_login_attempts (user_id, identifier, ip_address, user_agent)
       VALUES (NULL, $1, $2, '__rate_limit_probe__')`,
      [identifier, ip]
    );

    // COUNT
    const counts = await client.query(
      `SELECT
         (SELECT COUNT(*)::text FROM failed_login_attempts
           WHERE identifier = $1
             AND created_at >= NOW() - ($3 || ' minutes')::interval) AS id_cnt,
         (SELECT COUNT(*)::text FROM failed_login_attempts
           WHERE ip_address = $2 AND $2 IS NOT NULL
             AND created_at >= NOW() - ($3 || ' minutes')::interval) AS ip_cnt`,
      [identifier, ip, String(windowMinutes)]
    );

    await client.query("COMMIT");

    return {
      idCount: parseInt(counts.rows[0]?.id_cnt ?? "0", 10),
      ipCount: parseInt(counts.rows[0]?.ip_cnt ?? "0", 10),
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

describe.skipIf(SKIP)("rate-limit concurrency (real PostgreSQL)", () => {
  beforeAll(async () => {
    await initPool();
    await ensureTable();
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  afterEach(async () => {
    await cleanup("concurrency-test-");
  });

  // ════════════════════════════════════════════════════════════════════════
  // Test 1: 100 concurrent requests, same identifier
  // ════════════════════════════════════════════════════════════════════════

  it("100 concurrent requests with same identifier — counts are strictly sequential", async () => {
    const N = 100;
    const identifier = "concurrency-test-same-id";
    const ip = "10.0.0.1";

    const results = await Promise.all(
      Array.from({ length: N }, () => simulateRateLimitCheck(identifier, ip))
    );

    // With advisory lock serialization, each request should see a unique
    // count from 1 to N — no duplicates, no gaps.
    const idCounts = results.map(r => r.idCount).sort((a, b) => a - b);
    const expected = Array.from({ length: N }, (_, i) => i + 1);
    expect(idCounts).toEqual(expected);

    // The 5th request should be the first to trigger the threshold
    const thresholdHits = results.filter(r => r.idCount >= 5);
    expect(thresholdHits.length).toBe(N - 4); // requests 5 through 100
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════════
  // Test 2: 100 different identifiers, same IP
  // ════════════════════════════════════════════════════════════════════════

  it("100 different identifiers sharing same IP — IP counts are strictly sequential", async () => {
    const N = 100;
    const ip = "10.0.0.2";

    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        simulateRateLimitCheck(`concurrency-test-spray-${i}`, ip)
      )
    );

    // Each identifier count should be 1 (unique identifier)
    for (const r of results) {
      expect(r.idCount).toBe(1);
    }

    // With IP advisory lock, IP counts should be strictly sequential 1..N
    const ipCounts = results.map(r => r.ipCount).sort((a, b) => a - b);
    const expected = Array.from({ length: N }, (_, i) => i + 1);
    expect(ipCounts).toEqual(expected);

    // The 20th request should be the first to trigger the IP threshold
    const thresholdHits = results.filter(r => r.ipCount >= 20);
    expect(thresholdHits.length).toBe(N - 19);
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════════
  // Test 3: Mixed — some share identifier, some share IP
  // ════════════════════════════════════════════════════════════════════════

  it("mixed identifiers and IPs — no count duplication", async () => {
    const N = 50;
    const sharedIp = "10.0.0.3";

    // 10 requests for identifier A, 10 for B, 30 unique identifiers.
    // All share the same IP.
    const promises: Promise<{ idCount: number; ipCount: number; group: string }>[] = [];

    for (let i = 0; i < 10; i++) {
      promises.push(
        simulateRateLimitCheck("concurrency-test-mixed-a", sharedIp)
          .then(r => ({ ...r, group: "A" }))
      );
    }
    for (let i = 0; i < 10; i++) {
      promises.push(
        simulateRateLimitCheck("concurrency-test-mixed-b", sharedIp)
          .then(r => ({ ...r, group: "B" }))
      );
    }
    for (let i = 0; i < 30; i++) {
      promises.push(
        simulateRateLimitCheck(`concurrency-test-mixed-uniq-${i}`, sharedIp)
          .then(r => ({ ...r, group: "U" }))
      );
    }

    const results = await Promise.all(promises);

    // Group A: 10 requests for same identifier → counts 1..10
    const groupA = results.filter(r => r.group === "A").map(r => r.idCount).sort((a, b) => a - b);
    expect(groupA).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));

    // Group B: 10 requests for same identifier → counts 1..10
    const groupB = results.filter(r => r.group === "B").map(r => r.idCount).sort((a, b) => a - b);
    expect(groupB).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));

    // All 50 share the same IP → IP counts 1..50
    const ipCounts = results.map(r => r.ipCount).sort((a, b) => a - b);
    expect(ipCounts).toEqual(Array.from({ length: N }, (_, i) => i + 1));
  }, 30_000);

  // ════════════════════════════════════════════════════════════════════════
  // Test 4: Threshold and Retry-After correctness
  // ════════════════════════════════════════════════════════════════════════

  it("threshold crossing: exactly the 5th request is the first to see count >= 5", async () => {
    const identifier = "concurrency-test-threshold";
    const ip = "10.0.0.4";

    // Send 10 sequential requests (not concurrent — verify exact threshold)
    const counts: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await simulateRateLimitCheck(identifier, ip);
      counts.push(r.idCount);
    }

    // Sequential counts should be exactly 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
    expect(counts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // The 5th count is the threshold crossing point
    expect(counts[4]).toBe(5);
  });

  // ════════════════════════════════════════════════════════════════════════
  // Test 5: Probe cleanup on successful login
  // ════════════════════════════════════════════════════════════════════════

  it("clearFailedLogins removes all probes for an identifier", async () => {
    const identifier = "concurrency-test-cleanup";
    const ip = "10.0.0.5";

    // Insert 5 probes
    for (let i = 0; i < 5; i++) {
      await simulateRateLimitCheck(identifier, ip);
    }

    // Verify 5 rows exist
    const before = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );
    expect(before.rows[0].cnt).toBe(5);

    // Simulate clearFailedLogins
    await pool.query(
      `DELETE FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );

    // Verify 0 rows
    const after = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );
    expect(after.rows[0].cnt).toBe(0);
  });

  // ════════════════════════════════════════════════════════════════════════
  // Test 6: Concurrent probe upgrade does not cross-contaminate
  // ════════════════════════════════════════════════════════════════════════

  it("concurrent recordFailedLogin upgrades do not lose probes", async () => {
    const identifier = "concurrency-test-upgrade";
    const ip = "10.0.0.6";

    // Insert 2 probes sequentially (advisory lock serializes them)
    await simulateRateLimitCheck(identifier, ip);
    await simulateRateLimitCheck(identifier, ip);

    // Verify 2 probe rows
    const probes = await pool.query(
      `SELECT id FROM failed_login_attempts
        WHERE identifier = $1 AND user_agent = '__rate_limit_probe__'
        ORDER BY created_at DESC`,
      [identifier]
    );
    expect(probes.rows.length).toBe(2);

    // Simulate concurrent recordFailedLogin upgrades.
    // user_id is set to NULL (not a real user) to avoid FK constraint.
    // The real recordFailedLogin sets user_id from the looked-up user row.
    const upgradeProbe = async (label: string) => {
      const result = await pool.query(
        `UPDATE failed_login_attempts
            SET user_id = NULL, user_agent = $2, ip_address = $3
          WHERE id = (
            SELECT id FROM failed_login_attempts
             WHERE identifier = $1
               AND user_agent = '__rate_limit_probe__'
             ORDER BY created_at DESC LIMIT 1
          )
          RETURNING id`,
        [identifier, `Chrome-${label}`, ip]
      );
      return result.rows.length;
    };

    // Both try to upgrade concurrently
    const [r1, r2] = await Promise.all([
      upgradeProbe("A"),
      upgradeProbe("B"),
    ]);

    // At least one should succeed; the other may find 0 rows or succeed on
    // the remaining probe. Total upgraded should be >= 1.
    expect(r1 + r2).toBeGreaterThanOrEqual(1);

    // Total rows for identifier should still be 2 (no accidental inserts)
    const total = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM failed_login_attempts WHERE identifier = $1`,
      [identifier]
    );
    expect(total.rows[0].cnt).toBe(2);
  });

  // ════════════════════════════════════════════════════════════════════════
  // Test 7: Transaction isolation level confirmation
  // ════════════════════════════════════════════════════════════════════════

  it("transaction uses READ COMMITTED (PostgreSQL default)", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query("SHOW transaction_isolation");
      await client.query("COMMIT");
      expect(result.rows[0].transaction_isolation).toBe("read committed");
    } finally {
      client.release();
    }
  });
});
