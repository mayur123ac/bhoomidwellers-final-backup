// src/lib/assigneeResolution.ts
//
// Server-side resolution of the employee a new walk-in enquiry is assigned to.
//
// The employee ID is authoritative. The display name the client sends is only
// a fallback for callers that do not send an ID yet, and even then it must
// resolve to exactly ONE active employee of this organization. The stored
// assigned_to name always comes from the users row, never from the request.
//
// Rejected (nothing is written):
//   ASSIGNEE_NOT_FOUND   no employee with that id/name in this organization
//                        (also covers another tenant's id: the org predicate
//                        makes it invisible)
//   ASSIGNEE_INACTIVE    the employee exists but is_active is not true
//   ASSIGNEE_AMBIGUOUS   name fallback matched more than one active employee
//   INVALID_ASSIGNEE_ROLE role cannot own leads (admin, sourcing manager, …)
//
// The receptionist-specific target restriction (SM / SSM / Site Head / self)
// stays in the route, after this resolution.

import { isAssignableRole } from "@/lib/leadAuth";

type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
};

export type AssigneeErrorCode =
  | "ASSIGNEE_NOT_FOUND"
  | "ASSIGNEE_INACTIVE"
  | "ASSIGNEE_AMBIGUOUS"
  | "INVALID_ASSIGNEE_ROLE";

export type ResolvedAssignee = { id: number; name: string; normalizedRole: string };

export type AssigneeResolution =
  | { ok: true; assignee: ResolvedAssignee }
  | { ok: false; code: AssigneeErrorCode };

export const ASSIGNEE_ERROR_MESSAGES: Record<AssigneeErrorCode, string> = {
  ASSIGNEE_NOT_FOUND: "The selected assignee was not found in this organization.",
  ASSIGNEE_INACTIVE: "The selected assignee is inactive and cannot receive leads.",
  ASSIGNEE_AMBIGUOUS:
    "More than one active employee has this name. Please reselect the assignee.",
  INVALID_ASSIGNEE_ROLE: "The selected assignee does not have a role that can receive leads.",
};

/** Parses a positive integer id from a request value; anything else → null. */
export function parseAssigneeId(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const SELECT_COLS = `SELECT id, name, is_active, REPLACE(LOWER(TRIM(role)), '_', ' ') AS normalized_role
             FROM users`;

export async function resolveLeadAssignee(
  client: Queryable,
  orgId: string,
  input: { id: number | null; name: string | null | undefined }
): Promise<AssigneeResolution> {
  let rows: any[];
  if (input.id !== null) {
    rows = (
      await client.query(
        `${SELECT_COLS}
             WHERE organization_id = $1
               AND id = $2
               AND deleted_at IS NULL
             LIMIT 1`,
        [orgId, input.id]
      )
    ).rows;
  } else {
    const name = String(input.name ?? "").trim();
    if (!name) return { ok: false, code: "ASSIGNEE_NOT_FOUND" };
    rows = (
      await client.query(
        `${SELECT_COLS}
             WHERE organization_id = $1
               AND LOWER(TRIM(name)) = LOWER(TRIM($2))
               AND deleted_at IS NULL
             ORDER BY is_active DESC, id ASC
             LIMIT 5`,
        [orgId, name]
      )
    ).rows;
  }

  if (rows.length === 0) return { ok: false, code: "ASSIGNEE_NOT_FOUND" };

  const active = rows.filter((r) => r.is_active === true);
  if (active.length === 0) return { ok: false, code: "ASSIGNEE_INACTIVE" };
  if (active.length > 1) return { ok: false, code: "ASSIGNEE_AMBIGUOUS" };

  const row = active[0];
  const normalizedRole = String(row.normalized_role ?? "");
  if (!isAssignableRole(normalizedRole)) return { ok: false, code: "INVALID_ASSIGNEE_ROLE" };

  return {
    ok: true,
    assignee: {
      id: Number(row.id),
      // Canonical name from the users row. The request name is only used if
      // a legacy row somehow has no name.
      name: String(row.name ?? "").trim() || String(input.name ?? "").trim(),
      normalizedRole,
    },
  };
}
