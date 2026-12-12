import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/serverAuth", () => ({ requireSession: vi.fn() }));
vi.mock("@/lib/tenantContext", () => ({ getOrganizationId: vi.fn() }));
vi.mock("@/lib/db", () => ({ isDbError: (e: any) => e?.code === "ECONNREFUSED" }));

import { svErrorResponse } from "@/lib/siteVisitInsightsHttp";
import { SvError } from "@/lib/siteVisitInsightsDb";

const pgErr = (code: string, message = "x") => Object.assign(new Error(message), { code });
const run = async (e: unknown) => {
  const res = svErrorResponse(e, "test");
  return { status: res.status, body: await res.json() };
};

describe("svErrorResponse (audit F2)", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});

  it("a missing table (42P01) is SETUP_PENDING", async () => {
    const r = await run(pgErr("42P01", 'relation "site_visit_reports" does not exist'));
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("SETUP_PENDING");
    expect(r.body.message).toMatch(/not set up/);
  });

  it("a missing column (42703) is SCHEMA_OUTDATED, not 'not set up'", async () => {
    const r = await run(pgErr("42703", 'column "use_type" does not exist'));
    expect(r.status).toBe(503);
    expect(r.body.code).toBe("SCHEMA_OUTDATED");
    expect(r.body.message).toMatch(/database update/);
    expect(r.body.message).not.toMatch(/not set up/);
  });

  it("keeps the other mappings", async () => {
    expect((await run(pgErr("23505"))).status).toBe(409);
    expect((await run(pgErr("23514"))).body.code).toBe("CONSTRAINT");
    expect((await run(pgErr("ECONNREFUSED"))).body.code).toBe("DB_UNAVAILABLE");
    const sv = await run(new SvError(409, "clash", "VISIT_CLASH", { nextVisitAt: "taken" }));
    expect(sv).toEqual({ status: 409, body: { success: false, message: "clash", code: "VISIT_CLASH", errors: { nextVisitAt: "taken" } } });
    expect((await run(new Error("boom"))).status).toBe(500);
  });
});
