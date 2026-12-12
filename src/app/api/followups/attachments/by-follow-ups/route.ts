import { NextRequest, NextResponse } from "next/server";
import { requireCrmSession } from "@/lib/crmRoles";
import { LEAD_WRITE_ROLES } from "@/lib/leadWriteAccess";
import { getOrganizationId } from "@/lib/tenantContext";
import { query } from "@/lib/db";
import { ownedLeadSql } from "@/lib/leadAuth";
import { getAttachmentsByFollowUps } from "@/lib/followUpAttachments";

/**
 * POST /api/followups/attachments/by-follow-ups
 *
 * Returns all attachments for a list of follow-up IDs.
 * Body: { follow_up_ids: number[] }
 *
 * Used by the Lead Detail timeline to batch-load attachment metadata
 * for all visible follow-ups in a single request.
 */
export async function POST(req: NextRequest) {
  try {
    const gate = await requireCrmSession(LEAD_WRITE_ROLES);
    if (!gate.ok) return gate.response;

    const orgId = await getOrganizationId();
    const body = await req.json().catch(() => ({}));
    const ids: number[] = Array.isArray(body.follow_up_ids)
      ? body.follow_up_ids.filter((id: unknown) => typeof id === "number" && Number.isFinite(id))
      : [];

    if (ids.length === 0) {
      return NextResponse.json({ success: true, data: [] });
    }

    // Cap to prevent abuse
    if (ids.length > 500) {
      return NextResponse.json(
        { success: false, message: "Too many follow-up IDs (max 500)" },
        { status: 400 }
      );
    }

    // Only follow-ups on leads the caller may see. Ids the caller cannot reach
    // are dropped silently, so the response never confirms they exist.
    const me = gate.userId;
    const nameParam = (gate.session.name ?? "").trim().toLowerCase();
    const orgWide = gate.role !== "sales manager";
    const params: unknown[] = [orgId, ids];
    let ownership = "TRUE";
    if (!orgWide) {
      params.push(me, nameParam);
      ownership = ownedLeadSql("w", "$3", "$4");
    }
    const visible = await query<{ id: number }>(
      `SELECT f.id
         FROM follow_ups f
         JOIN walkin_enquiries w ON w.id = f.lead_id AND w.organization_id = f.organization_id
        WHERE f.organization_id = $1 AND f.id = ANY($2::int[]) AND ${ownership}`,
      params
    );
    const visibleIds = visible.map((r) => r.id);
    if (visibleIds.length === 0) return NextResponse.json({ success: true, data: [] });

    const attachments = await getAttachmentsByFollowUps(orgId, visibleIds);

    return NextResponse.json({
      success: true,
      data: attachments.map((a) => ({
        id: a.id,
        follow_up_id: a.follow_up_id,
        file_name: a.file_name,
        mime_type: a.mime_type,
        file_size: a.file_size,
        created_at: a.created_at,
      })),
    });
  } catch (error) {
    console.error("POST /api/followups/attachments/by-follow-ups error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to fetch attachments" },
      { status: 500 }
    );
  }
}
