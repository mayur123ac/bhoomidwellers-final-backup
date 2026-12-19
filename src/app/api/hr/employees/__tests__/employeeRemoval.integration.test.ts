// @vitest-environment node
//
// HR "Delete employee" (hand over open work, then tombstone) against a REAL
// Postgres database, through the real route handlers.
//
// Opt-in: set EMPLOYEE_REMOVAL_TEST_DATABASE_URL to a LOCAL scratch database;
// any other host is refused. Minimal stand-ins for the tables involved are
// created when missing (the library skips categories whose tables are absent),
// and only this suite's two organizations and fixed user ids are ever deleted.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const RAW_URL = process.env.EMPLOYEE_REMOVAL_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const ORG_A = "e3e70000-0000-4000-8000-00000000000a";
const ORG_B = "e3e70000-0000-4000-8000-00000000000b";
const U = {
  hr: 990101, adminA: 990102, sam: 990103, omar: 990104, sita: 990105,
  rita: 990106, sona: 990107, sid: 990108, hrB: 990109, bob: 990110,
} as const;
const USERS = [
  { id: U.hr, name: "Hema HR", role: "HR", org: ORG_A, email: "hema@a.test" },
  { id: U.adminA, name: "Asha Admin", role: "Admin", org: ORG_A, email: "asha@a.test" },
  { id: U.sam, name: "Sam Sales", role: "Sales Manager", org: ORG_A, email: "sam@a.test" },
  { id: U.omar, name: "Omar Other", role: "Sales Manager", org: ORG_A, email: "omar@a.test" },
  { id: U.sita, name: "Sita Site", role: "Site Head", org: ORG_A, email: "sita@a.test" },
  { id: U.rita, name: "Rita Reception", role: "Receptionist", org: ORG_A, email: "rita@a.test" },
  { id: U.sona, name: "Sona Sourcing", role: "Sourcing Manager", org: ORG_A, email: "sona@a.test" },
  { id: U.sid, name: "Sid Sourcing", role: "Sourcing Manager", org: ORG_A, email: "sid@a.test" },
  { id: U.hrB, name: "Hari HR", role: "HR", org: ORG_B, email: "hari@b.test" },
  { id: U.bob, name: "Bob B", role: "Sales Manager", org: ORG_B, email: "bob@b.test" },
];
const ALL_IDS = USERS.map((u) => u.id);
type Who = keyof typeof U;

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && sessionCookie ? { name: n, value: sessionCookie } : undefined),
  }),
  headers: async () => new Headers(),
}));

async function as(who: Who | null) {
  if (!who) { sessionCookie = undefined; return; }
  const u = USERS.find((x) => x.id === U[who])!;
  const { signSession } = await import("@/lib/sessionCookie");
  sessionCookie = (await signSession({ _id: String(u.id), isActive: true, name: u.name, role: u.role, org: u.org }))!;
}

const STUBS = `
CREATE TABLE IF NOT EXISTS organizations (id uuid PRIMARY KEY, name text);
CREATE TABLE IF NOT EXISTS users (id serial PRIMARY KEY, name varchar, organization_id uuid);
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS username varchar, ADD COLUMN IF NOT EXISTS email varchar, ADD COLUMN IF NOT EXISTS password varchar,
  ADD COLUMN IF NOT EXISTS role varchar, ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz, ADD COLUMN IF NOT EXISTS deactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS sessions_revoked_at timestamptz, ADD COLUMN IF NOT EXISTS password_changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS canonical_employee_id uuid, ADD COLUMN IF NOT EXISTS reporting_manager_id integer,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS designation varchar, ADD COLUMN IF NOT EXISTS department varchar,
  ADD COLUMN IF NOT EXISTS employee_code varchar, ADD COLUMN IF NOT EXISTS joining_date date,
  ADD COLUMN IF NOT EXISTS employment_status varchar, ADD COLUMN IF NOT EXISTS employment_type varchar;
-- Read by the HR directory listing (GET /api/hr/employees).
CREATE TABLE IF NOT EXISTS hr_mandatory_documents (id serial PRIMARY KEY, organization_id uuid, document_type varchar,
  is_active boolean DEFAULT true);
CREATE TABLE IF NOT EXISTS employee_documents (id serial PRIMARY KEY, user_id integer, organization_id uuid,
  document_type varchar, verification_status varchar, superseded_by integer);
CREATE TABLE IF NOT EXISTS hr_org_access (hr_user_id integer NOT NULL, organization_id uuid NOT NULL, granted_by integer,
  granted_at timestamptz DEFAULT now(), PRIMARY KEY (hr_user_id, organization_id));
CREATE TABLE IF NOT EXISTS walkin_enquiries (id serial PRIMARY KEY, name varchar, organization_id uuid);
ALTER TABLE walkin_enquiries
  ADD COLUMN IF NOT EXISTS sr_no integer, ADD COLUMN IF NOT EXISTS status varchar, ADD COLUMN IF NOT EXISTS source varchar,
  ADD COLUMN IF NOT EXISTS is_lost_lead boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS assigned_to varchar, ADD COLUMN IF NOT EXISTS assigned_to_user_id integer,
  ADD COLUMN IF NOT EXISTS assigned_receptionist varchar, ADD COLUMN IF NOT EXISTS assigned_receptionist_user_id integer,
  ADD COLUMN IF NOT EXISTS overseeing_site_head varchar, ADD COLUMN IF NOT EXISTS overseeing_site_head_user_id integer,
  ADD COLUMN IF NOT EXISTS sourcing_manager_id integer, ADD COLUMN IF NOT EXISTS sourcing_manager_assigned_at timestamptz,
  ADD COLUMN IF NOT EXISTS sourcing_manager_assigned_by varchar, ADD COLUMN IF NOT EXISTS channel_partner_id integer,
  ADD COLUMN IF NOT EXISTS assigned_at timestamptz, ADD COLUMN IF NOT EXISTS last_activity_at timestamptz,
  ADD COLUMN IF NOT EXISTS assigned_by_user_id integer;
CREATE TABLE IF NOT EXISTS follow_ups (id serial PRIMARY KEY, lead_id integer NOT NULL, message text NOT NULL,
  created_by_name varchar NOT NULL, created_at timestamptz DEFAULT now(), organization_id uuid, created_by_id integer);
CREATE TABLE IF NOT EXISTS lead_assignment_logs (id serial PRIMARY KEY, lead_id integer NOT NULL, assigned_to varchar,
  assigned_by varchar, assigned_at timestamptz DEFAULT now(), reason text, organization_id uuid);
CREATE TABLE IF NOT EXISTS lead_reminders (id serial PRIMARY KEY, lead_id integer NOT NULL, organization_id uuid NOT NULL,
  assigned_user_id integer NOT NULL, status varchar NOT NULL, remind_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz, updated_at timestamptz);
CREATE TABLE IF NOT EXISTS channel_partners (id serial PRIMARY KEY, name varchar NOT NULL, organization_id uuid);
ALTER TABLE channel_partners
  ADD COLUMN IF NOT EXISTS company_name varchar, ADD COLUMN IF NOT EXISTS status varchar DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS assigned_sourcing_manager_id integer, ADD COLUMN IF NOT EXISTS assigned_sourcing_manager_at timestamptz,
  ADD COLUMN IF NOT EXISTS assigned_sourcing_manager_by varchar, ADD COLUMN IF NOT EXISTS assigned_sales_manager_id integer,
  ADD COLUMN IF NOT EXISTS assigned_sales_manager_at timestamptz, ADD COLUMN IF NOT EXISTS assigned_sales_manager_by varchar,
  ADD COLUMN IF NOT EXISTS updated_by varchar;
CREATE TABLE IF NOT EXISTS cp_assignment_history (id serial PRIMARY KEY, lead_id integer NOT NULL,
  previous_sourcing_manager_id integer, new_sourcing_manager_id integer, assigned_by_user_id integer,
  assigned_by_name varchar NOT NULL, assigned_by_role varchar, action varchar NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(), organization_id uuid);
CREATE TABLE IF NOT EXISTS audit_logs (id serial PRIMARY KEY, user_id integer, actor_name varchar, action varchar NOT NULL,
  entity_type varchar, entity_id varchar, old_value text, new_value text, ip_address varchar, user_agent text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS employee_sessions (id serial PRIMARY KEY, user_id integer, session_start timestamptz,
  session_end timestamptz, is_active boolean, session_end_reason varchar(50), device_info varchar, login_device_name varchar);
CREATE TABLE IF NOT EXISTS known_login_devices (id serial PRIMARY KEY, user_id integer NOT NULL);
CREATE TABLE IF NOT EXISTS payroll_periods (id serial PRIMARY KEY, period_year integer, period_month integer);
CREATE TABLE IF NOT EXISTS payroll_records (id serial PRIMARY KEY, payroll_period_id integer, user_id integer NOT NULL,
  organization_id uuid NOT NULL, status text NOT NULL);
`;

async function cleanup(db: import("pg").Pool) {
  const orgs = [ORG_A, ORG_B];
  for (const t of ["follow_ups", "lead_assignment_logs", "lead_reminders", "cp_assignment_history", "payroll_records",
    "walkin_enquiries", "channel_partners"]) {
    await db.query(`DELETE FROM ${t} WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  }
  await db.query(`DELETE FROM audit_logs WHERE entity_type = 'user' AND entity_id = ANY($1::text[])`, [ALL_IDS.map(String)]);
  await db.query(`DELETE FROM employee_sessions WHERE user_id = ANY($1::int[])`, [ALL_IDS]);
  await db.query(`DELETE FROM known_login_devices WHERE user_id = ANY($1::int[])`, [ALL_IDS]);
  await db.query(`DELETE FROM hr_org_access WHERE hr_user_id = ANY($1::int[])`, [ALL_IDS]);
  await db.query(`DELETE FROM users WHERE id = ANY($1::int[]) OR organization_id = ANY($2::uuid[])`, [ALL_IDS, orgs]);
  await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
}

type Ids = { open: number; lost: number; closing: number; legacy: number; ownSm: number; inherits: number; cp: number; remPending: number; remDone: number };

async function seed(db: import("pg").Pool): Promise<Ids> {
  await cleanup(db);
  await db.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Org A'), ($2, 'Org B')`, [ORG_A, ORG_B]);
  for (const u of USERS) {
    await db.query(
      `INSERT INTO users (id, name, username, email, password, role, organization_id, is_active)
       VALUES ($1, $2, $3, $4, 'x', $5, $6, true)`,
      [u.id, u.name, `rm_${u.id}`, u.email, u.role, u.org]
    );
  }
  await db.query(`UPDATE users SET reporting_manager_id = $1 WHERE id = $2`, [U.sam, U.omar]);
  await db.query(`INSERT INTO hr_org_access (hr_user_id, organization_id) VALUES ($1, $2), ($3, $4)`, [U.hr, ORG_A, U.hrB, ORG_B]);

  const lead = async (over: Record<string, unknown>) => {
    const cols = Object.keys(over);
    const r = await db.query(
      `INSERT INTO walkin_enquiries (organization_id, ${cols.join(", ")})
       VALUES ($1, ${cols.map((_, i) => `$${i + 2}`).join(", ")}) RETURNING id`,
      [ORG_A, ...Object.values(over)]
    );
    return r.rows[0].id as number;
  };
  const cp = (await db.query(
    `INSERT INTO channel_partners (name, company_name, organization_id, assigned_sourcing_manager_id)
     VALUES ('Partner One', 'P1 Realty', $1, $2) RETURNING id`, [ORG_A, U.sona]
  )).rows[0].id;
  const ids = {
    open: await lead({ sr_no: 1, name: "Open Lead", status: "Assigned", assigned_to: "Sam Sales", assigned_to_user_id: U.sam, assigned_receptionist: "Rita Reception", assigned_receptionist_user_id: U.rita }),
    lost: await lead({ sr_no: 2, name: "Lost Lead", status: "Assigned", is_lost_lead: true, assigned_to: "Sam Sales", assigned_to_user_id: U.sam }),
    closing: await lead({ sr_no: 3, name: "Booked Lead", status: "Closing", assigned_to: "Sam Sales", assigned_to_user_id: U.sam }),
    legacy: await lead({ sr_no: 4, name: "Legacy Lead", status: "ASSIGNED", assigned_to: "sam sales " }),
    ownSm: await lead({ sr_no: 5, name: "CP Own SM", status: "Assigned", source: "Channel Partner", sourcing_manager_id: U.sona, channel_partner_id: cp }),
    inherits: await lead({ sr_no: 6, name: "CP Inherits", status: "Assigned", source: "CP", channel_partner_id: cp }),
    cp,
    remPending: 0,
    remDone: 0,
  };
  ids.remPending = (await db.query(
    `INSERT INTO lead_reminders (lead_id, organization_id, assigned_user_id, status) VALUES ($1, $2, $3, 'pending') RETURNING id`,
    [ids.open, ORG_A, U.sam]
  )).rows[0].id;
  ids.remDone = (await db.query(
    `INSERT INTO lead_reminders (lead_id, organization_id, assigned_user_id, status) VALUES ($1, $2, $3, 'completed') RETURNING id`,
    [ids.open, ORG_A, U.sam]
  )).rows[0].id;
  const period = (await db.query(`INSERT INTO payroll_periods (period_year, period_month) VALUES (2026, 11) RETURNING id`)).rows[0].id;
  await db.query(`INSERT INTO payroll_records (payroll_period_id, user_id, organization_id, status) VALUES ($1, $2, $3, 'exception')`, [period, U.sam, ORG_A]);
  await db.query(`INSERT INTO employee_sessions (user_id, session_start, is_active, login_device_name) VALUES ($1, now(), true, 'Chrome on Windows')`, [U.sam]);
  await db.query(`INSERT INTO known_login_devices (user_id) VALUES ($1)`, [U.sam]);
  return ids;
}

const req = async (method: string, url: string, body?: unknown) => {
  const { NextRequest } = await import("next/server");
  return new NextRequest(`http://t${url}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
};
const ctx = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

describeIfDb("HR Delete employee (real Postgres)", () => {
  let db: import("pg").Pool;
  let removalRoute: typeof import("../[id]/removal/route");
  let transferRoute: typeof import("../[id]/removal/transfer/route");
  let listRoute: typeof import("../route");
  let ids: Ids;

  const report = (id: number) => req("GET", `/api/hr/employees/${id}/removal`).then((r) => removalRoute.GET(r, ctx(id))).then(json);
  const transfer = (id: number, category: string, toUserId: number | null) =>
    req("POST", `/api/hr/employees/${id}/removal/transfer`, { category, toUserId }).then((r) => transferRoute.POST(r, ctx(id))).then(json);
  const remove = (id: number, body: Record<string, unknown>) =>
    req("POST", `/api/hr/employees/${id}/removal`, body).then((r) => removalRoute.POST(r, ctx(id))).then(json);
  const block = (body: any, key: string) => body.data.blocking.find((b: any) => b.key === key);

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    await db.query(STUBS);
    (await import("@/lib/employeeRemoval")).resetEmployeeRemovalSchemaCache();
    removalRoute = await import("../[id]/removal/route");
    transferRoute = await import("../[id]/removal/transfer/route");
    listRoute = await import("../route");
  }, 60_000);
  afterAll(async () => { if (db) { await cleanup(db); await db.end(); } });
  beforeEach(async () => { ids = await seed(db); });

  it("1. report lists open work, checks, history; lost/booked leads are history, legacy name-only leads count", async () => {
    await as("hr");
    const r = await report(U.sam);
    expect(r.status).toBe(200);
    const owned = block(r.body, "leads_owned");
    expect(owned.count).toBe(2); // open + legacy name-only; lost and Closing are not open work
    expect(owned.sample.join(" ")).toContain("#1 Open Lead");
    // Receivers: same-org lead roles only — never HR, never another org.
    const names = owned.targets.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining(["Omar Other", "Sita Site", "Rita Reception"]));
    expect(names).not.toContain("Hema HR");
    expect(names).not.toContain("Bob B");
    expect(names).not.toContain("Sam Sales");
    expect(block(r.body, "reminders").count).toBe(1);
    expect(block(r.body, "direct_reports").count).toBe(1);
    expect(r.body.data.checks.find((c: any) => c.key === "payroll").count).toBe(1);
    expect(r.body.data.checks.find((c: any) => c.key === "signed_in").count).toBe(1);
    expect(r.body.data.history.find((h: any) => h.key === "leads_finished").count).toBe(2);
    expect(r.body.data.canRemove).toBe(false);
  });

  it("2. an HR user without access to the organization gets 404, as does an unknown id", async () => {
    await as("hrB");
    expect((await report(U.sam)).status).toBe(404);
    expect((await transfer(U.sam, "reminders", U.omar)).status).toBe(404);
    expect((await remove(U.sam, { reason: "x", confirmName: "Sam Sales", acknowledged: [] })).status).toBe(404);
    await as("hr");
    expect((await report(999999)).status).toBe(404);
    await as("sam"); // not HR at all
    expect((await report(U.omar)).status).toBe(403);
  });

  it("3. delete is refused (409 + report) while work is open", async () => {
    await as("hr");
    const r = await remove(U.sam, { reason: "Resigned", confirmName: "Sam Sales", acknowledged: ["payroll", "signed_in"] });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("BLOCKED");
    expect(block(r.body, "leads_owned").count).toBe(2);
    const u = await db.query(`SELECT deleted_at FROM users WHERE id = $1`, [U.sam]);
    expect(u.rows[0].deleted_at).toBeNull();
  });

  it("4. lead hand-over: wrong role refused; moves only open leads, with a note and an assignment log each", async () => {
    await as("hr");
    const bad = await transfer(U.sam, "leads_owned", U.hr);
    expect(bad.status).toBe(422);
    expect((await transfer(U.sam, "leads_owned", null)).status).toBe(422); // leads can't go to nobody
    expect((await transfer(U.sam, "leads_owned", U.bob)).status).toBe(422); // other organization

    const ok = await transfer(U.sam, "leads_owned", U.omar);
    expect(ok.status).toBe(200);
    expect(ok.body.data.moved).toBe(2);
    expect(block(ok.body.data.report ? { data: ok.body.data.report } : ok.body, "leads_owned").count).toBe(0);

    const leads = await db.query(`SELECT id, assigned_to, assigned_to_user_id FROM walkin_enquiries WHERE id = ANY($1::int[]) ORDER BY id`,
      [[ids.open, ids.lost, ids.closing, ids.legacy]]);
    const byId = Object.fromEntries(leads.rows.map((r: any) => [r.id, r]));
    expect(byId[ids.open]).toMatchObject({ assigned_to: "Omar Other", assigned_to_user_id: U.omar });
    expect(byId[ids.legacy]).toMatchObject({ assigned_to: "Omar Other", assigned_to_user_id: U.omar });
    expect(byId[ids.lost].assigned_to_user_id).toBe(U.sam); // history stays
    expect(byId[ids.closing].assigned_to_user_id).toBe(U.sam);

    const notes = await db.query(`SELECT lead_id, message, created_by_id FROM follow_ups WHERE organization_id = $1 ORDER BY lead_id`, [ORG_A]);
    expect(notes.rows.map((r: any) => r.lead_id)).toEqual([ids.open, ids.legacy]);
    expect(notes.rows[0].message).toContain("From: Sam Sales");
    expect(notes.rows[0].created_by_id).toBe(U.hr);
    const logs = await db.query(`SELECT COUNT(*)::int n FROM lead_assignment_logs WHERE organization_id = $1 AND assigned_to = 'Omar Other'`, [ORG_A]);
    expect(logs.rows[0].n).toBe(2);
    const audit = await db.query(`SELECT COUNT(*)::int n FROM audit_logs WHERE action = 'employee.removal.transfer' AND entity_id = $1`, [String(U.sam)]);
    expect(audit.rows[0].n).toBe(1);
  });

  it("5. reminders are handed over (not cascaded); completed ones stay", async () => {
    await as("hr");
    const r = await transfer(U.sam, "reminders", U.sita);
    expect(r.body.data.moved).toBe(1);
    const rows = await db.query(`SELECT id, assigned_user_id FROM lead_reminders WHERE id = ANY($1::int[]) ORDER BY id`, [[ids.remPending, ids.remDone]]);
    expect(rows.rows.map((x: any) => x.assigned_user_id)).toEqual([U.sita, U.sam]);
  });

  it("6. channel partner hand-over moves the partner and writes history for leads that inherit it", async () => {
    await as("hr");
    const before = await report(U.sona);
    expect(block(before.body, "cp_partners_sourcing").count).toBe(1);
    expect(block(before.body, "cp_leads_sourced").count).toBe(1);
    expect(block(before.body, "cp_partners_sourcing").targets.map((t: any) => t.name)).toEqual(["Sid Sourcing"]);

    expect((await transfer(U.sona, "cp_partners_sourcing", U.sid)).body.data.moved).toBe(1);
    const cp = await db.query(`SELECT assigned_sourcing_manager_id, assigned_sourcing_manager_by FROM channel_partners WHERE id = $1`, [ids.cp]);
    expect(cp.rows[0]).toMatchObject({ assigned_sourcing_manager_id: U.sid, assigned_sourcing_manager_by: "Hema HR" });
    const hist = await db.query(`SELECT lead_id, previous_sourcing_manager_id, new_sourcing_manager_id, action FROM cp_assignment_history WHERE organization_id = $1`, [ORG_A]);
    expect(hist.rows).toEqual([{ lead_id: ids.inherits, previous_sourcing_manager_id: U.sona, new_sourcing_manager_id: U.sid, action: "reassigned" }]);

    expect((await transfer(U.sona, "cp_leads_sourced", U.sid)).body.data.moved).toBe(1);
    const own = await db.query(`SELECT sourcing_manager_id FROM walkin_enquiries WHERE id = $1`, [ids.ownSm]);
    expect(own.rows[0].sourcing_manager_id).toBe(U.sid);
  });

  it("7. team members can be left without a manager; then the full delete succeeds and keeps history", async () => {
    await as("hr");
    expect((await transfer(U.sam, "direct_reports", null)).body.data.moved).toBe(1);
    expect((await db.query(`SELECT reporting_manager_id FROM users WHERE id = $1`, [U.omar])).rows[0].reporting_manager_id).toBeNull();
    await transfer(U.sam, "leads_owned", U.omar);
    await transfer(U.sam, "reminders", U.omar);

    const ready = await report(U.sam);
    expect(ready.body.data.canRemove).toBe(true);

    expect((await remove(U.sam, { reason: "", confirmName: "Sam Sales", acknowledged: ["payroll", "signed_in"] })).body.code).toBe("REASON_REQUIRED");
    expect((await remove(U.sam, { reason: "Resigned", confirmName: "Sam", acknowledged: ["payroll", "signed_in"] })).body.code).toBe("NAME_MISMATCH");
    const noAck = await remove(U.sam, { reason: "Resigned", confirmName: "Sam Sales", acknowledged: ["payroll"] });
    expect(noAck.status).toBe(409);
    expect(noAck.body.code).toBe("ACK_REQUIRED");

    // Sign Sam in BEFORE the deletion, to prove the open session dies.
    await as("sam");
    const samCookie = sessionCookie;
    await new Promise((r) => setTimeout(r, 1100)); // revocation is second-granular
    await as("hr");
    const done = await remove(U.sam, { reason: "Resigned 15 Dec", confirmName: " sam  SALES ", acknowledged: ["payroll", "signed_in"] });
    expect(done.status).toBe(200);

    const u = (await db.query(`SELECT deleted_at, is_active, sessions_revoked_at FROM users WHERE id = $1`, [U.sam])).rows[0];
    expect(u.deleted_at).not.toBeNull();
    expect(u.is_active).toBe(false);
    expect(u.sessions_revoked_at).not.toBeNull();
    const s = (await db.query(`SELECT is_active, session_end, session_end_reason FROM employee_sessions WHERE user_id = $1`, [U.sam])).rows[0];
    expect(s).toMatchObject({ is_active: false, session_end_reason: "employee_deleted" });
    expect((await db.query(`SELECT COUNT(*)::int n FROM known_login_devices WHERE user_id = $1`, [U.sam])).rows[0].n).toBe(0);
    // History untouched.
    expect((await db.query(`SELECT COUNT(*)::int n FROM payroll_records WHERE user_id = $1`, [U.sam])).rows[0].n).toBe(1);
    expect((await db.query(`SELECT assigned_to_user_id FROM walkin_enquiries WHERE id = $1`, [ids.lost])).rows[0].assigned_to_user_id).toBe(U.sam);
    const audit = (await db.query(`SELECT actor_name, new_value FROM audit_logs WHERE action = 'employee.removed' AND entity_id = $1`, [String(U.sam)])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0].new_value).reason).toBe("Resigned 15 Dec");

    // Gone from the HR directory and from the report.
    const list = await req("GET", `/api/hr/employees?organization_id=${ORG_A}`).then((r) => listRoute.GET(r)).then(json);
    expect(list.body.data.employees.map((e: any) => e.id)).not.toContain(U.sam);
    expect((await report(U.sam)).status).toBe(404);

    // Sam's existing session is refused on the next request.
    sessionCookie = samCookie;
    const samTry = await report(U.omar);
    expect(samTry.status).toBe(401);
    expect(samTry.body.code).toBe("SESSION_REVOKED");
  });

  it("8. hard stops: yourself, and the last active Admin", async () => {
    await as("hr");
    const self = await report(U.hr);
    expect(self.body.data.hardStops.map((h: any) => h.code)).toContain("SELF");
    const selfDel = await remove(U.hr, { reason: "x", confirmName: "Hema HR", acknowledged: [] });
    expect(selfDel.status).toBe(409);

    const admin = await report(U.adminA);
    expect(admin.body.data.hardStops.map((h: any) => h.code)).toContain("LAST_ADMIN");
    expect(admin.body.data.canRemove).toBe(false);
    await db.query(`INSERT INTO users (id, name, username, email, password, role, organization_id) VALUES (990199, 'Second Admin', 'rm_990199', 'second@a.test', 'x', 'admin', $1)`, [ORG_A]);
    const admin2 = await report(U.adminA);
    expect(admin2.body.data.hardStops).toEqual([]);
  });

  it("9. the old DELETE endpoint no longer hard-deletes", async () => {
    await as("hr");
    const r = await req("DELETE", "/api/hr/employees", { userId: U.rita, organization_id: ORG_A }).then((x) => listRoute.DELETE(x)).then(json);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("USE_REMOVAL_FLOW");
    expect((await db.query(`SELECT COUNT(*)::int n FROM users WHERE id = $1`, [U.rita])).rows[0].n).toBe(1);
  });

  it("10. after the migration a deleted employee's email can be reused, but live duplicates are still refused", async () => {
    // Recreate the pre-migration indexes, then apply the migration twice (idempotent).
    await db.query(`
      DROP INDEX IF EXISTS users_org_email_unique_idx;
      CREATE UNIQUE INDEX users_org_email_unique_idx ON users (organization_id, lower(email::text)) WHERE organization_id IS NOT NULL;`);
    await db.query(`UPDATE users SET deleted_at = now(), is_active = false WHERE id = $1`, [U.rita]);
    const insert = () => db.query(
      `INSERT INTO users (id, name, username, email, password, role, organization_id) VALUES (990198, 'Rita Again', 'rm_990198', 'RITA@a.test', 'x', 'Receptionist', $1)`,
      [ORG_A]
    );
    await expect(insert()).rejects.toMatchObject({ code: "23505" });

    const sql = fs.readFileSync(path.resolve(__dirname, "../../../../../../scripts/migrations/2026-12-19_users_unique_ignore_removed.sql"), "utf8");
    await db.query(sql);
    await db.query(sql);
    await expect(insert()).resolves.toBeTruthy();
    await expect(db.query(
      `INSERT INTO users (id, name, username, email, password, role, organization_id) VALUES (990197, 'Rita Third', 'rm_990197', 'rita@a.test', 'x', 'Receptionist', $1)`,
      [ORG_A]
    )).rejects.toMatchObject({ code: "23505" });
  });
});
