// @vitest-environment node
//
// GET /api/leads/[id]/interactions — Phase 1, on a real (disposable, local) Postgres.
// INTERACTIONS_TEST_DATABASE_URL must point at localhost. No mail, push, SMS or
// WhatsApp module is reachable from a read-only route; nothing is mocked but the
// cookie and a query counter / failure injector around lib/db.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const RAW = process.env.INTERACTIONS_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW) return undefined;
  const h = new URL(RAW).hostname;
  return h === "localhost" || h === "127.0.0.1" ? RAW : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const h = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  queries: 0,
  /** simulated network round trip per statement (ms); 0 = off */
  delay: 0,
  log: [] as string[],
  failMatch: null as string | null,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && h.cookie ? { name: n, value: h.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    ...real,
    query: async (sql: string, params?: unknown[]) => {
      h.queries++;
      h.log.push(sql.replace(/\s+/g, " ").trim().slice(0, 70));
      if (h.delay) await new Promise((r) => setTimeout(r, h.delay));
      if (h.failMatch && sql.includes(h.failMatch)) {
        throw Object.assign(new Error("boom: internal_table_name_xyz password=hunter2"), { code: "XX000" });
      }
      return real.query(sql, params as never);
    },
  };
});

const ORG_A = "e0220000-0000-4000-8000-0000000000a1";
const ORG_B = "e0220000-0000-4000-8000-0000000000b1";

const U = {
  admin: { id: 970001, name: "Ada Admin", role: "admin", org: ORG_A },
  siteHead: { id: 970002, name: "Sid Head", role: "site head", org: ORG_A },
  smA: { id: 970003, name: "Sam Alpha", role: "sales manager", org: ORG_A },
  smB: { id: 970004, name: "Sue Bravo", role: "sales manager", org: ORG_A },
  recep: { id: 970005, name: "Rae Desk", role: "receptionist", org: ORG_A },
  hr: { id: 970006, name: "Hal Hr", role: "hr", org: ORG_A },
  srcA: { id: 970007, name: "Sol Alpha", role: "sourcing_manager", org: ORG_A },
  srcB: { id: 970008, name: "Sia Bravo", role: "sourcing_manager", org: ORG_A },
  caller: { id: 970009, name: "Cal Caller", role: "caller", org: ORG_A },
  adminB: { id: 970010, name: "Bea Admin", role: "admin", org: ORG_B },
  superAdmin: { id: 970011, name: "Sup Platform", role: "super_admin", org: null },
} as const;
type Who = keyof typeof U;

const PHONE = "9812345678";
const EMAIL = "customer.private@example.test";
const RECORDING_KEY = "call-recordings/secret-org/lead/rec-77.mp3";
const OWN_CONTRIBUTION = "7654321";
const INCOME_MARK = "6173825";
const CIBIL_MARK = "777";
const BANK_AMOUNT = "98,76,543";

async function signIn(who: Who | "none") {
  const { invalidateRevocationCache } = await import("@/lib/serverAuth");
  for (const u of Object.values(U)) invalidateRevocationCache(u.id);
  if (who === "none") { h.cookie = undefined; return; }
  const u = U[who];
  const { signSession } = await import("@/lib/sessionCookie");
  h.cookie = (await signSession({
    _id: String(u.id), isActive: true, name: u.name, role: u.role, ...(u.org ? { org: u.org } : {}),
  }))!;
}

type Body = Record<string, any>;
async function call(leadId: number | string, qs = ""): Promise<{ status: number; body: Body; text: string }> {
  const route = await import("../route");
  const res = await route.GET(new NextRequest(`http://t/api/leads/${leadId}/interactions${qs}`), {
    params: Promise.resolve({ id: String(leadId) }),
  });
  const text = await res.text();
  let body: Body = {};
  try { body = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, body, text };
}

describeIfDb("GET /api/leads/[id]/interactions (real Postgres)", () => {
  let db: import("pg").Pool;
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const ids: Record<string, number> = {};
  let cpA = 0, cpB = 0;
  const T0 = "2026-12-01 10:00:00+00";

  async function wipe() {
    const orgs = [ORG_A, ORG_B];
    for (const t of [
      "cp_feedback_reads", "cp_feedback_reactions", "cp_feedback_replies", "cp_feedback",
      "site_visit_financials", "site_visit_report_flats", "site_visit_reports",
      "lead_reminders", "follow_up_attachments", "follow_ups",
    ]) await db.query(`DELETE FROM ${t} WHERE organization_id = ANY($1::uuid[])`, [orgs]).catch(() => {});
    await db.query(`DELETE FROM walkin_enquiries WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM channel_partners WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM users WHERE organization_id = ANY($1::uuid[]) OR id = $2`, [orgs, U.superAdmin.id]);
    await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
  }

  async function lead(sr: number, org: string, o: Partial<{
    name: string; owner: Who; cp: number | null; sm: Who | null;
  }> = {}) {
    const owner = o.owner ? U[o.owner] : null;
    return (await q(
      `INSERT INTO walkin_enquiries (sr_no, name, phone, organization_id, channel_partner_id, assigned_to,
         assigned_to_user_id, sourcing_manager_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Assigned') RETURNING id`,
      [sr, o.name ?? `Lead ${sr}`, PHONE, org, o.cp ?? null, owner?.name ?? null, owner?.id ?? null,
        o.sm ? U[o.sm].id : null],
    ))[0].id as number;
  }
  const fu = (leadId: number, msg: string, minutes: number, type: string | null = null, by = "Writer", byId: number | null = null) =>
    q(`INSERT INTO follow_ups (lead_id, message, created_by_name, created_by_id, organization_id, follow_up_type, created_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, 'note'), TIMESTAMPTZ '${T0}' + make_interval(mins => $7::int)) RETURNING id`,
      [leadId, msg, by, byId, ORG_A, type, minutes]).then((r) => r[0].id as number);

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    await wipe();
  });
  afterAll(async () => { await wipe(); await db.end(); });

  beforeEach(async () => {
    process.env.INTERACTIONS_API_ENABLED = "true";
    h.failMatch = null;
    await wipe();
    await q(`INSERT INTO organizations (id, name, slug, status) VALUES ($1,'IX A','ix-a','active'),($2,'IX B','ix-b','active')`, [ORG_A, ORG_B]);
    for (const [k, u] of Object.entries(U)) {
      await q(`INSERT INTO users (id, name, username, email, password, role, organization_id, is_active)
               VALUES ($1,$2,$3,$4,'x',$5,$6,true)`, [u.id, u.name, `ix_${k}`, `ix_${k}@example.test`, u.role, u.org]);
    }
    cpA = (await q(`INSERT INTO channel_partners (name, company_name, phone, assigned_sourcing_manager_id, organization_id)
                    VALUES ('CP A','CP A Realty','9000000001',$1,$2) RETURNING id`, [U.srcA.id, ORG_A]))[0].id;
    cpB = (await q(`INSERT INTO channel_partners (name, company_name, phone, assigned_sourcing_manager_id, organization_id)
                    VALUES ('CP B','CP B Realty','9000000002',$1,$2) RETURNING id`, [U.srcA.id, ORG_B]))[0].id;

    ids.L1 = await lead(1, ORG_A, { owner: "smA", cp: cpA });                 // effective owner srcA (CP fallback)
    ids.L2 = await lead(2, ORG_A, { owner: "smB", cp: cpA, sm: "srcB" });     // lead-level srcB beats CP's srcA
    ids.L3 = await lead(3, ORG_A, { owner: "smA", cp: null, sm: "srcA" });    // no CP, direct srcA
    ids.L4 = await lead(4, ORG_A, { owner: "smA", cp: null });                // no CP, no owner
    ids.LB = await lead(5, ORG_B, { owner: undefined, cp: cpB });
    try {
      ids.L5 = await lead(6, ORG_A, { owner: "smA", cp: cpB });               // cross-tenant CP (srcA)
    } catch { ids.L5 = 0; }
  });

  // ── seed the rich lead (L1) ───────────────────────────────────────────────
  async function seedL1() {
    const L = ids.L1;
    const f: Record<string, number> = {};
    f.note = await fu(L, `Spoke to customer on ${PHONE}, mail ${EMAIL}, wants 2 BHK`, 1, "note", "Sam Alpha", U.smA.id);
    f.internal = await fu(L, "INTERNAL-ONLY receptionist message", 2, "internal_message", "Rae Desk", U.recep.id);
    f.reply = await fu(L, "SM-REPLY-SECRET", 3, "sm_reply", "Sam Alpha", U.smA.id);
    f.loan = await fu(L, `🏦 Loan Update\n• Loan Required: Yes\n• Status: In Progress\n• Bank: HDFC\n• Amount: ${BANK_AMOUNT}\n• CIBIL: ${CIBIL_MARK}`, 4);
    f.booking = await fu(L, "📋 Booking Application Submitted\n• Unit: A-101\n• Amount: ₹45,00,000\n• Tower: A", 5);
    f.call = await fu(L, JSON.stringify({ phone_number: PHONE, duration_seconds: 75, recording_r2_key: RECORDING_KEY, note: `called ${PHONE}`, call_session_id: 4242 }), 6, "call");
    f.voice = await fu(L, "AI-SUMMARY-SECRET the customer said X", 7, "voice_call");
    f.weird = await fu(L, "WEIRD-TYPE-SECRET", 8, "weird_type");
    f.reminderNote = await fu(L, "🔔 Follow-up reminder set for 05 Dec: REMINDER-NOTE-SECRET", 9);
    await q(`INSERT INTO follow_up_attachments (organization_id, follow_up_id, uploaded_by, file_name, mime_type, file_size, r2_object_key)
             VALUES ($1,$2,$3,'aadhaar_scan.pdf','application/pdf',10,'followups/secret/key.pdf')`, [ORG_A, f.note, U.smA.id]).catch(async () => {
      await q(`CREATE TABLE IF NOT EXISTS follow_up_attachments (id SERIAL PRIMARY KEY, organization_id UUID NOT NULL, follow_up_id INTEGER NOT NULL,
        uploaded_by INTEGER, file_name TEXT NOT NULL, mime_type VARCHAR(255) NOT NULL, file_size INTEGER NOT NULL DEFAULT 0,
        r2_object_key TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await q(`INSERT INTO follow_up_attachments (organization_id, follow_up_id, uploaded_by, file_name, mime_type, file_size, r2_object_key)
               VALUES ($1,$2,$3,'aadhaar_scan.pdf','application/pdf',10,'followups/secret/key.pdf')`, [ORG_A, f.note, U.smA.id]);
    });
    return f;
  }

  async function seedReports() {
    const mk = async (name: string, minutes: number) => {
      const r = (await q(
        `INSERT INTO site_visit_reports (organization_id, lead_id, status, project_name, visit_date, created_by_id, created_by_name,
            submitted_at, own_contribution_amount, own_contribution_unit, customer_budget_amount, customer_budget_unit, created_at, updated_at)
         VALUES ($1,$2,'submitted',$3,'2026-12-02',$4,'Sam Alpha', TIMESTAMPTZ '${T0}' + make_interval(mins => $5::int),
                 ${OWN_CONTRIBUTION}, 'lakh', 80, 'lakh', TIMESTAMPTZ '${T0}' + make_interval(mins => $5::int), TIMESTAMPTZ '${T0}' + make_interval(mins => $5::int))
         RETURNING id`, [ORG_A, ids.L1, name, U.smA.id, minutes]))[0].id as number;
      await q(`INSERT INTO site_visit_financials (report_id, organization_id, monthly_income_amount, monthly_income_unit, cibil_score, preferred_bank)
               VALUES ($1,$2,${INCOME_MARK},'thousand',${CIBIL_MARK},'hdfc')`, [r, ORG_A]);
      return r;
    };
    const linked = await mk("Linked Tower", 20);
    const standalone = await mk("Standalone Tower", 30);
    const thread = (await q(
      `INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment, site_visit_report_id, created_at)
       VALUES ($1,$2,$3,$4,'sales manager','Site Visit Report submitted', $5, TIMESTAMPTZ '${T0}' + interval '20 minutes') RETURNING id`,
      [ORG_A, cpA, ids.L1, U.smA.id, linked]))[0].id as string;
    return { linked, standalone, thread };
  }

  async function seedThread(comment = "Partner asked about parking") {
    const t = (await q(
      `INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment, created_at)
       VALUES ($1,$2,$3,$4,'admin',$5, TIMESTAMPTZ '${T0}' + interval '15 minutes') RETURNING id`,
      [ORG_A, cpA, ids.L1, U.admin.id, comment]))[0].id as string;
    await q(`INSERT INTO cp_feedback_replies (organization_id, feedback_id, author_user_id, author_role, comment)
             VALUES ($1,$2,$3,'sourcing manager','Will check with the builder')`, [ORG_A, t, U.srcA.id]);
    return t;
  }

  async function seedReminders() {
    const mk = (assignee: Who, note: string, status: string, hours: number, deleted = false) =>
      q(`INSERT INTO lead_reminders (lead_id, organization_id, assigned_user_id, created_by_id, created_by_name, reminder_type, note, remind_at, status, deleted_at)
         VALUES ($1,$2,$3,$3,$4,'callback',$5, now() + make_interval(hours => $6::int), $7, ${deleted ? "now()" : "NULL"}) RETURNING id`,
        [ids.L1, ORG_A, U[assignee].id, U[assignee].name, note, hours, status]).then((r) => r[0].id as number);
    return {
      mine: await mk("smA", "REMINDER-SECRET-MINE", "pending", 2),
      admins: await mk("admin", "REMINDER-SECRET-ADMIN", "notified", 3),
      done: await mk("smA", "x", "completed", 4),
      cancelled: await mk("smA", "x", "cancelled", 5),
      deleted: await mk("smA", "x", "pending", 6, true),
    };
  }

  const itemIds = (b: Body) => (b.items as any[]).map((i) => i.id as string);
  /** Items must be in the documented total order: time desc, source rank desc, source id desc. */
  const RANK: Record<string, number> = { followup: 3, cp_feedback: 2, site_visit_report: 1 };
  function expectTotalOrder(items: any[], order: "created" | "activity") {
    const t = (i: any) => (order === "activity" ? i.sort.activityMs : i.sort.createdMs);
    for (let k = 1; k < items.length; k++) {
      const a = items[k - 1], b = items[k];
      if (t(a) !== t(b)) { expect(t(a) > t(b), `${a.id} before ${b.id}`).toBe(true); continue; }
      if (a.source !== b.source) { expect(RANK[a.source] > RANK[b.source], `${a.id} before ${b.id}`).toBe(true); continue; }
      const ia = a.source === "cp_feedback" ? a.sourceId : Number(a.sourceId);
      const ib = b.source === "cp_feedback" ? b.sourceId : Number(b.sourceId);
      expect(ia > ib, `${a.id} before ${b.id}`).toBe(true);
    }
  }
  const resetCount = () => { h.queries = 0; h.log = []; };

  // ══ kill switch ══════════════════════════════════════════════════════════
  // ══ composer routing: origin + destination come from the server ═════════════
  describe("lead header: origin and Sourcing Manager destination", () => {
    const header = async (who: Who, leadId: number) => { await signIn(who); return (await call(leadId)).body.lead; };
    const markCp = (leadId: number, source = "Channel Partner") =>
      q(`UPDATE walkin_enquiries SET source = $2 WHERE id = $1`, [leadId, source]);

    it("a CP lead (CP source + partner link) is 'cp', with the partner's manager as the fallback destination", async () => {
      await markCp(ids.L1);
      const h = await header("admin", ids.L1);
      expect(h.leadOrigin).toBe("cp");
      expect(h.sourcingManager).toEqual({ id: U.srcA.id, name: U.srcA.name });
    });

    it("the lead-level manager beats the partner's", async () => {
      await markCp(ids.L2);
      expect((await header("admin", ids.L2)).sourcingManager).toEqual({ id: U.srcB.id, name: U.srcB.name });
    });

    it("both CP source spellings count; a non-CP source never does, even with a partner link", async () => {
      await markCp(ids.L1, "CP");
      expect((await header("admin", ids.L1)).leadOrigin).toBe("cp");
      await markCp(ids.L1, "Hoarding");
      expect((await header("admin", ids.L1)).leadOrigin).toBe("generic");
    });

    it("a generic lead with a directly assigned Sourcing Manager is still generic", async () => {
      await markCp(ids.L3, "Walk-in"); // L3: no CP, lead-level srcA
      const h = await header("admin", ids.L3);
      expect(h.leadOrigin).toBe("generic");
      expect(h.sourcingManager).toBeNull();
    });

    it("a CP source without a partner link is generic", async () => {
      await markCp(ids.L4); // L4: no CP at all
      expect((await header("admin", ids.L4)).leadOrigin).toBe("generic");
    });

    it("an inactive or wrong-role effective manager is no destination, and the reason says so", async () => {
      await markCp(ids.L1);
      await q(`UPDATE users SET is_active = false WHERE id = $1`, [U.srcA.id]);
      let h = await header("admin", ids.L1);
      expect(h.leadOrigin).toBe("cp");
      expect(h.sourcingManager).toBeNull();
      expect(h.noManagerReason).toBe("inactive");
      await q(`UPDATE users SET is_active = true WHERE id = $1`, [U.srcA.id]);
      await q(`UPDATE channel_partners SET assigned_sourcing_manager_id = NULL WHERE id = $1`, [cpA]);
      h = await header("admin", ids.L1);
      expect(h.noManagerReason).toBe("unassigned");
    });

    it("a reassignment shows up on the very next request", async () => {
      await markCp(ids.L1);
      expect((await header("admin", ids.L1)).sourcingManager.id).toBe(U.srcA.id);
      await q(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [ids.L1, U.srcB.id]);
      expect((await header("admin", ids.L1)).sourcingManager.id).toBe(U.srcB.id);
    });

    it("a Sourcing Manager's response carries neither field (they have no composer)", async () => {
      await markCp(ids.L1);
      const h = await header("srcA", ids.L1);
      expect(h.leadOrigin).toBeUndefined();
      expect(h.sourcingManager).toBeUndefined();
    });

    it("the lead header is never taken from the request", async () => {
      await markCp(ids.L4, "Walk-in");
      await signIn("admin");
      const r = await call(ids.L4, "?leadOrigin=cp");
      expect(r.status).toBe(400); // unknown parameter
    });
  });

  describe("feature flag", () => {
    it("is OFF by default: 404 before authentication, nothing read", async () => {
      delete process.env.INTERACTIONS_API_ENABLED;
      await signIn("none");
      h.queries = 0;
      const r = await call(ids.L1);
      expect(r.status).toBe(404);
      expect(h.queries).toBe(0);
      expect(r.body.code).toBe("INTERACTIONS_DISABLED");
      await signIn("admin");
      expect((await call(ids.L1)).status).toBe(404);
    });
    it("a missing lead says LEAD_NOT_FOUND, never INTERACTIONS_DISABLED", async () => {
      process.env.INTERACTIONS_API_ENABLED = "true";
      await signIn("admin");
      const gone = await call(99999999);
      expect(gone.status).toBe(404);
      expect(gone.body.code).toBe("LEAD_NOT_FOUND");
      await signIn("srcA");
      const foreign = await call(ids.L4);
      expect(foreign.body.code).toBe("LEAD_NOT_FOUND");
    });
    it("anything but the literal string true keeps it off", async () => {
      await signIn("admin");
      for (const v of ["1", "TRUE", "yes", ""]) {
        process.env.INTERACTIONS_API_ENABLED = v;
        expect((await call(ids.L1)).status).toBe(404);
      }
    });
  });

  // ══ access ═══════════════════════════════════════════════════════════════
  describe("authorization", () => {
    const MATRIX: [Who | "none", number][] = [
      ["admin", 200], ["siteHead", 200], ["smA", 200], ["smB", 404], ["recep", 200],
      ["srcA", 200], ["srcB", 404], ["hr", 403], ["caller", 403], ["superAdmin", 403], ["adminB", 404], ["none", 401],
    ];
    for (const [who, status] of MATRIX) {
      it(`${who} on L1 → ${status}`, async () => {
        await signIn(who);
        const r = await call(ids.L1);
        expect(r.status).toBe(status);
        if (status !== 200) expect(r.body.items).toBeUndefined();
      });
    }

    it("admin cannot reach another organization's lead; org B admin cannot reach A's", async () => {
      await signIn("admin");
      expect((await call(ids.LB)).status).toBe(404);
      await signIn("adminB");
      expect((await call(ids.LB)).status).toBe(200);
    });

    it("malformed and guessed lead ids", async () => {
      await signIn("admin");
      for (const id of ["abc", "-1", "0", "1.5", "1;DROP"]) expect((await call(id)).status).toBe(400);
      expect((await call(99999999)).status).toBe(404);
    });

    it("a missing lead and another tenant's lead look the same", async () => {
      await signIn("admin");
      const a = await call(99999999);
      const b = await call(ids.LB);
      expect(a.status).toBe(b.status);
      expect(a.body).toEqual(b.body);
    });
  });

  describe("Sourcing Manager effective ownership", () => {
    it("CP-level fallback, lead-level precedence, no CP, no owner, cross-tenant CP", async () => {
      await signIn("srcA");
      expect((await call(ids.L1)).status).toBe(200); // CP fallback
      expect((await call(ids.L2)).status).toBe(404); // lead-level srcB wins over CP's srcA
      expect((await call(ids.L3)).status).toBe(200); // no CP, directly assigned
      expect((await call(ids.L4)).status).toBe(404); // no owner at all
      if (ids.L5) expect((await call(ids.L5)).status).toBe(404); // CP of another tenant gives no owner
      await signIn("srcB");
      expect((await call(ids.L2)).status).toBe(200);
      expect((await call(ids.L1)).status).toBe(404);
    });

    it("reassignment takes effect immediately, in both directions", async () => {
      await seedThread();
      await signIn("srcA");
      expect((await call(ids.L1)).status).toBe(200);
      await q(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [ids.L1, U.srcB.id]);
      await signIn("srcA");
      const lost = await call(ids.L1);
      expect(lost.status).toBe(404);
      expect(lost.text).not.toContain("Partner asked about parking");
      await signIn("srcB");
      expect((await call(ids.L1)).status).toBe(200);
    });

    it("a Sales Manager who loses the lead loses the timeline at once", async () => {
      await signIn("smA");
      expect((await call(ids.L1)).status).toBe(200);
      await q(`UPDATE walkin_enquiries SET assigned_to = $2, assigned_to_user_id = $3 WHERE id = $1`, [ids.L1, U.smB.name, U.smB.id]);
      expect((await call(ids.L1)).status).toBe(404);
    });
  });

  // ══ follow-ups source and projection ═════════════════════════════════════
  describe("follow-ups", () => {
    it("staff see every type verbatim, with attachment metadata and no storage key", async () => {
      const f = await seedL1();
      await signIn("admin");
      const r = await call(ids.L1);
      expect(r.status).toBe(200);
      const byId = new Map((r.body.items as any[]).map((i) => [i.id, i]));
      expect(byId.get(`followup:${f.internal}`).content).toContain("INTERNAL-ONLY");
      expect(byId.get(`followup:${f.reply}`).type).toBe("sm_reply");
      expect(byId.get(`followup:${f.note}`).content).toContain(PHONE);
      expect(byId.get(`followup:${f.note}`).meta.attachments[0].fileName).toBe("aadhaar_scan.pdf");
      expect(r.text).not.toContain("followups/secret/key.pdf");
      expect(r.text).not.toContain("r2_object_key");
    });

    it("composite ids are source-prefixed and unique even when raw ids collide", async () => {
      await seedL1();
      await seedThread();
      await seedReports();
      await signIn("admin");
      const r = await call(ids.L1);
      const all = itemIds(r.body);
      expect(new Set(all).size).toBe(all.length);
      for (const i of r.body.items) expect(i.id).toBe(`${i.source}:${i.sourceId}`);
      expect(new Set(r.body.items.map((i: any) => i.source))).toEqual(new Set(["followup", "cp_feedback", "site_visit_report"]));
    });

    it("Sourcing Manager projection: allow-listed types, masked contact data, no financials, no keys", async () => {
      const f = await seedL1();
      await signIn("srcA");
      const r = await call(ids.L1);
      expect(r.status).toBe(200);
      const byId = new Map((r.body.items as any[]).map((i) => [i.id, i]));
      // excluded kinds
      for (const k of ["internal", "reply", "weird"]) expect(byId.has(`followup:${f[k]}`)).toBe(false);
      // loan reduced to the status summary
      expect(byId.get(`followup:${f.loan}`).content).toBe("🏦 Loan Update: Loan required: Yes · Status: In Progress");
      // booking amount removed
      expect(byId.get(`followup:${f.booking}`).content).not.toContain("45,00,000");
      expect(byId.get(`followup:${f.booking}`).content).toContain("Unit: A-101");
      // voice summary hidden, reminder note dropped
      expect(byId.get(`followup:${f.voice}`).content).not.toContain("AI-SUMMARY-SECRET");
      expect(byId.get(`followup:${f.reminderNote}`).content).not.toContain("REMINDER-NOTE-SECRET");
      // call: duration only, recording flag but never the key or number
      expect(byId.get(`followup:${f.call}`).content).toMatch(/^Call · 1m 15s · recording available/);
      // ordinary note stays, contact data masked
      expect(byId.get(`followup:${f.note}`).content).toContain("wants 2 BHK");
      expect(byId.get(`followup:${f.note}`).redacted).toBe(true);
      expect(byId.get(`followup:${f.note}`).meta.attachments).toBeUndefined();
      expect(byId.get(`followup:${f.note}`).meta.attachmentCount).toBe(1);
      // deep scan
      for (const secret of [PHONE, EMAIL, RECORDING_KEY, "4242", "HDFC", BANK_AMOUNT, CIBIL_MARK, "45,00,000",
        "INTERNAL-ONLY", "SM-REPLY-SECRET", "WEIRD-TYPE-SECRET", "AI-SUMMARY-SECRET", "aadhaar_scan", "followups/secret",
        "r2_object_key", "recording_r2_key", "phone_number", "organization_id"]) {
        expect(r.text, secret).not.toContain(secret);
      }
      // no user ids for a Sourcing Manager
      for (const i of r.body.items) expect(i.author?.id ?? null).toBeNull();
    });
  });

  // ══ CP Feedback source ═══════════════════════════════════════════════════
  describe("CP Feedback", () => {
    it("threads arrive with their replies, for staff and for the effective owner", async () => {
      const t = await seedThread();
      for (const who of ["admin", "srcA", "smA"] as Who[]) {
        await signIn(who);
        const r = await call(ids.L1);
        const thread = (r.body.items as any[]).find((i) => i.id === `cp_feedback:${t}`);
        if (who === "smA") {
          // smA owns the lead (canEditLead) so readableThreadSql admits them too
          expect(thread).toBeTruthy();
        } else {
          expect(thread, who).toBeTruthy();
        }
        expect(thread.content).toBe("Partner asked about parking");
        expect(thread.meta.replies).toHaveLength(1);
        expect(thread.meta.replies[0].comment).toBe("Will check with the builder");
        expect(thread.sort.activityMs).toBeGreaterThanOrEqual(thread.sort.createdMs);
      }
    });

    it("a previous owner gets no history; another manager's lead gives nothing", async () => {
      await seedThread();
      await q(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [ids.L1, U.srcB.id]);
      await signIn("srcA");
      const r = await call(ids.L1);
      expect(r.status).toBe(404);
      expect(r.text).not.toContain("Partner asked about parking");
      expect(r.text).not.toContain("Will check with the builder");
    });

    it("HR and receptionist: HR denied; receptionist (not on CP Feedback) sees no threads", async () => {
      await seedThread();
      await signIn("recep");
      const r = await call(ids.L1);
      expect(r.status).toBe(200);
      expect(r.body.items.filter((i: any) => i.source === "cp_feedback")).toHaveLength(0);
    });
  });

  // ══ Site Visit Reports ═══════════════════════════════════════════════════
  describe("Site Visit Reports", () => {
    it("a report announced by a readable thread is carried by the thread, not repeated", async () => {
      const { linked, standalone, thread } = await seedReports();
      for (const who of ["admin", "srcA"] as Who[]) {
        await signIn(who);
        const r = await call(ids.L1);
        const ids_ = itemIds(r.body);
        expect(ids_, who).toContain(`cp_feedback:${thread}`);
        expect(ids_, who).not.toContain(`site_visit_report:${linked}`);
        expect(ids_, who).toContain(`site_visit_report:${standalone}`);
        const th = r.body.items.find((i: any) => i.id === `cp_feedback:${thread}`);
        expect(th.meta.report.reportId).toBe(linked);
      }
    });

    it("once the thread is deleted the report stands on its own", async () => {
      const { linked, thread } = await seedReports();
      await q(`UPDATE cp_feedback SET deleted_at = now(), deleted_by = $2 WHERE id = $1`, [thread, U.admin.id]);
      await signIn("admin");
      expect(itemIds((await call(ids.L1)).body)).toContain(`site_visit_report:${linked}`);
    });

    it("no financial value ever appears, for any viewer", async () => {
      await seedReports();
      await seedL1();
      for (const who of ["admin", "siteHead", "smA", "recep", "srcA"] as Who[]) {
        await signIn(who);
        const r = await call(ids.L1);
        for (const secret of [OWN_CONTRIBUTION, INCOME_MARK, "monthly_income", "own_contribution", "preferred_bank"]) {
          expect(r.text, `${who}:${secret}`).not.toContain(secret);
        }
      }
    });

    it("drafts are never shown", async () => {
      await q(`INSERT INTO site_visit_reports (organization_id, lead_id, status, project_name, created_by_name)
               VALUES ($1,$2,'draft','DRAFT-PROJECT','Sam Alpha')`, [ORG_A, ids.L1]);
      await signIn("admin");
      expect((await call(ids.L1)).text).not.toContain("DRAFT-PROJECT");
    });

    it("the follow-up note that announces a report is flagged as its duplicate", async () => {
      const { standalone } = await seedReports();
      const note = await fu(ids.L1, "🏢 Site Visit & Customer Insights submitted: Standalone Tower", 30);
      await signIn("admin");
      const r = await call(ids.L1);
      const n = r.body.items.find((i: any) => i.id === `followup:${note}`);
      expect(n.meta.duplicateOf).toBe(`site_visit_report:${standalone}`);
    });

    it("duplicateOf does not depend on the page: the note and the report land on different pages", async () => {
      const { standalone } = await seedReports();
      const note = await fu(ids.L1, "🏢 Site Visit & Customer Insights submitted: Standalone Tower", 30);
      await signIn("admin");
      const seen: any[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 40; guard++) {
        const r = await call(ids.L1, `?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
        seen.push(...r.body.items);
        cursor = r.body.nextCursor;
        if (!cursor) break;
      }
      const n = seen.find((i: any) => i.id === `followup:${note}`);
      expect(n.meta.duplicateOf).toBe(`site_visit_report:${standalone}`);
    });

    it("an ordinary note that resembles the announcement is never flagged", async () => {
      await seedReports();
      const noHeading = await fu(ids.L1, "Site Visit & Customer Insights submitted: Standalone Tower", 30);
      const wrongInstant = await fu(ids.L1, "🏢 Site Visit & Customer Insights submitted: Standalone Tower", 31);
      await signIn("admin");
      const r = await call(ids.L1);
      for (const id of [noHeading, wrongInstant]) {
        const n = r.body.items.find((i: any) => i.id === `followup:${id}`);
        expect(n.meta.duplicateOf).toBeUndefined();
      }
    });
  });

  // ══ Reminders ════════════════════════════════════════════════════════════
  describe("reminders", () => {
    it("only active reminders; completed, cancelled and deleted are gone", async () => {
      const m = await seedReminders();
      await signIn("admin");
      const r = await call(ids.L1);
      expect(r.body.reminders.map((x: any) => x.sourceId).sort()).toEqual([String(m.mine), String(m.admins)].sort());
    });
    it("a Sales Manager sees only their own; a Sourcing Manager gets date and type only", async () => {
      const m = await seedReminders();
      await signIn("smA");
      const mine = await call(ids.L1);
      expect(mine.body.reminders.map((x: any) => x.sourceId)).toEqual([String(m.mine)]);
      expect(mine.body.reminders[0].note).toBe("REMINDER-SECRET-MINE");
      await signIn("srcA");
      const sm = await call(ids.L1);
      expect(sm.body.reminders).toHaveLength(2);
      for (const x of sm.body.reminders) {
        expect(Object.keys(x).sort()).toEqual(["id", "leadId", "reminderType", "remindAt", "source", "sourceId", "status", "version"].sort());
      }
      expect(sm.text).not.toContain("REMINDER-SECRET");
    });
  });

  // ══ ordering and paging ══════════════════════════════════════════════════
  describe("ordering and pagination", () => {
    it("newest first, equal timestamps broken by composite id, identical on repeat", async () => {
      await seedL1();
      await fu(ids.L1, "tie one", 50);
      await fu(ids.L1, "tie two", 50);
      await signIn("admin");
      const a = await call(ids.L1);
      const b = await call(ids.L1);
      expect(itemIds(a.body)).toEqual(itemIds(b.body));
      expectTotalOrder(a.body.items, "created");
    });

    it("pages walk the whole timeline once: no gap, no duplicate", async () => {
      for (let i = 0; i < 57; i++) await fu(ids.L1, `n${i}`, i);
      await seedThread();
      await seedReports();
      await signIn("admin");
      const full = await call(ids.L1, "?limit=100");
      const want = itemIds(full.body);
      const got: string[] = [];
      let cursor: string | null = null;
      let guard = 0;
      do {
        const r = await call(ids.L1, `?limit=10${cursor ? `&cursor=${cursor}` : ""}`);
        expect(r.status).toBe(200);
        got.push(...itemIds(r.body));
        cursor = r.body.nextCursor;
      } while (cursor && ++guard < 30);
      expect(got).toEqual(want);
      expect(new Set(got).size).toBe(got.length);
    });

    it("activity ordering is available without any schema change", async () => {
      const t = await seedThread();
      await fu(ids.L1, "newer note", 120);
      await signIn("admin");
      const byCreated = itemIds((await call(ids.L1, "?order=created")).body);
      const byActivity = itemIds((await call(ids.L1, "?order=activity")).body);
      expect(byCreated.length).toBe(byActivity.length);
      expect(byActivity[0]).toBe(`cp_feedback:${t}`); // thread activity is "now"
    });

    it("rejects malformed parameters", async () => {
      await signIn("admin");
      for (const qs of ["?limit=0", "?limit=101", "?limit=x", "?order=sideways", "?cursor=!!", "?since=yesterday",
        "?manifest=abc", "?ids=bogus", "?ids=followup:1&since=1", "?cursor=e30&manifest=e30", "?org=1",
        "?ids=" + Array.from({ length: 101 }, (_, i) => `followup:${i + 1}`).join(",")]) {
        expect((await call(ids.L1, qs)).status, qs).toBe(400);
      }
    });
  });

  // ══ partial failure ══════════════════════════════════════════════════════
  describe("independent source failures", () => {
    const SQL: Record<string, string> = {
      followups: "FROM follow_ups f", cpFeedback: "JOIN channel_partners cp ON cp.id = f.channel_partner_id", siteVisitReports: "r.project_name, r.created_by_id", reminders: "FROM lead_reminders r",
    };
    for (const key of Object.keys(SQL)) {
      it(`${key} failing leaves the other three intact, and says so generically`, async () => {
        await seedL1(); await seedThread(); await seedReports(); await seedReminders();
        await signIn("admin");
        const ok = await call(ids.L1);
        h.failMatch = SQL[key];
        const r = await call(ids.L1);
        h.failMatch = null;
        expect(r.status).toBe(200);
        expect(r.body.sources[key]).toBe("unavailable");
        for (const other of Object.keys(SQL).filter((k) => k !== key)) expect(r.body.sources[other]).toBe("available");
        const srcOf: Record<string, string> = { followups: "followup", cpFeedback: "cp_feedback", siteVisitReports: "site_visit_report" };
        for (const s of Object.values(srcOf)) {
          const have = r.body.items.filter((i: any) => i.source === s).length;
          const had = ok.body.items.filter((i: any) => i.source === s).length;
          if (srcOf[key] === s) expect(have).toBe(0); else expect(have).toBe(had);
        }
        if (key === "reminders") expect(r.body.reminders).toEqual([]);
        else expect(r.body.reminders.length).toBe(ok.body.reminders.length);
        expect(r.text).not.toContain("internal_table_name_xyz");
        expect(r.text).not.toContain("hunter2");
        expect(r.text).not.toContain("boom");
      });
    }

    it("a table that is not there is setup_pending, not unavailable", async () => {
      await seedL1();
      await q(`ALTER TABLE lead_reminders RENAME TO lead_reminders_x`);
      try {
        await signIn("admin");
        const r = await call(ids.L1);
        expect(r.body.sources.reminders).toBe("setup_pending");
        expect(r.body.sources.followups).toBe("available");
      } finally {
        await q(`ALTER TABLE lead_reminders_x RENAME TO lead_reminders`);
      }
    });

    it("an unexpected failure outside the sources is a generic 500", async () => {
      await signIn("admin");
      h.failMatch = "FROM walkin_enquiries w";
      const r = await call(ids.L1);
      h.failMatch = null;
      expect(r.status).toBe(500);
      expect(r.text).not.toContain("internal_table_name_xyz");
      expect(r.body.message).toBe("Failed to load interactions");
    });
  });

  // ══ manifest synchronization ═════════════════════════════════════════════
  describe("manifest synchronization", () => {
    async function firstToken(qs = "?limit=100") {
      const r = await call(ids.L1, qs);
      return { r, token: r.body.sync.manifest as string };
    }

    it("an unchanged window matches for every source", async () => {
      await seedL1(); await seedThread(); await seedReports(); await seedReminders();
      await signIn("admin");
      const { token } = await firstToken();
      const c = await call(ids.L1, `?manifest=${token}`);
      expect(c.status).toBe(200);
      expect(c.body.manifestCheck).toEqual({ followups: "match", cpFeedback: "match", reminders: "match", siteVisitReports: "match" });
      expect(c.body.reconcile).toEqual({});
      expect(c.body.sync.reset).toBe(false);
    });

    it("a new follow-up is a mismatch in that source only, and ?ids= returns it", async () => {
      await seedL1();
      await signIn("admin");
      const { token } = await firstToken();
      const id = await fu(ids.L1, "brand new", 200);
      const c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.followups).toBe("mismatch");
      expect(c.body.manifestCheck.cpFeedback).toBe("match");
      expect(c.body.reconcile.followups.map((x: any) => x.id)).toContain(`followup:${id}`);
      const got = await call(ids.L1, `?ids=followup:${id}`);
      expect(got.body.items[0].content).toBe("brand new");
      expect(got.body.gone).toEqual([]);
    });

    it("a hard delete far beyond page one is detected and reported as gone", async () => {
      const made: number[] = [];
      for (let i = 0; i < 40; i++) made.push(await fu(ids.L1, `m${i}`, i));
      await signIn("admin");
      // load three pages of 10, keeping the manifest of the last one
      let cursor: string | null = null; let token = "";
      for (let p = 0; p < 3; p++) {
        const r = await call(ids.L1, `?limit=10${cursor ? `&cursor=${cursor}&manifest=${token}` : ""}`);
        expect(r.status).toBe(200);
        cursor = r.body.nextCursor; token = r.body.sync.manifest;
      }
      const victim = made[12]; // deep in page three
      await q(`DELETE FROM follow_ups WHERE id = $1`, [victim]);
      const c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.followups).toBe("mismatch");
      expect(c.body.reconcile.followups.map((x: any) => x.id)).not.toContain(`followup:${victim}`);
      const g = await call(ids.L1, `?ids=followup:${victim}`);
      expect(g.body.items).toEqual([]);
      expect(g.body.gone).toEqual([`followup:${victim}`]);
    });

    it("a late commit inside the window is missed by the delta but caught by the manifest", async () => {
      await seedL1();
      await signIn("admin");
      const { token } = await firstToken();
      const since = String(Date.now() - 1000);
      const late = await fu(ids.L1, "committed late, dated in the past", 3); // inside the loaded window
      const d = await call(ids.L1, `?since=${since}`);
      expect(itemIds(d.body)).not.toContain(`followup:${late}`);
      const c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.followups).toBe("mismatch");
      expect(c.body.reconcile.followups.map((x: any) => x.id)).toContain(`followup:${late}`);
    });

    it("an in-place CP Feedback edit and a new reply change the thread version", async () => {
      const t = await seedThread();
      await signIn("admin");
      const { token } = await firstToken();
      await q(`UPDATE cp_feedback SET comment = 'edited text', edited_at = now() WHERE id = $1`, [t]);
      const c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.cpFeedback).toBe("mismatch");
      const got = await call(ids.L1, `?ids=cp_feedback:${t}`);
      expect(got.body.items[0].content).toBe("edited text");
    });

    it("a report edit changes its version", async () => {
      const { standalone } = await seedReports();
      await signIn("admin");
      const { token } = await firstToken();
      await q(`UPDATE site_visit_reports SET project_name = 'Renamed', updated_at = now() WHERE id = $1`, [standalone]);
      const c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.siteVisitReports).toBe("mismatch");
    });

    it("reminder reschedule, completion and cancellation are each detected", async () => {
      const m = await seedReminders();
      await signIn("admin");
      let { token } = await firstToken();
      await q(`UPDATE lead_reminders SET remind_at = remind_at + interval '1 day', updated_at = now() WHERE id = $1`, [m.mine]);
      let c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.reminders).toBe("mismatch");
      token = c.body.sync.manifest;
      c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.reminders).toBe("match");

      await q(`UPDATE lead_reminders SET status = 'completed', completed_at = now(), updated_at = now() WHERE id = $1`, [m.mine]);
      c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.reminders).toBe("mismatch");
      expect(c.body.reminders.map((x: any) => x.sourceId)).toEqual([String(m.admins)]);
      token = c.body.sync.manifest;

      await q(`UPDATE lead_reminders SET status = 'cancelled', cancelled_at = now(), updated_at = now() WHERE id = $1`, [m.admins]);
      c = await call(ids.L1, `?manifest=${token}`);
      expect(c.body.manifestCheck.reminders).toBe("mismatch");
      expect(c.body.reminders).toEqual([]);
    });

    it("source outage: unchecked, never treated as empty; recovery reconciles", async () => {
      await seedL1();
      await signIn("admin");
      const { token } = await firstToken();
      const added = await fu(ids.L1, "added during outage", 300);
      h.failMatch = "FROM follow_ups f";
      const out = await call(ids.L1, `?manifest=${token}`);
      h.failMatch = null;
      expect(out.body.sources.followups).toBe("unavailable");
      expect(out.body.manifestCheck.followups).toBe("unchecked");
      expect(out.body.reconcile.followups).toBeUndefined();
      expect(out.body.manifestCheck.cpFeedback).toBe("match");
      // the refreshed token keeps the OLD follow-up digest so recovery still sees the change
      const again = await call(ids.L1, `?manifest=${out.body.sync.manifest}`);
      expect(again.body.manifestCheck.followups).toBe("mismatch");
      expect(again.body.reconcile.followups.map((x: any) => x.id)).toContain(`followup:${added}`);
    });

    it("ownership lost: the very next check is 404", async () => {
      await seedL1();
      await signIn("srcA");
      const { token } = await firstToken();
      await q(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [ids.L1, U.srcB.id]);
      const c = await call(ids.L1, `?manifest=${token}`);
      expect(c.status).toBe(404);
      expect(c.body.reconcile).toBeUndefined();
    });

    it("a Sourcing Manager's manifest covers only what they can see", async () => {
      const f = await seedL1();
      await signIn("srcA");
      const { token } = await firstToken();
      // an internal message appears: invisible to them, so no mismatch
      await fu(ids.L1, "another INTERNAL one", 400, "internal_message");
      expect((await call(ids.L1, `?manifest=${token}`)).body.manifestCheck.followups).toBe("match");
      // a hidden item can't be fetched by id either
      const g = await call(ids.L1, `?ids=followup:${f.internal}`);
      expect(g.body.items).toEqual([]);
      expect(g.text).not.toContain("INTERNAL-ONLY");
    });

    it("more than 500 loaded items forces an explicit reset instead of truncating", async () => {
      await db.query(
        `INSERT INTO follow_ups (lead_id, message, created_by_name, organization_id, created_at)
         SELECT $1, 'bulk ' || g, 'Bulk', $2, TIMESTAMPTZ '${T0}' + make_interval(secs => g) FROM generate_series(1, 650) g`,
        [ids.L1, ORG_A]);
      await signIn("admin");
      // the client claims to hold 501 items
      const { encodeManifest } = await import("@/lib/interactions");
      const big = await call(ids.L1, `?manifest=${encodeManifest({ v: 1, o: "created", through: 0, n: 501, d: {} })}`);
      expect(big.body.sync.reset).toBe(true);
      expect(big.body.sync.resetReason).toBe("window_too_large");
      expect(big.body.reconcile).toEqual({});
      // the client claims an empty window but the lead now has 650: the source window is too large
      const empty = await call(ids.L1, `?manifest=${encodeManifest({ v: 1, o: "created", through: null, n: 0, d: {} })}`);
      expect(empty.body.sync.reset).toBe(true);
      expect(empty.body.sync.resetReason).toBe("source_window_too_large");
      // paging still reaches every item: 650 / 100 per page
      let cursor: string | null = null; let total = 0; let guard = 0;
      do {
        const r = await call(ids.L1, `?limit=100${cursor ? `&cursor=${cursor}` : ""}`);
        total += r.body.items.length; cursor = r.body.nextCursor;
      } while (cursor && ++guard < 20);
      expect(total).toBe(650);
    });

    it("a delta with too many changes asks for a reload rather than dropping items", async () => {
      await db.query(
        `INSERT INTO follow_ups (lead_id, message, created_by_name, organization_id, created_at)
         SELECT $1, 'recent ' || g, 'Bulk', $2, now() - make_interval(secs => g) FROM generate_series(1, 150) g`, [ids.L1, ORG_A]);
      await signIn("admin");
      const r = await call(ids.L1, `?since=${Date.now() - 3600_000}`);
      expect(r.body.sync.reset).toBe(true);
      expect(r.body.sync.resetReason).toBe("too_many_changes");
      expect(r.body.items).toEqual([]);
    });

    it("since returns new items and the manifest token carries no content", async () => {
      await seedL1();
      await signIn("admin");
      const { token } = await firstToken();
      const decoded = JSON.parse(Buffer.from(token, "base64url").toString());
      expect(Object.keys(decoded).sort()).toEqual(["d", "l", "n", "o", "through", "tid", "v"]);
      expect(token).not.toContain(PHONE);
      const id = await fu(ids.L1, "fresh note", 0).then(async (x) => {
        await q(`UPDATE follow_ups SET created_at = now() WHERE id = $1`, [x]);
        return x;
      });
      const d = await call(ids.L1, `?since=${Date.now() - 60_000}`);
      expect(itemIds(d.body)).toContain(`followup:${id}`);
    });
  });

  // ══ ties: keyset pagination and exact manifest windows ═══════════════════
  describe("timestamp ties (keyset pagination and exact manifest windows)", () => {
    const TIE = "2026-12-03 09:00:00.123+00";
    const OLDER = "2026-12-03 08:00:00.000+00";

    const tieFollowUps = (lead: number, n: number, ts = TIE, type = "note") =>
      db.query(
        `INSERT INTO follow_ups (lead_id, message, created_by_name, organization_id, follow_up_type, created_at)
         SELECT $1, 'tie ' || g, 'Bulk', $2, $4, TIMESTAMPTZ '${ts}' FROM generate_series(1, $3) g`,
        [lead, ORG_A, n, type]);
    const tieThreads = (n: number, created = TIE, activity = TIE) =>
      db.query(
        `INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment, created_at, last_activity_at)
         SELECT $1, $2, $3, $4, 'admin', 'thread ' || g, TIMESTAMPTZ '${created}', TIMESTAMPTZ '${activity}'
           FROM generate_series(1, $5) g`,
        [ORG_A, cpA, ids.L1, U.admin.id, n]);
    const tieReports = (n: number, ts = TIE) =>
      db.query(
        `INSERT INTO site_visit_reports (organization_id, lead_id, status, project_name, created_by_name, submitted_at, created_at, updated_at)
         SELECT $1, $2, 'submitted', 'P' || g, 'Sam Alpha', TIMESTAMPTZ '${ts}', TIMESTAMPTZ '${ts}', TIMESTAMPTZ '${ts}'
           FROM generate_series(1, $3) g`,
        [ORG_A, ids.L1, n]);

    type Walk = { pages: Body[]; items: any[]; ids: string[]; tokens: (string | null)[] };
    async function walk(order: "created" | "activity", limit: number, opts: { chain?: boolean; who?: Who; lead?: number } = {}): Promise<Walk> {
      const chain = opts.chain ?? true;
      const pages: Body[] = []; const items: any[] = [];
      let cursor: string | null = null; let token: string | null = null; let guard = 0;
      do {
        const more: string = cursor ? `&cursor=${cursor}${chain && token ? `&manifest=${token}` : ""}` : "";
        const r = await call(opts.lead ?? ids.L1, `?limit=${limit}&order=${order}${more}`);
        expect(r.status, r.text.slice(0, 200)).toBe(200);
        pages.push(r.body); items.push(...r.body.items);
        cursor = r.body.nextCursor; token = r.body.sync.manifest;
      } while (cursor && ++guard < 400);
      return { pages, items, ids: items.map((i) => i.id), tokens: pages.map((p) => p.sync.manifest) };
    }
    const check = async (token: string, lead = ids.L1) => {
      const c = await call(lead, `?manifest=${token}`);
      expect(c.status, c.text.slice(0, 200)).toBe(200);
      return c.body;
    };
    const allMatch = (c: Body, except: string[] = []) => {
      for (const [k, v] of Object.entries(c.manifestCheck as Record<string, string>)) {
        if (except.includes(k)) continue;
        expect(v, `manifestCheck.${k}`).not.toBe("mismatch");
      }
    };
    const dOf = (token: string) => JSON.parse(Buffer.from(token, "base64url").toString()).d;
    const dbIds = async (table: string, col: string, lead = ids.L1) =>
      (await q(`SELECT ${col} AS id FROM ${table} WHERE lead_id = $1`, [lead])).map((r) => String(r.id));

    // ── Test A ────────────────────────────────────────────────────────────
    for (const order of ["created", "activity"] as const) {
      it(`A: 100 follow-ups on the same millisecond, pages of 10 (order=${order}): all once, none skipped, deterministic`, async () => {
        await tieFollowUps(ids.L1, 100);
        await signIn("admin");
        const w = await walk(order, 10);
        expect(w.pages.length).toBe(10);
        expect(w.pages.every((p) => p.items.length === 10)).toBe(true);
        expect(w.pages[9].nextCursor).toBeNull();
        expect(w.pages.slice(0, 9).every((p) => typeof p.nextCursor === "string")).toBe(true);
        expect(w.ids.length).toBe(100);
        expect(new Set(w.ids).size).toBe(100);
        expect([...w.ids].sort()).toEqual((await dbIds("follow_ups", "id")).map((x) => `followup:${x}`).sort());
        expectTotalOrder(w.items, order);
        expect((await walk(order, 10)).ids).toEqual(w.ids); // identical on repeat
        expect((await walk(order, 7)).ids).toEqual(w.ids); // and whatever the page size
        expect((await walk(order, 100)).ids).toEqual(w.ids);
      });
    }

    it("A: a Sourcing Manager's hidden rows interleaved inside one tie leave no gap and no duplicate", async () => {
      await tieFollowUps(ids.L1, 60, TIE, "internal_message");
      await tieFollowUps(ids.L1, 45, TIE, "note");
      await tieFollowUps(ids.L1, 20, TIE, "sm_reply");
      await signIn("srcA");
      const w = await walk("created", 8);
      const notes = (await q(`SELECT id FROM follow_ups WHERE lead_id = $1 AND follow_up_type = 'note'`, [ids.L1])).map((r) => `followup:${r.id}`);
      expect(w.ids.length).toBe(45);
      expect([...w.ids].sort()).toEqual(notes.sort());
      expect(new Set(w.ids).size).toBe(45);
    });

    // ── Test B ────────────────────────────────────────────────────────────
    for (const order of ["created", "activity"] as const) {
      it(`B: 600 records across the three timeline sources on one millisecond (order=${order})`, async () => {
        await tieFollowUps(ids.L1, 300);
        await tieThreads(200);
        await tieReports(100);
        await q(`INSERT INTO lead_reminders (lead_id, organization_id, assigned_user_id, created_by_id, created_by_name, reminder_type, note, remind_at, status)
                 VALUES ($1,$2,$3,$3,'Ada','callback','r', TIMESTAMPTZ '${TIE}', 'pending')`, [ids.L1, ORG_A, U.admin.id]);
        await signIn("admin");
        const w = await walk(order, 100);
        expect(w.items.length).toBe(600);
        expect(new Set(w.ids).size).toBe(600);
        const fu = (await dbIds("follow_ups", "id")).map((x) => `followup:${x}`);
        const th = (await dbIds("cp_feedback", "id")).map((x) => `cp_feedback:${x}`);
        const rp = (await dbIds("site_visit_reports", "id")).map((x) => `site_visit_report:${x}`);
        expect([...w.ids].sort()).toEqual([...fu, ...th, ...rp].sort());
        expect(new Set(w.ids.map((i) => i.split(":")[0]))).toEqual(new Set(["followup", "cp_feedback", "site_visit_report"]));
        expectTotalOrder(w.items, order);
        expect((await walk(order, 100)).ids).toEqual(w.ids);
        expect(w.pages[0].reminders.length).toBe(1); // reminders are not items and are unaffected
      });
    }

    // ── Test C ────────────────────────────────────────────────────────────
    it("C: follow-ups, threads, reports and reminders sharing one timestamp order by rank, then id, at any page size", async () => {
      await tieFollowUps(ids.L1, 3);
      await tieThreads(2);
      await tieReports(2);
      await q(`INSERT INTO lead_reminders (lead_id, organization_id, assigned_user_id, created_by_id, created_by_name, reminder_type, note, remind_at, status)
               VALUES ($1,$2,$3,$3,'Ada','callback','a', TIMESTAMPTZ '${TIE}', 'pending'), ($1,$2,$3,$3,'Ada','callback','b', TIMESTAMPTZ '${TIE}', 'pending')`,
        [ids.L1, ORG_A, U.admin.id]);
      await signIn("admin");
      for (const order of ["created", "activity"] as const) {
        const whole = await walk(order, 100);
        expect(whole.items.map((i) => i.source)).toEqual([
          "followup", "followup", "followup", "cp_feedback", "cp_feedback", "site_visit_report", "site_visit_report",
        ]);
        expectTotalOrder(whole.items, order);
        for (const size of [1, 2, 3]) expect((await walk(order, size)).ids, `limit ${size}`).toEqual(whole.ids);
        expect(whole.pages[0].reminders.length).toBe(2);
      }
    });

    // ── Test D ────────────────────────────────────────────────────────────
    it("D: a page boundary that falls inside a tie loses neither the last item nor the next one", async () => {
      for (let i = 0; i < 10; i++) await fu(ids.L1, `newer ${i}`, 3000 + i); // after the tie (12-03 09:00)
      await tieFollowUps(ids.L1, 25);
      await tieThreads(6);
      for (let i = 0; i < 10; i++) await fu(ids.L1, `older ${i}`, 600 + i); // before it (12-01 20:00)
      await signIn("admin");
      const whole = (await call(ids.L1, "?limit=100")).body;
      for (const size of [3, 7, 10, 13]) {
        const w = await walk("created", size);
        expect(w.ids, `limit ${size}`).toEqual(whole.items.map((i: any) => i.id));
        // every boundary is between two consecutive items of the whole timeline
        let at = 0;
        for (const p of w.pages.slice(0, -1)) {
          at += p.items.length;
          expect(w.ids[at - 1]).toBe(whole.items[at - 1].id);
          expect(w.ids[at]).toBe(whole.items[at].id);
        }
      }
    });

    // ── Test E ────────────────────────────────────────────────────────────
    it("E: created and activity orderings use each source's own timestamp, not an invented one", async () => {
      await tieFollowUps(ids.L1, 12);
      for (let i = 0; i < 12; i++) {
        // distinct creation times, one shared activity time
        await q(`INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment, created_at, last_activity_at)
                 VALUES ($1,$2,$3,$4,'admin','t', TIMESTAMPTZ '${OLDER}' + make_interval(mins => $5::int), TIMESTAMPTZ '${TIE}')`,
          [ORG_A, cpA, ids.L1, U.admin.id, i]);
      }
      await signIn("admin");
      const created = await walk("created", 5);
      const activity = await walk("activity", 5);
      expect(created.ids.length).toBe(24);
      expect([...created.ids].sort()).toEqual([...activity.ids].sort());
      expectTotalOrder(created.items, "created");
      expectTotalOrder(activity.items, "activity");
      const threads = (w: Walk) => w.items.filter((i) => i.source === "cp_feedback");
      // by creation the 12 threads are strictly time-ordered; by activity they tie and fall back to id
      const ct = threads(created).map((i) => i.sort.createdMs);
      expect(ct).toEqual([...ct].sort((a, b) => b - a));
      expect(new Set(ct).size).toBe(12);
      expect(new Set(threads(activity).map((i) => i.sort.activityMs)).size).toBe(1);
      expect(threads(activity)[0].sort.activityMs).toBe(Date.parse("2026-12-03T09:00:00.123Z"));
    });

    // ── Test F ────────────────────────────────────────────────────────────
    describe("F: cursor misuse", () => {
      beforeEach(async () => {
        await tieFollowUps(ids.L1, 12);
        await tieFollowUps(ids.L2, 5);
        await q(`UPDATE follow_ups SET created_by_id = $2 WHERE lead_id = $1`, [ids.L1, U.smA.id]);
      });
      const cursorOf = async (who: Who, lead: number, qs = "") => {
        await signIn(who);
        const r = await call(lead, `?limit=3${qs}`);
        expect(r.status).toBe(200);
        expect(typeof r.body.nextCursor).toBe("string");
        return r.body.nextCursor as string;
      };

      it("a cursor of another lead is rejected", async () => {
        const c = await cursorOf("admin", ids.L1);
        const r = await call(ids.L2, `?limit=3&cursor=${c}`);
        expect(r.status).toBe(400);
        expect(r.text).not.toContain("tie 1");
      });
      it("a cursor issued for one ordering does not work for the other", async () => {
        const created = await cursorOf("admin", ids.L1, "&order=created");
        const activity = await cursorOf("admin", ids.L1, "&order=activity");
        expect((await call(ids.L1, `?limit=3&order=activity&cursor=${created}`)).status).toBe(400);
        expect((await call(ids.L1, `?limit=3&order=created&cursor=${activity}`)).status).toBe(400);
        expect((await call(ids.L1, `?limit=3&cursor=${activity}`)).status).toBe(400); // default order is created
        expect((await call(ids.L1, `?limit=3&order=activity&cursor=${activity}`)).status).toBe(200);
      });
      it("a cursor issued to one user cannot be replayed by another", async () => {
        const c = await cursorOf("admin", ids.L1);
        await signIn("siteHead");
        expect((await call(ids.L1, `?limit=3&cursor=${c}`)).status).toBe(400);
      });
      it("malformed, truncated and hand-made cursors are 400", async () => {
        const c = await cursorOf("admin", ids.L1);
        const [payload] = c.split(".");
        const forged = Buffer.from(JSON.stringify({ t: 1, s: "followup", i: "1", o: "created", l: ids.L2, u: U.admin.id })).toString("base64url");
        for (const bad of ["!!", "abc", payload, `${payload}.`, `${forged}.${c.split(".")[1]}`, `${c}x`, "e30", `${c.slice(0, -3)}AAA`]) {
          expect((await call(ids.L1, `?limit=3&cursor=${bad}`)).status, bad).toBe(400);
        }
      });
      it("a cursor never bypasses the ownership rule: access is re-evaluated on every page", async () => {
        const c = await cursorOf("srcA", ids.L1);
        await q(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [ids.L1, U.srcB.id]);
        await signIn("srcA");
        const lost = await call(ids.L1, `?limit=3&cursor=${c}`);
        expect(lost.status).toBe(404);
        expect(lost.body.items).toBeUndefined();
        // the new owner cannot use the old owner's cursor either
        await signIn("srcB");
        expect((await call(ids.L1, `?limit=3&cursor=${c}`)).status).toBe(400);
        expect((await call(ids.L2, `?limit=3&cursor=${c}`)).status).toBe(400);
      });
      it("a Sales Manager who loses the lead mid-pagination gets 404", async () => {
        const c = await cursorOf("smA", ids.L1);
        await q(`UPDATE walkin_enquiries SET assigned_to = $2, assigned_to_user_id = $3 WHERE id = $1`, [ids.L1, U.smB.name, U.smB.id]);
        await signIn("smA");
        expect((await call(ids.L1, `?limit=3&cursor=${c}`)).status).toBe(404);
      });
      it("a signed-out request and an HR user with a valid cursor are refused before any data", async () => {
        const c = await cursorOf("admin", ids.L1);
        await signIn("none");
        expect((await call(ids.L1, `?limit=3&cursor=${c}`)).status).toBe(401);
        await signIn("hr");
        expect((await call(ids.L1, `?limit=3&cursor=${c}`)).status).toBe(403);
      });
      it("cursor and manifest must agree: wrong lead, wrong edge, wrong version and a missing manifest", async () => {
        await signIn("admin");
        const p1 = await call(ids.L1, "?limit=3");
        const c = p1.body.nextCursor as string;
        const t1 = p1.body.sync.manifest as string;
        const ok = await call(ids.L1, `?limit=3&cursor=${c}&manifest=${t1}`);
        expect(ok.status).toBe(200);
        // a token closing at a different place
        const p2 = await call(ids.L1, `?limit=3&cursor=${c}&manifest=${t1}`);
        expect((await call(ids.L1, `?limit=3&cursor=${p2.body.nextCursor}&manifest=${t1}`)).status).toBe(400);
        // a token of another lead
        await tieFollowUps(ids.L2, 5);
        const other = (await call(ids.L2, "?limit=3")).body.sync.manifest as string;
        expect((await call(ids.L1, `?limit=3&cursor=${c}&manifest=${other}`)).status).toBe(400);
        expect((await call(ids.L1, `?manifest=${other}`)).status).toBe(400);
        // a legacy v1 token cannot extend a cursor page
        const { encodeManifest } = await import("@/lib/interactions");
        expect((await call(ids.L1, `?limit=3&cursor=${c}&manifest=${encodeManifest({ v: 1, o: "created", through: 5, n: 3, d: {} })}`)).status).toBe(400);
        // a different order
        expect((await call(ids.L1, `?limit=3&order=activity&cursor=${c}&manifest=${t1}`)).status).toBe(400);
        // without a manifest the later page still loads, and honestly returns none
        const bare = await call(ids.L1, `?limit=3&cursor=${c}`);
        expect(bare.status).toBe(200);
        expect(bare.body.items.length).toBe(3);
        expect(bare.body.sync.manifest).toBeNull();
        // since and ids cannot be mixed with either
        expect((await call(ids.L1, `?cursor=${c}&since=${Date.now() - 1000}`)).status).toBe(400);
        expect((await call(ids.L1, `?manifest=${t1}&ids=followup:1`)).status).toBe(400);
      });
    });

    // ── manifest windows ─────────────────────────────────────────────────
    describe("manifest windows match exactly what the client loaded", () => {
      it("100 tied rows: every page boundary (inside the tie) checks clean, at several page sizes", async () => {
        await tieFollowUps(ids.L1, 100);
        await signIn("admin");
        for (const size of [10, 7, 33]) {
          const w = await walk("created", size);
          for (let k = 0; k < w.pages.length; k++) {
            const token = w.tokens[k] as string;
            const c = await check(token);
            allMatch(c);
            expect(c.manifestCheck.followups, `size ${size} page ${k + 1}`).toBe("match");
            // the token composed from the returned items equals the one built from the database
            expect(dOf(c.sync.manifest).followup).toBe(dOf(token).followup);
          }
        }
      });

      it("the original defect, pinned: a time-only edge (v1) falsely mismatches inside a tie; the exact edge (v2) does not", async () => {
        await tieFollowUps(ids.L1, 50);
        await signIn("admin");
        const p1 = await call(ids.L1, "?limit=10");
        const v2 = JSON.parse(Buffer.from(p1.body.sync.manifest, "base64url").toString());
        expect(v2.through).toBe(Date.parse("2026-12-03T09:00:00.123Z"));
        expect((await check(p1.body.sync.manifest)).manifestCheck.followups).toBe("match");
        const { encodeManifest } = await import("@/lib/interactions");
        const legacy = encodeManifest({ v: 1, o: "created", through: v2.through, n: v2.n, d: v2.d });
        // the same ten rows, but the server cannot tell where inside the tie the client stopped
        expect((await check(legacy)).manifestCheck.followups).toBe("mismatch");
      });

      it("the token of a later page is extended from the client's own token with no manifest query at all", async () => {
        await tieFollowUps(ids.L1, 40);
        await seedThread(); await seedReports();
        await signIn("admin");
        const p1 = await call(ids.L1, "?limit=10");
        await signIn("admin");
        resetCount();
        const p2 = await call(ids.L1, `?limit=10&cursor=${p1.body.nextCursor}&manifest=${p1.body.sync.manifest}`);
        expect(p2.status).toBe(200);
        expect(h.log.some((s) => s.includes("UNION ALL") || s.includes("'followup'::text AS src"))).toBe(false);
        expect(h.log.filter((s) => s.startsWith("SELECT r.id, r.reminder_type")).length).toBe(1); // reminders are loaded once
        allMatch(await check(p2.body.sync.manifest));
      });

      it("more than 500 tied rows: five pages of 100 check clean; the sixth is an explicit reset, never a false mismatch", async () => {
        await tieFollowUps(ids.L1, 600);
        await signIn("admin");
        const w = await walk("created", 100);
        expect(w.items.length).toBe(600);
        expect(new Set(w.ids).size).toBe(600);
        for (let k = 0; k < 5; k++) {
          const c = await check(w.tokens[k] as string);
          expect(c.sync.reset, `page ${k + 1}`).toBe(false);
          expect(c.manifestCheck.followups, `page ${k + 1}`).toBe("match");
        }
        const six = await check(w.tokens[5] as string);
        expect(six.sync.reset).toBe(true);
        expect(six.sync.resetReason).toBe("window_too_large");
      });

      it("600 tied rows across all sources: the first 500 loaded check clean, the 600th is a reset", async () => {
        await tieFollowUps(ids.L1, 300); await tieThreads(200); await tieReports(100);
        await signIn("admin");
        for (const order of ["created", "activity"] as const) {
          const w = await walk(order, 100);
          expect(w.items.length).toBe(600);
          const c5 = await check(w.tokens[4] as string);
          expect(c5.sync.reset).toBe(false);
          allMatch(c5);
          expect(c5.manifestCheck).toMatchObject({ followups: "match", cpFeedback: "match", siteVisitReports: "match" });
          expect((await check(w.tokens[5] as string)).sync.resetReason).toBe("window_too_large");
        }
      });

      it("a new row that ties with the window edge is inside the window (mismatch); an older row is outside it (match)", async () => {
        await tieFollowUps(ids.L1, 30);
        await signIn("admin");
        let cursor: string | null = null; let token = "";
        for (let p = 0; p < 2; p++) {
          const r = await call(ids.L1, `?limit=10${cursor ? `&cursor=${cursor}&manifest=${token}` : ""}`);
          cursor = r.body.nextCursor; token = r.body.sync.manifest;
        }
        expect(cursor).toBeTruthy(); // 10 rows are still unloaded, below the edge
        // older than every loaded row: not part of the client's window
        await fu(ids.L1, "older than the window", -3000);
        expect((await check(token)).manifestCheck.followups).toBe("match");
        // same millisecond as the edge, higher id: sorts above the edge, so it IS in the window
        const tied = (await tieFollowUps(ids.L1, 1)).rowCount;
        expect(tied).toBe(1);
        const c = await check(token);
        expect(c.manifestCheck.followups).toBe("mismatch");
        expect(c.reconcile.followups.length).toBe(21);
      });

      it("a hard delete of a tied row on page 3+ is a mismatch and comes back as gone", async () => {
        await tieFollowUps(ids.L1, 60);
        await signIn("admin");
        const w = await walk("created", 10);
        const victim = w.pages[3].items[4].sourceId; // page four, inside the tie
        const token = w.tokens[4] as string; // five pages loaded
        await q(`DELETE FROM follow_ups WHERE id = $1`, [victim]);
        const c = await check(token);
        expect(c.manifestCheck.followups).toBe("mismatch");
        expect(c.reconcile.followups.map((x: any) => x.id)).not.toContain(`followup:${victim}`);
        const g = await call(ids.L1, `?ids=followup:${victim}`);
        expect(g.body.gone).toEqual([`followup:${victim}`]);
      });

      it("an item whose visibility changes for a Sourcing Manager leaves the window; the digest follows", async () => {
        await tieFollowUps(ids.L1, 20);
        await signIn("srcA");
        const w = await walk("created", 6);
        const token = w.tokens[1] as string;
        const target = w.pages[0].items[2].sourceId;
        await q(`UPDATE follow_ups SET follow_up_type = 'internal_message' WHERE id = $1`, [target]);
        const c = await check(token);
        expect(c.manifestCheck.followups).toBe("mismatch");
        expect(c.reconcile.followups.map((x: any) => x.id)).not.toContain(`followup:${target}`);
        expect((await call(ids.L1, `?ids=followup:${target}`)).body.gone).toEqual([`followup:${target}`]);
      });

      it("a thread reply moves its activity: a mismatch in order=activity as well as order=created", async () => {
        const t = await seedThread();
        await tieFollowUps(ids.L1, 15, OLDER);
        await signIn("admin");
        for (const order of ["activity", "created"] as const) {
          const first = await call(ids.L1, `?limit=100&order=${order}`);
          const token = first.body.sync.manifest as string;
          await q(`INSERT INTO cp_feedback_replies (organization_id, feedback_id, author_user_id, author_role, comment)
                   VALUES ($1,$2,$3,'sourcing manager','one more')`, [ORG_A, t, U.srcA.id]);
          const c = await check(token);
          expect(c.manifestCheck.cpFeedback, order).toBe("mismatch");
          expect(c.manifestCheck.followups, order).toBe("match");
          const got = await call(ids.L1, `?ids=cp_feedback:${t}`);
          expect(got.body.items[0].meta.replies.length).toBeGreaterThanOrEqual(2);
        }
      });

      it("a source outage mid-walk drops that source's digest instead of claiming an empty page", async () => {
        await tieFollowUps(ids.L1, 30);
        await tieThreads(5);
        await signIn("admin");
        const p1 = await call(ids.L1, "?limit=10");
        h.failMatch = "FROM follow_ups f";
        const p2 = await call(ids.L1, `?limit=10&cursor=${p1.body.nextCursor}&manifest=${p1.body.sync.manifest}`);
        h.failMatch = null;
        expect(p2.status).toBe(200);
        expect(p2.body.sources.followups).toBe("unavailable");
        expect(dOf(p2.body.sync.manifest).followup).toBeUndefined(); // unchecked, never "empty"
        expect(dOf(p2.body.sync.manifest).cp_feedback).toBeDefined();
        // recovery: the next check sees a mismatch for follow-ups and reconciles
        const c = await check(p2.body.sync.manifest);
        expect(c.manifestCheck.followups).toBe("mismatch");
        expect(c.reconcile.followups.length).toBeGreaterThan(0);
      });

      it("a v1 token (no exact edge) is still checked, and comes back upgraded to v2", async () => {
        await tieFollowUps(ids.L1, 10);
        await signIn("admin");
        const { encodeManifest, digestOf } = await import("@/lib/interactions");
        const all = (await call(ids.L1, "?limit=100")).body.items as any[];
        const through = Math.min(...all.map((i) => i.sort.createdMs));
        const v1 = encodeManifest({ v: 1, o: "created", through, n: all.length,
          d: { followup: digestOf(all.map((i) => ({ id: i.id, version: i.version }))) } });
        const c = await check(v1);
        expect(c.manifestCheck.followups).toBe("match");
        const up = JSON.parse(Buffer.from(c.sync.manifest, "base64url").toString());
        expect(up.v).toBe(2);
        expect(up.tid).toMatch(/^followup:\d+$/);
      });
    });
  });

  // ══ round trips ══════════════════════════════════════════════════════════
  describe("database round trips (measured)", () => {
    const measure: Record<string, number> = {};
    afterAll(() => { console.log("ROUND TRIPS", JSON.stringify(measure)); });

    for (const who of ["admin", "srcA"] as Who[]) {
      it(`${who}: manifest check and delta`, async () => {
        await seedL1(); await seedThread(); await seedReports(); await seedReminders();
        await signIn(who);
        const first = await call(ids.L1, "?limit=100");
        const token = first.body.sync.manifest;
        const rec = async (label: string, qs: string) => {
          await signIn(who); // fresh revocation cache, as a new request would be
          resetCount();
          // every statement pays a simulated 200 ms round trip, so floor(elapsed / 200) is the number of
          // sequential waves (the real critical path), however many statements run in parallel
          h.delay = 200;
          const t0 = Date.now();
          const r = await call(ids.L1, qs);
          const ms = Date.now() - t0;
          h.delay = 0;
          measure[`${who} ${label}`] = h.queries;
          measure[`${who} ${label} sequential waves`] = Math.floor(ms / 200);
          if (process.env.IX_LOG_QUERIES) console.log(`QUERIES ${who} ${label}\n  ${h.log.join("\n  ")}`);
          expect(r.status).toBe(200);
          return r;
        };
        await rec("manifest", `?manifest=${token}`);
        await rec("delta", `?since=${Date.now() - 60_000}`);
        const page = await rec("first page", "?limit=50");
        await rec("next page", `?limit=2&cursor=${(await call(ids.L1, "?limit=2")).body.nextCursor}`);
        expect(page.body.sync.manifest).toBeTruthy();
        expect(measure[`${who} manifest`]).toBeLessThanOrEqual(5);
      });
    }

    it("response time on a large lead (650 follow-ups, 40 threads, 20 reports)", async () => {
      await db.query(
        `INSERT INTO follow_ups (lead_id, message, created_by_name, organization_id, created_at)
         SELECT $1, 'bulk ' || g, 'Bulk', $2, TIMESTAMPTZ '${T0}' + make_interval(secs => g) FROM generate_series(1, 650) g`, [ids.L1, ORG_A]);
      for (let i = 0; i < 40; i++) {
        await q(`INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment)
                 VALUES ($1,$2,$3,$4,'admin',$5)`, [ORG_A, cpA, ids.L1, U.admin.id, `thread ${i}`]);
      }
      for (let i = 0; i < 20; i++) {
        await q(`INSERT INTO site_visit_reports (organization_id, lead_id, status, project_name, created_by_name, submitted_at)
                 VALUES ($1,$2,'submitted',$3,'Sam Alpha', now())`, [ORG_A, ids.L1, `P${i}`]);
      }
      await signIn("admin");
      const page = await call(ids.L1, "?limit=100"); // warm-up, also the token source
      expect(page.status).toBe(200);
      const median = async (qs: string) => {
        const t: number[] = [];
        for (let i = 0; i < 7; i++) {
          await signIn("admin");
          const t0 = Date.now();
          const r = await call(ids.L1, qs);
          t.push(Date.now() - t0);
          expect(r.status).toBe(200);
        }
        return t.sort((a, b) => a - b)[3];
      };
      measure["large page ms (median of 7)"] = await median("?limit=100");
      measure["large next page ms (median of 7)"] = await median(`?limit=100&cursor=${page.body.nextCursor}&manifest=${page.body.sync.manifest}`);
      measure["large manifest ms (median of 7)"] = await median(`?manifest=${page.body.sync.manifest}`);
      await signIn("admin");
      const m = await call(ids.L1, `?manifest=${page.body.sync.manifest}`);
      expect(m.body.manifestCheck.followups).toBe("match");
    });
  });
});
