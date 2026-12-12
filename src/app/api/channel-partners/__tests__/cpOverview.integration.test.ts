// @vitest-environment node
//
// GET /api/channel-partners/[id]/overview after Stage 0a-1A, against real Postgres.
//
// Opt-in: CP_OVERVIEW_TEST_DATABASE_URL must point at a LOCAL disposable database
// restored from the test-branch schema; it must not be shared with another suite.
//
// Covers: the session/role gate, the preserved response contract that both
// consumers (AssignedChannelPartnersView, CpChatPanel) read, the phone policy on
// customer contact details, Sourcing Manager scoping, tenant isolation, and the
// generic error text. The Sourcing Manager field projection is Stage 0a-1B and is
// deliberately NOT asserted here.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { ORG_A, ORG_B, USERS, lead, user, cleanup, seed, type Who } from "../../followups/__tests__/followupsHarness";

const RAW_URL = process.env.CP_OVERVIEW_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const h = vi.hoisted(() => ({ cookie: undefined as string | undefined }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && h.cookie ? { name: n, value: h.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));

type Caller = Who | "noCookie";

async function signIn(who: Caller) {
  const { invalidateRevocationCache } = await import("@/lib/serverAuth");
  for (const u of USERS) invalidateRevocationCache(u.id);
  if (who === "noCookie") { h.cookie = undefined; return; }
  const u = user(who);
  const { signSession } = await import("@/lib/sessionCookie");
  h.cookie = (await signSession({
    _id: String(u.id), isActive: true, name: u.name, role: u.role, ...(u.org ? { org: u.org } : {}),
  }))!;
}

const L1_PHONE = "9000000001";
const L1_EMAIL = "client.one@example.test";
const CP_PHONE = "9111111111";

// Every key the two consumers read, plus the ones the contract has always had.
const PARTNER_KEYS = ["id", "name", "company_name", "phone", "email", "status", "assigned_sourcing_manager_id",
  "assigned_sourcing_manager_name", "assigned_sourcing_manager_active"];
const ENQUIRY_KEYS = ["id", "client_name", "client_phone", "alt_phone", "email", "status", "created_at", "sourcing_manager_id"];
const FOLLOWUP_KEYS = ["id", "lead_id", "message", "created_by_name", "created_at", "client_name"];
const HELPER_COLUMNS = ["assigned_to_user_id", "assigned_receptionist_user_id", "overseeing_site_head_user_id",
  "overseeing_site_head", "assigned_sales_manager_id"];

describeIfDb("channel-partner overview (real Postgres)", () => {
  let db: import("pg").Pool;
  let route: typeof import("../[id]/overview/route");
  let cpId: number;
  let cpOtherId: number;

  async function overview(id: number) {
    const res = await route.GET(
      new NextRequest(`http://t/api/channel-partners/${id}/overview`),
      { params: Promise.resolve({ id: String(id) }) },
    );
    return { status: res.status, body: await res.json() };
  }

  async function wipeCp() {
    const orgs = [ORG_A, ORG_B];
    await db.query(`DELETE FROM booking_applications WHERE organization_id = ANY($1::uuid[])`, [orgs]).catch(() => {});
    await db.query(`DELETE FROM site_visits WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`UPDATE walkin_enquiries SET channel_partner_id = NULL WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM channel_partners WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  }

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    route = await import("../[id]/overview/route");
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await wipeCp();
    await cleanup(db);
    await db.end();
    const { getPool } = await import("@/lib/db");
    await getPool().end().catch(() => {});
  });

  beforeEach(async () => {
    await wipeCp();
    await cleanup(db);
    await seed(db);
    const mk = async (name: string, owner: number | null) =>
      (await db.query(
        `INSERT INTO channel_partners (name, organization_id, phone, email, assigned_sourcing_manager_id)
         VALUES ($1, $2, $3, 'cp@example.test', $4) RETURNING id`,
        [name, ORG_A, CP_PHONE, owner],
      )).rows[0].id as number;
    cpId = await mk("CP Mine", user("sourcing").id);
    cpOtherId = await mk("CP Unowned", null);
    await db.query(
      `UPDATE walkin_enquiries SET channel_partner_id = $1, email = $3 WHERE id = $2`,
      [cpId, lead("L1").id, L1_EMAIL],
    );
    await db.query(`UPDATE walkin_enquiries SET channel_partner_id = $1 WHERE id = $2`, [cpId, lead("L2").id]);
    await db.query(
      `INSERT INTO site_visits (lead_id, organization_id, visit_date, created_by, status, notes)
       VALUES ($1, $2, CURRENT_DATE, 'Seed Writer', 'scheduled', 'visit note')`,
      [lead("L1").id, ORG_A],
    );
    await signIn("noCookie");
  });

  // ── Gate ──────────────────────────────────────────────────────────────────

  describe("gate", () => {
    it("no cookie → 401", async () => {
      expect((await overview(cpId)).status).toBe(401);
    });

    it("HR is refused (403) and receives no data", async () => {
      await signIn("hr");
      const r = await overview(cpId);
      expect(r.status).toBe(403);
      expect(r.body.data).toBeUndefined();
    });

    it.each(["seniorSm", "caller", "closing", "superAdmin"] as const)("%s is refused (403, ROLE_NOT_SUPPORTED)", async (who) => {
      await signIn(who);
      const r = await overview(cpId);
      expect(r.status).toBe(403);
      expect(r.body.data).toBeUndefined();
    });

    it("a deactivated user is refused", async () => {
      await db.query(`UPDATE users SET is_active = false, sessions_revoked_at = NOW() + interval '1 minute' WHERE id = $1`, [user("sourcing").id]);
      await signIn("sourcing");
      const r = await overview(cpId);
      expect([401, 403]).toContain(r.status);
      expect(r.body.data).toBeUndefined();
    });

    it.each(["admin", "siteHead", "smOwner", "receptionist", "sourcing"] as const)("%s can open the partner they are allowed to see", async (who) => {
      await signIn(who);
      const r = await overview(cpId);
      expect(r.status).toBe(200);
      expect(r.body.success).toBe(true);
    });

    it("a Sourcing Manager who is not the partner's owner gets 404", async () => {
      await signIn("sourcing");
      const r = await overview(cpOtherId);
      expect(r.status).toBe(404);
      expect(r.body.data).toBeUndefined();
    });

    it("another organization's Admin gets 404 for this partner", async () => {
      await signIn("adminB");
      const r = await overview(cpId);
      expect(r.status).toBe(404);
      expect(r.body.data).toBeUndefined();
    });

    it("an invalid id → 400", async () => {
      await signIn("admin");
      const res = await route.GET(new NextRequest("http://t/x"), { params: Promise.resolve({ id: "abc" }) });
      expect(res.status).toBe(400);
    });
  });

  // ── Contract: existing consumers keep working ─────────────────────────────

  describe("response contract (AssignedChannelPartnersView, CpChatPanel)", () => {
    it("keeps every top-level key and every field the consumers read, and leaks no helper column", async () => {
      await signIn("admin");
      const { body } = await overview(cpId);
      const d = body.data;
      expect(Object.keys(d).sort()).toEqual(["bookings", "counts", "enquiries", "followUps", "partner", "siteVisits", "truncated"]);
      for (const k of PARTNER_KEYS) expect(d.partner).toHaveProperty(k);
      expect(d.enquiries).toHaveLength(2);
      for (const e of d.enquiries) {
        for (const k of ENQUIRY_KEYS) expect(e).toHaveProperty(k);
        for (const c of HELPER_COLUMNS) expect(e).not.toHaveProperty(c);
      }
      for (const c of HELPER_COLUMNS) expect(d.partner).not.toHaveProperty(c);
      expect(d.followUps.length).toBeGreaterThan(0);
      for (const f of d.followUps) for (const k of FOLLOWUP_KEYS) expect(f).toHaveProperty(k);
      expect(d.siteVisits).toHaveLength(1);
      expect(d.siteVisits[0].notes).toBe("visit note");
      expect(d.counts).toEqual({ enquiries: 2, siteVisits: 1, followUps: d.followUps.length, bookings: 0 });
      expect(d.truncated).toEqual({ enquiries: false, siteVisits: false, followUps: false, bookings: false });
    });

    it("follow-up text is unchanged (ten places parse it)", async () => {
      await signIn("admin");
      const msgs = (await overview(cpId)).body.data.followUps.map((f: any) => f.message).sort();
      expect(msgs).toEqual(["L1 note 1", "L1 note 2", "L1 note 3", "L2 note 1", "L2 note 2"]);
    });
  });

  // ── Phone policy ──────────────────────────────────────────────────────────

  describe("customer contact details follow the phone policy", () => {
    const l1 = (b: any) => b.data.enquiries.find((e: any) => e.client_name === "Test Lead L1");

    it("Admin gets the raw phone and email", async () => {
      await signIn("admin");
      const e = l1((await overview(cpId)).body);
      expect(e.client_phone).toBe(L1_PHONE);
      expect(e.email).toBe(L1_EMAIL);
    });

    it("the Sales Manager who owns the lead gets it raw", async () => {
      await signIn("smOwner");
      expect(l1((await overview(cpId)).body).client_phone).toBe(L1_PHONE);
    });

    // A Sourcing Manager is deliberately not asserted: the fixed 2+4 mask for that role
    // is the Stage 0a-1B projection. Today the organization's policy decides, as elsewhere.
    it.each(["receptionist"] as const)("%s (not the owner) gets it masked, nowhere in raw form", async (who) => {
      await signIn(who);
      const r = await overview(cpId);
      const e = l1(r.body);
      expect(e.client_phone).toBe("90••••0001");
      expect(e.email).toBe("c•••@example.test");
      expect(JSON.stringify(r.body)).not.toContain(L1_PHONE);
      expect(JSON.stringify(r.body)).not.toContain(L1_EMAIL);
    });
  });

  // ── Errors ────────────────────────────────────────────────────────────────

  // ── Per-lead ownership for a Sourcing Manager (0a-1B) ──────────────────────
  // Entering the overview is a partner-level decision (the partner's owner); inside it,
  // every list and every count is limited to the leads the viewer effectively owns
  // (lead-level assignment first, the partner's as the fallback). Another Sourcing
  // Manager's leads — and their site visits, follow-ups, bookings — are not returned.
  describe("Sourcing Manager sees only effectively owned leads", () => {
    const SRC = { A: 960007, B: 960021, C: 960022 }; // A is the seeded "sourcing" user and owns CP Mine
    let l3: number;

    async function signInAs(id: number, name: string) {
      const { invalidateRevocationCache } = await import("@/lib/serverAuth");
      invalidateRevocationCache(id);
      const { signSession } = await import("@/lib/sessionCookie");
      h.cookie = (await signSession({ _id: String(id), isActive: true, name, role: "sourcing manager", org: ORG_A }))!;
    }
    const assign = (leadId: number, sm: number | null) =>
      db.query(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [leadId, sm]);
    const ids = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);

    beforeEach(async () => {
      for (const [id, name] of [[SRC.B, "Bo Sourcing"], [SRC.C, "Cy Sourcing"]] as const) {
        await db.query(
          `INSERT INTO users (id, name, username, email, password, role, organization_id, is_active)
           VALUES ($1, $2, $3, $4, 'x', 'sourcing manager', $5, true)`,
          [id, name, `ownchk_${id}`, `ownchk_${id}@example.test`, ORG_A],
        );
      }
      l3 = lead("L3").id;
      await db.query(`UPDATE walkin_enquiries SET channel_partner_id = $1 WHERE id = $2`, [cpId, l3]);
      for (const l of [lead("L2").id, l3]) {
        await db.query(
          `INSERT INTO site_visits (lead_id, organization_id, visit_date, created_by, status, notes)
           VALUES ($1, $2, CURRENT_DATE, 'Seed Writer', 'scheduled', 'visit note')`, [l, ORG_A]);
      }
    });

    it("lead-level assignment to another manager hides the lead, its visits and follow-ups from the partner's owner", async () => {
      await assign(lead("L2").id, SRC.B);
      await signInAs(SRC.A, "Sol Sourcing");
      const r = await overview(cpId);
      expect(r.status).toBe(200);
      expect(ids(r.body.data.enquiries)).toEqual(ids([{ id: lead("L1").id }, { id: l3 }]));
      expect(r.body.data.siteVisits.every((v: { lead_id: number }) => v.lead_id !== lead("L2").id)).toBe(true);
      expect(r.body.data.followUps.every((f: { lead_id: number }) => f.lead_id !== lead("L2").id)).toBe(true);
      expect(JSON.stringify(r.body)).not.toContain("Test Lead L2");
    });

    it("counts are taken from the viewer's own rows", async () => {
      await assign(lead("L2").id, SRC.B);
      await signInAs(SRC.A, "Sol Sourcing");
      const data = (await overview(cpId)).body.data;
      const { counts } = data;
      expect(counts.enquiries).toBe(data.enquiries.length);
      expect(counts.siteVisits).toBe(data.siteVisits.length);
      expect(counts.followUps).toBe(data.followUps.length);
      expect(counts.enquiries).toBe(2);
    });

    it("a partner split across three managers: each lead appears only for its effective owner", async () => {
      await assign(lead("L1").id, null);          // falls back to the partner's owner, A
      await assign(lead("L2").id, SRC.B);
      await assign(l3, SRC.C);
      await signInAs(SRC.A, "Sol Sourcing");
      expect(ids((await overview(cpId)).body.data.enquiries)).toEqual([lead("L1").id]);
      // B and C do not own the partner: they cannot enter its overview at all (404), so the
      // other managers' leads cannot be reached through it either.
      await signInAs(SRC.B, "Bo Sourcing");
      expect((await overview(cpId)).status).toBe(404);
      await signInAs(SRC.C, "Cy Sourcing");
      expect((await overview(cpId)).status).toBe(404);
    });

    it("a lead with no assignment of its own falls back to the partner's owner", async () => {
      await signInAs(SRC.A, "Sol Sourcing");
      expect(ids((await overview(cpId)).body.data.enquiries)).toEqual(ids([{ id: lead("L1").id }, { id: lead("L2").id }, { id: l3 }]));
    });

    it("a reassigned lead disappears from the previous owner's next response", async () => {
      await signInAs(SRC.A, "Sol Sourcing");
      expect(ids((await overview(cpId)).body.data.enquiries)).toContain(lead("L1").id);
      await assign(lead("L1").id, SRC.B);
      const after = await overview(cpId);
      expect(ids(after.body.data.enquiries)).not.toContain(lead("L1").id);
      expect(after.body.data.counts.enquiries).toBe(2);
    });

    it("every lead reassigned: the owner still opens the partner and gets empty lists and zero counts", async () => {
      for (const l of [lead("L1").id, lead("L2").id, l3]) await assign(l, SRC.B);
      await signInAs(SRC.A, "Sol Sourcing");
      const r = await overview(cpId);
      expect(r.status).toBe(200);
      expect(r.body.data.enquiries).toEqual([]);
      expect(r.body.data.siteVisits).toEqual([]);
      expect(r.body.data.followUps).toEqual([]);
      expect(r.body.data.bookings).toEqual([]);
      expect(r.body.data.counts).toEqual({ enquiries: 0, siteVisits: 0, followUps: 0, bookings: 0 });
      expect(r.body.data.truncated.followUps).toBe(false);
    });

    it("a partner nobody owns gives a Sourcing Manager nothing (404), whoever owns its leads", async () => {
      await db.query(`UPDATE walkin_enquiries SET channel_partner_id = $1, sourcing_manager_id = $2 WHERE id = $3`, [cpOtherId, SRC.A, lead("L1").id]);
      await signInAs(SRC.A, "Sol Sourcing");
      expect((await overview(cpOtherId)).status).toBe(404);
    });

    it("another organization's partner confers no ownership", async () => {
      const foreign = (await db.query(
        `INSERT INTO channel_partners (name, organization_id, phone, assigned_sourcing_manager_id)
         VALUES ('Foreign CP', $1, '9222222222', $2) RETURNING id`, [ORG_B, SRC.A])).rows[0].id as number;
      await signInAs(SRC.A, "Sol Sourcing");
      expect((await overview(foreign)).status).toBe(404); // not found in this tenant
    });

    it("the partner list's totals count only the viewer's own leads (dashboard numbers match what they can open)", async () => {
      await assign(lead("L2").id, SRC.B);
      const listRoute = await import("../route");
      const list = async () => {
        const res = await listRoute.GET(new NextRequest("http://t/api/channel-partners"));
        return (await res.json()).data as { id: number; lead_count: string | number }[];
      };
      await signInAs(SRC.A, "Sol Sourcing");
      expect(Number((await list()).find((p) => p.id === cpId)!.lead_count)).toBe(2);
      await assign(l3, SRC.B);
      expect(Number((await list()).find((p) => p.id === cpId)!.lead_count)).toBe(1);
      await signIn("admin");
      expect(Number((await list()).find((p) => p.id === cpId)!.lead_count)).toBe(3); // staff still see the whole partner
    });

    it("Admin still sees the whole partner", async () => {
      await assign(lead("L2").id, SRC.B);
      await signIn("admin");
      expect(ids((await overview(cpId)).body.data.enquiries)).toEqual(ids([{ id: lead("L1").id }, { id: lead("L2").id }, { id: l3 }]));
    });
  });

  it("a database failure returns the generic message, not the driver's text", async () => {
    await signIn("admin");
    // Break one of the four reads for the duration of the call (disposable database).
    await db.query(`ALTER TABLE booking_applications RENAME COLUMN lead_id TO lead_id_broken`);
    let r!: { status: number; body: any };
    try { r = await overview(cpId); }
    finally { await db.query(`ALTER TABLE booking_applications RENAME COLUMN lead_id_broken TO lead_id`); }
    expect(r.status).toBe(500);
    expect(r.body.message).toBe("Failed to load the partner overview.");
    expect(JSON.stringify(r.body)).not.toContain("lead_id_broken");
  });
});
