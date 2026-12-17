import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireHR } from "@/lib/serverAuth";

type Ok = {
  ok: true;
  orgId: string;
  employeeId: number;
  session: any;
  userId: number;
};
type Fail = { ok: false; response: NextResponse };
type Result = Ok | Fail;

/**
 * Shared gate for all `/api/hr/employees/[id]/*` routes.
 *
 * 1. Calls `requireHR()` to authenticate and get the authorized org list.
 * 2. Looks up the employee's actual `organization_id` from `users`.
 * 3. Validates that org is in the HR user's `authorizedOrgIds`.
 * 4. Returns `{ ok: true, orgId, employeeId, session, userId }` on success,
 *    or `{ ok: false, response }` with the appropriate HTTP error.
 *
 * Replaces the old `requireRoles(["hr","admin"]) + getOrganizationId()` pattern
 * which returned the HR user's OWN org — breaking cross-org employee access.
 */
export async function resolveEmployeeOrg(rawId: string): Promise<Result> {
  const gate = await requireHR();
  if (!gate.ok) return { ok: false, response: gate.response };

  const { authorizedOrgIds } = gate;

  const employeeId = Number(rawId);
  if (!Number.isInteger(employeeId) || employeeId <= 0) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "Invalid employee id." },
        { status: 400 }
      ),
    };
  }

  const rows = await query<{ organization_id: string }>(
    "SELECT organization_id FROM users WHERE id = $1 AND deleted_at IS NULL LIMIT 1",
    [employeeId]
  );

  if (rows.length === 0) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "Employee not found." },
        { status: 404 }
      ),
    };
  }

  const orgId = rows[0].organization_id;

  if (!authorizedOrgIds.includes(orgId)) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "Organization not authorized." },
        { status: 403 }
      ),
    };
  }

  return {
    ok: true,
    orgId,
    employeeId,
    session: gate.session,
    userId: gate.userId!,
  };
}
