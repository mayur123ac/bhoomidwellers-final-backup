// sourcingAssignment.ts — server-side helpers for Sourcing Manager ownership.
//
// Three write paths now assign a Sourcing Manager (CP enquiry intake, CP
// office-visit registration, Admin reassignment) and every one of them has to
// answer the same question: "is this id actually an active Sourcing Manager?".
// Without that check an assignment can be parked on a Receptionist or a
// deactivated account, where it is invisible on every Sourcing Manager panel and
// looks like data loss rather than a bad id.
//
// The role predicate is duplicated as SQL rather than reusing normalizeRole from
// @/lib/cpRbac because it has to run inside the query — the same
// underscore-normalizing comparison /api/users/sourcing-manager uses, so the
// dropdown and the validator can never disagree about who is eligible.
import type { PoolClient } from "pg";
import { getOrganizationId } from "@/lib/tenantContext";
import { query } from "@/lib/db";
import { CP_SOURCE_VALUES } from "@/lib/cpCommissionEngine";

/** Matches "Sourcing Manager", "sourcing_manager", " SOURCING MANAGER " alike. */
export const SOURCING_MANAGER_ROLE_PREDICATE =
  `REPLACE(LOWER(TRIM(role)), '_', ' ') = 'sourcing manager'`;

export type ParsedAssignee =
  /** Field absent — the caller expressed no opinion; leave the assignment alone. */
  | { kind: "absent" }
  /** Explicit null/"" — clear the assignment. */
  | { kind: "clear" }
  | { kind: "id"; id: number }
  | { kind: "invalid" };

/**
 * Parses a client-supplied assignee id. "absent" and "clear" are kept distinct
 * because PATCH must be able to tell "don't touch the assignment" from
 * "unassign this partner".
 */
export function parseAssignee(raw: any): ParsedAssignee {
  if (raw === undefined) return { kind: "absent" };
  if (raw === null || raw === "") return { kind: "clear" };
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? { kind: "id", id: n } : { kind: "invalid" };
}

/**
 * True when `id` belongs to an active user whose role is Sourcing Manager.
 * Pass the transaction's client when the caller is inside one, so the check sees
 * the same snapshot as the write it is guarding.
 */
export async function isActiveSourcingManager(
  id: number,
  client?: PoolClient
): Promise<boolean> {
  // The id being validated comes from a request (an assignment dropdown), so the
  // organization predicate is what stops a manager from another tenant being
  // accepted as a valid assignee.
  const sql =
    `SELECT id FROM users
      WHERE id = $1
        AND organization_id = $2
        AND is_active = true
        AND ${SOURCING_MANAGER_ROLE_PREDICATE}
      LIMIT 1`;
  const orgId = await getOrganizationId(client);
  if (client) {
    const res = await client.query(sql, [id, orgId]);
    return res.rows.length > 0;
  }
  const rows = await query(sql, [id, orgId]);
  return rows.length > 0;
}

/** Matches "Sales Manager", "sales_manager", " SALES MANAGER " alike. */
export const SALES_MANAGER_ROLE_PREDICATE =
  `REPLACE(LOWER(TRIM(role)), '_', ' ') = 'sales manager'`;

/**
 * True when `id` belongs to an active user whose role is Sales Manager.
 */
export async function isActiveSalesManager(
  id: number,
  client?: PoolClient
): Promise<boolean> {
  const sql =
    `SELECT id FROM users
      WHERE id = $1
        AND organization_id = $2
        AND is_active = true
        AND ${SALES_MANAGER_ROLE_PREDICATE}
      LIMIT 1`;
  const orgId = await getOrganizationId(client);
  if (client) {
    const res = await client.query(sql, [id, orgId]);
    return res.rows.length > 0;
  }
  const rows = await query(sql, [id, orgId]);
  return rows.length > 0;
}

/** Matches "Site Head", "site_head", " SITE HEAD " alike. */
export const SITE_HEAD_ROLE_PREDICATE =
  `(REPLACE(LOWER(TRIM(role)), '_', ' ') LIKE '%site head%')`;

/**
 * True when `id` belongs to an active user whose role is Sourcing Manager,
 * Sales Manager, or Site Head. Used by the Admin-panel CP reassignment flow
 * where the assignee pool is wider than just Sourcing Managers.
 */
export async function isActiveAssignableTarget(
  id: number,
  client?: PoolClient
): Promise<boolean> {
  const sql =
    `SELECT id FROM users
      WHERE id = $1
        AND organization_id = $2
        AND is_active = true
        AND (${SOURCING_MANAGER_ROLE_PREDICATE} OR ${SALES_MANAGER_ROLE_PREDICATE} OR ${SITE_HEAD_ROLE_PREDICATE})
      LIMIT 1`;
  const orgId = await getOrganizationId(client);
  if (client) {
    const res = await client.query(sql, [id, orgId]);
    return res.rows.length > 0;
  }
  const rows = await query(sql, [id, orgId]);
  return rows.length > 0;
}

/** How many active Sourcing Managers exist at all. */
export async function countActiveSourcingManagers(client?: PoolClient): Promise<number> {
  // Counts THIS organization's managers. Unscoped, the "no sourcing managers
  // configured" branch would never fire for a tenant that has none, because some
  // other tenant's managers would be counted on their behalf.
  const sql = `SELECT COUNT(*)::int AS c FROM users WHERE is_active = true AND organization_id = $1 AND ${SOURCING_MANAGER_ROLE_PREDICATE}`;
  const orgId = await getOrganizationId(client);
  if (client) {
    const res = await client.query(sql, [orgId]);
    return Number(res.rows[0]?.c ?? 0);
  }
  const rows = await query<{ c: number }>(sql, [orgId]);
  return Number(rows[0]?.c ?? 0);
}

/**
 * The Sourcing Manager a registered partner already belongs to, if any.
 *
 * This is what makes a CP enquiry route itself: the receptionist types the
 * partner's phone number, that resolves to a partner row, and the partner's
 * existing owner takes the lead — no matter who the form happened to have
 * selected. A partner registered under one manager cannot have their leads
 * quietly land on another manager's desk because of a mis-click at the front desk.
 *
 * Returns null when the partner has no owner, or when the owner is no longer an
 * active Sourcing Manager. That second case matters: routing to a deactivated
 * account would file the lead where no panel displays it, so it falls back to
 * whatever the caller chose instead.
 */
export async function resolvePartnerOwner(
  client: PoolClient,
  partnerId: number
): Promise<{ id: number; name: string } | null> {
  const orgId = await getOrganizationId(client);
  const res = await client.query(
    `SELECT sm.id, sm.name
       FROM channel_partners cp
       JOIN users sm
         ON sm.id = cp.assigned_sourcing_manager_id AND sm.organization_id = cp.organization_id
      WHERE cp.id = $1
        AND cp.organization_id = $2
        AND cp.status = 'active'
        AND COALESCE(
              (SELECT MAX(w.created_at) FROM walkin_enquiries w
                WHERE w.channel_partner_id = cp.id
                  AND w.organization_id = cp.organization_id),
              cp.assigned_sourcing_manager_at,
              cp.created_at
            ) > NOW() - (
              COALESCE(
                (SELECT os.cp_expiry_days FROM organization_settings os
                  WHERE os.organization_id = cp.organization_id),
                60
              ) || ' days'
            )::interval
        AND sm.is_active = true
        AND REPLACE(LOWER(TRIM(sm.role)), '_', ' ') = 'sourcing manager'`,
    [partnerId, orgId]
  );
  return res.rows.length > 0 ? { id: res.rows[0].id, name: res.rows[0].name } : null;
}

/**
 * Stamp a partner's owner, but only if they do not already have one.
 *
 * Called from CP enquiry intake: the receptionist picks a Sourcing Manager for
 * the *enquiry*, and the partner behind that enquiry inherits it. A partner who
 * already has an owner keeps them — otherwise every new enquiry would silently
 * move the partner to whoever the receptionist happened to pick this time, and
 * partners would drift between panels with no audit trail.
 *
 * Returns the id now on the record (existing or newly set), or null.
 */
export async function claimPartnerForSourcingManager(
  client: PoolClient,
  partnerId: number,
  sourcingManagerId: number,
  assignedBy: string
): Promise<number | null> {
  const orgId = await getOrganizationId(client);
  const res = await client.query(
    `UPDATE channel_partners
        SET assigned_sourcing_manager_id = $1,
            assigned_sourcing_manager_at = now(),
            assigned_sourcing_manager_by = $2
      WHERE id = $3
        AND organization_id = $4
        AND assigned_sourcing_manager_id IS NULL
        AND status = 'active'
        AND COALESCE(
              (SELECT MAX(w.created_at) FROM walkin_enquiries w
                WHERE w.channel_partner_id = channel_partners.id
                  AND w.organization_id = channel_partners.organization_id),
              assigned_sourcing_manager_at,
              created_at
            ) > NOW() - (
              COALESCE(
                (SELECT os.cp_expiry_days FROM organization_settings os
                  WHERE os.organization_id = channel_partners.organization_id),
                60
              ) || ' days'
            )::interval
      RETURNING assigned_sourcing_manager_id`,
    [sourcingManagerId, assignedBy, partnerId, orgId]
  );
  if (res.rows.length > 0) return res.rows[0].assigned_sourcing_manager_id;

  const existing = await client.query(
    `SELECT assigned_sourcing_manager_id FROM channel_partners WHERE id = $1 AND organization_id = $2`,
    [partnerId, orgId]
  );
  return existing.rows[0]?.assigned_sourcing_manager_id ?? null;
}

/**
 * Append lead-level history for a partner-level ownership change.
 *
 * A lead with no Sourcing Manager of its own inherits its partner's
 * (COALESCE(w.sourcing_manager_id, cp.assigned_sourcing_manager_id)), so moving
 * the partner silently moves every such lead. Without this, those leads' owner
 * changed with nothing in cp_assignment_history, and the previous owner was lost
 * once channel_partners.assigned_sourcing_manager_* was overwritten.
 *
 * Append-only: existing history rows, lead columns and the partner's creator /
 * registration fields are never touched. Leads that carry their own manager are
 * skipped, because their effective owner did not change. Must run in the same
 * transaction as the channel_partners UPDATE, after it, with the partner rows
 * locked (SELECT … FOR UPDATE) so previousId is the value actually replaced.
 */
export async function recordPartnerReassignmentHistory(
  client: PoolClient,
  args: {
    changes: { cpId: number; previousId: number | null }[];
    newId: number | null;
    actorUserId: number | null;
    actorName: string;
    actorRole: string | null;
    /**
     * The partners' organization. Defaults to the session's organization; HR
     * works across organizations, so its callers pass the org explicitly.
     */
    orgId?: string;
  }
): Promise<number> {
  const changed = args.changes.filter((c) => String(c.previousId ?? "") !== String(args.newId ?? ""));
  if (changed.length === 0) return 0;
  const res = await client.query(
    `INSERT INTO cp_assignment_history (
       lead_id, previous_sourcing_manager_id, new_sourcing_manager_id,
       assigned_by_user_id, assigned_by_name, assigned_by_role,
       action, assigned_at, organization_id
     )
     SELECT w.id, c.previous_id, $3::int,
            $4::int, $5, $6,
            CASE WHEN $3::int IS NULL THEN 'cleared'
                 WHEN c.previous_id IS NULL THEN 'assigned'
                 ELSE 'reassigned' END,
            now(), w.organization_id
       FROM unnest($1::int[], $2::int[]) AS c(cp_id, previous_id)
       JOIN walkin_enquiries w
         ON w.channel_partner_id = c.cp_id
        AND w.organization_id = $7
        AND w.sourcing_manager_id IS NULL
        AND TRIM(w.source) = ANY($8::text[])`,
    [
      changed.map((c) => c.cpId),
      changed.map((c) => c.previousId),
      args.newId,
      args.actorUserId,
      args.actorName,
      args.actorRole,
      args.orgId ?? (await getOrganizationId(client)),
      CP_SOURCE_VALUES as unknown as string[],
    ]
  );
  return res.rowCount ?? 0;
}
