// app/api/attendance/sharing-rules/route.ts
//
// Admin-only CRUD for attendance_sharing_rules.
//
// GET  — list all rules where current org is source or target
// POST — create a new rule (source = current org)
// DELETE (via ?id=) — deactivate or hard-delete a rule owned by current org

import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireRole, getSessionUserId } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const orgId = await getOrganizationId();

    const rules = await query<{
      id: string;
      source_org_id: string;
      source_org_name: string;
      target_org_id: string;
      target_org_name: string;
      is_active: boolean;
      created_at: string;
      created_by_name: string | null;
    }>(`
      SELECT
        asr.id,
        asr.source_org_id,
        src.name  AS source_org_name,
        asr.target_org_id,
        tgt.name  AS target_org_name,
        asr.is_active,
        asr.created_at,
        u.username AS created_by_name
      FROM attendance_sharing_rules asr
      JOIN organizations src ON src.id = asr.source_org_id
      JOIN organizations tgt ON tgt.id = asr.target_org_id
      LEFT JOIN users u ON u.id = asr.created_by
      WHERE asr.source_org_id = $1 OR asr.target_org_id = $1
      ORDER BY asr.created_at DESC
    `, [orgId]);

    return NextResponse.json({ success: true, rules });
  } catch (err) {
    console.error("GET /api/attendance/sharing-rules error:", err);
    return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const userId = getSessionUserId(auth.session);
    const orgId = await getOrganizationId();

    const { target_org_id } = await req.json();

    if (!target_org_id || typeof target_org_id !== "string") {
      return NextResponse.json(
        { success: false, message: "target_org_id is required" },
        { status: 400 }
      );
    }

    if (target_org_id === orgId) {
      return NextResponse.json(
        { success: false, message: "Cannot create a sharing rule pointing to the same org" },
        { status: 400 }
      );
    }

    // Verify target org exists
    const targetOrg = await query<{ id: string; name: string }>(`
      SELECT id, name FROM organizations WHERE id = $1
    `, [target_org_id]);

    if (targetOrg.length === 0) {
      return NextResponse.json(
        { success: false, message: "Target organization not found" },
        { status: 404 }
      );
    }

    const result = await query<{ id: string }>(`
      INSERT INTO attendance_sharing_rules (source_org_id, target_org_id, created_by)
      VALUES ($1, $2, $3)
      ON CONFLICT (source_org_id, target_org_id)
      DO UPDATE SET is_active = TRUE, created_by = $3
      RETURNING id
    `, [orgId, target_org_id, userId]);

    return NextResponse.json({
      success: true,
      id: result[0].id,
      message: `Attendance from this org will now be projected to ${targetOrg[0].name}`,
    });
  } catch (err) {
    console.error("POST /api/attendance/sharing-rules error:", err);
    return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const orgId = await getOrganizationId();
    const ruleId = req.nextUrl.searchParams.get("id");

    if (!ruleId) {
      return NextResponse.json({ success: false, message: "id query param required" }, { status: 400 });
    }

    // Only the source org can delete/deactivate its own outbound rule
    const result = await query<{ id: string }>(`
      UPDATE attendance_sharing_rules
      SET is_active = FALSE
      WHERE id = $1 AND source_org_id = $2
      RETURNING id
    `, [ruleId, orgId]);

    if (result.length === 0) {
      return NextResponse.json(
        { success: false, message: "Rule not found or not owned by this org" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, message: "Sharing rule deactivated" });
  } catch (err) {
    console.error("DELETE /api/attendance/sharing-rules error:", err);
    return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
  }
}
