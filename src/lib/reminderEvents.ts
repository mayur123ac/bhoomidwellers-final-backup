// reminderEvents.ts — SSE event types and broadcast for lead reminders.
//
// Reuses the existing followUpEvents infrastructure for delivery (same SSE
// stream, same subscriber registry). Reminder events are broadcast through
// broadcastFollowUp() so that connected clients receive them without needing
// a second EventSource connection.
//
// This module defines the event shapes and provides typed broadcast helpers.
// The actual subscriber registry lives in followUpEvents.ts.

import { broadcastFollowUp } from "./followUpEvents";
import { broadcastToUser } from "./supabase/broadcast";

// ── Event payloads ──────────────────────────────────────────────────────────

export interface ReminderPayload {
  id: number;
  leadId: number;
  leadName?: string;
  leadPhone?: string;
  assignedUserId: number;
  assignedUserName?: string;
  createdByName: string;
  reminderType: string;
  note: string | null;
  remindAt: string;
  status: string;
  notifiedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
}

// ── Typed broadcast helpers ─────────────────────────────────────────────────
//
// Reminder events go to ONE person: the user the reminder is assigned to, on
// their private channel (org:<org>:user:<id>). They used to go to the whole
// organization's channel, with the customer's phone number in the payload, so
// every signed-in employee's browser received every reminder — including the ones
// on leads they have no access to — and raised the due popup for them (plan
// findings S5 and F1).
//
// The wire payload carries no phone number. A client that needs to display one
// reads it from GET /api/reminders, which applies the organization's
// phone-resolution policy.

/** The reminder as it goes on the wire: the same fields, minus the customer's phone. */
export type ReminderWirePayload = Omit<ReminderPayload, "leadPhone">;

/** Strip everything a broadcast must not carry. Allow-list by omission of one key. */
export function toWirePayload(reminder: ReminderPayload): ReminderWirePayload {
  const { leadPhone: _omitted, ...wire } = reminder;
  return wire;
}

function toAssignee(
  organizationId: string,
  reminder: ReminderPayload,
  event: "reminder.created" | "reminder.due" | "reminder.updated",
) {
  // No assignee, no audience: never fall back to the org channel.
  if (reminder.assignedUserId == null) return;
  broadcastToUser(organizationId, reminder.assignedUserId, event, {
    reminder: toWirePayload(reminder),
  });
}

export function broadcastReminderCreated(organizationId: string, reminder: ReminderPayload) {
  broadcastFollowUp(organizationId, {
    type: "reminder:created",
    reminder: toWirePayload(reminder),
  } as any);
  toAssignee(organizationId, reminder, "reminder.created");
}

export function broadcastReminderDue(organizationId: string, reminder: ReminderPayload) {
  broadcastFollowUp(organizationId, {
    type: "reminder:due",
    reminder: toWirePayload(reminder),
  } as any);
  toAssignee(organizationId, reminder, "reminder.due");
}

export function broadcastReminderUpdated(organizationId: string, reminder: ReminderPayload) {
  broadcastFollowUp(organizationId, {
    type: "reminder:updated",
    reminder: toWirePayload(reminder),
  } as any);
  toAssignee(organizationId, reminder, "reminder.updated");
}

// ── Notification dispatch interface ─────────────────────────────────────────
//
// Clean hook point for Phase 2 (Web Push) and Phase 2B (FCM). Each channel
// registers a handler here. The reminder processor calls dispatchReminder()
// once per due reminder; every registered channel receives it.
//
// Phase 1: only SSE (broadcastReminderDue) is registered.
// Phase 2: add webPushHandler, fcmHandler, etc.

export type ReminderDispatchHandler = (
  organizationId: string,
  reminder: ReminderPayload,
) => Promise<void>;

const dispatchHandlers: ReminderDispatchHandler[] = [];

/**
 * Register a notification channel for reminder delivery.
 * Called at module init by each channel (Web Push, FCM, etc.).
 */
export function registerReminderChannel(handler: ReminderDispatchHandler) {
  dispatchHandlers.push(handler);
}

/**
 * Dispatch a due reminder to all registered notification channels.
 * Called by the cron processor after marking a reminder as notified.
 *
 * SSE is always dispatched directly (not through this interface) because
 * it is synchronous and in-process. This interface is for async external
 * channels that may fail independently.
 */
export async function dispatchToExternalChannels(
  organizationId: string,
  reminder: ReminderPayload,
): Promise<{ channel: string; error: string }[]> {
  const errors: { channel: string; error: string }[] = [];
  for (const handler of dispatchHandlers) {
    try {
      await handler(organizationId, reminder);
    } catch (err: any) {
      errors.push({ channel: handler.name || "unknown", error: err.message });
    }
  }
  return errors;
}
