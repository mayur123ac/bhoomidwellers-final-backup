"use client";
// components/interactions/useLeadInteractions.ts — client sync for GET /api/leads/[id]/interactions.
//
// One lead, one collection, keyed by composite id ("followup:12"). The hook owns:
//   • the first page, with the manifest token, version and per-source status it returns;
//   • cursor pages, which ALWAYS send the latest manifest (the server extends it);
//   • `since` deltas, with an overlap, merged by composite id;
//   • manifest reconcile: on a mismatch, fetch `?ids=` for what changed, apply `gone`,
//     drop what the authoritative list no longer has, adopt the new token;
//   • reset (window_too_large, too_many_changes …): reload the first page, no duplicates;
//   • 404 handling: INTERACTIONS_DISABLED → "disabled" (the host renders its legacy UI);
//     any other 404 / 403 / 401 → "access_lost": everything is cleared at once and nothing
//     falls back to a legacy endpoint.
//
// Rules the code below keeps:
//   • A `sync.manifest: null` response never overwrites a stored token.
//   • Items of an `unavailable` (or `unchecked`) source are never deleted, and its previous
//     digest is kept; the source is reported so the UI can say it could not be refreshed.
//   • Modes are never mixed: cursor+manifest is the one pair the server allows.
//   • Realtime is only a nudge: a window event or a timer asks for a refetch through the API;
//     nothing from an event is ever displayed. Everything works with no realtime at all.
//   • Digests come from lib/interactions/manifest.ts (digestOf, combineDigests).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { InteractionItem, InteractionReminder, InteractionSource, SortOrder, SourceKey, SourceStatus } from "@/lib/interactions/types";
import { SOURCE_KEY, splitCompositeId } from "@/lib/interactions/types";
import { combineDigests, digestOf } from "@/lib/interactions/manifest";
import { compareItems, hideDuplicates, sortItems, upsertItems } from "./interactionFormatters";

export type TimelinePhase = "loading" | "ready" | "error" | "disabled" | "access_lost";

/** Dispatch on `window` after any write that changes a lead's timeline (detail: { leadId }). */
export const INTERACTIONS_CHANGED = "interactions:changed";
const CP_FEEDBACK_CHANGED = "cp-feedback:changed";

export const DELTA_OVERLAP_MS = 5_000;
const SYNC_DEBOUNCE_MS = 300;
const DEFAULT_POLL_MS = 30_000;
const MAX_IDS = 100;

type SourceMap = Partial<Record<SourceKey, SourceStatus>>;

interface Store {
  leadKey: string | null;
  orderKey: SortOrder;
  gen: number;
  phase: TimelinePhase;
  error: string | null;
  items: Map<string, InteractionItem>;
  reminders: InteractionReminder[];
  nextCursor: string | null;
  manifest: string | null;
  /** The oldest item the stored manifest covers; only items at or newer than it can be reconciled away. */
  edge: InteractionItem | null;
  version: string | null;
  lastSyncMs: number | null;
  sources: SourceMap;
  digests: Partial<Record<InteractionSource, string>>;
  loadingMore: boolean;
  loadMoreError: string | null;
  syncError: boolean;
  /** The authorised lead header of the latest response (origin + destination for the composer). */
  lead: LeadHeaderInfo | null;
}

// The flag is server-wide: once the API has said "disabled", other leads opened in this
// browser skip the probe for a few minutes, so the legacy UI appears without a skeleton flash.
const DISABLED_MEMORY_MS = 5 * 60_000;
let disabledAt = 0;
const knownDisabled = () => disabledAt > 0 && Date.now() - disabledAt < DISABLED_MEMORY_MS;
/** Test hook: forget what the API said about the feature flag. */
export const __resetInteractionsFlagMemory = () => { disabledAt = 0; };

const emptyStore = (leadKey: string | null, orderKey: SortOrder = "created"): Store => ({
  leadKey, orderKey, gen: 0, phase: knownDisabled() ? "disabled" : "loading", error: null, items: new Map(), reminders: [], nextCursor: null,
  manifest: null, edge: null, version: null, lastSyncMs: null, sources: {}, digests: {},
  loadingMore: false, loadMoreError: null, syncError: false, lead: null,
});

/** The parts of an API response this hook reads. */
/** What the composer may offer, as derived by the server (never by the browser). */
export interface LeadHeaderInfo {
  id: number; leadNumber?: string; name?: string | null;
  leadOrigin?: "cp" | "generic";
  sourcingManager?: { id: number; name: string } | null;
  noManagerReason?: "unassigned" | "inactive" | null;
}

interface ApiBody {
  success?: boolean;
  lead?: LeadHeaderInfo;
  code?: string;
  message?: string;
  items?: InteractionItem[];
  gone?: string[];
  reminders?: InteractionReminder[];
  nextCursor?: string | null;
  sources?: SourceMap;
  manifestCheck?: Record<string, string>;
  reconcile?: Record<string, { id: string; version: string }[]>;
  sync?: { version?: string; manifest?: string | null; reset?: boolean; resetReason?: string };
}

type Outcome =
  | { kind: "ok"; body: ApiBody }
  | { kind: "disabled" }
  | { kind: "lost" }
  | { kind: "error"; status: number; message: string }
  | { kind: "stale" };

const TIMELINE_SOURCES: InteractionSource[] = ["followup", "cp_feedback", "site_visit_report"];

// ── state helpers (pure: they only touch the store they are given) ──────────────────────────
const adoptStatus = (st: Store, body: ApiBody) => {
  if (body?.lead && typeof body.lead === "object") st.lead = body.lead; // every response re-states who the lead is and who owns it
  if (body?.sources && typeof body.sources === "object") st.sources = { ...body.sources };
};
const isUnavailable = (st: Store, source: InteractionSource) => st.sources[SOURCE_KEY[source]] === "unavailable";

const adoptReminders = (st: Store, body: ApiBody) => {
  // An unavailable reminder source leaves the previous reminders in place.
  if (Array.isArray(body?.reminders) && st.sources.reminders !== "unavailable") st.reminders = body.reminders;
};

const oldestLoaded = (st: Store, order: SortOrder): InteractionItem | null => {
  let oldest: InteractionItem | null = null;
  for (const it of st.items.values()) {
    if (isUnavailable(st, it.source)) continue;
    if (!oldest || compareItems(it, oldest, order) > 0) oldest = it;
  }
  return oldest;
};

/** A null manifest never overwrites a valid stored token. Pass `order` to also move the window edge. */
const adoptManifest = (st: Store, body: ApiBody, edgeOrder: SortOrder | null) => {
  const m = body?.sync?.manifest;
  if (typeof m === "string" && m.length > 0) {
    st.manifest = m;
    if (edgeOrder) st.edge = oldestLoaded(st, edgeOrder);
  }
};

/** Recompute digests of the sources that were checked; an unavailable one keeps its previous digest. */
const refreshDigests = (st: Store) => {
  for (const s of TIMELINE_SOURCES) {
    if (isUnavailable(st, s)) continue;
    const rows = [...st.items.values()].filter((i) => i.source === s).map((i) => ({ id: i.id, version: i.version }));
    st.digests[s] = digestOf(rows);
  }
};

const markSynced = (st: Store, body: ApiBody) => {
  const v = body?.sync?.version;
  st.version = typeof v === "string" ? v : st.version;
  const ms = Number(v);
  if (Number.isFinite(ms) && ms > 0) st.lastSyncMs = ms;
  st.syncError = false;
};

export interface UseLeadInteractionsOptions {
  leadId: number | string | null | undefined;
  order?: SortOrder;
  pageSize?: number;
  /** Background refresh interval in ms; 0 turns polling off. Default 30 000. */
  pollMs?: number;
  enabled?: boolean;
  /** Change this value to ask for a refetch (the host's own realtime notification). */
  refreshSignal?: unknown;
}

export function useLeadInteractions(opts: UseLeadInteractionsOptions) {
  const { order = "created", pageSize = 30, pollMs = DEFAULT_POLL_MS, enabled = true, refreshSignal } = opts;
  const leadKey = opts.leadId === null || opts.leadId === undefined || opts.leadId === "" ? null : String(opts.leadId);
  const active = enabled && leadKey !== null;

  const storeRef = useRef<Store>(emptyStore(null));
  const optsRef = useRef({ order, pageSize });
  optsRef.current = { order, pageSize };
  const [, setTick] = useState(0);
  const publish = useCallback(() => setTick((n) => n + 1), []);
  const abortRef = useRef<AbortController | null>(null);
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const againRef = useRef(false);
  const runningRef = useRef(false);

  // A different lead (or order) is a different collection: start over, synchronously with the render.
  if (storeRef.current.leadKey !== leadKey || storeRef.current.orderKey !== order) {
    storeRef.current = { ...emptyStore(leadKey, order), gen: storeRef.current.gen + 1 };
  }

  // ── transport ──────────────────────────────────────────────────────────────
  const request = useCallback(async (qs: string): Promise<Outcome> => {
    const st = storeRef.current;
    const gen = st.gen;
    const ctl = new AbortController();
    abortRef.current = ctl;
    try {
      const res = await fetch(`/api/leads/${encodeURIComponent(st.leadKey as string)}/interactions?${qs}`, { cache: "no-store", signal: ctl.signal });
      if (storeRef.current.gen !== gen) return { kind: "stale" };
      let body: ApiBody | null = null;
      let parsed = true;
      try { body = await res.json(); } catch { parsed = false; }
      if (storeRef.current.gen !== gen) return { kind: "stale" };
      if (res.ok && body?.success) return { kind: "ok", body };
      if (res.status === 404) {
        if (body?.code === "INTERACTIONS_DISABLED") return { kind: "disabled" };
        if (!parsed) return { kind: "disabled" }; // the route does not exist at all: an older deployment
        return { kind: "lost" };
      }
      if (res.status === 401 || res.status === 403) return { kind: "lost" };
      return { kind: "error", status: res.status, message: typeof body?.message === "string" ? body.message : "Could not load the timeline." };
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError" || storeRef.current.gen !== gen) return { kind: "stale" };
      return { kind: "error", status: 0, message: "Network error. Please check your connection." };
    }
  }, []);

  /** Terminal outcomes clear everything immediately. Returns true when it handled the outcome. */
  const terminal = useCallback((o: Outcome): boolean => {
    const st = storeRef.current;
    if (o.kind === "stale") return true;
    if (o.kind !== "disabled" && o.kind !== "lost") return false;
    st.phase = o.kind === "disabled" ? "disabled" : "access_lost";
    if (o.kind === "disabled") disabledAt = Date.now();
    st.items = new Map(); st.reminders = []; st.nextCursor = null; st.manifest = null; st.edge = null;
    st.digests = {}; st.sources = {}; st.error = null; st.loadingMore = false; st.syncError = false; st.lead = null;
    publish();
    return true;
  }, [publish]);

  // ── operations ─────────────────────────────────────────────────────────────
  /** First page. `reset` keeps items of a source the server could not read, and drops a stale token. */
  const loadFirst = useCallback(async (reset: boolean) => {
    const st0 = storeRef.current;
    const { order: o, pageSize: n } = optsRef.current;
    if (!reset) { st0.phase = "loading"; st0.error = null; publish(); }
    const out = await request(`limit=${n}&order=${o}`);
    if (terminal(out)) return;
    const st = storeRef.current;
    if (out.kind === "error") {
      if (reset && st.items.size > 0) st.syncError = true; // keep what is on screen
      else { st.phase = "error"; st.error = out.message; }
      publish();
      return;
    }
    const body = (out as Extract<Outcome, { kind: "ok" }>).body;
    adoptStatus(st, body);
    const keep = new Map<string, InteractionItem>();
    if (reset) for (const [id, it] of st.items) if (isUnavailable(st, it.source)) keep.set(id, it);
    st.items = upsertItems(keep, body.items ?? []);
    adoptReminders(st, body);
    st.nextCursor = typeof body.nextCursor === "string" ? body.nextCursor : null;
    st.manifest = null; // a fresh window: the previous token described another one
    adoptManifest(st, body, optsRef.current.order);
    refreshDigests(st);
    markSynced(st, body);
    st.phase = "ready"; st.error = null; st.loadMoreError = null;
    publish();
  }, [request, terminal, publish]);

  const loadMore = useCallback(async () => {
    const st0 = storeRef.current;
    if (st0.phase !== "ready" || st0.loadingMore || !st0.nextCursor) return;
    const { order: o, pageSize: n } = optsRef.current;
    st0.loadingMore = true; st0.loadMoreError = null; publish();
    // Every cursor page carries the latest manifest, so the server can extend it.
    const qs = `limit=${n}&order=${o}&cursor=${encodeURIComponent(st0.nextCursor)}` + (st0.manifest ? `&manifest=${encodeURIComponent(st0.manifest)}` : "");
    const out = await request(qs);
    if (terminal(out)) return;
    const st = storeRef.current;
    st.loadingMore = false;
    if (out.kind === "error") { st.loadMoreError = out.message; publish(); return; }
    const body = (out as Extract<Outcome, { kind: "ok" }>).body;
    adoptStatus(st, body);
    const before = st.items;
    const fresh: InteractionItem[] = (body.items ?? []) as InteractionItem[];
    st.items = upsertItems(st.items, fresh);
    // Fast path: when every item of the page is new, the digest of the union is the combined digest.
    for (const s of TIMELINE_SOURCES) {
      if (isUnavailable(st, s)) continue;
      const mine = fresh.filter((i) => i.source === s);
      if (mine.length && mine.every((i) => !before.has(i.id)) && st.digests[s]) {
        const c = combineDigests(st.digests[s] as string, digestOf(mine.map((i) => ({ id: i.id, version: i.version }))));
        if (c) { st.digests[s] = c; continue; }
      }
      const rows = [...st.items.values()].filter((i) => i.source === s).map((i) => ({ id: i.id, version: i.version }));
      st.digests[s] = digestOf(rows);
    }
    adoptReminders(st, body);
    st.nextCursor = typeof body.nextCursor === "string" ? body.nextCursor : null;
    adoptManifest(st, body, optsRef.current.order);
    markSynced(st, body);
    publish();
  }, [request, terminal, publish]);

  const delta = useCallback(async (): Promise<boolean> => {
    const st0 = storeRef.current;
    if (st0.phase !== "ready" || st0.lastSyncMs === null) return true;
    const since = Math.max(0, st0.lastSyncMs - DELTA_OVERLAP_MS);
    const out = await request(`since=${since}&order=${optsRef.current.order}`);
    if (terminal(out)) return false;
    const st = storeRef.current;
    if (out.kind === "error") { st.syncError = true; publish(); return true; }
    const body = (out as Extract<Outcome, { kind: "ok" }>).body;
    adoptStatus(st, body);
    if (body.sync?.reset) { await loadFirst(true); return storeRef.current.phase === "ready"; }
    st.items = upsertItems(st.items, body.items ?? []);
    adoptReminders(st, body);
    adoptManifest(st, body, null); // a delta carries no token; null never overwrites
    refreshDigests(st);
    markSynced(st, body);
    publish();
    return true;
  }, [request, terminal, publish, loadFirst]);

  const fetchIds = useCallback(async (ids: string[]): Promise<{ items: InteractionItem[]; gone: string[]; ok: boolean; stop: boolean }> => {
    const items: InteractionItem[] = []; const gone: string[] = [];
    for (let i = 0; i < ids.length; i += MAX_IDS) {
      const chunk = ids.slice(i, i + MAX_IDS);
      const out = await request(`ids=${chunk.map(encodeURIComponent).join(",")}&order=${optsRef.current.order}`);
      if (terminal(out)) return { items, gone, ok: false, stop: true };
      if (out.kind === "error") return { items, gone, ok: false, stop: false };
      const body = (out as Extract<Outcome, { kind: "ok" }>).body;
      adoptStatus(storeRef.current, body);
      items.push(...(body.items ?? [])); gone.push(...(body.gone ?? []));
    }
    return { items, gone, ok: true, stop: false };
  }, [request, terminal]);

  const reconcile = useCallback(async () => {
    const st0 = storeRef.current;
    if (st0.phase !== "ready" || !st0.manifest) return;
    const out = await request(`manifest=${encodeURIComponent(st0.manifest)}&order=${optsRef.current.order}`);
    if (terminal(out)) return;
    const st = storeRef.current;
    if (out.kind === "error") { st.syncError = true; publish(); return; }
    const body = (out as Extract<Outcome, { kind: "ok" }>).body;
    adoptStatus(st, body);
    if (body.sync?.reset) { await loadFirst(true); return; }

    const check = (body.manifestCheck ?? {}) as Record<string, string>;
    const lists = (body.reconcile ?? {}) as Record<string, { id: string; version: string }[]>;
    const toFetch = new Set<string>();
    const toRemove = new Set<string>();
    for (const s of TIMELINE_SOURCES) {
      const key = SOURCE_KEY[s];
      // unavailable / unchecked sources: nothing is fetched, nothing is removed, digest kept
      if (st.sources[key] === "unavailable" || check[key] !== "mismatch") continue;
      const auth = lists[key];
      if (!Array.isArray(auth)) continue;
      const authIds = new Map(auth.map((r) => [r.id, r.version]));
      for (const [id, version] of authIds) {
        const have = st.items.get(id);
        if (!have || have.version !== version) toFetch.add(id);
      }
      for (const it of st.items.values()) {
        if (it.source !== s || authIds.has(it.id)) continue;
        // only what the token's window covers can be proven gone
        if (st.edge && compareItems(it, st.edge, optsRef.current.order) > 0) continue;
        if (!st.edge) continue;
        toRemove.add(it.id);
      }
    }
    let applied = true;
    if (toFetch.size > 0) {
      const r = await fetchIds([...toFetch]);
      if (r.stop) return;
      const cur = storeRef.current;
      cur.items = upsertItems(cur.items, r.items);
      for (const g of r.gone) if (splitCompositeId(g) && !isUnavailable(cur, splitCompositeId(g)!.source)) toRemove.add(g);
      applied = r.ok;
    }
    const cur = storeRef.current;
    if (toRemove.size) {
      const next = new Map(cur.items);
      for (const id of toRemove) next.delete(id);
      cur.items = next;
    }
    adoptReminders(cur, body);
    if (applied) adoptManifest(cur, body, null); // keep the old token if a fetch failed: the next check retries
    refreshDigests(cur);
    if (applied) markSynced(cur, body); else cur.syncError = true;
    publish();
  }, [request, terminal, publish, loadFirst, fetchIds]);

  // ── scheduling: coalesced, serialised, never concurrent ─────────────────────
  const enqueue = useCallback((task: () => Promise<void>) => {
    const gen = storeRef.current.gen;
    chainRef.current = chainRef.current.then(async () => { if (storeRef.current.gen === gen) await task(); }).catch(() => {});
    return chainRef.current;
  }, []);

  const runSync = useCallback(async () => {
    if (runningRef.current) { againRef.current = true; return; }
    runningRef.current = true;
    try {
      do {
        againRef.current = false;
        await enqueue(async () => { if (await delta()) await reconcile(); });
      } while (againRef.current);
    } finally { runningRef.current = false; }
  }, [enqueue, delta, reconcile]);

  const requestSync = useCallback((immediate = false) => {
    if (storeRef.current.phase !== "ready") return;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { timerRef.current = null; void runSync(); }, immediate ? 0 : SYNC_DEBOUNCE_MS);
  }, [runSync]);

  // first load whenever the lead (or the order) changes
  const orderRef = useRef(order);
  orderRef.current = order;
  useEffect(() => {
    if (!active) return;
    const st = storeRef.current;
    abortRef.current?.abort();
    againRef.current = false;
    chainRef.current = Promise.resolve();
    if (st.phase !== "disabled") void enqueue(() => loadFirst(false));
    return () => {
      st.gen += 1; // anything still in flight for this lead is now stale
      abortRef.current?.abort();
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    };
  }, [active, leadKey, order, enqueue, loadFirst]);

  // change notifications: window events (this app's own writes), tab focus, a timer, and the host's signal
  useEffect(() => {
    if (!active) return;
    const onChanged = (e: Event) => {
      const d = (e as CustomEvent<{ leadId?: unknown }>).detail;
      if (d && d.leadId !== undefined && d.leadId !== null && String(d.leadId) !== leadKey) return;
      requestSync();
    };
    const onVisible = () => { if (document.visibilityState === "visible") requestSync(); };
    window.addEventListener(INTERACTIONS_CHANGED, onChanged);
    window.addEventListener(CP_FEEDBACK_CHANGED, onChanged);
    document.addEventListener("visibilitychange", onVisible);
    const poll = pollMs > 0 ? setInterval(() => { if (document.visibilityState !== "hidden") requestSync(); }, pollMs) : null;
    return () => {
      window.removeEventListener(INTERACTIONS_CHANGED, onChanged);
      window.removeEventListener(CP_FEEDBACK_CHANGED, onChanged);
      document.removeEventListener("visibilitychange", onVisible);
      if (poll) clearInterval(poll);
    };
  }, [active, leadKey, pollMs, requestSync]);

  const firstSignal = useRef(true);
  useEffect(() => {
    if (firstSignal.current) { firstSignal.current = false; return; }
    requestSync();
  }, [refreshSignal, requestSync]);

  // ── public view ────────────────────────────────────────────────────────────
  const st = storeRef.current;
  const visible = useMemo(
    () => hideDuplicates(sortItems(st.items.values(), order)),
    [st.items, order],
  );
  const unavailableSources = (Object.entries(st.sources) as [SourceKey, SourceStatus][])
    .filter(([, v]) => v === "unavailable").map(([k]) => k);

  return {
    phase: (active ? st.phase : "loading") as TimelinePhase,
    items: visible,
    allItems: st.items,
    reminders: st.reminders,
    sources: st.sources,
    unavailableSources,
    hasMore: !!st.nextCursor,
    loadingMore: st.loadingMore,
    loadMoreError: st.loadMoreError,
    error: st.error,
    syncError: st.syncError,
    version: st.version,
    manifest: st.manifest,
    lead: st.lead,
    loadMore: () => { void enqueue(loadMore); },
    /**
     * After the server has acknowledged a mark-read: clear the unread flag of those CP threads in
     * place. A thread's version does not depend on unread, so no refetch would ever clear it; a
     * genuinely new reply changes the version and brings the fresh unread count back.
     */
    markItemsRead: (sourceIds: string[]) => {
      const cur = storeRef.current;
      let next: Map<string, InteractionItem> | null = null;
      for (const sid of sourceIds) {
        const it = cur.items.get(`cp_feedback:${sid}`);
        if (it && Number((it.meta as { unread?: number }).unread) > 0) {
          next ??= new Map(cur.items);
          next.set(it.id, { ...it, meta: { ...it.meta, unread: 0 } });
        }
      }
      if (next) { cur.items = next; publish(); }
    },
    /** Re-check now (delta, then manifest reconcile). */
    refresh: () => requestSync(true),
    /** Reload the first page from scratch (error retry). */
    retry: () => { void enqueue(() => loadFirst(storeRef.current.items.size > 0)); },
  };
}

// ── "is the unified timeline on?" for hosts that must decide whether to show a tab ──────────
// Asks the API itself (never an environment variable): a lead-less request answers 404 with
// code INTERACTIONS_DISABLED when the feature is off, and 400 / 401 / 403 / 404 LEAD_NOT_FOUND
// when it is on. No lead is read either way.
let enabledAt = 0;
let probing: Promise<boolean | null> | null = null;
const knownEnabled = () => enabledAt > 0 && Date.now() - enabledAt < DISABLED_MEMORY_MS;
export const __resetInteractionsProbe = () => { enabledAt = 0; probing = null; disabledAt = 0; };

function probeInteractions(): Promise<boolean | null> {
  if (knownDisabled()) return Promise.resolve(false);
  if (knownEnabled()) return Promise.resolve(true);
  if (!probing) {
    probing = (async () => {
      try {
        const res = await fetch("/api/leads/0/interactions?limit=1", { cache: "no-store" });
        let body: ApiBody | null = null; let parsed = true;
        try { body = await res.json(); } catch { parsed = false; }
        if (res.status === 404 && (body?.code === "INTERACTIONS_DISABLED" || !parsed)) { disabledAt = Date.now(); return false; }
        // Only the real endpoint's own answers to an invalid lead id mean "on". Anything else
        // (an unexpected 200, a proxy page …) is NOT proof, and hosts then keep their legacy UI.
        const on = res.status === 400 || res.status === 401 || res.status === 403 || (res.status === 404 && body?.code === "LEAD_NOT_FOUND");
        if (on) { enabledAt = Date.now(); return true; }
        return res.status >= 500 ? null : false;
      } catch { return null; }
      finally { probing = null; }
    })();
  }
  return probing;
}

/** true / false once the API has answered; null while unknown (or when it could not be reached). */
export function useInteractionsEnabled(active = true): boolean | null {
  const [state, setState] = useState<boolean | null>(knownDisabled() ? false : knownEnabled() ? true : null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void probeInteractions().then((v) => { if (live) setState(v); });
    return () => { live = false; };
  }, [active]);
  return state;
}
