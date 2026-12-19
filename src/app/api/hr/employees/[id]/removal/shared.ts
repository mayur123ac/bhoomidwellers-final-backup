// Shared plumbing for the HR "Delete employee" routes.
import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireHR } from "@/lib/serverAuth";
import { EmployeeRemovalError, type RemovalActor } from "@/lib/employeeRemoval";

export type RemovalGate =
  | { ok: true; userId: number; orgId: string; actor: RemovalActor; ip: string | null; userAgent: string | null }
  | { ok: false; response: NextResponse };

const notFound = () =>
  NextResponse.json({ success: false, code: "NOT_FOUND", message: "Employee not found." }, { status: 404 });

/**
 * HR (or Admin) only, and only for an employee whose organization is in the
 * caller's authorized list. Anything else is a 404, so the route doesn't confirm
 * that an employee exists in an organization the caller can't see.
 */
export async function gateRemoval(req: NextRequest, rawId: string): Promise<RemovalGate> {
  const gate = await requireHR();
  if (!gate.ok) return gate;

  const userId = Number(rawId);
  if (!Number.isInteger(userId) || userId <= 0) return { ok: false, response: notFound() };

  const rows = await query<{ organization_id: string | null }>(
    `SELECT organization_id FROM users WHERE id = $1 AND deleted_at IS NULL`,
    [userId]
  );
  const orgId = rows[0]?.organization_id ?? null;
  if (!orgId || !gate.authorizedOrgIds.includes(orgId)) return { ok: false, response: notFound() };

  const forwarded = req.headers.get("x-forwarded-for");
  return {
    ok: true,
    userId,
    orgId,
    actor: {
      userId: gate.userId,
      name: String(gate.session?.name ?? "").trim() || "HR",
      role: gate.session?.role ? String(gate.session.role) : null,
    },
    ip: forwarded ? forwarded.split(",")[0].trim() : req.headers.get("x-real-ip"),
    userAgent: req.headers.get("user-agent"),
  };
}

export function removalErrorResponse(err: unknown, logLabel: string): NextResponse {
  if (err instanceof EmployeeRemovalError) {
    return NextResponse.json(
      { success: false, code: err.code, message: err.message, ...(err.report ? { data: err.report } : {}) },
      { status: err.status }
    );
  }
  console.error(logLabel, err);
  return NextResponse.json(
    { success: false, code: "SERVER_ERROR", message: "Something went wrong. Nothing was changed." },
    { status: 500 }
  );
}
