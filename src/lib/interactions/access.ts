// lib/interactions/access.ts — "may this session read the interactions of this lead?"
//
// Runs once, before any source is read. It adds no rule of its own: it composes
//   crmRoles.requireCrmSession  (six roles, org context)
//   leadAuth.canEditLead        (Sales Manager)
//   sourcingOwnership           (Sourcing Manager: effective owner)
// and answers 404 for "missing", "other tenant" and "not yours" alike.
//
//   admin, site head   → any lead of the organization
//   receptionist       → org-wide read, as GET /api/followups today (D12 unapproved: not widened)
//   sales manager      → canEditLead
//   sourcing manager   → effective Sourcing Manager of the lead
//   hr / other roles   → 403 (central gate)

import { NextResponse } from "next/server";
import { query } from "../db";
import { getOrganizationId } from "../tenantContext";
import { requireCrmSession, type CrmRole } from "../crmRoles";
import { canEditLead } from "../leadAuth";
import { cpJoinSql, effectiveSmSql } from "../sourcingOwnership";
import { DESTINATION_SM_JOIN_SQL, destinationFromRow, type LeadOrigin } from "../leadOrigin";
import { isEffectiveSourcingOwner } from "../sourcingOwnership";
import { parseId } from "../leadWriteAccess";
import type { ViewerCtx } from "./types";

export const INTERACTION_ROLES: readonly CrmRole[] = [
  "admin",
  "site head",
  "receptionist",
  "sales manager",
  "sourcing manager",
];

export interface LeadHeader {
  id: number;
  leadNumber: string;
  name: string | null;
  /**
   * What the composer may offer, derived here from the stored lead — never from the client:
   * "cp" only for a lead that really came through a Channel Partner (lib/leadOrigin.ts).
   * Not sent to a Sourcing Manager, who has no composer.
   */
  leadOrigin?: LeadOrigin;
  /** The active effective Sourcing Manager of a CP lead (null: none to send to). Staff only. */
  sourcingManager?: { id: number; name: string } | null;
  noManagerReason?: "unassigned" | "inactive" | null;
}

export type InteractionAccess =
  | { ok: true; ctx: ViewerCtx; lead: LeadHeader }
  | { ok: false; response: NextResponse };

const notFound = (): InteractionAccess => ({
  ok: false,
  response: NextResponse.json({ success: false, message: "Lead not found", code: "LEAD_NOT_FOUND" }, { status: 404, headers: { "Cache-Control": "no-store" } }),
});

export async function resolveInteractionAccess(leadIdRaw: unknown): Promise<InteractionAccess> {
  const gate = await requireCrmSession(INTERACTION_ROLES);
  if (!gate.ok) return gate;
  const leadId = parseId(leadIdRaw);
  if (leadId === null) {
    return {
      ok: false,
      response: NextResponse.json({ success: false, message: "Invalid lead id." }, { status: 400 }),
    };
  }
  if (gate.userId === null) return notFound();
  const orgId = await getOrganizationId();

  const rows = await query<{
    id: number; sr_no: string | number | null; name: string | null;
    assigned_to_user_id: number | null; assigned_receptionist_user_id: number | null;
    overseeing_site_head_user_id: number | null;
    assigned_to: string | null; assigned_receptionist: string | null; overseeing_site_head: string | null;
    sourcing_manager_id: number | null; cp_sm_id: number | null;
    source: string | null; channel_partner_id: number | null;
    effective_id: number | null; sm_id: number | null; sm_name: string | null;
  }>(
    `SELECT w.id, w.sr_no, w.name,
            w.assigned_to_user_id, w.assigned_receptionist_user_id, w.overseeing_site_head_user_id,
            w.assigned_to, w.assigned_receptionist, w.overseeing_site_head,
            w.sourcing_manager_id, cp.assigned_sourcing_manager_id AS cp_sm_id,
            w.source, w.channel_partner_id, ${effectiveSmSql("w", "cp")} AS effective_id,
            sm.id AS sm_id, sm.name AS sm_name
       FROM walkin_enquiries w
       ${cpJoinSql("w", "cp")}
       ${DESTINATION_SM_JOIN_SQL}
      WHERE w.id = $1 AND w.organization_id = $2`,
    [leadId, orgId],
  );
  if (rows.length === 0) return notFound();
  const r = rows[0];

  let allowed = true;
  if (gate.role === "sales manager") {
    allowed = canEditLead({
      sessionRole: gate.role, sessionUserId: gate.userId, sessionName: gate.session.name ?? "", lead: r,
    });
  } else if (gate.role === "sourcing manager") {
    allowed = isEffectiveSourcingOwner(gate.userId, r.sourcing_manager_id, r.cp_sm_id);
  }
  if (!allowed) return notFound();

  return {
    ok: true,
    ctx: { orgId, userId: gate.userId, role: gate.role, name: gate.session.name ?? "", leadId },
    lead: {
      id: r.id, leadNumber: `#${r.sr_no ?? r.id}`, name: r.name ?? null,
      ...(gate.role === "sourcing manager" ? {} : (() => {
        const d = destinationFromRow(r);
        return { leadOrigin: d.origin, sourcingManager: d.sourcingManager, noManagerReason: d.noManagerReason };
      })()),
    },
  };
}
