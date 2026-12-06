import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useDeltaPolling, DeltaHttpError, type DeltaPollResult } from "./useDeltaPolling";

let hidden = false;
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
});
afterEach(() => vi.useRealTimers());

function setup(results: Array<DeltaPollResult | Error>, opts: { cursor?: string | null } = {}) {
  const poll = vi.fn(async (_cursor: string, _signal: AbortSignal) => {
    const next = results.length > 1 ? results.shift()! : results[0];
    if (next instanceof Error) throw next;
    return next;
  });
  const fullRefresh = vi.fn(async () => {});
  const cursor = opts.cursor === undefined ? "2026-12-06T10:00:00.000000Z" : opts.cursor;
  const hook = renderHook(({ k }) => useDeltaPolling({ key: k, getCursor: () => cursor, poll, fullRefresh }), {
    initialProps: { k: 7 as number | null },
  });
  return { poll, fullRefresh, hook };
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("useDeltaPolling (shared by CP Chat and CP Feedback)", () => {
  it("first poll after 2.5 s, then every 2 s while active, passing the cursor", async () => {
    const { poll } = setup(["changes"]);
    await advance(2400);
    expect(poll).not.toHaveBeenCalled();
    await advance(200);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(poll.mock.calls[0][0]).toBe("2026-12-06T10:00:00.000000Z");
    await advance(2000);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it("makes no request while the tab is hidden, and polls at once when it becomes visible", async () => {
    const { poll } = setup(["idle"]);
    hidden = true;
    await advance(20_000);
    expect(poll).not.toHaveBeenCalled();
    hidden = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("waits while there is no cursor yet (initial load in flight)", async () => {
    const { poll } = setup(["idle"], { cursor: null });
    await advance(10_000);
    expect(poll).not.toHaveBeenCalled();
  });

  it("backs off exponentially on errors (4 s, 8 s …) and recovers to 2 s", async () => {
    const { poll } = setup([new Error("boom"), new Error("boom"), "changes", "changes"]);
    await advance(2500);            // #1 fails → next in 4 s
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(3900);
    expect(poll).toHaveBeenCalledTimes(1);
    await advance(100);             // #2 fails → next in 8 s
    expect(poll).toHaveBeenCalledTimes(2);
    await advance(8000);            // #3 succeeds → back to 2 s
    expect(poll).toHaveBeenCalledTimes(3);
    await advance(2000);
    expect(poll).toHaveBeenCalledTimes(4);
  });

  it("stops for good on 401/403/404", async () => {
    const { poll } = setup([new DeltaHttpError(404)]);
    await advance(2500);
    await advance(120_000);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it("slows down when idle: 5 s after 15 empty polls", async () => {
    const { poll } = setup(["idle"]);
    await advance(2500 + 15 * 2000); // 16 polls at 2 s
    const n = poll.mock.calls.length;
    await advance(2000);
    expect(poll.mock.calls.length).toBe(n); // now on 5 s
    await advance(3000);
    expect(poll.mock.calls.length).toBe(n + 1);
  });

  it('"full" triggers one full reload instead of merging', async () => {
    const { poll, fullRefresh } = setup(["full", "idle"]);
    await advance(2500);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(fullRefresh).toHaveBeenCalledTimes(1);
  });

  it("stops polling when the key goes away (unmount / no CP selected)", async () => {
    const { poll, hook } = setup(["idle"]);
    hook.rerender({ k: null });
    await advance(30_000);
    expect(poll).not.toHaveBeenCalled();
  });
});
