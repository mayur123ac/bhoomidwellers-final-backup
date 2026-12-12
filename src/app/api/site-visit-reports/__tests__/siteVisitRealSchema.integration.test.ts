// @vitest-environment node
//
// Site Visit Report end to end on the REAL schema (not stub tables).
//
// Opt-in: set SITE_VISIT_SCHEMA_TEST_DATABASE_URL to a LOCAL disposable database
// restored from a schema-only dump of a branch that has migrations 12-07, 12-08
// and 12-09. Any other host is refused. All data is synthetic; only this suite's
// organizations are deleted.
//
// Nothing in the write path is mocked except the push sender: the deal-stage
// outbox, the walk-in queue, triggers and constraints are the real ones.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const RAW_URL = process.env.SITE_VISIT_SCHEMA_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const ORG = "5e110000-0000-4000-8000-00000000000a";
const USERS = [
  { key: "admin", id: 970001, name: "Ada Admin", role: "admin" },
  { key: "siteHead", id: 970002, name: "Sia Head", role: "site head" },
  { key: "sm", id: 970003, name: "Sam Sales", role: "sales manager" },
  { key: "smOther", id: 970004, name: "Oli Other", role: "sales manager" },
  { key: "receptionist", id: 970005, name: "Rae Reception", role: "receptionist" },
  { key: "hr", id: 970006, name: "Hal Hr", role: "hr" },
  { key: "sourcing", id: 970007, name: "Sol Sourcing", role: "sourcing manager" },
] as const;
type Who = (typeof USERS)[number]["key"];
const id = (who: Who) => USERS.find((u) => u.key === who)!.id;

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && sessionCookie ? { name: n, value: sessionCookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
const pushes: { userId: number; title: string }[] = [];
vi.mock("@/lib/fcm/sendPush", () => ({
  sendPushToUser: async (userId: number | string, _org: string, p: { title: string }) => {
    pushes.push({ userId: Number(userId), title: p.title });
  },
  sendPushToUsers: async () => {},
}));

async function as(who: Who) {
  const u = USERS.find((x) => x.key === who)!;
  const { signSession } = await import("@/lib/sessionCookie");
  sessionCookie = (await signSession({ _id: String(u.id), isActive: true, name: u.name, role: u.role, org: ORG }))!;
}

const req = async (method: string, url: string, body?: unknown) => {
  const { NextRequest } = await import("next/server");
  return new NextRequest(`http://t${url}`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
};
const ctx = (v: number | string) => ({ params: Promise.resolve({ id: String(v) }) });
const json = async (res: Response) => ({ status: res.status, body: await res.json() });

// Synthetic values that must never reach an audience without financial access.
const SECRET = /Hinjewadi|763|₹93|₹17|salaried|hdfc/i;

describeIfDb("Site Visit Report on the real schema", () => {
  let db: import("pg").Pool;
  let leadRoute: typeof import("../../leads/[id]/site-visit-reports/route");
  let oneRoute: typeof import("../[id]/route");
  let feed: typeof import("../../cp-feedback/route");
  let lib: typeof import("@/lib/siteVisitInsights");
  let leadId: number;
  let cpId: number;

  async function cleanup() {
    for (const t of [
      "cp_feedback_reads", "cp_feedback_reactions", "cp_feedback_replies", "cp_feedback",
      "site_visit_reports", "deal_stage_outbox", "follow_ups", "site_visits",
      "walkin_enquiries", "channel_partners", "users",
    ]) {
      // lead_enquiry_corrections and report children go with their lead/report (CASCADE).
      await db.query(`DELETE FROM ${t} WHERE organization_id = $1`, [ORG]);
    }
    await db.query(`DELETE FROM organizations WHERE id = $1`, [ORG]);
  }

  async function seed() {
    await cleanup();
    await db.query(`INSERT INTO organizations (id, name, slug, status) VALUES ($1,'Schema Test','sv-schema-test','active')`, [ORG]);
    for (const u of USERS) {
      await db.query(
        `INSERT INTO users (id, name, email, username, password, role, organization_id, is_active)
         VALUES ($1,$2,$3,$4,'x',$5,$6,true)`,
        [u.id, u.name, `svschema_${u.id}@example.test`, `svschema_${u.id}`, u.role, ORG]);
    }
    cpId = (await db.query(
      `INSERT INTO channel_partners (name, assigned_sourcing_manager_id, organization_id) VALUES ('Synthetic CP', $1, $2) RETURNING id`,
      [id("sourcing"), ORG])).rows[0].id;
    leadId = (await db.query(
      `INSERT INTO walkin_enquiries (name, phone, organization_id, channel_partner_id, source, status,
          assigned_to, assigned_to_user_id, assigned_receptionist, assigned_receptionist_user_id)
       VALUES ('Synthetic Lead', '9000000001', $1, $2, 'Channel Partner', 'Assigned', 'Sam Sales', $3, 'Rae Reception', $4)
       RETURNING id`,
      [ORG, cpId, id("sm"), id("receptionist")])).rows[0].id;
  }

  const report = (over: Record<string, unknown> = {}) => ({
    ...lib.emptyReport(),
    visitDate: "2026-12-07", projectName: "Synthetic Towers", duration: { value: 45, unit: "minutes" },
    flats: [{ ...lib.emptyFlat(), wing: "A", flatNo: "501", configuration: "2bhk",
      quotedPrice: { amount: 85, unit: "lakh" }, customerOffer: { amount: 78, unit: "lakh" } }],
    customerBudget: { amount: 80, unit: "lakh" }, ownContribution: { amount: 17, unit: "lakh" },
    desiredConfigurations: ["2bhk"], smAssessment: "interested", nextAction: "negotiation",
    nextVisitPlanned: false,
    financials: { ...lib.emptyFinancials(), workProfile: "salaried", jobLocation: "Hinjewadi", cibilScore: 763,
      preferredBank: "hdfc", loanEligibility: "eligible", monthlyIncome: { amount: 93, unit: "thousand" } },
    ...over,
  });
  const create = (r: unknown = report(), action = "submit") =>
    req("POST", `/api/leads/${leadId}/site-visit-reports`, { report: r, action }).then((q) => leadRoute.POST(q, ctx(leadId))).then(json);
  const update = (rid: number, r: unknown, expectedUpdatedAt?: string) =>
    req("PUT", `/api/site-visit-reports/${rid}`, { report: r, action: "submit", expectedUpdatedAt })
      .then((q) => oneRoute.PUT(q, ctx(rid))).then(json);
  const list = () =>
    req("GET", `/api/leads/${leadId}/site-visit-reports`).then((q) => leadRoute.GET(q, ctx(leadId))).then(json);
  const feedback = () => req("GET", `/api/cp-feedback?leadId=${leadId}`).then((q) => feed.GET(q)).then(json);

  const count = async (table: string) =>
    Number((await db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE organization_id = $1`, [ORG])).rows[0].n);
  const snapshotCounts = async () => ({
    reports: await count("site_visit_reports"),
    flats: await count("site_visit_report_flats"),
    financials: await count("site_visit_financials"),
    cards: await count("cp_feedback"),
    notes: await count("follow_ups"),
    outbox: await count("deal_stage_outbox"),
  });

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    leadRoute = await import("../../leads/[id]/site-visit-reports/route");
    oneRoute = await import("../[id]/route");
    feed = await import("../../cp-feedback/route");
    lib = await import("@/lib/siteVisitInsights");
  }, 60_000);
  afterAll(async () => { if (db) { await cleanup(); await db.end(); } });
  beforeEach(async () => { await seed(); pushes.length = 0; });

  it("first submission stores report, flat, financials, snapshot, one note and one linked CP card", async () => {
    await as("sm");
    const saved = await create();
    expect(saved.status).toBe(201);
    const rid = saved.body.data.id;
    expect(await snapshotCounts()).toEqual({ reports: 1, flats: 1, financials: 1, cards: 1, notes: 1, outbox: 1 });

    const r = (await db.query(`SELECT * FROM site_visit_reports WHERE id = $1`, [rid])).rows[0];
    expect(r).toMatchObject({ lead_id: leadId, status: "submitted", created_by_id: id("sm"), project_name: "Synthetic Towers" });
    expect(r.enquiry_snapshot).toMatchObject({ schemaVersion: 1, revision: 1, pending: false });
    const flat = (await db.query(`SELECT * FROM site_visit_report_flats WHERE report_id = $1`, [rid])).rows[0];
    expect([flat.wing, flat.flat_no, Number(flat.quoted_price_amount)]).toEqual(["A", "501", 85]);
    const fin = (await db.query(`SELECT * FROM site_visit_financials WHERE report_id = $1`, [rid])).rows[0];
    expect([fin.work_profile, fin.cibil_score]).toEqual(["salaried", 763]);
    const card = (await db.query(`SELECT * FROM cp_feedback WHERE organization_id = $1`, [ORG])).rows[0];
    expect(card).toMatchObject({ site_visit_report_id: rid, lead_id: leadId, channel_partner_id: cpId, author_user_id: id("sm") });
    expect(pushes).toEqual([{ userId: id("sourcing"), title: "Site Visit Report" }]);
  });

  it("editing updates the same report: no second report or card, history kept, one 'updated' note", async () => {
    await as("sm");
    const first = await create();
    const rid = first.body.data.id;
    const before = (await db.query(`SELECT enquiry_snapshot, submitted_at FROM site_visit_reports WHERE id = $1`, [rid])).rows[0];
    const historyBefore = await count("site_visit_price_history");
    const flatId = first.body.data.report.flats[0].id;
    const edited = report({
      flats: [{ ...first.body.data.report.flats[0], id: flatId, quotedPrice: { amount: 82, unit: "lakh" } }],
    });
    pushes.length = 0;

    const second = await update(rid, edited, first.body.data.updatedAt);
    expect(second.status).toBe(200);
    expect(second.body.data.id).toBe(rid);
    // By design every edit of a submitted report writes an "updated" timeline note
    // (the lead tables read the latest note). Report, card and outbox do not grow.
    expect(await snapshotCounts()).toEqual({ reports: 1, flats: 1, financials: 1, cards: 1, notes: 2, outbox: 1 });
    const notes = (await db.query(`SELECT message FROM follow_ups WHERE organization_id = $1 ORDER BY id`, [ORG])).rows;
    expect(notes[0].message).toContain("submitted:");
    expect(notes[1].message).toContain("updated:");
    expect(pushes).toEqual([]);

    const after = (await db.query(`SELECT enquiry_snapshot, submitted_at FROM site_visit_reports WHERE id = $1`, [rid])).rows[0];
    expect(after.submitted_at).toEqual(before.submitted_at);
    expect(after.enquiry_snapshot.original).toEqual(before.enquiry_snapshot.original);
    expect(after.enquiry_snapshot.revision).toBe(before.enquiry_snapshot.revision + 1);
    expect(await count("site_visit_price_history")).toBe(historyBefore + 1);

    // A second save from the same stale form is refused and writes nothing.
    const stale = await update(rid, edited, first.body.data.updatedAt);
    expect(stale.status).toBe(409);
    expect((await snapshotCounts()).notes).toBe(2);
  });

  it("two identical submits at once give one report, one card and one note", async () => {
    await as("sm");
    const [a, b] = await Promise.all([create(), create()]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.data.id).toBe(b.body.data.id);
    expect(await snapshotCounts()).toEqual({ reports: 1, flats: 1, financials: 1, cards: 1, notes: 1, outbox: 1 });
  });

  // The six CRM roles against a lead they may or may not work.
  const MATRIX: [Who, { read: number; write: number; cards: number; financials: boolean }][] = [
    ["admin", { read: 200, write: 201, cards: 200, financials: true }],
    ["siteHead", { read: 200, write: 201, cards: 200, financials: true }],
    ["sm", { read: 200, write: 201, cards: 200, financials: true }],
    ["smOther", { read: 404, write: 404, cards: 404, financials: false }],
    ["receptionist", { read: 200, write: 201, cards: 403, financials: false }],
    ["hr", { read: 403, write: 403, cards: 403, financials: false }],
    ["sourcing", { read: 403, write: 403, cards: 200, financials: false }],
  ];
  it.each(MATRIX)("%s: report access, CP card access and financial visibility", async (who, expected) => {
    await as("sm");
    expect((await create()).status).toBe(201);

    await as(who);
    const read = await list();
    expect(read.status).toBe(expected.read);
    if (read.status === 200) {
      const r = read.body.data.reports[0];
      expect(r.financialsVisible).toBe(expected.financials);
      if (!expected.financials) expect(JSON.stringify(r.report.financials)).not.toMatch(SECRET);
    } else {
      expect(JSON.stringify(read.body)).not.toMatch(SECRET);
    }

    const cards = await feedback();
    expect(cards.status).toBe(expected.cards);
    // The CP card never carries the financial profile or own contribution, for anyone.
    expect(JSON.stringify(cards.body.data?.items ?? [])).not.toMatch(SECRET);
    if (who === "sourcing") expect(cards.body.data.items).toHaveLength(1);

    const before = await count("site_visit_reports");
    const wrote = await create(report({ visitDate: "2026-12-08" }));
    expect(wrote.status).toBe(expected.write);
    expect(await count("site_visit_reports")).toBe(expected.write === 201 ? before + 1 : before);
  });
});
