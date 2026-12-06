"use client";

// Cursor-based delta polling, extracted unchanged from CP Chat (CpChatPanel) so
// CP Feedback runs on the same engine instead of a second one.
//
// The loop (behaviour is CP Chat's, now in one place):
//   * first poll after `initialDelayMs` (2.5 s), then every 2 s while active;
//   * adaptive idle back-off: after 15 empty polls → 5 s, after 30 → 10 s;
//   * errors: exponential back-off, doubling up to 30 s;
//   * 401 / 403 / 404: stop — the viewer lost access, polling cannot fix it;
//   * tab hidden: no request is made, the timer just re-arms;
//   * tab visible again: reset to 2 s and poll immediately;
//   * every `fullRefreshMs` (5 min): one full reload instead of a delta;
//   * no cursor yet (initial load still in flight): wait 2 s and re-check;
//   * at most one request in flight; cleanup aborts it.
//
// The caller owns the data: `poll()` fetches `?since=<cursor>`, merges what came
// back, advances its cursor, and reports what happened. The hook owns timing.

import { useEffect, useRef } from "react";

export type DeltaPollResult =
  /** Delta had changes (merged by the caller). Resets to the fast interval. */
  | "changes"
  /** Nothing new. Counts toward the idle back-off. */
  | "idle"
  /** The caller wants a full reload (fingerprint changed, delta truncated…). */
  | "full"
  /** Stop polling for this key (lost access). */
  | "stop";

export class DeltaHttpError extends Error {
  constructor(public status: number) { super(`HTTP ${status}`); }
}

export interface DeltaPollingOptions {
  /** Polling runs while this is non-null; a new key restarts the loop. */
  key: string | number | null;
  /** Current cursor; while it is null the loop waits (initial load pending). */
  getCursor: () => string | null;
  /**
   * One delta request. Throw DeltaHttpError for HTTP failures (401/403/404 stop
   * the loop, anything else backs off); any other throw backs off too.
   */
  poll: (cursor: string, signal: AbortSignal) => Promise<DeltaPollResult>;
  /** Full reload (also used for the periodic refresh). */
  fullRefresh: () => Promise<void>;
  activeMs?: number;
  initialDelayMs?: number;
  fullRefreshMs?: number;
  maxBackoffMs?: number;
}

export const DELTA_DEFAULTS = {
  activeMs: 2000,
  initialDelayMs: 2500,
  fullRefreshMs: 5 * 60_000,
  maxBackoffMs: 30_000,
} as const;

export function useDeltaPolling(opts: DeltaPollingOptions): void {
  // Callbacks live in a ref so a re-render never restarts the loop; only `key` does.
  const ref = useRef(opts);
  useEffect(() => { ref.current = opts; });

  const { key } = opts;
  const activeMs = opts.activeMs ?? DELTA_DEFAULTS.activeMs;
  const initialDelayMs = opts.initialDelayMs ?? DELTA_DEFAULTS.initialDelayMs;
  const fullRefreshMs = opts.fullRefreshMs ?? DELTA_DEFAULTS.fullRefreshMs;
  const maxBackoffMs = opts.maxBackoffMs ?? DELTA_DEFAULTS.maxBackoffMs;

  useEffect(() => {
    if (key == null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let delay = activeMs;
    let idlePolls = 0;
    let lastFullAt = Date.now();
    const ctrl = new AbortController();

    const full = async () => {
      await ref.current.fullRefresh();
      lastFullAt = Date.now();
      idlePolls = 0;
      delay = activeMs;
    };

    const tick = async () => {
      if (stopped || running) return;
      if (document.hidden) { timer = setTimeout(tick, delay); return; }
      const cursor = ref.current.getCursor();
      if (!cursor) { timer = setTimeout(tick, activeMs); return; }
      running = true;
      try {
        if (Date.now() - lastFullAt > fullRefreshMs) {
          await full();
        } else {
          const result = await ref.current.poll(cursor, ctrl.signal);
          if (result === "stop") { stopped = true; return; }
          if (result === "full") {
            await full();
          } else if (result === "changes") {
            idlePolls = 0;
            delay = activeMs;
          } else {
            idlePolls++;
            if (idlePolls > 30) delay = 10_000;
            else if (idlePolls > 15) delay = 5_000;
            else delay = activeMs;
          }
        }
      } catch (e) {
        if ((e as { name?: string })?.name === "AbortError") return;
        if (e instanceof DeltaHttpError && [401, 403, 404].includes(e.status)) { stopped = true; return; }
        delay = Math.min(delay * 2, maxBackoffMs);
      } finally {
        running = false;
      }
      if (!stopped) timer = setTimeout(tick, delay);
    };

    timer = setTimeout(tick, initialDelayMs);

    const onVisible = () => {
      if (!document.hidden && !running && !stopped) {
        idlePolls = 0;
        delay = activeMs;
        clearTimeout(timer);
        void tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      stopped = true;
      clearTimeout(timer);
      ctrl.abort();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, activeMs, initialDelayMs, fullRefreshMs, maxBackoffMs]);
}
