// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const { session, query } = vi.hoisted(() => ({ session: { current: null as null | Record<string, unknown> }, query: vi.fn() }));
vi.mock("@/lib/serverAuth", () => ({
  getServerSession: async () => session.current,
  getSessionUserId: (s: { _id?: string }) => (s?._id ? Number(s._id) : null),
}));
vi.mock("@/lib/tenantContext", () => ({ getOrganizationId: async () => "org-a" }));
vi.mock("@/lib/db", () => ({ query: (...a: unknown[]) => query(...a), isDbError: () => false }));

import { POST } from "./route";

const call = (body: unknown) =>
  POST(new Request("http://t/api/channel-partners/chat-summary", { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue([{ cp_id: 35, last_at: "2026-12-04T12:16:51.324Z", unread: 2 }]);
});

describe("POST /api/channel-partners/chat-summary", () => {
  it("401 without a session, 403 for roles that cannot view partners", async () => {
    session.current = null;
    expect((await call({ baseline: 1 })).status).toBe(401);
    session.current = { _id: "9", role: "accountant" };
    expect((await call({ baseline: 1 })).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });

  it("returns last message time and unread count per partner, org from the session", async () => {
    session.current = { _id: "9", role: "admin" };
    const res = await call({ baseline: 1700000000000, seen: { 35: 1700000001000 }, organizationId: "org-b" });
    expect((await res.json()).data.items).toEqual([{ cpId: 35, lastMessageAt: "2026-12-04T12:16:51.324Z", unread: 2 }]);
    const [sql, params] = query.mock.calls[0];
    expect(params).toEqual(["org-a", 9, [35], [1700000001000], 1700000000000]);
    expect(sql).not.toMatch(/assigned_sourcing_manager_id/);
    expect(sql).toMatch(/sender_user_id IS DISTINCT FROM \$2/); // own messages never count as unread
  });

  it("a Sourcing Manager only gets partners assigned to them", async () => {
    session.current = { _id: "4", role: "sourcing_manager" };
    await call({ baseline: 1 });
    expect(query.mock.calls[0][0]).toMatch(/AND cp\.assigned_sourcing_manager_id = \$2/);
  });

  it("validates the payload; junk seen entries are ignored", async () => {
    session.current = { _id: "9", role: "admin" };
    expect((await call({})).status).toBe(422);
    expect((await call({ baseline: "soon" })).status).toBe(422);
    await call({ baseline: 5, seen: { abc: 1, 7: "x", "-3": 4, 8: 10 } });
    expect(query.mock.calls[0][1]).toEqual(["org-a", 9, [8], [10], 5]);
  });
});
