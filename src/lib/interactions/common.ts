// lib/interactions/common.ts — small helpers shared by the source modules.
//
// The timeline order is total and is decided HERE, once, for every source:
//
//   sort time DESC  →  source rank DESC  →  the source's own id DESC
//
// SQL (keyset predicates, ORDER BY) and JavaScript (compareItems) both follow it, so a
// page boundary, a manifest window and a merged page can never disagree about where
// an item sits — however many rows share one millisecond.

import type { Boundary, ListOpts, Position, TimelineSource, VersionOpts } from "./types";

/**
 * timestamptz → epoch milliseconds (bigint comes back from pg as a string).
 * NULL becomes 0, exactly as toMs() reads it, so SQL and JS rank a missing time alike.
 */
export const epochMs = (col: string) => `COALESCE((EXTRACT(EPOCH FROM ${col}) * 1000)::bigint, 0)`;

export const toMs = (v: unknown): number => {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export const isoOrNull = (ms: number): string | null => (ms > 0 ? new Date(ms).toISOString() : null);

/** A source returns at most one page plus one probe row: the keyset needs no slack for ties. */
export const fetchLimit = (opts: ListOpts) => opts.limit + 1;

/** The manifest path never asks a source for more than this many rows (plus one probe). */
export const MANIFEST_CAP = 500;
export const manifestFetchLimit = (opts: VersionOpts) => opts.cap + 1;

// ── total order ─────────────────────────────────────────────────────────────

/** Fixed, arbitrary-but-stable rank that separates sources inside one millisecond. */
export const SOURCE_RANK: Record<TimelineSource, number> = { followup: 3, cp_feedback: 2, site_visit_report: 1 };

export type IdKind = "int" | "uuid";
const ID_KIND: Record<TimelineSource, IdKind> = { followup: "int", cp_feedback: "uuid", site_visit_report: "int" };
export const idKindOf = (s: TimelineSource): IdKind => ID_KIND[s];

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INT_RE = /^[0-9]{1,15}$/;

/** True when `id` is a well-formed id of that source (what a cursor or token may carry). */
export const validSourceId = (s: TimelineSource, id: string) =>
  ID_KIND[s] === "uuid" ? UUID_RE.test(id) : INT_RE.test(id);

/** Compare two ids of the SAME source in that source's native order. */
export function compareSourceIds(s: TimelineSource, a: string, b: string): number {
  if (ID_KIND[s] === "int") return Number(a) - Number(b);
  const x = a.toLowerCase(), y = b.toLowerCase(); // uuid: byte order == lowercase hex order
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Negative when `a` sorts BEFORE `b` (newer first). */
export function comparePositions(a: Position, b: Position): number {
  if (a.t !== b.t) return b.t - a.t;
  if (a.s !== b.s) return SOURCE_RANK[b.s] - SOURCE_RANK[a.s];
  return compareSourceIds(a.s, b.i, a.i);
}

type Push = (v: unknown) => string;
const idParam = (kind: IdKind, push: Push, id: string) => `${push(id)}::${kind === "uuid" ? "uuid" : "bigint"}`;

/**
 * SQL: rows strictly AFTER `pos` in the global order (older, or tied and ranked lower).
 *   same source      → time < t, or time = t and id < pos.id
 *   lower-ranked     → time <= t   (every tied row sorts after the cursor)
 *   higher-ranked    → time <  t   (every tied row sorts before it)
 */
export function afterPosition(self: TimelineSource, msExpr: string, idExpr: string, pos: Position, push: Push): string {
  const t = `${push(pos.t)}::bigint`;
  if (self === pos.s) {
    return `(${msExpr} < ${t} OR (${msExpr} = ${t} AND ${idExpr} < ${idParam(ID_KIND[self], push, pos.i)}))`;
  }
  return SOURCE_RANK[self] < SOURCE_RANK[pos.s] ? `${msExpr} <= ${t}` : `${msExpr} < ${t}`;
}

/**
 * SQL: rows at or BEFORE the boundary in the global order — the exact window of a client
 * that holds everything from the newest item down to and including the boundary item.
 * A legacy (v1) boundary has no item: every row at or after its time is included.
 */
export function throughBoundary(self: TimelineSource, msExpr: string, idExpr: string, b: Boundary, push: Push): string {
  const t = `${push(b.t)}::bigint`;
  if (b.s === null || b.i === null) return `${msExpr} >= ${t}`;
  if (self === b.s) {
    return `(${msExpr} > ${t} OR (${msExpr} = ${t} AND ${idExpr} >= ${idParam(ID_KIND[self], push, b.i)}))`;
  }
  return SOURCE_RANK[self] > SOURCE_RANK[b.s] ? `${msExpr} >= ${t}` : `${msExpr} > ${t}`;
}

/** SQL: the activity time of a delta (`?since=`) bound, on the source's change column. */
export const sinceBound = (msExpr: string, sinceMs: number | null, push: Push) =>
  sinceMs === null ? "" : ` AND ${msExpr} >= ${push(sinceMs)}::bigint`;

/** Errors that mean "this source is not set up here" rather than "it failed". */
export function isSetupPending(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703"; // undefined_table, undefined_column
}

/** Positive-integer ids from composite source ids; anything else is dropped. */
export function numericIds(ids: string[]): number[] {
  return ids.filter((s) => INT_RE.test(s)).map(Number);
}
