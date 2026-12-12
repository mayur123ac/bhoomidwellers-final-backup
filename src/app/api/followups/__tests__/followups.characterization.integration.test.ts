// @vitest-environment node
//
// GET and POST /api/followups.
//
// History: this file was written as the Phase 0a-1 BASELINE (87/87 on two fresh
// databases) and pinned the behaviour of the day, including the behaviour 0a-1A
// then changed. Stage 0a-1A has now moved the GET expectations below on purpose:
//
//   GET /api/followups and GET /api/leads/[id]/follow-ups (surface A, plan 11.8)
//     admin, site head   unchanged: the whole organization
//     receptionist       unchanged: decision D12 is open, so today's read stays
//     sales manager      0a-1A: only leads they may edit; another lead is a 404
//     HR, sourcing mgr   0a-1A: 403 FORBIDDEN (was 200, every follow-up in the org)
//     the four roles outside the six, and the platform Super Admin
//                        0a-1A: 403 ROLE_NOT_SUPPORTED (Super Admin was a 500)
//     the lead route     0a-1A: now answers for the lead in the URL only
//
// Everything else here still pins today's behaviour, deliberately unchanged in
// 0a-1A: the POST matrix and validation (0a-2), and the full-payload realtime
// broadcasts (decision D19, not approved).
//
// Opt-in: set FOLLOWUPS_TEST_DATABASE_URL to a LOCAL disposable database restored
// from the test-branch schema. Any non-local host is refused and the suite skips.
// Only this suite's two organizations (and its one org-less Super Admin) are
// written, and they are deleted before every case and afterwards.
//
// Real: the routes, requireSession, tenant resolution, Postgres, the deal-stage
// outbox writer. Mocked: the session cookie source (next/headers) and outbound
// effects only (Supabase broadcast, FCM push).
//
// Set FOLLOWUPS_OBS_FILE to write the observation table (one line per case, no
// ids, timestamps or names) for run-to-run and before/after comparison.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { gunzipSync } from "node:zlib";
import {
  ORG_A, ORG_B, USERS, CALLERS, lead, user, labelOf, cleanup, seed, seedCallSession,
  observe, writeObservations, leadSet, shapeOf, CALL_SESSION_ID, type Who,
} from "./followupsHarness";

const RAW_URL = process.env.FOLLOWUPS_TEST_DATABASE_URL;
const TEST_DB = (() => {
  if (!RAW_URL) return undefined;
  const host = new URL(RAW_URL).hostname;
  return host === "localhost" || host === "127.0.0.1" ? RAW_URL : undefined;
})();
const describeIfDb = TEST_DB ? describe : describe.skip;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.SESSION_SECRET ||= "integration-test-secret-not-a-real-one";

const h = vi.hoisted(() => ({
  cookie: undefined as string | undefined,
  broadcastToOrg: vi.fn(async (..._args: unknown[]) => undefined),
  broadcastToUser: vi.fn(async (..._args: unknown[]) => undefined),
  pushFollowUp: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && h.cookie ? { name: n, value: h.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/supabase/broadcast", () => ({
  broadcastToOrg: h.broadcastToOrg,
  broadcastToUser: h.broadcastToUser,
}));
vi.mock("@/lib/fcm/feedPushHandler", () => ({
  pushFollowUp: h.pushFollowUp,
  pushNewLead: vi.fn(async () => undefined),
  pushSiteVisit: vi.fn(async () => undefined),
}));

type Caller = Who | "noCookie";

/**
 * Switch the signed-in user. The revocation cache (15 s, serverAuth.ts) is
 * cleared for every seeded user on EVERY switch, unconditionally, so a cached
 * entry can never decide a role-matrix result.
 */
async function signIn(who: Caller) {
  const { invalidateRevocationCache } = await import("@/lib/serverAuth");
  for (const u of USERS) invalidateRevocationCache(u.id);
  if (who === "noCookie") {
    h.cookie = undefined;
    return;
  }
  const u = user(who);
  const { signSession } = await import("@/lib/sessionCookie");
  h.cookie = (await signSession({
    _id: String(u.id), isActive: true, name: u.name, role: u.role,
    ...(u.org ? { org: u.org } : {}),
  }))!;
}

type Exp = [status: number, leads: string, rows: number];
const A_ALL: Exp = [200, "L1,L2,L3,LG", 27];
const A_L1: Exp = [200, "L1", 3];
const NONE: Exp = [200, "none", 0];
const REFUSED_500: Exp = [500, "-", 0];
const REFUSED_401: Exp = [401, "-", 0];
const REFUSED_403: Exp = [403, "-", 0];
const NOT_FOUND_404: Exp = [404, "-", 0];
const MODES = [
  { mode: "org", qs: () => "" },
  { mode: "lead=L1", qs: () => `?lead_id=${lead("L1").id}` },
  { mode: "lead=LB", qs: () => `?lead_id=${lead("LB").id}` },
  { mode: "assignedToMe", qs: () => "?assignedToMe=1" },
] as const;
type Mode = (typeof MODES)[number]["mode"];

/** An org-A staff user with org-wide read: org-scoped only; assignedToMe uses assigned_to_user_id. */
const orgAUser = (mine: Exp = NONE): Record<Mode, Exp> =>
  ({ org: A_ALL, "lead=L1": A_L1, "lead=LB": NONE, assignedToMe: mine });

/** A caller the 0a-1A gate refuses on every mode. */
const refused = (e: Exp = REFUSED_403): Record<Mode, Exp> =>
  ({ org: e, "lead=L1": e, "lead=LB": e, assignedToMe: e });

/** GET /api/followups result for each caller × mode, after 0a-1A. */
const GET_0A1A: Record<Caller, Record<Mode, Exp>> = {
  admin: orgAUser(),
  siteHead: orgAUser(),
  // Sales Managers: only leads canEditLead allows. Another lead (L1 for smOther, LB for both) is a 404.
  smOwner: { org: A_L1, "lead=L1": A_L1, "lead=LB": NOT_FOUND_404, assignedToMe: A_L1 },
  smOther: {
    org: [200, "L2,LG", 22], "lead=L1": NOT_FOUND_404, "lead=LB": NOT_FOUND_404,
    assignedToMe: [200, "L2,LG", 22],
  },
  receptionist: orgAUser(), // D12 is open: today's org-wide read is preserved
  // HR and the Sourcing Manager are CRM roles without general follow-up access.
  sourcing: refused(),
  hr: refused(),
  // Values outside the six roles: refused by the central gate, never read.
  seniorSm: refused(),
  caller: refused(),
  closing: refused(),
  // Platform Super Admin: no organization. Was a 500; now a 403.
  superAdmin: refused(),
  adminB: { org: [200, "LB", 2], "lead=L1": NONE, "lead=LB": [200, "LB", 2], assignedToMe: NONE },
  noCookie: refused(REFUSED_401),
};

/** GET /api/leads/[id]/follow-ups result ([id] = L1), after 0a-1A: the route answers for L1 only. */
const LEAD_ROUTE_0A1A: Record<Caller, Exp> = {
  admin: A_L1, siteHead: A_L1, smOwner: A_L1, receptionist: A_L1,
  smOther: NOT_FOUND_404,
  seniorSm: REFUSED_403, caller: REFUSED_403, closing: REFUSED_403, sourcing: REFUSED_403, hr: REFUSED_403,
  superAdmin: REFUSED_403,
  adminB: NONE, // L1 is not in org B: nothing, not org B's own follow-ups
  noCookie: REFUSED_401,
};

/** The 403 code each refused caller gets: a CRM role without access vs a value outside the six. */
const REFUSAL_CODE: Partial<Record<Caller, string>> = {
  sourcing: "FORBIDDEN", hr: "FORBIDDEN",
  seniorSm: "ROLE_NOT_SUPPORTED", caller: "ROLE_NOT_SUPPORTED", closing: "ROLE_NOT_SUPPORTED",
  superAdmin: "ROLE_NOT_SUPPORTED",
};

/**
 * What followup.created carries on the organization channel since 0a-1B: identifiers
 * only. Before, it was the whole FollowUpPayload (message text, names, recipient ids,
 * the call's dialled number), delivered to every browser of the organization.
 */
const FULL_PAYLOAD_KEYS = "followUpId,leadId";

const GENERIC_GET_500 = "Failed to fetch messages";

describeIfDb("GET/POST /api/followups — characterization of today's behaviour (real Postgres)", () => {
  let db: import("pg").Pool;
  let fu: typeof import("../route");
  let leadRoute: typeof import("../../leads/[id]/follow-ups/route");
  let completeRoute: typeof import("../../call-sessions/[id]/complete/route");

  const count = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, params)).rows[0].n);
  const rowFor = async (id: string | number) =>
    (await db.query(`SELECT * FROM follow_ups WHERE id = $1`, [id])).rows[0];
  const orgAFollowUps = () => count(`SELECT count(*) n FROM follow_ups WHERE organization_id = $1`, [ORG_A]);
  const allFollowUps = () => count(`SELECT count(*) n FROM follow_ups WHERE organization_id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
  const outboxFor = (eventType: string, followUpId: number | string) =>
    count(`SELECT count(*) n FROM deal_stage_outbox WHERE event_key = $1`, [`${eventType}:follow_ups:${followUpId}`]);
  const allOutbox = () => count(`SELECT count(*) n FROM deal_stage_outbox WHERE organization_id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);

  async function getFollowups(qs: string, opts: { gzip?: boolean } = {}) {
    const res = await fu.GET(new Request(`http://t/api/followups${qs}`, {
      headers: opts.gzip ? { "accept-encoding": "gzip" } : {},
    }));
    const enc = res.headers.get("content-encoding");
    const buf = Buffer.from(await res.arrayBuffer());
    const text = enc === "gzip" ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
    return { status: res.status, enc, bytes: Buffer.byteLength(text), body: JSON.parse(text) };
  }

  async function postFollowup(body: Record<string, unknown>) {
    const res = await fu.POST(new Request("http://t/api/followups", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: await res.json() };
  }

  /** The broadcastToOrg calls for followup.created, with each payload as it goes on the wire. */
  const followUpBroadcasts = () =>
    h.broadcastToOrg.mock.calls
      .filter((c) => c[1] === "followup.created")
      .map((c) => ({ org: c[0] as string, followUp: JSON.parse(JSON.stringify(c[2])) }));

  const pushRecipients = () =>
    h.pushFollowUp.mock.calls.map((c) => USERS.find((u) => u.id === Number(c[1]))?.key ?? `?${c[1]}`).join(",") || "none";

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    fu = await import("../route");
    leadRoute = await import("../../leads/[id]/follow-ups/route");
    completeRoute = await import("../../call-sessions/[id]/complete/route");
  }, 60_000);

  afterAll(async () => {
    writeObservations();
    if (!db) return;
    await cleanup(db);
    await db.end();
    const { getPool } = await import("@/lib/db");
    await getPool().end().catch(() => {});
  });

  beforeEach(async () => {
    await cleanup(db);
    await seed(db);
    h.broadcastToOrg.mockClear();
    h.broadcastToUser.mockClear();
    h.pushFollowUp.mockClear();
    await signIn("noCookie");
  });

  // ── GET /api/followups: role × mode ───────────────────────────────────────

  describe("GET /api/followups role × mode", () => {
    for (const caller of CALLERS) {
      for (const m of MODES) {
        const [status, leads, rows] = GET_0A1A[caller][m.mode];
        it(`${caller} · ${m.mode} → ${status} ${leads} (${rows} rows)`, async () => {
          await signIn(caller);
          const r = await getFollowups(m.qs());
          const data: any[] = Array.isArray(r.body.data) ? r.body.data : [];
          observe({
            group: "GET /api/followups", caller, mode: m.mode, status: r.status,
            rows: r.status === 200 ? data.length : "-", leads: r.status === 200 ? leadSet(data) : "-",
            encoding: r.enc ?? "none", msg: r.status === 200 ? "-" : r.body.message,
          });
          expect(r.status).toBe(status);
          expect(r.enc).toBeNull();
          if (status === 200) {
            expect(r.body.success).toBe(true);
            expect(data.length).toBe(rows);
            expect(leadSet(data)).toBe(leads);
          } else {
            expect(r.body.success).toBe(false);
            if (status === 500) expect(r.body.message).toBe(GENERIC_GET_500);
            if (status === 403) expect(r.body.code).toBe(REFUSAL_CODE[caller]);
            if (status === 404) expect(r.body.message).toBe("Lead not found");
            // A refused or not-found answer carries no follow-up rows at all.
            if (status !== 200) expect(Array.isArray(r.body.data) ? r.body.data.length : 0).toBe(0);
          }
        });
      }
    }
  });

  it("GET /api/followups DTO: keys and value types of one row", async () => {
    await signIn("admin");
    const r = await getFollowups(`?lead_id=${lead("L1").id}`);
    const shape = shapeOf(r.body.data[0]);
    observe({ group: "GET /api/followups DTO", caller: "admin", mode: "lead=L1", status: r.status, shape });
    expect(shape).toBe(
      "_id:string,leadId:string,salesManagerName:string,createdBy:string,message:string," +
      "siteVisitDate:null,createdAt:string,followUpType:string,createdByRole:null,sentToRole:null," +
      "sentToUserId:null,parentFollowUpId:null,readAt:null"
    );
  });

  it("GET /api/followups gzip: one lead above 2,048 bytes, accept-encoding gzip → compressed", async () => {
    await signIn("admin");
    const r = await getFollowups(`?lead_id=${lead("LG").id}`, { gzip: true });
    observe({
      group: "GET /api/followups gzip", caller: "admin", mode: "lead=LG", status: r.status,
      encoding: r.enc ?? "none", rows: r.body.data.length, over2048: r.bytes >= 2048,
    });
    expect(r.status).toBe(200);
    expect(r.bytes).toBeGreaterThanOrEqual(2048);
    expect(r.enc).toBe("gzip");
    expect(r.body.data).toHaveLength(20);
    expect(leadSet(r.body.data)).toBe("LG");
  });

  // ── GET /api/leads/[id]/follow-ups ────────────────────────────────────────

  describe("GET /api/leads/[id]/follow-ups ([id] = L1)", () => {
    for (const caller of CALLERS) {
      const [status, leads, rows] = LEAD_ROUTE_0A1A[caller];
      it(`${caller} → ${status} ${leads} (${rows} rows)`, async () => {
        await signIn(caller);
        // 0a-1A: the handler reads [id] and answers for that lead only.
        const res = await leadRoute.GET(
          new Request("http://t/api/leads/x/follow-ups"),
          { params: Promise.resolve({ id: String(lead("L1").id) }) },
        );
        const body = await res.json();
        const data: any[] = Array.isArray(body.data) ? body.data : [];
        const rawError = res.status === 500 && body.message !== GENERIC_GET_500;
        observe({
          group: "GET /api/leads/[id]/follow-ups", caller, mode: "id=L1", status: res.status,
          rows: res.status === 200 ? data.length : "-", leads: res.status === 200 ? leadSet(data) : "-",
          keys: data[0] ? Object.keys(data[0]).join(",") : "-", rawErrorText: rawError,
        });
        expect(res.status).toBe(status);
        if (status === 200) {
          expect(data.length).toBe(rows);
          expect(leadSet(data)).toBe(leads);
          if (rows > 0) {
            expect(Object.keys(data[0]).join(",")).toBe("_id,leadId,salesManagerName,createdBy,message,siteVisitDate,createdAt");
          }
        }
        if (status === 403) expect(body.code).toBe(REFUSAL_CODE[caller]);
        if (status !== 200) expect(Array.isArray(body.data) ? body.data.length : 0).toBe(0);
      });
    }
  });

  // ── 0a-1A: the read-receipt and unread-count routes ────────────────────────
  // Both belong to the general follow-up API, so HR, Sourcing Managers and the
  // values outside the six roles are refused; the four staff roles are unchanged.

  describe("PATCH /api/followups/read and GET /api/followups/unread-count (0a-1A gate)", () => {
    const ALLOWED: Caller[] = ["admin", "siteHead", "smOwner", "smOther", "receptionist", "adminB"];
    const REFUSED: Caller[] = ["hr", "sourcing", "seniorSm", "caller", "closing", "superAdmin"];

    for (const caller of [...ALLOWED, ...REFUSED, "noCookie" as Caller]) {
      const want = caller === "noCookie" ? 401 : REFUSED.includes(caller) ? 403 : 200;
      it(`${caller} → ${want} on both routes`, async () => {
        const readRoute = await import("../read/route");
        const unreadRoute = await import("../unread-count/route");
        await signIn(caller);
        const rd = await readRoute.PATCH(new (await import("next/server")).NextRequest("http://t/api/followups/read", {
          method: "PATCH", headers: { "content-type": "application/json" },
          body: JSON.stringify({ leadId: lead("L1").id }),
        }));
        const un = await unreadRoute.GET(new (await import("next/server")).NextRequest("http://t/api/followups/unread-count"));
        const rdBody = await rd.json();
        const unBody = await un.json();
        expect(rd.status).toBe(want);
        expect(un.status).toBe(want);
        if (want === 403) {
          expect(rdBody.code).toBe(REFUSAL_CODE[caller]);
          expect(unBody.code).toBe(REFUSAL_CODE[caller]);
          expect(unBody.leads).toBeUndefined();
        }
      });
    }
  });

  // ── POST /api/followups: plain note on L1, role matrix ─────────────────────

  /** TODAY's POST result per caller, for a plain note on L1 (owner: smOwner). */
  const POST_TODAY: Record<Caller, { status: number; push: string }> = {
    admin: { status: 201, push: "smOwner" },
    siteHead: { status: 201, push: "smOwner" },
    smOwner: { status: 201, push: "none" }, // the lead's own manager is not pushed
    smOther: { status: 404, push: "none" }, // 0a-2: not the owner of L1
    seniorSm: { status: 403, push: "none" },
    receptionist: { status: 201, push: "smOwner" }, // D12 preserved
    sourcing: { status: 403, push: "none" },
    caller: { status: 403, push: "none" },
    closing: { status: 403, push: "none" },
    hr: { status: 403, push: "none" },
    superAdmin: { status: 403, push: "none" },
    adminB: { status: 404, push: "none" }, // L1 is not in org B
    noCookie: { status: 401, push: "none" },
  };

  describe("POST /api/followups plain note on L1", () => {
    for (const caller of CALLERS) {
      const exp = POST_TODAY[caller];
      it(`${caller} → ${exp.status}, push ${exp.push}`, async () => {
        await signIn(caller);
        const before = await allFollowUps();
        const outboxBefore = await allOutbox();
        const name = caller === "noCookie" ? "Nobody" : user(caller).name;
        const r = await postFollowup({
          leadId: String(lead("L1").id), salesManagerName: name, createdBy: "admin",
          message: "Characterization note", siteVisitDate: null,
        });
        const inserted = (await allFollowUps()) - before;
        const outbox = r.status === 201 ? await outboxFor("follow_up_created", r.body.data._id) : (await allOutbox()) - outboxBefore;
        const casts = followUpBroadcasts();
        observe({
          group: "POST /api/followups", caller, mode: "note on L1", status: r.status, inserted, outbox,
          push: pushRecipients(), broadcasts: casts.length,
          broadcastKeys: casts[0] ? Object.keys(casts[0].followUp).join(",") : "-",
          msg: r.status === 201 ? "-" : r.body.message,
        });
        expect(r.status).toBe(exp.status);
        expect(pushRecipients()).toBe(exp.push);
        if (exp.status === 201) {
          expect(inserted).toBe(1);
          expect(outbox).toBe(1);
          expect(casts).toHaveLength(1);
          expect(casts[0].org).toBe(ORG_A);
          expect(Object.keys(casts[0].followUp).join(",")).toBe(FULL_PAYLOAD_KEYS);
          expect(labelOf(r.body.data.leadId)).toBe("L1");
        } else {
          expect(inserted).toBe(0);
          expect(outbox).toBe(0);
          expect(casts).toHaveLength(0);
        }
      });
    }
  });

  it("POST repeated clientMessageId: one row, one outbox event, but broadcast and push fire again", async () => {
    await signIn("admin");
    const body = {
      leadId: String(lead("L1").id), salesManagerName: user("admin").name, createdBy: "admin",
      message: "Retry probe", siteVisitDate: null, clientMessageId: "fuchar-cmid-1",
    };
    const first = await postFollowup(body);
    const second = await postFollowup(body);
    const rows = await count(`SELECT count(*) n FROM follow_ups WHERE organization_id = $1 AND client_message_id = $2`, [ORG_A, "fuchar-cmid-1"]);
    const outbox = await outboxFor("follow_up_created", first.body.data._id);
    const casts = followUpBroadcasts();
    observe({
      group: "POST clientMessageId retry", caller: "admin", mode: "same cmid twice",
      status: `${first.status},${second.status}`, sameId: first.body.data._id === second.body.data._id,
      rows, outbox, broadcasts: casts.length, push: pushRecipients(),
      broadcastKeys: Object.keys(casts[0].followUp).join(","),
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.data._id).toBe(first.body.data._id);
    expect(rows).toBe(1);
    expect(outbox).toBe(1);
    expect(casts).toHaveLength(2);
    expect(pushRecipients()).toBe("smOwner,smOwner");
    expect(Object.keys(casts[0].followUp).join(",")).toBe(`${FULL_PAYLOAD_KEYS},clientMessageId`);
    expect(casts[0].followUp.clientMessageId).toBe("fuchar-cmid-1");
  });

  describe("POST message validation (0a-2)", () => {
    const CASES: { name: string; message: unknown; status: number; inserted: number }[] = [
      { name: "whitespace-only message", message: "   ", status: 400, inserted: 0 },
      { name: "empty-string message", message: "", status: 400, inserted: 0 },
      { name: "non-string message", message: 42, status: 400, inserted: 0 },
      { name: "missing message", message: undefined, status: 400, inserted: 0 },
    ];
    for (const c of CASES) {
      it(`${c.name} → ${c.status}`, async () => {
        await signIn("admin");
        const before = await orgAFollowUps();
        const r = await postFollowup({
          leadId: String(lead("L1").id), salesManagerName: user("admin").name, createdBy: "admin",
          ...(c.message === undefined ? {} : { message: c.message }), siteVisitDate: null,
        });
        const inserted = (await orgAFollowUps()) - before;
        observe({ group: "POST validation", caller: "admin", mode: c.name, status: r.status, inserted });
        expect(r.status).toBe(c.status);
        expect(inserted).toBe(c.inserted);
      });
    }
  });

  describe("POST hardening (0a-2)", () => {
    it("empty message is accepted only for an attachment-only send (hasAttachments: true)", async () => {
      await signIn("admin");
      const before = await orgAFollowUps();
      const r = await postFollowup({ leadId: String(lead("L1").id), message: "", hasAttachments: true });
      expect(r.status).toBe(201);
      expect((await orgAFollowUps()) - before).toBe(1);
      const bad = await postFollowup({ leadId: String(lead("L1").id), message: "  ", hasAttachments: "yes" });
      expect(bad.status).toBe(400);
    });

    it("author comes from the session: forged names, role and org in the body are ignored", async () => {
      await signIn("smOwner");
      const r = await postFollowup({
        leadId: String(lead("L1").id), salesManagerName: "Forged Admin", createdBy: "Forged Admin",
        created_by_id: user("admin").id, created_by_role: "admin", organization_id: ORG_B, organizationId: ORG_B,
        message: "Forged author probe",
      });
      expect(r.status).toBe(201);
      const row = await rowFor(r.body.data._id);
      expect(row.created_by_name).toBe(user("smOwner").name);
      expect(row.created_by_id).toBe(user("smOwner").id);
      expect(row.created_by_role).toBeNull();
      expect(row.organization_id).toBe(ORG_A);
      expect(r.body.data.salesManagerName).toBe(user("smOwner").name);
    });

    it("cross-tenant lead id is 404 and writes nothing", async () => {
      await signIn("admin");
      const before = await allFollowUps();
      const r = await postFollowup({ leadId: String(lead("LB").id), message: "x-tenant" });
      expect(r.status).toBe(404);
      expect((await allFollowUps()) - before).toBe(0);
    });

    it("malformed lead ids are 400", async () => {
      await signIn("admin");
      for (const leadId of ["abc", "-1", "0", "1.5", { a: 1 }, [1]]) {
        const r = await postFollowup({ leadId, message: "bad id" });
        expect(r.status).toBe(400);
      }
    });

    it("a clientMessageId already used on another lead cannot return that row", async () => {
      await signIn("admin");
      const first = await postFollowup({ leadId: String(lead("L1").id), message: "first", clientMessageId: "fu-0a2-cmid" });
      expect(first.status).toBe(201);
      const forged = await postFollowup({ leadId: String(lead("L2").id), message: "forged", clientMessageId: "fu-0a2-cmid" });
      expect(forged.status).toBe(409);
      expect(JSON.stringify(forged.body)).not.toContain("first");
      const rows = await count(`SELECT count(*) n FROM follow_ups WHERE organization_id = $1 AND client_message_id = $2`, [ORG_A, "fu-0a2-cmid"]);
      expect(rows).toBe(1);
    });

    it("a clientMessageId used by another author on the same lead is 409", async () => {
      await signIn("admin");
      const first = await postFollowup({ leadId: String(lead("L1").id), message: "first", clientMessageId: "fu-0a2-cmid2" });
      expect(first.status).toBe(201);
      await signIn("siteHead");
      const other = await postFollowup({ leadId: String(lead("L1").id), message: "second", clientMessageId: "fu-0a2-cmid2" });
      expect(other.status).toBe(409);
    });
  });

  // ── Realtime: what goes to every browser on org:<id> (ids only since 0a-1B) ──

  describe("Realtime followup.created payloads (whole-org channel)", () => {
    it("plain note: identifiers only, no message text and no name", async () => {
      await signIn("smOwner");
      const r = await postFollowup({
        leadId: String(lead("L1").id), salesManagerName: user("smOwner").name, createdBy: "sales",
        message: "Leak probe text", siteVisitDate: null,
      });
      const casts = followUpBroadcasts();
      const p = casts[0].followUp;
      observe({
        group: "Realtime payload", caller: "smOwner", mode: "plain note", status: r.status, broadcasts: casts.length,
        channel: casts[0].org === ORG_A ? "org:A" : "other", keys: Object.keys(p).join(","),
        carriesMessage: p.message === "Leak probe text", carriesName: p.salesManagerName === user("smOwner").name,
      });
      expect(r.status).toBe(201);
      expect(casts).toHaveLength(1);
      expect(casts[0].org).toBe(ORG_A);
      expect(Object.keys(p).join(",")).toBe(FULL_PAYLOAD_KEYS);
      expect(JSON.stringify(casts)).not.toContain("Leak probe text");
      expect(JSON.stringify(casts)).not.toContain(user("smOwner").name);
      expect(labelOf(p.leadId)).toBe("L1");
      expect(p.followUpId).toBe(r.body.data._id);
      expect(h.broadcastToUser).not.toHaveBeenCalled();
    });

    it("receiving the signal grants nothing: the refetch is authorized per caller", async () => {
      await signIn("admin");
      const r = await postFollowup({
        leadId: String(lead("L1").id), salesManagerName: user("admin").name, createdBy: "admin",
        message: "Refetch probe", siteVisitDate: null,
      });
      const signal = followUpBroadcasts()[0];
      expect(Object.keys(signal.followUp).join(",")).toBe(FULL_PAYLOAD_KEYS);
      const id = signal.followUp.followUpId;
      expect(id).toBe(r.body.data._id);
      // Every browser of org A got this signal. What each caller can then fetch:
      const expected: Record<string, "yes" | "no"> = {
        admin: "yes", siteHead: "yes", smOwner: "yes", receptionist: "yes",   // receptionist: org-wide read kept (D12)
        smOther: "no", hr: "no", sourcing: "no", seniorSm: "no", caller: "no", adminB: "no",
      };
      for (const [who, want] of Object.entries(expected)) {
        await signIn(who as any);
        const got = await getFollowups(`?lead_id=${lead("L1").id}`);
        const has = Array.isArray(got.body.data) && got.body.data.some((x: any) => String(x._id) === id);
        expect(has ? "yes" : "no", who).toBe(want);
        if (want === "no") expect(JSON.stringify(got.body)).not.toContain("Refetch probe");
      }
    });

    it("internal message and SM reply: both signal by id only, nothing of their content or recipient", async () => {
      await signIn("receptionist");
      const im = await postFollowup({
        leadId: String(lead("L1").id), message: "Internal probe", follow_up_type: "internal_message",
      });
      await signIn("smOwner");
      const reply = await postFollowup({
        leadId: String(lead("L1").id), message: "Reply probe", follow_up_type: "sm_reply",
        parent_follow_up_id: im.body.follow_up_id,
      });
      const casts = followUpBroadcasts();
      const outbox = await allOutbox();
      for (const [i, kind] of ["internal_message", "sm_reply"].entries()) {
        observe({
          group: "Realtime payload", caller: i === 0 ? "receptionist" : "smOwner", mode: kind,
          status: i === 0 ? im.status : reply.status, broadcasts: casts.length,
          keys: casts[i] ? Object.keys(casts[i].followUp).join(",") : "-",
          carriesMessage: JSON.stringify(casts[i] ?? {}).includes(i === 0 ? "Internal probe" : "Reply probe"),
          outbox,
        });
      }
      expect(im.status).toBe(201);
      expect(reply.status).toBe(201);
      expect(casts).toHaveLength(2);
      expect(casts.every((c) => c.org === ORG_A)).toBe(true);
      expect(Object.keys(casts[0].followUp).join(",")).toBe(FULL_PAYLOAD_KEYS);
      expect(Object.keys(casts[1].followUp).join(",")).toBe(FULL_PAYLOAD_KEYS);
      const wire = JSON.stringify(casts);
      for (const bad of ["Internal probe", "Reply probe", "internal_message", "sm_reply", "sentTo"]) expect(wire).not.toContain(bad);
      // Internal messages are not evidence of client contact: no outbox event.
      expect(outbox).toBe(0);
    });

    it("call-session completion: the broadcast carries no dialled number, key or session id", async () => {
      await seedCallSession(db);
      await signIn("smOwner");
      const { NextRequest } = await import("next/server");
      const res = await completeRoute.POST(
        new NextRequest(`http://t/api/call-sessions/${CALL_SESSION_ID}/complete`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
        }),
        { params: Promise.resolve({ id: String(CALL_SESSION_ID) }) }
      );
      const body = await res.json();
      const casts = followUpBroadcasts();
      const p = casts[0]?.followUp;
      const inner: Record<string, unknown> = {};
      const outbox = body.followUpId ? await outboxFor("call_completed", body.followUpId) : 0;
      observe({
        group: "Realtime payload", caller: "smOwner", mode: "call-session complete", status: res.status,
        broadcasts: casts.length, keys: p ? Object.keys(p).join(",") : "-",
        messageKeys: "-", carriesPhone: JSON.stringify(casts).includes("9000000099"), outbox,
      });
      expect(res.status).toBe(201);
      expect(casts).toHaveLength(1);
      expect(casts[0].org).toBe(ORG_A);
      expect(Object.keys(p).join(",")).toBe(FULL_PAYLOAD_KEYS);
      expect(p.followUpId).toBe(String(body.followUpId));
      const wire = JSON.stringify(casts);
      for (const bad of ["9000000099", "phone_number", "recording", "call_session_id", "duration"]) expect(wire).not.toContain(bad);
      expect(outbox).toBe(1);
    });
  });
});
