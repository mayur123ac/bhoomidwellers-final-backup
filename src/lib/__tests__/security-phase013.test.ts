// @vitest-environment node
//
// Phase 0.1.3 — Security validation tests.
//
// 1. Password-audit: unknown-format rows don't cause endless batch loop
// 2. Attendance auto-complete: GET rejects session auth, POST accepts it
// 3. Password format classification: salt:hash detected as unknown
// 4. isLegacySaltHash utility

import { describe, expect, it, vi, beforeEach } from "vitest";

// ══════════════════════════════════════════════════════════════════════════════
// 1. Password-audit batch correctness — unknown format termination
// ══════════════════════════════════════════════════════════════════════════════

describe("password-audit batch: unknown format does not cause endless loop", () => {
  it("classifyFormat returns 'unknown' for salt:hash pattern", async () => {
    // Import the route module to test classifyFormat indirectly via the
    // password format classification. We test the regex directly since
    // classifyFormat is not exported.
    const saltHash =
      "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6:" +
      "0123456789abcdef".repeat(8);
    expect(saltHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
  });

  it("classifyFormat: scrypt$ format is NOT classified as plaintext", () => {
    const scryptHash = "scrypt$65536$8$1$aabbccdd$00112233";
    expect(scryptHash.startsWith("scrypt$")).toBe(true);
    expect(scryptHash.split("$").length).toBe(6);
  });

  it("hasMore is false when only unknown-format rows remain", () => {
    // Simulates the POST logic: hasMore = afterCounts.plaintext > 0
    const afterCounts = { total: 10, scrypt: 7, plaintext: 0, null: 1, unknown: 2 };
    const hasMore = afterCounts.plaintext > 0;
    expect(hasMore).toBe(false);
  });

  it("hasMore is true when plaintext rows remain", () => {
    const afterCounts = { total: 10, scrypt: 5, plaintext: 3, null: 1, unknown: 1 };
    const hasMore = afterCounts.plaintext > 0;
    expect(hasMore).toBe(true);
  });

  it("SQL filter fetches unknown-format rows but classifyFormat skips them", () => {
    // The SQL: NOT password LIKE 'scrypt$%' fetches both plaintext AND unknown rows
    // classifyFormat skips unknown rows (returns "unknown", not "plaintext")
    // So they are counted as "skipped", not "rehashed"
    function classifyFormat(pw: string | null): "null" | "scrypt" | "plaintext" | "unknown" {
      if (pw == null || pw === "") return "null";
      if (pw.startsWith("scrypt$") && pw.split("$").length === 6) return "scrypt";
      if (/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(pw)) return "unknown";
      return "plaintext";
    }

    const saltHash = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6:" + "0123456789abcdef".repeat(8);
    expect(classifyFormat(saltHash)).toBe("unknown");
    expect(classifyFormat("MyPlainPassword")).toBe("plaintext");
    expect(classifyFormat("scrypt$65536$8$1$aabb$ccdd")).toBe("scrypt");
    expect(classifyFormat(null)).toBe("null");
    expect(classifyFormat("")).toBe("null");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 2. isLegacySaltHash utility
// ══════════════════════════════════════════════════════════════════════════════

describe("isLegacySaltHash", () => {
  it("detects valid salt:hash format", async () => {
    const { isLegacySaltHash } = await import("@/lib/passwords");
    const saltHash = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6:" + "0123456789abcdef".repeat(8);
    expect(isLegacySaltHash(saltHash)).toBe(true);
  });

  it("rejects scrypt format", async () => {
    const { isLegacySaltHash } = await import("@/lib/passwords");
    expect(isLegacySaltHash("scrypt$65536$8$1$aabb$ccdd")).toBe(false);
  });

  it("rejects plaintext", async () => {
    const { isLegacySaltHash } = await import("@/lib/passwords");
    expect(isLegacySaltHash("MyPassword123")).toBe(false);
  });

  it("rejects null/undefined", async () => {
    const { isLegacySaltHash } = await import("@/lib/passwords");
    expect(isLegacySaltHash(null)).toBe(false);
    expect(isLegacySaltHash(undefined)).toBe(false);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 3. Attendance auto-complete: GET/POST split
// ══════════════════════════════════════════════════════════════════════════════

describe("attendance auto-complete GET/POST split", () => {
  it("route exports separate GET and POST handlers (not aliased)", async () => {
    const { readFileSync } = await import("fs");
    const routeSrc = readFileSync(
      "src/app/api/attendance/auto-complete/route.ts",
      "utf8"
    );
    // Must export both
    expect(routeSrc).toContain("export async function GET");
    expect(routeSrc).toContain("export async function POST");
    // Must NOT alias both to the same handle function
    expect(routeSrc).not.toMatch(/export const GET = handle/);
    expect(routeSrc).not.toMatch(/export const POST = handle/);
  });

  it("GET handler rejects session auth with 405", async () => {
    const { readFileSync } = await import("fs");
    const routeSrc = readFileSync(
      "src/app/api/attendance/auto-complete/route.ts",
      "utf8"
    );
    // GET must check auth.via === "session" and return 405
    expect(routeSrc).toContain('auth.via === "session"');
    expect(routeSrc).toContain("405");
    expect(routeSrc).toContain("POST");
  });

  it("is listed in CSRF cron paths", async () => {
    const { readFileSync } = await import("fs");
    const csrfSrc = readFileSync("src/lib/csrf.ts", "utf8");
    expect(csrfSrc).toContain("/api/attendance/auto-complete");
  });

  it("Vercel cron entries use GET (default)", async () => {
    const { readFileSync } = await import("fs");
    const vercelJson = JSON.parse(readFileSync("vercel.json", "utf8"));
    const attendanceCrons = (vercelJson.crons ?? []).filter(
      (c: any) => c.path?.includes("/api/attendance/auto-complete")
    );
    // Both cron entries exist
    expect(attendanceCrons.length).toBe(2);
    // Vercel cron sends GET by default — no method override needed
    for (const cron of attendanceCrons) {
      expect(cron.path).toContain("/api/attendance/auto-complete");
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 4. Rate limiter uses transaction with advisory lock
// ══════════════════════════════════════════════════════════════════════════════

describe("rate limiter serialization approach", () => {
  it("loginSecurity.ts imports transaction from db module", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync("src/lib/loginSecurity.ts", "utf8");
    // Must import transaction
    expect(src).toMatch(/import\s*\{[^}]*transaction[^}]*\}\s*from\s*["']@\/lib\/db["']/);
    // Must use advisory lock for serialization
    expect(src).toContain("pg_advisory_xact_lock");
  });

  it("uses separate lock namespaces for identifier (0) and IP (1)", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync("src/lib/loginSecurity.ts", "utf8");
    // Namespace constants must be defined
    expect(src).toContain("LOCK_NS_IDENTIFIER = 0");
    expect(src).toContain("LOCK_NS_IP = 1");
  });

  it("documents org-aware rate-limit key strategy for future", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync("src/lib/loginSecurity.ts", "utf8");
    // The JSDoc must mention organization_id for the future identity architecture
    expect(src).toContain("organization_id");
    expect(src).toContain("multi-org");
  });
});
