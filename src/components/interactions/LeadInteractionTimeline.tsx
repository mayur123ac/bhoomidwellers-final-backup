"use client";

// LeadInteractionTimeline — ONE lead's follow-ups, CP Feedback threads, Site Visit Reports
// and active reminders in a single, newest-first timeline.
//
// The collection is always scoped to `leadId` (never a partner). The server decides what this
// viewer may see; this component draws what it is given. It learns the state of the
// INTERACTIONS_API_ENABLED flag only from the API: when the feature is off it renders `legacy`
// (the host's existing UI, untouched), and it never shows old and new interfaces together.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FaBell, FaChevronLeft, FaLock } from "react-icons/fa";
import { groupByDate, SOURCE_LABELS, formatDateTime } from "./interactionFormatters";
import { useLeadInteractions, type TimelinePhase } from "./useLeadInteractions";
import InteractionGroup from "./InteractionGroup";
import { InteractionComposer, type ReplyTag } from "./InteractionComposer";
import { announceChange, markThreadsRead } from "./interactionWrites";
import type { InteractionReminder, SortOrder } from "@/lib/interactions/types";

export interface LeadInteractionTimelineProps {
  leadId: number | string | null | undefined;
  currentUser: { name?: string | null; role?: string | null };
  isDark?: boolean;
  /** "staff": follow-up composer (+ thread toggle for Admin / Site Head). "none": read and reply only. */
  composer?: "staff" | "none";
  /** Rendered, instead of the timeline, when the server says the feature is off. */
  legacy?: ReactNode;
  order?: SortOrder;
  pageSize?: number;
  pollMs?: number;
  /** Ask for a refetch (the host's own realtime notification). */
  refreshSignal?: unknown;
  /** Mark unread CP threads read while they are on screen (default true). */
  markRead?: boolean;
  onUnreadChange?: (count: number) => void;
  onPhaseChange?: (phase: TimelinePhase) => void;
  className?: string;
  /** Replaces the default "h-full" (e.g. "mt-4 h-[440px]"); applied only while the feature is on. */
  heightClass?: string;
  /** A titled, bordered panel with an optional back button (drawn only while the feature is on). */
  frame?: { title: string; subtitle?: string; onBack?: () => void; backLabel?: string };
}

const norm = (r: string | null | undefined) => String(r ?? "").trim().toLowerCase().replace(/_/g, " ");

/** Scheduled actions are not history: they get their own compact section above the timeline. */
const INACTIVE_REMINDER = new Set(["cancelled", "canceled", "completed", "deleted"]);
function UpcomingReminders({ reminders, isDark }: { reminders: InteractionReminder[]; isDark: boolean }) {
  const active = reminders
    .filter((r) => !INACTIVE_REMINDER.has(String(r.status ?? "").toLowerCase()))
    .sort((a, b) => String(a.remindAt).localeCompare(String(b.remindAt)));
  const tone = isDark ? "border-amber-500/20 bg-amber-500/10 text-amber-200" : "border-amber-200 bg-amber-50 text-amber-900";
  return (
    <section aria-label="Upcoming reminders" data-testid="upcoming-reminders" className={`mb-2 rounded-xl border px-3 py-1.5 ${tone}`}>
      <h3 className="mb-0.5 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider">
        <FaBell className="text-[10px]" aria-hidden /> Upcoming reminders
      </h3>
      {active.length === 0 ? (
        <p data-testid="reminders-empty" className="text-[12px] opacity-80">No upcoming reminders.</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {active.map((r) => (
            <li key={r.id} data-testid="reminder" data-status={r.status} className="flex flex-wrap items-baseline gap-x-2 text-[12px] leading-snug min-w-0">
              <span className="font-semibold">{formatDateTime(r.remindAt)}</span>
              <span className="opacity-80">{String(r.reminderType || "reminder").replace(/_/g, " ")}</span>
              {String(r.status).toLowerCase() === "notified" && (
                <span data-testid="reminder-notified" className="rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase bg-amber-500/20">Notified</span>
              )}
              {/* Only staff receive a note; a Sourcing Manager's payload has none, so none can render. */}
              {typeof r.note === "string" && r.note.trim() && <span className="min-w-0 break-words opacity-90">· {r.note}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Skeleton({ isDark }: { isDark: boolean }) {
  const bar = isDark ? "bg-white/10" : "bg-black/[0.06]";
  return (
    <div data-testid="timeline-skeleton" role="status" aria-label="Loading timeline" className="flex flex-col gap-2 animate-pulse">
      {[0, 1, 2].map((i) => (
        <div key={i} className={`rounded-xl border px-3 py-3 ${isDark ? "border-white/[0.06]" : "border-black/[0.06]"}`}>
          <div className={`h-3 w-1/3 rounded ${bar}`} /><div className={`mt-2 h-3 w-full rounded ${bar}`} /><div className={`mt-1.5 h-3 w-2/3 rounded ${bar}`} />
        </div>
      ))}
    </div>
  );
}

export default function LeadInteractionTimeline(props: LeadInteractionTimelineProps) {
  const {
    leadId, currentUser, isDark = false, legacy, order = "created", pageSize, pollMs, refreshSignal,
    markRead = true, onUnreadChange, onPhaseChange, className = "",
  } = props;
  const composerMode = props.composer ?? (norm(currentUser.role) === "sourcing manager" ? "none" : "staff");
  const t = useLeadInteractions({ leadId, order, pageSize, pollMs, refreshSignal });

  useEffect(() => { onPhaseChange?.(t.phase); }, [t.phase, onPhaseChange]);

  // Unread count for the host's badge, and "read" marking while the threads are on screen.
  const unread = useMemo(
    () => t.items.reduce((n, i) => n + (i.source === "cp_feedback" ? Number((i.meta as { unread?: number }).unread) || 0 : 0), 0),
    [t.items],
  );
  useEffect(() => { onUnreadChange?.(unread); }, [unread, onUnreadChange]);

  const markedRef = useRef(new Set<string>());
  useEffect(() => { markedRef.current = new Set(); }, [leadId]);
  useEffect(() => {
    if (!markRead || t.phase !== "ready" || unread === 0) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const ids = t.items
      .filter((i) => i.source === "cp_feedback" && Number((i.meta as { unread?: number }).unread) > 0 && !markedRef.current.has(i.sourceId))
      .map((i) => i.sourceId);
    if (ids.length === 0) return;
    ids.forEach((id) => markedRef.current.add(id));
    void markThreadsRead(ids).then((r) => {
      if (r.ok) {
        ids.forEach((id) => markedRef.current.delete(id)); // a later reply may mark it again
        t.markItemsRead(ids);                    // the server confirmed: clear them here …
        announceChange(leadId as number | string); // … and have every badge re-read the confirmed count
      } else ids.forEach((id) => markedRef.current.delete(id)); // unread stays; try again on the next change
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t.items, t.phase, unread, markRead, leadId]);

  // Access lost: the timeline is already cleared; make every badge reconcile with the server.
  useEffect(() => {
    if (t.phase === "access_lost" && typeof window !== "undefined") window.dispatchEvent(new Event("cp-feedback:changed"));
  }, [t.phase]);

  // Chat order: the API and the hook keep newest-first (that is how paging works); the screen shows the
  // conversation oldest → newest, so the latest message sits at the bottom next to the composer.
  const display = useMemo(() => [...t.items].reverse(), [t.items]);
  const groups = useMemo(() => groupByDate(display, order), [display, order]);

  // The message the user tagged to reply to (swipe or Reply button). One lead, one tag: it never follows the user elsewhere.
  const [tag, setTag] = useState<ReplyTag | null>(null);
  useEffect(() => { setTag(null); }, [leadId]);

  // Scrolling. Open at the latest message; keep the reader's place when older messages are added above;
  // follow new messages only while the reader is already at the bottom (or has just sent one).
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const prevRef = useRef<{ lead: string; height: number; count: number; newest: string | null; ready: boolean } | null>(null);
  const NEAR_BOTTOM_PX = 120;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || t.phase !== "ready") { if (t.phase !== "ready") prevRef.current = null; return; }
    const newest = display.length ? display[display.length - 1].id : null;
    const prev = prevRef.current;
    const lead = String(leadId);
    if (!prev || prev.lead !== lead) { el.scrollTop = el.scrollHeight; pinnedRef.current = true; }
    else if (display.length > prev.count && newest === prev.newest) { el.scrollTop += el.scrollHeight - prev.height; } // older ones were added above
    else if (newest !== prev.newest && pinnedRef.current) { el.scrollTop = el.scrollHeight; }                           // a new message and the reader is at the bottom
    prevRef.current = { lead, height: el.scrollHeight, count: display.length, newest, ready: true };
  }, [display, t.phase, leadId]);
  const onScroll = () => {
    const el = scrollRef.current;
    if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
  };

  if (t.phase === "disabled") return <>{legacy ?? null}</>;
  if (leadId === null || leadId === undefined || leadId === "") return null;

  const body = (() => {
    if (t.phase === "loading") return <Skeleton isDark={isDark} />;
    if (t.phase === "access_lost") {
      return (
        <div role="alert" data-testid="access-lost" className={`flex flex-col items-center gap-2 py-10 text-center ${isDark ? "text-[#98989D]" : "text-[#86868B]"}`}>
          <FaLock aria-hidden /><p className="text-[13px] font-semibold">You no longer have access to this lead.</p>
          <p className="text-[11px]">Its timeline has been cleared from this screen.</p>
        </div>
      );
    }
    if (t.phase === "error") {
      return (
        <div role="alert" data-testid="timeline-error" className="flex flex-col items-center gap-2 py-10 text-center">
          <p className="text-[13px] text-red-500">{t.error || "Could not load the timeline."}</p>
          <button type="button" onClick={t.retry} className={`text-[12px] font-semibold underline cursor-pointer ${isDark ? "text-[#FF3797]" : "text-[#9E217B]"}`}>Try again</button>
        </div>
      );
    }
    return (
      <>
        {t.unavailableSources.length > 0 && (
          <p role="status" data-testid="source-unavailable" className={`mb-2 rounded-lg px-3 py-1.5 text-[11px] ${isDark ? "bg-amber-500/10 text-amber-200" : "bg-amber-50 text-amber-900"}`}>
            {t.unavailableSources.map((k) => SOURCE_LABELS[k] ?? k).join(", ")} could not be refreshed right now. Showing what was loaded earlier.
          </p>
        )}
        {t.syncError && t.unavailableSources.length === 0 && (
          <p role="status" data-testid="sync-error" className={`mb-2 text-[10px] ${isDark ? "text-[#98989D]" : "text-[#86868B]"}`}>
            Could not check for new activity. <button type="button" onClick={t.refresh} className="underline cursor-pointer">Retry</button>
          </p>
        )}
        {t.hasMore && (
          <div className="mb-3 flex flex-col items-center gap-1">
            <button type="button" onClick={t.loadMore} disabled={t.loadingMore} data-testid="load-more"
              className={`text-[12px] font-semibold px-4 py-1.5 rounded-full cursor-pointer disabled:opacity-50 ${isDark ? "bg-white/10 text-white" : "bg-black/5 text-[#1D1D1F]"}`}>
              {t.loadingMore ? "Loading…" : "Load older activity"}
            </button>
            {t.loadMoreError && <p role="alert" className="text-[11px] text-red-500">{t.loadMoreError}</p>}
          </div>
        )}
        {t.items.length === 0 ? (
          <p data-testid="timeline-empty" className={`py-10 text-center text-[13px] ${isDark ? "text-[#98989D]" : "text-[#86868B]"}`}>No activity on this lead yet.</p>
        ) : (
          <div className="flex flex-col gap-3">
            {groups.map((g) => (
              <InteractionGroup key={g.key} label={g.label} items={g.items} isDark={isDark} leadId={leadId} onChanged={t.refresh} onTag={setTag} tag={tag} />
            ))}
          </div>
        )}
      </>
    );
  })();

  const framed = props.frame
    ? `rounded-xl border overflow-hidden min-h-[500px] ${isDark ? "border-white/[0.06] bg-[#121215]" : "border-gray-200/60 bg-[#FAFAFD]"}`
    : "";
  return (
    <div data-testid="lead-interaction-timeline" data-lead-id={String(leadId)} className={`flex flex-col ${props.heightClass ?? "h-full"} min-h-0 min-w-0 ${framed} ${className}`}>
      {props.frame && (
        <div className={`flex items-center gap-3 px-4 py-3 border-b flex-shrink-0 ${isDark ? "bg-[#1A1A1E] border-white/[0.06]" : "bg-white border-black/[0.06]"}`}>
          {props.frame.onBack && (
            <button type="button" onClick={props.frame.onBack} aria-label={props.frame.backLabel || "Back"} title={props.frame.backLabel || "Back"}
              className={`w-7 h-7 flex-shrink-0 flex items-center justify-center rounded-full border cursor-pointer active:scale-95 ${isDark ? "border-white/10 text-gray-400 hover:bg-white/5" : "border-gray-200 text-gray-500 hover:bg-gray-50"}`}>
              <FaChevronLeft className="text-[10px] -ml-px" />
            </button>
          )}
          <div className="min-w-0">
            <h3 className={`text-[13px] font-bold tracking-tight truncate ${isDark ? "text-white" : "text-[#1D1D1F]"}`}>{props.frame.title}</h3>
            {props.frame.subtitle && <p className={`text-[10px] font-medium truncate ${isDark ? "text-[#98989D]" : "text-[#86868B]"}`}>{props.frame.subtitle}</p>}
          </div>
        </div>
      )}
      {t.phase === "ready" && (
        <div className="flex-shrink-0 max-h-32 overflow-y-auto px-3 pt-2"><UpcomingReminders reminders={t.reminders} isDark={isDark} /></div>
      )}
      <div ref={scrollRef} onScroll={onScroll} data-testid="timeline-scroll" className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-3 py-2">{body}</div>
      {(composerMode === "staff" || tag !== null) && t.phase === "ready" && (
        <InteractionComposer key={String(leadId)} leadId={leadId} currentUser={currentUser} isDark={isDark} onSent={() => { pinnedRef.current = true; t.refresh(); }}
          destination={t.lead ? { origin: t.lead.leadOrigin, sourcingManager: t.lead.sourcingManager, noManagerReason: t.lead.noManagerReason } : null}
          onDestinationStale={t.refresh} tag={tag} onClearTag={() => setTag(null)} allowGeneric={composerMode === "staff"} />
      )}
    </div>
  );
}
