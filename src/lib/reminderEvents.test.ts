// @vitest-environment node
//
// Reminder events (0a-1A, findings S5 and F1): they go to the assignee's private
// channel only, and no customer phone number is ever on the wire.
import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  broadcastToOrg: vi.fn(async (..._a: unknown[]) => undefined),
  broadcastToUser: vi.fn(async (..._a: unknown[]) => undefined),
}));

vi.mock("@/lib/supabase/broadcast", () => ({
  broadcastToOrg: m.broadcastToOrg,
  broadcastToUser: m.broadcastToUser,
}));
vi.mock("./supabase/broadcast", () => ({
  broadcastToOrg: m.broadcastToOrg,
  broadcastToUser: m.broadcastToUser,
}));

import {
  broadcastReminderCreated, broadcastReminderDue, broadcastReminderUpdated,
  toWirePayload, type ReminderPayload,
} from "./reminderEvents";

const ORG = "00000000-0000-4000-8000-0000000000a1";
const PHONE = "9000000001";

const reminder = (over: Partial<ReminderPayload> = {}): ReminderPayload => ({
  id: 5, leadId: 11, leadName: "Test Lead", leadPhone: PHONE,
  assignedUserId: 42, assignedUserName: "Assignee", createdByName: "Creator",
  reminderType: "follow_up", note: "call back", remindAt: "2026-12-10T05:00:00.000Z",
  status: "pending", notifiedAt: null, completedAt: null, cancelledAt: null,
  createdAt: "2026-12-09T05:00:00.000Z", ...over,
});

beforeEach(() => { m.broadcastToOrg.mockClear(); m.broadcastToUser.mockClear(); });

describe("reminder broadcasts", () => {
  it.each([
    ["reminder.created", broadcastReminderCreated],
    ["reminder.due", broadcastReminderDue],
    ["reminder.updated", broadcastReminderUpdated],
  ] as const)("%s goes to the assignee's channel only", (event, fn) => {
    fn(ORG, reminder());
    expect(m.broadcastToOrg).not.toHaveBeenCalled();
    expect(m.broadcastToUser).toHaveBeenCalledTimes(1);
    const [org, userId, name] = m.broadcastToUser.mock.calls[0];
    expect(org).toBe(ORG);
    expect(userId).toBe(42);
    expect(name).toBe(event);
  });

  it("carries no customer phone number anywhere in the payload", () => {
    broadcastReminderDue(ORG, reminder());
    const payload = m.broadcastToUser.mock.calls[0][3] as { reminder: Record<string, unknown> };
    expect(Object.keys(payload.reminder)).not.toContain("leadPhone");
    expect(JSON.stringify(payload)).not.toContain(PHONE);
  });

  it("keeps every other field the popup and the lists read", () => {
    broadcastReminderDue(ORG, reminder());
    const sent = (m.broadcastToUser.mock.calls[0][3] as { reminder: Record<string, unknown> }).reminder;
    const { leadPhone: _p, ...rest } = reminder();
    expect(sent).toEqual(rest);
  });

  it("with no assignee there is no audience: nothing is sent, and never to the organization", () => {
    broadcastReminderDue(ORG, reminder({ assignedUserId: undefined as unknown as number }));
    expect(m.broadcastToUser).not.toHaveBeenCalled();
    expect(m.broadcastToOrg).not.toHaveBeenCalled();
  });

  it("toWirePayload does not mutate its input", () => {
    const r = reminder();
    toWirePayload(r);
    expect(r.leadPhone).toBe(PHONE);
  });
});
