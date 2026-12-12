// lib/crmRoles.ts — the six CRM roles, and the API gate that enforces them.
//
// Why this exists: `requireSession` admits ANY role string carried by a valid
// cookie, and middleware role-checks /dashboard pages, not /api/*. So a session
// whose role column holds a legacy or invented value ("caller", "closing manager",
// "senior sales manager", "super admin", "admin2") reached every route that only
// calls requireSession. The CRM has exactly six roles; a route this module guards
// refuses everything else.
//
// Scope, deliberately small (decision D27): the gate is applied only to the routes
// the Unified Interaction plan touches, in the step that touches them. It is NOT
// middleware and it is NOT applied to every tenant API — attendance, deal stage,
// lead assignment, signup and the platform pickers still name legacy values and
// are listed in the plan, not changed here.
//
// No role is added or renamed. Normalisation is the existing one (trim, lower
// case, `_` → space), so "Site_Head" and "site head" both pass and
// "Senior_Sales_Manager" does not.

import { NextResponse } from "next/server";
import { requireSession, type SessionUser } from "./serverAuth";
import { getOrganizationId } from "./tenantContext";

/** The six supported CRM roles, in normalised form. */
export const CRM_ROLES = [
  "receptionist",
  "sales manager",
  "site head",
  "admin",
  "hr",
  "sourcing manager",
] as const;

export type CrmRole = (typeof CRM_ROLES)[number];

const CRM_ROLE_SET: ReadonlySet<string> = new Set(CRM_ROLES);

const normalize = (raw: unknown) =>
  (raw ?? "").toString().trim().toLowerCase().replace(/_/g, " ");

/** One of the six roles, or null for anything else. */
export function toCrmRole(raw: unknown): CrmRole | null {
  const n = normalize(raw);
  return CRM_ROLE_SET.has(n) ? (n as CrmRole) : null;
}

export type CrmSessionGate =
  | { ok: true; session: SessionUser; userId: number | null; role: CrmRole }
  | { ok: false; response: NextResponse };

function refuse(message: string, code: string): CrmSessionGate {
  return {
    ok: false,
    response: NextResponse.json({ success: false, message, code }, { status: 403 }),
  };
}

/**
 * Require a live session whose role is one of the six, optionally narrowed to
 * `allowed`.
 *
 *   • no / forged / expired / revoked / deactivated session → 401 or 403 exactly
 *     as `requireSession` answers (it is what runs first);
 *   • a role outside the six                                → 403 ROLE_NOT_SUPPORTED;
 *   • a CRM role not in `allowed`                           → 403 FORBIDDEN;
 *   • a session that cannot be tied to one organization     → 403 ORGANIZATION_REQUIRED
 *     (a platform Super Admin has none; tenant routes are not theirs).
 *
 * Usage:
 *   const gate = await requireCrmSession(["admin", "site head"]);
 *   if (!gate.ok) return gate.response;
 */
export async function requireCrmSession(
  allowed?: readonly CrmRole[],
): Promise<CrmSessionGate> {
  const gate = await requireSession();
  if (!gate.ok) return gate;

  const role = toCrmRole(gate.session.role);
  if (!role) {
    return refuse("Your role is not supported on this route.", "ROLE_NOT_SUPPORTED");
  }
  if (allowed && !allowed.includes(role)) {
    return refuse("Your role cannot perform this action.", "FORBIDDEN");
  }

  try {
    await getOrganizationId();
  } catch {
    return refuse("Your account is not attached to an organization.", "ORGANIZATION_REQUIRED");
  }

  return { ok: true, session: gate.session, userId: gate.userId, role };
}
