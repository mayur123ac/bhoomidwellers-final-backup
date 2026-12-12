// @vitest-environment node
//
// Site Visit Report → CP Feedback message, through the real routes against a
// REAL Postgres database.
//
// Opt-in: set SITE_VISIT_CP_TEST_DATABASE_URL to a LOCAL scratch database (any
// other host is refused). Minimal parent tables are created when missing, the
// real migrations are applied, and only this suite's organizations are deleted.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const RAW_URL = process.env.SITE_VISIT_CP_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const ORG_A = "5cf00000-0000-4000-8000-00000000000a";
const ORG_B = "5cf00000-0000-4000-8000-00000000000b";
const U = { admin: 990001, sam: 990002, omar: 990003, rita: 990004, sona: 990005, sid: 990006, adminB: 990007, head: 990008 } as const;
const USERS = [
  { id: U.admin, name: "Asha Admin", role: "admin", org: ORG_A },
  { id: U.sam, name: "Sam Sales", role: "sales manager", org: ORG_A },
  { id: U.omar, name: "Omar Other", role: "sales manager", org: ORG_A },
  { id: U.rita, name: "Rita Reception", role: "receptionist", org: ORG_A },
  { id: U.sona, name: "Sona Sourcing", role: "sourcing manager", org: ORG_A },
  { id: U.sid, name: "Sid Sourcing", role: "sourcing manager", org: ORG_A },
  { id: U.adminB, name: "Bina Admin", role: "admin", org: ORG_B },
  { id: U.head, name: "Hari Head", role: "site head", org: ORG_A },
];
type Who = keyof typeof U;

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && sessionCookie ? { name: n, value: sessionCookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/dealStageOutbox", () => ({ buildEventKey: () => "k", insertOutboxEvent: async () => {} }));
vi.mock("@/lib/walkInQueue", () => ({ processQueueForManager: async () => {} }));
const pushes: { userId: number; title: string; body: string }[] = [];
vi.mock("@/lib/fcm/sendPush", () => ({
  sendPushToUser: async (userId: number | string, _org: string, p: { title: string; body: string }) => {
    pushes.push({ userId: Number(userId), title: p.title, body: p.body });
  },
  sendPushToUsers: async () => {},
}));

async function as(who: Who) {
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
CREATE TABLE IF NOT EXISTS channel_partners (id serial PRIMARY KEY, name varchar, company_name varchar, phone varchar,
  assigned_sourcing_manager_id integer, organization_id uuid REFERENCES organizations(id));
CREATE TABLE IF NOT EXISTS walkin_enquiries (id serial PRIMARY KEY, name varchar, organization_id uuid);
ALTER TABLE walkin_enquiries
  ADD COLUMN IF NOT EXISTS sr_no integer, ADD COLUMN IF NOT EXISTS channel_partner_id integer REFERENCES channel_partners(id),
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
  ADD COLUMN IF NOT EXISTS loan_planned_confirmed text,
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

const MIGRATIONS = [
  "2026-12-06_cp_feedback.sql", "2026-12-06_cp_feedback_activity.sql", "2026-12-07_site_visit_insights.sql",
  "2026-12-08_site_visit_enquiry_details.sql",
];
const LINK_MIGRATION = "2026-12-09_cp_feedback_site_visit_report.sql";
const readSql = (f: string) => fs.readFileSync(path.resolve(__dirname, "../../../../../scripts/migrations", f), "utf8");

async function cleanup(db: import("pg").Pool) {
  const orgs = [ORG_A, ORG_B];
  for (const t of ["cp_feedback_reads", "cp_feedback_reactions", "cp_feedback_replies", "cp_feedback", "site_visit_reports",
    "follow_ups", "site_visits", "walkin_enquiries", "channel_partners", "users"]) {
    await db.query(`DELETE FROM ${t} WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  }
  await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
}

type Ids = { cp: number; lead: number; noCp: number; leadB: number };
async function seed(db: import("pg").Pool): Promise<Ids> {
  await cleanup(db);
  await db.query(`INSERT INTO organizations (id, name, slug, status) VALUES ($1,'A','svcp-a','active'), ($2,'B','svcp-b','active')`, [ORG_A, ORG_B]);
  for (const u of USERS) {
    await db.query(`INSERT INTO users (id, name, username, password, role, organization_id) VALUES ($1,$2,$3,'x',$4,$5)`,
      [u.id, u.name, `svcp_${u.id}`, u.role, u.org]);
  }
  const cp = (await db.query(
    `INSERT INTO channel_partners (name, company_name, phone, assigned_sourcing_manager_id, organization_id)
     VALUES ('CP One','One Realty','9000000000',$1,$2) RETURNING id`, [U.sona, ORG_A])).rows[0].id as number;
  const lead = async (name: string, org: string, cpId: number | null) => (await db.query(
    `INSERT INTO walkin_enquiries (sr_no, name, organization_id, channel_partner_id, assigned_to_user_id, assigned_to,
        assigned_receptionist_user_id, source, status, phone)
     VALUES (7, $1, $2, $3, $4, 'Sam Sales', $5, 'Channel Partner', 'Assigned', '9998887776') RETURNING id`,
    [name, org, cpId, org === ORG_A ? U.sam : null, org === ORG_A ? U.rita : null])).rows[0].id as number;
  return { cp, lead: await lead("Ravi", ORG_A, cp), noCp: await lead("Walk In", ORG_A, null), leadB: await lead("Bee", ORG_B, null) };
}

const req = async (method: string, url: string, body?: unknown) => {
  const { NextRequest } = await import("next/server");
  return new NextRequest(`http://t${url}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
};
const ctx = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

describeIfDb("Site Visit Report → CP Feedback (real Postgres)", () => {
  let db: import("pg").Pool;
  let leadRoute: typeof import("../../leads/[id]/site-visit-reports/route");
  let oneRoute: typeof import("../[id]/route");
  let feed: typeof import("../../cp-feedback/route");
  let thread: typeof import("../../cp-feedback/[id]/route");
  let cpRoute: typeof import("../../channel-partners/[id]/feedback/route");
  let lib: typeof import("@/lib/siteVisitInsights");
  let ids: Ids;

  const report = (over: Record<string, unknown> = {}) => ({
    ...lib.emptyReport(),
    visitDate: "2026-12-07", projectName: "Skyline", duration: { value: 45, unit: "minutes" },
    flats: [{ ...lib.emptyFlat(), wing: "A", flatNo: "501", configuration: "2bhk", customerComments: "Liked the balcony",
      quotedPrice: { amount: 85, unit: "lakh" }, customerOffer: { amount: 78, unit: "lakh" } }],
    customerBudget: { amount: 80, unit: "lakh" }, ownContribution: { amount: 17, unit: "lakh" },
    desiredConfigurations: ["2bhk"], preferredView: "Garden",
    smAssessment: "interested", objections: ["price"], nextAction: "negotiation",
    smComments: "Needs a second round", followupRemarks: "Call Friday",
    nextVisitPlanned: true, nextVisitAt: "2026-12-12T05:30:00.000Z", nextVisitPlannedBy: "customer",
    financials: { ...lib.emptyFinancials(), workProfile: "salaried", jobLocation: "Hinjewadi", cibilScore: 763,
      preferredBank: "hdfc", loanEligibility: "eligible", monthlyIncome: { amount: 93, unit: "thousand" } },
    ...over,
  });
  const create = (leadId: number, r: unknown, action = "submit") =>
    req("POST", `/api/leads/${leadId}/site-visit-reports`, { report: r, action }).then((q) => leadRoute.POST(q, ctx(leadId))).then(json);
  const update = (id: number, r: unknown) =>
    req("PUT", `/api/site-visit-reports/${id}`, { report: r, action: "submit" }).then((q) => oneRoute.PUT(q, ctx(id))).then(json);
  const list = (leadId: number) => req("GET", `/api/leads/${leadId}/site-visit-reports`).then((q) => leadRoute.GET(q, ctx(leadId))).then(json);
  const feedback = (qs: string) => req("GET", `/api/cp-feedback?${qs}`).then((q) => feed.GET(q)).then(json);
  const rows = async () => (await db.query(
    `SELECT id, channel_partner_id, lead_id, author_user_id, comment, site_visit_report_id, deleted_at, last_activity_at::text AS activity
       FROM cp_feedback WHERE organization_id = $1 ORDER BY created_at`, [ORG_A])).rows;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    await db.query(STUBS);
    for (const f of MIGRATIONS) await db.query(readSql(f));
    leadRoute = await import("../../leads/[id]/site-visit-reports/route");
    oneRoute = await import("../[id]/route");
    feed = await import("../../cp-feedback/route");
    thread = await import("../../cp-feedback/[id]/route");
    cpRoute = await import("../../channel-partners/[id]/feedback/route");
    lib = await import("@/lib/siteVisitInsights");
  }, 60_000);
  afterAll(async () => { if (db) { await cleanup(db); await db.end(); } });
  beforeEach(async () => { ids = await seed(db); pushes.length = 0; });

  it("before the 2026-12-09 migration: reports still submit and CP Feedback still works", async () => {
    await db.query(`DROP TRIGGER IF EXISTS trg_cp_feedback_validate_report_link ON cp_feedback`);
    await db.query(`ALTER TABLE cp_feedback DROP COLUMN IF EXISTS site_visit_report_id`);
    await as("sam");
    expect((await create(ids.lead, report())).status).toBe(201);
    expect((await db.query(`SELECT 1 FROM cp_feedback WHERE organization_id = $1`, [ORG_A])).rows).toHaveLength(0);
    const manual = await req("POST", "/api/cp-feedback", { leadId: ids.lead, cpId: ids.cp, comment: "Plain note" })
      .then((q) => feed.POST(q)).then(json);
    expect(manual.status).toBeLessThan(300);
    const got = await feedback(`leadId=${ids.lead}`);
    expect(got.status).toBe(200);
    expect(got.body.data.items.map((e: any) => [e.comment, e.report, e.canEdit])).toEqual([["Plain note", null, true]]);

    // Apply it, twice: additive and re-runnable, existing rows untouched.
    await db.query(readSql(LINK_MIGRATION));
    await db.query(readSql(LINK_MIGRATION));
    expect((await rows()).map((r) => [r.comment, r.site_visit_report_id])).toEqual([["Plain note", null]]);
  });

  it("no report, draft only: nothing in follow-ups' source and no message", async () => {
    await as("sam");
    expect((await list(ids.lead)).body.data.reports).toEqual([]);
    expect((await create(ids.lead, report(), "draft")).status).toBeLessThan(300);
    expect(await rows()).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    await as("admin");
    // Another user does not even see the draft.
    expect((await list(ids.lead)).body.data.reports).toEqual([]);
  });

  it("submit posts one tagged message to the lead's CP thread and notifies the Sourcing Manager", async () => {
    await as("sam");
    const saved = await create(ids.lead, report());
    expect(saved.status).toBe(201);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ channel_partner_id: ids.cp, lead_id: ids.lead, author_user_id: U.sam, site_visit_report_id: saved.body.data.id });
    expect(pushes.map((p) => [p.userId, p.title])).toEqual([[U.sona, "Site Visit Report"]]);
    expect(pushes[0].body).toContain("#7 Ravi");

    await as("sona");
    for (const got of [
      await feedback(`leadId=${ids.lead}`),
      await req("GET", `/api/channel-partners/${ids.cp}/feedback`).then((q) => cpRoute.GET(q, ctx(ids.cp))).then(json),
    ]) {
      expect(got.status).toBe(200);
      const [e] = got.body.data.items;
      expect(e.lead).toMatchObject({ leadNo: "#7", name: "Ravi" });
      expect(e.canEdit).toBe(false);
      expect(e.report.submittedBy).toBe("Sam Sales");
      expect(e.report.submittedAt).toBeTruthy();
      expect(e.report.updatedAt).toBeNull();
      const flat = JSON.stringify(e.report);
      for (const expected of ["Skyline", "7 Dec 2026", "45 minutes", "₹80 Lakh", "2 BHK", "A-501", "₹85 Lakh", "₹78 Lakh",
        "Liked the balcony", "Garden", "Interested", "Price", "Negotiation", "Needs a second round", "Call Friday",
        "12 Dec 2026", "Customer"]) expect(flat).toContain(expected);
    }
  });

  it("the CP message never carries the financial profile, own contribution or phone", async () => {
    await as("sam");
    await create(ids.lead, report());
    for (const who of ["sona", "admin", "sam"] as const) {
      await as(who);
      const got = await feedback(`leadId=${ids.lead}`);
      const text = JSON.stringify(got.body.data.items);
      expect(text).not.toMatch(/Hinjewadi|763|HDFC|Salaried|Eligible|₹93|₹17|CIBIL|Own contribution|9998887776/i);
    }
  });

  it("unauthorized users get neither the message nor the report's financials", async () => {
    await as("sam");
    await create(ids.lead, report());
    // A Sourcing Manager with no tie to this CP or lead.
    await as("sid");
    const other = await feedback(`leadId=${ids.lead}`);
    expect(JSON.stringify(other.body)).not.toMatch(/Skyline/);
    // Another Sales Manager: no report API, no thread.
    await as("omar");
    expect((await list(ids.lead)).status).toBe(404);
    expect(JSON.stringify((await feedback(`leadId=${ids.lead}`)).body)).not.toMatch(/Skyline/);
    // Sourcing Managers cannot use the report API at all (what Follow-ups reads).
    await as("sona");
    expect((await list(ids.lead)).status).toBe(403);
    // A receptionist on the lead sees the report without financials, and no CP Feedback.
    await as("rita");
    const r = await list(ids.lead);
    expect(r.status).toBe(200);
    expect(r.body.data.reports[0].financialsVisible).toBe(false);
    expect(JSON.stringify(r.body.data.reports[0].report.financials)).not.toMatch(/763|Hinjewadi|hdfc|salaried/);
    expect((await feedback(`leadId=${ids.lead}`)).status).toBe(403);
  });

  it("cross-tenant: another organization's admin sees nothing", async () => {
    await as("sam");
    await create(ids.lead, report());
    const [row] = await rows();
    await as("adminB");
    expect((await list(ids.lead)).status).toBe(404);
    expect(JSON.stringify((await feedback(`leadId=${ids.lead}`)).body)).not.toMatch(/Skyline|Ravi/);
    const one = await req("GET", `/api/cp-feedback/${row.id}`).then((q) => thread.GET(q, ctx(row.id))).then(json);
    expect(one.status).toBe(404);
    // The database refuses a link across organizations or leads.
    await expect(db.query(
      `INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment, site_visit_report_id)
       SELECT organization_id, channel_partner_id, lead_id, author_user_id, author_role, 'x', 999999999 FROM cp_feedback WHERE id = $1`,
      [row.id])).rejects.toMatchObject({ code: "23514" });
  });

  it("a lead without a Channel Partner gets a report but no message", async () => {
    await as("sam");
    expect((await create(ids.noCp, report())).status).toBe(201);
    expect(await rows()).toHaveLength(0);
    expect((await list(ids.noCp)).body.data.reports).toHaveLength(1);
  });

  it("multiple reports: one message each, newest visit first", async () => {
    await as("sam");
    await create(ids.lead, report({ visitDate: "2026-12-01", nextVisitPlanned: false, nextVisitAt: null }));
    await create(ids.lead, report({ visitDate: "2026-12-07", nextVisitPlanned: false, nextVisitAt: null }));
    const got = (await list(ids.lead)).body.data.reports;
    expect(got.map((r: any) => r.report.visitDate)).toEqual(["2026-12-07", "2026-12-01"]);
    expect((await rows()).map((r) => r.site_visit_report_id).sort()).toEqual(got.map((r: any) => r.id).sort());
  });

  it("duplicates: double submit, edits, re-reads and draft→submit never add a second message", async () => {
    await as("sam");
    const both = await Promise.all([create(ids.lead, report()), create(ids.lead, report())]);
    expect(new Set(both.map((r) => r.body.data.id)).size).toBe(1);
    expect(await rows()).toHaveLength(1);
    const [before] = await rows();
    pushes.length = 0;
    const edited = await update(both[0].body.data.id, { ...both[0].body.data.report, followupRemarks: "Call Monday" });
    expect(edited.status).toBe(200);
    await list(ids.lead);
    await feedback(`leadId=${ids.lead}`);
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0].comment).toBe(before.comment);
    expect(after[0].activity).not.toBe(before.activity);   // open threads re-read the card
    expect(pushes).toHaveLength(0);
    await as("sona");
    expect(JSON.stringify((await feedback(`leadId=${ids.lead}`)).body)).toContain("Call Monday");

    await db.query(`DELETE FROM cp_feedback WHERE organization_id = $1`, [ORG_A]);
    await as("sam");
    const draft = await create(ids.lead, report({ visitDate: "2026-12-05", nextVisitPlanned: false, nextVisitAt: null }), "draft");
    expect(await rows()).toHaveLength(0);
    await update(draft.body.data.id, draft.body.data.report);
    expect(await rows()).toHaveLength(1);
  });

  it("Site Head and Admin submissions post; a receptionist's does not", async () => {
    await db.query(`UPDATE walkin_enquiries SET overseeing_site_head_user_id = $1 WHERE id = $2`, [U.head, ids.lead]);
    await as("rita");
    expect((await create(ids.lead, report({ visitDate: "2026-12-02", nextVisitPlanned: false, nextVisitAt: null }))).status).toBe(201);
    expect(await rows()).toHaveLength(0);
    await as("head");
    expect((await create(ids.lead, report({ visitDate: "2026-12-03", nextVisitPlanned: false, nextVisitAt: null }))).status).toBe(201);
    expect((await rows()).map((r) => r.author_user_id)).toEqual([U.head]);
  });

  it("the message cannot be edited; deleting it hides the report and it is not re-posted", async () => {
    await as("sam");
    const saved = await create(ids.lead, report());
    const [row] = await rows();
    const patch = await req("PATCH", `/api/cp-feedback/${row.id}`, { comment: "rewritten" }).then((q) => thread.PATCH(q, ctx(row.id))).then(json);
    expect(patch.status).toBe(409);
    const del = await req("DELETE", `/api/cp-feedback/${row.id}`).then((q) => thread.DELETE(q, ctx(row.id))).then(json);
    expect(del.status).toBe(200);
    await update(saved.body.data.id, saved.body.data.report);
    expect(await rows()).toHaveLength(1);
    const [e] = (await feedback(`leadId=${ids.lead}`)).body.data.items;
    expect(e).toMatchObject({ deleted: true, report: null, comment: null });
    // The report itself is untouched.
    expect((await list(ids.lead)).body.data.reports).toHaveLength(1);
  });

  it("replies and read state work on a report message", async () => {
    await as("sam");
    await create(ids.lead, report());
    const [row] = await rows();
    await as("sona");
    const replies = await import("../../cp-feedback/[id]/replies/route");
    const r = await req("POST", `/api/cp-feedback/${row.id}/replies`, { comment: "Will brief the CP" })
      .then((q) => replies.POST(q, ctx(row.id))).then(json);
    expect(r.status).toBeLessThan(300);
    const [e] = (await feedback(`leadId=${ids.lead}`)).body.data.items;
    expect(e.replies.map((x: any) => x.comment)).toEqual(["Will brief the CP"]);
    expect(e.report).toBeTruthy();
  });
});
