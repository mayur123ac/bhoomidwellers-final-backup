// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, cleanup } from "@testing-library/react";

const cap = vi.hoisted(() => ({ events: {} as Record<string, (p: Record<string, unknown>) => void> }));
vi.mock("./supabase/useRealtimeOrg", () => ({ useRealtimeOrg: (o: { events: typeof cap.events }) => { cap.events = o.events; } }));

import { useLostLeadEvents } from "./lostLeadSync";

beforeEach(() => { vi.useFakeTimers(); localStorage.setItem("crm_user", JSON.stringify({ _id: 1, org: "o" })); });
afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });

describe("lead.lost_updated is a signal, not data", () => {
  it("never applies the event's lead row; it resyncs through the authenticated list", async () => {
    const onUpdate = vi.fn();
    const onResync = vi.fn();
    renderHook(() => useLostLeadEvents(onUpdate, onResync));
    await vi.advanceTimersByTimeAsync(2100); // the one-time mount sync
    onResync.mockClear();
    cap.events["lead.lost_updated"]({ lead: { id: 5, name: "Someone Else's Lead", phone: "9876543210" } });
    cap.events["lead.lost_updated"]({ lead: { id: 6 } });
    await vi.advanceTimersByTimeAsync(600);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onResync).toHaveBeenCalledTimes(1); // coalesced
  });
});
