// @vitest-environment jsdom
//
// Reminder popup authorization on the client (0a-1A, finding F1).
//
// The server now sends reminder events to the assignee's private channel only.
// This is the second line of defence: whatever event reaches the browser, a
// reminder that is not assigned to the signed-in user never raises the popup, and
// the due event is wired to the USER channel, not the organization channel.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, cleanup } from "@testing-library/react";

const cap = vi.hoisted(() => ({
  org: null as null | { organizationId?: string | null; events: Record<string, (p: Record<string, unknown>) => void> },
  user: null as null | { organizationId?: string | null; userId?: number | string | null; events: Record<string, (p: Record<string, unknown>) => void> },
}));

vi.mock("./supabase/useRealtimeOrg", () => ({ useRealtimeOrg: (o: typeof cap.org) => { cap.org = o; } }));
vi.mock("./supabase/useRealtimeUser", () => ({ useRealtimeUser: (o: typeof cap.user) => { cap.user = o; } }));

import { useFollowUpEvents } from "./followUpSync";

const ORG = "00000000-0000-4000-8000-0000000000a1";
const reminderFor = (assignedUserId: number) => ({
  id: 1, leadId: 11, assignedUserId, createdByName: "x", reminderType: "follow_up", note: null,
  remindAt: "2026-12-10T05:00:00.000Z", status: "notified", notifiedAt: null, completedAt: null,
  cancelledAt: null, createdAt: "2026-12-09T05:00:00.000Z",
});

function mount(onDue: (r: unknown) => void) {
  return renderHook(() => useFollowUpEvents(() => {}, undefined, undefined, onDue as never));
}

beforeEach(() => {
  cap.org = null; cap.user = null;
  localStorage.setItem("crm_user", JSON.stringify({ _id: "42", org: ORG, role: "sales manager" }));
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe("reminder events on the client", () => {
  it("are subscribed on the user channel, and no longer on the organization channel", () => {
    mount(vi.fn());
    expect(cap.user?.organizationId).toBe(ORG);
    expect(Number(cap.user?.userId)).toBe(42);
    expect(Object.keys(cap.user!.events).sort()).toEqual(["reminder.created", "reminder.due", "reminder.updated"]);
    expect(Object.keys(cap.org!.events).filter((e) => e.startsWith("reminder."))).toEqual([]);
  });

  it("raise the popup for a reminder assigned to the signed-in user", () => {
    const onDue = vi.fn();
    mount(onDue);
    cap.user!.events["reminder.due"]({ reminder: reminderFor(42) });
    expect(onDue).toHaveBeenCalledTimes(1);
  });

  it("never raise it for a reminder assigned to someone else", () => {
    const onDue = vi.fn();
    mount(onDue);
    cap.user!.events["reminder.due"]({ reminder: reminderFor(43) });
    expect(onDue).not.toHaveBeenCalled();
  });

  it("never raise it when the signed-in user cannot be identified", () => {
    localStorage.setItem("crm_user", JSON.stringify({ org: ORG }));
    const onDue = vi.fn();
    mount(onDue);
    cap.user!.events["reminder.due"]({ reminder: reminderFor(42) });
    expect(onDue).not.toHaveBeenCalled();
  });

  it("ignore a malformed payload", () => {
    const onDue = vi.fn();
    mount(onDue);
    cap.user!.events["reminder.due"]({});
    expect(onDue).not.toHaveBeenCalled();
  });
});
