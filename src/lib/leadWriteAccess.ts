// lib/leadWriteAccess.ts — one gate for "may this session write to this lead?".
//
// Stage 0a-2. Follow-up, reminder, attachment and recording routes each used to
// check "a session exists" and nothing about the lead the write lands on. This
// module is the shared answer; it adds no new ownership rule, it only composes
// the existing ones:
//
//   • crmRoles.requireCrmSession  — the six roles, an org context
//   • leadAuth.canEditLead        — Sales Manager must own the lead
//
// Policy (matches 0a-1A reads, D12 unapproved → current behaviour kept):
//   admin, site head, receptionist → org-wide (receptionist preserved, D12)
//   sales manager                  → canEditLead only
//   hr, sourcing manager           → 403 (CP Feedback has its own path)
//   anything else                  → 403 ROLE_NOT_SUPPORTED
//
// A Sales Manager who does not own the lead gets the same 404 as a lead that
// does not exist, so ids cannot be probed.

import { NextResponse } from "next/server";
import { query } from "./db";
import { getOrganizationId } from "./tenantContext";
import { canEditLead } from "./leadAuth";
import { requireCrmSession, type CrmRole } from "./crmRoles";
import type { SessionUser } from "./serverAuth";

export const LEAD_WRITE_ROLES: readonly CrmRole[] = [
  "admin",
  "site head",
  "receptionist",
  "sales manager",
];

export type LeadRow = {
  id: number;
  assigned_to_user_id: number | null;
  assigned_receptionist_user_id: number | null;
  overseeing_site_head_user_id: number | null;
  assigned_to: string | null;
  assigned_receptionist: string | null;
  overseeing_site_head: string | null;
};

export type LeadWriteGate =
  | {
      ok: true;
      session: SessionUser;
      userId: number | null;
      role: CrmRole;
      orgId: string;
      lead: LeadRow;
    }
  | { ok: false; response: NextResponse };

const notFound = (message = "Lead not found"): LeadWriteGate => ({
  ok: false,
  response: NextResponse.json({ success: false, message }, { status: 404 }),
});

/** Strict positive-integer parse for ids that arrive as JSON values or path params. */
export function parseId(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string" && /^[0-9]{1,15}$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return n > 0 ? n : null;
  }
  return null;
}

const LEAD_COLS = `id, assigned_to_user_id, assigned_receptionist_user_id,
  overseeing_site_head_user_id, assigned_to, assigned_receptionist, overseeing_site_head`;

/** Session + role + org + lead exists in org + role may act on it. */
export async function requireLeadWrite(leadIdRaw: unknown): Promise<LeadWriteGate> {
  const gate = await requireCrmSession(LEAD_WRITE_ROLES);
  if (!gate.ok) return gate;
  return authorizeLeadForSession(gate, leadIdRaw);
}

/** Same check for a caller that already holds a CRM gate (e.g. after resolving a parent row). */
export async function authorizeLeadForSession(
  gate: { session: SessionUser; userId: number | null; role: CrmRole },
  leadIdRaw: unknown,
): Promise<LeadWriteGate> {
  const leadId = parseId(leadIdRaw);
  if (leadId === null) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "A valid lead id is required." },
        { status: 400 },
      ),
    };
  }
  const orgId = await getOrganizationId();
  const rows = await query<LeadRow>(
    `SELECT ${LEAD_COLS} FROM walkin_enquiries WHERE id = $1 AND organization_id = $2`,
    [leadId, orgId],
  );
  if (rows.length === 0) return notFound();
  const lead = rows[0];

  // Fix 3: receptionist joins sales manager in the per-record ownership check.
  // admin and site head remain org-wide; every other non-elevated role that
  // reaches this code path is refused if they don't own the lead.
  if (gate.role === "sales manager" || gate.role === "receptionist") {
    const ok = canEditLead({
      sessionRole: gate.role,
      sessionUserId: gate.userId,
      sessionName: gate.session.name ?? "",
      lead,
    });
    if (!ok) return notFound();
  }
  return { ok: true, session: gate.session, userId: gate.userId, role: gate.role, orgId, lead };
}

/**
 * Resolve follow_up → lead (org-scoped) and authorise. A follow-up with no lead
 * is writable only by admin / site head. Missing follow-up → 404.
 */
export async function requireFollowUpWrite(
  followUpIdRaw: unknown,
): Promise<
  | (Extract<LeadWriteGate, { ok: true }> & { followUpId: number; followUp: { id: number; lead_id: number | null; created_by_id: number | null } })
  | { ok: false; response: NextResponse }
> {
  const gate = await requireCrmSession(LEAD_WRITE_ROLES);
  if (!gate.ok) return gate;
  const fuId = parseId(followUpIdRaw);
  if (fuId === null) {
    return {
      ok: false,
      response: NextResponse.json({ success: false, message: "Invalid follow-up id." }, { status: 400 }),
    };
  }
  const orgId = await getOrganizationId();
  const fu = await query<{ id: number; lead_id: number | null; created_by_id: number | null }>(
    `SELECT id, lead_id, created_by_id FROM follow_ups WHERE id = $1 AND organization_id = $2`,
    [fuId, orgId],
  );
  if (fu.length === 0) {
    return {
      ok: false,
      response: NextResponse.json({ success: false, message: "Follow-up not found" }, { status: 404 }),
    };
  }
  if (fu[0].lead_id === null) {
    if (gate.role === "admin" || gate.role === "site head") {
      return {
        ok: true,
        session: gate.session,
        userId: gate.userId,
        role: gate.role,
        orgId,
        lead: null as unknown as LeadRow,
        followUpId: fuId,
        followUp: fu[0],
      };
    }
    return {
      ok: false,
      response: NextResponse.json({ success: false, message: "Follow-up not found" }, { status: 404 }),
    };
  }
  const lg = await authorizeLeadForSession(gate, fu[0].lead_id);
  if (!lg.ok) {
    // Hide existence: a lead the caller cannot act on reads as a missing follow-up.
    return {
      ok: false,
      response: NextResponse.json({ success: false, message: "Follow-up not found" }, { status: 404 }),
    };
  }
  return { ...lg, followUpId: fuId, followUp: fu[0] };
}

/**
 * Recording / call-session access: call_session → lead → org → caller.
 *
 *   admin, site head, receptionist → any session in the org (receptionist: D12)
 *   sales manager                  → the caller's own session, or a lead they own
 *   hr, sourcing manager, others   → refused (D24: Sourcing playback NOT approved)
 *
 * Returns the org-scoped session row, or a response that carries no key, url or
 * session detail. A session the caller cannot reach is a 404, same as a missing one.
 */
export async function requireCallSessionAccess(sessionIdRaw: unknown): Promise<
  | {
      ok: true;
      session: SessionUser;
      userId: number | null;
      role: CrmRole;
      orgId: string;
      call: {
        id: number;
        lead_id: number | null;
        user_id: number | null;
        follow_up_id: number | null;
        recording_r2_key: string | null;
      };
    }
  | { ok: false; response: NextResponse }
> {
  const gate = await requireCrmSession(LEAD_WRITE_ROLES);
  if (!gate.ok) return gate;
  const id = parseId(sessionIdRaw);
  if (id === null) {
    return {
      ok: false,
      response: NextResponse.json({ success: false, message: "Invalid session id" }, { status: 400 }),
    };
  }
  const orgId = await getOrganizationId();
  const rows = await query<{
    id: number;
    lead_id: number | null;
    user_id: number | null;
    follow_up_id: number | null;
    recording_r2_key: string | null;
  }>(
    `SELECT id, lead_id, user_id, follow_up_id, recording_r2_key
       FROM call_sessions WHERE id = $1 AND organization_id = $2`,
    [id, orgId],
  );
  const miss = {
    ok: false as const,
    response: NextResponse.json({ success: false, message: "Call session not found" }, { status: 404 }),
  };
  if (rows.length === 0) return miss;
  const call = rows[0];

  if (gate.role === "sales manager") {
    const isCaller = gate.userId !== null && call.user_id === gate.userId;
    if (!isCaller) {
      if (call.lead_id === null) return miss;
      const lg = await authorizeLeadForSession(gate, call.lead_id);
      if (!lg.ok) return miss;
    }
  } else if (call.lead_id !== null) {
    // org-wide roles: still require the lead to be in this org (defence in depth)
    const lg = await authorizeLeadForSession(gate, call.lead_id);
    if (!lg.ok) return miss;
  }
  return { ok: true, session: gate.session, userId: gate.userId, role: gate.role, orgId, call };
}
