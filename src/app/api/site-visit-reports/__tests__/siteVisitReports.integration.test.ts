// @vitest-environment node
//
// Site Visit & Customer Insights routes against a REAL Postgres database.
//
// Opt-in: set SITE_VISIT_TEST_DATABASE_URL (or CP_FEEDBACK_TEST_DATABASE_URL) to a
// LOCAL scratch database; any other host is refused. Minimal stand-ins for the
// parent tables are created when missing, the real migration is applied twice
// (idempotency), and only this suite's two organizations are ever deleted.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const RAW_URL = process.env.SITE_VISIT_TEST_DATABASE_URL || process.env.CP_FEEDBACK_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const ORG_A = "5e7e0000-0000-4000-8000-00000000000a";
const ORG_B = "5e7e0000-0000-4000-8000-00000000000b";
const U = { admin: 980001, sam: 980002, omar: 980003, rita: 980004, sona: 980005, adminB: 980006 } as const;
const USERS = [
  { id: U.admin, name: "Asha Admin", role: "admin", org: ORG_A },
  { id: U.sam, name: "Sam Sales", role: "sales manager", org: ORG_A },
  { id: U.omar, name: "Omar Other", role: "sales manager", org: ORG_A },
  { id: U.rita, name: "Rita Reception", role: "receptionist", org: ORG_A },
  { id: U.sona, name: "Sona Sourcing", role: "sourcing manager", org: ORG_A },
  { id: U.adminB, name: "Bina Admin", role: "admin", org: ORG_B },
];
type Who = keyof typeof U;

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && sessionCookie ? { name: n, value: sessionCookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
const outbox: { event_type: string; lead_id: number }[] = [];
vi.mock("@/lib/dealStageOutbox", () => ({
  buildEventKey: (a: string, b: string, c: number) => `${a}:${b}:${c}`,
  insertOutboxEvent: async (_c: unknown, p: { event_type: string; lead_id: number }) => { outbox.push(p); },
}));
const queueCalls: number[] = [];
vi.mock("@/lib/walkInQueue", () => ({
  processQueueForManager: async (_c: unknown, smId: number) => { queueCalls.push(smId); },
}));

async function as(who: Who | null) {
  if (!who) { sessionCookie = undefined; return; }
  const u = USERS.find((x) => x.id === U[who])!;
  const { signSession } = await import("@/lib/sessionCookie");
  sessionCookie = (await signSession({ _id: String(u.id), isActive: true, name: u.name, role: u.role, org: u.org }))!;
}

const STUBS = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS organizations (id uuid PRIMARY KEY, name text, slug text, status text);
CREATE TABLE IF NOT EXISTS users (id serial PRIMARY KEY, name varchar, username varchar, password varchar, role varchar,
  organization_id uuid REFERENCES organizations(id), password_changed_at timestamptz, sessions_revoked_at timestamptz);
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true;
CREATE TABLE IF NOT EXISTS walkin_enquiries (id serial PRIMARY KEY, name varchar, organization_id uuid);
ALTER TABLE walkin_enquiries
  ADD COLUMN IF NOT EXISTS source varchar, ADD COLUMN IF NOT EXISTS preferred_location varchar,
  ADD COLUMN IF NOT EXISTS location text, ADD COLUMN IF NOT EXISTS configuration varchar,
  ADD COLUMN IF NOT EXISTS budget varchar, ADD COLUMN IF NOT EXISTS status varchar,
  ADD COLUMN IF NOT EXISTS is_lost_lead boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS assigned_to varchar, ADD COLUMN IF NOT EXISTS assigned_to_user_id integer,
  ADD COLUMN IF NOT EXISTS assigned_receptionist varchar, ADD COLUMN IF NOT EXISTS assigned_receptionist_user_id integer,
  ADD COLUMN IF NOT EXISTS overseeing_site_head varchar, ADD COLUMN IF NOT EXISTS overseeing_site_head_user_id integer,
  ADD COLUMN IF NOT EXISTS receptionist_submitted boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS sales_form_submitted_at timestamptz, ADD COLUMN IF NOT EXISTS last_activity_at timestamptz,
  ADD COLUMN IF NOT EXISTS property_type text, ADD COLUMN IF NOT EXISTS sales_budget text,
  ADD COLUMN IF NOT EXISTS lead_interest_status text, ADD COLUMN IF NOT EXISTS sales_remark text,
  ADD COLUMN IF NOT EXISTS use_type text, ADD COLUMN IF NOT EXISTS planning_purchase text,
  ADD COLUMN IF NOT EXISTS loan_planned_confirmed text;
-- Walk-in enquiry columns read by the feedback form's enquiry section.
ALTER TABLE walkin_enquiries
  ADD COLUMN IF NOT EXISTS phone varchar, ADD COLUMN IF NOT EXISTS alt_phone varchar, ADD COLUMN IF NOT EXISTS email varchar,
  ADD COLUMN IF NOT EXISTS address varchar, ADD COLUMN IF NOT EXISTS occupation varchar, ADD COLUMN IF NOT EXISTS pin_code varchar,
  ADD COLUMN IF NOT EXISTS city varchar, ADD COLUMN IF NOT EXISTS purpose varchar, ADD COLUMN IF NOT EXISTS loan_planned varchar,
  ADD COLUMN IF NOT EXISTS budget_unit text, ADD COLUMN IF NOT EXISTS site_location_id integer,
  ADD COLUMN IF NOT EXISTS source_other varchar, ADD COLUMN IF NOT EXISTS referral_name text,
  ADD COLUMN IF NOT EXISTS cp_name varchar, ADD COLUMN IF NOT EXISTS cp_company varchar, ADD COLUMN IF NOT EXISTS cp_phone varchar,
  ADD COLUMN IF NOT EXISTS sourcing_manager_id integer, ADD COLUMN IF NOT EXISTS enquiry_date timestamp DEFAULT now(),
  ADD COLUMN IF NOT EXISTS assigned_at timestamptz;
CREATE TABLE IF NOT EXISTS site_locations (id serial PRIMARY KEY, organization_id uuid NOT NULL, name varchar NOT NULL, display_name varchar);
CREATE TABLE IF NOT EXISTS lead_assignment_logs (id serial PRIMARY KEY, lead_id integer NOT NULL, assigned_to varchar,
  assigned_by varchar, assigned_at timestamptz DEFAULT now(), reason text, organization_id uuid);
CREATE TABLE IF NOT EXISTS inventory_projects (id serial PRIMARY KEY, name varchar NOT NULL, organization_id uuid, deleted_at timestamptz);
CREATE TABLE IF NOT EXISTS inventory_units (id serial PRIMARY KEY, project_id integer, project_name varchar, tower varchar,
  wing varchar, flat_no varchar, unit_type varchar, floor integer, status varchar, organization_id uuid, deleted_at timestamp);
CREATE TABLE IF NOT EXISTS site_visits (id serial PRIMARY KEY, lead_id integer NOT NULL, visit_date timestamptz NOT NULL,
  created_by text NOT NULL, role text NOT NULL, status text NOT NULL, notes text, created_at timestamptz DEFAULT now(),
  organization_id uuid, created_by_id integer, completed_at timestamptz);
CREATE TABLE IF NOT EXISTS follow_ups (id serial PRIMARY KEY, lead_id integer NOT NULL, message text NOT NULL,
  created_by_name varchar NOT NULL, created_at timestamptz DEFAULT now(), site_visit_date varchar,
  organization_id uuid, created_by_id integer);
`;

async function cleanup(db: import("pg").Pool) {
  const orgs = [ORG_A, ORG_B];
  await db.query(`DELETE FROM site_visit_reports WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  for (const t of ["follow_ups", "site_visits", "inventory_units", "inventory_projects", "lead_assignment_logs", "walkin_enquiries", "site_locations", "users"]) {
    await db.query(`DELETE FROM ${t} WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  }
  await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
}

type Ids = { lead: number; omarLead: number; ritaLead: number; queued: number; lost: number; leadB: number; proj: number; u1: number; u2: number; uB: number };
async function seed(db: import("pg").Pool): Promise<Ids> {
  await cleanup(db);
  await db.query(`INSERT INTO organizations (id, name, slug, status) VALUES ($1,'A','svr-a','active'), ($2,'B','svr-b','active')`, [ORG_A, ORG_B]);
  for (const u of USERS) {
    await db.query(`INSERT INTO users (id, name, username, password, role, organization_id) VALUES ($1,$2,$3,'x',$4,$5)`,
      [u.id, u.name, `svr_${u.id}`, u.role, u.org]);
  }
  const lead = async (name: string, org: string, extra: Record<string, unknown> = {}) => {
    const cols = ["name", "organization_id", "source", "preferred_location", "status", ...Object.keys(extra)];
    const vals = [name, org, "Walk-in", "Baner", "Assigned", ...Object.values(extra)];
    return (await db.query(`INSERT INTO walkin_enquiries (${cols.join(",")}) VALUES (${vals.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id`, vals)).rows[0].id as number;
  };
  const proj = (await db.query(`INSERT INTO inventory_projects (name, organization_id) VALUES ('Skyline', $1) RETURNING id`, [ORG_A])).rows[0].id;
  const unit = async (org: string, wing: string, flat: string) =>
    (await db.query(`INSERT INTO inventory_units (project_id, project_name, tower, wing, flat_no, unit_type, floor, status, organization_id)
      VALUES ($1,'Skyline','T1',$2,$3,'2 BHK',5,'available',$4) RETURNING id`, [proj, wing, flat, org])).rows[0].id as number;
  return {
    lead: await lead("Ravi", ORG_A, { assigned_to_user_id: U.sam, assigned_to: "Sam Sales" }),
    omarLead: await lead("Other", ORG_A, { assigned_to_user_id: U.omar, assigned_to: "Omar Other" }),
    ritaLead: await lead("Front", ORG_A, { assigned_to_user_id: U.sam, assigned_receptionist_user_id: U.rita }),
    queued: await lead("Queued", ORG_A, { assigned_to_user_id: U.sam, assigned_to: "Sam Sales", receptionist_submitted: true }),
    lost: await lead("Lost", ORG_A, { assigned_to_user_id: U.sam, is_lost_lead: true }),
    leadB: await lead("Bee", ORG_B),
    proj,
    u1: await unit(ORG_A, "A", "501"),
    u2: await unit(ORG_A, "B", "702"),
    uB: await unit(ORG_B, "A", "101"),
  };
}

const req = async (method: string, url: string, body?: unknown) => {
  const { NextRequest } = await import("next/server");
  return new NextRequest(`http://t${url}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
};
const ctx = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

describeIfDb("Site Visit & Customer Insights API (real Postgres)", () => {
  let db: import("pg").Pool;
  let leadRoute: typeof import("../../leads/[id]/site-visit-reports/route");
  let oneRoute: typeof import("../[id]/route");
  let optRoute: typeof import("../options/route");
  let lib: typeof import("@/lib/siteVisitInsights");
  let ids: Ids;

  const base = (over: Record<string, unknown> = {}) => ({
    ...lib.emptyReport(),
    visitDate: "2026-12-07",
    projectId: ids.proj, projectName: "Skyline",
    flats: [{ ...lib.emptyFlat(), inventoryUnitId: ids.u1, wing: "A", flatNo: "501", configuration: "2bhk",
      quotedPrice: { amount: 85, unit: "lakh" }, customerOffer: { amount: 78, unit: "lakh" } }],
    customerBudget: { amount: 80, unit: "lakh" },
    smAssessment: "interested", nextAction: "negotiation",
    financials: { ...lib.emptyFinancials(), workProfile: "salaried", cibilScore: 760, preferredBank: "hdfc", monthlyIncome: { amount: 90, unit: "thousand" } },
    ...over,
  });
  const create = (leadId: number, report: unknown, action = "submit") =>
    req("POST", `/api/leads/${leadId}/site-visit-reports`, { report, action }).then((r) => leadRoute.POST(r, ctx(leadId))).then(json);
  const update = (id: number, report: unknown, action = "submit", expectedUpdatedAt?: string) =>
    req("PUT", `/api/site-visit-reports/${id}`, { report, action, expectedUpdatedAt }).then((r) => oneRoute.PUT(r, ctx(id))).then(json);
  const list = (leadId: number) => req("GET", `/api/leads/${leadId}/site-visit-reports`).then((r) => leadRoute.GET(r, ctx(leadId))).then(json);

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    await db.query(STUBS);
    const sql = fs.readFileSync(path.resolve(__dirname, "../../../../../scripts/migrations/2026-12-07_site_visit_insights.sql"), "utf8");
    await db.query(sql);
    await db.query(sql); // idempotent
    const enquirySql = fs.readFileSync(path.resolve(__dirname, "../../../../../scripts/migrations/2026-12-08_site_visit_enquiry_details.sql"), "utf8");
    await db.query(enquirySql);
    await db.query(enquirySql); // idempotent
    leadRoute = await import("../../leads/[id]/site-visit-reports/route");
    oneRoute = await import("../[id]/route");
    optRoute = await import("../options/route");
    lib = await import("@/lib/siteVisitInsights");
  }, 60_000);
  afterAll(async () => { if (db) { await cleanup(db); await db.end(); } });
  beforeEach(async () => { ids = await seed(db); outbox.length = 0; queueCalls.length = 0; });

  it("1. one flat: submit writes report, flat, financials, timeline, deal-stage event and legacy lead columns", async () => {
    await as("sam");
    const r = await create(ids.lead, base());
    expect(r.status).toBe(201);
    expect(r.body.data.status).toBe("submitted");
    expect(r.body.data.report.flats).toHaveLength(1);
    expect(r.body.data.financialsVisible).toBe(true);
    expect(r.body.data.report.financials.cibilScore).toBe(760);
    const lead = (await db.query(`SELECT * FROM walkin_enquiries WHERE id = $1`, [ids.lead])).rows[0];
    expect(lead.sales_form_submitted_at).not.toBeNull();
    expect(lead.property_type).toBe("2 BHK");
    expect(lead.sales_budget).toBe("80 LAKH");
    expect(lead.lead_interest_status).toBe("Interested");
    const fu = (await db.query(`SELECT message FROM follow_ups WHERE lead_id = $1`, [ids.lead])).rows;
    expect(fu).toHaveLength(1);
    expect(fu[0].message).toContain("Site Visit & Customer Insights submitted");
    // The lead tables parse these legacy "• Label: value" lines out of the latest
    // note; Budget was always on the old Sales Form note too.
    expect(lib.isSalesFormNote(fu[0].message)).toBe(true);
    expect(fu[0].message).toMatch(/• Property Type: 2 BHK/);
    expect(fu[0].message).toMatch(/• Budget: 80 LAKH/);
    expect(fu[0].message).toMatch(/• Lead Status: Interested/);
    // The timeline is read by roles without financial access: no quoted price,
    // customer offer, income, CIBIL or bank in it.
    expect(fu[0].message).not.toMatch(/85|78|90|760|hdfc|salaried/i);
    expect(outbox.map((e) => e.event_type)).toEqual(["sales_form_submitted"]);
  });

  it("2+4. multiple flats keep their own pricing; price history is per flat", async () => {
    await as("sam");
    const r = await create(ids.lead, base({
      flats: [
        { ...lib.emptyFlat(), inventoryUnitId: ids.u1, wing: "A", flatNo: "501", configuration: "2bhk", quotedPrice: { amount: 85, unit: "lakh" }, customerOffer: { amount: 78, unit: "lakh" } },
        { ...lib.emptyFlat(), inventoryUnitId: ids.u2, wing: "B", flatNo: "702", configuration: "3bhk", quotedPrice: { amount: 1.2, unit: "crore" }, customerOffer: { amount: 1.1, unit: "crore" }, offeredUnitId: ids.u2 },
      ],
    }));
    expect(r.status).toBe(201);
    const flats = r.body.data.report.flats;
    expect(flats.map((f: any) => [f.flatNo, f.quotedPrice.amount, f.quotedPrice.unit, f.customerOffer.amount])).toEqual([
      ["501", 85, "lakh", 78], ["702", 1.2, "crore", 1.1],
    ]);
    const h = r.body.data.priceHistory.filter((x: any) => x.field === "quoted_price");
    expect(h.map((x: any) => [x.flatLabel, x.new.amount])).toEqual([["A-501", 85], ["B-702", 1.2]]);
  });

  it("3. multiple visits for one lead are separate reports; visit count is suggested", async () => {
    await as("sam");
    await create(ids.lead, base({ visitDate: "2026-12-01" }));
    await create(ids.lead, base({ visitDate: "2026-12-07", projectVisitCount: 2 }));
    const g = await list(ids.lead);
    expect(g.body.data.reports.map((x: any) => x.report.visitDate)).toEqual(["2026-12-07", "2026-12-01"]);
    expect(g.body.data.suggestedVisitCount).toBe(3);
  });

  it("5+6. checkboxes allow many, No Preference is exclusive, radios accept one known value", async () => {
    await as("sam");
    const ok = await create(ids.lead, base({ directionVastu: ["north", "east"], objections: ["price", "loan", "floor"] }));
    expect(ok.body.data.report.directionVastu).toEqual(["north", "east"]);
    expect(ok.body.data.report.objections).toEqual(["price", "loan", "floor"]);
    const bad = await create(ids.lead, base({ directionVastu: ["north", "no_preference"] }));
    expect(bad.status).toBe(400);
    expect(bad.body.errors.directionVastu).toBeDefined();
    const radio = await create(ids.lead, base({ smAssessment: ["interested", "neutral"] }));
    expect(radio.status).toBe(400);
    const unknown = await create(ids.lead, base({ registrationPlan: "tomorrow" }));
    expect(unknown.status).toBe(400);
  });

  it("7. conditional next visit: date required only when Yes; Yes schedules a site visit; No drops the date", async () => {
    await as("sam");
    expect((await create(ids.lead, base({ nextVisitPlanned: true }))).status).toBe(400);
    const no = await create(ids.lead, base({ nextVisitPlanned: false, nextVisitAt: "2026-12-20T05:30:00.000Z" }));
    expect(no.body.data.report.nextVisitAt).toBeNull();
    expect((await db.query(`SELECT count(*)::int n FROM site_visits WHERE lead_id = $1`, [ids.lead])).rows[0].n).toBe(0);
    const yes = await create(ids.lead, base({ nextVisitPlanned: true, nextVisitAt: "2026-12-20T05:30:00.000Z", nextVisitPlannedBy: "customer" }));
    expect(yes.status).toBe(201);
    const sv = (await db.query(`SELECT status, visit_date FROM site_visits WHERE lead_id = $1`, [ids.lead])).rows;
    expect(sv).toHaveLength(1);
    expect(sv[0].status).toBe("scheduled");
    expect((await db.query(`SELECT status FROM walkin_enquiries WHERE id = $1`, [ids.lead])).rows[0].status).toBe("Visit Scheduled");
    expect(outbox.map((e) => e.event_type)).toContain("site_visit_scheduled_via_salesform");
  });

  it("8. optional fields left empty: only flat + assessment + next action are needed to submit", async () => {
    await as("sam");
    const minimal = { ...lib.emptyReport(), visitDate: "2026-12-07", flats: [{ ...lib.emptyFlat(), configuration: "1bhk" }], smAssessment: "neutral", nextAction: "follow_up" };
    const r = await create(ids.lead, minimal);
    expect(r.status).toBe(201);
    // Neutral has no legacy value: the lead's interest status is left alone.
    expect((await db.query(`SELECT lead_interest_status FROM walkin_enquiries WHERE id = $1`, [ids.lead])).rows[0].lead_interest_status).toBeNull();
    const empty = await create(ids.lead, { ...lib.emptyReport(), visitDate: "2026-12-07" });
    expect(empty.status).toBe(400);
    expect(Object.keys(empty.body.errors).sort()).toEqual(["flats", "nextAction", "smAssessment"]);
  });

  it("9. Save Draft resumes the same draft; drafts are private; submitting the draft finalises it", async () => {
    await as("sam");
    const d1 = await create(ids.lead, { ...lib.emptyReport(), visitDate: "2026-12-07", decisionMakerName: "Father" }, "draft");
    expect(d1.status).toBe(201);
    const d2 = await create(ids.lead, { ...lib.emptyReport(), visitDate: "2026-12-07", decisionMakerName: "Mother" }, "draft");
    expect(d2.body.data.id).toBe(d1.body.data.id);
    expect(outbox).toHaveLength(0);
    expect((await db.query(`SELECT count(*)::int n FROM follow_ups WHERE lead_id = $1`, [ids.lead])).rows[0].n).toBe(0);
    await as("admin");
    expect((await list(ids.lead)).body.data.reports).toHaveLength(0); // someone else's draft
    await as("sam");
    const sub = await update(d1.body.data.id, base({ decisionMakerName: "Mother" }), "submit", d2.body.data.updatedAt);
    expect(sub.status).toBe(200);
    expect(sub.body.data.status).toBe("submitted");
    expect(outbox.map((e) => e.event_type)).toEqual(["sales_form_submitted"]);
  });

  it("10. update keeps flats by id, audits price changes old→new, and refuses stale or back-to-draft edits", async () => {
    await as("sam");
    const c = (await create(ids.lead, base())).body.data;
    const edited = { ...c.report, flats: [{ ...c.report.flats[0], quotedPrice: { amount: 82, unit: "lakh" } }] };
    const u = await update(c.id, edited, "submit", c.updatedAt);
    expect(u.status).toBe(200);
    expect(u.body.data.report.flats[0].id).toBe(c.report.flats[0].id);
    const changes = u.body.data.priceHistory.filter((h: any) => h.field === "quoted_price");
    expect(changes.map((h: any) => [h.old.amount, h.new.amount])).toEqual([[null, 85], [85, 82]]);
    expect((await update(c.id, edited, "submit", c.updatedAt)).status).toBe(409);        // stale
    expect((await update(c.id, edited, "draft", u.body.data.updatedAt)).status).toBe(409); // back to draft
    // A second submit does not re-fire the deal-stage event.
    expect(outbox.filter((e) => e.event_type === "sales_form_submitted")).toHaveLength(1);
  });

  it("11+12. enquiry source and preferred location are read from the lead, not stored", async () => {
    await as("sam");
    const g = await list(ids.lead);
    expect(g.body.data.lead.enquirySource).toBe("Walk-in");
    expect(g.body.data.lead.preferredLocation).toBe("Baner");
    const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'site_visit_reports'`)).rows.map((x) => x.column_name);
    expect(cols).not.toContain("enquiry_source");
    expect(cols).not.toContain("preferred_location");
  });

  it("13. unauthorized: signed out 401, wrong role 403, another manager's lead 404", async () => {
    await as(null);
    expect((await list(ids.lead)).status).toBe(401);
    await as("sona");
    expect((await list(ids.lead)).status).toBe(403);
    await as("omar");
    expect((await list(ids.lead)).status).toBe(404);
    expect((await create(ids.lead, base())).status).toBe(404);
    await as("sam");
    const c = (await create(ids.lead, base())).body.data;
    await as("omar");
    expect((await update(c.id, c.report)).status).toBe(404);
  });

  it("14. cross-tenant: another org's admin cannot read or write; another org's flat is rejected", async () => {
    await as("sam");
    const c = (await create(ids.lead, base())).body.data;
    await as("adminB");
    expect((await list(ids.lead)).status).toBe(404);
    expect((await create(ids.lead, base({ projectId: null, flats: [{ ...lib.emptyFlat(), configuration: "2bhk" }] }))).status).toBe(404);
    expect((await update(c.id, c.report)).status).toBe(404);
    const del = await oneRoute.DELETE(await req("DELETE", `/api/site-visit-reports/${c.id}`), ctx(c.id));
    expect(del.status).toBe(404);
    await as("sam");
    const foreign = await create(ids.lead, base({ flats: [{ ...lib.emptyFlat(), inventoryUnitId: ids.uB, configuration: "2bhk" }] }));
    expect(foreign.status).toBe(400);
    // Options are org-scoped.
    const opt = await json(await optRoute.GET());
    expect(opt.body.data.units.map((u: any) => u.id).sort()).toEqual([ids.u1, ids.u2].sort());
  });

  it("15. history is preserved: submitted reports cannot be deleted; removing a flat is audited; lost leads are read-only", async () => {
    await as("sam");
    const two = base({ flats: [
      { ...lib.emptyFlat(), wing: "A", flatNo: "501", configuration: "2bhk", quotedPrice: { amount: 85, unit: "lakh" } },
      { ...lib.emptyFlat(), wing: "B", flatNo: "702", configuration: "3bhk", quotedPrice: { amount: 1.2, unit: "crore" } },
    ] });
    const c = (await create(ids.lead, two)).body.data;
    const del = await oneRoute.DELETE(await req("DELETE", `/api/site-visit-reports/${c.id}`), ctx(c.id));
    expect(del.status).toBe(409);
    const u = await update(c.id, { ...c.report, flats: [c.report.flats[0]] }, "submit", c.updatedAt);
    const removed = u.body.data.priceHistory.find((h: any) => h.flatLabel === "B-702" && h.new.amount === null);
    expect(removed?.old.amount).toBe(1.2);
    await expect(db.query(`UPDATE site_visit_price_history SET new_amount = 1 WHERE report_id = $1`, [c.id])).rejects.toThrow(/append-only/);
    expect((await create(ids.lost, base())).status).toBe(403);
  });

  it("16. financial profile: receptionist owner can file a report but never sees or writes financials", async () => {
    await as("rita");
    const r = await create(ids.ritaLead, base());
    expect(r.status).toBe(201);
    expect(r.body.data.financialsVisible).toBe(false);
    expect(r.body.data.report.financials.cibilScore).toBeNull();
    expect((await db.query(`SELECT count(*)::int n FROM site_visit_financials WHERE report_id = $1`, [r.body.data.id])).rows[0].n).toBe(0);
    await as("sam"); // the lead's owner sees the (empty) profile and can fill it
    const g = await list(ids.ritaLead);
    expect(g.body.data.reports[0].financialsVisible).toBe(true);
    await as("admin");
    const c = (await create(ids.lead, base())).body.data;
    expect(c.financialsVisible).toBe(true);
  });

  it("walk-in queue advances once, on the lead's first visit report only", async () => {
    await as("sam");
    await create(ids.queued, base());
    await create(ids.queued, base());
    expect(queueCalls).toEqual([U.sam]);
  });

  it("Busy → Available: the first report frees the manager under the real Busy SQL; later edits never move the timestamp", async () => {
    await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS sales_form_exception boolean DEFAULT false`);
    // The predicate from /api/users/sales-manager (and site-head), verbatim.
    const availability = async () => (await db.query(
      `SELECT CASE
                WHEN u.sales_form_exception = true THEN 'available'
                WHEN EXISTS (
                  SELECT 1 FROM walkin_enquiries w
                   WHERE w.assigned_to_user_id = u.id
                     AND w.organization_id      = $1
                     AND w.receptionist_submitted   = true
                     AND w.sales_form_submitted_at  IS NULL
                     AND w.is_lost_lead             = false
                     AND w.status NOT IN ('Closing', 'Closed', 'Pending Assignment')
                ) THEN 'busy'
                ELSE 'available'
              END AS a
         FROM users u WHERE u.id = $2`, [ORG_A, U.sam])).rows[0].a;
    expect(await availability()).toBe("busy"); // the receptionist-submitted "Queued" lead
    // The exception still overrides.
    await db.query(`UPDATE users SET sales_form_exception = true WHERE id = $1`, [U.sam]);
    expect(await availability()).toBe("available");
    await db.query(`UPDATE users SET sales_form_exception = false WHERE id = $1`, [U.sam]);
    // A draft does not free the manager.
    await as("sam");
    const d = (await create(ids.queued, base({ smAssessment: null }), "draft")).body.data;
    expect(await availability()).toBe("busy");
    expect(queueCalls).toEqual([]);
    // Submitting does, exactly once, and asks the queue for the next lead.
    const s = (await update(d.id, base(), "submit", d.updatedAt)).body.data;
    expect(await availability()).toBe("available");
    expect(queueCalls).toEqual([U.sam]);
    const t1 = (await db.query(`SELECT sales_form_submitted_at t FROM walkin_enquiries WHERE id = $1`, [ids.queued])).rows[0].t;
    await update(s.id, { ...s.report, smComments: "edited later" }, "submit", s.updatedAt);
    await create(ids.queued, base({ visitDate: "2026-12-08" }));
    const t2 = (await db.query(`SELECT sales_form_submitted_at t FROM walkin_enquiries WHERE id = $1`, [ids.queued])).rows[0].t;
    expect(t2.toISOString()).toBe(t1.toISOString());
    expect(queueCalls).toEqual([U.sam]);
  });

  // ── Reliability fixes (2026-12-08, audit F3–F8 + Section 6) ───────────────
  const leadStatus = async (id: number) => (await db.query(`SELECT status FROM walkin_enquiries WHERE id = $1`, [id])).rows[0].status;
  const rowCount = async (sql: string, p: unknown[]) => (await db.query(sql, p)).rows[0].n as number;

  it("F3: flats must be live units of the selected project; the supervisor an active sales role; references already held are grandfathered", async () => {
    await as("sam");
    const proj2 = (await db.query(`INSERT INTO inventory_projects (name, organization_id) VALUES ('Harbour', $1) RETURNING id`, [ORG_A])).rows[0].id;
    const elsewhere = (await db.query(`INSERT INTO inventory_units (project_id, project_name, tower, wing, flat_no, unit_type, floor, status, organization_id)
      VALUES ($1,'Harbour','T1','C','301','2 BHK',3,'available',$2) RETURNING id`, [proj2, ORG_A])).rows[0].id;
    const flat0 = base().flats[0];
    const wrongShown = await create(ids.lead, base({ flats: [{ ...flat0, inventoryUnitId: elsewhere }] }));
    expect(wrongShown.status).toBe(400);
    expect(wrongShown.body.errors["flats.0.flatNo"]).toMatch(/selected project/);
    expect((await create(ids.lead, base({ flats: [{ ...flat0, offeredUnitId: elsewhere }] }))).status).toBe(400);
    await db.query(`UPDATE inventory_units SET deleted_at = NOW() WHERE id = $1`, [ids.u2]);
    const deletedUnit = await create(ids.lead, base({ flats: [{ ...flat0, inventoryUnitId: ids.u2 }] }));
    expect(deletedUnit.body.errors["flats.0.flatNo"]).toMatch(/deleted|inventory/);
    await db.query(`UPDATE inventory_projects SET deleted_at = NOW() WHERE id = $1`, [proj2]);
    expect((await create(ids.lead, base({ projectId: proj2, flats: [{ ...lib.emptyFlat(), configuration: "2bhk" }] }))).body.errors.projectId).toBeDefined();
    expect((await create(ids.lead, base({ supervisorUserId: U.rita }))).body.errors.supervisorUserId).toBeDefined(); // a receptionist
    await db.query(`UPDATE users SET is_active = false WHERE id = $1`, [U.omar]);
    expect((await create(ids.lead, base({ supervisorUserId: U.omar }))).body.errors.supervisorUserId).toBeDefined(); // inactive
    await db.query(`UPDATE users SET is_active = true WHERE id = $1`, [U.omar]);
    expect(await rowCount(`SELECT count(*)::int n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).toBe(0);
    const ok = (await create(ids.lead, base({ supervisorUserId: U.omar }))).body.data;
    expect(ok.status).toBe("submitted");
    // The unit is deleted and the supervisor leaves after the visit: the report stays editable.
    await db.query(`UPDATE inventory_units SET deleted_at = NOW() WHERE id = $1`, [ids.u1]);
    await db.query(`UPDATE users SET is_active = false WHERE id = $1`, [U.omar]);
    const edited = await update(ok.id, { ...ok.report, smComments: "added later" }, "submit", ok.updatedAt);
    expect(edited.status).toBe(200);
    expect(edited.body.data.report.supervisorUserId).toBe(U.omar);
  });

  it("F4: Closed and Closing leads, in any casing, are read-only like Lost ones", async () => {
    await as("sam");
    for (const st of ["Closed", "CLOSING", " closed "]) {
      await db.query(`UPDATE walkin_enquiries SET status = $2 WHERE id = $1`, [ids.lead, st]);
      const r = await create(ids.lead, base());
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("LEAD_LOCKED");
      const g = (await list(ids.lead)).body.data;
      expect(g.lead.locked).toBe(true);
      expect(g.permissions.canCreate).toBe(false);
    }
    expect(await rowCount(`SELECT count(*)::int n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).toBe(0);
  });

  it("F6: scheduled visits carry the legacy role label, not the raw session role", async () => {
    await as("sam");
    await create(ids.lead, base({ nextVisitPlanned: true, nextVisitAt: "2026-12-20T05:30:00.000Z" }));
    expect((await db.query(`SELECT role FROM site_visits WHERE lead_id = $1`, [ids.lead])).rows[0].role).toBe("Sales Manager");
    await as("admin");
    await create(ids.omarLead, base({ nextVisitPlanned: true, nextVisitAt: "2026-12-21T05:30:00.000Z" }));
    expect((await db.query(`SELECT role FROM site_visits WHERE lead_id = $1`, [ids.omarLead])).rows[0].role).toBe("Admin");
  });

  it("F7: un-planning reverts 'Visit Scheduled' only when no visit is still scheduled", async () => {
    await as("sam");
    const plan = (r: any, at: string | null) => ({ ...r, nextVisitPlanned: at != null, nextVisitAt: at });
    let d = (await create(ids.lead, base({ nextVisitPlanned: true, nextVisitAt: "2026-12-20T05:30:00.000Z" }))).body.data;
    expect(await leadStatus(ids.lead)).toBe("Visit Scheduled");
    d = (await update(d.id, plan(d.report, null), "submit", d.updatedAt)).body.data;
    expect(await leadStatus(ids.lead)).toBe("Assigned");
    // A completed visit exists → "Site Visit Done".
    await db.query(`INSERT INTO site_visits (lead_id, visit_date, created_by, role, status, organization_id)
      VALUES ($1, '2026-12-01T05:30:00Z', 'Cal', 'Sales Manager', 'completed', $2)`, [ids.lead, ORG_A]);
    d = (await update(d.id, plan(d.report, "2026-12-22T05:30:00.000Z"), "submit", d.updatedAt)).body.data;
    expect(await leadStatus(ids.lead)).toBe("Visit Scheduled");
    d = (await update(d.id, plan(d.report, null), "submit", d.updatedAt)).body.data;
    expect(await leadStatus(ids.lead)).toBe("Site Visit Done");
    // Another visit is still scheduled (from the calendar) → status kept.
    d = (await update(d.id, plan(d.report, "2026-12-23T05:30:00.000Z"), "submit", d.updatedAt)).body.data;
    await db.query(`INSERT INTO site_visits (lead_id, visit_date, created_by, role, status, organization_id)
      VALUES ($1, '2026-12-28T05:30:00Z', 'Cal', 'Sales Manager', 'scheduled', $2)`, [ids.lead, ORG_A]);
    await update(d.id, plan(d.report, null), "submit", d.updatedAt);
    expect(await leadStatus(ids.lead)).toBe("Visit Scheduled");
  });

  it("F8: a next visit clashing with a live visit at the same time is refused with nothing written; concurrent submits cannot both book it", async () => {
    await as("sam");
    const at = "2026-12-20T05:30:00.000Z";
    await db.query(`INSERT INTO site_visits (lead_id, visit_date, created_by, role, status, organization_id)
      VALUES ($1, $2, 'Cal', 'Sales Manager', 'scheduled', $3)`, [ids.lead, at, ORG_A]);
    const r = await create(ids.lead, base({ nextVisitPlanned: true, nextVisitAt: at }));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("VISIT_CLASH");
    expect(r.body.errors.nextVisitAt).toBeDefined();
    expect(await rowCount(`SELECT count(*)::int n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).toBe(0);
    expect(await rowCount(`SELECT count(*)::int n FROM follow_ups WHERE lead_id = $1`, [ids.lead])).toBe(0);
    expect(await leadStatus(ids.lead)).toBe("Assigned");
    expect((await create(ids.lead, base({ nextVisitPlanned: true, nextVisitAt: "2026-12-20T06:30:00.000Z" }))).status).toBe(201);
    // Two different reports racing for the same free slot on one lead: exactly one wins.
    await as("omar");
    const [x, y] = await Promise.all([
      create(ids.omarLead, base({ visitDate: "2026-12-05", smAssessment: "interested", nextVisitPlanned: true, nextVisitAt: "2026-12-26T05:30:00.000Z" })),
      create(ids.omarLead, base({ visitDate: "2026-12-04", smAssessment: "neutral", nextVisitPlanned: true, nextVisitAt: "2026-12-26T05:30:00.000Z" })),
    ]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    expect(await rowCount(`SELECT count(*)::int n FROM site_visits WHERE lead_id = $1 AND visit_date = $2 AND status <> 'cancelled'`,
      [ids.omarLead, "2026-12-26T05:30:00.000Z"])).toBe(1);
  });

  it("Section 6 is withheld from receptionists — not in the API response, not in the timeline note — and kept for everyone else", async () => {
    await as("sam");
    const c = (await create(ids.ritaLead, base({ smComments: "internal: price-sensitive buyer", objections: ["price", "loan"], supervisorUserId: U.admin }))).body.data;
    await as("rita");
    const g = (await list(ids.ritaLead)).body;
    const seen = g.data.reports.find((x: any) => x.id === c.id);
    expect(seen.internalVisible).toBe(false);
    expect(seen.report).toMatchObject({ smAssessment: null, nextAction: null, objections: [], objectionOther: "", smComments: "", supervisorUserId: null });
    expect(seen.supervisorName).toBeNull();
    expect(JSON.stringify(g)).not.toMatch(/price-sensitive|Asha Admin|negotiation/);
    const note = (await db.query(`SELECT message FROM follow_ups WHERE lead_id = $1`, [ids.ritaLead])).rows[0].message;
    expect(note).not.toMatch(/Assessment|Next action|price-sensitive|negotiation/i);
    expect(note).toMatch(/• Lead Status: Interested/); // the legacy line every role always saw
    await as("admin");
    const a = (await list(ids.ritaLead)).body.data.reports.find((x: any) => x.id === c.id);
    expect(a.internalVisible).toBe(true);
    expect(a.report.smComments).toBe("internal: price-sensitive buyer");
    expect(a.supervisorName).toBe("Asha Admin");
    // A receptionist's own report echoes back what she entered.
    await as("rita");
    const own = (await create(ids.ritaLead, base({ visitDate: "2026-12-08", smComments: "my own note" }))).body.data;
    expect(own.internalVisible).toBe(true);
    expect(own.report.smComments).toBe("my own note");
  });

  // ── Form replacement (2026-12-08) ─────────────────────────────────────────
  it("purchase intent: Use Type / Planning / Loan Planned land on the report and the legacy columns with the old exact strings", async () => {
    await as("sam");
    await db.query(`UPDATE walkin_enquiries SET sales_remark = 'customer wants east facing', loan_planned_confirmed = 'Yes' WHERE id = $1`, [ids.lead]);
    const r = await create(ids.lead, base({ useType: "self_use", planningPurchase: "within_3_months", loanPlanned: "not_decided", smComments: "internal: push for booking" }));
    expect(r.status).toBe(201);
    expect(r.body.data.report).toMatchObject({ useType: "self_use", planningPurchase: "within_3_months", loanPlanned: "not_decided" });
    const lead = (await db.query(`SELECT use_type, planning_purchase, loan_planned_confirmed, sales_remark FROM walkin_enquiries WHERE id = $1`, [ids.lead])).rows[0];
    expect(lead).toEqual({ use_type: "Self-use", planning_purchase: "Within 3 months", loan_planned_confirmed: "Not Sure",
      // sales_remark keeps its meaning: internal SM comments never overwrite it.
      sales_remark: "customer wants east facing" });
    const fu = (await db.query(`SELECT message FROM follow_ups WHERE lead_id = $1`, [ids.lead])).rows[0].message;
    expect(fu).toMatch(/• Use Type: Self-use/);
    expect(fu).toMatch(/• Planning to Purchase: Within 3 months/);
    expect(fu).toMatch(/• Loan Planned: Not Sure/);
    expect(fu).not.toMatch(/push for booking/);
    // Not Disclosed has no legacy value: the lead keeps what it had.
    const r2 = await create(ids.lead, base({ visitDate: "2026-12-08", loanPlanned: "not_disclosed" }));
    expect(r2.status).toBe(201);
    expect((await db.query(`SELECT loan_planned_confirmed FROM walkin_enquiries WHERE id = $1`, [ids.lead])).rows[0].loan_planned_confirmed).toBe("Not Sure");
    expect((await create(ids.lead, base({ useType: "Self Use" }))).status).toBe(400); // only known keys
  });

  it("double-click Submit: concurrent identical submits give one report, one note, one deal-stage event", async () => {
    await as("sam");
    const [a, b] = await Promise.all([create(ids.lead, base()), create(ids.lead, base())]);
    expect([a.status, b.status].every((s) => s === 201)).toBe(true);
    expect(a.body.data.id).toBe(b.body.data.id);
    expect((await db.query(`SELECT count(*)::int n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).rows[0].n).toBe(1);
    expect((await db.query(`SELECT count(*)::int n FROM follow_ups WHERE lead_id = $1`, [ids.lead])).rows[0].n).toBe(1);
    expect(outbox.filter((e) => e.event_type === "sales_form_submitted")).toHaveLength(1);
    // A genuinely different report the same day is kept, but the lead still has one Contacted event.
    const other = await create(ids.lead, base({ smAssessment: "neutral" }));
    expect(other.body.data.id).not.toBe(a.body.data.id);
    expect(outbox.filter((e) => e.event_type === "sales_form_submitted")).toHaveLength(1);
    expect((outbox[0] as any).event_key).toBe(`sales_form_submitted:site_visit_reports_lead:${ids.lead}`);
  });

  it("a direct Submit while a draft is open finalises that draft instead of leaving it behind", async () => {
    await as("sam");
    const d = (await create(ids.lead, base({ smAssessment: null }), "draft")).body.data;
    const s = await create(ids.lead, base());
    expect(s.status).toBe(201);
    expect(s.body.data.id).toBe(d.id);
    expect((await db.query(`SELECT status FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).rows).toEqual([{ status: "submitted" }]);
  });

  it("un-planning the next visit cancels the scheduled site visit; planning again schedules a fresh one", async () => {
    await as("sam");
    const c = (await create(ids.lead, base({ nextVisitPlanned: true, nextVisitAt: "2026-12-20T05:30:00.000Z" }))).body.data;
    const u1 = (await update(c.id, { ...c.report, nextVisitPlanned: false, nextVisitAt: null }, "submit", c.updatedAt)).body.data;
    let sv = (await db.query(`SELECT status FROM site_visits WHERE lead_id = $1 ORDER BY id`, [ids.lead])).rows;
    expect(sv).toEqual([{ status: "cancelled" }]);
    await update(c.id, { ...u1.report, nextVisitPlanned: true, nextVisitAt: "2026-12-22T05:30:00.000Z" }, "submit", u1.updatedAt);
    sv = (await db.query(`SELECT status FROM site_visits WHERE lead_id = $1 ORDER BY id`, [ids.lead])).rows;
    expect(sv).toEqual([{ status: "cancelled" }, { status: "scheduled" }]);
    // A completed visit is never touched.
    await db.query(`UPDATE site_visits SET status = 'completed' WHERE lead_id = $1 AND status = 'scheduled'`, [ids.lead]);
    const cur = (await list(ids.lead)).body.data.reports[0];
    await update(c.id, { ...cur.report, nextVisitPlanned: false, nextVisitAt: null }, "submit", cur.updatedAt);
    sv = (await db.query(`SELECT status FROM site_visits WHERE lead_id = $1 ORDER BY id`, [ids.lead])).rows;
    expect(sv).toEqual([{ status: "cancelled" }, { status: "completed" }]);
  });

  it("database rejects a report filed under another organization's lead", async () => {
    await expect(db.query(
      `INSERT INTO site_visit_reports (organization_id, lead_id, created_by_name) VALUES ($1, $2, 'x')`, [ORG_A, ids.leadB],
    )).rejects.toThrow(/organization mismatch/);
  });

  // ── Pre-merge security audit (2026-12-07) ─────────────────────────────────
  const counts = async () => (await db.query(
    `SELECT (SELECT count(*) FROM follow_ups WHERE organization_id = ANY($1::uuid[]))::int fu,
            (SELECT count(*) FROM site_visits WHERE organization_id = ANY($1::uuid[]))::int sv,
            (SELECT count(*) FROM site_visit_reports WHERE organization_id = ANY($1::uuid[]))::int svr`, [[ORG_A, ORG_B]])).rows[0];
  const legacy = async (body: unknown) => {
    const route = await import("../../sales-form-submit/route");
    const res = await route.POST();
    return { status: res.status, body: await res.json(), deprecation: res.headers.get("Deprecation") };
  };
  const legacyBody = (leadId: number, extra: Record<string, unknown> = {}) => ({
    leadId, formFields: { propertyType: "2 BHK", budget: "80 LAKH", leadStatus: "Interested" }, ...extra,
  });

  it("retired /api/sales-form-submit answers 410 Gone for every caller and writes nothing", async () => {
    const c = await (async () => { await as("sam"); return (await create(ids.lead, base())).body.data; })();
    const before = await counts();
    const leadBefore = (await db.query(`SELECT property_type, sales_budget, sales_form_submitted_at, status FROM walkin_enquiries WHERE id = $1`, [ids.lead])).rows[0];
    for (const who of [null, "sona", "omar", "rita", "adminB", "sam", "admin"] as const) {
      await as(who as any);
      const r = await legacy(legacyBody(ids.lead, { organization_id: ORG_A, salesManagerName: "Spoofed Boss" }));
      expect(r.status).toBe(410);
      expect(r.body.code).toBe("GONE");
      expect(r.deprecation).toBe("true");
    }
    expect(await counts()).toEqual(before);
    const leadAfter = (await db.query(`SELECT property_type, sales_budget, sales_form_submitted_at, status FROM walkin_enquiries WHERE id = $1`, [ids.lead])).rows[0];
    expect(leadAfter).toEqual(leadBefore);
    const row = (await db.query(`SELECT status, updated_at FROM site_visit_reports WHERE id = $1`, [c.id])).rows[0];
    expect(row.status).toBe("submitted");
    expect(new Date(row.updated_at).toISOString()).toBe(new Date(c.updatedAt).toISOString());
  });

  it("submitted reports cannot be reopened through any route: PUT draft 409, DELETE 409, POST draft makes a new report", async () => {
    await as("sam");
    const c = (await create(ids.lead, base())).body.data;
    expect((await update(c.id, c.report, "draft", c.updatedAt)).status).toBe(409);
    const del = await oneRoute.DELETE(await req("DELETE", `/api/site-visit-reports/${c.id}`), ctx(c.id));
    expect(del.status).toBe(409);
    // Smuggling the submitted report's id into a POST body does not target it.
    const smuggle = (report: unknown) => req("POST", `/api/leads/${ids.lead}/site-visit-reports`, { report, action: "draft", reportId: c.id, id: c.id })
      .then((r) => leadRoute.POST(r, ctx(ids.lead))).then(json);
    const before = (await db.query(`SELECT count(*)::int n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).rows[0].n;
    // With its flat ids: rejected outright, nothing written (the transaction rolls back).
    expect((await smuggle({ ...c.report, id: c.id })).status).toBe(400);
    expect((await db.query(`SELECT count(*)::int n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).rows[0].n).toBe(before);
    // Without them: a brand-new draft, never the submitted report.
    const d = await smuggle({ ...c.report, id: c.id, flats: c.report.flats.map((f: any) => ({ ...f, id: undefined })) });
    expect(d.status).toBe(201);
    expect(d.body.data.id).not.toBe(c.id);
    expect(d.body.data.status).toBe("draft");
    expect((await db.query(`SELECT status FROM site_visit_reports WHERE id = $1`, [c.id])).rows[0].status).toBe("submitted");
    await as("admin"); // org-wide may edit content, but still not back to draft
    expect((await update(c.id, c.report, "draft", c.updatedAt)).status).toBe(409);
  });

  it("browser-supplied organization and author fields are ignored", async () => {
    await as("sam");
    const body = { report: { ...base(), organizationId: ORG_B, organization_id: ORG_B, createdById: U.admin, createdByName: "Asha Admin" },
      action: "submit", organizationId: ORG_B, organization_id: ORG_B, createdById: U.admin, userId: U.admin, role: "admin" };
    const r = await req("POST", `/api/leads/${ids.lead}/site-visit-reports`, body).then((x) => leadRoute.POST(x, ctx(ids.lead))).then(json);
    expect(r.status).toBe(201);
    const row = (await db.query(`SELECT organization_id, created_by_id, created_by_name FROM site_visit_reports WHERE id = $1`, [r.body.data.id])).rows[0];
    expect(row).toEqual({ organization_id: ORG_A, created_by_id: U.sam, created_by_name: "Sam Sales" });
    // And an org-B lead named in an org-A session is still invisible.
    expect((await create(ids.leadB, base(), "submit")).status).toBe(404);
  });

  it("financials: a receptionist on the lead sees reports but never another author's financial profile", async () => {
    await as("sam");
    const c = (await create(ids.ritaLead, base())).body.data;
    expect(c.report.financials.cibilScore).toBe(760);
    await as("rita");
    const g = await list(ids.ritaLead);
    expect(g.status).toBe(200);
    const seen = g.body.data.reports.find((x: any) => x.id === c.id);
    expect(seen.financialsVisible).toBe(false);
    expect(seen.report.financials).toEqual(lib.emptyFinancials());
    expect(JSON.stringify(g.body)).not.toMatch(/760|hdfc|salaried/);
    // Submitted reports are editable by the author or org-wide roles only.
    expect((await update(c.id, c.report, "submit", c.updatedAt)).status).toBe(403);
    expect((await db.query(`SELECT cibil_score FROM site_visit_financials WHERE report_id = $1`, [c.id])).rows[0].cibil_score).toBe(760);
  });

  it("follow-up routes refuse notes that would be parsed as a visit report", async () => {
    await as("omar");
    const before = await counts();
    const forged = "🏢 Site Visit & Customer Insights submitted:\n• Budget: 1 LAKH\n• Lead Status: Not Interested";
    const legacyForged = "📝 Detailed Salesform Submitted:\n• Budget: 1 LAKH";
    const fRoute = await import("../../followups/route");
    for (const message of [forged, "  " + legacyForged]) {
      const r = await fRoute.POST(await req("POST", "/api/followups", { leadId: ids.omarLead, message }) as any);
      expect(r.status).toBe(400);
    }
    const lRoute = await import("../../leads/[id]/follow-ups/route");
    const r2 = await lRoute.POST(await req("POST", `/api/leads/${ids.omarLead}/follow-ups`, { leadId: ids.omarLead, message: forged }) as any);
    expect(r2.status).toBe(400);
    expect(await counts()).toEqual(before);
    // A note that merely mentions the heading is not a report note.
    expect(lib.isSalesFormNote("fyi: Detailed Salesform Submitted yesterday")).toBe(false);
    expect(lib.isSalesFormNote(legacyForged)).toBe(true);
  });

  it("deleting an author's user row keeps their reports and price history (name retained, id nulled); no other rewrite allowed", async () => {
    await as("omar");
    const c = (await create(ids.omarLead, base())).body.data;
    const hist = (await db.query(`SELECT count(*)::int n FROM site_visit_price_history WHERE report_id = $1`, [c.id])).rows[0].n;
    expect(hist).toBeGreaterThan(0);
    // Re-attributing a report to someone else is still refused…
    await expect(db.query(`UPDATE site_visit_reports SET created_by_id = $1 WHERE id = $2`, [U.sam, c.id])).rejects.toThrow(/immutable/);
    // …and price rows still cannot be edited.
    await expect(db.query(`UPDATE site_visit_price_history SET changed_by_id = NULL, new_amount = 1 WHERE report_id = $1`, [c.id])).rejects.toThrow(/append-only/);
    // But removing the employee works, and the record survives.
    await db.query(`DELETE FROM users WHERE id = $1`, [U.omar]);
    const r = (await db.query(`SELECT status, created_by_id, created_by_name FROM site_visit_reports WHERE id = $1`, [c.id])).rows[0];
    expect(r).toEqual({ status: "submitted", created_by_id: null, created_by_name: "Omar Other" });
    const h = (await db.query(`SELECT count(*)::int n, count(changed_by_id)::int ids, min(changed_by_name) nm FROM site_visit_price_history WHERE report_id = $1`, [c.id])).rows[0];
    expect(h).toEqual({ n: hist, ids: 0, nm: "Omar Other" });
  });

  // ── Walk-in enquiry details: shown in the form, corrected through the report ──
  describe("walk-in enquiry details", () => {
    const enq = async (leadId: number) => (await db.query(
      `SELECT name, phone, email, address, occupation, pin_code, city, budget, budget_unit, configuration, preferred_location,
              purpose, loan_planned, sales_budget, source, cp_phone FROM walkin_enquiries WHERE id = $1`, [leadId])).rows[0];
    const corrections = async (leadId: number) => (await db.query(
      `SELECT field, old_value, new_value, changed_by_id, changed_by_name, report_id, organization_id FROM lead_enquiry_corrections
        WHERE lead_id = $1 ORDER BY id`, [leadId])).rows;
    const leadCount = async () => Number((await db.query(`SELECT count(*) n FROM walkin_enquiries WHERE organization_id = $1`, [ORG_A])).rows[0].n);
    const withEnquiry = async (leadId: number) => {
      await db.query(
        `UPDATE walkin_enquiries SET phone = '9876543210', alt_phone = '9123456789', email = 'ravi@example.test', address = '12 MG Road',
           occupation = 'Salaried', pin_code = '411045', city = 'Pune', budget = '60 LAKH - 80 LAKH', configuration = '2 BHK',
           purpose = 'Personal use', loan_planned = 'Yes', source = 'Channel Partner', cp_name = 'Ravi Realty', cp_company = 'RR',
           cp_phone = '9000000000', enquiry_date = '2026-12-01 05:00:00', assigned_at = '2026-12-01T05:10:00Z',
           site_location_id = (SELECT id FROM site_locations WHERE organization_id = $2 LIMIT 1)
         WHERE id = $1`, [leadId, ORG_A]);
    };
    const B = (min: number | null, minU: string, max: number | null, maxU: string, notDisclosed = false) =>
      ({ notDisclosed, min: { amount: min, unit: minU }, max: { amount: max, unit: maxU } });
    const save = (leadId: number, report: unknown, enquiry: unknown, action = "submit") =>
      req("POST", `/api/leads/${leadId}/site-visit-reports`, { report, action, enquiry }).then((r) => leadRoute.POST(r, ctx(leadId))).then(json);
    const saveId = (id: number, report: unknown, enquiry: unknown, action = "submit") =>
      req("PUT", `/api/site-visit-reports/${id}`, { report, action, enquiry }).then((r) => oneRoute.PUT(r, ctx(id))).then(json);

    beforeEach(async () => {
      await db.query(`INSERT INTO site_locations (organization_id, name, display_name) VALUES ($1, 'baner', 'Baner Site Office')`, [ORG_A]);
      await db.query(`INSERT INTO lead_assignment_logs (lead_id, assigned_to, assigned_by, organization_id) VALUES ($1, 'Sam Sales', 'Rita Reception', $2)`, [ids.lead, ORG_A]);
      await withEnquiry(ids.lead);
    });

    it("E1: GET returns the lead's details, assignment context and phones masked by the phone-access rules", async () => {
      await as("sam");
      const { status, body } = await list(ids.lead);
      expect(status).toBe(200);
      const e = body.data.enquiry;
      expect(e.values).toMatchObject({ name: "Ravi", city: "Pune", occupation: "Salaried", configuration: "2 BHK", loanPlanned: "Yes",
        budget: B(60, "lakh", 80, "lakh") });
      expect(e.context).toMatchObject({ siteLocation: "Baner Site Office", assignedTo: "Sam Sales", assignedBy: "Rita Reception",
        enquiryDate: "2026-12-01", source: "Channel Partner", cpName: "Ravi Realty" });
      expect(e.context.mobile).toBe("9876543210");                // the owner sees their lead's phone
      expect(e.context.cpPhone).toBe("9000000000");               // default policy on + owner
      expect(e.canCorrect).toBe(true);
      expect(e.corrections).toEqual([]);

      // The same rules as every other lead view: with the org's CP-phone policy
      // off for Sales Managers, the CP phone is masked; the lead phone is not.
      await db.query(`CREATE TABLE IF NOT EXISTS phone_number_access_policies (organization_id uuid, scope text, role text, can_view_full_phone boolean)`);
      await db.query(`INSERT INTO phone_number_access_policies (organization_id, scope, role, can_view_full_phone) VALUES ($1, 'CP_LINKED_LEAD', 'sales_manager', false)`, [ORG_A]);
      try {
        const masked = (await list(ids.lead)).body.data.enquiry.context;
        expect(masked.cpPhone).not.toBe("9000000000");
        expect(masked.cpPhone).toContain("•");
        expect(masked.mobile).toBe("9876543210");
      } finally {
        await db.query(`DELETE FROM phone_number_access_policies WHERE organization_id = $1`, [ORG_A]);
      }
    });

    it("E2: submit applies corrections to the canonical lead, audits each field, snapshots before/after; no new lead", async () => {
      await as("sam");
      const before = await leadCount();
      const r = await save(ids.lead, base(), { corrections: {
        city: { from: "Pune", to: "Mumbai" },
        budget: { from: B(60, "lakh", 80, "lakh"), to: B(70, "lakh", 1, "crore") },
        occupation: { from: "Salaried", to: "Business owner" },
        email: { from: "ravi@example.test", to: "ravi@example.test" },   // unchanged → not a correction
      } });
      expect(r.status).toBe(201);
      const lead = await enq(ids.lead);
      expect(lead).toMatchObject({ city: "Mumbai", budget: "70 LAKH - 1 CRORE", occupation: "Business owner", email: "ravi@example.test",
        phone: "9876543210", source: "Channel Partner" });
      expect(lead.sales_budget).toBe("80 LAKH");                    // the report's own budget column is unaffected
      expect(await leadCount()).toBe(before);
      const audit = await corrections(ids.lead);
      expect(audit.map((a: any) => [a.field, a.old_value, a.new_value])).toEqual([
        ["city", "Pune", "Mumbai"], ["budget", "60 LAKH - 80 LAKH", "70 LAKH - 1 CRORE"], ["occupation", "Salaried", "Business owner"],
      ]);
      expect(audit.every((a: any) => a.changed_by_id === U.sam && a.changed_by_name === "Sam Sales" && a.report_id === r.body.data.id && a.organization_id === ORG_A)).toBe(true);
      const snap = r.body.data.enquirySnapshot;
      expect(snap).toMatchObject({ schemaVersion: 1, revision: 1, pending: false });
      expect(snap.original.city).toBe("Pune");
      expect(snap.corrections.city).toMatchObject({ from: "Pune", to: "Mumbai", by: "Sam Sales" });
      expect(Object.keys(snap.corrections).sort()).toEqual(["budget", "city", "occupation"]);
      // Sales Form compatibility is unchanged by corrections.
      expect(outbox.filter((o) => o.event_type === "sales_form_submitted")).toHaveLength(1);
      const listed = (await list(ids.lead)).body.data.enquiry;
      expect(listed.values.city).toBe("Mumbai");
      expect(listed.corrections).toHaveLength(3);
    });

    it("E3: a draft keeps corrections pending — the lead is untouched until the report is submitted", async () => {
      await as("sam");
      const fix = { corrections: { pinCode: { from: "411045", to: "411021" } } };
      const d = await save(ids.lead, base(), fix, "draft");
      expect(d.status).toBe(201);
      expect((await enq(ids.lead)).pin_code).toBe("411045");
      expect(await corrections(ids.lead)).toHaveLength(0);
      expect(d.body.data.enquirySnapshot).toMatchObject({ pending: true, corrections: { pinCode: { from: "411045", to: "411021" } } });
      const sub = await saveId(d.body.data.id, base(), fix, "submit");
      expect(sub.status).toBe(200);
      expect((await enq(ids.lead)).pin_code).toBe("411021");
      expect(await corrections(ids.lead)).toHaveLength(1);
      expect(sub.body.data.enquirySnapshot).toMatchObject({ pending: false, revision: 1 });
    });

    it("E4: a field changed by someone else after the form loaded → 409 STALE_ENQUIRY, nothing written", async () => {
      await as("sam");
      await db.query(`UPDATE walkin_enquiries SET city = 'Thane' WHERE id = $1`, [ids.lead]);
      const reportsBefore = Number((await db.query(`SELECT count(*) n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).rows[0].n);
      const r = await save(ids.lead, base(), { corrections: { city: { from: "Pune", to: "Mumbai" } } });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("STALE_ENQUIRY");
      expect(r.body.errors["enquiry.city"]).toMatch(/now: Thane/);
      expect((await enq(ids.lead)).city).toBe("Thane");
      expect(await corrections(ids.lead)).toHaveLength(0);
      expect(Number((await db.query(`SELECT count(*) n FROM site_visit_reports WHERE lead_id = $1`, [ids.lead])).rows[0].n)).toBe(reportsBefore);
      expect(outbox).toHaveLength(0);
    });

    it("E5: validation — max below min, non-correctable fields (phone, source) → 400, nothing written", async () => {
      await as("sam");
      const r1 = await save(ids.lead, base(), { corrections: { budget: { from: B(60, "lakh", 80, "lakh"), to: B(2, "crore", 90, "lakh") } } });
      expect(r1.status).toBe(400);
      expect(r1.body.errors["enquiry.budget.max"]).toMatch(/at least the minimum/);
      const r2 = await save(ids.lead, base(), { corrections: { phone: { from: "9876543210", to: "9999999999" }, source: { from: "", to: "Website" } } });
      expect(r2.status).toBe(400);
      expect(Object.keys(r2.body.errors).sort()).toEqual(["enquiry.phone", "enquiry.source"]);
      expect(await enq(ids.lead)).toMatchObject({ budget: "60 LAKH - 80 LAKH", phone: "9876543210", source: "Channel Partner" });
      expect(await corrections(ids.lead)).toHaveLength(0);
    });

    it("E6: Not Disclosed is stored as the walk-in form stores it; clearing a field writes the walk-in placeholder", async () => {
      await as("sam");
      const r = await save(ids.lead, base(), { corrections: {
        budget: { from: B(60, "lakh", 80, "lakh"), to: B(null, "lakh", null, "lakh", true) },
        email: { from: "ravi@example.test", to: "" }, city: { from: "Pune", to: "" },
      } });
      expect(r.status).toBe(201);
      expect(await enq(ids.lead)).toMatchObject({ budget: "Not Disclosed", budget_unit: null, email: "N/A", city: null });
      const listed = (await list(ids.lead)).body.data.enquiry.values;
      expect(listed.budget.notDisclosed).toBe(true);
      expect(listed.email).toBe("");
    });

    it("E7: no access, no correction — other org 404, another manager's lead 404, lost lead 403; lead unchanged", async () => {
      const fix = { corrections: { city: { from: "Pune", to: "Mumbai" } } };
      await as("adminB");
      expect((await save(ids.lead, base(), fix)).status).toBe(404);
      await as("omar");
      expect((await save(ids.lead, base(), fix)).status).toBe(404);
      await as("sam");
      await withEnquiry(ids.lost);
      expect((await save(ids.lost, base(), fix)).status).toBe(403);
      expect((await enq(ids.lead)).city).toBe("Pune");
      expect((await enq(ids.lost)).city).toBe("Pune");
      expect(await corrections(ids.lead)).toHaveLength(0);
    });

    it("E8: updating a submitted report keeps the original snapshot, bumps the revision, and the audit stays append-only", async () => {
      await as("sam");
      const first = await save(ids.lead, base(), { corrections: { city: { from: "Pune", to: "Mumbai" } } });
      const id = first.body.data.id;
      const upd = await req("PUT", `/api/site-visit-reports/${id}`, {
        report: base(), action: "submit", expectedUpdatedAt: first.body.data.updatedAt,
        enquiry: { corrections: { purpose: { from: "Personal use", to: "Investment" } } },
      }).then((r) => oneRoute.PUT(r, ctx(id))).then(json);
      expect(upd.status).toBe(200);
      const snap = upd.body.data.enquirySnapshot;
      expect(snap.revision).toBe(2);
      expect(snap.original).toMatchObject({ city: "Pune", purpose: "Personal use" });
      expect(Object.keys(snap.corrections).sort()).toEqual(["city", "purpose"]);
      expect(await enq(ids.lead)).toMatchObject({ city: "Mumbai", purpose: "Investment" });
      await expect(db.query(`UPDATE lead_enquiry_corrections SET new_value = 'Forged' WHERE lead_id = $1`, [ids.lead])).rejects.toThrow(/append-only/);
      await expect(db.query(`INSERT INTO lead_enquiry_corrections (organization_id, lead_id, field, changed_by_name) VALUES ($1, $2, 'city', 'x')`, [ORG_B, ids.lead]))
        .rejects.toThrow(/organization mismatch/);
    });

    it("E9: a receptionist who owns the lead can correct it; Section 6 rules are unchanged", async () => {
      await as("rita");
      await withEnquiry(ids.ritaLead);
      const r = await save(ids.ritaLead, base({ financials: lib.emptyFinancials() }), { corrections: { address: { from: "12 MG Road", to: "14 FC Road" } } });
      expect(r.status).toBe(201);
      expect((await enq(ids.ritaLead)).address).toBe("14 FC Road");
      expect((await corrections(ids.ritaLead))[0]).toMatchObject({ field: "address", changed_by_name: "Rita Reception" });
    });
  });
});
