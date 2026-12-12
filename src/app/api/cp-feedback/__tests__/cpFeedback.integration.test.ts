// @vitest-environment node
//
// CP Feedback routes against a REAL Postgres database.
//
// The rules under test live partly in TypeScript (canReadThread, canCreateOnLead)
// and partly in SQL (readableThreadSql, the unread CTE, the triggers in the
// migration). A mocked `query` cannot tell whether the two halves agree, so this
// suite runs the routes end to end against a throwaway database.
//
// Opt-in: set CP_FEEDBACK_TEST_DATABASE_URL to a LOCAL scratch database. The
// suite refuses any non-local host. It creates minimal stand-ins for the four
// parent tables when they are missing (CREATE TABLE IF NOT EXISTS), applies the
// real migration file (idempotent), and only ever deletes rows in its own two
// organizations.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const RAW_URL = process.env.CP_FEEDBACK_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;

if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const ORG_A = "c0ffee00-0000-4000-8000-00000000000a";
const ORG_B = "c0ffee00-0000-4000-8000-00000000000b";

// User ids are fixed and high so they cannot collide with anything else.
const U = {
  admin: 970001, sam: 970002, omar: 970003, sona: 970004, sid: 970005, headB: 970006, cpUser: 970007,
} as const;
const USERS = [
  { id: U.admin, name: "Asha Admin", role: "admin", org: ORG_A },
  { id: U.sam, name: "Sam Sales", role: "sales manager", org: ORG_A },
  { id: U.omar, name: "Omar Other", role: "sales manager", org: ORG_A },
  { id: U.sona, name: "Sona Sourcing", role: "sourcing manager", org: ORG_A },
  { id: U.sid, name: "Sid Sourcing", role: "sourcing manager", org: ORG_A },
  { id: U.headB, name: "Bina Admin", role: "admin", org: ORG_B },
  { id: U.cpUser, name: "Partner Login", role: "channel partner", org: ORG_A },
];
type Who = keyof typeof U;

// ── Session + push mocks ────────────────────────────────────────────────────
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && sessionCookie ? { name: n, value: sessionCookie } : undefined),
  }),
  headers: async () => new Headers(),
}));

const pushes: { userId: number; org: string; title: string }[] = [];
vi.mock("@/lib/fcm/sendPush", () => ({
  sendPushToUser: async (userId: number | string, org: string, payload: { title: string }) => {
    pushes.push({ userId: Number(userId), org, title: payload.title });
  },
  sendPushToUsers: async () => {},
}));

async function as(who: Who) {
  const u = USERS.find((x) => x.id === U[who])!;
  const { signSession } = await import("@/lib/sessionCookie");
  const value = await signSession({ _id: String(u.id), isActive: true, name: u.name, role: u.role, org: u.org });
  if (!value) throw new Error("SESSION_SECRET missing");
  sessionCookie = value;
}

// ── Schema ──────────────────────────────────────────────────────────────────
const STUBS = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS organizations (
  id uuid PRIMARY KEY, name text, slug text, status text);
CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY, name varchar, username varchar, password varchar, role varchar,
  organization_id uuid REFERENCES organizations(id),
  password_changed_at timestamptz, sessions_revoked_at timestamptz);
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active boolean DEFAULT true;
CREATE TABLE IF NOT EXISTS channel_partners (
  id serial PRIMARY KEY, name varchar, company_name varchar, phone varchar,
  assigned_sourcing_manager_id integer, organization_id uuid REFERENCES organizations(id));
CREATE TABLE IF NOT EXISTS walkin_enquiries (
  id serial PRIMARY KEY, sr_no integer, name varchar, phone varchar,
  organization_id uuid REFERENCES organizations(id),
  channel_partner_id integer REFERENCES channel_partners(id), sourcing_manager_id integer,
  assigned_to varchar, assigned_to_user_id integer,
  assigned_receptionist varchar, assigned_receptionist_user_id integer,
  overseeing_site_head varchar, overseeing_site_head_user_id integer,
  budget varchar, sales_budget text, configuration varchar, property_type text,
  planning_purchase text, use_type text, purpose varchar, lead_interest_status text,
  loan_planned varchar, loan_planned_confirmed text, status varchar);
`;

async function cleanup(db: import("pg").Pool) {
  const orgs = [ORG_A, ORG_B];
  for (const t of ["cp_feedback_reads", "cp_feedback_reactions", "cp_feedback_replies", "cp_feedback"]) {
    await db.query(`DELETE FROM ${t} WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  }
  await db.query(`DELETE FROM walkin_enquiries WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM channel_partners WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM users WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
}

type Ids = { cp1: number; cp2: number; cp3: number; l1: number; l2: number; l3: number; l4: number };

async function seed(db: import("pg").Pool): Promise<Ids> {
  await cleanup(db);
  await db.query(
    `INSERT INTO organizations (id, name, slug, status) VALUES ($1,'A','cpfb-a','active'), ($2,'B','cpfb-b','active')`,
    [ORG_A, ORG_B]
  );
  for (const u of USERS) {
    await db.query(
      `INSERT INTO users (id, name, username, password, role, organization_id) VALUES ($1,$2,$3,'x',$4,$5)`,
      [u.id, u.name, `cpfb_${u.id}`, u.role, u.org]
    );
  }
  const cp = async (name: string, sm: number | null, org: string) =>
    (await db.query(
      `INSERT INTO channel_partners (name, company_name, phone, assigned_sourcing_manager_id, organization_id)
       VALUES ($1, $2, '9000000000', $3, $4) RETURNING id`, [name, `${name} Realty`, sm, org]
    )).rows[0].id as number;
  const cp1 = await cp("CP One", U.sona, ORG_A);
  const cp2 = await cp("CP Two", null, ORG_A);
  const cp3 = await cp("CP Three", null, ORG_B);

  const lead = async (name: string, org: string, cpId: number | null, ownerId: number | null, smId: number | null) =>
    (await db.query(
      `INSERT INTO walkin_enquiries (sr_no, name, phone, organization_id, channel_partner_id, assigned_to_user_id,
         sourcing_manager_id, configuration, budget, status, source)
       VALUES (1, $1, '9990000000', $2, $3, $4, $5, '2 BHK', '80 LAKH', 'Active',
               CASE WHEN $3::int IS NULL THEN 'Walk-in' ELSE 'Channel Partner' END) RETURNING id`,
      [name, org, cpId, ownerId, smId]
    )).rows[0].id as number;
  const l1 = await lead("Lead One", ORG_A, cp1, U.sam, null);
  const l2 = await lead("Lead Two", ORG_A, cp2, U.omar, U.sid);
  const l3 = await lead("Lead Three", ORG_A, null, U.sam, null);
  const l4 = await lead("Lead Four", ORG_B, cp3, null, null);
  return { cp1, cp2, cp3, l1, l2, l3, l4 };
}

// ── Route plumbing ──────────────────────────────────────────────────────────
type Routes = {
  list: typeof import("../route");
  one: typeof import("../[id]/route");
  replies: typeof import("../[id]/replies/route");
  reply: typeof import("../[id]/replies/[replyId]/route");
  reactions: typeof import("../[id]/reactions/route");
  read: typeof import("../read/route");
  unread: typeof import("../unread/route");
  cp: typeof import("../../channel-partners/[id]/feedback/route");
};

async function json(res: Response) {
  return { status: res.status, body: await res.json() };
}
const req = async (method: string, url: string, body?: unknown) => {
  const { NextRequest } = await import("next/server");
  return new NextRequest(`http://t${url}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
};
const ctx = <T extends object>(p: T) => ({ params: Promise.resolve(p) });

describeIfDb("CP Feedback API (real Postgres)", () => {
  let db: import("pg").Pool;
  let r: Routes;
  let ids: Ids;

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    await db.query(STUBS);
    for (const file of ["2026-12-06_cp_feedback.sql", "2026-12-06_cp_feedback_activity.sql"]) {
      const sql = fs.readFileSync(path.resolve(__dirname, "../../../../../scripts/migrations", file), "utf8");
      await db.query(sql);
      await db.query(sql); // idempotent: a second run must be a no-op, not an error
    }
    r = {
      list: await import("../route"),
      one: await import("../[id]/route"),
      replies: await import("../[id]/replies/route"),
      reply: await import("../[id]/replies/[replyId]/route"),
      reactions: await import("../[id]/reactions/route"),
      read: await import("../read/route"),
      unread: await import("../unread/route"),
      cp: await import("../../channel-partners/[id]/feedback/route"),
    };
  }, 60_000);
  afterAll(async () => {
    if (db) { await cleanup(db); await db.end(); }
  });
  beforeEach(async () => {
    ids = await seed(db);
    pushes.length = 0;
  });

  const post = async (who: Who, body: unknown) => {
    await as(who);
    return json(await r.list.POST(await req("POST", "/api/cp-feedback", body)));
  };
  const list = async (who: Who, qs: string) => {
    await as(who);
    return json(await r.list.GET(await req("GET", `/api/cp-feedback?${qs}`)));
  };
  const getOne = async (who: Who, id: string) => {
    await as(who);
    return json(await r.one.GET(await req("GET", `/api/cp-feedback/${id}`), ctx({ id })));
  };
  const addReply = async (who: Who, id: string, body: unknown) => {
    await as(who);
    return json(await r.replies.POST(await req("POST", `/api/cp-feedback/${id}/replies`, body), ctx({ id })));
  };
  const unread = async (who: Who) => {
    await as(who);
    return (await json(await r.unread.GET())).body.data as { total: number; byCp: Record<string, number>; byLead: Record<string, number> };
  };
  const samFeedback = async (comment = "CP brought a serious buyer") => {
    const res = await post("sam", { leadId: ids.l1, comment });
    expect(res.status).toBe(201);
    return res.body.data as { id: string };
  };

  // ── Create ────────────────────────────────────────────────────────────────
  it("the lead's Sales Manager creates feedback; org, author and role come from the session", async () => {
    const res = await post("sam", {
      leadId: ids.l1, comment: "  Good walk-in  ", organizationId: ORG_B, authorUserId: U.admin, authorRole: "admin",
    });
    expect(res.status).toBe(201);
    expect(res.body.data.comment).toBe("Good walk-in");
    expect(res.body.data.cp.id).toBe(ids.cp1);
    expect(res.body.data.lead).toMatchObject({ id: ids.l1, configuration: "2 BHK", budget: "80 LAKH" });
    const row = (await db.query(`SELECT organization_id, author_user_id, author_role FROM cp_feedback`)).rows;
    expect(row).toEqual([{ organization_id: ORG_A, author_user_id: U.sam, author_role: "sales manager" }]);
  });

  it("notifies the CP's Sourcing Manager, never the author", async () => {
    await samFeedback();
    await new Promise((res) => setTimeout(res, 50));
    expect(pushes.map((p) => p.userId)).toEqual([U.sona]);
    expect(pushes[0].org).toBe(ORG_A);
  });

  it("rejects creating on someone else's lead, an unlinked lead, another org's lead and a CP mismatch", async () => {
    expect((await post("sam", { leadId: ids.l2, comment: "x" })).status).toBe(403);
    expect((await post("sam", { leadId: ids.l3, comment: "x" })).status).toBe(422);
    expect((await post("sam", { leadId: ids.l4, comment: "x" })).status).toBe(404);
    expect((await post("sam", { leadId: ids.l1, cpId: ids.cp2, comment: "x" })).status).toBe(422);
    expect((await post("sam", { leadId: ids.l1, comment: "   " })).status).toBe(422);
    expect((await post("sam", { leadId: ids.l1, comment: "x".repeat(2001) })).status).toBe(422);
    expect((await db.query(`SELECT count(*)::int AS n FROM cp_feedback`)).rows[0].n).toBe(0);
  });

  it("a Sourcing Manager cannot start feedback; an Admin can (D1)", async () => {
    expect((await post("sona", { leadId: ids.l1, comment: "x" })).status).toBe(403);
    expect((await post("admin", { leadId: ids.l2, comment: "Admin note" })).status).toBe(201);
  });

  it("allows feedback on Lost and Closing leads (D4)", async () => {
    await db.query(`UPDATE walkin_enquiries SET status = 'Lost' WHERE id = $1`, [ids.l1]);
    expect((await post("sam", { leadId: ids.l1, comment: "Lost, but CP was fine" })).status).toBe(201);
  });

  // ── Visibility ────────────────────────────────────────────────────────────
  it("scopes reads: owner, CP Sourcing Manager and Admin see it; other SM and other org do not", async () => {
    const fb = await samFeedback();
    expect((await getOne("sam", fb.id)).status).toBe(200);
    expect((await getOne("sona", fb.id)).status).toBe(200);
    expect((await getOne("admin", fb.id)).status).toBe(200);
    expect((await getOne("omar", fb.id)).status).toBe(404);
    expect((await getOne("sid", fb.id)).status).toBe(404);
    expect((await getOne("headB", fb.id)).status).toBe(404);

    expect((await list("sona", `cpId=${ids.cp1}`)).body.data.items).toHaveLength(1);
    expect((await list("omar", `cpId=${ids.cp1}`)).body.data.items).toHaveLength(0);
    expect((await list("omar", `leadId=${ids.l1}`)).status).toBe(404);
    expect((await list("headB", `cpId=${ids.cp1}`)).status).toBe(404);
  });

  it("an enquiry-level Sourcing Manager sees feedback on that lead only (D2)", async () => {
    const res = await post("admin", { leadId: ids.l2, comment: "About CP Two" });
    expect(res.status).toBe(201);
    expect((await list("sid", `cpId=${ids.cp2}`)).body.data.items.map((i: { id: string }) => i.id)).toEqual([res.body.data.id]);
    expect((await list("sid", `leadId=${ids.l2}`)).body.data.items).toHaveLength(1);
    expect((await list("sid", `cpId=${ids.cp1}`)).status).toBe(404);
  });

  it("requires exactly one of cpId / leadId and a valid cursor", async () => {
    expect((await list("admin", "")).status).toBe(422);
    expect((await list("admin", `cpId=${ids.cp1}&leadId=${ids.l1}`)).status).toBe(422);
    expect((await list("admin", `cpId=${ids.cp1}&cursor=garbage`)).status).toBe(422);
  });

  it("pages newest first with a keyset cursor, without overlap", async () => {
    for (const c of ["one", "two", "three"]) await samFeedback(c);
    const p1 = await list("sam", `leadId=${ids.l1}&limit=2`);
    expect(p1.body.data.items.map((i: { comment: string }) => i.comment)).toEqual(["three", "two"]);
    expect(p1.body.data.nextCursor).toBeTruthy();
    const p2 = await list("sam", `leadId=${ids.l1}&limit=2&cursor=${p1.body.data.nextCursor}`);
    expect(p2.body.data.items.map((i: { comment: string }) => i.comment)).toEqual(["one"]);
    expect(p2.body.data.nextCursor).toBeNull();
  });

  // ── Replies, tagging, edit, delete (D3, D5) ───────────────────────────────
  it("replies can tag a message in the same thread, not one from another thread", async () => {
    const fb = await samFeedback();
    const r1 = await addReply("sona", fb.id, { comment: "Noted, will brief the CP" });
    expect(r1.status).toBe(201);
    const sonaReply = r1.body.data.replies[0];
    const r2 = await addReply("sam", fb.id, { comment: "Thanks", quotedReplyId: sonaReply.id });
    expect(r2.status).toBe(201);
    expect(r2.body.data.replies[1].quoted).toMatchObject({ id: sonaReply.id });

    const other = await samFeedback("another");
    expect((await addReply("sam", other.id, { comment: "x", quotedReplyId: sonaReply.id })).status).toBe(422);
    expect((await addReply("omar", fb.id, { comment: "x" })).status).toBe(404);
  });

  it("the author edits their own message; others cannot; Admin may delete a reply", async () => {
    const fb = await samFeedback();
    await as("sam");
    let res = await json(await r.one.PATCH(await req("PATCH", `/api/cp-feedback/${fb.id}`, { comment: "Edited" }), ctx({ id: fb.id })));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ comment: "Edited", edited: true });

    await as("sona");
    res = await json(await r.one.PATCH(await req("PATCH", `/api/cp-feedback/${fb.id}`, { comment: "Hijack" }), ctx({ id: fb.id })));
    expect(res.status).toBe(403);

    const replyId = (await addReply("sona", fb.id, { comment: "Reply" })).body.data.replies[0].id as string;
    await as("sona");
    res = await json(await r.reply.PATCH(
      await req("PATCH", `/api/cp-feedback/${fb.id}/replies/${replyId}`, { comment: "Reply v2" }), ctx({ id: fb.id, replyId })
    ));
    expect(res.status).toBe(200);
    expect(res.body.data.replies[0]).toMatchObject({ comment: "Reply v2", edited: true });

    await as("sam");
    res = await json(await r.reply.DELETE(await req("DELETE", `/x`), ctx({ id: fb.id, replyId })));
    expect(res.status).toBe(403);
    await as("admin");
    res = await json(await r.reply.DELETE(await req("DELETE", `/x`), ctx({ id: fb.id, replyId })));
    expect(res.status).toBe(200);
    expect(res.body.data.replies[0].deleted).toBe(true);
    expect(res.body.data.replies[0].comment).toBeNull();

    // The row is soft-deleted, never removed.
    expect((await db.query(`SELECT deleted_by FROM cp_feedback_replies WHERE id = $1`, [replyId])).rows[0].deleted_by).toBe(U.admin);
  });

  it("deleted feedback cannot be replied to or edited", async () => {
    const fb = await samFeedback();
    await as("sam");
    expect((await r.one.DELETE(await req("DELETE", "/x"), ctx({ id: fb.id }))).status).toBe(200);
    expect((await addReply("sona", fb.id, { comment: "x" })).status).toBe(409);
    await as("sam");
    expect((await r.one.PATCH(await req("PATCH", "/x", { comment: "y" }), ctx({ id: fb.id }))).status).toBe(409);
  });

  // ── Reactions ─────────────────────────────────────────────────────────────
  it("one reaction per user per message: set, replace, clear", async () => {
    const fb = await samFeedback();
    const react = async (who: Who, reaction: "up" | "down" | null, replyId?: string) => {
      await as(who);
      return json(await r.reactions.PUT(
        await req("PUT", `/api/cp-feedback/${fb.id}/reactions`, { reaction, replyId }), ctx({ id: fb.id })
      ));
    };
    expect((await react("sona", "up")).body.data.reactions).toEqual({ up: 1, down: 0, mine: "up" });
    expect((await react("sona", "down")).body.data.reactions).toEqual({ up: 0, down: 1, mine: "down" });
    expect((await react("sam", "down")).body.data.reactions).toEqual({ up: 0, down: 2, mine: "down" });
    expect((await react("sona", null)).body.data.reactions).toEqual({ up: 0, down: 1, mine: null });
    expect((await react("omar", "up")).status).toBe(404);

    const replyId = (await addReply("sona", fb.id, { comment: "r" })).body.data.replies[0].id as string;
    const res = await react("sam", "up", replyId);
    expect(res.body.data.replies[0].reactions).toEqual({ up: 1, down: 0, mine: "up" });
  });

  // ── Unread badges (D6) ────────────────────────────────────────────────────
  it("counts unread for participants and clears on read", async () => {
    const fb = await samFeedback();
    expect(await unread("sona")).toMatchObject({ total: 1, byCp: { [ids.cp1]: 1 }, byLead: { [ids.l1]: 1 } });
    expect((await unread("sam")).total).toBe(0);
    expect((await unread("omar")).total).toBe(0);

    await as("sona");
    const marked = await json(await r.read.POST(await req("POST", "/api/cp-feedback/read", { feedbackIds: [fb.id] })));
    expect(marked.body.data.marked).toBe(1);
    expect((await unread("sona")).total).toBe(0);

    await addReply("sona", fb.id, { comment: "seen" });
    expect((await unread("sam")).total).toBe(1);
    expect((await unread("sona")).total).toBe(0);

    // Marking a thread you cannot read is silently ignored.
    await as("omar");
    expect((await json(await r.read.POST(await req("POST", "/x", { feedbackIds: [fb.id] })))).body.data.marked).toBe(0);
  });

  // ── Database guards (the triggers, independent of the routes) ─────────────
  it("the database refuses a lead/CP mismatch, cross-org rows and changing immutable columns", async () => {
    await expect(db.query(
      `INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment)
       VALUES ($1, $2, $3, $4, 'admin', 'x')`, [ORG_A, ids.cp2, ids.l1, U.admin]
    )).rejects.toThrow();
    await expect(db.query(
      `INSERT INTO cp_feedback (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment)
       VALUES ($1, $2, $3, $4, 'admin', 'x')`, [ORG_B, ids.cp1, ids.l1, U.headB]
    )).rejects.toThrow();

    const fb = await samFeedback();
    await expect(db.query(`UPDATE cp_feedback SET author_user_id = $1 WHERE id = $2`, [U.admin, fb.id])).rejects.toThrow();
    await expect(db.query(`UPDATE cp_feedback SET lead_id = $1 WHERE id = $2`, [ids.l2, fb.id])).rejects.toThrow();
    await expect(db.query(
      `INSERT INTO cp_feedback_reactions (organization_id, feedback_id, user_id, reaction) VALUES ($1, $2, $3, 'up')`,
      [ORG_B, fb.id, U.headB]
    )).rejects.toThrow();
    await expect(db.query(
      `INSERT INTO cp_feedback_reactions (organization_id, feedback_id, user_id, reaction) VALUES ($1, $2, $3, 'meh')`,
      [ORG_A, fb.id, U.sona]
    )).rejects.toThrow();
  });
  // ══ CP-scoped route + delta sync (/api/channel-partners/{id}/feedback) ══════
  const cpGet = async (who: Who, cpId: number, qs = "") => {
    await as(who);
    return json(await r.cp.GET(await req("GET", `/api/channel-partners/${cpId}/feedback${qs ? `?${qs}` : ""}`), ctx({ id: String(cpId) })));
  };
  const cpPost = async (who: Who, cpId: number, body: unknown) => {
    await as(who);
    return json(await r.cp.POST(await req("POST", `/api/channel-partners/${cpId}/feedback`, body), ctx({ id: String(cpId) })));
  };
  const cpDelete = async (who: Who, cpId: number, feedbackId: string) => {
    await as(who);
    return json(await r.cp.DELETE(
      await req("DELETE", `/api/channel-partners/${cpId}/feedback?feedbackId=${feedbackId}`), ctx({ id: String(cpId) })
    ));
  };
  const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
  /** Move a thread's activity into the past, outside the 5-second overlap window. */
  const age = (id: string, seconds = 60) => db.query(
    `UPDATE cp_feedback SET last_activity_at = last_activity_at - make_interval(secs => $2) WHERE id = $1`, [id, seconds]
  );

  it("initial load returns the page plus a server-clock cursor and a fingerprint", async () => {
    await samFeedback("first");
    const res = await cpGet("sona", ids.cp1);
    expect(res.status).toBe(200);
    expect(res.body.data.items.map((i: { comment: string }) => i.comment)).toEqual(["first"]);
    expect(res.body.data.cursor).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(res.body.data.fingerprint).toMatch(/^[0-9a-f]{32}$/);
  });

  it("?since returns only threads with activity after the cursor (incremental, not the whole thread list)", async () => {
    const old = await samFeedback("old");
    await age(old.id);
    const { cursor } = (await cpGet("sona", ids.cp1)).body.data;
    await sleep(20);
    const fresh = await samFeedback("new");

    const delta = (await cpGet("sona", ids.cp1, `since=${encodeURIComponent(cursor)}`)).body.data;
    expect(delta.items.map((i: { id: string }) => i.id)).toEqual([fresh.id]);
    expect(delta.truncated).toBe(false);
    expect(delta.cursor > cursor).toBe(true);

    // A reply to the OLD thread moves it into the next delta, with the reply in it.
    await age(fresh.id);
    await addReply("sona", old.id, { comment: "late reply" });
    const delta2 = (await cpGet("sam", ids.cp1, `since=${encodeURIComponent(delta.cursor)}`)).body.data;
    expect(delta2.items.map((i: { id: string }) => i.id)).toEqual([old.id]);
    expect(delta2.items[0].replies.map((x: { comment: string }) => x.comment)).toEqual(["late reply"]);
  });

  it("reactions, edits and deletes also surface in the delta", async () => {
    const fb = await samFeedback();
    await age(fb.id);
    const since = encodeURIComponent((await cpGet("sona", ids.cp1)).body.data.cursor);
    expect((await cpGet("sona", ids.cp1, `since=${since}`)).body.data.items).toHaveLength(0);
    await as("sona");
    await r.reactions.PUT(await req("PUT", "/x", { reaction: "up" }), ctx({ id: fb.id }));
    expect((await cpGet("sona", ids.cp1, `since=${since}`)).body.data.items).toHaveLength(1);
  });

  it("the 5-second overlap re-sends recent threads; the cursor itself never goes backwards", async () => {
    await samFeedback("x");
    const first = (await cpGet("sona", ids.cp1)).body.data;
    // Within the overlap: the same thread comes back (the client dedupes by id).
    const again = (await cpGet("sona", ids.cp1, `since=${encodeURIComponent(first.cursor)}`)).body.data;
    expect(again.items).toHaveLength(1);
    expect(again.cursor >= first.cursor).toBe(true);
  });

  it("the fingerprint changes when something a delta cannot carry changes", async () => {
    await samFeedback();
    const before = (await cpGet("sona", ids.cp1)).body.data.fingerprint;
    await db.query(`UPDATE walkin_enquiries SET budget = '90 LAKH' WHERE id = $1`, [ids.l1]);
    const after = (await cpGet("sona", ids.cp1)).body.data.fingerprint;
    expect(after).not.toBe(before);
    // Reassigning the CP away from Sona changes what she may read: she loses access.
    await db.query(`UPDATE channel_partners SET assigned_sourcing_manager_id = NULL WHERE id = $1`, [ids.cp1]);
    expect((await cpGet("sona", ids.cp1)).status).toBe(404);
  });

  it("POST on the CP route creates feedback only for that CP's lead (IDOR)", async () => {
    const ok = await cpPost("sam", ids.cp1, { leadId: ids.l1, message: "via CP route" });
    expect(ok.status).toBe(201);
    expect(ok.body.data.cp.id).toBe(ids.cp1);
    // Lead of CP1 posted through CP2's URL: refused, nothing written.
    expect((await cpPost("admin", ids.cp2, { leadId: ids.l1, comment: "x" })).status).toBe(422);
    // Another organization's CP: 404 before anything else is looked at.
    expect((await cpPost("headB", ids.cp1, { leadId: ids.l1, comment: "x" })).status).toBe(404);
    expect((await cpPost("admin", ids.cp3, { leadId: ids.l4, comment: "x" })).status).toBe(404);
    expect((await db.query(`SELECT count(*)::int AS n FROM cp_feedback`)).rows[0].n).toBe(1);
  });

  it("rejects invalid payloads and parameters", async () => {
    expect((await cpPost("sam", ids.cp1, { leadId: ids.l1 })).status).toBe(422);
    expect((await cpPost("sam", ids.cp1, { leadId: "abc", comment: "x" })).status).toBe(422);
    expect((await cpPost("sam", ids.cp1, null)).status).toBe(422);
    expect((await cpGet("sona", ids.cp1, "since=yesterday")).status).toBe(422);
    expect((await cpGet("sona", ids.cp1, "since=2026-01-01T00:00:00Z&cursor=abc")).status).toBe(422);
    await as("sona");
    expect((await r.cp.GET(await req("GET", "/x"), ctx({ id: "abc" }))).status).toBe(400);
    expect((await cpDelete("admin", ids.cp1, "not-a-uuid")).status).toBe(422);
  });

  it("tenant isolation and role checks on the CP route", async () => {
    await samFeedback();
    expect((await cpGet("headB", ids.cp1)).status).toBe(404);
    expect((await cpGet("headB", ids.cp1, `since=${encodeURIComponent(new Date().toISOString())}`)).status).toBe(404);
    expect((await cpGet("sid", ids.cp1)).status).toBe(404);       // Sourcing Manager of neither CP nor lead
    expect((await cpGet("omar", ids.cp1)).body.data.items).toEqual([]); // Sales Manager: only own leads
    expect((await cpGet("cpUser", ids.cp1)).status).toBe(403);   // a CP account never reads feedback
    expect((await cpPost("cpUser", ids.cp1, { leadId: ids.l1, comment: "x" })).status).toBe(403);
  });

  it("DELETE: author or Admin only, pinned to the CP in the URL, soft", async () => {
    const fb = await samFeedback();
    expect((await cpDelete("sona", ids.cp1, fb.id)).status).toBe(403);
    expect((await cpDelete("omar", ids.cp1, fb.id)).status).toBe(404);
    expect((await cpDelete("headB", ids.cp1, fb.id)).status).toBe(404);
    expect((await cpDelete("admin", ids.cp2, fb.id)).status).toBe(404); // wrong CP in the URL
    const del = await cpDelete("sam", ids.cp1, fb.id);
    expect(del.status).toBe(200);
    expect(del.body.data).toMatchObject({ deleted: true, comment: null });
    expect((await cpDelete("sam", ids.cp1, fb.id)).status).toBe(409);
    expect((await db.query(`SELECT count(*)::int AS n FROM cp_feedback WHERE deleted_by = $1`, [U.sam])).rows[0].n).toBe(1);
  });

  it("transaction integrity: a rolled-back reply leaves the thread's activity untouched", async () => {
    const fb = await samFeedback();
    await age(fb.id);
    const before = (await db.query(`SELECT last_activity_at::text AS t FROM cp_feedback WHERE id = $1`, [fb.id])).rows[0].t;
    const c = await db.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `INSERT INTO cp_feedback_replies (organization_id, feedback_id, author_user_id, author_role, comment)
         VALUES ($1, $2, $3, 'sourcing manager', 'will roll back')`, [ORG_A, fb.id, U.sona]
      );
      const inside = (await c.query(`SELECT last_activity_at::text AS t FROM cp_feedback WHERE id = $1`, [fb.id])).rows[0].t;
      expect(inside).not.toBe(before); // bumped in the same transaction as the reply
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    const after = (await db.query(`SELECT last_activity_at::text AS t FROM cp_feedback WHERE id = $1`, [fb.id])).rows[0].t;
    expect(after).toBe(before);
    expect((await db.query(`SELECT count(*)::int AS n FROM cp_feedback_replies`)).rows[0].n).toBe(0);
  });

  // ── Effective Sourcing Manager (Stage 0a-1B) ──────────────────────────────
  // One rule everywhere: COALESCE(lead.sourcing_manager_id, partner's). Seed: CP One is
  // sona's, Lead One has no manager of its own (so it inherits sona).
  describe("effective Sourcing Manager ownership", () => {
    const setLeadSm = (leadId: number, sm: number | null) =>
      db.query(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [leadId, sm]);
    const leadIds = async (who: Who, qs: string) =>
      ((await list(who, qs)).body.data?.items ?? []).map((i: { id: string }) => i.id);

    it("a lead with no manager of its own is read by the partner's manager, and by nobody else", async () => {
      const fb = await samFeedback();
      expect((await getOne("sona", fb.id)).status).toBe(200);
      expect((await getOne("sid", fb.id)).status).toBe(404);
    });

    it("the lead's own manager takes precedence over the partner's: the CP-level owner loses that lead", async () => {
      const fb = await samFeedback();
      await setLeadSm(ids.l1, U.sid);
      expect((await getOne("sid", fb.id)).status).toBe(200);
      expect((await getOne("sona", fb.id)).status).toBe(404);
      expect(await leadIds("sona", `leadId=${ids.l1}`)).toEqual([]);
      expect(await leadIds("sid", `leadId=${ids.l1}`)).toEqual([fb.id]);
    });

    it("reassigning the lead moves read access: the previous owner loses it, the new one gains it", async () => {
      const fb = await samFeedback();
      await setLeadSm(ids.l1, U.sid);
      expect((await getOne("sid", fb.id)).status).toBe(200);
      await setLeadSm(ids.l1, U.sona);
      expect((await getOne("sid", fb.id)).status).toBe(404);
      expect((await getOne("sona", fb.id)).status).toBe(200);
      await setLeadSm(ids.l1, null); // back to inheriting the partner's manager
      expect((await getOne("sona", fb.id)).status).toBe(200);
      expect((await getOne("sid", fb.id)).status).toBe(404);
    });

    it("a Sourcing Manager who owns no lead of the partner is still refused the partner scope", async () => {
      await samFeedback();
      expect((await list("sid", `cpId=${ids.cp1}`)).status).toBe(404);
      await setLeadSm(ids.l1, U.sid);
      const asSid = await list("sid", `cpId=${ids.cp1}`);
      expect(asSid.status).toBe(200);
      expect(asSid.body.data.items).toHaveLength(1);
      // The CP-level owner still enters the partner, but sees only what they effectively own.
      const asSona = await list("sona", `cpId=${ids.cp1}`);
      expect(asSona.status).toBe(200);
      expect(asSona.body.data.items).toHaveLength(0);
    });

    it("unread counts follow the same rule", async () => {
      await samFeedback();
      expect((await unread("sona")).total).toBe(1);
      expect((await unread("sid")).total).toBe(0);
      await setLeadSm(ids.l1, U.sid);
      expect((await unread("sona")).total).toBe(0);
      expect((await unread("sid")).total).toBe(1);
    });

    it("marking read only works for the effective owner", async () => {
      const fb = await samFeedback();
      await setLeadSm(ids.l1, U.sid);
      await as("sona");
      expect((await json(await r.read.POST(await req("POST", "/x", { feedbackIds: [fb.id] })))).body.data.marked).toBe(0);
      await as("sid");
      expect((await json(await r.read.POST(await req("POST", "/x", { feedbackIds: [fb.id] })))).body.data.marked).toBe(1);
    });

    it("push goes to the lead's effective manager only, not to every manager of the partner", async () => {
      await setLeadSm(ids.l1, U.sid);
      await samFeedback();
      await new Promise((res) => setTimeout(res, 50));
      expect(pushes.map((p) => p.userId)).toEqual([U.sid]);
    });

    it("a deactivated Sourcing Manager is not a destination: the send is refused and nothing is stored or pushed", async () => {
      await db.query(`UPDATE users SET is_active = false WHERE id = $1`, [U.sona]);
      const res = await post("sam", { leadId: ids.l1, comment: "to nobody" });
      expect(res.status).toBe(422);
      expect(res.body.message).toMatch(/no longer active/i);
      expect(await rowCount(ids.l1)).toBe(0);
      await new Promise((res2) => setTimeout(res2, 50));
      expect(pushes).toEqual([]);
    });

    // ── Composer routing: what a CP Feedback send is allowed to be (server-side re-validation) ──
    const rowCount = async (leadId: number) =>
      Number((await db.query(`SELECT count(*) FROM cp_feedback WHERE lead_id = $1`, [leadId])).rows[0].count);

    it("a lead that did not come through a Channel Partner cannot receive a CP Feedback thread", async () => {
      await db.query(`UPDATE walkin_enquiries SET channel_partner_id = NULL, source = 'Walk-in' WHERE id = $1`, [ids.l1]);
      const res = await post("admin", { leadId: ids.l1, comment: "generic lead" });
      expect(res.status).toBe(422);
      expect(await rowCount(ids.l1)).toBe(0);
    });

    it("a generic lead that merely HAS a directly assigned Sourcing Manager is still generic", async () => {
      await db.query(`UPDATE walkin_enquiries SET channel_partner_id = NULL, source = 'Digital', sourcing_manager_id = $2 WHERE id = $1`, [ids.l1, U.sid]);
      const res = await post("admin", { leadId: ids.l1, comment: "x" });
      expect(res.status).toBe(422);
      expect(await rowCount(ids.l1)).toBe(0);
      await new Promise((res2) => setTimeout(res2, 50));
      expect(pushes).toEqual([]);
    });

    it("a partner link with a non-CP source is not CP origin either (never silently promoted)", async () => {
      await db.query(`UPDATE walkin_enquiries SET source = 'Hoarding' WHERE id = $1`, [ids.l1]);
      expect((await post("admin", { leadId: ids.l1, comment: "x" })).status).toBe(422);
      await db.query(`UPDATE walkin_enquiries SET source = 'CP' WHERE id = $1`, [ids.l1]); // bulk-import spelling
      expect((await post("admin", { leadId: ids.l1, comment: "x" })).status).toBe(201);
    });

    it("no effective Sourcing Manager at all: refused", async () => {
      await db.query(`UPDATE channel_partners SET assigned_sourcing_manager_id = NULL WHERE id = $1`, [ids.cp1]);
      const res = await post("sam", { leadId: ids.l1, comment: "x" });
      expect(res.status).toBe(422);
      expect(res.body.message).toMatch(/No Sourcing Manager is assigned/i);
      expect(await rowCount(ids.l1)).toBe(0);
    });

    it("a lead-level assignee from another organization, or one who is not a Sourcing Manager, is no destination", async () => {
      await db.query(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [ids.l1, U.headB]); // org B user
      expect((await post("sam", { leadId: ids.l1, comment: "x" })).status).toBe(422);
      await db.query(`UPDATE walkin_enquiries SET sourcing_manager_id = $2 WHERE id = $1`, [ids.l1, U.admin]); // same org, wrong role
      expect((await post("sam", { leadId: ids.l1, comment: "x" })).status).toBe(422);
      expect(await rowCount(ids.l1)).toBe(0);
    });

    it("the recipient the sender was shown must still be the effective owner: lead-level beats the partner's", async () => {
      await setLeadSm(ids.l1, U.sid);
      const stale = await post("sam", { leadId: ids.l1, comment: "to Sona?", expectSourcingManagerId: U.sona });
      expect(stale.status).toBe(409);
      expect(await rowCount(ids.l1)).toBe(0);
      const ok = await post("sam", { leadId: ids.l1, comment: "to Sid", expectSourcingManagerId: U.sid });
      expect(ok.status).toBe(201);
      await new Promise((res) => setTimeout(res, 50));
      expect(pushes.map((p) => p.userId)).toEqual([U.sid]);
      expect(await rowCount(ids.l1)).toBe(1);
    });

    it("partner-level assignment is the fallback when the lead has none", async () => {
      const ok = await post("sam", { leadId: ids.l1, comment: "fallback", expectSourcingManagerId: U.sona });
      expect(ok.status).toBe(201);
      await new Promise((res) => setTimeout(res, 50));
      expect(pushes.map((p) => p.userId)).toEqual([U.sona]);
    });

    it("reassignment between render and send: the previous owner is not notified", async () => {
      await setLeadSm(ids.l1, U.sid); // shown as Sona, now Sid
      const stale = await post("sam", { leadId: ids.l1, comment: "late", expectSourcingManagerId: U.sona });
      expect(stale.status).toBe(409);
      await new Promise((res) => setTimeout(res, 50));
      expect(pushes).toEqual([]);
    });

    it("a lead whose partner belongs to another organization has no Sourcing Manager owner", async () => {
      // Lead Four's partner (CP Three) is in org B. Point org A's lead at it and give it
      // org A's manager: the organization-scoped join must discard that partner entirely.
      await db.query(`UPDATE channel_partners SET assigned_sourcing_manager_id = $2 WHERE id = $1`, [ids.cp3, U.sona]);
      await db.query(`UPDATE walkin_enquiries SET channel_partner_id = NULL WHERE id = $1`, [ids.l3]);
      const { rows } = await db.query(
        `SELECT COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id) AS owner
           FROM walkin_enquiries w
           LEFT JOIN channel_partners cp ON cp.id = $2 AND cp.organization_id = w.organization_id
          WHERE w.id = $1`, [ids.l3, ids.cp3]);
      expect(rows[0].owner).toBeNull();
    });
  });
});
