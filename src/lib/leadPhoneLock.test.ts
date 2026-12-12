// @vitest-environment node
//
// Unit tests for the (org, phone) lock helpers. Real concurrency is covered
// against Postgres in app/api/walkin_enquiries/__tests__/walkInAssignment.integration.test.ts.
import { describe, expect, it } from "vitest";
import { afterEach } from "vitest";
import {
  judgePhoneDuplicate,
  lockLeadPhone,
  findPriorLeadsByPhone,
  normalizeLeadPhone,
  leadPhoneLockKey,
  leadPhoneLockTimeoutMs,
  LeadLockTimeoutError,
  isLeadLockTimeoutError,
  type PriorLead,
} from "./leadPhoneLock";

const ORG = "3a1c0000-0000-4000-8000-0000000000a1";

const prior = (seconds_ago: number): PriorLead => ({
  id: 1, name: "X", assigned_to: "SM", created_at: new Date(), seconds_ago,
});

function recorder() {
  const calls: { sql: string; params: unknown[] }[] = [];
  return { calls, query: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return { rows: [] }; } };
}

describe("judgePhoneDuplicate — unchanged 24-hour policy", () => {
  it("no prior lead → allowed", () => {
    expect(judgePhoneDuplicate([])).toEqual({ duplicate: false, olderMatch: null });
  });
  it("< 15 s → double-submit message", () => {
    const p = prior(0);
    expect(judgePhoneDuplicate([p])).toEqual({ duplicate: true, message: "Enquiry has already been submitted.", reason: "double_submit", existing: p });
    expect(judgePhoneDuplicate([prior(14.9)]).duplicate).toBe(true);
  });
  it("15 s … < 24 h → already-today message", () => {
    for (const s of [15, 3600, 86399.9]) {
      const p = prior(s);
      expect(judgePhoneDuplicate([p])).toEqual({
        duplicate: true, message: "A lead with this phone number was already created today.", reason: "within_24h", existing: p,
      });
    }
  });
  it("≥ 24 h → allowed, older lead returned for revisit linking", () => {
    const p = prior(86400);
    expect(judgePhoneDuplicate([p])).toEqual({ duplicate: false, olderMatch: p });
  });
  it("only the most recent prior lead decides", () => {
    expect(judgePhoneDuplicate([prior(60), prior(999999)]).duplicate).toBe(true);
  });
  it("seconds_ago arrives as a numeric string from pg", () => {
    expect(judgePhoneDuplicate([prior("120" as unknown as number)]).duplicate).toBe(true);
  });
});

describe("normalizeLeadPhone — same rule as the SQL (digits only, last 10)", () => {
  it.each([
    ["+91 98765-43210", "9876543210"],
    ["09876543210", "9876543210"],
    ["98765 43210", "9876543210"],
    ["(987) 654-3210", "9876543210"],
    ["12345", "12345"],
    ["", ""],
  ])("%s → %s", (input, out) => expect(normalizeLeadPhone(input)).toBe(out));
});

describe("lockLeadPhone", () => {
  afterEach(() => { delete process.env.LEAD_PHONE_LOCK_TIMEOUT_MS; });

  it("one round trip: bounded wait, two-int4 xact lock, then lock_timeout restored", async () => {
    const c = recorder();
    await lockLeadPhone(c, ORG, "+91 98765 43210", 1234);
    expect(c.calls).toHaveLength(1);
    const { sql, params } = c.calls[0];
    expect(params).toEqual([]); // multi-statement text: no bind params
    expect(sql).toBe(
      "SET LOCAL lock_timeout = '1234ms';" +
      " SELECT pg_advisory_xact_lock(hashtext('walkin_lead_phone'), hashtext('" + ORG + ":9876543210'));" +
      " SET LOCAL lock_timeout TO DEFAULT"
    );
    expect(sql).not.toContain("pg_advisory_lock("); // never session-scoped
  });

  it("key text equals the SQL rule's '<org>:<last 10 digits>' (same lock as before)", () => {
    expect(leadPhoneLockKey(ORG, "0 98765-43210")).toBe(ORG + ":9876543210");
    expect(leadPhoneLockKey(ORG.toUpperCase(), "98765 43210")).toBe(ORG + ":9876543210");
  });

  it("refuses a non-UUID organization id rather than inlining it", async () => {
    const c = recorder();
    await expect(lockLeadPhone(c, "x'); DROP TABLE users; --", "9876543210")).rejects.toThrow(/not a UUID/);
    expect(c.calls).toHaveLength(0);
  });

  it("phone input cannot inject: only digits reach the SQL text", async () => {
    const c = recorder();
    await lockLeadPhone(c, ORG, "98765'); SELECT pg_sleep(10); --43210");
    const evil = "98765'); SELECT pg_sleep(10); --43210";
    expect(normalizeLeadPhone(evil)).toMatch(/^[0-9]+$/);
    expect(c.calls[0].sql).toContain(`hashtext('${ORG}:${normalizeLeadPhone(evil)}')`);
    expect(c.calls[0].sql).not.toMatch(/pg_sleep/);
  });

  it("maps SQLSTATE 55P03 (lock_timeout) to LeadLockTimeoutError with no DB text", async () => {
    const c = { query: async () => { throw Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }); } };
    const err = await lockLeadPhone(c, ORG, "9876543210", 300).catch((e) => e);
    expect(err).toBeInstanceOf(LeadLockTimeoutError);
    expect(isLeadLockTimeoutError(err)).toBe(true);
    expect(err.code).toBe("LEAD_LOCK_TIMEOUT");
    expect(err.timeoutMs).toBe(300);
    expect(err.message).not.toMatch(/canceling statement/);
  });

  it("other database errors pass through unchanged", async () => {
    const boom = Object.assign(new Error("connection terminated"), { code: "08006" });
    const c = { query: async () => { throw boom; } };
    await expect(lockLeadPhone(c, ORG, "9876543210")).rejects.toBe(boom);
  });

  it("timeout: default 5 s, env override, clamped below the 30 s statement_timeout", () => {
    expect(leadPhoneLockTimeoutMs()).toBe(5000);
    process.env.LEAD_PHONE_LOCK_TIMEOUT_MS = "750";
    expect(leadPhoneLockTimeoutMs()).toBe(750);
    process.env.LEAD_PHONE_LOCK_TIMEOUT_MS = "999999";
    expect(leadPhoneLockTimeoutMs()).toBe(25000);
    process.env.LEAD_PHONE_LOCK_TIMEOUT_MS = "1";
    expect(leadPhoneLockTimeoutMs()).toBe(50);
    process.env.LEAD_PHONE_LOCK_TIMEOUT_MS = "nonsense";
    expect(leadPhoneLockTimeoutMs()).toBe(5000);
  });
});

describe("findPriorLeadsByPhone", () => {
  it("is org-scoped and compares canonical phones on both sides", async () => {
    const c = recorder();
    await findPriorLeadsByPhone(c, "org-1", "98765 43210");
    const { sql, params } = c.calls[0];
    expect(sql).toContain("RIGHT(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = RIGHT(regexp_replace($1, '[^0-9]', '', 'g'), 10)");
    expect(sql).toContain("organization_id = $2");
    expect(sql).toContain("ORDER BY created_at DESC");
    expect(sql).toContain("sr_no");
    expect(params).toEqual(["98765 43210", "org-1"]);
  });
});
