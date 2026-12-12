import { describe, it, expect } from "vitest";
import {
  cpJoinSql, effectiveSmSql, effectiveSourcingManagerId, isEffectiveSourcingOwner, ownedBySourcingSql,
} from "./sourcingOwnership";

const A = 11, B = 22;

describe("effective Sourcing Manager (lead first, partner as fallback)", () => {
  it("lead assigned to A, partner to B: A wins", () => {
    expect(effectiveSourcingManagerId(A, B)).toBe(A);
    expect(isEffectiveSourcingOwner(A, A, B)).toBe(true);
    expect(isEffectiveSourcingOwner(B, A, B)).toBe(false);
  });
  it("lead has none, partner assigned to B: B wins", () => {
    expect(effectiveSourcingManagerId(null, B)).toBe(B);
    expect(isEffectiveSourcingOwner(B, null, B)).toBe(true);
    expect(isEffectiveSourcingOwner(A, null, B)).toBe(false);
  });
  it("neither assigned: nobody owns it", () => {
    expect(effectiveSourcingManagerId(null, null)).toBeNull();
    expect(isEffectiveSourcingOwner(A, null, null)).toBe(false);
    expect(isEffectiveSourcingOwner(null, null, null)).toBe(false);
    expect(isEffectiveSourcingOwner(undefined, undefined, undefined)).toBe(false);
  });
  it("a lead with no partner is owned by its own assignment alone", () => {
    expect(isEffectiveSourcingOwner(A, A, null)).toBe(true);
    expect(isEffectiveSourcingOwner(A, null, null)).toBe(false);
  });
  it("reassigning the lead from A to B moves ownership", () => {
    expect(isEffectiveSourcingOwner(A, A, null)).toBe(true);
    expect(isEffectiveSourcingOwner(A, B, null)).toBe(false);
    expect(isEffectiveSourcingOwner(B, B, null)).toBe(true);
  });
  it("ids arrive as strings or numbers; junk is not an id", () => {
    expect(isEffectiveSourcingOwner("11", "11", null)).toBe(true);
    expect(isEffectiveSourcingOwner(11, "abc", 11)).toBe(true); // junk lead value falls back
    expect(isEffectiveSourcingOwner(0, 0, 0)).toBe(false);
  });
});

describe("the SQL form states the same rule once", () => {
  it("uses COALESCE(lead, partner) with the given aliases", () => {
    expect(effectiveSmSql()).toBe("COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)");
    expect(effectiveSmSql("x", "p")).toBe("COALESCE(x.sourcing_manager_id, p.assigned_sourcing_manager_id)");
    expect(ownedBySourcingSql("$3")).toBe("COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id) = $3");
  });
  it("the partner join is organization-scoped", () => {
    const j = cpJoinSql();
    expect(j).toContain("cp.organization_id = w.organization_id");
    expect(j).toMatch(/^LEFT JOIN channel_partners cp/);
  });
});
