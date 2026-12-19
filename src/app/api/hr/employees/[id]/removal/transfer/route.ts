// app/api/hr/employees/[id]/removal/transfer/route.ts
//
// POST — hand one category of the employee's open work to someone else.
//        Body: { category: string, toUserId: number | null }
//        toUserId null means "nobody", allowed only where the report offers it.
//        Returns how many items moved plus the refreshed deletion report.

import { NextRequest, NextResponse } from "next/server";
import { getPool, transaction } from "@/lib/db";
import { getRemovalReport, transferOpenWork } from "@/lib/employeeRemoval";
import { gateRemoval, removalErrorResponse } from "../shared";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const gate = await gateRemoval(req, id);
    if (!gate.ok) return gate.response;

    const body = await req.json().catch(() => ({}));
    const category = typeof body?.category === "string" ? body.category : "";
    let toUserId: number | null = null;
    if (body?.toUserId !== null && body?.toUserId !== undefined && body?.toUserId !== "") {
      const n = Number(body.toUserId);
      if (!Number.isInteger(n) || n <= 0) {
        return NextResponse.json(
          { success: false, code: "INVALID_TARGET", message: "Pick who should take this over." },
          { status: 400 }
        );
      }
      toUserId = n;
    }

    const result = await transaction((client) =>
      transferOpenWork(client, {
        userId: gate.userId,
        orgId: gate.orgId,
        category,
        toUserId,
        actor: gate.actor,
        ip: gate.ip,
        userAgent: gate.userAgent,
      })
    );

    const report = await getRemovalReport(getPool(), {
      userId: gate.userId,
      orgId: gate.orgId,
      actorUserId: gate.actor.userId,
    });

    return NextResponse.json({ success: true, data: { moved: result.moved, to: result.to, report } });
  } catch (err) {
    return removalErrorResponse(err, "[POST /api/hr/employees/[id]/removal/transfer]");
  }
}
