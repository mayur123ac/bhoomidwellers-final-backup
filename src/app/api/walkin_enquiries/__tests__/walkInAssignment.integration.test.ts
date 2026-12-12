// @vitest-environment node
//
// Walk-in assignment against a REAL Postgres with the real CRM schema.
//
// Opt-in: set WALKIN_TEST_DATABASE_URL to a LOCAL disposable database that holds
// the full public schema (e.g. `pg_dump --schema-only` of a test branch restored
// into a throwaway DB). Any non-local host is refused. Only this suite's two
// organizations are written and they are deleted afterwards.
//
// Runs the real POST /api/walkin_enquiries, the real walkInQueue (advisory lock,
// queue drain), the real deal-stage outbox writer and the real
// /api/users/sales-manager + /api/users/site-head SQL. Only outbound side
// effects (WhatsApp, email, push, realtime broadcast) are stubbed.
//
// Covers the temporary Sales Manager busy bypass (lib/salesManagerAvailability.ts)
// and server-side assignee validation (lib/assigneeResolution.ts).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const RAW_URL = process.env.WALKIN_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const ORG_A = "3a1c0000-0000-4000-8000-0000000000a1";
const ORG_B = "3a1c0000-0000-4000-8000-0000000000b1";
const U = { rita: 970001, sam: 970002, sara: 970003, idle: 970004, neha: 970005, sid: 970006, foreign: 970007, rob: 970008, sona: 970009 } as const;
const USERS = [
  { id: U.rita, name: "Rita Reception", role: "receptionist", org: ORG_A, active: true },
  { id: U.sam, name: "Sam Sales", role: "sales manager", org: ORG_A, active: true },
  { id: U.sara, name: "Sara Senior", role: "senior_sales_manager", org: ORG_A, active: true },
  { id: U.idle, name: "Ina Inactive", role: "sales manager", org: ORG_A, active: false },
  { id: U.neha, name: "Neha Head", role: "site_head", org: ORG_A, active: true },
  { id: U.sid, name: "Sid Head", role: "site head", org: ORG_A, active: true },
  { id: U.foreign, name: "Fay Foreign", role: "sales manager", org: ORG_B, active: true },
  { id: U.rob, name: "Rob Reception B", role: "receptionist", org: ORG_B, active: true },
  { id: U.sona, name: "Sona Sourcing", role: "sourcing_manager", org: ORG_A, active: true },
];
type Who = keyof typeof U;

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && sessionCookie ? { name: n, value: sessionCookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/services/whatsapp.service", () => ({ notifyCpLeadAssigned: vi.fn(async () => undefined) }));
vi.mock("@/lib/supabase/broadcast", () => ({ broadcastToOrg: vi.fn(async () => undefined) }));
vi.mock("@/lib/fcm/feedPushHandler", () => ({ pushNewLead: vi.fn(async () => undefined) }));
vi.mock("@/lib/email/EmailService", () => ({
  EmailService: { sendEnquiryConfirmation: vi.fn(async () => undefined) },
}));

async function as(who: Who) {
  const u = USERS.find((x) => x.id === U[who])!;
  const { signSession } = await import("@/lib/sessionCookie");
  sessionCookie = (await signSession({ _id: String(u.id), isActive: true, name: u.name, role: u.role, org: u.org }))!;
}

let phoneSeq = 0;
const nextPhone = () => `98${String(Date.now()).slice(-5)}${String(++phoneSeq).padStart(3, "0")}`;

describeIfDb("Walk-in assignment — SM busy bypass + assignee validation (real Postgres)", () => {
  let db: import("pg").Pool;
  let walkin: typeof import("../route");
  let smRoute: typeof import("../../users/sales-manager/route");
  let shRoute: typeof import("../../users/site-head/route");
  let queueLib: typeof import("@/lib/walkInQueue");

  const post = async (body: Record<string, unknown>) => {
    const res = await walkin.POST(new Request("http://t/api/walkin_enquiries", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Walk In", source: "Walk-in", ...body }),
    }));
    return { status: res.status, body: await res.json() };
  };
  const count = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, params)).rows[0].n);
  const leadsOf = (uid: number) =>
    count(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = $1 AND assigned_to_user_id = $2`, [ORG_A, uid]);
  /** An open receptionist-handed lead with no sales form — "busy" under the old rule. */
  const seedBlockingLead = async (uid: number, name: string) =>
    (await db.query(
      `INSERT INTO walkin_enquiries (name, phone, organization_id, assigned_to, assigned_to_user_id, status,
         receptionist_submitted, is_lost_lead, created_at)
       VALUES ('Blocking', $1, $2, $3, $4, 'Assigned', true, false, now() - interval '2 days') RETURNING id`,
      [nextPhone(), ORG_A, name, uid])).rows[0].id as number;

  async function cleanup() {
    const orgs = [ORG_A, ORG_B];
    await db.query(`DELETE FROM deal_stage_outbox WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM lead_assignment_logs WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM walk_in_assignment_queue WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM walkin_enquiries WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM employee_sessions WHERE organization_id = ANY($1::uuid[])`, [orgs]).catch(() => {});
    await db.query(`DELETE FROM users WHERE organization_id = ANY($1::uuid[])`, [orgs]);
    await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
  }

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    walkin = await import("../route");
    smRoute = await import("../../users/sales-manager/route");
    shRoute = await import("../../users/site-head/route");
    queueLib = await import("@/lib/walkInQueue");
  }, 60_000);
  afterAll(async () => {
    if (!db) return;
    await cleanup();
    await db.end();
    const { getPool } = await import("@/lib/db");
    await getPool().end().catch(() => {});
  });
  beforeEach(async () => {
    await cleanup();
    await db.query(`INSERT INTO organizations (id, name, slug, status) VALUES ($1,'WA','wa-it-a','active'), ($2,'WB','wa-it-b','active')`, [ORG_A, ORG_B]);
    for (const u of USERS) {
      await db.query(
        `INSERT INTO users (id, name, username, email, password, role, organization_id, is_active, sales_form_exception)
         VALUES ($1,$2,$3,$4,'x',$5,$6,$7,false)`,
        [u.id, u.name, `wa_${u.id}`, `wa_${u.id}@example.test`, u.role, u.org, u.active]);
    }
    await as("rita");
  });

  // ── Sales Manager: busy bypass ─────────────────────────────────────────────

  it("SM with an open unsubmitted receptionist lead is assigned immediately — no queue row", async () => {
    await seedBlockingLead(U.sam, "Sam Sales");
    const r = await post({ phone: nextPhone(), assignedTo: "Sam Sales", assignedToUserId: U.sam });
    expect(r.status).toBe(201);
    expect(r.body.assignmentStatus).toBe("assigned");

    const row = (await db.query(`SELECT * FROM walkin_enquiries WHERE id = $1`, [r.body.data.id])).rows[0];
    expect(row.assigned_to_user_id).toBe(U.sam);
    expect(row.assigned_to).toBe("Sam Sales");
    expect(row.status).not.toBe("Pending Assignment");
    expect(row.receptionist_submitted).toBe(true);     // still stamped for downstream
    expect(row.sales_form_submitted_at).toBeNull();    // untouched by assignment
    expect(await count(`SELECT count(*) n FROM walk_in_assignment_queue WHERE organization_id = $1`, [ORG_A])).toBe(0);
    // Exactly one lead_assigned deal-stage event for the new lead.
    expect(await count(`SELECT count(*) n FROM deal_stage_outbox WHERE lead_id = $1 AND event_type = 'lead_assigned'`, [row.id])).toBe(1);
  });

  it("multiple walk-ins to the same SM (sequential + concurrent): one row each, no duplicates, no queue", async () => {
    await seedBlockingLead(U.sam, "Sam Sales");
    const phones = Array.from({ length: 5 }, nextPhone);
    // Two sequential, three concurrent (the per-SM advisory lock serialises them).
    const seq = [await post({ phone: phones[0], assignedToUserId: U.sam, assignedTo: "Sam Sales" }),
                 await post({ phone: phones[1], assignedToUserId: U.sam, assignedTo: "Sam Sales" })];
    const conc = await Promise.all(phones.slice(2).map((p) => post({ phone: p, assignedToUserId: U.sam, assignedTo: "Sam Sales" })));
    for (const r of [...seq, ...conc]) {
      expect(r.status).toBe(201);
      expect(r.body.assignmentStatus).toBe("assigned");
    }
    const ids = [...seq, ...conc].map((r) => r.body.data.id);
    expect(new Set(ids).size).toBe(5);
    expect(await leadsOf(U.sam)).toBe(6); // 1 blocking + 5 new
    // One row per phone, one lead_assigned event per lead.
    const perPhone = (await db.query(
      `SELECT phone, count(*)::int n FROM walkin_enquiries WHERE organization_id = $1 AND phone = ANY($2) GROUP BY phone`,
      [ORG_A, phones])).rows;
    expect(perPhone).toHaveLength(5);
    expect(perPhone.every((p) => p.n === 1)).toBe(true);
    const ev = (await db.query(
      `SELECT lead_id, count(*)::int n FROM deal_stage_outbox WHERE lead_id = ANY($1) AND event_type = 'lead_assigned' GROUP BY lead_id`,
      [ids])).rows;
    expect(ev).toHaveLength(5);
    expect(ev.every((e) => e.n === 1)).toBe(true);
    expect(await count(`SELECT count(*) n FROM walk_in_assignment_queue WHERE organization_id = $1`, [ORG_A])).toBe(0);
  });

  it("resubmitting the same phone is rejected (409) — no duplicate lead", async () => {
    const phone = nextPhone();
    expect((await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" })).status).toBe(201);
    expect((await post({ phone, assignedToUserId: U.sara, assignedTo: "Sara Senior" })).status).toBe(409);
    expect(await count(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = $1 AND phone = $2`, [ORG_A, phone])).toBe(1);
  });

  it("Senior Sales Manager gets the same bypass", async () => {
    await seedBlockingLead(U.sara, "Sara Senior");
    const r = await post({ phone: nextPhone(), assignedToUserId: U.sara, assignedTo: "Sara Senior" });
    expect(r.body.assignmentStatus).toBe("assigned");
  });

  it("GET /api/users/sales-manager: availability is null, inactive and other-org SMs excluded", async () => {
    await seedBlockingLead(U.sam, "Sam Sales");
    const body = await (await smRoute.GET()).json();
    const names = body.data.map((m: any) => m.name).sort();
    expect(names).toEqual(["Sam Sales", "Sara Senior"]);
    expect(body.data.every((m: any) => m.assignmentAvailability === null)).toBe(true);
  });

  // ── Assignee validation ────────────────────────────────────────────────────

  it("inactive SM is rejected by id and by name; nothing is written", async () => {
    const before = await count(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = $1`, [ORG_A]);
    const byId = await post({ phone: nextPhone(), assignedToUserId: U.idle, assignedTo: "Ina Inactive" });
    const byName = await post({ phone: nextPhone(), assignedTo: "Ina Inactive" });
    expect([byId.status, byId.body.code]).toEqual([422, "ASSIGNEE_INACTIVE"]);
    expect([byName.status, byName.body.code]).toEqual([422, "ASSIGNEE_INACTIVE"]);
    expect(await count(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = $1`, [ORG_A])).toBe(before);
  });

  it("another organization's employee id is rejected (not found), nothing written in either org", async () => {
    const r = await post({ phone: nextPhone(), assignedToUserId: U.foreign, assignedTo: "Fay Foreign" });
    expect([r.status, r.body.code]).toEqual([422, "ASSIGNEE_NOT_FOUND"]);
    expect(await count(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = ANY($1::uuid[])`, [[ORG_A, ORG_B]])).toBe(0);
  });

  it("unknown free-text name is rejected instead of being stored with a NULL owner", async () => {
    const r = await post({ phone: nextPhone(), assignedTo: "Nobody Here" });
    expect([r.status, r.body.code]).toEqual([422, "ASSIGNEE_NOT_FOUND"]);
  });

  it("id is authoritative: stored owner name comes from the users row", async () => {
    const r = await post({ phone: nextPhone(), assignedToUserId: U.sam, assignedTo: "sam  SALES (typed)" });
    expect(r.status).toBe(201);
    const row = (await db.query(`SELECT assigned_to, assigned_to_user_id FROM walkin_enquiries WHERE id = $1`, [r.body.data.id])).rows[0];
    expect(row).toEqual({ assigned_to: "Sam Sales", assigned_to_user_id: U.sam });
  });

  // ── Site Head: unchanged ───────────────────────────────────────────────────

  it("busy Site Head is still queued; GET /api/users/site-head still reports busy/available", async () => {
    const blocking = await seedBlockingLead(U.neha, "Neha Head");
    const avail = async () => {
      const body = await (await shRoute.GET(new Request("http://t/api/users/site-head"))).json();
      return Object.fromEntries(body.data.map((s: any) => [s.name, s.assignmentAvailability]));
    };
    expect(await avail()).toEqual({ "Neha Head": "busy", "Sid Head": "available" });

    const r = await post({ phone: nextPhone(), assignedToUserId: U.neha, assignedTo: "Neha Head" });
    expect(r.status).toBe(201);
    expect(r.body.assignmentStatus).toBe("pending");
    expect(r.body.pendingSmName).toBe("Neha Head");
    const queued = (await db.query(`SELECT * FROM walkin_enquiries WHERE id = $1`, [r.body.data.id])).rows[0];
    expect(queued.status).toBe("Pending Assignment");
    expect(queued.assigned_to_user_id).toBeNull();
    expect(await count(`SELECT count(*) n FROM walk_in_assignment_queue WHERE lead_id = $1 AND status = 'pending'`, [queued.id])).toBe(1);

    // Sales form for the blocking lead → available; the queue releases exactly once.
    await db.query(`UPDATE walkin_enquiries SET sales_form_submitted_at = now() WHERE id = $1`, [blocking]);
    expect((await avail())["Neha Head"]).toBe("available");
    const { transaction } = await import("@/lib/db");
    const first = await transaction((c) => queueLib.processQueueForManager(c, U.neha, "Neha Head", ORG_A));
    const second = await transaction((c) => queueLib.processQueueForManager(c, U.neha, "Neha Head", ORG_A));
    expect(first).toBe(queued.id);
    expect(second).toBeNull();
    const after = (await db.query(`SELECT status, assigned_to_user_id FROM walkin_enquiries WHERE id = $1`, [queued.id])).rows[0];
    expect(after).toEqual({ status: "Assigned", assigned_to_user_id: U.neha });
    expect(await count(`SELECT count(*) n FROM lead_assignment_logs WHERE lead_id = $1`, [queued.id])).toBe(1);
    expect(await count(`SELECT count(*) n FROM deal_stage_outbox WHERE lead_id = $1 AND event_type = 'lead_assigned_from_queue'`, [queued.id])).toBe(1);
    expect(await count(`SELECT count(*) n FROM walk_in_assignment_queue WHERE lead_id = $1 AND status = 'assigned'`, [queued.id])).toBe(1);
  });

  it("Site Head with the sales_form_exception flag is still treated as available", async () => {
    await seedBlockingLead(U.neha, "Neha Head");
    await db.query(`UPDATE users SET sales_form_exception = true WHERE id = $1`, [U.neha]);
    const r = await post({ phone: nextPhone(), assignedToUserId: U.neha, assignedTo: "Neha Head" });
    expect(r.body.assignmentStatus).toBe("assigned");
  });

  it("a pre-existing SM queue row still drains exactly once (backward compatibility)", async () => {
    const lead = (await db.query(
      `INSERT INTO walkin_enquiries (name, phone, organization_id, status, receptionist_submitted)
       VALUES ('Old queued', $1, $2, 'Pending Assignment', true) RETURNING id`, [nextPhone(), ORG_A])).rows[0].id;
    await db.query(
      `INSERT INTO walk_in_assignment_queue (organization_id, lead_id, target_sm_user_id, target_sm_name, status)
       VALUES ($1,$2,$3,'Sam Sales','pending')`, [ORG_A, lead, U.sam]);
    const { transaction } = await import("@/lib/db");
    expect(await transaction((c) => queueLib.processQueueForManager(c, U.sam, "Sam Sales", ORG_A))).toBe(lead);
    expect(await transaction((c) => queueLib.processQueueForManager(c, U.sam, "Sam Sales", ORG_A))).toBeNull();
    expect(await count(`SELECT count(*) n FROM lead_assignment_logs WHERE lead_id = $1`, [lead])).toBe(1);
  });

  // ── Concurrent duplicate-lead protection: (org, phone) advisory lock ─────────
  // Every route call takes its own pooled connection, so these are genuinely
  // concurrent transactions. "holder" tests use a dedicated, separate client.

  const leadsWithPhone = (phone: string, org = ORG_A) =>
    count(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = $1 AND phone = $2`, [org, phone]);
  const assignedEvents = (phone: string, org = ORG_A) =>
    count(`SELECT count(*) n FROM deal_stage_outbox o JOIN walkin_enquiries w ON w.id = o.lead_id
            WHERE w.organization_id = $1 AND w.phone = $2 AND o.event_type IN ('lead_assigned','lead_assigned_from_queue')`, [org, phone]);
  const queueRowsFor = (phone: string, org = ORG_A) =>
    count(`SELECT count(*) n FROM walk_in_assignment_queue q JOIN walkin_enquiries w ON w.id = q.lead_id
            WHERE w.organization_id = $1 AND w.phone = $2`, [org, phone]);
  /** Opens a separate connection that holds the (org, phone) lock until released. */
  const holdPhoneLock = async (phone: string, org = ORG_A) => {
    const { lockLeadPhone } = await import("@/lib/leadPhoneLock");
    const c = await db.connect();
    await c.query("BEGIN");
    await lockLeadPhone(c, org, phone);
    return c;
  };
  /** Resolves once some backend is WAITING (not granted) on an advisory lock. */
  const untilAdvisoryWaiter = async (timeoutMs = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const n = await count(`SELECT count(*) n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
      if (n > 0) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  };
  const settled = <T,>(p: Promise<T>) => {
    const box = { done: false };
    p.then(() => { box.done = true; }, () => { box.done = true; });
    return box;
  };

  it("D1: two simultaneous identical submissions → exactly one lead, the other 409", async () => {
    const phone = nextPhone();
    const rs = await Promise.all([1, 2].map(() => post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" })));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await leadsWithPhone(phone)).toBe(1);
    expect(await assignedEvents(phone)).toBe(1);
    expect(await queueRowsFor(phone)).toBe(0);
  });

  it("D2: five simultaneous identical submissions → one 201, four 409, one lead, one event", async () => {
    const phone = nextPhone();
    const rs = await Promise.all(Array.from({ length: 5 }, () => post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" })));
    const statuses = rs.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.filter((s) => s === 409)).toHaveLength(4);
    for (const r of rs.filter((x) => x.status === 409)) expect(r.body.message).toBe("Enquiry has already been submitted.");
    expect(await leadsWithPhone(phone)).toBe(1);
    expect(await assignedEvents(phone)).toBe(1);
  });

  it("D2b: formatting variants of one number are the same customer (canonical phone)", async () => {
    const base = nextPhone();
    const variants = [base, `+91 ${base.slice(0, 5)} ${base.slice(5)}`, `0${base}`, `${base.slice(0, 3)}-${base.slice(3)}`];
    const rs = await Promise.all(variants.map((p) => post({ phone: p, assignedToUserId: U.sam, assignedTo: "Sam Sales" })));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1);
    expect(await count(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = $1
                          AND RIGHT(regexp_replace(phone,'[^0-9]','','g'),10) = $2`, [ORG_A, base])).toBe(1);
  });

  it("D3: same phone in two organizations at the same time → one lead in each", async () => {
    const phone = nextPhone();
    // Sign each request in as its own org's receptionist. Cookies are read per
    // request at call time, so build both requests' sessions up front.
    const { signSession } = await import("@/lib/sessionCookie");
    const cookieA = (await signSession({ _id: String(U.rita), isActive: true, name: "Rita Reception", role: "receptionist", org: ORG_A }))!;
    const cookieB = (await signSession({ _id: String(U.rob), isActive: true, name: "Rob Reception B", role: "receptionist", org: ORG_B }))!;
    const { lockLeadPhone } = await import("@/lib/leadPhoneLock");
    // Prove the two org keys are independent: hold org A's lock, org B still proceeds.
    const holder = await holdPhoneLock(phone, ORG_A);
    try {
      sessionCookie = cookieB;
      const rB = await post({ phone, assignedToUserId: U.foreign, assignedTo: "Fay Foreign" });
      expect(rB.status).toBe(201);
    } finally {
      await holder.query("ROLLBACK"); holder.release();
    }
    sessionCookie = cookieA;
    const rA = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(rA.status).toBe(201);
    expect(await leadsWithPhone(phone, ORG_A)).toBe(1);
    expect(await leadsWithPhone(phone, ORG_B)).toBe(1);
    void lockLeadPhone;
  });

  it("D4: different phones in the same org do not wait for each other", async () => {
    const held = nextPhone();
    const other = nextPhone();
    const holder = await holdPhoneLock(held);
    try {
      const t0 = Date.now();
      const r = await post({ phone: other, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
      expect(r.status).toBe(201);                 // completed while `held` is still locked
      expect(Date.now() - t0).toBeLessThan(5000);
      // …and the held phone really is blocked meanwhile.
      const pending = post({ phone: held, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
      const box = settled(pending);
      expect(await untilAdvisoryWaiter()).toBe(true);
      expect(box.done).toBe(false);
      await holder.query("COMMIT");
      expect((await pending).status).toBe(201);
    } finally {
      holder.release();
    }
    expect(await leadsWithPhone(held)).toBe(1);
    expect(await leadsWithPhone(other)).toBe(1);
  });

  it("D5: existing lead within 24 h → 409 'already created today', nothing inserted", async () => {
    const phone = nextPhone();
    await db.query(`INSERT INTO walkin_enquiries (name, phone, organization_id, status, created_at)
                    VALUES ('Earlier', $1, $2, 'Assigned', now() - interval '3 hours')`, [phone, ORG_A]);
    const r = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(r.status).toBe(409);
    expect(r.body.message).toBe("A lead with this phone number was already created today.");
    expect(await leadsWithPhone(phone)).toBe(1);
  });

  it("D6: existing lead older than 24 h → allowed; RETURNING_LEAD only with the revisit tick", async () => {
    const phone = nextPhone();
    const old = (await db.query(`INSERT INTO walkin_enquiries (name, phone, organization_id, status, assigned_to, created_at)
                    VALUES ('Last week', $1, $2, 'Assigned', 'Sam Sales', now() - interval '7 days') RETURNING id`, [phone, ORG_A])).rows[0].id;
    const plain = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(plain.status).toBe(201);
    expect(plain.body.leadClassification).toBe("UNIQUE");
    // A second walk-in the same day is now a duplicate of the one just created.
    const again = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales", isRevisit: true, revisitLeadId: old });
    expect(again.status).toBe(409);

    const phone2 = nextPhone();
    const old2 = (await db.query(`INSERT INTO walkin_enquiries (name, phone, organization_id, status, assigned_to, created_at)
                    VALUES ('Old client', $1, $2, 'Assigned', 'Sam Sales', now() - interval '3 days') RETURNING id`, [phone2, ORG_A])).rows[0].id;
    const revisit = await post({ phone: phone2, assignedToUserId: U.sam, assignedTo: "Sam Sales", isRevisit: true, revisitLeadId: 123456789 });
    expect(revisit.status).toBe(201);
    expect(revisit.body.leadClassification).toBe("RETURNING_LEAD");
    expect(revisit.body.returningFromLeadId).toBe(old2);   // server-resolved, not the client's id
  });

  it("D7: rollback after lock acquisition releases the lock; the waiter then creates the only lead", async () => {
    const phone = nextPhone();
    const holder = await holdPhoneLock(phone);
    // The holder writes a lead for this phone but has NOT committed.
    await holder.query(`INSERT INTO walkin_enquiries (name, phone, organization_id, status) VALUES ('Uncommitted', $1, $2, 'Assigned')`, [phone, ORG_A]);
    const pending = post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    const box = settled(pending);
    expect(await untilAdvisoryWaiter()).toBe(true);   // genuinely blocked on the lock
    expect(box.done).toBe(false);
    await holder.query("ROLLBACK");                     // lock released automatically
    holder.release();
    const r = await pending;
    expect(r.status).toBe(201);
    expect(await leadsWithPhone(phone)).toBe(1);
    expect((await db.query(`SELECT name FROM walkin_enquiries WHERE organization_id = $1 AND phone = $2`, [ORG_A, phone])).rows[0].name).toBe("Walk In");
  });

  it("D7b: commit after lock acquisition → the waiter re-checks and gets 409", async () => {
    const phone = nextPhone();
    const holder = await holdPhoneLock(phone);
    await holder.query(`INSERT INTO walkin_enquiries (name, phone, organization_id, status) VALUES ('Committed first', $1, $2, 'Assigned')`, [phone, ORG_A]);
    const pending = post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(await untilAdvisoryWaiter()).toBe(true);
    await holder.query("COMMIT");
    holder.release();
    expect((await pending).status).toBe(409);
    expect(await leadsWithPhone(phone)).toBe(1);
  });

  it("D7c: a request that fails after taking the lock (inactive assignee) leaves no lock and no row", async () => {
    const phone = nextPhone();
    const bad = await post({ phone, assignedToUserId: U.idle, assignedTo: "Ina Inactive" });
    expect(bad.status).toBe(422);
    // If the lock had leaked, this would hang; it must succeed promptly.
    const ok = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(ok.status).toBe(201);
    expect(await leadsWithPhone(phone)).toBe(1);
    expect(await count(`SELECT count(*) n FROM pg_locks WHERE locktype = 'advisory'`)).toBe(0);
  });

  it("D8: simultaneous same-phone submissions to DIFFERENT assignees → one lead, owned by the winner only", async () => {
    const phone = nextPhone();
    await seedBlockingLead(U.neha, "Neha Head");          // so a Site Head win would queue
    const targets = [
      { assignedToUserId: U.sam, assignedTo: "Sam Sales" },
      { assignedToUserId: U.sara, assignedTo: "Sara Senior" },
      { assignedToUserId: U.neha, assignedTo: "Neha Head" },
      { assignedToUserId: U.sid, assignedTo: "Sid Head" },
    ];
    const rs = await Promise.all(targets.map((t) => post({ phone, ...t })));
    const winners = rs.filter((r) => r.status === 201);
    expect(winners).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(3);
    expect(await leadsWithPhone(phone)).toBe(1);
    const lead = (await db.query(`SELECT id, assigned_to_user_id, status FROM walkin_enquiries WHERE organization_id = $1 AND phone = $2`, [ORG_A, phone])).rows[0];
    const q = await queueRowsFor(phone);
    if (winners[0].body.assignmentStatus === "pending") {
      // Neha (busy Site Head) won: queued exactly once, no direct assignment event.
      expect(lead.status).toBe("Pending Assignment");
      expect(q).toBe(1);
      expect(await assignedEvents(phone)).toBe(0);
    } else {
      expect(q).toBe(0);
      expect(await assignedEvents(phone)).toBe(1);
      expect([U.sam, U.sara, U.sid]).toContain(lead.assigned_to_user_id);
    }
  });

  it("D9: assignment + audit consistency under load — 4 phones × 3 duplicates each", async () => {
    const phones = Array.from({ length: 4 }, nextPhone);
    const reqs = phones.flatMap((p) => [U.sam, U.sara, U.sam].map((id) => ({ phone: p, assignedToUserId: id })));
    const rs = await Promise.all(reqs.map((b) => post(b)));
    expect(rs.filter((r) => r.status === 201)).toHaveLength(4);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(8);
    for (const p of phones) {
      expect(await leadsWithPhone(p)).toBe(1);
      expect(await assignedEvents(p)).toBe(1);
      expect(await queueRowsFor(p)).toBe(0);
    }
    // Every lead has exactly one owner that is an active SM/SSM in this org.
    const owners = (await db.query(
      `SELECT w.assigned_to_user_id, w.assigned_to, u.name, u.is_active, u.organization_id
         FROM walkin_enquiries w JOIN users u ON u.id = w.assigned_to_user_id
        WHERE w.organization_id = $1 AND w.phone = ANY($2)`, [ORG_A, phones])).rows;
    expect(owners).toHaveLength(4);
    for (const o of owners) {
      expect(o.assigned_to).toBe(o.name);
      expect(o.is_active).toBe(true);
      expect(o.organization_id).toBe(ORG_A);
    }
    expect(await count(`SELECT count(*) n FROM pg_locks WHERE locktype = 'advisory'`)).toBe(0);
  });

  // ── Structured 409 and bounded lock waits ──────────────────────────────────

  it("S1: 409 names the existing lead (id, lead no., created time, manager) — no customer data", async () => {
    const phone = nextPhone();
    const first = await post({ phone, name: "Priya Customer", email: "priya@example.test", assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(first.status).toBe(201);
    const row = (await db.query(`SELECT id, sr_no, created_at FROM walkin_enquiries WHERE id = $1`, [first.body.data.id])).rows[0];
    const dup = await post({ phone, name: "Priya Customer", assignedToUserId: U.sara, assignedTo: "Sara Senior" });
    expect(dup.status).toBe(409);
    expect(dup.body).toEqual({
      success: false, code: "DUPLICATE_LEAD", reason: "double_submit",
      message: "Enquiry has already been submitted.", canOpen: true,
      duplicate: {
        leadId: row.id, leadNumber: row.sr_no == null ? null : Number(row.sr_no),
        createdAt: new Date(row.created_at).toISOString(), assignedTo: "Sam Sales",
      },
    });
    const text = JSON.stringify(dup.body);
    expect(text).not.toMatch(/Priya|priya@/);
    expect(text).not.toContain(phone);
  });

  it("S2: a Sourcing Manager gets the 409 without the lead id or date", async () => {
    const phone = nextPhone();
    expect((await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" })).status).toBe(201);
    await as("sona");
    const dup = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(dup.status).toBe(409);
    expect(dup.body).toMatchObject({ code: "DUPLICATE_LEAD", canOpen: false, duplicate: null });
  });

  it("S3: another organization's lead never appears in a 409", async () => {
    const phone = nextPhone();
    const a = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(a.status).toBe(201);
    const { signSession } = await import("@/lib/sessionCookie");
    sessionCookie = (await signSession({ _id: String(U.rob), isActive: true, name: "Rob Reception B", role: "receptionist", org: ORG_B }))!;
    const b1 = await post({ phone, assignedToUserId: U.foreign, assignedTo: "Fay Foreign" });
    expect(b1.status).toBe(201);                            // org A's lead does not count
    const b2 = await post({ phone, assignedToUserId: U.foreign, assignedTo: "Fay Foreign" });
    expect(b2.status).toBe(409);
    expect(b2.body.duplicate.leadId).toBe(b1.body.data.id); // org B's own lead
    expect(b2.body.duplicate.leadId).not.toBe(a.body.data.id);
  });

  it("L1: lock wait past the limit → 503 LEAD_LOCK_TIMEOUT + Retry-After, nothing saved; retry succeeds", async () => {
    const phone = nextPhone();
    process.env.LEAD_PHONE_LOCK_TIMEOUT_MS = "300";
    const holder = await holdPhoneLock(phone);
    try {
      const t0 = Date.now();
      const res = await walkin.POST(new Request("http://t/api/walkin_enquiries", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Walk In", source: "Walk-in", phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" }),
      }));
      const waited = Date.now() - t0;
      expect(res.status).toBe(503);
      expect(res.headers.get("Retry-After")).toBe("2");
      const body = await res.json();
      expect(body).toMatchObject({ success: false, code: "LEAD_LOCK_TIMEOUT", retryable: true, retryAfterSeconds: 2 });
      expect(JSON.stringify(body)).not.toMatch(/canceling|55P03|lock timeout|pg_|SQL/i);
      expect(waited).toBeGreaterThanOrEqual(250);
      expect(waited).toBeLessThan(5000);
      expect(await leadsWithPhone(phone)).toBe(0);
    } finally {
      await holder.query("ROLLBACK"); holder.release();
      delete process.env.LEAD_PHONE_LOCK_TIMEOUT_MS;
    }
    const retry = await post({ phone, assignedToUserId: U.sam, assignedTo: "Sam Sales" });
    expect(retry.status).toBe(201);
    expect(await leadsWithPhone(phone)).toBe(1);
  });

  it("L2: once the phone lock is granted, lock_timeout is back to its default", async () => {
    const { lockLeadPhone } = await import("@/lib/leadPhoneLock");
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      const before = (await c.query("SHOW lock_timeout")).rows[0].lock_timeout;
      await lockLeadPhone(c, ORG_A, nextPhone(), 300);
      expect((await c.query("SHOW lock_timeout")).rows[0].lock_timeout).toBe(before);
      await c.query("ROLLBACK");
    } finally { c.release(); }
  });

  it("L3: the per-manager lock keeps its unbounded wait (held 3x longer than the phone timeout → still 201)", async () => {
    process.env.LEAD_PHONE_LOCK_TIMEOUT_MS = "200";
    const mgr = await db.connect();
    try {
      await mgr.query("BEGIN");
      await mgr.query(`SELECT pg_advisory_xact_lock(hashtext(concat('wiq_', $1::text, '_', $2::text)))`, [ORG_A, String(U.sam)]);
      const pending = post({ phone: nextPhone(), assignedToUserId: U.sam, assignedTo: "Sam Sales" });
      const box = settled(pending);
      expect(await untilAdvisoryWaiter()).toBe(true);
      await new Promise((r) => setTimeout(r, 700));
      expect(box.done).toBe(false);                         // still waiting, not failed
      await mgr.query("COMMIT");
      expect((await pending).status).toBe(201);
    } finally {
      mgr.release();
      delete process.env.LEAD_PHONE_LOCK_TIMEOUT_MS;
    }
  });
});
