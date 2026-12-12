// lib/interactions/reminderSource.ts — the ACTIVE reminders of a lead.
//
// Reminders are not paginated timeline items: they are a small "what is due next"
// set returned whole on every request, so a reschedule, completion or cancel is
// reconciled by one digest over the full set. Active = pending or notified and not
// soft-deleted; a completed, cancelled or deleted reminder simply leaves the set.
//
//   admin / site head     every active reminder on the lead (as GET /api/reminders)
//   receptionist / sales  their own reminders on the lead (as GET /api/reminders)
//   sourcing manager      date and type only — no note, no assignee, no author

import { query } from "../db";
import { compositeId, type InteractionReminder, type ViewerCtx } from "./types";
import { epochMs, isoOrNull, toMs } from "./common";

export interface ReminderRow {
  id: number;
  reminder_type: string;
  status: string;
  remind_ms: number;
  updated_ms: number;
  note: string | null;
  assigned_user_id: number | null;
  assigned_user_name: string | null;
  created_by_name: string | null;
  created_ms: number;
}

export const reminderVersion = (r: { status: string; remind_ms: number; updated_ms: number }) =>
  `${r.updated_ms}:${r.status}:${r.remind_ms}`;

export async function loadActiveReminders(ctx: ViewerCtx): Promise<InteractionReminder[]> {
  const values: unknown[] = [ctx.orgId, ctx.leadId];
  let own = "";
  if (ctx.role !== "admin" && ctx.role !== "site head" && ctx.role !== "sourcing manager") {
    values.push(ctx.userId);
    own = ` AND r.assigned_user_id = $3`;
  }
  const rows = await query(
    `SELECT r.id, r.reminder_type, r.status, r.note, r.assigned_user_id, r.created_by_name,
            ${epochMs("r.remind_at")} AS remind_ms, ${epochMs("r.updated_at")} AS updated_ms,
            ${epochMs("r.created_at")} AS created_ms, u.name AS assigned_user_name
       FROM lead_reminders r
       LEFT JOIN users u ON u.id = r.assigned_user_id AND u.organization_id = r.organization_id
      WHERE r.organization_id = $1 AND r.lead_id = $2
        AND r.status IN ('pending', 'notified') AND r.deleted_at IS NULL${own}
      ORDER BY r.remind_at ASC, r.id ASC
      LIMIT 200`,
    values,
  );
  const sm = ctx.role === "sourcing manager";
  return rows.map((r): InteractionReminder => {
    const remindMs = toMs(r.remind_ms);
    const base: InteractionReminder = {
      id: compositeId("reminder", r.id),
      source: "reminder",
      sourceId: String(r.id),
      leadId: ctx.leadId,
      reminderType: r.reminder_type,
      remindAt: isoOrNull(remindMs),
      status: r.status,
      version: reminderVersion({ status: r.status, remind_ms: remindMs, updated_ms: toMs(r.updated_ms) }),
    };
    if (sm) return base;
    return {
      ...base,
      note: r.note ?? null,
      assignedUser: { id: r.assigned_user_id ?? null, name: r.assigned_user_name ?? null },
      createdByName: r.created_by_name ?? null,
      createdAt: isoOrNull(toMs(r.created_ms)),
    };
  });
}
