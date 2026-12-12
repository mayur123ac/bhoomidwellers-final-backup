// @vitest-environment node
//
// Stage 0a-2 — write-path authorization, on a real Postgres.
//
//   follow-up delete · attachments (upload / download / delete / by-follow-ups)
//   · call-recording playback and delete · reminders (create / list / patch / delete)
//
// Disposable local database only (FOLLOWUPS_TEST_DATABASE_URL on localhost).
// R2 is an in-memory fake; nothing leaves the process. No e-mail, push, SMS or
// WhatsApp is reachable: the broadcast and push modules are mocked.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { ORG_A, USERS, lead, user, cleanup, seed, seedCallSession, CALL_SESSION_ID, type Who } from "./followupsHarness";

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
  store: new Set<string>(),
  uploadCalls: 0,
  failUploadOnCall: 0,
  failInsert: false,
  failDeleteR2: false,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (n: string) => (n === "crm_session" && h.cookie ? { name: n, value: h.cookie } : undefined),
  }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/supabase/broadcast", () => ({
  broadcastToOrg: vi.fn(async () => undefined),
  broadcastToUser: vi.fn(async () => undefined),
}));
vi.mock("@/lib/fcm/feedPushHandler", () => ({
  pushFollowUp: vi.fn(async () => undefined),
  pushNewLead: vi.fn(async () => undefined),
  pushSiteVisit: vi.fn(async () => undefined),
}));
vi.mock("@/lib/r2", () => ({
  uploadBufferToR2: vi.fn(async (key: string) => {
    h.uploadCalls++;
    if (h.failUploadOnCall && h.uploadCalls === h.failUploadOnCall) throw new Error("r2 down");
    h.store.add(key);
  }),
  deleteObjectFromR2: vi.fn(async (key: string) => {
    if (h.failDeleteR2) throw new Error("r2 delete failed");
    h.store.delete(key);
  }),
  generatePresignedUrl: vi.fn(async (key: string) => `https://r2.example.test/${key}?sig=fake`),
  listR2KeysByPrefix: vi.fn(async () => []),
}));
vi.mock("@/lib/followUpAttachments", async (orig) => {
  const real = await orig<typeof import("@/lib/followUpAttachments")>();
  return {
    ...real,
    insertAttachment: async (...a: Parameters<typeof real.insertAttachment>) => {
      if (h.failInsert) throw new Error("db insert failed");
      return real.insertAttachment(...a);
    },
  };
});

type Caller = Who | "noCookie";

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

const ctx = (id: string | number) => ({ params: Promise.resolve({ id: String(id) }) });
const req = (url: string, init?: ConstructorParameters<typeof NextRequest>[1]) => new NextRequest(`http://t${url}`, init);

describeIfDb("Stage 0a-2 write paths (real Postgres, fake R2)", () => {
  let db: import("pg").Pool;
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const n = async (sql: string, p: unknown[] = []) => Number((await q(sql, p))[0].n);
  let fuL1 = 0; // a follow-up on L1 (owner smOwner)
  let fuL2 = 0; // a follow-up on L2 (owner smOther)

  async function wipeExtras() {
    await db.query(`DELETE FROM follow_up_attachments WHERE organization_id = $1`, [ORG_A]).catch(() => {});
    await db.query(`DELETE FROM lead_reminders WHERE organization_id = $1`, [ORG_A]).catch(() => {});
    await db.query(`DELETE FROM organization_followup_deletion_permissions WHERE organization_id = $1`, [ORG_A]).catch(() => {});
    await db.query(`DELETE FROM organization_recording_permissions WHERE organization_id = $1`, [ORG_A]).catch(() => {});
  }

  beforeAll(async () => {
    const { Pool } = await import("pg");
    db = new Pool({ connectionString: TEST_DB });
    await wipeExtras();
    await cleanup(db);
  });
  afterAll(async () => {
    await wipeExtras();
    await cleanup(db);
    await db.end();
  });
  beforeEach(async () => {
    await wipeExtras();
    await cleanup(db);
    await seed(db);
    h.store.clear();
    h.uploadCalls = 0;
    h.failUploadOnCall = 0;
    h.failInsert = false;
    h.failDeleteR2 = false;
    fuL1 = (await q(`SELECT id FROM follow_ups WHERE lead_id = $1 ORDER BY id LIMIT 1`, [lead("L1").id]))[0].id;
    fuL2 = (await q(`SELECT id FROM follow_ups WHERE lead_id = $1 ORDER BY id LIMIT 1`, [lead("L2").id]))[0].id;
  });

  // ── attachments ───────────────────────────────────────────────────────────

  const png = () => new File([new Uint8Array([137, 80, 78, 71])], "pic.png", { type: "image/png" });
  async function upload(followUpId: number | string, files: File[] = [png()]) {
    const route = await import("../attachments/route");
    const fd = new FormData();
    fd.set("follow_up_id", String(followUpId));
    files.forEach((f, i) => fd.append(`file${i}`, f));
    const r = await route.POST(req("/api/followups/attachments", { method: "POST", body: fd }));
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }
  const attachmentRows = (fu = fuL1) => n(`SELECT count(*) n FROM follow_up_attachments WHERE follow_up_id = $1`, [fu]);

  async function seedAttachment(followUpId: number, uploadedBy: Who, key = `followups/${ORG_A}/${followUpId}/seed.png`) {
    h.store.add(key);
    const row = await q(
      `INSERT INTO follow_up_attachments (organization_id, follow_up_id, uploaded_by, file_name, mime_type, file_size, r2_object_key)
       VALUES ($1, $2, $3, 'seed.png', 'image/png', 4, $4) RETURNING id`,
      [ORG_A, followUpId, user(uploadedBy).id, key]
    );
    return { id: row[0].id as number, key };
  }

  describe("attachment upload", () => {
    for (const [who, status] of [
      ["admin", 201], ["siteHead", 201], ["smOwner", 201], ["receptionist", 201],
      ["smOther", 404], ["hr", 403], ["sourcing", 403], ["seniorSm", 403], ["superAdmin", 403],
      ["adminB", 404], ["noCookie", 401],
    ] as [Caller, number][]) {
      it(`${who} on an L1 follow-up → ${status}`, async () => {
        await signIn(who);
        const r = await upload(fuL1);
        expect(r.status).toBe(status);
        if (status === 201) {
          expect(h.store.size).toBe(1);
          expect(await attachmentRows()).toBe(1);
        } else {
          // Refused before any storage change.
          expect(h.uploadCalls).toBe(0);
          expect(h.store.size).toBe(0);
          expect(await attachmentRows()).toBe(0);
        }
      });
    }

    it("a missing or malformed follow-up id writes nothing", async () => {
      await signIn("admin");
      for (const id of ["999999", "abc", "0", "-3"]) {
        const r = await upload(id);
        expect([400, 404]).toContain(r.status);
      }
      expect(h.uploadCalls).toBe(0);
    });

    it("a storage failure on the second file leaves no row and no object", async () => {
      await signIn("admin");
      h.failUploadOnCall = 2;
      const r = await upload(fuL1, [png(), png()]);
      expect(r.status).toBe(500);
      expect(await attachmentRows()).toBe(0);
      expect(h.store.size).toBe(0);
    });

    it("a database failure after the object was stored removes the object", async () => {
      await signIn("admin");
      h.failInsert = true;
      const r = await upload(fuL1);
      expect(r.status).toBe(500);
      expect(h.uploadCalls).toBe(1);
      expect(h.store.size).toBe(0);
      expect(await attachmentRows()).toBe(0);
    });
  });

  describe("attachment download", () => {
    for (const [who, status] of [
      ["admin", 200], ["siteHead", 200], ["smOwner", 200], ["receptionist", 200],
      ["smOther", 404], ["hr", 403], ["sourcing", 403], ["superAdmin", 403], ["adminB", 404], ["noCookie", 401],
    ] as [Caller, number][]) {
      it(`${who} → ${status}, and a refusal carries no key or url`, async () => {
        const a = await seedAttachment(fuL1, "smOwner");
        await signIn(who);
        const route = await import("../attachments/[id]/route");
        const r = await route.GET(req(`/api/followups/attachments/${a.id}`), ctx(a.id));
        expect(r.status).toBe(status);
        const text = JSON.stringify(await r.json());
        if (status === 200) expect(text).toContain(a.key);
        else {
          expect(text).not.toContain(a.key);
          expect(text).not.toContain("r2.example.test");
          expect(text).not.toContain("seed.png");
        }
      });
    }

    it("a guessed id and a malformed id return nothing", async () => {
      await signIn("admin");
      const route = await import("../attachments/[id]/route");
      expect((await route.GET(req("/x"), ctx(987654))).status).toBe(404);
      expect((await route.GET(req("/x"), ctx("abc"))).status).toBe(400);
    });
  });

  describe("attachment delete", () => {
    it("the uploader who still owns the lead can delete: object and row both go", async () => {
      const a = await seedAttachment(fuL1, "smOwner");
      await signIn("smOwner");
      const route = await import("../attachments/[id]/route");
      const r = await route.DELETE(req("/x", { method: "DELETE" }), ctx(a.id));
      expect(r.status).toBe(200);
      expect(h.store.has(a.key)).toBe(false);
      expect(await attachmentRows()).toBe(0);
    });

    it("admin can delete someone else's attachment", async () => {
      const a = await seedAttachment(fuL1, "smOwner");
      await signIn("admin");
      const route = await import("../attachments/[id]/route");
      expect((await route.DELETE(req("/x", { method: "DELETE" }), ctx(a.id))).status).toBe(200);
      expect(await attachmentRows()).toBe(0);
    });

    for (const [who, status] of [
      ["smOther", 404], ["siteHead", 403], ["receptionist", 403], ["hr", 403], ["sourcing", 403],
      ["superAdmin", 403], ["adminB", 404], ["noCookie", 401],
    ] as [Caller, number][]) {
      it(`${who} cannot delete another user's attachment → ${status}, nothing changes`, async () => {
        const a = await seedAttachment(fuL1, "smOwner");
        await signIn(who);
        const route = await import("../attachments/[id]/route");
        const r = await route.DELETE(req("/x", { method: "DELETE" }), ctx(a.id));
        expect(r.status).toBe(status);
        expect(h.store.has(a.key)).toBe(true);
        expect(await attachmentRows()).toBe(1);
      });
    }

    it("an uploader who lost the lead cannot delete (lead check, not just uploader)", async () => {
      const a = await seedAttachment(fuL1, "smOwner");
      await db.query(
        `UPDATE walkin_enquiries SET assigned_to = $2, assigned_to_user_id = $3 WHERE id = $1`,
        [lead("L1").id, user("smOther").name, user("smOther").id]
      );
      await signIn("smOwner");
      const route = await import("../attachments/[id]/route");
      const r = await route.DELETE(req("/x", { method: "DELETE" }), ctx(a.id));
      expect(r.status).toBe(404);
      expect(await attachmentRows()).toBe(1);
      expect(h.store.has(a.key)).toBe(true);
    });

    it("a storage failure keeps the row so the delete can be retried", async () => {
      const a = await seedAttachment(fuL1, "smOwner");
      await signIn("admin");
      h.failDeleteR2 = true;
      const route = await import("../attachments/[id]/route");
      const r = await route.DELETE(req("/x", { method: "DELETE" }), ctx(a.id));
      expect(r.status).toBe(500);
      expect(await attachmentRows()).toBe(1);
      h.failDeleteR2 = false;
      expect((await route.DELETE(req("/x", { method: "DELETE" }), ctx(a.id))).status).toBe(200);
      expect(await attachmentRows()).toBe(0);
    });
  });

  describe("attachment metadata by follow-up ids", () => {
    async function byIds(ids: number[]) {
      const route = await import("../attachments/by-follow-ups/route");
      const r = await route.POST(
        req("/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ follow_up_ids: ids }) })
      );
      return { status: r.status, body: await r.json() };
    }
    it("a Sales Manager only gets attachments on leads they own; admin gets both", async () => {
      await seedAttachment(fuL1, "smOwner");
      await seedAttachment(fuL2, "smOther", `followups/${ORG_A}/${fuL2}/o.png`);
      await signIn("smOwner");
      const mine = await byIds([fuL1, fuL2]);
      expect(mine.body.data.map((a: any) => a.follow_up_id)).toEqual([fuL1]);
      await signIn("admin");
      const all = await byIds([fuL1, fuL2]);
      expect(all.body.data).toHaveLength(2);
    });
    it("HR, Sourcing Manager, Super Admin and anonymous are refused", async () => {
      for (const [who, st] of [["hr", 403], ["sourcing", 403], ["superAdmin", 403], ["noCookie", 401]] as [Caller, number][]) {
        await signIn(who);
        expect((await byIds([fuL1])).status).toBe(st);
      }
    });
    it("another organization's admin sees nothing", async () => {
      await seedAttachment(fuL1, "smOwner");
      await signIn("adminB");
      expect((await byIds([fuL1])).body.data).toEqual([]);
    });
  });

  // ── follow-up delete ──────────────────────────────────────────────────────

  describe("follow-up delete", () => {
    beforeEach(async () => {
      await db.query(
        `INSERT INTO organization_followup_deletion_permissions (organization_id, delete_roles)
         VALUES ($1, ARRAY['admin','sales manager','receptionist'])
         ON CONFLICT (organization_id) DO UPDATE SET delete_roles = EXCLUDED.delete_roles`,
        [ORG_A]
      ).catch(async () => {
        // table is created lazily by the route; create it the same way
        await db.query(`CREATE TABLE IF NOT EXISTS organization_followup_deletion_permissions (
          organization_id UUID PRIMARY KEY, delete_roles TEXT[] NOT NULL DEFAULT ARRAY['admin']::TEXT[],
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_by INTEGER)`);
        await db.query(
          `INSERT INTO organization_followup_deletion_permissions (organization_id, delete_roles)
           VALUES ($1, ARRAY['admin','sales manager','receptionist'])`, [ORG_A]);
      });
    });
    async function del(id: number) {
      const route = await import("../[id]/route");
      return route.DELETE(req("/x", { method: "DELETE" }), ctx(id));
    }
    it("a permitted Sales Manager can delete on their own lead", async () => {
      await signIn("smOwner");
      expect((await del(fuL1)).status).toBe(200);
    });
    it("a permitted Sales Manager cannot delete on someone else's lead: 404, row stays", async () => {
      await signIn("smOwner");
      expect((await del(fuL2)).status).toBe(404);
      expect(await n(`SELECT count(*) n FROM follow_ups WHERE id = $1`, [fuL2])).toBe(1);
    });
    it("HR, Sourcing and Super Admin are refused; other tenant's admin gets 404", async () => {
      for (const [who, st] of [["hr", 403], ["sourcing", 403], ["superAdmin", 403], ["adminB", 404], ["noCookie", 401]] as [Caller, number][]) {
        await signIn(who);
        expect((await del(fuL1)).status).toBe(st);
      }
      expect(await n(`SELECT count(*) n FROM follow_ups WHERE id = $1`, [fuL1])).toBe(1);
    });
  });

  // ── call recordings ───────────────────────────────────────────────────────

  describe("call recordings", () => {
    const KEY = "call-recordings/test-org/lead/rec-0a2.mp3";
    beforeEach(async () => {
      await seedCallSession(db);
      await db.query(`UPDATE call_sessions SET recording_r2_key = $2 WHERE id = $1`, [CALL_SESSION_ID, KEY]);
      h.store.add(KEY);
    });
    async function play(id: number | string) {
      const route = await import("../../call-recordings/[id]/route");
      const r = await route.GET(req("/x"), ctx(id));
      return { status: r.status, text: JSON.stringify(await r.json()) };
    }
    for (const [who, status] of [
      ["admin", 200], ["siteHead", 200], ["smOwner", 200], ["receptionist", 200],
      ["smOther", 404], ["hr", 403], ["sourcing", 403], ["seniorSm", 403], ["superAdmin", 403],
      ["adminB", 404], ["noCookie", 401],
    ] as [Caller, number][]) {
      it(`${who} → ${status}; a refusal carries no key, url or session id`, async () => {
        await signIn(who);
        const r = await play(CALL_SESSION_ID);
        expect(r.status).toBe(status);
        if (status === 200) expect(r.text).toContain(KEY);
        else {
          expect(r.text).not.toContain(KEY);
          expect(r.text).not.toContain("r2.example.test");
          expect(r.text).not.toContain(String(CALL_SESSION_ID));
        }
      });
    }
    it("the caller who made the call can play it even after the lead moved", async () => {
      await db.query(
        `UPDATE walkin_enquiries SET assigned_to = $2, assigned_to_user_id = $3 WHERE id = $1`,
        [lead("L1").id, user("smOther").name, user("smOther").id]
      );
      await signIn("smOwner");
      expect((await play(CALL_SESSION_ID)).status).toBe(200);
    });
    it("a forged or malformed recording id cannot bypass the chain", async () => {
      await signIn("smOther");
      expect((await play(CALL_SESSION_ID + 1000)).status).toBe(404);
      expect((await play("abc")).status).toBe(400);
      expect((await play("1;DROP")).status).toBe(400);
    });
    it("delete: a non-owning Sales Manager and Sourcing cannot delete, the object stays", async () => {
      await db.query(
        `INSERT INTO organization_recording_permissions (organization_id, delete_roles) VALUES ($1, ARRAY['admin','sales manager'])
         ON CONFLICT (organization_id) DO UPDATE SET delete_roles = EXCLUDED.delete_roles`, [ORG_A]
      ).catch(() => {});
      const route = await import("../../call-recordings/[id]/route");
      for (const [who, st] of [["smOther", 404], ["sourcing", 403], ["hr", 403], ["adminB", 404]] as [Caller, number][]) {
        await signIn(who);
        expect((await route.DELETE(req("/x", { method: "DELETE" }), ctx(CALL_SESSION_ID))).status).toBe(st);
        expect(h.store.has(KEY)).toBe(true);
      }
      await signIn("admin");
      expect((await route.DELETE(req("/x", { method: "DELETE" }), ctx(CALL_SESSION_ID))).status).toBe(200);
      expect(h.store.has(KEY)).toBe(false);
    });
  });

  // ── POST /api/leads/[id]/follow-ups (found late: it had no role or lead check) ──

  describe("POST /api/leads/[id]/follow-ups", () => {
    async function post(leadId: number, body: Record<string, unknown>, pathId: number = leadId) {
      const route = await import("../../leads/[id]/follow-ups/route");
      const r = await route.POST(
        new Request(`http://t/api/leads/${pathId}/follow-ups`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: String(pathId) }) },
      );
      return { status: r.status, body: await r.json() };
    }
    const count = () => n(`SELECT count(*) n FROM follow_ups WHERE lead_id = $1`, [lead("L1").id]);

    for (const [who, status] of [
      ["admin", 201], ["siteHead", 201], ["smOwner", 201], ["receptionist", 201],
      ["smOther", 404], ["hr", 403], ["sourcing", 403], ["seniorSm", 403], ["superAdmin", 403],
      ["adminB", 404], ["noCookie", 401],
    ] as [Caller, number][]) {
      it(`${who} → ${status}`, async () => {
        await signIn(who);
        const before = await count();
        const r = await post(lead("L1").id, { message: "hello" });
        expect(r.status).toBe(status);
        expect((await count()) - before).toBe(status === 201 ? 1 : 0);
      });
    }

    it("the author is the session; forged names are ignored; empty and mismatched bodies are 400", async () => {
      await signIn("smOwner");
      const r = await post(lead("L1").id, { message: "who am i", salesManagerName: "Forged", createdBy: "Forged" });
      expect(r.status).toBe(201);
      expect((await q(`SELECT created_by_name, created_by_id FROM follow_ups WHERE id = $1`, [r.body.data._id]))[0])
        .toEqual({ created_by_name: user("smOwner").name, created_by_id: user("smOwner").id });
      expect((await post(lead("L1").id, { message: "   " })).status).toBe(400);
      expect((await post(lead("L1").id, { message: "x", leadId: lead("L2").id })).status).toBe(400);
    });
  });

  // ── related writer: POST /api/loan (writes a timeline follow-up) ──────────

  describe("loan update", () => {
    for (const [who, status] of [
      ["smOther", 404], ["hr", 403], ["sourcing", 403], ["superAdmin", 403], ["adminB", 404], ["noCookie", 401],
    ] as [Caller, number][]) {
      it(`${who} cannot post a loan update on L1 → ${status}, nothing written`, async () => {
        await signIn(who);
        const count = () => n(`SELECT count(*) n FROM follow_ups WHERE lead_id = $1`, [lead("L1").id]);
        const before = await count();
        const route = await import("../../loan/route");
        const r = await route.POST(new Request("http://t/api/loan", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ leadId: lead("L1").id, status: "In Progress", required: "Yes" }),
        }));
        expect(r.status).toBe(status);
        expect(await count()).toBe(before);
      });
    }
  });

  // ── reminders ─────────────────────────────────────────────────────────────

  describe("reminders", () => {
    const future = () => new Date(Date.now() + 3600_000).toISOString();
    async function create(body: Record<string, unknown>) {
      const route = await import("../../reminders/route");
      const r = await route.POST(req("/api/reminders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      return { status: r.status, body: await r.json() };
    }
    const reminderCount = (leadId: number) => n(`SELECT count(*) n FROM lead_reminders WHERE lead_id = $1`, [leadId]);

    for (const [who, status] of [
      ["admin", 201], ["siteHead", 201], ["smOwner", 201], ["receptionist", 201],
      ["smOther", 404], ["hr", 403], ["sourcing", 403], ["seniorSm", 403], ["superAdmin", 403],
      ["adminB", 404], ["noCookie", 401],
    ] as [Caller, number][]) {
      it(`create on L1 as ${who} → ${status}`, async () => {
        await signIn(who);
        const before = await reminderCount(lead("L1").id);
        const r = await create({ leadId: lead("L1").id, remindAt: future(), note: "call back" });
        expect(r.status).toBe(status);
        expect((await reminderCount(lead("L1").id)) - before).toBe(status === 201 ? 1 : 0);
      });
    }

    it("the assignee is always the caller; a forged assignee or org is ignored", async () => {
      await signIn("smOwner");
      const r = await create({
        leadId: lead("L1").id, remindAt: future(),
        assignedUserId: user("admin").id, assigned_user_id: user("admin").id, organization_id: "00000000-0000-4000-8000-000000000000",
      });
      expect(r.status).toBe(201);
      const row = (await q(`SELECT assigned_user_id, organization_id FROM lead_reminders WHERE id = $1`, [r.body.data.id]))[0];
      expect(row.assigned_user_id).toBe(user("smOwner").id);
      expect(row.organization_id).toBe(ORG_A);
    });

    it("a cross-tenant lead id is 404 and writes nothing", async () => {
      await signIn("admin");
      const r = await create({ leadId: lead("LB").id, remindAt: future() });
      expect(r.status).toBe(404);
      expect(await reminderCount(lead("LB").id)).toBe(0);
    });

    async function seedReminder(leadLabel: "L1" | "L2", assignee: Who) {
      const row = await q(
        `INSERT INTO lead_reminders (lead_id, organization_id, assigned_user_id, created_by_id, created_by_name, reminder_type, note, remind_at)
         VALUES ($1, $2, $3, $3, 'seed', 'follow_up', 'n', now() + interval '2 hours') RETURNING id`,
        [lead(leadLabel).id, ORG_A, user(assignee).id]
      );
      return row[0].id as number;
    }
    async function patch(id: number, action: string) {
      const route = await import("../../reminders/[id]/route");
      const r = await route.PATCH(req("/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) }), ctx(id));
      return r.status;
    }
    async function remove(id: number) {
      const route = await import("../../reminders/[id]/route");
      return (await route.DELETE(req("/x", { method: "DELETE" }), ctx(id))).status;
    }

    it("the owner and admin can act; another Sales Manager, HR, Sourcing, Super Admin cannot", async () => {
      const id = await seedReminder("L1", "smOwner");
      for (const [who, st] of [
        ["smOther", 404], ["hr", 403], ["sourcing", 403], ["superAdmin", 403], ["adminB", 404], ["noCookie", 401],
      ] as [Caller, number][]) {
        await signIn(who);
        expect(await patch(id, "complete")).toBe(st);
        expect(await remove(id)).toBe(st);
      }
      expect((await q(`SELECT status, deleted_at FROM lead_reminders WHERE id = $1`, [id]))[0].status).not.toBe("completed");
      await signIn("smOwner");
      expect(await patch(id, "complete")).toBe(200);
      const id2 = await seedReminder("L1", "smOwner");
      await signIn("admin");
      expect(await remove(id2)).toBe(200);
    });

    it("a Sales Manager who lost the lead can no longer modify the reminder (404, unchanged)", async () => {
      const id = await seedReminder("L1", "smOwner");
      await db.query(
        `UPDATE walkin_enquiries SET assigned_to = $2, assigned_to_user_id = $3 WHERE id = $1`,
        [lead("L1").id, user("smOther").name, user("smOther").id]
      );
      await signIn("smOwner");
      expect(await patch(id, "cancel")).toBe(404);
      expect(await remove(id)).toBe(404);
      expect((await q(`SELECT status FROM lead_reminders WHERE id = $1`, [id]))[0].status).toBe("pending");
    });

    it("a guessed reminder id does nothing", async () => {
      await signIn("admin");
      expect(await patch(987654, "complete")).toBe(404);
      expect(await remove(987654)).toBe(404);
    });

    it("list: HR, Sourcing, Super Admin refused; a Sales Manager sees only reminders on leads they own", async () => {
      const mine = await seedReminder("L1", "smOwner");
      await q(
        `INSERT INTO lead_reminders (lead_id, organization_id, assigned_user_id, created_by_id, created_by_name, reminder_type, note, remind_at)
         VALUES ($1, $2, $3, $3, 'seed', 'follow_up', 'n', now() + interval '2 hours')`,
        [lead("L2").id, ORG_A, user("smOwner").id]
      );
      const route = await import("../../reminders/route");
      for (const [who, st] of [["hr", 403], ["sourcing", 403], ["superAdmin", 403], ["noCookie", 401]] as [Caller, number][]) {
        await signIn(who);
        expect((await route.GET(req("/api/reminders"))).status).toBe(st);
      }
      await signIn("smOwner");
      const r = await route.GET(req("/api/reminders"));
      const body = await r.json();
      expect(r.status).toBe(200);
      expect(body.data.map((x: any) => x.id)).toEqual([mine]);
    });
  });
});
