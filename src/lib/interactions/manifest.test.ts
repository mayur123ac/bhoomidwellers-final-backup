import { describe, it, expect } from "vitest";
import { digestOf, combineDigests, decodeManifest, encodeManifest, boundaryOf } from "./manifest";
import { decodeCursor, encodeCursor } from "./cursor";
import { comparePositions, afterPosition, throughBoundary } from "./common";
import { compositeId, splitCompositeId, type Position } from "./types";

describe("digestOf", () => {
  const rows = [{ id: "followup:1", version: "a:0" }, { id: "followup:2", version: "b:1" }];
  it("is deterministic and order-independent", () => {
    expect(digestOf(rows)).toBe(digestOf([...rows].reverse()));
    expect(digestOf(rows)).toBe(digestOf(rows));
  });
  it("changes when an item is added, removed or its version changes", () => {
    const d = digestOf(rows);
    expect(digestOf([...rows, { id: "followup:3", version: "c:0" }])).not.toBe(d);
    expect(digestOf(rows.slice(1))).not.toBe(d);
    expect(digestOf([{ ...rows[0], version: "a:1" }, rows[1]])).not.toBe(d);
  });
  it("an empty window has a stable digest and distinguishes composite ids from raw ids", () => {
    expect(digestOf([])).toBe(digestOf([]));
    expect(digestOf([{ id: "followup:1", version: "v" }])).not.toBe(digestOf([{ id: "reminder:1", version: "v" }]));
  });
  it("carries no content: only a count and a hash", () => {
    expect(digestOf(rows)).toMatch(/^2-[0-9a-f]+$/);
  });
  it("composes: digest(page 1 + page 2) = combine(digest(page 1), digest(page 2))", () => {
    const all = Array.from({ length: 300 }, (_, i) => ({ id: `followup:${i}`, version: `${1_700_000_000_000 + (i % 7)}:${i % 3}` }));
    const a = all.slice(0, 120), b = all.slice(120);
    expect(combineDigests(digestOf(a), digestOf(b))).toBe(digestOf(all));
    expect(combineDigests(digestOf([]), digestOf(all))).toBe(digestOf(all));
    expect(combineDigests("not-a-digest", digestOf(a))).toBeNull();
  });
});

describe("manifest token", () => {
  const v2 = { v: 2 as const, o: "created" as const, through: 1700000000000, tid: "followup:12", n: 3, l: 5, d: { followup: "3-ab" } };
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  it("round-trips (v2)", () => expect(decodeManifest(encodeManifest(v2))).toEqual(v2));
  it("an unbounded window is a v2 token with no edge", () => {
    const t = { ...v2, through: null, tid: null };
    expect(decodeManifest(encodeManifest(t))).toEqual(t);
    expect(boundaryOf(t)).toBeNull();
  });
  it("the edge says exactly which item closes the window", () => {
    expect(boundaryOf(v2)).toEqual({ t: 1700000000000, s: "followup", i: "12" });
  });
  it("a legacy v1 token is still understood, with no exact edge", () => {
    const v1 = { v: 1 as const, o: "created" as const, through: 1700000000000, n: 3, d: { followup: "3-ab" } };
    expect(decodeManifest(encodeManifest(v1))).toEqual(v1);
    expect(boundaryOf(v1)).toEqual({ t: 1700000000000, s: null, i: null });
  });
  it("rejects anything but the documented shape", () => {
    for (const bad of [
      "", "!!", null, enc({}), enc({ ...v2, v: 3 }), enc({ ...v2, o: "x" }), enc({ ...v2, through: -1 }), enc({ ...v2, n: 1.5 }),
      enc({ ...v2, d: { bogus: "1-a" } }), enc({ ...v2, d: { followup: 5 } }), enc({ ...v2, d: { followup: "x".repeat(30) } }),
      enc({ ...v2, d: [] }), "a".repeat(2001),
      enc({ ...v2, tid: null }), // an edge time with no edge item
      enc({ ...v2, tid: "reminder:3" }), // reminders are never a window edge
      enc({ ...v2, tid: "cp_feedback:123" }), // not a uuid
      enc({ ...v2, tid: "followup:1;2" }),
      enc({ ...v2, through: null, tid: "followup:1" }),
      enc({ ...v2, l: 0 }), enc({ ...v2, l: undefined }),
    ]) expect(decodeManifest(bad as string | null), JSON.stringify(bad)).toBeNull();
  });
});

describe("cursor", () => {
  const c = { t: 5, s: "cp_feedback" as const, i: "550e8400-e29b-41d4-a716-446655440000", o: "activity" as const, l: 9, u: 3 };
  it("round-trips and rejects garbage", () => {
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor(null)).toBeNull();
    expect(decodeCursor("!!")).toBe("invalid");
    expect(decodeCursor("e30.aaaaaaaaaaaaaaaaaaaaaa")).toBe("invalid");
  });
  it("is signed: changing any part of the payload invalidates it", () => {
    const [payload, sig] = encodeCursor(c).split(".");
    const forged = Buffer.from(JSON.stringify({ ...c, l: 10 })).toString("base64url");
    expect(decodeCursor(`${forged}.${sig}`)).toBe("invalid");
    expect(decodeCursor(payload)).toBe("invalid");
    expect(decodeCursor(`${payload}.${sig}x`)).toBe("invalid");
  });
  it("a different server secret does not honour it", () => {
    const old = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = "secret-one";
    const token = encodeCursor(c);
    process.env.SESSION_SECRET = "secret-two";
    expect(decodeCursor(token)).toBe("invalid");
    process.env.SESSION_SECRET = old;
  });
  it("refuses an id that does not belong to its source", () => {
    expect(decodeCursor(encodeCursor({ ...c, s: "followup", i: c.i }))).toBe("invalid");
    expect(decodeCursor(encodeCursor({ ...c, i: "12" }))).toBe("invalid");
  });
});

describe("composite ids", () => {
  it("split back and refuse unknown sources", () => {
    expect(splitCompositeId(compositeId("cp_feedback", "550e8400-e29b-41d4-a716-446655440000")))
      .toEqual({ source: "cp_feedback", sourceId: "550e8400-e29b-41d4-a716-446655440000" });
    expect(splitCompositeId("followup:")).toBeNull();
    expect(splitCompositeId("nope:1")).toBeNull();
    expect(splitCompositeId("123")).toBeNull();
  });
});

describe("the total order", () => {
  const P = (t: number, s: Position["s"], i: string): Position => ({ t, s, i });
  it("is time, then source rank, then the source's own id (numeric, not textual), all descending", () => {
    const list = [P(5, "followup", "9"), P(5, "followup", "10"), P(5, "cp_feedback", "aaaaaaaa-0000-4000-8000-000000000001"),
      P(5, "site_visit_report", "100"), P(6, "site_visit_report", "1"), P(4, "followup", "99")];
    const sorted = [...list].sort(comparePositions);
    expect(sorted.map((x) => `${x.t}:${x.s}:${x.i}`)).toEqual([
      "6:site_visit_report:1",
      "5:followup:10", "5:followup:9",
      "5:cp_feedback:aaaaaaaa-0000-4000-8000-000000000001",
      "5:site_visit_report:100",
      "4:followup:99",
    ]);
  });
  it("'after the cursor' and 'up to the boundary' split any set of rows with no gap and no overlap", () => {
    const rows: Position[] = [];
    for (const t of [4, 5, 6]) for (const s of ["followup", "cp_feedback", "site_visit_report"] as const) {
      for (const n of [1, 9, 10]) rows.push(P(t, s, s === "cp_feedback" ? `00000000-0000-4000-8000-00000000000${n % 10}` : String(n)));
    }
    for (const cur of rows) {
      const after = rows.filter((r) => comparePositions(cur, r) < 0);
      const upTo = rows.filter((r) => comparePositions(r, cur) <= 0);
      expect(after.length + upTo.length).toBe(rows.length);
      expect(after.filter((r) => upTo.includes(r))).toEqual([]);
    }
  });
  it("the SQL predicates have the shape each source relationship requires", () => {
    const vals: unknown[] = [];
    const push = (x: unknown) => (vals.push(x), `$${vals.length}`);
    const cur = P(5, "cp_feedback", "00000000-0000-4000-8000-000000000001");
    expect(afterPosition("cp_feedback", "MS", "f.id", cur, push)).toContain("f.id <");
    // followup outranks cp_feedback: rows tied on the time sort BEFORE the cursor, so only older rows follow
    const f = afterPosition("followup", "MS", "f.id", cur, push);
    expect(f).toContain("MS <");
    expect(f).not.toContain("<=");
    // site_visit_report is outranked by cp_feedback: tied rows sort AFTER the cursor
    expect(afterPosition("site_visit_report", "MS", "r.id", cur, push)).toContain("MS <=");
    expect(throughBoundary("followup", "MS", "f.id", { t: 5, s: "cp_feedback", i: cur.i }, push)).toContain("MS >=");
    expect(throughBoundary("site_visit_report", "MS", "r.id", { t: 5, s: "cp_feedback", i: cur.i }, push)).toContain("MS >");
    expect(throughBoundary("followup", "MS", "f.id", { t: 5, s: null, i: null }, push)).toMatch(/^MS >= \$\d+::bigint$/);
  });
});
