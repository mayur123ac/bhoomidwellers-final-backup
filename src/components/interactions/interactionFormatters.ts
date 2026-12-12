// components/interactions/interactionFormatters.ts — pure helpers for the unified timeline.
//
// Ordering mirrors the server's total order (lib/interactions/common.ts): sort time DESC,
// then source rank DESC (follow-up 3, CP Feedback 2, report 1), then the source's own id
// DESC (numeric for follow-ups and reports, byte order for CP Feedback uuids). Ids are
// always composite ("followup:12"); a raw id is never compared with another table's.

import type { InteractionItem, SortOrder } from "@/lib/interactions/types";
import { splitCompositeId } from "@/lib/interactions/types";

const SOURCE_RANK: Record<string, number> = { followup: 3, cp_feedback: 2, site_visit_report: 1 };

export type TimelineOrder = SortOrder;

export const sortMsOf = (i: InteractionItem, order: TimelineOrder): number =>
  order === "activity" ? i.sort.activityMs : i.sort.createdMs;

function compareSourceIds(source: string, a: string, b: string): number {
  if (source === "cp_feedback") return a < b ? -1 : a > b ? 1 : 0;
  return Number(a) - Number(b);
}

/** Negative when `a` sorts before (is newer than) `b`. */
export function compareItems(a: InteractionItem, b: InteractionItem, order: TimelineOrder): number {
  const ta = sortMsOf(a, order), tb = sortMsOf(b, order);
  if (ta !== tb) return tb - ta;
  const ra = SOURCE_RANK[a.source] ?? 0, rb = SOURCE_RANK[b.source] ?? 0;
  if (ra !== rb) return rb - ra;
  return -compareSourceIds(a.source, a.sourceId, b.sourceId);
}

export const sortItems = (items: Iterable<InteractionItem>, order: TimelineOrder) =>
  [...items].sort((a, b) => compareItems(a, b, order));

/** Insert or replace by composite id; the incoming copy wins unless it is the same version. */
export function upsertItems(current: Map<string, InteractionItem>, incoming: InteractionItem[]): Map<string, InteractionItem> {
  const next = new Map(current);
  for (const it of incoming) {
    if (!it || typeof it.id !== "string" || !splitCompositeId(it.id)) continue; // composite ids only
    next.set(it.id, it);
  }
  return next;
}

// ── duplicates ───────────────────────────────────────────────────────────────

/**
 * The composite id of the report an item duplicates, only when the SERVER says so
 * (`meta.duplicateOf`) and the value is a valid composite id. Text, timestamps and
 * authors are never compared here.
 */
export function duplicateOfId(item: InteractionItem): string | null {
  const v = item.meta?.duplicateOf;
  if (typeof v !== "string") return null;
  return splitCompositeId(v) ? v : null;
}

/**
 * The collection minus announcement notes whose report card IS in the collection — either
 * as a Site Visit Report item, or inside a CP Feedback thread that carries that report
 * (`meta.reportId`). While the canonical card is not loaded (another page, or not visible
 * to this viewer) the note stays visible: information is never hidden for a card the
 * viewer does not have. The relation is re-derived on every render, so a later change to
 * either side (a refetched note, a removed report) changes the result.
 */
export function hideDuplicates(items: InteractionItem[]): InteractionItem[] {
  const present = new Set<string>();
  for (const it of items) {
    present.add(it.id);
    if (it.source === "cp_feedback") {
      const rid = it.meta?.reportId;
      if (rid !== undefined && rid !== null && String(rid) !== "") present.add(`site_visit_report:${String(rid)}`);
    }
  }
  return items.filter((it) => {
    const dup = duplicateOfId(it);
    return !(dup && dup !== it.id && present.has(dup));
  });
}

// ── dates ────────────────────────────────────────────────────────────────────

const dayKey = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function dateGroupLabel(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return "Undated";
  const key = dayKey(ms);
  if (key === dayKey(now)) return "Today";
  if (key === dayKey(now - 86_400_000)) return "Yesterday";
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  return new Date(ms).toLocaleDateString("en-IN", { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

export interface DateGroup { key: string; label: string; items: InteractionItem[] }

/** Consecutive items of one local calendar day. Input must already be in display order. */
export function groupByDate(items: InteractionItem[], order: TimelineOrder, now: number = Date.now()): DateGroup[] {
  const groups: DateGroup[] = [];
  for (const it of items) {
    const ms = sortMsOf(it, order);
    const key = Number.isFinite(ms) && ms > 0 ? dayKey(ms) : "undated";
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(it);
    else groups.push({ key, label: dateGroupLabel(ms, now), items: [it] });
  }
  return groups;
}

export function formatTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

export function formatDuration(seconds: unknown): string {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return "";
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return m > 0 ? `${m}m ${r}s` : `${r}s`;
}

export function formatBytes(n: unknown): string {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "";
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

export function initialsOf(name: string | null | undefined): string {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

export const SOURCE_LABELS: Record<string, string> = {
  followups: "Follow-ups",
  cpFeedback: "CP Feedback",
  reminders: "Reminders",
  siteVisitReports: "Site Visit Reports",
};

// ── who said it: role → colour of the message bubble ────────────────────────────────────────────
// Only the BUBBLE (and its avatar and role tag) takes the colour; the panel itself stays neutral.
// Class names are written out in full so Tailwind can see them.

export interface RoleTone {
  /** Normalised role key, e.g. "sourcing manager". */
  key: string;
  /** Human label for the role tag. */
  label: string;
  bubble: string; border: string; avatar: string; pill: string; accent: string;
}

const norm = (r: unknown) => String(r ?? "").trim().toLowerCase().replace(/[_-]+/g, " ");

type Palette = { light: Omit<RoleTone, "key" | "label">; dark: Omit<RoleTone, "key" | "label"> };
const P = (l: [string, string, string, string, string], d: [string, string, string, string, string]): Palette => ({
  light: { bubble: l[0], border: l[1], avatar: l[2], pill: l[3], accent: l[4] },
  dark: { bubble: d[0], border: d[1], avatar: d[2], pill: d[3], accent: d[4] },
});

const PALETTES: Record<string, Palette> = {
  admin: P(
    ["bg-violet-50", "border-violet-200", "bg-violet-600 text-white", "bg-violet-100 text-violet-700", "text-violet-700"],
    ["bg-violet-500/[0.12]", "border-violet-400/25", "bg-violet-500 text-white", "bg-violet-500/20 text-violet-200", "text-violet-300"]),
  "site head": P(
    ["bg-amber-50", "border-amber-200", "bg-amber-500 text-white", "bg-amber-100 text-amber-800", "text-amber-700"],
    ["bg-amber-500/[0.12]", "border-amber-400/25", "bg-amber-500 text-white", "bg-amber-500/20 text-amber-200", "text-amber-300"]),
  "sales manager": P(
    ["bg-sky-50", "border-sky-200", "bg-sky-600 text-white", "bg-sky-100 text-sky-700", "text-sky-700"],
    ["bg-sky-500/[0.12]", "border-sky-400/25", "bg-sky-500 text-white", "bg-sky-500/20 text-sky-200", "text-sky-300"]),
  receptionist: P(
    ["bg-rose-50", "border-rose-200", "bg-rose-500 text-white", "bg-rose-100 text-rose-700", "text-rose-700"],
    ["bg-rose-500/[0.12]", "border-rose-400/25", "bg-rose-500 text-white", "bg-rose-500/20 text-rose-200", "text-rose-300"]),
  "sourcing manager": P(
    ["bg-emerald-50", "border-emerald-200", "bg-emerald-600 text-white", "bg-emerald-100 text-emerald-700", "text-emerald-700"],
    ["bg-emerald-500/[0.12]", "border-emerald-400/25", "bg-emerald-500 text-white", "bg-emerald-500/20 text-emerald-200", "text-emerald-300"]),
  "channel partner": P(
    ["bg-orange-50", "border-orange-200", "bg-orange-500 text-white", "bg-orange-100 text-orange-700", "text-orange-700"],
    ["bg-orange-500/[0.12]", "border-orange-400/25", "bg-orange-500 text-white", "bg-orange-500/20 text-orange-200", "text-orange-300"]),
  // every other employee (callers, closing managers, anyone whose role is not shown to this viewer)
  employee: P(
    ["bg-slate-50", "border-slate-200", "bg-slate-500 text-white", "bg-slate-100 text-slate-600", "text-slate-600"],
    ["bg-white/[0.05]", "border-white/10", "bg-slate-500 text-white", "bg-white/10 text-slate-300", "text-slate-300"]),
};

const ALIASES: Record<string, string> = { "senior sales manager": "sales manager", "super admin": "admin" };

const titleCase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());

export function roleTone(role: unknown, isDark: boolean): RoleTone {
  const n = ALIASES[norm(role)] ?? norm(role);
  const key = PALETTES[n] ? n : "employee";
  const pal = PALETTES[key][isDark ? "dark" : "light"];
  return { key, label: n ? titleCase(n) : "", ...pal };
}
