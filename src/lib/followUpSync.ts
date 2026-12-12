"use client";

// lib/followUpSync.ts — follow-up + reminder realtime sync.
//
// Migrated from SSE (EventSource → /api/followups/events) to Supabase
// Realtime Broadcast. The hook signature is preserved so every dashboard
// caller works without changes.
//
// Mobile (Capacitor): `visibilitychange` does not reliably fire on
// Android WebView when the app returns from background. The Capacitor
// `App.addListener("appStateChange")` fires reliably on both platforms
// and is used as an additional foreground signal alongside visibilitychange.

import { useEffect, useRef, useMemo, useCallback } from "react";
import { useRealtimeOrg } from "./supabase/useRealtimeOrg";
import { useRealtimeUser } from "./supabase/useRealtimeUser";
import { useCrmIdentity } from "./useCrmIdentity";

// ── Capacitor foreground helper ─────────────────────────────────────────────
//
// Dynamically imports @capacitor/app only on native so the web bundle does
// not pay for it and non-Capacitor builds never reference the module.

type ForegroundCleanup = (() => void) | null;

function onCapacitorForeground(cb: () => void): ForegroundCleanup {
  // Quick bail on web (SSR or plain browser)
  if (typeof window === "undefined") return null;
  try {
    // Capacitor.isNativePlatform is synchronous and safe to call at import time
    const { Capacitor } = require("@capacitor/core");
    if (!Capacitor.isNativePlatform()) return null;
  } catch { return null; }

  let handle: { remove: () => Promise<void> } | null = null;

  import("@capacitor/app").then(({ App }) => {
    App.addListener("appStateChange", ({ isActive }) => {
      if (isActive) cb();
    }).then(h => { handle = h; });
  }).catch(() => {});

  return () => { handle?.remove(); };
}

export type FollowUpSSEPayload = {
  _id: string;
  leadId: string;
  salesManagerName: string;
  createdBy: string;
  message: string;
  siteVisitDate: string | null;
  createdAt: string;
  followUpType: string;
  createdByRole: string | null;
  sentToRole: string | null;
  sentToUserId: number | null;
  parentFollowUpId: number | null;
  readAt: string | null;
  clientMessageId?: string;
};

export type FollowUpReadSSEPayload = {
  ids: number[];
  leadId: number;
  readAt: string;
  readBy: string;
};

export type FollowUpDeletedSSEPayload = {
  followUpId: string;
  leadId: string;
};

export type ReminderSSEPayload = {
  id: number;
  leadId: number;
  leadName?: string;
  leadPhone?: string;
  assignedUserId: number;
  assignedUserName?: string;
  createdByName: string;
  reminderType: string;
  note: string | null;
  remindAt: string;
  status: string;
  notifiedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
};

/**
 * Subscribe to follow-up and reminder events via Supabase Realtime.
 *
 * Signature matches the original SSE hook so callers do not need changes.
 * The organizationId parameter is resolved from the CRM user stored in
 * localStorage (same source as the dashboard pages).
 */
export function useFollowUpEvents(
  onNewFollowUp: (followUp: FollowUpSSEPayload) => void,
  onReadReceipt?: (payload: FollowUpReadSSEPayload) => void,
  onFallbackSync?: () => void,
  onReminderDue?: (reminder: ReminderSSEPayload) => void,
  onFollowUpDeleted?: (payload: FollowUpDeletedSSEPayload) => void,
) {
  const onNewRef = useRef(onNewFollowUp);
  onNewRef.current = onNewFollowUp;
  const onReadRef = useRef(onReadReceipt);
  onReadRef.current = onReadReceipt;
  const onFallbackRef = useRef(onFallbackSync);
  onFallbackRef.current = onFallbackSync;
  const onReminderDueRef = useRef(onReminderDue);
  onReminderDueRef.current = onReminderDue;
  const onDeletedRef = useRef(onFollowUpDeleted);
  onDeletedRef.current = onFollowUpDeleted;

  // Organization and user from the stored CRM user ("crm_user", see useCrmIdentity).
  const { org: orgId, userId: currentUserId } = useCrmIdentity();

  // followup.created is an INVALIDATION SIGNAL (0a-1B): ids only, sent to every browser
  // of the organization. Nothing in it is displayed. The record is fetched through
  // GET /api/followups?lead_id=, where the server applies role, tenant and lead
  // ownership, so a viewer who may not read the lead gets nothing (403/404) and an
  // internal message not addressed to them is simply absent from the response.
  // Signals for one lead arriving together are served by a single fetch.
  const pendingRef = useRef(new Map<string, { ids: Map<string, string | undefined>; timer: ReturnType<typeof setTimeout> }>());
  useEffect(() => {
    const pending = pendingRef.current;
    return () => { for (const v of pending.values()) clearTimeout(v.timer); pending.clear(); };
  }, []);

  const events = useMemo(() => ({
    "followup.created": (payload: Record<string, unknown>) => {
      // Only identifiers are read. An older server that still sends { followUp } is
      // treated the same way: its ids are used, its content never is.
      const legacy = (payload.followUp ?? {}) as Record<string, unknown>;
      const leadId = String(payload.leadId ?? legacy.leadId ?? "");
      const followUpId = String(payload.followUpId ?? legacy._id ?? "");
      const clientMessageId = (payload.clientMessageId ?? legacy.clientMessageId) as string | undefined;
      if (!leadId || leadId === "undefined" || !followUpId || followUpId === "undefined") {
        onFallbackRef.current?.(); // malformed: fall back to a full refetch
        return;
      }
      const pending = pendingRef.current;
      let entry = pending.get(leadId);
      if (!entry) {
        entry = {
          ids: new Map(),
          timer: setTimeout(async () => {
            const batch = pending.get(leadId);
            pending.delete(leadId);
            if (!batch) return;
            try {
              const res = await fetch(`/api/followups?lead_id=${encodeURIComponent(leadId)}`);
              if (!res.ok) return; // not authorized for this lead (or gone): nothing to show
              const json = await res.json();
              if (!json?.success || !Array.isArray(json.data)) return;
              for (const row of json.data as FollowUpSSEPayload[]) {
                const cm = batch.ids.get(String(row._id));
                if (batch.ids.has(String(row._id))) onNewRef.current(cm ? { ...row, clientMessageId: cm } : row);
              }
            } catch { /* network error: the lead poll and fallback sync catch up */ }
          }, 250),
        };
        pending.set(leadId, entry);
      }
      entry.ids.set(followUpId, clientMessageId);
    },
    "followup.read": (payload: Record<string, unknown>) => {
      if (payload.ids) onReadRef.current?.(payload as unknown as FollowUpReadSSEPayload);
    },
    // reminder.created / reminder.due / reminder.updated no longer travel on the
    // organization channel (0a-1A): they go to the assignee's private channel only,
    // handled by useRealtimeUser below.
    "followup.deleted": (payload: Record<string, unknown>) => {
      const p = payload as unknown as FollowUpDeletedSSEPayload;
      if (p.followUpId) {
        onDeletedRef.current?.(p);
      } else {
        // Fallback: full refetch if payload is malformed
        onFallbackRef.current?.();
      }
    },
  }), []);

  useRealtimeOrg({ organizationId: orgId, events });

  // Reminder events arrive on THIS user's private channel (org:<org>:user:<id>),
  // sent only to the user the reminder is assigned to, and without the customer's
  // phone. The assignee check below is defence in depth: whatever reaches this
  // browser, a reminder that is not assigned to the signed-in user never raises
  // the popup.
  const reminderEvents = useMemo(() => ({
    "reminder.created": (_payload: Record<string, unknown>) => {
      // Reminder created — no client action needed beyond awareness
    },
    "reminder.due": (payload: Record<string, unknown>) => {
      const reminder = payload.reminder as ReminderSSEPayload | undefined;
      if (!reminder) return;
      if (currentUserId == null || Number(reminder.assignedUserId) !== currentUserId) return;
      onReminderDueRef.current?.(reminder);
    },
    "reminder.updated": (_payload: Record<string, unknown>) => {
      // Reminder updated — client can refetch if needed
    },
  }), [currentUserId]);

  useRealtimeUser({ organizationId: orgId, userId: currentUserId, events: reminderEvents });

  // Run a one-time fallback sync on mount to catch anything missed before
  // the realtime channel was established (same purpose as the SSE onopen sync).
  // Also sync on visibility change (tab refocus / mobile resume) to catch
  // messages that arrived while the tab was backgrounded.
  //
  // On Android Capacitor, visibilitychange may not fire when the app returns
  // from background, so we also listen to Capacitor's appStateChange event.
  useEffect(() => {
    const timer = setTimeout(() => {
      onFallbackRef.current?.();
    }, 2000);

    const doSync = () => { onFallbackRef.current?.(); };

    const onVisibility = () => {
      if (document.visibilityState === "visible") doSync();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const cleanupCap = onCapacitorForeground(doSync);

    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      cleanupCap?.();
    };
  }, []);
}

// ── Lead-scoped follow-up polling ───────────────────────────────────────────
//
// Reliable fallback for cross-user real-time delivery. When a lead's detail
// panel is open, polls that single lead's follow-ups via the indexed
// ?lead_id= query (0.03 ms on the server). Stops immediately when the lead
// is deselected. This ensures new messages appear within a few seconds even
// when Supabase Realtime is not delivering events.

const LEAD_POLL_INTERVAL_MS = 4_000;

/**
 * Poll follow-ups for a single lead at a short interval.
 *
 * Polls immediately on lead selection (no 4 s wait for the first update),
 * then every LEAD_POLL_INTERVAL_MS while the lead stays selected.
 *
 * @param leadId   — the currently-selected lead's ID (null/undefined = off)
 * @param onUpdate — called with (leadId, serverFollowUps[]) on each successful poll
 */
export function useLeadFollowUpPolling(
  leadId: string | number | null | undefined,
  onUpdate: (leadId: string, followUps: FollowUpSSEPayload[]) => void,
) {
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;

  useEffect(() => {
    if (!leadId) return;
    let active = true;
    const lid = String(leadId);

    const poll = async () => {
      try {
        const res = await fetch(`/api/followups?lead_id=${lid}`);
        if (!res.ok || !active) return;
        const json = await res.json();
        if (active && json.success && Array.isArray(json.data)) {
          onUpdateRef.current(lid, json.data);
        }
      } catch { /* network errors are harmless — next poll retries */ }
    };

    // Immediate first poll so the conversation is up-to-date on open
    poll();
    const timer = setInterval(poll, LEAD_POLL_INTERVAL_MS);

    // Catch up on messages missed while the tab was in the background.
    // On Android WebView, visibilitychange does not always fire on app resume
    // so we also listen to Capacitor's appStateChange as a reliable signal.
    const foregroundPoll = () => { if (active) poll(); };

    const onVisibility = () => {
      if (document.visibilityState === "visible") foregroundPoll();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const cleanupCap = onCapacitorForeground(foregroundPoll);

    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      cleanupCap?.();
    };
  }, [leadId]);
}

/**
 * Build a stable merge callback for lead-scoped polling.
 *
 * Replaces the follow-ups for one lead with fresh server data while
 * preserving any in-flight optimistic entries (_status === "sending").
 */
export function useMergeLeadFollowUps(
  setFollowUps: React.Dispatch<React.SetStateAction<any[]>>,
  setFupsByLead?: React.Dispatch<React.SetStateAction<Map<string, any[]>>>,
) {
  return useCallback((lid: string, serverData: any[]) => {
    const serverIds = new Set(serverData.map((f: any) => String(f._id)));

    setFollowUps(prev => {
      const otherLeads = prev.filter(f => String(f.leadId) !== lid);
      // Preserve optimistic entries not yet confirmed by the server
      const optimistic = prev.filter(f =>
        String(f.leadId) === lid &&
        f._status === "sending" &&
        !serverIds.has(String(f._id))
      );
      return [...otherLeads, ...serverData, ...optimistic];
    });

    setFupsByLead?.(prev => {
      const next = new Map(prev);
      const existing = next.get(lid) ?? [];
      const optimistic = existing.filter((f: any) =>
        f._status === "sending" &&
        !serverIds.has(String(f._id))
      );
      next.set(lid, [...serverData, ...optimistic]);
      return next;
    });
  }, [setFollowUps, setFupsByLead]);
}
