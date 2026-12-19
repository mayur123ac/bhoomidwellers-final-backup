// app/api/hr/employees/[id]/removal/route.ts
//
// GET  — the deletion report: what blocks it, what to check, what is kept as
//        history and what goes with the employee.
// POST — delete the employee (tombstone, history kept).
//        Body: { reason: string, confirmName: string, acknowledged: string[] }
//        200 on success; 409 with the fresh report when work is still open or a
//        check hasn't been ticked; 400 for a missing reason or wrong name.
//
// The deletion itself lives in lib/employeeRemoval.ts.

import { NextRequest, NextResponse } from "next/server";
import { getPool, transaction } from "@/lib/db";
import { invalidateRevocationCache } from "@/lib/serverAuth";
import { getRemovalReport, removeEmployee } from "@/lib/employeeRemoval";
import { gateRemoval, removalErrorResponse } from "./shared";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const gate = await gateRemoval(req, id);
    if (!gate.ok) return gate.response;

    const report = await getRemovalReport(getPool(), {
      userId: gate.userId,
      orgId: gate.orgId,
      actorUserId: gate.actor.userId,
    });
    if (!report) {
      return NextResponse.json({ success: false, code: "NOT_FOUND", message: "Employee not found." }, { status: 404 });
    }
    return NextResponse.json({ success: true, data: report });
  } catch (err) {
    return removalErrorResponse(err, "[GET /api/hr/employees/[id]/removal]");
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const gate = await gateRemoval(req, id);
    if (!gate.ok) return gate.response;

    const body = await req.json().catch(() => ({}));
    const acknowledged = Array.isArray(body?.acknowledged)
      ? body.acknowledged.filter((k: unknown): k is string => typeof k === "string")
      : [];

    const result = await transaction((client) =>
      removeEmployee(client, {
        userId: gate.userId,
        orgId: gate.orgId,
        actor: gate.actor,
        reason: typeof body?.reason === "string" ? body.reason : "",
        confirmName: typeof body?.confirmName === "string" ? body.confirmName : "",
        acknowledged,
        ip: gate.ip,
        userAgent: gate.userAgent,
      })
    );

    // After COMMIT: drop the cached "not revoked" verdict so their open
    // sessions die on the next request rather than when the cache expires.
    invalidateRevocationCache(gate.userId);

    return NextResponse.json({
      success: true,
      message: `${result.employee.name} has been deleted. Their history is kept.`,
      data: result,
    });
  } catch (err) {
    return removalErrorResponse(err, "[POST /api/hr/employees/[id]/removal]");
  }
}
