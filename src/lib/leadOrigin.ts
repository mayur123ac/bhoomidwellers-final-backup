// lib/leadOrigin.ts — "did this lead come through a Channel Partner, and who is its Sourcing Manager?"
//
// ONE definition, used by the interactions API (to tell the composer what to offer) and by
// the CP Feedback write path (to refuse a send the UI should not have offered).
//
// Origin. The authoritative signals already in the schema, nothing new:
//   • walkin_enquiries.source is a CP source value ("Channel Partner" from the receptionist
//     form, "CP" from the bulk importer) — the same test cp-enquiries, commission attribution
//     and Sourcing Manager assignment use (cpCommissionEngine.isChannelPartnerSource), and
//   • walkin_enquiries.channel_partner_id is set. That column is written only at intake and
//     import, and only for CP sources; the lead update route never changes it.
// A lead with only a partner link and a non-CP source (or the reverse) is "generic": it is
// never silently promoted to CP. A directly assigned Sourcing Manager proves nothing.
//
// Destination. The effective Sourcing Manager is COALESCE(lead-level, partner-level)
// (sourcingOwnership.ts), and is a destination only if that user exists in the SAME
// organization, is active and has the Sourcing Manager role.

import { query } from "./db";
import { isChannelPartnerSource } from "./cpCommissionEngine";
import { cpJoinSql, effectiveSmSql } from "./sourcingOwnership";

export type LeadOrigin = "cp" | "generic";

export interface LeadDestination {
  origin: LeadOrigin;
  /** The active effective Sourcing Manager, or null when there is none to send to. */
  sourcingManager: { id: number; name: string } | null;
  /** Why `sourcingManager` is null on a CP lead, for a clear message. */
  noManagerReason: "unassigned" | "inactive" | null;
}

export function leadOriginOf(source: string | null | undefined, channelPartnerId: unknown): LeadOrigin {
  const linked = channelPartnerId !== null && channelPartnerId !== undefined && channelPartnerId !== "";
  return linked && isChannelPartnerSource(source) ? "cp" : "generic";
}

export interface DestinationRow {
  source: string | null; channel_partner_id: number | null;
  /** COALESCE(lead-level, partner-level) assignment, before any activity check. */
  effective_id: number | null;
  /** The effective manager's user row IF active, same organization and a Sourcing Manager. */
  sm_id: number | null; sm_name: string | null;
}

/** The SQL that yields a DestinationRow's manager columns (join alias `sm`, lead `w`, partner `cp`). */
export const DESTINATION_SM_JOIN_SQL = `LEFT JOIN users sm
              ON sm.id = ${effectiveSmSql("w", "cp")}
             AND sm.organization_id = w.organization_id
             AND sm.is_active = true
             AND lower(replace(sm.role, '_', ' ')) = 'sourcing manager'`;

export function destinationFromRow(r: DestinationRow): LeadDestination {
  const origin = leadOriginOf(r.source, r.channel_partner_id);
  if (origin !== "cp") return { origin, sourcingManager: null, noManagerReason: null };
  if (r.sm_id !== null && r.sm_id !== undefined) {
    return { origin, sourcingManager: { id: Number(r.sm_id), name: r.sm_name ?? "Sourcing Manager" }, noManagerReason: null };
  }
  return { origin, sourcingManager: null, noManagerReason: r.effective_id === null || r.effective_id === undefined ? "unassigned" : "inactive" };
}

/** Server-side lookup, organization-scoped. null when the lead is not in this organization. */
export async function resolveLeadDestination(orgId: string, leadId: number): Promise<LeadDestination | null> {
  const rows = await query<DestinationRow>(
    `SELECT w.source, w.channel_partner_id,
            ${effectiveSmSql("w", "cp")} AS effective_id,
            sm.id AS sm_id, sm.name AS sm_name
       FROM walkin_enquiries w
       ${cpJoinSql("w", "cp")}
       ${DESTINATION_SM_JOIN_SQL}
      WHERE w.id = $1 AND w.organization_id = $2`,
    [leadId, orgId],
  );
  return rows[0] ? destinationFromRow(rows[0]) : null;
}
