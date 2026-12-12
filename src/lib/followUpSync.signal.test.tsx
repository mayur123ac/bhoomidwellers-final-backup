// @vitest-environment jsdom
//
// followup.created is an invalidation signal (0a-1B). The browser must never render
// what the organization-wide event carries; it refetches through the authenticated
// API and shows only what the server returns.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, cleanup } from "@testing-library/react";

const cap = vi.hoisted(() => ({
  org: null as null | { events: Record<string, (p: Record<string, unknown>) => void> },
}));
vi.mock("./supabase/useRealtimeOrg", () => ({ useRealtimeOrg: (o: typeof cap.org) => { cap.org = o; } }));
vi.mock("./supabase/useRealtimeUser", () => ({ useRealtimeUser: () => {} }));

import { useFollowUpEvents } from "./followUpSync";

const ORG = "00000000-0000-4000-8000-0000000000a1";
const row = (id: string, leadId = "11", message = "server copy") => ({ _id: id, leadId, message, followUpType: "note" });
const fetchMock = vi.fn();
const settle = () => vi.advanceTimersByTimeAsync(300);

function mount(onNew: (f: any) => void, onFallback?: () => void) {
  return renderHook(() => useFollowUpEvents(onNew, undefined, onFallback));
}

beforeEach(() => {
  vi.useFakeTimers();
  cap.org = null;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem("crm_user", JSON.stringify({ _id: "42", org: ORG, role: "sales manager" }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); });

describe("followup.created on the client", () => {
  it("refetches the lead and delivers the SERVER's row, never the event's content", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [row("7", "11", "server copy"), row("8")] }) });
    const onNew = vi.fn();
    mount(onNew);
    cap.org!.events["followup.created"]({
      followUpId: "7", leadId: "11",
      // a hostile or legacy payload: none of this may reach the UI
      followUp: { _id: "7", leadId: "11", message: "EVENT COPY 9876543210", phone_number: "9876543210" },
    });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/followups?lead_id=11");
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onNew.mock.calls[0][0].message).toBe("server copy");
    expect(JSON.stringify(onNew.mock.calls)).not.toContain("EVENT COPY");
  });

  it("keeps clientMessageId so the sender's optimistic bubble reconciles", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [row("7")] }) });
    const onNew = vi.fn();
    mount(onNew);
    cap.org!.events["followup.created"]({ followUpId: "7", leadId: "11", clientMessageId: "cm-1" });
    await settle();
    expect(onNew.mock.calls[0][0]).toMatchObject({ _id: "7", clientMessageId: "cm-1" });
  });

  it("shows nothing when the server refuses the lead (not authorized: 403 or 404)", async () => {
    for (const status of [403, 404]) {
      fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({ success: false }) });
      const onNew = vi.fn();
      const { unmount } = mount(onNew);
      cap.org!.events["followup.created"]({ followUpId: "7", leadId: "11" });
      await settle();
      expect(onNew).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("shows nothing when the record is absent from the authorized response (e.g. an internal message not addressed to this user)", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [row("1"), row("2")] }) });
    const onNew = vi.fn();
    mount(onNew);
    cap.org!.events["followup.created"]({ followUpId: "99", leadId: "11" });
    await settle();
    expect(onNew).not.toHaveBeenCalled();
  });

  it("coalesces signals for one lead into a single fetch", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [row("1"), row("2")] }) });
    const onNew = vi.fn();
    mount(onNew);
    cap.org!.events["followup.created"]({ followUpId: "1", leadId: "11" });
    cap.org!.events["followup.created"]({ followUpId: "2", leadId: "11" });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onNew).toHaveBeenCalledTimes(2);
  });

  it("a malformed signal falls back to the full sync instead of guessing", async () => {
    const onFallback = vi.fn();
    mount(vi.fn(), onFallback);
    cap.org!.events["followup.created"]({});
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a network failure is harmless", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    const onNew = vi.fn();
    mount(onNew);
    cap.org!.events["followup.created"]({ followUpId: "7", leadId: "11" });
    await settle();
    expect(onNew).not.toHaveBeenCalled();
  });
});
