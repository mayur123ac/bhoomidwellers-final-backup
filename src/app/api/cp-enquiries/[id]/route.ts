// api/cp-enquiries/[id]/route.ts — a single Channel Partner enquiry, by id.
//
// The list endpoint (../route.ts) already forces a Sourcing Manager's own id into
// its WHERE clause, so they can never receive another manager's rows in a list
// response. This route exists so the same guarantee holds for the one other shape
// of "access by URL/API call" the isolation requirement names explicitly: a direct
// GET by enquiry id. No current page calls this — the table's detail drawer reads
// from rows already fetched from the scoped list — but the endpoint must still
// refuse a Sourcing Manager who tries CP #7 belonging to someone else, rather than
// leaving that guarantee undefined for whatever calls this route next.
//
// ── Phone Number Access Control ───────────────────────────────────────────────
// CP phone fields (partner_phone, cp_phone) are resolved through the phone
// access policy layer. Scope: CP_LINKED_LEAD (this is a walkin_enquiries row
// linked to a CP). Raw phone values never reach an unauthorized client.
import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { getServerSession } from "@/lib/serverAuth";
import { normalizeRole } from "@/lib/cpRbac";
import { CP_SOURCE_VALUES } from "@/lib/cpCommissionEngine";
import { resolvePhone } from "@/lib/phoneAccess";
import { effectiveSmSql, isEffectiveSourcingOwner } from "@/lib/sourcingOwnership";
import { redactCpEnquiryRow } from "@/lib/sourcingProjection";

export const dynamic = "force-dynamic";

const VIEW_ROLES = ["admin", "receptionist", "sourcing manager"];

const SELECT_SQL = `
  SELECT
    w.id, w.sr_no, w.created_at, w.enquiry_date, w.status,
    w.name  AS client_name,
    w.phone AS client_phone,
    w.alt_phone, w.email, w.address,
    w.city AS client_city, w.pin_code AS client_pin_code,
    w.preferred_location, w.budget, w.configuration, w.purpose,
    w.occupation, w.organization, w.loan_planned,
    w.source, w.assigned_to, w.assigned_receptionist,
    w.overseeing_site_head,
    w.channel_partner_id,
    w.cp_name, w.cp_company, w.cp_phone,
    cp.name AS partner_name, cp.company_name AS partner_company, cp.phone AS partner_phone,
    cp.office_address, cp.owner_contact_person, cp.gst_number, cp.rera_registration_no,
    cp.city AS partner_city, cp.pin_code AS partner_pin_code,
    w.sourcing_manager_id, w.sourcing_manager_assigned_at, w.sourcing_manager_assigned_by,
    ${effectiveSmSql("w", "cp")} AS effective_sourcing_manager_id,
    (w.sourcing_manager_id IS NULL AND cp.assigned_sourcing_manager_id IS NOT NULL) AS sourcing_manager_inherited,
    cp.assigned_sales_manager_id,
    cp.assigned_sourcing_manager_id AS partner_sourcing_manager_id,
    sm.name AS sourcing_manager_name, sm.username AS sourcing_manager_username,
    sm.email AS sourcing_manager_email, sm.whatsapp_number AS sourcing_manager_phone
  FROM walkin_enquiries w
  -- Joined tenant-owned rows carry their own predicate so a partner or manager
  -- from another organization cannot be decorated onto this enquiry.
  LEFT JOIN channel_partners cp
         ON cp.id = w.channel_partner_id AND cp.organization_id = w.organization_id
  -- Effective owner, matching /api/cp-enquiries: a lead with no manager of its own
  -- inherits its partner's, so a partner-level reassignment is reflected here too.
  LEFT JOIN users sm
         ON sm.id = ${effectiveSmSql("w", "cp")}
        AND sm.organization_id = w.organization_id
  -- $2 is the tenant: an id belonging to another organization matches no row,
  -- so the handler answers 404 exactly as it does for a nonexistent id.
  WHERE w.id = $1 AND w.organization_id = $2
`;

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getServerSession();
  if (!session?.role) {
    return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });
  }

  const role = normalizeRole(session.role);
  if (!VIEW_ROLES.includes(role)) {
    return NextResponse.json(
      { success: false, message: "Your role cannot view channel partner enquiries." },
      { status: 403 }
    );
  }

  const { id } = await params;
  const enquiryId = Number(id);
  if (!Number.isInteger(enquiryId)) {
    return NextResponse.json({ success: false, message: "Invalid enquiry id." }, { status: 400 });
  }

  try {
    const orgId = await getOrganizationId();
    const rows = await query(SELECT_SQL, [enquiryId, orgId]);
    if (rows.length === 0) {
      return NextResponse.json({ success: false, message: "Enquiry not found." }, { status: 404 });
    }

    const row = rows[0];

    if (!(CP_SOURCE_VALUES as readonly string[]).includes((row.source || "").trim())) {
      return NextResponse.json(
        { success: false, message: "This is not a Channel Partner enquiry." },
        { status: 404 }
      );
    }

    // The one check this route exists for: a Sourcing Manager may load a CP
    // enquiry id directly, but only if it is theirs under the effective-owner rule
    // (the lead's own assignment first, the partner's as the fallback), the same
    // rule the list uses. Everyone else's, including an unassigned one, is refused
    // with 403, not silently downgraded to a filtered empty result, since the
    // caller asked for one specific record.
    if (role === "sourcing manager" && !isEffectiveSourcingOwner(session._id, row.sourcing_manager_id, row.partner_sourcing_manager_id)) {
      return NextResponse.json(
        { success: false, message: "This channel partner enquiry is not assigned to you." },
        { status: 403 }
      );
    }

    // Apply phone masking server-side. Scope: CP_LINKED_LEAD.
    // The ownership check inside resolvePhone evaluates the same columns we
    // already read — no extra query needed.
    const actor = { _id: session._id, name: session.name, role: session.role };
    const securedRow = { ...row };
    securedRow.cp_phone = await resolvePhone(actor, row, "CP_LINKED_LEAD", orgId, row.cp_phone);
    securedRow.partner_phone = await resolvePhone(actor, row, "CP_LINKED_LEAD", orgId, row.partner_phone);

    // A Sourcing Manager gets masked customer contact and no address, occupation or
    // employer (0a-1B; decisions D3 and D30 are pending, this is the safe default).
    const out = role === "sourcing manager" ? redactCpEnquiryRow(securedRow) : securedRow;
    return NextResponse.json({ success: true, data: out }, { status: 200 });
  } catch (err: any) {
    console.error("[GET /api/cp-enquiries/[id]]", err);
    return NextResponse.json({ success: false, message: "Failed to load the enquiry." }, { status: 500 });
  }
}
