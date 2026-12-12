// lib/sourcingOwnership.ts
//
// The one definition of "which Sourcing Manager owns this lead" (Stage 0a-1B).
//
//   effective owner = COALESCE(lead.sourcing_manager_id, partner.assigned_sourcing_manager_id)
//
// The lead-level assignment wins; the partner's Sourcing Manager is the fallback
// for a lead with none of its own. A lead with neither has no Sourcing Manager
// owner, so nobody reaches it through this rule. A lead with no partner (CP join
// NULL) is owned by its lead-level assignment alone.
//
// Tenant isolation: the partner join must be organization-scoped, and every query
// that uses this rule must also scope the lead to the session's organization.
// CP_JOIN_SQL carries the organization predicate so a partner of another tenant
// can never supply an owner. Never re-type the expression in a route: import it.

/** The effective Sourcing Manager of lead alias `w` with partner alias `cp`. */
export function effectiveSmSql(w = "w", cp = "cp"): string {
  return `COALESCE(${w}.sourcing_manager_id, ${cp}.assigned_sourcing_manager_id)`;
}

/** Organization-scoped LEFT JOIN to the lead's partner. */
export function cpJoinSql(w = "w", cp = "cp"): string {
  return `LEFT JOIN channel_partners ${cp}
         ON ${cp}.id = ${w}.channel_partner_id AND ${cp}.organization_id = ${w}.organization_id`;
}

/** `effective owner = <placeholder>`: `placeholder` is a bound parameter such as "$3". */
export function ownedBySourcingSql(placeholder: string, w = "w", cp = "cp"): string {
  return `${effectiveSmSql(w, cp)} = ${placeholder}`;
}

const toId = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** The same rule in code, for rows already loaded. Lead-level assignment first. */
export function effectiveSourcingManagerId(
  leadSourcingManagerId: unknown,
  partnerSourcingManagerId: unknown,
): number | null {
  return toId(leadSourcingManagerId) ?? toId(partnerSourcingManagerId);
}

/** Whether `userId` is the effective Sourcing Manager of the lead. */
export function isEffectiveSourcingOwner(
  userId: unknown,
  leadSourcingManagerId: unknown,
  partnerSourcingManagerId: unknown,
): boolean {
  const me = toId(userId);
  if (me === null) return false;
  return effectiveSourcingManagerId(leadSourcingManagerId, partnerSourcingManagerId) === me;
}
