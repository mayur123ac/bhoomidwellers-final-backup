// @vitest-environment node
//
// Regression tests for queries that did not run against the real schema.
//
// Opt-in: set REAL_SCHEMA_TEST_DATABASE_URL to a LOCAL disposable database
// restored from a schema-only dump of a branch that has migrations 12-07, 12-08
// and 12-09. Any other host is refused. All data is synthetic and only this
// suite's two organizations are deleted.
//
// Mocked: the session cookie, the OTP mail sender, the mail-configured check and
// the deal-stage event processor (to force a failure). SQL, constraints,
// triggers and auth gates are real.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const RAW_URL = process.env.REAL_SCHEMA_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";
process.env.OTP_PEPPER ||= "integration-test-pepper-not-a-real-one";

const ORG = "5e220000-0000-4000-8000-00000000000a";
const OTHER = "5e220000-0000-4000-8000-00000000000b";
const ADMIN = { id: 971001, name: "Ada Admin", role: "admin", org: ORG };
const SM = { id: 971002, name: "Sam Sales", role: "sales manager", org: ORG };
const OTHER_ADMIN = { id: 971003, name: "Bea Admin", role: "admin", org: OTHER };
const ALL = [ADMIN, SM, OTHER_ADMIN];

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && sessionCookie ? { name: n, value: sessionCookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
const otpSends: number[] = [];
vi.mock("@/lib/otpDelivery", () => ({
  sendOtpToAllAddresses: async ({ userId }: { userId: number }) => {
    otpSends.push(userId);
    return { delivered: true, deliveredTo: ["synthetic@example.test"] };
  },
  describeDelivery: () => "your email",
}));
vi.mock("@/lib/email/config", async (orig) => ({
  ...(await orig<object>()),
  isMailConfigured: () => true,
}));
vi.mock("@/lib/dealStage", async (orig) => ({
  ...(await orig<object>()),
  processOneEvent: async () => { throw new Error("synthetic processing failure"); },
}));

async function as(u: (typeof ALL)[number]) {
  const { signSession } = await import("@/lib/sessionCookie");
  sessionCookie = (await signSession({ _id: String(u.id), isActive: true, name: u.name, role: u.role, org: u.org }))!;
}
const req = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const { NextRequest } = await import("next/server");
  return new NextRequest(`http://t${url}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
};
const ctx = (v: number | string) => ({ params: Promise.resolve({ id: String(v) }) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

describeIfDb("queries against the real schema", () => {
  let db: import("pg").Pool;
  let leadId: number;
  let otherLeadId: number;

  const one = async <T = any>(sql: string, params: unknown[] = []): Promise<T> =>
    (await db.query(sql, params)).rows[0] as T;

  async function cleanup() {
    const orgs = [ORG, OTHER];
    await db.query(`DELETE FROM api_key_usage WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    for (const t of [
      "payroll_adjustments", "payroll_records", "payroll_periods",
      "api_keys", "call_sessions", "caller_leads", "deal_stage_outbox", "inventory_unit_history", "booking_history",
      "inventory_units", "booking_applications", "user_permissions", "email_change_otps", "audit_logs_skip",
      "notification_preferences", "organization_settings", "follow_ups", "walkin_enquiries",
      "channel_partners", "users",
    ]) {
      if (t === "audit_logs_skip") {
        await db.query(`DELETE FROM audit_logs WHERE user_id = ANY($1::int[])`, [ALL.map((u) => u.id)]);
        continue;
      }
      await db.query(`DELETE FROM ${t} WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    }
    await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
  }

  const newLead = async (org: string, name: string) =>
    (await one<{ id: number }>(
      `INSERT INTO walkin_enquiries (name, phone, organization_id, status, assigned_to, assigned_to_user_id)
       VALUES ($1, '9000000002', $2, 'Assigned', 'Sam Sales', $3) RETURNING id`,
      [name, org, org === ORG ? SM.id : OTHER_ADMIN.id])).id;

  const newBooking = async (org: string, lead: number, name: string) =>
    (await one<{ id: number }>(
      `INSERT INTO booking_applications (lead_id, primary_name, booking_status, organization_id)
       VALUES ($1, $2, 'Confirmed', $3) RETURNING id`, [lead, name, org])).id;

  const newUnit = async (org: string, flat: string, bookingId: number | null, status: string) =>
    (await one<{ id: number }>(
      `INSERT INTO inventory_units (project_name, tower, unit_type, floor, flat_no, carpet_area_sqft, status, booking_id, organization_id)
       VALUES ('Synthetic Towers', 'A', '2BHK', 5, $1, 600, $2, $3, $4) RETURNING id`,
      [flat, status, bookingId, org])).id;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    await cleanup();
    await db.query(
      `INSERT INTO organizations (id, name, slug, status) VALUES
       ($1,'Fix Test A','sqlfix-a','active'), ($2,'Fix Test B','sqlfix-b','active')`, [ORG, OTHER]);
    for (const u of ALL) {
      await db.query(
        `INSERT INTO users (id, name, email, username, password, role, organization_id, is_active)
         VALUES ($1,$2,$3,$4,'x',$5,$6,true)`,
        [u.id, u.name, `sqlfix_${u.id}@example.test`, `sqlfix_${u.id}`, u.role, u.org]);
    }
    leadId = await newLead(ORG, "Synthetic Lead A");
    otherLeadId = await newLead(OTHER, "Synthetic Lead B");
  }, 60_000);

  afterAll(async () => {
    await cleanup();
    await db.end();
  });

  // ── Waitlist table has an integer organization_id ──────────────────────────

  it("an admin can cancel a booking that holds a unit", async () => {
    const bookingId = await newBooking(ORG, leadId, "Cancel Me");
    const unitId = await newUnit(ORG, "501", bookingId, "booked");
    await as(ADMIN);

    const form = new FormData();
    form.set("booking_status", "Cancelled");
    form.set("cancellation_reason", "synthetic");
    const route = await import("../booking-applications/[id]/route");
    const { NextRequest } = await import("next/server");
    const res = await json(await route.PUT(
      new NextRequest(`http://t/api/booking-applications/${bookingId}`, { method: "PUT", body: form }), ctx(bookingId)));

    expect(res.body.message ?? "").not.toMatch(/integer|uuid/i);
    expect(res.status).toBe(200);
    expect((await one(`SELECT booking_status FROM booking_applications WHERE id=$1`, [bookingId])).booking_status).toBe("Cancelled");
    expect((await one(`SELECT status, booking_id FROM inventory_units WHERE id=$1`, [unitId]))).toEqual({ status: "available", booking_id: null });
  });

  it("the waitlist reports itself unavailable instead of failing", async () => {
    const unitId = await newUnit(ORG, "502", null, "available");
    await as(ADMIN);
    const route = await import("../inventory/[id]/waitlist/route");
    const list = await json(await route.GET(await req("GET", `/x`), ctx(unitId)));
    expect(list).toEqual({ status: 200, body: { success: true, data: [] } });
    const add = await json(await route.POST(await req("POST", `/x`, { lead_id: leadId }), ctx(unitId)));
    expect(add.status).toBe(503);
  });

  // ── API keys and the v1 read API ───────────────────────────────────────────

  const v1 = async (path: "bookings" | "inventory/units", key: string) => {
    const mod = path === "bookings"
      ? await import("../v1/bookings/route")
      : await import("../v1/inventory/units/route");
    return json(await mod.GET(await req("GET", `/api/v1/${path}`, undefined, { authorization: `Bearer ${key}` })));
  };

  it("v1 keys can be created, listed, edited, rotated and revoked", async () => {
    const keys = await import("../settings/api-keys/route");
    const keyRoute = await import("../settings/api-keys/[id]/route");
    const rotate = await import("../settings/api-keys/[id]/rotate/route");
    await as(ADMIN);

    const made = await json(await keys.POST(await req("POST", "/api/settings/api-keys",
      { name: "Synthetic key", scopes: ["bookings:read", "inventory:read"], ipWhitelist: [] })));
    expect(made.status).toBe(200);
    const id: number = made.body.key.id;

    const listed = await json(await keys.GET());
    expect(listed.body.data.map((k: any) => k.id)).toContain(id);
    expect((await v1("bookings", made.body.plaintextKey)).status).toBe(200);

    const patched = await json(await keyRoute.PATCH(await req("PATCH", "/x", { scopes: ["bookings:read"], ipWhitelist: [] }), ctx(id)));
    expect(patched.status).toBe(200);
    expect((await one(`SELECT scopes FROM api_keys WHERE id=$1`, [id])).scopes).toEqual(["bookings:read"]);

    // Another organization's admin can neither see nor rotate it.
    await as(OTHER_ADMIN);
    expect((await json(await keys.GET())).body.data).toEqual([]);
    const stolen = await json(await rotate.POST(await req("POST", "/x", { graceMinutes: 0 }), ctx(id)));
    expect(stolen.status).toBe(404);
    expect(stolen.body.plaintextKey).toBeUndefined();
    expect((await one(`SELECT revoked_at FROM api_keys WHERE id=$1`, [id])).revoked_at).toBeNull();

    await as(ADMIN);
    const rotated = await json(await rotate.POST(await req("POST", "/x", { graceMinutes: 0 }), ctx(id)));
    expect(rotated.status).toBe(200);
    expect((await v1("bookings", made.body.plaintextKey)).status).toBe(401);
    expect((await v1("bookings", rotated.body.plaintextKey)).status).toBe(200);

    const next = await one<{ id: number }>(`SELECT id FROM api_keys WHERE organization_id=$1 AND revoked_at IS NULL`, [ORG]);
    const revoked = await json(await keyRoute.DELETE(await req("DELETE", "/x?reason=synthetic"), ctx(next.id)));
    expect(revoked.status).toBe(200);
    expect((await v1("bookings", rotated.body.plaintextKey)).status).toBe(401);
  });

  it("a v1 key only reads its own organization's bookings and units", async () => {
    const mine = await newBooking(ORG, leadId, "Mine");
    const theirs = await newBooking(OTHER, otherLeadId, "Theirs");
    const myUnit = await newUnit(ORG, "601", null, "available");
    const theirUnit = await newUnit(OTHER, "601", null, "available");
    const { generateApiKey } = await import("@/lib/apiKeys");
    const g = generateApiKey();
    await db.query(
      `INSERT INTO api_keys (name, key_hash, key_prefix, scopes, organization_id)
       VALUES ('direct', $1, $2, '{bookings:read,inventory:read}', $3)`, [g.hash, g.prefix, ORG]);

    const bookings = await v1("bookings", g.plaintext);
    const ids = bookings.body.data.map((b: any) => b.id);
    expect(ids).toContain(mine);
    expect(ids).not.toContain(theirs);
    expect(bookings.body.meta.total).toBe(ids.length);

    const units = await v1("inventory/units", g.plaintext);
    const unitIds = units.body.data.map((u: any) => u.id);
    expect(unitIds).toContain(myUnit);
    expect(unitIds).not.toContain(theirUnit);
    expect(units.body.meta.total).toBe(unitIds.length);
    const counted = Object.values<number>(units.body.meta.countsByStatus).reduce((a, b) => a + b, 0);
    expect(counted).toBe(unitIds.length);
  });

  // ── Settings ───────────────────────────────────────────────────────────────

  it("the Sales Manager upload toggle saves to the column the import routes read", async () => {
    await as(ADMIN);
    const route = await import("../settings/sm-upload/route");
    expect((await json(await route.POST(await req("POST", "/x", { enabled: true })))).status).toBe(200);
    expect((await json(await route.GET())).body).toEqual({ success: true, enabled: true });
    expect((await one(`SELECT allow_sm_upload FROM organization_settings WHERE organization_id=$1`, [ORG])).allow_sm_upload).toBe(true);
  });

  it("workspace settings load and save for one organization only", async () => {
    await as(ADMIN);
    const route = await import("../settings/workspace/route");
    const saved = await json(await route.PATCH(await req("PATCH", "/x",
      { name: "Fix Test A renamed", industry: "Construction", currency: "AED", primaryColor: "#111111",
        secondaryColor: "#222222", lockDashboard: true, forceTheme: "dark" })));
    expect(saved.status).toBe(200);

    const got = await json(await route.GET());
    expect(got.status).toBe(200);
    expect(got.body.workspace).toMatchObject({
      name: "Fix Test A renamed", slug: "sqlfix-a", industry: "Construction", currency: "AED",
      primaryColor: "#111111", secondaryColor: "#222222", lockDashboard: true, forceTheme: "dark",
    });
    const own = await one<{ c: number }>(`SELECT count(*)::int AS c FROM booking_applications WHERE organization_id=$1`, [ORG]);
    expect(got.body.stats.bookings).toBe(own.c);

    await as(OTHER_ADMIN);
    const other = await json(await route.GET());
    expect(other.body.workspace).toMatchObject({ name: "Fix Test B", industry: "Real Estate", lockDashboard: false });
  });

  it("feature preferences report lead-number sorting even without calling columns", async () => {
    await db.query(
      `INSERT INTO organization_settings (organization_id, lead_number_sorting_enabled) VALUES ($1, true)
       ON CONFLICT (organization_id) DO UPDATE SET lead_number_sorting_enabled = true`, [ORG]);
    await as(SM);
    const route = await import("../settings/feature-prefs/route");
    const got = await json(await route.GET());
    expect(got.body.platform.leadNumberSorting).toEqual({ enabled: true });
    expect(got.body.platform.aiCalling).toEqual({ available: false });
  });

  it("notification preferences list the account address and the verified alternative", async () => {
    await db.query(
      `INSERT INTO notification_preferences (user_id, alternative_email, alternative_email_verified, organization_id)
       VALUES ($1, 'sm.alt@example.test', true, $2)`, [SM.id, ORG]);
    await as(SM);
    const route = await import("../settings/notification-preferences/route");
    const got = await json(await route.GET());
    expect(got.body.delivery.addresses).toEqual([`sqlfix_${SM.id}@example.test`, "sm.alt@example.test"]);
    expect(got.body.delivery.disabled).toBe(false);
  });

  it("self password change sends a code by default and honours the admin's switch", async () => {
    await as(SM);
    const route = await import("../settings/self-password-change/request-otp/route");
    const first = await json(await route.POST(await req("POST", "/x", {})));
    expect(first.status).toBe(200);
    expect(otpSends).toEqual([SM.id]);

    await db.query(
      `INSERT INTO user_permissions (user_id, organization_id, can_change_password) VALUES ($1, $2, false)`, [SM.id, ORG]);
    const second = await json(await route.POST(await req("POST", "/x", {})));
    expect(second.status).toBe(403);
    expect(otpSends).toEqual([SM.id]);
  });

  // ── Calls, outbox, import ──────────────────────────────────────────────────

  it("a call session can be opened for a caller lead", async () => {
    const callerLead = await one<{ id: number }>(
      `INSERT INTO caller_leads (name, contact_no, organization_id) VALUES ('Synthetic Caller', '9000000003', $1) RETURNING id`, [ORG]);
    await as(ADMIN);
    const route = await import("../call-sessions/route");
    const res = await json(await route.POST(await req("POST", "/x", { callerLeadId: callerLead.id })));
    expect(res.status).toBe(200);
    expect(res.body.phoneNumber).toBe("9000000003");

    await as(OTHER_ADMIN);
    expect((await json(await route.POST(await req("POST", "/x", { callerLeadId: callerLead.id })))).status).toBe(404);
  });

  it("a call session returns a lead's phone only to people who may work that lead", async () => {
    const hr = { id: 971004, name: "Hal Hr", role: "hr", org: ORG };
    const smOther = { id: 971005, name: "Oli Other", role: "sales manager", org: ORG };
    const recep = { id: 971006, name: "Rae Reception", role: "receptionist", org: ORG };
    for (const u of [hr, smOther, recep]) {
      await db.query(
        `INSERT INTO users (id, name, email, username, password, role, organization_id, is_active)
         VALUES ($1,$2,$3,$4,'x',$5,$6,true) ON CONFLICT (id) DO NOTHING`,
        [u.id, u.name, `sqlfix_${u.id}@example.test`, `sqlfix_${u.id}`, u.role, ORG]);
    }
    const lead = await newLead(ORG, "Synthetic Callable");
    await db.query(`UPDATE walkin_enquiries SET assigned_receptionist_user_id = $2, assigned_receptionist = $3 WHERE id = $1`,
      [lead, recep.id, recep.name]);
    const route = await import("../call-sessions/route");
    const call = async (u: (typeof ALL)[number]) => {
      await as(u);
      return json(await route.POST(await req("POST", "/x", { leadId: lead })));
    };

    for (const u of [hr, smOther]) {
      const res = await call(u as any);
      expect(res.status, u.role).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain("9000000002");
    }
    for (const u of [SM, ADMIN, recep]) {
      const res = await call(u as any);
      expect(res.status, u.role).toBe(200);
      expect(res.body.phoneNumber).toBe("9000000002");
    }
    expect((await one(`SELECT count(*)::int AS c FROM call_sessions WHERE lead_id=$1`, [lead])).c).toBe(3);
  });

  it("payroll generation from an admin session touches only that admin's organization", async () => {
    const route = await import("../hr/payroll/generate/route");
    await as(ADMIN);
    const res = await json(await route.POST(await req("POST", "/api/hr/payroll/generate")));
    expect(res.status).toBe(200);
    expect(res.body.results.map((r: any) => r.orgId)).toEqual([ORG]);

    sessionCookie = undefined;
    expect((await json(await route.POST(await req("POST", "/api/hr/payroll/generate")))).status).toBe(401);
    expect((await json(await route.POST(await req("POST", "/api/hr/payroll/generate", undefined, { "x-payroll-token": "wrong" })))).status).toBe(401);
  });

  it("a failed outbox event is recorded with a retry time instead of aborting the batch", async () => {
    await db.query(
      `INSERT INTO deal_stage_outbox (lead_id, event_type, event_ts, event_key, organization_id, status, attempts)
       VALUES ($1, 'synthetic', now(), 'sqlfix-1', $2, 'pending', 0),
              ($1, 'synthetic', now(), 'sqlfix-2', $2, 'pending', 9)`, [leadId, ORG]);
    await as(ADMIN);
    const route = await import("../cron/deal-stage-process/route");
    const res = await json(await route.POST(await req("POST", "/api/cron/deal-stage-process")));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ failed: 2, deadLettered: 1 });

    const rows = (await db.query(
      `SELECT event_key, status, attempts, next_retry_at IS NOT NULL AS retries,
              round(extract(epoch FROM next_retry_at - now())/60) AS minutes
         FROM deal_stage_outbox WHERE organization_id=$1 ORDER BY event_key`, [ORG])).rows;
    expect(rows[0]).toMatchObject({ status: "failed", attempts: 1, retries: true });
    expect(Number(rows[0].minutes)).toBe(1);
    expect(rows[1]).toMatchObject({ status: "failed", attempts: 10, retries: false });
  });

  it("an imported booking is created and locks its lead", async () => {
    const lead = await newLead(ORG, "Synthetic Import");
    const { createImportBooking } = await import("@/lib/import/createImportBooking");
    const { transaction } = await import("@/lib/db");
    await as(ADMIN);
    const result = await transaction((client) => createImportBooking(client, {
      leadId: lead, primaryName: "Synthetic Import", primaryMobile: "9000000004", orgId: ORG,
      importedByName: ADMIN.name, bookingDate: null, bookingAmount: 1000, bookingAmountRaw: "1000",
      bookingReference: null, ocrAmount: null, ocrAmountRaw: null, flatNumber: null,
      projectName: null, tower: null, wing: null, floorNumber: null,
    }));
    expect(result.bookingId).toBeGreaterThan(0);
    expect((await one(`SELECT status FROM walkin_enquiries WHERE id=$1`, [lead])).status).toBe("Closing");
    await db.query(`DELETE FROM booking_financials WHERE booking_id=$1`, [result.bookingId]);
  });
});
