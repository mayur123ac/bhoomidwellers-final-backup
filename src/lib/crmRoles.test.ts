// @vitest-environment node
//
// The six-role gate (0a-1A, plan section 11.11). The inputs below that are not
// one of the six roles are INPUTS, not roles: no fixture behaves differently per
// value, and no role code is added anywhere.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const m = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getOrganizationId: vi.fn(),
}));

vi.mock("@/lib/serverAuth", () => ({ requireSession: () => m.requireSession() }));
vi.mock("@/lib/tenantContext", () => ({ getOrganizationId: () => m.getOrganizationId() }));

import { CRM_ROLES, toCrmRole, requireCrmSession } from "./crmRoles";

const signedIn = (role: string, userId: number | null = 7) =>
  m.requireSession.mockResolvedValue({ ok: true, session: { _id: String(userId), name: "T", role }, userId });

beforeEach(() => {
  m.requireSession.mockReset();
  m.getOrganizationId.mockReset();
  m.getOrganizationId.mockResolvedValue("00000000-0000-4000-8000-000000000001");
});

describe("CRM_ROLES / toCrmRole", () => {
  it("is exactly the six roles", () => {
    expect([...CRM_ROLES].sort()).toEqual(
      ["admin", "hr", "receptionist", "sales manager", "site head", "sourcing manager"],
    );
  });

  it.each([
    ["Admin", "admin"], ["site_head", "site head"], ["Site_Head", "site head"], [" SALES MANAGER ", "sales manager"],
    ["sourcing_manager", "sourcing manager"], ["HR", "hr"], ["Receptionist", "receptionist"],
  ])("normalises %j to %j", (raw, want) => expect(toCrmRole(raw)).toBe(want));

  it.each([
    "senior sales manager", "Senior_Sales_Manager", " SENIOR SALES MANAGER ", "caller", "telecaller",
    "closing manager", "channel partner manager", "management", "super admin", "super_admin",
    "", "admin2", "administrator", "sourcing", "hr manager", null, undefined, 42,
  ])("refuses %j", (raw) => expect(toCrmRole(raw as unknown)).toBeNull());
});

describe("requireCrmSession", () => {
  it.each(CRM_ROLES)("admits %s when no role list narrows it", async (role) => {
    signedIn(role);
    const gate = await requireCrmSession();
    expect(gate.ok).toBe(true);
    if (gate.ok) expect(gate.role).toBe(role);
  });

  it("answers 403 ROLE_NOT_SUPPORTED for a value outside the six, even when it is in `allowed`-looking text", async () => {
    signedIn("senior_sales_manager");
    const gate = await requireCrmSession(["admin", "sales manager"]);
    expect(gate.ok).toBe(false);
    if (!gate.ok) {
      expect(gate.response.status).toBe(403);
      expect((await gate.response.json()).code).toBe("ROLE_NOT_SUPPORTED");
    }
  });

  it("answers 403 FORBIDDEN for a CRM role that is not in `allowed`", async () => {
    signedIn("hr");
    const gate = await requireCrmSession(["admin", "site head"]);
    expect(gate.ok).toBe(false);
    if (!gate.ok) {
      expect(gate.response.status).toBe(403);
      expect((await gate.response.json()).code).toBe("FORBIDDEN");
    }
  });

  it("admits a role that is in `allowed`", async () => {
    signedIn("site_head");
    expect((await requireCrmSession(["admin", "site head"])).ok).toBe(true);
  });

  it("answers 403 ORGANIZATION_REQUIRED when the session cannot be tied to one organization", async () => {
    signedIn("admin");
    m.getOrganizationId.mockRejectedValue(new Error("ambiguous"));
    const gate = await requireCrmSession();
    expect(gate.ok).toBe(false);
    if (!gate.ok) {
      expect(gate.response.status).toBe(403);
      expect((await gate.response.json()).code).toBe("ORGANIZATION_REQUIRED");
    }
  });

  it("passes a requireSession refusal through unchanged (401 or 403) and never reads the organization", async () => {
    const response = new Response(JSON.stringify({ code: "UNAUTHORIZED" }), { status: 401 });
    m.requireSession.mockResolvedValue({ ok: false, response });
    const gate = await requireCrmSession(["admin"]);
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.response).toBe(response);
    expect(m.getOrganizationId).not.toHaveBeenCalled();
  });
});

// ── The in-scope role lists carry no value outside the six ───────────────────
// 0a-1A touches these files; none of their executable code may name a role the
// CRM does not have. Comments are stripped first: they explain what was removed.
describe("0a-1A files name no role outside the six", () => {
  const SRC = join(__dirname, "..");
  const FILES = [
    "app/api/followups/route.ts",
    "app/api/followups/read/route.ts",
    "app/api/followups/unread-count/route.ts",
    "app/api/leads/[id]/follow-ups/route.ts",
    "app/api/reminders/route.ts",
    "app/api/reminders/process/route.ts",
    "app/api/channel-partners/[id]/overview/route.ts",
    "lib/reminderEvents.ts",
  ];
  const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const OUTSIDE = /super[ _]admin|senior[ _]sales[ _]manager|telecaller|closing[ _]manager|channel[ _]partner[ _]manager|["'`]caller["'`]/i;

  it.each(FILES)("%s", (rel) => {
    const code = stripComments(readFileSync(join(SRC, rel), "utf8"));
    expect(code.match(OUTSIDE)?.[0] ?? null).toBeNull();
  });
});
