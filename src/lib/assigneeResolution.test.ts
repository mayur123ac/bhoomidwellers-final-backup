// @vitest-environment node
//
// Server-side walk-in assignee resolution: ID is authoritative; the assignee
// must be ONE active employee of the caller's organization with a lead-owning
// role. Uses an in-memory users table so the org/active/deleted predicates in
// the SQL are actually exercised (a fake that mirrors them, not a passthrough).
import { describe, expect, it } from "vitest";
import { resolveLeadAssignee, parseAssigneeId } from "./assigneeResolution";

type U = { id: number; name: string; role: string; org: string; is_active: boolean | null; deleted?: boolean };
const ORG = "org-a";
const OTHER = "org-b";
const USERS: U[] = [
  { id: 1, name: "Amit SM", role: "sales_manager", org: ORG, is_active: true },
  { id: 2, name: "Old SM", role: "sales manager", org: ORG, is_active: false },
  { id: 3, name: "Neha", role: "Site Head", org: ORG, is_active: true },
  { id: 4, name: "Twin", role: "sales manager", org: ORG, is_active: true },
  { id: 5, name: "Twin", role: "senior sales manager", org: ORG, is_active: true },
  { id: 6, name: "Asha Admin", role: "admin", org: ORG, is_active: true },
  { id: 7, name: "Foreign SM", role: "sales manager", org: OTHER, is_active: true },
  { id: 8, name: "Gone SM", role: "sales manager", org: ORG, is_active: true, deleted: true },
  { id: 9, name: "Reused", role: "sales manager", org: ORG, is_active: false },
  { id: 10, name: "Reused", role: "sales manager", org: ORG, is_active: true },
  { id: 11, name: "Null Active", role: "sales manager", org: ORG, is_active: null },
];

const client = {
  sql: [] as string[],
  async query(sql: string, params: unknown[] = []) {
    this.sql.push(sql);
    const [org, key] = params as [string, number | string];
    const rows = USERS.filter((u) => u.org === org && !u.deleted)
      .filter((u) => (sql.includes("AND id = $2") ? u.id === key
        : u.name.trim().toLowerCase() === String(key).trim().toLowerCase()))
      .sort((a, b) => Number(b.is_active === true) - Number(a.is_active === true) || a.id - b.id)
      .map((u) => ({ id: u.id, name: u.name, is_active: u.is_active,
        normalized_role: u.role.trim().toLowerCase().replace(/_/g, " ") }));
    return { rows };
  },
};

const byId = (id: number) => resolveLeadAssignee(client, ORG, { id, name: "ignored" });
const byName = (name: string) => resolveLeadAssignee(client, ORG, { id: null, name });

describe("resolveLeadAssignee", () => {
  it("active SM by id → canonical name and normalised role", async () => {
    expect(await byId(1)).toEqual({ ok: true, assignee: { id: 1, name: "Amit SM", normalizedRole: "sales manager" } });
  });

  it("id wins over a mismatched name in the request", async () => {
    const r = await resolveLeadAssignee(client, ORG, { id: 3, name: "Amit SM" });
    expect(r).toMatchObject({ ok: true, assignee: { id: 3, name: "Neha" } });
  });

  it("inactive employee by id → ASSIGNEE_INACTIVE", async () => {
    expect(await byId(2)).toEqual({ ok: false, code: "ASSIGNEE_INACTIVE" });
  });

  it("is_active NULL is treated as inactive", async () => {
    expect(await byId(11)).toEqual({ ok: false, code: "ASSIGNEE_INACTIVE" });
  });

  it("another organization's employee id → ASSIGNEE_NOT_FOUND", async () => {
    expect(await byId(7)).toEqual({ ok: false, code: "ASSIGNEE_NOT_FOUND" });
  });

  it("soft-deleted employee → ASSIGNEE_NOT_FOUND", async () => {
    expect(await byId(8)).toEqual({ ok: false, code: "ASSIGNEE_NOT_FOUND" });
  });

  it("unknown id → ASSIGNEE_NOT_FOUND", async () => {
    expect(await byId(999)).toEqual({ ok: false, code: "ASSIGNEE_NOT_FOUND" });
  });

  it("non-assignable role (admin) → INVALID_ASSIGNEE_ROLE", async () => {
    expect(await byId(6)).toEqual({ ok: false, code: "INVALID_ASSIGNEE_ROLE" });
  });

  it("name fallback: inactive-only name → ASSIGNEE_INACTIVE (no longer silently assigned)", async () => {
    expect(await byName("old sm")).toEqual({ ok: false, code: "ASSIGNEE_INACTIVE" });
  });

  it("name fallback: two active same-name employees → ASSIGNEE_AMBIGUOUS", async () => {
    expect(await byName("Twin")).toEqual({ ok: false, code: "ASSIGNEE_AMBIGUOUS" });
  });

  it("name fallback: one active + one inactive with same name → the active one", async () => {
    expect(await byName("Reused")).toMatchObject({ ok: true, assignee: { id: 10 } });
  });

  it("name fallback: unknown free-text name → ASSIGNEE_NOT_FOUND (no free-text insert)", async () => {
    expect(await byName("Nobody")).toEqual({ ok: false, code: "ASSIGNEE_NOT_FOUND" });
    expect(await byName("   ")).toEqual({ ok: false, code: "ASSIGNEE_NOT_FOUND" });
  });

  it("name fallback is org-scoped", async () => {
    expect(await byName("Foreign SM")).toEqual({ ok: false, code: "ASSIGNEE_NOT_FOUND" });
  });

  it("every query carries the organization predicate and deleted_at filter", () => {
    for (const s of client.sql) {
      expect(s).toContain("organization_id = $1");
      expect(s).toContain("deleted_at IS NULL");
    }
  });
});

describe("parseAssigneeId", () => {
  it("accepts positive integers and numeric strings only", () => {
    expect(parseAssigneeId(5)).toBe(5);
    expect(parseAssigneeId("12")).toBe(12);
    for (const bad of [0, -1, 1.5, "abc", "1; DROP", NaN, {}, []]) expect(parseAssigneeId(bad)).toBeNull();
    for (const none of [undefined, null, ""]) expect(parseAssigneeId(none)).toBeNull();
  });
});
