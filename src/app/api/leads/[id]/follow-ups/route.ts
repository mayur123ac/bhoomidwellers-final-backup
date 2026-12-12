// app/api/followups/route.ts
import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { requireSession, requireRoles } from "@/lib/serverAuth";
import { requireCrmSession } from "@/lib/crmRoles";
import { ownedLeadSql } from "@/lib/leadAuth";
import { LEAD_WRITE_ROLES, authorizeLeadForSession } from "@/lib/leadWriteAccess";
import { looksLikeReservedSalesNote } from "@/lib/siteVisitInsights";

// GET: the follow-up messages of ONE lead (surface A, plan section 11.8).
//
// This handler used to ignore [id] and return every follow-up in the organization.
// It now answers for the lead in the URL only, under the same role rules as
// GET /api/followups: admin, site head and receptionist read any lead in the
// organization; a sales manager reads only leads they may edit (anything else is a
// 404); HR, Sourcing Managers and values outside the six roles get 403. Nothing in
// the repository calls this GET, so narrowing it breaks no screen.
export async function GET(
  _req: Request,
  ctx?: { params: Promise<{ id: string }> }
) {
  try {
    const gate = await requireCrmSession(["admin", "site head", "receptionist", "sales manager"]);
    if (!gate.ok) return gate.response;

    const rawId = ctx?.params ? (await ctx.params).id : undefined;
    const leadId = Number(rawId);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      return NextResponse.json({ success: false, message: "Invalid lead id." }, { status: 400 });
    }

    const orgId = await getOrganizationId();

    if (gate.role === "sales manager") {
      const myName = String(gate.session.name ?? "").trim().toLowerCase();
      const owned = await query(
        `SELECT 1 FROM walkin_enquiries w
          WHERE w.id = $1 AND w.organization_id = $2
            AND ${ownedLeadSql("w", "$3", "$4")}
          LIMIT 1`,
        [leadId, orgId, gate.userId, myName]
      );
      if (owned.length === 0) {
        return NextResponse.json({ success: false, message: "Lead not found" }, { status: 404 });
      }
    }

    const messages = await query(
      `SELECT * FROM follow_ups WHERE lead_id = $1 AND organization_id = $2 ORDER BY created_at ASC`,
      [leadId, orgId]
    );

    // Map to same shape the frontend expects from the old MongoDB response
    const mapped = messages.map(m => ({
      _id:             String(m.id),
      leadId:          String(m.lead_id),
      salesManagerName: m.created_by_name || "",
      createdBy:       m.created_by_name  || "sales",
      message:         m.message,
      siteVisitDate:   m.site_visit_date  || null,
      createdAt:       m.created_at,
      followUpType:    m.follow_up_type   || "note",
    }));

    return NextResponse.json({ success: true, data: mapped }, { status: 200 });

  } catch (error: any) {
    console.error("GET lead follow-ups error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to fetch messages" },
      { status: 500 }
    );
  }
}

// POST: Save a new follow-up message
export async function POST(
  req: Request,
  ctx?: { params: Promise<{ id: string }> }
) {
  try {
    // Stage 0a-2 (found late): same gate as POST /api/followups. The author is
    // the session and the caller must be able to act on the lead.
    const gate = await requireCrmSession(LEAD_WRITE_ROLES);
    if (!gate.ok) return gate.response;

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ success: false, message: "Invalid JSON body" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ success: false, message: "Invalid request body" }, { status: 400 });
    }
    const { message, siteVisitDate } = body;
    const pathId = ctx?.params ? (await ctx.params).id : undefined;
    if (pathId !== undefined && body.leadId != null && String(body.leadId) !== String(pathId)) {
      return NextResponse.json({ success: false, message: "leadId does not match the URL" }, { status: 400 });
    }
    const leadId = pathId ?? body.leadId;

    if (!leadId || typeof message !== "string" || message.trim() === "") {
      return NextResponse.json(
        { success: false, message: "Missing fields: leadId and message are required" },
        { status: 400 }
      );
    }
    // Report-note headings are reserved (see /api/followups): the lead tables
    // parse Property Type / Budget / Lead Status out of those notes.
    if (looksLikeReservedSalesNote(message)) {
      return NextResponse.json(
        { success: false, message: "This note heading is reserved for site visit reports. Please use the Site Visit Report form." },
        { status: 400 }
      );
    }

    // Security: verify the lead exists and belongs to the caller's organization.
    // Without this check any authenticated user could supply an arbitrary leadId
    // and attach a follow-up to a lead in a different organization.
    const access = await authorizeLeadForSession(gate, leadId);
    if (!access.ok) return access.response;
    const orgId = access.orgId;

    const rows = await query(
      `INSERT INTO follow_ups (lead_id, message, created_by_name, created_by_id, site_visit_date, organization_id)
       VALUES ($1, $2, $3, $6, $4, $5)
       RETURNING *`,
      [
        String(access.lead.id),
        message,
        gate.session.name || gate.session.email || "sales",
        typeof siteVisitDate === "string" && siteVisitDate ? siteVisitDate : null,
        orgId,
        gate.userId,
      ]
    );

    const m = rows[0];

    // Return same shape as old MongoDB response so frontend needs no changes
    return NextResponse.json({
      success: true,
      data: {
        _id:             String(m.id),
        leadId:          String(m.lead_id),
        salesManagerName: m.created_by_name || "",
        createdBy:       m.created_by_name  || "sales",
        message:         m.message,
        siteVisitDate:   m.site_visit_date  || null,
        createdAt:       m.created_at,
      },
    }, { status: 201 });

  } catch (error: any) {
    console.error("POST followups error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to save message" },
      { status: 500 }
    );
  }
}