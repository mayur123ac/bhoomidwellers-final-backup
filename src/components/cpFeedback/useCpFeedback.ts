"use client";

// Client data layer for CP Feedback.
//
// Sync runs on the same engine as CP Chat (lib/hooks/useDeltaPolling): one full
// load, then ?since=<cursor> deltas every ~2 s while the tab is visible, with
// fingerprint-triggered full reloads. Sends are optimistic.
//
// CP Feedback is its own store. Nothing here reads follow-ups, site-visit
// notes, reminders or CP chat messages, and nothing should: see
// docs/cp-feedback/architecture.md.

import { useCallback, useEffect, useRef, useState } from "react";
import { useDeltaPolling, DeltaHttpError } from "@/lib/hooks/useDeltaPolling";
import type { FeedbackEntryDto, FeedbackReplyDto } from "@/lib/cpFeedback";

export type { FeedbackEntryDto, FeedbackReplyDto };
export type FeedbackScope = { cpId: number } | { leadId: number };

const UNREAD_POLL_MS = 30_000;
/** Fired after anything that can change unread counts, so every badge refreshes. */
export const CP_FEEDBACK_CHANGED = "cp-feedback:changed";

type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; message: string };

async function api<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const res = await fetch(url, {
      ...init,
      headers: init?.body ? { "content-type": "application/json", ...(init.headers || {}) } : init?.headers,
      cache: "no-store",
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.success) {
      return { ok: false, status: res.status, message: body?.message || "Something went wrong. Please try again." };
    }
    return { ok: true, data: body.data as T };
  } catch {
    return { ok: false, status: 0, message: "Network error. Please check your connection." };
  }
}

/** CP scope reads the CP-scoped route (same contract as CP Chat); lead scope the lead route. */
export function feedbackListUrl(s: FeedbackScope, qs = ""): string {
  return "cpId" in s
    ? `/api/channel-partners/${s.cpId}/feedback${qs ? `?${qs}` : ""}`
    : `/api/cp-feedback?leadId=${s.leadId}${qs ? `&${qs}` : ""}`;
}
const scopeKey = (s: FeedbackScope | null) => (s ? ("cpId" in s ? `cp:${s.cpId}` : `lead:${s.leadId}`) : null);

/** Newest first, the order the API pages in. Dedupes by id; the incoming copy wins. */
export function mergeEntries(current: FeedbackEntryDto[], incoming: FeedbackEntryDto[]): FeedbackEntryDto[] {
  const byId = new Map(current.map((e) => [e.id, e]));
  for (const e of incoming) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) =>
    a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1
  );
}

/** A message the user sent that the server has not confirmed yet. */
export type PendingSend = {
  tempId: string;
  kind: "feedback" | "reply";
  /** Reply: the thread it goes to. */
  feedbackId: string | null;
  quotedReplyId: string | null;
  leadId: number | null;
  comment: string;
  createdAt: string;
  status: "sending" | "failed";
  error?: string;
};

type FullPayload = {
  items: FeedbackEntryDto[]; nextCursor: string | null;
  cursor?: string; fingerprint?: string; setupPending?: boolean;
};
type DeltaPayload = {
  items: FeedbackEntryDto[]; cursor: string; fingerprint: string; truncated?: boolean; setupPending?: boolean;
};

let tempSeq = 0;

/** Mount once per scope (key the component by scope) — state is not reset when it changes. */
export function useCpFeedback(scope: FeedbackScope | null) {
  const key = scopeKey(scope);
  const [entries, setEntries] = useState<FeedbackEntryDto[]>([]);
  const [pending, setPending] = useState<PendingSend[]>([]);
  const [loading, setLoading] = useState(() => !!key);
  const [error, setError] = useState<string | null>(null);
  const [setupPending, setSetupPending] = useState(false);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);

  // Delta sync state — the same pair CP Chat keeps.
  const cursorRef = useRef<string | null>(null);
  const fingerprintRef = useRef<string | null>(null);
  const scopeRef = useRef(scope);
  useEffect(() => { scopeRef.current = scope; });

  const markRead = useCallback(async (list: FeedbackEntryDto[]) => {
    const ids = list.filter((e) => e.unread > 0).map((e) => e.id).slice(0, 100);
    if (ids.length === 0) return;
    const r = await api<{ marked: number }>("/api/cp-feedback/read", {
      method: "POST", body: JSON.stringify({ feedbackIds: ids }),
    });
    if (r.ok) {
      setEntries((prev) => prev.map((e) => (ids.includes(e.id) ? { ...e, unread: 0 } : e)));
      window.dispatchEvent(new Event(CP_FEEDBACK_CHANGED));
    }
  }, []);

  /** Full load: newest page + a fresh cursor/fingerprint. Replaces what is shown. */
  const fullLoad = useCallback(async () => {
    const s = scopeRef.current;
    if (!s) return;
    const r = await api<FullPayload>(feedbackListUrl(s));
    setLoading(false);
    if (!r.ok) {
      setError(r.message);
      return;
    }
    setError(null);
    setSetupPending(!!r.data.setupPending);
    setEntries(r.data.items);
    setOlderCursor(r.data.nextCursor);
    cursorRef.current = r.data.cursor ?? null;
    fingerprintRef.current = r.data.fingerprint ?? null;
    void markRead(r.data.items);
  }, [markRead]);

  useEffect(() => {
    if (!key) return;
    // Fetch-on-mount: every state update in fullLoad() happens after its await.
    void fullLoad();
  }, [key, fullLoad]);

  useDeltaPolling({
    key,
    getCursor: () => cursorRef.current,
    fullRefresh: fullLoad,
    poll: async (cursor, signal) => {
      const s = scopeRef.current;
      if (!s) return "stop";
      const res = await fetch(feedbackListUrl(s, `since=${encodeURIComponent(cursor)}`), { cache: "no-store", signal });
      if (!res.ok) throw new DeltaHttpError(res.status);
      const json = await res.json();
      if (!json?.success) throw new Error(json?.message || "Poll failed");
      const d = json.data as DeltaPayload;
      if (d.setupPending) return "idle";
      if (d.fingerprint !== fingerprintRef.current || d.truncated) return "full";
      cursorRef.current = d.cursor;
      if (!d.items?.length) return "idle";
      setEntries((prev) => mergeEntries(prev, d.items));
      void markRead(d.items);
      return "changes";
    },
  });

  const loadOlder = useCallback(async () => {
    const s = scopeRef.current;
    if (!s || !olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    const r = await api<FullPayload>(feedbackListUrl(s, `cursor=${encodeURIComponent(olderCursor)}`));
    setLoadingOlder(false);
    if (!r.ok) return;
    setEntries((prev) => mergeEntries(prev, r.data.items));
    setOlderCursor(r.data.nextCursor);
    void markRead(r.data.items);
  }, [olderCursor, loadingOlder, markRead]);

  /** Apply a mutation whose response is the updated thread. */
  const mutate = useCallback(async (url: string, method: string, body?: unknown): Promise<string | null> => {
    const r = await api<FeedbackEntryDto>(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) return r.message;
    setEntries((prev) => mergeEntries(prev, [r.data]));
    window.dispatchEvent(new Event(CP_FEEDBACK_CHANGED));
    return null;
  }, []);

  /**
   * Optimistic send: the message shows at once as "Sending…", is replaced by the
   * server's copy (matched by tempId → returned thread) on success, and stays as
   * "Not sent · Retry" on failure. Never duplicated: the confirmed copy comes in
   * through mergeEntries by its real id, and the pending one is removed.
   */
  const send = useCallback(async (p: PendingSend) => {
    setPending((prev) => [...prev.filter((x) => x.tempId !== p.tempId), { ...p, status: "sending", error: undefined }]);
    const err = p.kind === "reply"
      ? await mutate(`/api/cp-feedback/${p.feedbackId}/replies`, "POST", { comment: p.comment, quotedReplyId: p.quotedReplyId })
      : await mutate("/api/cp-feedback", "POST", { leadId: p.leadId, comment: p.comment });
    setPending((prev) => (err
      ? prev.map((x) => (x.tempId === p.tempId ? { ...x, status: "failed", error: err } : x))
      : prev.filter((x) => x.tempId !== p.tempId)));
    return err;
  }, [mutate]);

  const newPending = (kind: PendingSend["kind"], fields: Partial<PendingSend>): PendingSend => ({
    tempId: `tmp-${Date.now()}-${++tempSeq}`,
    kind, feedbackId: null, quotedReplyId: null, leadId: null, comment: "",
    createdAt: new Date().toISOString(), status: "sending", ...fields,
  });

  const deleteUrl = (id: string) => {
    const s = scopeRef.current;
    return s && "cpId" in s
      ? `/api/channel-partners/${s.cpId}/feedback?feedbackId=${id}`
      : `/api/cp-feedback/${id}`;
  };

  const actions = {
    create: (leadId: number, comment: string) => send(newPending("feedback", { leadId, comment })),
    reply: (id: string, comment: string, quotedReplyId: string | null) =>
      send(newPending("reply", { feedbackId: id, comment, quotedReplyId })),
    retry: (tempId: string) => {
      const p = pending.find((x) => x.tempId === tempId);
      return p ? send(p) : Promise.resolve(null);
    },
    discard: (tempId: string) => setPending((prev) => prev.filter((x) => x.tempId !== tempId)),
    editFeedback: (id: string, comment: string) => mutate(`/api/cp-feedback/${id}`, "PATCH", { comment }),
    deleteFeedback: (id: string) => mutate(deleteUrl(id), "DELETE"),
    editReply: (id: string, replyId: string, comment: string) =>
      mutate(`/api/cp-feedback/${id}/replies/${replyId}`, "PATCH", { comment }),
    deleteReply: (id: string, replyId: string) => mutate(`/api/cp-feedback/${id}/replies/${replyId}`, "DELETE"),
    react: (id: string, reaction: "up" | "down" | null, replyId?: string) =>
      mutate(`/api/cp-feedback/${id}/reactions`, "PUT", { reaction, replyId: replyId ?? null }),
    reload: () => { setLoading(true); setError(null); return fullLoad(); },
  };

  return {
    entries, pending, loading, error, setupPending,
    hasOlder: !!olderCursor, loadingOlder, loadOlder, actions,
  };
}

export type CpFeedbackUnread = { total: number; byCp: Record<string, number>; byLead: Record<string, number> };
const EMPTY_UNREAD: CpFeedbackUnread = { total: 0, byCp: {}, byLead: {} };

/** Unread badge counts. Pass enabled=false for roles outside the feature. */
export function useCpFeedbackUnread(enabled = true): CpFeedbackUnread {
  const [data, setData] = useState<CpFeedbackUnread>(EMPTY_UNREAD);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    // One request at a time. A signal that arrives while one is in flight (a poll, a focus,
    // a duplicate "changed" event, a mark-read acknowledgement) schedules exactly one trailing
    // load, so a slow older response can never overwrite the newer confirmed count and bursts
    // collapse into at most two reads. The server's number is the only number shown.
    let inflight = false;
    let again = false;
    const load = async () => {
      if (inflight) { again = true; return; }
      inflight = true;
      try {
        do {
          again = false;
          const r = await api<CpFeedbackUnread>("/api/cp-feedback/unread");
          if (alive && r.ok) setData(r.data);
        } while (again && alive);
      } finally { inflight = false; }
    };
    void load();
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, UNREAD_POLL_MS);
    window.addEventListener(CP_FEEDBACK_CHANGED, load);
    return () => { alive = false; window.clearInterval(t); window.removeEventListener(CP_FEEDBACK_CHANGED, load); };
  }, [enabled]);
  return enabled ? data : EMPTY_UNREAD;
}

const USE_ROLES = new Set(["admin", "site head", "sales manager", "senior sales manager", "sourcing manager"]);
const CREATE_ROLES = new Set(["admin", "site head", "sales manager", "senior sales manager"]);
// Same normalization as lib/cpRbac normalizeRole, so the hint never disagrees with the server.
const norm = (r: unknown) => (r ?? "").toString().trim().toLowerCase().replace(/_/g, " ");

/** UI hint only; the API enforces the same rule. */
export const canUseCpFeedbackClient = (role: unknown) => USE_ROLES.has(norm(role));
export const canCreateCpFeedbackClient = (role: unknown) => CREATE_ROLES.has(norm(role));
