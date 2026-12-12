// @vitest-environment node
//
// Reminder privacy and access (Stage 0a-1A), against real Postgres.
//
// Opt-in: set REMINDERS_TEST_DATABASE_URL to a LOCAL disposable database restored
// from the test-branch schema. A non-local host is refused and the suite skips.
// This file owns its own database: it must never share one with another suite
// (the follow-up characterization suite uses the same fixture organizations).
//
// Real: the routes, requireSession, tenant resolution, the phone policy lookup,
// the reminder processor, Postgres. Mocked: the cookie source (next/headers) and
// outbound effects only (Supabase broadcast). No push, email or WhatsApp channel
// is registered in this process, so nothing can reach a real recipient.
//
// Covers: reminder events reach the assignee only and carry no phone; reminder
// reads apply the phone policy; the whole-site list and the processor skip
// deactivated users; the six-role gate; cross-tenant isolation.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { ORG_A, ORG_B, USERS, lead, user, cleanup, seed, type Who } from "../../followups/__tests__/followupsHarness";

const RAW_URL = process.env.REMINDERS_TEST_DATABASE_URL;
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
  broadcastToOrg: vi.fn(async (..._a: unknown[]) => undefined),
  broadcastToUser: vi.fn(async (..._a: unknown[]) => undefined),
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

// Fixture phones come from the harness: lead i gets 90000000<i+1>.
const L1_PHONE = "9000000001";
const L1_MASKED = "90••••0001";

describeIfDb("reminders: privacy, access and recipients (real Postgres)", () => {
  let db: import("pg").Pool;
  let listRoute: typeof import("../route");
  let processReminders: typeof import("@/services/reminder.service").processReminders;
  const ids: Record<string, number> = {};

  const seedReminder = async (key: string, assignee: Who, leadLabel: "L1" | "L2" | "L3", when: "past" | "future") => {
    const a = user(assignee);
    const r = await db.query(
      `INSERT INTO lead_reminders
         (lead_id, organization_id, assigned_user_id, created_by_id, created_by_name, reminder_type, note, remind_at)
       VALUES ($1, $2, $3, $3, $4, 'follow_up', $5,
               NOW() ${when === "past" ? "- interval '5 minutes'" : "+ interval '2 days'"})
       RETURNING id`,
      [lead(leadLabel).id, ORG_A, a.id, a.name, `note ${key}`]
    );
    ids[key] = r.rows[0].id;
  };

  async function getReminders(qs = "") {
    const res = await listRoute.GET(new NextRequest(`http://t/api/reminders${qs}`));
    return { status: res.status, body: await res.json() };
  }

  const reminderEventCalls = () =>
    h.broadcastToUser.mock.calls.filter((c) => String(c[2]).startsWith("reminder."));

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    listRoute = await import("../route");
    ({ processReminders } = await import("@/services/reminder.service"));
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await db.query(`DELETE FROM lead_reminders WHERE organization_id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    await cleanup(db);
    await db.end();
    const { getPool } = await import("@/lib/db");
    await getPool().end().catch(() => {});
  });

  beforeEach(async () => {
    await db.query(`DELETE FROM lead_reminders WHERE organization_id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    await cleanup(db);
    await seed(db);
    // smOwner owns L1; smOther owns L2 and LG; the receptionist owns L3.
    await seedReminder("dueOwner", "smOwner", "L1", "past");
    await seedReminder("dueOther", "smOther", "L2", "past");
    await seedReminder("futureOwner", "smOwner", "L1", "future");
    await seedReminder("recOnL1", "receptionist", "L1", "future");
    h.broadcastToOrg.mockClear();
    h.broadcastToUser.mockClear();
    await signIn("noCookie");
  });

  // ── GET /api/reminders ────────────────────────────────────────────────────

  describe("GET /api/reminders", () => {
    it("a Sales Manager sees only their own reminders, with the phone of a lead they own", async () => {
      await signIn("smOwner");
      const r = await getReminders();
      expect(r.status).toBe(200);
      expect(r.body.data.map((x: any) => x.id).sort()).toEqual([ids.dueOwner, ids.futureOwner].sort());
      for (const row of r.body.data) expect(row.leadPhone).toBe(L1_PHONE);
    });

    it("the phone of a lead the caller does not own is masked (receptionist, reminder on L1)", async () => {
      await signIn("receptionist");
      const r = await getReminders();
      expect(r.status).toBe(200);
      expect(r.body.data.map((x: any) => x.id)).toEqual([ids.recOnL1]);
      expect(r.body.data[0].leadPhone).toBe(L1_MASKED);
      expect(JSON.stringify(r.body)).not.toContain(L1_PHONE);
    });

    it("Admin sees every reminder of the organization, phones in full", async () => {
      await signIn("admin");
      const r = await getReminders();
      expect(r.status).toBe(200);
      expect(r.body.data.map((x: any) => x.id).sort()).toEqual(Object.values(ids).sort());
      expect(r.body.data.find((x: any) => x.id === ids.dueOwner).leadPhone).toBe(L1_PHONE);
    });

    it("the whole-site list leaves out reminders assigned to a deactivated user", async () => {
      await db.query(`UPDATE users SET is_active = false WHERE id = $1`, [user("smOther").id]);
      await signIn("siteHead");
      const r = await getReminders();
      expect(r.status).toBe(200);
      const got = r.body.data.map((x: any) => x.id);
      expect(got).not.toContain(ids.dueOther);
      expect(got).toContain(ids.dueOwner);
    });

    it("another organization's Admin sees none of them", async () => {
      await signIn("adminB");
      const r = await getReminders();
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual([]);
    });

    it("HR and a Sourcing Manager are CRM roles without reminder access (0a-2): 403 FORBIDDEN, no rows", async () => {
      for (const who of ["hr", "sourcing"] as const) {
        await signIn(who);
        const r = await getReminders();
        expect(r.status).toBe(403);
        expect(r.body.code).toBe("FORBIDDEN");
        expect(r.body.data).toBeUndefined();
      }
    });

    it.each(["seniorSm", "caller", "closing", "superAdmin"] as const)(
      "%s is refused with ROLE_NOT_SUPPORTED and sees no rows",
      async (who) => {
        await signIn(who);
        const r = await getReminders();
        expect(r.status).toBe(403);
        expect(r.body.code).toBe("ROLE_NOT_SUPPORTED");
        expect(r.body.data).toBeUndefined();
      },
    );

    it("no cookie → 401", async () => {
      const r = await getReminders();
      expect(r.status).toBe(401);
    });
  });

  // ── POST /api/reminders: the broadcast and the echo ───────────────────────

  describe("POST /api/reminders", () => {
    async function create(leadLabel: "L1" | "L2") {
      return listRoute.POST(new NextRequest("http://t/api/reminders", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          leadId: lead(leadLabel).id, remindAt: new Date(Date.now() + 3600_000).toISOString(), note: "ring", reminderType: "callback",
        }),
      }));
    }

    it("the event goes to the creator's channel only and carries no phone; the response is policy-masked", async () => {
      await signIn("receptionist");
      const res = await create("L1");
      const body = await res.json();
      expect(res.status).toBe(201);
      expect(body.data.leadPhone).toBe(L1_MASKED);

      expect(h.broadcastToOrg).not.toHaveBeenCalled();
      const calls = reminderEventCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe(ORG_A);
      expect(calls[0][1]).toBe(user("receptionist").id);
      expect(calls[0][2]).toBe("reminder.created");
      expect(JSON.stringify(calls[0][3])).not.toContain(L1_PHONE);
      expect(Object.keys((calls[0][3] as any).reminder)).not.toContain("leadPhone");
    });

    it("a Sales Manager creating a reminder on their own lead gets the full phone back", async () => {
      await signIn("smOwner");
      const res = await create("L1");
      expect((await res.json()).data.leadPhone).toBe(L1_PHONE);
    });

    it.each(["seniorSm", "caller", "superAdmin"] as const)("%s cannot create a reminder (403), and nothing is written", async (who) => {
      const before = Number((await db.query(`SELECT count(*) n FROM lead_reminders WHERE organization_id = $1`, [ORG_A])).rows[0].n);
      await signIn(who);
      const res = await create("L1");
      expect(res.status).toBe(403);
      const after = Number((await db.query(`SELECT count(*) n FROM lead_reminders WHERE organization_id = $1`, [ORG_A])).rows[0].n);
      expect(after).toBe(before);
      expect(h.broadcastToUser).not.toHaveBeenCalled();
    });
  });

  // ── The processor: who is told ────────────────────────────────────────────

  describe("processReminders", () => {
    const statusOf = async (key: string) =>
      (await db.query(`SELECT status FROM lead_reminders WHERE id = $1`, [ids[key]])).rows[0].status;

    it("a due reminder is delivered to its assignee only: never on the org channel, never with a phone", async () => {
      const report = await processReminders(100, ORG_A);
      expect(report.processed).toBe(2);

      expect(h.broadcastToOrg).not.toHaveBeenCalled();
      const calls = reminderEventCalls();
      expect(calls).toHaveLength(2);
      const byUser = new Map(calls.map((c) => [c[1], c]));
      expect([...byUser.keys()].sort()).toEqual([user("smOwner").id, user("smOther").id].sort());

      for (const c of calls) {
        expect(c[0]).toBe(ORG_A);
        expect(c[2]).toBe("reminder.due");
        const rem = (c[3] as any).reminder;
        expect(rem.assignedUserId).toBe(c[1]); // the channel owner is the assignee, always
        expect(Object.keys(rem)).not.toContain("leadPhone");
      }
      // One employee never receives another employee's reminder details.
      expect((byUser.get(user("smOwner").id)![3] as any).reminder.id).toBe(ids.dueOwner);
      expect((byUser.get(user("smOther").id)![3] as any).reminder.id).toBe(ids.dueOther);
      expect(JSON.stringify(calls)).not.toContain(L1_PHONE);
    });

    it("a deactivated assignee is not a recipient: nothing is sent, the reminder stays pending, no note is logged", async () => {
      await db.query(`UPDATE users SET is_active = false WHERE id = $1`, [user("smOther").id]);
      const notesBefore = Number((await db.query(
        `SELECT count(*) n FROM follow_ups WHERE lead_id = $1 AND message LIKE '%reminder is due%'`, [lead("L2").id])).rows[0].n);

      const report = await processReminders(100, ORG_A);

      expect(report.processed).toBe(1);
      expect(reminderEventCalls().map((c) => c[1])).toEqual([user("smOwner").id]);
      expect(await statusOf("dueOther")).toBe("pending");
      expect(await statusOf("dueOwner")).toBe("notified");
      const notesAfter = Number((await db.query(
        `SELECT count(*) n FROM follow_ups WHERE lead_id = $1 AND message LIKE '%reminder is due%'`, [lead("L2").id])).rows[0].n);
      expect(notesAfter).toBe(notesBefore);
    });

    it("a processor run scoped to one organization never touches another's reminders", async () => {
      const report = await processReminders(100, ORG_B);
      expect(report.processed).toBe(0);
      expect(h.broadcastToUser).not.toHaveBeenCalled();
      expect(await statusOf("dueOwner")).toBe("pending");
    });
  });

  // ── POST /api/reminders/process: the session path ─────────────────────────

  describe("POST /api/reminders/process (session)", () => {
    const run = async () => {
      const route = await import("../process/route");
      const req = new NextRequest("http://t/api/reminders/process", { method: "POST" });
      return route.POST(req);
    };

    it("a live Admin runs their own organization only", async () => {
      await signIn("admin");
      const res = await run();
      expect(res.status).toBe(200);
      expect((await res.json()).via).toBe("session");
      expect(reminderEventCalls().every((c) => c[0] === ORG_A)).toBe(true);
    });

    it.each(["superAdmin", "hr", "sourcing", "seniorSm", "caller", "smOwner", "receptionist", "siteHead"] as const)(
      "%s is refused (401) and nothing is processed",
      async (who) => {
        await signIn(who);
        const res = await run();
        expect(res.status).toBe(401);
        expect(h.broadcastToUser).not.toHaveBeenCalled();
        const pending = Number((await db.query(
          `SELECT count(*) n FROM lead_reminders WHERE organization_id = $1 AND status = 'pending'`, [ORG_A])).rows[0].n);
        expect(pending).toBe(4);
      },
    );
  });
});
