"use client";

// UpdatesFeed — unified activity timeline for the Updates tab.
// Sources (all merged chronologically, newest first):
//   1. followUps prop — notes, site-visit submissions, status changes, reminder notes
//   2. /api/reminders?lead_id=X — structured reminder rows with type + scheduled time

import { useEffect, useState } from "react";
import { isSalesFormNote } from "@/lib/siteVisitInsights";

// ── Types ────────────────────────────────────────────────────────────────────

type FeedKind = "site_visit" | "reminder" | "loan" | "status" | "transfer" | "note" | "call";

interface FeedItem {
  key: string;
  kind: FeedKind;
  date: string;         // ISO string
  author: string;
  headline: string;     // first line / summary
  body?: string;        // extra detail lines (collapsed by default)
  badge?: string;       // coloured chip text e.g. "Interested", "Pending"
  badgeColor?: string;
}

interface Reminder {
  id: number;
  reminderType: string;
  note: string | null;
  remindAt: string;
  status: string;
  createdByName: string;
  leadId?: number;
}

interface Props {
  leadId: number;
  followUps: any[];
  isDark: boolean;
  theme: Record<string, any>;
  formatDate: (d: string) => string;
  /** Increment to trigger a re-fetch (e.g. after a report is submitted). */
  refreshKey?: number;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function detectKind(message: string): FeedKind {
  if (!message) return "note";
  if (isSalesFormNote(message)) return "site_visit";
  if (message.startsWith("🔔")) return "reminder";
  if (message.includes("🏦 Loan Update") || message.includes("Loan Update")) return "loan";
  if (message.startsWith("✅") || message.includes("Lead Marked as Closing")) return "status";
  if (message.startsWith("🔄") || message.includes("Lead Transferred")) return "transfer";
  if (message.startsWith("📞") || message.startsWith("📲")) return "call";
  return "note";
}

/** Pull the visit date and next action out of a site-visit note. */
function parseSiteVisitNote(message: string): { visitDate?: string; nextAction?: string; assessment?: string } {
  const visitMatch = message.match(/Visit:\s*(\d{4}-\d{2}-\d{2})/);
  const nextMatch = message.match(/Next visit:\s*(.+)/);
  const assessMatch = message.match(/Lead Status:\s*(.+)/);
  return {
    visitDate: visitMatch?.[1],
    nextAction: nextMatch?.[1]?.trim(),
    assessment: assessMatch?.[1]?.trim(),
  };
}

function reminderTypeLabel(type: string): string {
  const map: Record<string, string> = {
    follow_up: "Follow-up", callback: "Call Back",
    site_visit: "Next Visit", payment: "Payment", document: "Document",
  };
  return map[type] ?? type;
}

function reminderBadgeColor(status: string, isDark: boolean): string {
  if (status === "completed") return isDark ? "bg-emerald-900/40 text-emerald-300" : "bg-emerald-50 text-emerald-700";
  if (status === "cancelled") return isDark ? "bg-gray-800 text-gray-400" : "bg-gray-100 text-gray-500";
  // pending / notified
  return isDark ? "bg-amber-900/40 text-amber-300" : "bg-amber-50 text-amber-700";
}

function kindIcon(kind: FeedKind, isDark: boolean): { emoji: string; bg: string } {
  const d = isDark;
  switch (kind) {
    case "site_visit": return { emoji: "🏢", bg: d ? "bg-purple-900/40" : "bg-purple-50" };
    case "reminder":   return { emoji: "🔔", bg: d ? "bg-amber-900/40" : "bg-amber-50" };
    case "loan":       return { emoji: "🏦", bg: d ? "bg-blue-900/40"  : "bg-blue-50" };
    case "status":     return { emoji: "✅", bg: d ? "bg-emerald-900/40" : "bg-emerald-50" };
    case "transfer":   return { emoji: "🔄", bg: d ? "bg-indigo-900/40" : "bg-indigo-50" };
    case "call":       return { emoji: "📞", bg: d ? "bg-gray-800" : "bg-gray-100" };
    default:           return { emoji: "💬", bg: d ? "bg-gray-800" : "bg-gray-100" };
  }
}

/** Convert a followUp row into a FeedItem. */
function fuToItem(msg: any): FeedItem {
  const message: string = msg.message ?? "";
  const kind = msg.followUpType === "call" ? "call" : detectKind(message);
  const author: string = msg.salesManagerName || msg.createdBy || "Team";
  const date: string = msg.createdAt || msg.created_at || "";

  if (kind === "site_visit") {
    const parsed = parseSiteVisitNote(message);
    const lines = message.split("\n").slice(1); // drop the heading line
    return {
      key: `fu-${msg._id ?? msg.id}`,
      kind,
      date,
      author,
      headline: `Site visit submitted${parsed.visitDate ? ` · ${parsed.visitDate}` : ""}`,
      body: lines.filter(Boolean).join("\n"),
      badge: parsed.assessment,
      badgeColor: parsed.assessment?.toLowerCase().includes("not interested")
        ? "bg-red-50 text-red-600"
        : parsed.assessment?.toLowerCase().includes("interested")
        ? "bg-emerald-50 text-emerald-700"
        : "bg-gray-100 text-gray-600",
    };
  }

  if (kind === "reminder") {
    // e.g. "🔔 Follow-up reminder set for 17 Dec 2026, 10:00 am: some note"
    const body = message.replace(/^🔔\s*/, "").trim();
    return { key: `fu-${msg._id ?? msg.id}`, kind, date, author, headline: body };
  }

  if (kind === "status" || kind === "transfer" || kind === "loan") {
    // First line is the heading, rest is detail
    const [first, ...rest] = message.split("\n");
    return { key: `fu-${msg._id ?? msg.id}`, kind, date, author, headline: first.replace(/^[^\w]*/, "").trim(), body: rest.join("\n").trim() || undefined };
  }

  if (kind === "call") {
    return { key: `fu-${msg._id ?? msg.id}`, kind, date, author, headline: "Call recorded", body: message };
  }

  // Regular note
  const truncated = message.length > 120 ? message.slice(0, 120) + "…" : message;
  return { key: `fu-${msg._id ?? msg.id}`, kind, date, author, headline: truncated, body: message.length > 120 ? message : undefined };
}

/** Convert a lead_reminders row (from API) into a FeedItem. */
function reminderToItem(r: Reminder, isDark: boolean): FeedItem {
  const statusLabel = r.status === "completed" ? "Completed ✓" : r.status === "cancelled" ? "Cancelled" : "Pending";
  const badge = r.status === "completed" ? "Completed ✓" : r.status === "cancelled" ? "Cancelled" : "Pending";
  return {
    key: `rem-${r.id}`,
    kind: "reminder",
    date: r.remindAt,
    author: r.createdByName,
    headline: `${reminderTypeLabel(r.reminderType)} reminder scheduled`,
    body: r.note ?? undefined,
    badge,
    badgeColor: reminderBadgeColor(r.status, isDark),
  };
}

// ── Component ────────────────────────────────────────────────────────────────

export default function UpdatesFeed({ leadId, followUps, isDark, theme, formatDate, refreshKey }: Props) {
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());

  // Fetch all reminders for this lead (all statuses)
  // The API's status filter accepts comma-separated values; we pass all four to get the full history.
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/reminders?lead_id=${leadId}&status=pending,notified,completed,cancelled&limit=200`, { cache: "no-store" })
      .then((r) => r.ok ? r.json() : null)
      .then((body) => {
        if (!cancelled && body?.success && Array.isArray(body.data)) {
          setReminders(body.data);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [leadId, refreshKey]);

  // Build timeline items from followUps
  const fuItems: FeedItem[] = followUps
    .filter((msg: any) => msg.followUpType !== "internal_message" && msg.followUpType !== "sm_reply")
    .map(fuToItem);

  // Build reminder items (from API), skipping ones that already have a fu note
  // (the reminder route auto-creates a 🔔 note, so we avoid double-counting)
  const remItems: FeedItem[] = reminders
    .filter((r) => {
      // A fu-note was created by the reminder POST — if that note exists in followUps,
      // skip the reminder row to avoid duplication. Only add it if the note is absent.
      const remindAtStr = r.remindAt ? new Date(r.remindAt).toISOString() : "";
      return !followUps.some((f: any) =>
        (f.message ?? "").startsWith("🔔") &&
        remindAtStr &&
        Math.abs(new Date(f.createdAt || f.created_at || 0).getTime() - new Date(r.remindAt).getTime()) < 60_000
      );
    })
    .map((r) => reminderToItem(r, isDark));

  // Merge + sort newest first
  const all: FeedItem[] = [...fuItems, ...remItems]
    .filter((item) => item.date)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  const toggleExpand = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  };

  if (all.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-10 px-4 text-center min-h-[180px]">
        <span className="text-2xl mb-2">⚡</span>
        <p className={`text-[13px] font-semibold tracking-tight ${theme.text ?? ""}`}>No activity yet</p>
        <p className={`text-[11px] mt-1 ${theme.textMuted ?? ""}`}>
          Notes, reminders, site visits and status changes will appear here.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      {all.map((item, i) => {
        const { emoji, bg } = kindIcon(item.kind, isDark);
        const isLast = i === all.length - 1;
        const hasBody = !!item.body;
        const expanded = expandedKeys.has(item.key);

        return (
          <div key={item.key} className="flex gap-3 group">
            {/* Left: icon + connector line */}
            <div className="flex flex-col items-center pt-0.5">
              <div className={`w-7 h-7 rounded-full flex items-center justify-center shrink-0 text-sm ${bg}`}>
                {emoji}
              </div>
              {!isLast && (
                <div className={`w-px flex-1 mt-1 mb-0 ${isDark ? "bg-white/10" : "bg-black/8"}`} style={{ minHeight: 16 }} />
              )}
            </div>

            {/* Right: content */}
            <div className={`flex-1 pb-4 ${isLast ? "" : ""}`}>
              <div className="flex flex-wrap items-center gap-1.5 mb-0.5">
                <span className={`text-[12px] font-semibold leading-snug ${theme.text ?? ""}`}>
                  {item.headline}
                </span>
                {item.badge && (
                  <span className={`rounded-full px-2 py-px text-[10px] font-semibold ${item.badgeColor ?? (isDark ? "bg-gray-700 text-gray-300" : "bg-gray-100 text-gray-600")}`}>
                    {item.badge}
                  </span>
                )}
              </div>
              <div className={`flex items-center gap-1.5 text-[10px] ${theme.textFaint ?? "text-gray-400"}`}>
                <span>{item.author}</span>
                <span>·</span>
                <span>{item.date ? formatDate(item.date) : ""}</span>
              </div>
              {hasBody && (
                <button
                  type="button"
                  onClick={() => toggleExpand(item.key)}
                  className={`mt-1 text-[10px] font-semibold underline cursor-pointer ${theme.textMuted ?? "text-gray-500"}`}
                >
                  {expanded ? "Hide" : "Show detail"}
                </button>
              )}
              {hasBody && expanded && (
                <p className={`mt-1.5 text-[11px] whitespace-pre-wrap leading-relaxed rounded-lg px-2.5 py-2 ${isDark ? "bg-white/5" : "bg-black/[0.03]"} ${theme.text ?? ""}`}>
                  {item.body}
                </p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
