// lib/interactions/types.ts — shared types for the unified lead interactions read API (Phase 1).
//
// The API aggregates four existing stores at read time. Nothing here is stored.

import type { CrmRole } from "../crmRoles";

export const INTERACTION_SOURCES = ["followup", "cp_feedback", "reminder", "site_visit_report"] as const;
export type InteractionSource = (typeof INTERACTION_SOURCES)[number];

/** The sources that appear in `items` (reminders travel in their own `reminders` array). */
export const TIMELINE_SOURCES = ["followup", "cp_feedback", "site_visit_report"] as const;
export type TimelineSource = (typeof TIMELINE_SOURCES)[number];

/** Public key of each source in the `sources` status map. */
export type SourceKey = "followups" | "cpFeedback" | "reminders" | "siteVisitReports";
export const SOURCE_KEY: Record<InteractionSource, SourceKey> = {
  followup: "followups",
  cp_feedback: "cpFeedback",
  reminder: "reminders",
  site_visit_report: "siteVisitReports",
};

export type SourceStatus = "available" | "unavailable" | "setup_pending";

/** A collision-safe identifier: `<source>:<sourceId>`. */
export const compositeId = (source: InteractionSource, sourceId: string | number) => `${source}:${sourceId}`;

export function splitCompositeId(id: string): { source: InteractionSource; sourceId: string } | null {
  const i = id.indexOf(":");
  if (i <= 0) return null;
  const source = id.slice(0, i) as InteractionSource;
  const sourceId = id.slice(i + 1);
  if (!INTERACTION_SOURCES.includes(source) || !sourceId || sourceId.length > 64) return null;
  return { source, sourceId };
}

export interface InteractionAuthor {
  /** Staff viewers only; a Sourcing Manager never receives user ids. */
  id: number | null;
  name: string | null;
  role: string | null;
}

export interface InteractionItem {
  id: string;
  source: TimelineSource;
  sourceId: string;
  leadId: number;
  /** note | call | voice_call | internal_message | sm_reply | other | cp_feedback | site_visit_report */
  type: string;
  title: string;
  /** Projected text for this viewer. */
  content: string | null;
  author: InteractionAuthor | null;
  /** ISO-8601 UTC; null only when the source row has no timestamp (never invented). */
  createdAt: string | null;
  /** Last change the source records (CP thread activity, report update); null when it has none. */
  updatedAt: string | null;
  /** Opaque, deterministic change token; changes whenever the visible item changes. */
  version: string;
  /** True when the viewer's projection dropped or replaced part of the original text. */
  redacted: boolean;
  meta: Record<string, unknown>;
  /** Sort positions (epoch ms), so a client can choose creation or activity ordering. */
  sort: { createdMs: number; activityMs: number };
}

export interface InteractionReminder {
  id: string;
  source: "reminder";
  sourceId: string;
  leadId: number;
  reminderType: string;
  remindAt: string | null;
  status: string;
  version: string;
  /** Staff only. */
  note?: string | null;
  assignedUser?: { id: number | null; name: string | null } | null;
  createdByName?: string | null;
  createdAt?: string | null;
}

export interface ViewerCtx {
  orgId: string;
  userId: number;
  role: CrmRole;
  name: string;
  leadId: number;
}

export type SortOrder = "created" | "activity";

/**
 * A position in the globally merged timeline. The order is total:
 *   sort time DESC, then source rank DESC, then the source's own id DESC
 * (numeric for follow-ups and reports, byte order for CP Feedback uuids). Raw ids of
 * different tables are never compared with each other.
 */
export interface Position {
  /** sort position, epoch ms (created or activity, per the order) */
  t: number;
  s: TimelineSource;
  /** the source's own id of the item at this position */
  i: string;
}

/** The keyset cursor of a page: the last item of the previous page, bound to its request. */
export interface PageCursor extends Position {
  o: SortOrder;
  /** the lead the cursor was issued for */
  l: number;
  /** the viewer it was issued to */
  u: number;
}

/** The newest..boundary window of a manifest. s/i are absent only in legacy (v1) tokens. */
export interface Boundary {
  t: number;
  s: TimelineSource | null;
  i: string | null;
}

export interface ListOpts {
  limit: number;
  /** Return only items strictly after this position (keyset), in the global order. */
  cursor: Position | null;
  order: SortOrder;
  /** Only items changed at or after this instant (delta). */
  sinceMs: number | null;
  /** Restrict to these source ids (full-item fetch for reconciliation). */
  ids: string[] | null;
}

export interface VersionRow {
  id: string; // composite
  version: string;
  sortMs: number;
}

export interface VersionOpts {
  order: SortOrder;
  /** Only rows at or before this boundary in the global order (the client's loaded window). */
  through: Boundary | null;
  /** Hard cap; a source reporting more rows than this forces a reset. */
  cap: number;
}

/**
 * One source's manifest query as a parenthesised SELECT with the fixed column set
 *   (src, id, sort_ms, a, b, c, d)
 * so that the three sources can be sent to the database in ONE statement (UNION ALL).
 */
export interface VersionFragment {
  sql: string;
  parse(row: Record<string, unknown>): VersionRow;
}

export interface TimelineSourceModule {
  source: TimelineSource;
  list(ctx: ViewerCtx, opts: ListOpts): Promise<InteractionItem[]>;
  /** The manifest rows of the window, one statement for this source alone. */
  versions(ctx: ViewerCtx, opts: VersionOpts): Promise<VersionRow[]>;
  /** The same query as a fragment, bound through the shared parameter function `p`. */
  versionFragment(ctx: ViewerCtx, opts: VersionOpts, p: (v: unknown) => string): VersionFragment;
}

export interface ManifestToken {
  /** 2 = exact-position window (tid); 1 = legacy, ties on `through` are all included */
  v: 1 | 2;
  o: SortOrder;
  /** sort position (epoch ms) of the oldest loaded item; null = the window is unbounded */
  through: number | null;
  /** composite id of the oldest loaded item (v2): with `through` it is the exact window edge */
  tid?: string | null;
  /** the lead the token was issued for (v2) */
  l?: number;
  /** number of loaded items (timeline sources) */
  n: number;
  /** per-source window digest: "<count>-<additive hash>" over the loaded (id, version) pairs */
  d: Partial<Record<InteractionSource, string>>;
}

export type ManifestCheck = "match" | "mismatch" | "unchecked";

export interface InteractionPage {
  lead: { id: number; leadNumber: string; name: string | null };
  items: InteractionItem[];
  reminders: InteractionReminder[];
  nextCursor: string | null;
  sources: Record<SourceKey, SourceStatus>;
  sync: {
    /** server instant; a client uses it (minus its overlap) as the next `since` */
    version: string;
    manifest: string | null;
    reset: boolean;
    resetReason?: "window_too_large" | "source_window_too_large" | "too_many_changes";
  };
}
