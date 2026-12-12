import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useLeadInteractions, useInteractionsEnabled, INTERACTIONS_CHANGED, DELTA_OVERLAP_MS, __resetInteractionsFlagMemory, __resetInteractionsProbe } from "./useLeadInteractions";
import { FakeInteractionsApi, mkItem, T0 } from "./fakeInteractionsApi";
import { compositeId } from "@/lib/interactions/types";

let api: FakeInteractionsApi;
const settle = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

function mount(opts: Partial<Parameters<typeof useLeadInteractions>[0]> = {}) {
  return renderHook((p: Parameters<typeof useLeadInteractions>[0]) => useLeadInteractions(p), {
    initialProps: { leadId: 1, pageSize: 3, pollMs: 0, ...opts },
  });
}
const ids = (r: { result: { current: ReturnType<typeof useLeadInteractions> } }) => r.result.current.items.map((i) => i.id);
const kinds = () => api.calls.map((u) => (u.searchParams.has("ids") ? "ids" : u.searchParams.has("since") ? "since" : u.searchParams.has("cursor") ? "cursor" : u.searchParams.has("manifest") ? "manifest" : "page"));

beforeEach(() => {
  vi.useFakeTimers();
  __resetInteractionsFlagMemory();
  api = new FakeInteractionsApi();
  vi.stubGlobal("fetch", vi.fn((i: RequestInfo | URL) => api.handler(i)));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function seed(n: number) {
  api.items = Array.from({ length: n }, (_, i) => mkItem("followup", i + 1, i + 1));
}

describe("useLeadInteractions — paging", () => {
  it("loads the first page, then several pages newest first, with no duplicates", async () => {
    seed(8);
    const r = mount();
    expect(r.result.current.phase).toBe("loading");
    await settle();
    expect(r.result.current.phase).toBe("ready");
    expect(ids(r)).toEqual(["followup:1", "followup:2", "followup:3"]);
    expect(r.result.current.hasMore).toBe(true);
    for (let k = 0; k < 3; k++) { act(() => r.result.current.loadMore()); await settle(); }
    expect(ids(r)).toEqual(Array.from({ length: 8 }, (_, i) => `followup:${i + 1}`));
    expect(r.result.current.hasMore).toBe(false);
    expect(new Set(ids(r)).size).toBe(8);
  });

  it("items sharing one millisecond keep the total order: source rank, then id", async () => {
    api.items = [
      mkItem("site_visit_report", 5, 10), mkItem("cp_feedback", "aaa", 10), mkItem("followup", 9, 10),
      mkItem("followup", 10, 10), mkItem("followup", 2, 20),
    ];
    const r = mount({ pageSize: 2 });
    await settle();
    act(() => r.result.current.loadMore()); await settle();
    act(() => r.result.current.loadMore()); await settle();
    expect(ids(r)).toEqual(["followup:10", "followup:9", "cp_feedback:cp_feedback:aaa".replace("cp_feedback:cp_feedback", "cp_feedback"), "site_visit_report:5", "followup:2"]);
  });

  it("created and activity order are both honoured", async () => {
    api.items = [
      mkItem("followup", 1, 30),
      mkItem("cp_feedback", "t1", 60, { sort: { createdMs: T0 - 60 * 60_000, activityMs: T0 - 5 * 60_000 } }),
    ];
    const created = mount({ order: "created" });
    await settle();
    expect(ids(created)).toEqual(["followup:1", "cp_feedback:t1"]);
    const activity = mount({ order: "activity" });
    await settle();
    expect(ids(activity)).toEqual(["cp_feedback:t1", "followup:1"]);
  });

  it("every cursor page sends the latest manifest; the page-1 manifest is stored", async () => {
    seed(7);
    const r = mount();
    await settle();
    const first = r.result.current.manifest;
    expect(first).toBeTruthy();
    act(() => r.result.current.loadMore()); await settle();
    const second = r.result.current.manifest;
    expect(second).not.toBe(first);
    act(() => r.result.current.loadMore()); await settle();
    const cursorCalls = api.calls.filter((u) => u.searchParams.has("cursor"));
    expect(cursorCalls).toHaveLength(2);
    expect(cursorCalls[0].searchParams.get("manifest")).toBe(first);
    expect(cursorCalls[1].searchParams.get("manifest")).toBe(second);
    // never combined with since / ids
    for (const u of cursorCalls) { expect(u.searchParams.has("since")).toBe(false); expect(u.searchParams.has("ids")).toBe(false); }
  });

  it("a sync.manifest:null response never overwrites a valid stored token", async () => {
    seed(7);
    const r = mount();
    await settle();
    const stored = r.result.current.manifest;
    api.nullManifest = true;
    act(() => r.result.current.loadMore()); await settle();
    expect(r.result.current.manifest).toBe(stored);
    // a delta (always null) does not clear it either
    api.items.unshift(mkItem("followup", 100, 0));
    act(() => r.result.current.refresh()); await settle(400);
    expect(r.result.current.manifest).toBeTruthy();
  });

  it("a failed load-more keeps the page and offers a retry", async () => {
    seed(7);
    const r = mount();
    await settle();
    api.mode = "error";
    act(() => r.result.current.loadMore()); await settle();
    expect(r.result.current.loadMoreError).toBeTruthy();
    expect(ids(r)).toHaveLength(3);
    api.mode = "ok";
    act(() => r.result.current.loadMore()); await settle();
    expect(ids(r)).toHaveLength(6);
    expect(r.result.current.loadMoreError).toBeNull();
  });
});

describe("useLeadInteractions — sync", () => {
  it("a delta adds a new item, with an overlap, and never mixes modes", async () => {
    seed(3);
    const r = mount();
    await settle();
    api.now = T0 + 60_000;
    api.items.unshift(mkItem("followup", 50, -1, { sort: { createdMs: T0 + 60_000, activityMs: T0 + 60_000 } }));
    act(() => window.dispatchEvent(new CustomEvent(INTERACTIONS_CHANGED, { detail: { leadId: 1 } })));
    await settle(400);
    expect(ids(r)[0]).toBe("followup:50");
    const since = api.calls.find((u) => u.searchParams.has("since"))!;
    expect(Number(since.searchParams.get("since"))).toBe(T0 - DELTA_OVERLAP_MS);
    expect(since.searchParams.has("cursor") || since.searchParams.has("manifest") || since.searchParams.has("ids")).toBe(false);
    // the overlapping (already held) rows were merged, not duplicated
    expect(new Set(ids(r)).size).toBe(ids(r).length);
  });

  it("events for another lead are ignored; bursts are coalesced into one sync", async () => {
    seed(3);
    const r = mount();
    await settle();
    const before = api.calls.length;
    act(() => window.dispatchEvent(new CustomEvent(INTERACTIONS_CHANGED, { detail: { leadId: 999 } })));
    await settle(500);
    expect(api.calls.length).toBe(before);
    act(() => { for (let i = 0; i < 6; i++) window.dispatchEvent(new CustomEvent(INTERACTIONS_CHANGED, { detail: { leadId: 1 } })); });
    await settle(500);
    expect(api.calls.slice(before).filter((u) => u.searchParams.has("since"))).toHaveLength(1);
    expect(r.result.current.phase).toBe("ready");
  });

  it("works with no realtime at all: the poll refetches through the API", async () => {
    seed(3);
    const r = mount({ pollMs: 10_000 });
    await settle();
    api.now = T0 + 20_000;
    api.items.unshift(mkItem("followup", 60, -1, { sort: { createdMs: T0 + 20_000, activityMs: T0 + 20_000 } }));
    await settle(10_500);
    expect(ids(r)[0]).toBe("followup:60");
  });

  it("manifest mismatch: fetches ?ids= for the changed items and adopts the new token", async () => {
    seed(3);
    const r = mount();
    await settle();
    const stale = r.result.current.manifest;
    // an item inside the window is edited (new version) — only the manifest path can see it
    api.items[1] = { ...api.items[1], content: "edited", version: "edited-1" };
    act(() => r.result.current.refresh()); await settle(400);
    expect(r.result.current.items.find((i) => i.id === "followup:2")!.content).toBe("edited");
    expect(kinds()).toContain("manifest");
    expect(kinds()).toContain("ids");
    expect(r.result.current.manifest).not.toBe(stale);
    const idsCall = api.calls.find((u) => u.searchParams.has("ids"))!;
    expect(idsCall.searchParams.get("ids")).toBe("followup:2");
  });

  it("gone: a hard-deleted item inside the window is removed", async () => {
    seed(3);
    const r = mount();
    await settle();
    api.items = api.items.filter((i) => i.id !== "followup:2");
    act(() => r.result.current.refresh()); await settle(400);
    expect(ids(r)).not.toContain("followup:2");
  });

  it("gone from the ids response is applied", async () => {
    seed(3);
    const r = mount();
    await settle();
    // the item vanishes between the check and the fetch
    const orig = api.handler;
    let hit = false;
    vi.stubGlobal("fetch", vi.fn(async (i: RequestInfo | URL) => {
      const u = new URL(String(i), "http://localhost");
      if (u.searchParams.has("manifest") && !hit) { hit = true; const res = await orig(i); api.items = api.items.filter((x) => x.id !== "followup:3"); return res; }
      return orig(i);
    }));
    api.items[2] = { ...api.items[2], version: "bumped" };
    act(() => r.result.current.refresh()); await settle(400);
    expect(ids(r)).not.toContain("followup:3");
  });

  it("an unavailable source keeps its items and previous digest, and is reported", async () => {
    api.items = [mkItem("followup", 1, 1), mkItem("cp_feedback", "t1", 2), mkItem("followup", 2, 3)];
    const r = mount({ pageSize: 10 });
    await settle();
    expect(ids(r)).toContain("cp_feedback:t1");
    api.sources.cpFeedback = "unavailable";
    api.items.unshift(mkItem("followup", 9, 0));
    act(() => r.result.current.refresh()); await settle(400);
    expect(ids(r)).toContain("cp_feedback:t1");
    expect(ids(r)).toContain("followup:9");
    expect(r.result.current.unavailableSources).toEqual(["cpFeedback"]);
    // a reset while unavailable still keeps what is held
    api.forceReset = "window_too_large";
    act(() => r.result.current.refresh()); await settle(400);
    expect(ids(r)).toContain("cp_feedback:t1");
    // when the source returns, the indicator clears
    api.sources.cpFeedback = "available";
    act(() => r.result.current.refresh()); await settle(400);
    expect(r.result.current.unavailableSources).toEqual([]);
  });

  it("reset (window_too_large): reloads the first page without duplication", async () => {
    seed(8);
    const r = mount();
    await settle();
    act(() => r.result.current.loadMore()); await settle();
    expect(ids(r)).toHaveLength(6);
    api.forceReset = "window_too_large";
    api.items.unshift(mkItem("followup", 77, 0));
    act(() => r.result.current.refresh()); await settle(400);
    expect(ids(r)).toEqual(["followup:77", "followup:1", "followup:2"]); // back to one page
    expect(new Set(ids(r)).size).toBe(ids(r).length);
    expect(r.result.current.hasMore).toBe(true);
    expect(r.result.current.manifest).toBeTruthy();
  });

  it("too_many_changes on a delta also reloads", async () => {
    seed(5);
    const r = mount();
    await settle();
    api.forceReset = "too_many_changes";
    act(() => r.result.current.refresh()); await settle(400);
    expect(r.result.current.phase).toBe("ready");
    expect(kinds().filter((k) => k === "page").length).toBe(2);
  });

  it("a failed background sync keeps the timeline and flags it", async () => {
    seed(3);
    const r = mount();
    await settle();
    api.mode = "error";
    act(() => r.result.current.refresh()); await settle(400);
    expect(r.result.current.phase).toBe("ready");
    expect(ids(r)).toHaveLength(3);
    expect(r.result.current.syncError).toBe(true);
    api.mode = "ok";
    act(() => r.result.current.refresh()); await settle(400);
    expect(r.result.current.syncError).toBe(false);
  });
});

describe("useLeadInteractions — disabled, access lost, switching", () => {
  it("INTERACTIONS_DISABLED → disabled (the host shows its legacy UI)", async () => {
    api.mode = "disabled";
    const r = mount();
    await settle();
    expect(r.result.current.phase).toBe("disabled");
  });

  it("a route that does not exist at all (non-JSON 404) is treated as disabled", async () => {
    api.mode = "html404";
    const r = mount();
    await settle();
    expect(r.result.current.phase).toBe("disabled");
  });

  it("404 LEAD_NOT_FOUND on the first load → access_lost, never disabled", async () => {
    api.mode = "lost";
    const r = mount();
    await settle();
    expect(r.result.current.phase).toBe("access_lost");
  });

  it("access lost mid-session clears everything at once and stops polling", async () => {
    seed(5);
    const r = mount({ pollMs: 5_000 });
    await settle();
    expect(ids(r)).toHaveLength(3);
    api.mode = "lost";
    act(() => r.result.current.refresh()); await settle(400);
    expect(r.result.current.phase).toBe("access_lost");
    expect(r.result.current.items).toEqual([]);
    expect(r.result.current.reminders).toEqual([]);
    expect(r.result.current.manifest).toBeNull();
    const n = api.calls.length;
    await settle(30_000);
    expect(api.calls.length).toBe(n);
  });

  it("403 is access lost too; a 500 on the first load is an error with retry", async () => {
    api.mode = "forbidden";
    const a = mount();
    await settle();
    expect(a.result.current.phase).toBe("access_lost");
    api.mode = "error";
    const b = mount();
    await settle();
    expect(b.result.current.phase).toBe("error");
    api.mode = "ok"; seed(2);
    act(() => b.result.current.retry()); await settle();
    expect(b.result.current.phase).toBe("ready");
  });

  it("switching leads clears the old items in the same render and asks for the new lead only", async () => {
    seed(3);
    const r = mount({ leadId: 1 });
    await settle();
    expect(ids(r)).toHaveLength(3);
    api.leadId = "2";
    api.items = [mkItem("followup", 900, 1)];
    r.rerender({ leadId: 2, pageSize: 3, pollMs: 0 });
    // before any network answer: nothing of lead 1 is shown
    expect(r.result.current.items).toEqual([]);
    expect(r.result.current.phase).toBe("loading");
    await settle();
    expect(ids(r)).toEqual(["followup:900"]);
    expect(api.calls.filter((u) => u.pathname.includes("/leads/2/")).length).toBeGreaterThan(0);
    // a late answer for lead 1 cannot reappear
    expect(api.calls.at(-1)!.pathname).toContain("/leads/2/");
  });

  it("an in-flight answer for the previous lead is dropped", async () => {
    seed(3);
    let release: (() => void) | null = null;
    const orig = api.handler;
    vi.stubGlobal("fetch", vi.fn((i: RequestInfo | URL) => {
      const u = new URL(String(i), "http://localhost");
      if (u.pathname.includes("/leads/1/")) return new Promise<Response>((res) => { release = () => res(new Response(JSON.stringify({ success: true, items: [mkItem("followup", 1, 1)], reminders: [], sources: {}, sync: { version: String(T0), manifest: null, reset: false }, nextCursor: null }), { status: 200 })); });
      return orig(i);
    }));
    const r = mount({ leadId: 1 });
    api.leadId = "2"; api.items = [mkItem("followup", 900, 1)];
    r.rerender({ leadId: 2, pageSize: 3, pollMs: 0 });
    await settle();
    act(() => release?.());
    await settle();
    expect(ids(r)).toEqual(["followup:900"]);
  });

  it("composite ids only: a malformed id in a response is ignored", async () => {
    api.items = [mkItem("followup", 1, 1), { ...mkItem("followup", 2, 2), id: "12" }];
    const r = mount({ pageSize: 10 });
    await settle();
    expect(ids(r)).toEqual(["followup:1"]);
    expect(compositeId("followup", 1)).toBe("followup:1");
  });
});

describe("useLeadInteractions — cross-page duplicates", () => {
  const note = (over = {}) => mkItem("followup", 11, 5, { meta: { duplicateOf: "site_visit_report:7" }, ...over });
  const report = (over = {}) => mkItem("site_visit_report", 7, 5, over);

  it("1. same page: the announcing note is hidden, the report kept", async () => {
    api.items = [note(), report()];
    const r = mount({ pageSize: 10 });
    await settle();
    expect(ids(r)).toEqual(["site_visit_report:7"]);
  });

  it("2. announcement on page 1, report on page 2: shown until the report arrives, then hidden", async () => {
    api.items = [note(), mkItem("followup", 3, 6), mkItem("followup", 4, 7), report({ sort: { createdMs: T0 - 20 * 60_000, activityMs: T0 - 20 * 60_000 }, createdAt: new Date(T0 - 20 * 60_000).toISOString() })];
    const r = mount({ pageSize: 2 });
    await settle();
    expect(ids(r)).toContain("followup:11"); // the report is not loaded yet: nothing is hidden for a card the viewer lacks
    act(() => r.result.current.loadMore()); await settle();
    expect(ids(r)).toContain("site_visit_report:7");
    expect(ids(r)).not.toContain("followup:11");
  });

  it("3. report on page 1, announcement on page 2: the note is hidden as soon as it arrives", async () => {
    api.items = [report({ sort: { createdMs: T0, activityMs: T0 }, createdAt: new Date(T0).toISOString() }), mkItem("followup", 3, 1), mkItem("followup", 4, 2), note({ sort: { createdMs: T0 - 30 * 60_000, activityMs: T0 - 30 * 60_000 } })];
    const r = mount({ pageSize: 2 });
    await settle();
    act(() => r.result.current.loadMore()); await settle();
    expect(ids(r)).toContain("site_visit_report:7");
    expect(ids(r)).not.toContain("followup:11");
    expect(r.result.current.allItems.has("followup:11")).toBe(true); // held, only not displayed
  });

  it("4. a later manifest update changes the relationship: report removed → the note is visible again", async () => {
    api.items = [note(), report(), mkItem("followup", 3, 9)];
    const r = mount({ pageSize: 10 });
    await settle();
    expect(ids(r)).not.toContain("followup:11");
    api.items = api.items.filter((i) => i.id !== "site_visit_report:7"); // un-submitted / removed
    act(() => r.result.current.refresh()); await settle(400);
    expect(ids(r)).toContain("followup:11");
  });

  it("4b. a refetched note without duplicateOf is shown even though the report is still there", async () => {
    api.items = [note(), report()];
    const r = mount({ pageSize: 10 });
    await settle();
    expect(ids(r)).not.toContain("followup:11");
    api.items = [note({ meta: {}, version: "no-longer-paired" }), report()];
    act(() => r.result.current.refresh()); await settle(400);
    expect(ids(r)).toContain("followup:11");
  });

  it("4c. the report may live inside a CP Feedback thread (meta.reportId)", async () => {
    api.items = [note(), mkItem("cp_feedback", "thr", 5, { meta: { reportId: 7, replies: [] } })];
    const r = mount({ pageSize: 10 });
    await settle();
    expect(ids(r)).toEqual(["cp_feedback:thr"]);
  });

  it("5. an ordinary note that resembles an announcement is never hidden", async () => {
    api.items = [
      mkItem("followup", 21, 5, { title: "Site Visit & Customer Insights submitted", content: "🏢 Site Visit & Customer Insights submitted: Tower A" }), // no server relation
      report(),
      mkItem("followup", 22, 6, { meta: { duplicateOf: "not-a-composite-id" } }),
      mkItem("followup", 23, 7, { meta: { duplicateOf: "followup:23" } }), // self reference
    ];
    const r = mount({ pageSize: 10 });
    await settle();
    expect(ids(r)).toEqual(expect.arrayContaining(["followup:21", "followup:22", "followup:23", "site_visit_report:7"]));
  });
});

describe("useInteractionsEnabled — the API is the only source of truth", () => {
  const probe = () => renderHook(() => useInteractionsEnabled(true));
  beforeEach(() => { __resetInteractionsProbe(); vi.useRealTimers(); });

  it("INTERACTIONS_DISABLED → false, and no lead is named", async () => {
    api.mode = "disabled";
    const r = probe();
    await waitFor(() => expect(r.result.current).toBe(false));
    expect(api.calls[0].pathname).toBe("/api/leads/0/interactions");
  });
  it("the real endpoint's answer to an invalid lead id (404 LEAD_NOT_FOUND) → true", async () => {
    const r = probe();
    await waitFor(() => expect(r.result.current).toBe(true));
  });
  it("an unexpected 200 or a network failure is never taken as 'on'", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ success: true, data: {} }), { status: 200 })));
    const a = probe();
    await waitFor(() => expect(a.result.current).toBe(false));
    __resetInteractionsProbe();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const b = probe();
    await new Promise((res) => setTimeout(res, 20));
    expect(b.result.current).toBeNull();
  });
  it("is asked once, then remembered", async () => {
    const a = probe(); await waitFor(() => expect(a.result.current).toBe(true));
    const before = api.calls.length;
    const b = probe(); expect(b.result.current).toBe(true);
    expect(api.calls.length).toBe(before);
  });
});
