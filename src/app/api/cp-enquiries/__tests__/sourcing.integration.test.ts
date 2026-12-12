// @vitest-environment node
//
// Sourcing Manager access, ownership and projection (Stage 0a-1B), real Postgres.
//
// Opt-in: SOURCING_TEST_DATABASE_URL must point at a LOCAL disposable database
// restored from the test-branch schema, used by this suite alone. Only the cookie
// source is mocked; nothing here can send email, push, SMS or WhatsApp.
//
// The one rule under test: the effective Sourcing Manager of a lead is
// COALESCE(lead.sourcing_manager_id, partner.assigned_sourcing_manager_id), with the
// partner joined inside the lead's organization.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { ORG_A, ORG_B, USERS, lead, user, cleanup, seed, type Who } from "../../followups/__tests__/followupsHarness";

const RAW_URL = process.env.SOURCING_TEST_DATABASE_URL;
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

// Two more Sourcing Managers: B in org A (the second owner), and C in org B.
const SM_B = { id: 960021, name: "Bo Sourcing", role: "sourcing manager", org: ORG_A };
const SM_C = { id: 960023, name: "Cy Sourcing", role: "sourcing manager", org: ORG_B };
const EXTRA = { smB: SM_B, smC: SM_C } as const;
type Caller = Who | keyof typeof EXTRA | "noCookie";

async function signIn(who: Caller) {
  const { invalidateRevocationCache } = await import("@/lib/serverAuth");
  for (const u of [...USERS, SM_B, SM_C]) invalidateRevocationCache(u.id);
  if (who === "noCookie") { h.cookie = undefined; return; }
  const u = who in EXTRA ? EXTRA[who as keyof typeof EXTRA] : user(who as Who);
  const { signSession } = await import("@/lib/sessionCookie");
  h.cookie = (await signSession({
    _id: String(u.id), isActive: true, name: u.name, role: u.role, ...(u.org ? { org: u.org } : {}),
  }))!;
}

const A_ID = user("sourcing").id; // Sourcing Manager "A"
const PHONE = (label: "L1" | "L2" | "L3" | "LG") => `90000000${String(["L1", "L2", "L3", "LG", "LB"].indexOf(label) + 1).padStart(2, "0")}`;

describeIfDb("Sourcing Manager ownership, overview and cp-enquiries (real Postgres)", () => {
  let db: import("pg").Pool;
  let overviewRoute: typeof import("../../channel-partners/[id]/overview/route");
  let listRoute: typeof import("../route");
  let oneRoute: typeof import("../[id]/route");
  let historyRoute: typeof import("../[id]/assignment-history/route");
  let cp1: number;
  let cpB: number;

  const overview = async (id: number) => {
    const res = await overviewRoute.GET(new NextRequest(`http://t/x/${id}/overview`), { params: Promise.resolve({ id: String(id) }) });
    return { status: res.status, body: await res.json() };
  };
  const list = async () => {
    const res = await listRoute.GET(new NextRequest("http://t/api/cp-enquiries"));
    return { status: res.status, body: await res.json() };
  };
  const one = async (id: number | string) => {
    const res = await oneRoute.GET(new NextRequest(`http://t/api/cp-enquiries/${id}`), { params: Promise.resolve({ id: String(id) }) });
    return { status: res.status, body: await res.json() };
  };
  const history = async (id: number | string) => {
    const res = await historyRoute.GET(new NextRequest(`http://t/api/cp-enquiries/${id}/assignment-history`), { params: Promise.resolve({ id: String(id) }) });
    return { status: res.status, body: await res.json() };
  };
  const setLeadSm = (label: "L1" | "L2" | "L3" | "LG", sm: number | null) =>
    db.query(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [lead(label).id, sm]);

  async function wipe() {
    const orgs = [ORG_A, ORG_B];
    await db.query(`DELETE FROM booking_applications WHERE organization_id = ANY($1::uuid[])`, [orgs]).catch(() => {});
    await db.query(`DELETE FROM site_visits WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`UPDATE walkin_enquiries SET channel_partner_id = NULL, sourcing_manager_id = NULL WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM channel_partners WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [[SM_B.id, SM_C.id]]);
  }

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    overviewRoute = await import("../../channel-partners/[id]/overview/route");
    listRoute = await import("../route");
    oneRoute = await import("../[id]/route");
    historyRoute = await import("../[id]/assignment-history/route");
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await wipe();
    await cleanup(db);
    await db.end();
    const { getPool } = await import("@/lib/db");
    await getPool().end().catch(() => {});
  });

  beforeEach(async () => {
    await wipe();
    await cleanup(db);
    await seed(db);
    for (const u of [SM_B, SM_C]) {
      await db.query(
        `INSERT INTO users (id, name, username, email, password, role, organization_id, is_active)
         VALUES ($1, $2, $3, $4, 'x', $5, $6, true)`,
        [u.id, u.name, `fuchar_${u.id}`, `fuchar_${u.id}@example.test`, u.role, u.org]);
    }
    const mkCp = async (name: string, owner: number, org: string) =>
      (await db.query(
        `INSERT INTO channel_partners (name, organization_id, phone, email, assigned_sourcing_manager_id)
         VALUES ($1, $2, '9111111111', 'cp@example.test', $3) RETURNING id`, [name, org, owner])).rows[0].id as number;
    cp1 = await mkCp("CP One", A_ID, ORG_A);
    // A partner of ORG B whose owner column holds ORG A's manager id: it must never
    // make that manager an owner of an org A lead.
    cpB = await mkCp("CP Foreign", A_ID, ORG_B);

    // L1 inherits the partner's manager (A). L2 is the lead-level manager B's. L3 points at
    // the foreign partner and has no manager. LG has no partner, lead-level A. LB is org B.
    const bind = (label: "L1" | "L2" | "L3" | "LG", cp: number | null, sm: number | null) =>
      db.query(
        `UPDATE walkin_enquiries SET channel_partner_id = $2, sourcing_manager_id = $3, source = 'Channel Partner',
                email = $4, address = '12 Main Road', occupation = 'Engineer', organization = 'Acme Corp'
          WHERE id = $1`,
        [lead(label).id, cp, sm, `${label.toLowerCase()}@example.test`]);
    await bind("L1", cp1, null);
    await bind("L2", cp1, SM_B.id);
    await bind("L3", cpB, null);
    await bind("LG", null, A_ID);

    const fu = (label: "L1" | "L2", message: string, type: string | null) =>
      db.query(
        `INSERT INTO follow_ups (lead_id, message, created_by_name, organization_id, follow_up_type, created_at)
         VALUES ($1, $2, 'Seed Writer', $3, $4, TIMESTAMPTZ '2026-12-02 10:00:00+00')`,
        [lead(label).id, message, ORG_A, type]);
    await fu("L1", `Typed: reach the client on ${PHONE("L1")} or l1@example.test`, "note");
    await fu("L1", "internal chatter", "internal_message");
    await fu("L1", "reply chatter", "sm_reply");
    await fu("L1", "AI said the budget is 90 lakh", "voice_call");
    await fu("L1", JSON.stringify({ call_session_id: 5, duration_seconds: 61, phone_number: PHONE("L1"), recording_r2_key: "recs/secret.mp3" }), "call");
    await fu("L1", "🏦 Loan Update:\n• Loan Required: Yes\n• Status: Approved\n• Bank Name: HDFC Secret\n• CIBIL Score: 781", "note");
    await fu("L1", "📋 Booking Application Submitted by X (Sales Manager)\n• Booking No: B-1\n• Amount: 7777777", "note");
    await fu("L2", "L2 private note for manager B", "note");

    for (const label of ["L1", "L2"] as const) {
      await db.query(
        `INSERT INTO site_visits (lead_id, organization_id, visit_date, created_by, status, notes)
         VALUES ($1, $2, CURRENT_DATE, 'Seed Writer', 'scheduled', $3)`,
        [lead(label).id, ORG_A, `${label} visit, phone ${PHONE(label)}`]);
      await db.query(
        `INSERT INTO booking_applications (lead_id, organization_id, sourced_by_channel_partner_id, booking_number)
         VALUES ($1, $2, $3, $4)`, [lead(label).id, ORG_A, cp1, `BK-${label}`]);
    }
    await signIn("noCookie");
  });

  const leadIdsOf = (rows: any[]) => rows.map((r) => String(r.lead_id ?? r.id)).sort();
  const L = (...labels: Array<"L1" | "L2" | "L3" | "LG">) => labels.map((l) => String(lead(l).id)).sort();

  // ── Overview: per-lead filtering, counts and projection ───────────────────
  describe("overview, Sourcing Manager branch", () => {
    it("shows only the leads the caller effectively owns, with counts taken after filtering", async () => {
      await signIn("sourcing");
      const r = await overview(cp1);
      expect(r.status).toBe(200);
      const d = r.body.data;
      expect(d.enquiries.map((e: any) => String(e.id))).toEqual(L("L1"));
      expect(leadIdsOf(d.siteVisits)).toEqual(L("L1"));
      expect(new Set(d.followUps.map((f: any) => String(f.lead_id)))).toEqual(new Set(L("L1")));
      expect(d.bookings.map((b: any) => b.booking_number)).toEqual(["BK-L1"]); // BK-L2 is hidden (booking_applications.lead_id is NOT NULL, so a lead-less booking cannot exist)
      expect(d.counts).toEqual({ enquiries: 1, siteVisits: 1, followUps: d.followUps.length, bookings: 1 });
      expect(JSON.stringify(r.body)).not.toContain("L2 private note");
    });

    it("projects follow-ups: typed notes kept and masked, internal / voice / loan / booking / call reduced", async () => {
      await signIn("sourcing");
      const d = (await overview(cp1)).body.data;
      const msgs: string[] = d.followUps.map((f: any) => f.message);
      expect(msgs.some((m) => m.startsWith("Typed: reach the client on 90••••0001 or l•••@example.test"))).toBe(true);
      expect(msgs).toContain("Call · 1m 1s · recording available");
      expect(msgs).toContain("🏦 Loan Update: Loan required: Yes · Status: Approved");
      expect(msgs).toContain("AI voice call (summary not shown)");
      expect(msgs.some((m) => m.includes("Booking No: B-1") && !m.includes("7777777"))).toBe(true);
      expect(msgs.some((m) => m.includes("chatter"))).toBe(false);
      expect(d.followUps.every((f: any) => typeof f.kind === "string" && typeof f.redacted === "boolean")).toBe(true);
      expect(d.followUps.every((f: any) => !("follow_up_type" in f))).toBe(true);
    });

    it("no raw phone, email, address, employer, recording key or amount anywhere in the response", async () => {
      await signIn("sourcing");
      const wire = JSON.stringify((await overview(cp1)).body);
      for (const bad of [PHONE("L1"), "l1@example.test", "12 Main Road", "Engineer", "Acme Corp", "recs/secret.mp3",
        "HDFC Secret", "781", "7777777", "90 lakh", "call_session_id"]) {
        expect(wire, bad).not.toContain(bad);
      }
    });

    it("keeps the response shape the existing consumers read", async () => {
      await signIn("sourcing");
      const d = (await overview(cp1)).body.data;
      expect(Object.keys(d).sort()).toEqual(["bookings", "counts", "enquiries", "followUps", "partner", "siteVisits", "truncated"]);
      for (const k of ["id", "name", "company_name", "phone", "email", "status", "assigned_sourcing_manager_id", "assigned_sourcing_manager_name"]) expect(d.partner).toHaveProperty(k);
      for (const k of ["id", "client_name", "client_phone", "alt_phone", "email", "status", "created_at", "sourcing_manager_id"]) expect(d.enquiries[0]).toHaveProperty(k);
      for (const k of ["id", "lead_id", "message", "created_by_name", "created_at", "client_name"]) expect(d.followUps[0]).toHaveProperty(k);
      expect(d.enquiries[0]).not.toHaveProperty("assigned_to_user_id");
    });

    it("the CP-level owner loses a lead the moment it is reassigned to another manager, and the new owner gains it", async () => {
      await setLeadSm("L1", SM_B.id);
      await signIn("sourcing");
      const a = (await overview(cp1)).body.data;
      expect(a.enquiries).toEqual([]);
      expect(a.counts).toEqual({ enquiries: 0, siteVisits: 0, followUps: 0, bookings: 0 });
      // B owns L1 and L2 now, but entering the overview is still a partner-level decision: B is
      // not the partner's manager, so the overview stays closed to them (D26 is the way in).
      await signIn("smB");
      expect((await overview(cp1)).status).toBe(404);
    });

    it("another organization's manager and another organization's partner get nothing", async () => {
      await signIn("smC");
      expect((await overview(cp1)).status).toBe(404);
      await signIn("sourcing");
      expect((await overview(cpB)).status).toBe(404); // org B's partner, though it names A as owner
    });

    it("Admin still sees the whole partner, unprojected", async () => {
      await signIn("admin");
      const d = (await overview(cp1)).body.data;
      expect(d.enquiries.map((e: any) => String(e.id)).sort()).toEqual(L("L1", "L2"));
      expect(d.enquiries.find((e: any) => String(e.id) === String(lead("L1").id)).client_phone).toBe(PHONE("L1"));
      expect(d.bookings).toHaveLength(2);
      expect(d.followUps.some((f: any) => f.message.includes("internal chatter"))).toBe(true);
    });

    it("a Sales Manager sees only the leads canEditLead allows (no bypass of the follow-up rules)", async () => {
      await signIn("smOwner"); // owns L1
      const d = (await overview(cp1)).body.data;
      expect(d.enquiries.map((e: any) => String(e.id))).toEqual(L("L1"));
      expect(new Set(d.followUps.map((f: any) => String(f.lead_id)))).toEqual(new Set(L("L1")));
      expect(d.followUps.some((f: any) => f.message.includes("chatter"))).toBe(false);
      expect(d.bookings.map((b: any) => b.booking_number)).toEqual(["BK-L1"]);
      expect(d.enquiries[0].client_phone).toBe(PHONE("L1")); // own lead: policy applies as before
    });
  });

  // ── cp-enquiries list / detail / assignment history ───────────────────────
  describe("cp-enquiries", () => {
    it("list: the effective owner's leads only (inherited and lead-level, partner or none), masked", async () => {
      await signIn("sourcing");
      const r = await list();
      expect(r.status).toBe(200);
      expect(r.body.data.map((x: any) => String(x.id)).sort()).toEqual(L("L1", "LG"));
      const l1 = r.body.data.find((x: any) => String(x.id) === String(lead("L1").id));
      expect(l1.client_phone).toBe("90••••0001");
      expect(l1.email).toBe("l•••@example.test");
      expect(l1.address).toBeNull();
      expect(l1.occupation).toBeNull();
      expect(l1.organization).toBeNull();
      expect(JSON.stringify(r.body)).not.toContain(PHONE("L1"));
    });

    it("list: the other manager sees their own lead; a manager of another tenant sees nothing", async () => {
      await signIn("smB");
      expect((await list()).body.data.map((x: any) => String(x.id))).toEqual(L("L2"));
      await signIn("smC");
      expect((await list()).body.data).toEqual([]);
    });

    it("list: Admin is unchanged and unmasked", async () => {
      await signIn("admin");
      const r = await list();
      const l1 = r.body.data.find((x: any) => String(x.id) === String(lead("L1").id));
      expect(l1.client_phone).toBe(PHONE("L1"));
      expect(l1.address).toBe("12 Main Road");
    });

    it("detail: inherited lead and lead-level lead are readable; others' leads and foreign-partner leads are 403", async () => {
      await signIn("sourcing");
      expect((await one(lead("L1").id)).status).toBe(200);  // inherited from the partner (was 403 before 0a-1B)
      expect((await one(lead("LG").id)).status).toBe(200);  // lead-level, no partner at all
      expect((await one(lead("L2").id)).status).toBe(403);  // lead-level manager B
      expect((await one(lead("L3").id)).status).toBe(403);  // partner belongs to another organization: no owner
    });

    it("detail: masked contact, no address / occupation / employer, generic error text", async () => {
      await signIn("sourcing");
      const d = (await one(lead("L1").id)).body.data;
      expect(d.client_phone).toBe("90••••0001");
      expect(d.email).toBe("l•••@example.test");
      for (const k of ["address", "occupation", "organization"]) expect(d[k]).toBeNull();
      expect(JSON.stringify(d)).not.toContain(PHONE("L1"));
    });

    it("detail: knowing an id grants nothing; another organization's lead is 404", async () => {
      await signIn("smB");
      expect((await one(lead("L1").id)).status).toBe(403);
      await signIn("sourcing");
      expect((await one(lead("LB").id)).status).toBe(404);
      await signIn("smC");
      expect((await one(lead("L1").id)).status).toBe(404);
    });

    it("detail: reassignment moves access from the previous owner to the new one", async () => {
      await signIn("sourcing");
      expect((await one(lead("L1").id)).status).toBe(200);
      await setLeadSm("L1", SM_B.id);
      expect((await one(lead("L1").id)).status).toBe(403);
      await signIn("smB");
      expect((await one(lead("L1").id)).status).toBe(200);
    });

    it("assignment history follows the same rule", async () => {
      await signIn("sourcing");
      expect((await history(lead("L1").id)).status).toBe(200);
      expect((await history(lead("L2").id)).status).toBe(403);
      expect((await history(lead("LB").id)).status).toBe(404);
      await setLeadSm("L1", SM_B.id);
      expect((await history(lead("L1").id)).status).toBe(403);
      await signIn("smB");
      expect((await history(lead("L1").id)).status).toBe(200);
      await signIn("admin");
      expect((await history(lead("L2").id)).status).toBe(200);
    });

    it("a lead with a lead-level manager and no partner needs no partner row to be owned", async () => {
      await signIn("sourcing");
      const r = await one(lead("LG").id);
      expect(r.status).toBe(200);
      expect(r.body.data.channel_partner_id).toBeNull();
    });
  });
});
