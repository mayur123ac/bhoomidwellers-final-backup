import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { useCpFeedbackUnread, CP_FEEDBACK_CHANGED } from "./useCpFeedback";

const counts = (total: number) => ({ total, byCp: {}, byLead: {} });
const reply = (total: number) => new Response(JSON.stringify({ success: true, data: counts(total) }), { status: 200 });

let calls: Array<(r: Response) => void>;
beforeEach(() => {
  calls = [];
  // Every request waits until the test answers it, so ordering is under the test's control.
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((res) => { calls.push(res); })));
});
afterEach(() => vi.unstubAllGlobals());

describe("useCpFeedbackUnread", () => {
  it("shows the server's number", async () => {
    const r = renderHook(() => useCpFeedbackUnread(true));
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0](reply(3));
    await waitFor(() => expect(r.result.current.total).toBe(3));
  });

  it("a slow poll cannot overwrite the newer count that follows a mark-read", async () => {
    const r = renderHook(() => useCpFeedbackUnread(true));
    await waitFor(() => expect(calls).toHaveLength(1));
    // the poll is still in flight when the timeline announces a confirmed mark-read
    act(() => { window.dispatchEvent(new Event(CP_FEEDBACK_CHANGED)); });
    expect(calls).toHaveLength(1);               // not a second concurrent request
    calls[0](reply(3));                          // the OLD answer arrives…
    await waitFor(() => expect(calls).toHaveLength(2)); // …and exactly one trailing read follows
    calls[1](reply(1));                          // the confirmed count
    await waitFor(() => expect(r.result.current.total).toBe(1));
    expect(calls).toHaveLength(2);
  });

  it("a burst of duplicate change signals collapses into one trailing read", async () => {
    const r = renderHook(() => useCpFeedbackUnread(true));
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => { for (let i = 0; i < 8; i++) window.dispatchEvent(new Event(CP_FEEDBACK_CHANGED)); });
    calls[0](reply(2));
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1](reply(2));
    await waitFor(() => expect(r.result.current.total).toBe(2));
    expect(calls).toHaveLength(2);
  });

  it("never counts locally: a failed read keeps the last confirmed value", async () => {
    const r = renderHook(() => useCpFeedbackUnread(true));
    await waitFor(() => expect(calls).toHaveLength(1));
    calls[0](reply(4));
    await waitFor(() => expect(r.result.current.total).toBe(4));
    act(() => { window.dispatchEvent(new Event(CP_FEEDBACK_CHANGED)); });
    await waitFor(() => expect(calls).toHaveLength(2));
    calls[1](new Response(JSON.stringify({ success: false }), { status: 500 }));
    await new Promise((res) => setTimeout(res, 20));
    expect(r.result.current.total).toBe(4);
  });

  it("is inert for a role outside the feature", async () => {
    const r = renderHook(() => useCpFeedbackUnread(false));
    expect(r.result.current.total).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
