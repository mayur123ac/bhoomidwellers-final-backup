// lib/interactions/timeline.ts — merge the sources into one deterministic timeline.
//
// Authorization already happened (access.ts). This module only reads, merges and
// orders. Every source runs independently under Promise.allSettled: a failing
// source is reported `unavailable` (or `setup_pending` when its table/column is
// not there) and its items are simply absent from THIS response — never an empty
// "available" result, so a client keeps what it already loaded for that source.

import { followUpSource } from "./followUpSource";
import { cpThreadSource } from "./cpThreadSource";
import { reportSource } from "./reportSource";
import { loadActiveReminders } from "./reminderSource";
import { query } from "../db";
import { paramList } from "../cpFeedback";
import { comparePositions, isSetupPending } from "./common";
import { boundaryOf, combineDigests, digestOf, encodeManifest, MAX_WINDOW } from "./manifest";
import { encodeCursor } from "./cursor";
import {
  SOURCE_KEY,
  TIMELINE_SOURCES,
  splitCompositeId,
  type InteractionItem,
  type InteractionReminder,
  type InteractionSource,
  type ManifestCheck,
  type ManifestToken,
  type PageCursor,
  type Position,
  type SortOrder,
  type SourceKey,
  type SourceStatus,
  type TimelineSource,
  type TimelineSourceModule,
  type VersionOpts,
  type VersionRow,
  type ViewerCtx,
} from "./types";

export const MODULES: readonly TimelineSourceModule[] = [followUpSource, cpThreadSource, reportSource];

export type StatusMap = Record<SourceKey, SourceStatus>;

export const freshStatus = (): StatusMap => ({
  followups: "available", cpFeedback: "available", reminders: "available", siteVisitReports: "available",
});

function classify(err: unknown): SourceStatus {
  return isSetupPending(err) ? "setup_pending" : "unavailable";
}

/** Run `fn` for every timeline source, isolating failures. */
async function settle<T>(
  status: StatusMap,
  fn: (m: TimelineSourceModule) => Promise<T>,
): Promise<Partial<Record<TimelineSource, T>>> {
  const out: Partial<Record<TimelineSource, T>> = {};
  const done = await Promise.allSettled(MODULES.map((m) => fn(m)));
  done.forEach((r, i) => {
    const m = MODULES[i];
    if (r.status === "fulfilled") out[m.source] = r.value;
    else {
      status[SOURCE_KEY[m.source]] = classify(r.reason);
      // Server log only; the client receives the status, never the cause.
      console.error(`interactions: source ${m.source} failed:`, (r.reason as { code?: string })?.code ?? "error");
    }
  });
  return out;
}

async function settleReminders(ctx: ViewerCtx, status: StatusMap): Promise<InteractionReminder[] | null> {
  try {
    return await loadActiveReminders(ctx);
  } catch (err) {
    status.reminders = classify(err);
    console.error("interactions: source reminder failed:", (err as { code?: string })?.code ?? "error");
    return null;
  }
}

const sortMsOf = (i: InteractionItem, o: SortOrder) => (o === "activity" ? i.sort.activityMs : i.sort.createdMs);
const posOf = (i: InteractionItem, o: SortOrder): Position => ({ t: sortMsOf(i, o), s: i.source, i: i.sourceId });

/** Newest first; ties by source rank, then the source's own id, descending. Total and deterministic. */
export function compareItems(o: SortOrder) {
  return (a: InteractionItem, b: InteractionItem) => comparePositions(posOf(a, o), posOf(b, o));
}

/**
 * The manifest rows of one window for every timeline source. ONE statement (UNION ALL)
 * in the normal case; if it fails for any reason the sources are queried one by one
 * under Promise.allSettled, so a single failing source is still isolated and reported.
 */
async function loadVersions(
  ctx: ViewerCtx, opts: VersionOpts, status: StatusMap,
): Promise<Partial<Record<TimelineSource, VersionRow[]>>> {
  try {
    const { values, p } = paramList();
    const frags = MODULES.map((m) => m.versionFragment(ctx, opts, p));
    const rows = await query(frags.map((f) => f.sql).join("\nUNION ALL\n"), values);
    const out: Partial<Record<TimelineSource, VersionRow[]>> = {};
    MODULES.forEach((m, i) => {
      out[m.source] = rows.filter((r) => r.src === m.source).map(frags[i].parse);
    });
    return out;
  } catch {
    return settle(status, (m) => m.versions(ctx, opts));
  }
}

export interface PageRequest {
  limit: number;
  /** The previous page's last item (already verified against this lead, viewer and order). */
  cursor: PageCursor | null;
  order: SortOrder;
  /**
   * The client's manifest of everything loaded so far, closing exactly at `cursor`
   * (already verified). The page's token extends it; without it a cursor page returns none.
   */
  prev: ManifestToken | null;
}

export interface TimelineResult {
  items: InteractionItem[];
  reminders: InteractionReminder[];
  nextCursor: string | null;
  status: StatusMap;
  manifest: string | null;
}

/**
 * The manifest of the window the client holds AFTER this page: the previous window (from
 * its own token) plus exactly the items returned here. Nothing is re-read from the
 * database, so a row committed between the page read and now cannot be digested into a
 * window the client never received.
 */
function extendManifest(
  ctx: ViewerCtx, order: SortOrder, page: InteractionItem[], more: boolean,
  prev: ManifestToken | null, hasCursor: boolean, status: StatusMap, reminders: InteractionReminder[] | null,
): string | null {
  if (hasCursor && !prev) return null; // a later page cannot know what came before it
  const d: ManifestToken["d"] = {};
  for (const m of MODULES) {
    if (status[SOURCE_KEY[m.source]] !== "available") continue; // partial window: no digest, never "empty"
    const own = digestOf(page.filter((i) => i.source === m.source).map((i) => ({ id: i.id, version: i.version })));
    if (!hasCursor) { d[m.source] = own; continue; }
    const before = prev!.d[m.source];
    const combined = before ? combineDigests(before, own) : null;
    if (combined) d[m.source] = combined;
  }
  if (reminders) d.reminder = digestOf(reminders.map((r) => ({ id: r.id, version: r.version })));
  const last = page[page.length - 1];
  // Nothing left to load: the window is unbounded, so a new, older item is caught too.
  const edge = more && last ? last : null;
  return encodeManifest({
    v: 2, o: order,
    through: edge ? sortMsOf(edge, order) : null,
    tid: edge ? edge.id : null,
    n: (hasCursor ? prev!.n : 0) + page.length,
    l: ctx.leadId,
    d,
  });
}

/** One page of the timeline, newest first. */
export async function loadTimelinePage(ctx: ViewerCtx, req: PageRequest): Promise<TimelineResult> {
  const status = freshStatus();
  const [bySource, reminders] = await Promise.all([
    settle(status, (m) => m.list(ctx, { limit: req.limit, cursor: req.cursor, order: req.order, sinceMs: null, ids: null })),
    settleReminders(ctx, status),
  ]);

  // Every source already returned only rows strictly after the cursor, in the global
  // order, at most limit+1 of them: the merge below is exact, however many rows tie.
  const cmp = compareItems(req.order);
  const merged: InteractionItem[] = [];
  for (const m of MODULES) merged.push(...(bySource[m.source] ?? []));
  merged.sort(cmp);
  const page = merged.slice(0, req.limit);
  const more = merged.length > req.limit;

  const last = page[page.length - 1];
  const nextCursor = more && last
    ? encodeCursor({ ...posOf(last, req.order), o: req.order, l: ctx.leadId, u: ctx.userId })
    : null;
  const manifest = extendManifest(ctx, req.order, page, more, req.prev, req.cursor !== null, status, reminders);
  return { items: page, reminders: reminders ?? [], nextCursor, status, manifest };
}

/** Items changed at or after `sinceMs` (a delta), per source capped; reset when over the cap. */
export async function loadDelta(
  ctx: ViewerCtx, sinceMs: number, order: SortOrder, cap: number,
): Promise<TimelineResult & { tooMany: boolean }> {
  const status = freshStatus();
  const [bySource, reminders] = await Promise.all([
    settle(status, (m) => m.list(ctx, { limit: cap, cursor: null, order, sinceMs, ids: null })),
    settleReminders(ctx, status),
  ]);
  let tooMany = false;
  const items: InteractionItem[] = [];
  for (const m of MODULES) {
    const rows = bySource[m.source];
    if (!rows) continue;
    if (rows.length > cap) tooMany = true;
    items.push(...rows.slice(0, cap));
  }
  items.sort(compareItems(order));
  return { items, reminders: reminders ?? [], nextCursor: null, status, manifest: null, tooMany };
}

/** Full items for specific composite ids; `gone` = asked for but not visible/present now. */
export async function loadByIds(
  ctx: ViewerCtx, ids: { source: InteractionSource; sourceId: string }[], order: SortOrder,
): Promise<{ items: InteractionItem[]; gone: string[]; reminders: InteractionReminder[]; status: StatusMap }> {
  const status = freshStatus();
  const want = new Map<TimelineSource, string[]>();
  for (const { source, sourceId } of ids) {
    if (source === "reminder") continue;
    want.set(source, [...(want.get(source) ?? []), sourceId]);
  }
  const wantReminders = ids.some((i) => i.source === "reminder");
  const [bySource, reminders] = await Promise.all([
    settle(status, async (m) => {
      const list = want.get(m.source);
      if (!list || list.length === 0) return [] as InteractionItem[];
      return m.list(ctx, { limit: list.length, cursor: null, order, sinceMs: null, ids: list });
    }),
    wantReminders ? settleReminders(ctx, status) : Promise.resolve([] as InteractionReminder[]),
  ]);
  const items: InteractionItem[] = [];
  const gone: string[] = [];
  for (const m of MODULES) {
    const rows = bySource[m.source];
    const asked = want.get(m.source) ?? [];
    if (!rows) continue; // source unavailable: NOT "gone"
    items.push(...rows);
    const have = new Set(rows.map((r) => r.sourceId));
    for (const id of asked) if (!have.has(id)) gone.push(`${m.source}:${id}`);
  }
  if (wantReminders && reminders) {
    const have = new Set(reminders.map((r) => r.sourceId));
    for (const i of ids) if (i.source === "reminder" && !have.has(i.sourceId)) gone.push(`reminder:${i.sourceId}`);
  }
  items.sort(compareItems(order));
  return { items, gone, reminders: reminders ?? [], status };
}

// ── manifest ────────────────────────────────────────────────────────────────

export interface ManifestOutcome {
  reset: boolean;
  resetReason?: "window_too_large" | "source_window_too_large";
  check: Record<InteractionSource, ManifestCheck>;
  /** authoritative (id, version) list for each mismatching source */
  reconcile: Partial<Record<SourceKey, { id: string; version: string }[]>>;
  status: StatusMap;
  reminders: InteractionReminder[];
  manifest: string | null;
}

export async function checkManifest(ctx: ViewerCtx, token: ManifestToken): Promise<ManifestOutcome> {
  const status = freshStatus();
  const check: ManifestOutcome["check"] = {
    followup: "unchecked", cp_feedback: "unchecked", reminder: "unchecked", site_visit_report: "unchecked",
  };
  if (token.n > MAX_WINDOW) {
    return { reset: true, resetReason: "window_too_large", check, reconcile: {}, status, reminders: [], manifest: null };
  }

  const [bySource, reminders] = await Promise.all([
    loadVersions(ctx, { order: token.o, through: boundaryOf(token), cap: MAX_WINDOW }, status),
    settleReminders(ctx, status),
  ]);

  const d: ManifestToken["d"] = { ...token.d };
  const reconcile: ManifestOutcome["reconcile"] = {};
  const window: VersionRow[] = [];
  for (const m of MODULES) {
    const rows = bySource[m.source];
    if (!rows) continue; // unavailable: unchecked, previous digest kept
    if (rows.length > MAX_WINDOW) {
      return { reset: true, resetReason: "source_window_too_large", check, reconcile: {}, status, reminders: reminders ?? [], manifest: null };
    }
    window.push(...rows);
    const digest = digestOf(rows);
    check[m.source] = token.d[m.source] === digest ? "match" : "mismatch";
    if (check[m.source] === "mismatch") reconcile[SOURCE_KEY[m.source]] = rows.map(({ id, version }) => ({ id, version }));
    d[m.source] = digest;
  }
  if (reminders) {
    const digest = digestOf(reminders.map((r) => ({ id: r.id, version: r.version })));
    check.reminder = token.d.reminder === digest ? "match" : "mismatch";
    d.reminder = digest;
  }

  // The refreshed token keeps the window edge. A legacy (v1) token had none: its edge is
  // now the oldest row of the window, which is exactly the set v1 meant.
  let through = token.through;
  let tid: string | null = token.tid ?? null;
  if (through !== null && tid === null) {
    const oldest = window
      .map((r) => ({ r, c: splitCompositeId(r.id) }))
      .filter((x) => x.c && (TIMELINE_SOURCES as readonly string[]).includes(x.c.source))
      .sort((a, b) => comparePositions(
        { t: a.r.sortMs, s: a.c!.source as TimelineSource, i: a.c!.sourceId },
        { t: b.r.sortMs, s: b.c!.source as TimelineSource, i: b.c!.sourceId }))
      .pop();
    if (oldest) { through = oldest.r.sortMs; tid = oldest.r.id; } else { through = null; }
  }
  const manifest = encodeManifest({ v: 2, o: token.o, through, tid, n: window.length, l: ctx.leadId, d });
  return { reset: false, check, reconcile, status, reminders: reminders ?? [], manifest };
}

export type { VersionRow };
