"use client";

// lib/lostLeadSync.ts — lost/restored lead realtime sync + helpers.
//
// Migrated from SSE (EventSource → /api/leads/lost/events) to Supabase
// Realtime Broadcast. The hook signature and utility functions are preserved.

import { useEffect, useRef, useMemo } from "react";
import { useRealtimeOrg } from "./supabase/useRealtimeOrg";
import { useCrmIdentity } from "./useCrmIdentity";

export type LostLeadUpdate = {
  type?: string;
  leadId?: string;
  lead?: LeadRecord;
};

export type LeadRecord = {
  id: string | number;
  [key: string]: unknown;
};

export function updateLeadLostState<T extends LeadRecord>(leads: T[], updatedLead: LeadRecord | null | undefined): T[] {
  if (!updatedLead?.id) return leads;
  return leads.map((lead) =>
    String(lead.id) === String(updatedLead.id)
      ? ({ ...lead, ...updatedLead } as T)
      : lead
  );
}

export const updateLeadRestoreState = updateLeadLostState;

export async function handleMarkLostLead(params: {
  leadId: string | number;
  reason: string;
  markedBy: string;
}) {
  const res = await fetch("/api/leads/lost", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      leadId: params.leadId,
      is_lost_lead: true,
      lost_reason: params.reason,
      lost_marked_by: params.markedBy,
    }),
  });
  return res.json();
}

export async function restoreLostLead(params: {
  leadId: string | number;
  restoredBy: string;
}) {
  const res = await fetch("/api/leads/restore", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      leadId: params.leadId,
      is_lost_lead: false,
      restored_by: params.restoredBy,
      restored_at: new Date().toISOString(),
    }),
  });
  return res.json();
}

export const handleRestoreLead = restoreLostLead;

export function useLostLeadEvents(onLeadUpdate: (lead: LeadRecord) => void, onFallbackSync?: () => void) {
  const onUpdateRef = useRef(onLeadUpdate);
  onUpdateRef.current = onLeadUpdate;
  const onFallbackRef = useRef(onFallbackSync);
  onFallbackRef.current = onFallbackSync;

  const { org: orgId } = useCrmIdentity();

  // lead.lost_updated is sent to every browser of the organization and its payload is
  // a whole enquiry row. It is an INVALIDATION SIGNAL here (0a-1B): the row is never
  // applied to the UI. The lead list is refetched through the authenticated API, which
  // returns only the leads this user may see. onLeadUpdate stays in the signature for
  // callers, but nothing received on the channel is passed to it.
  const resyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (resyncTimerRef.current) clearTimeout(resyncTimerRef.current); }, []);
  const events = useMemo(() => ({
    "lead.lost_updated": (_payload: Record<string, unknown>) => {
      if (resyncTimerRef.current) clearTimeout(resyncTimerRef.current);
      resyncTimerRef.current = setTimeout(() => { onFallbackRef.current?.(); }, 500);
    },
  }), []);

  useRealtimeOrg({ organizationId: orgId, events });

  // One-time fallback sync on mount
  useEffect(() => {
    const timer = setTimeout(() => {
      onFallbackRef.current?.();
    }, 2000);
    return () => clearTimeout(timer);
  }, []);
}
