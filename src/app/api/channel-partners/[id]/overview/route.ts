// api/channel-partners/[id]/overview/route.ts
//
// Everything known about one Channel Partner, in a single round trip: the master
// profile, their assigned Sourcing Manager, and the activity that hangs off them.
//
// "Visit history / follow-ups / notes" have no partner-level tables — the CRM
// records all three against the *lead*, so they are reached through the partner's
// enquiries (walkin_enquiries.channel_partner_id):
//
//   Office visit    channel_partners.created_at / created_by — the registration
//                   itself, which is the one visit the partner made in person
//   Walk-in visits  the enquiries they brought in (one row per client walk-in)
//   Site visits     site_visits on those enquiries, including their notes column
//   Follow-ups      follow_ups on those enquiries (message + scheduled dates)
//   Bookings        booking_applications sourced by this partner
//
// No commercial figures are returned here at all — not even for roles that could
// see them elsewhere. This endpoint exists to serve the Sourcing Manager panel,
// whose remit is the partner's business profile; commission history has its own
// route (/api/channel-partners/[id]/commissions) with its own gate.
import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { getSessionUserId } from "@/lib/serverAuth";
import { requireCrmSession } from "@/lib/crmRoles";
import { canViewPartners, canViewAllPartners, normalizeRole } from "@/lib/cpRbac";
import { ownedLeadSql } from "@/lib/leadAuth";
import { cpJoinSql, ownedBySourcingSql } from "@/lib/sourcingOwnership";
import {
  projectBooking, projectEnquiry, projectFollowUp, projectPartner, projectSiteVisit, type SmFollowUp,
} from "@/lib/sourcingProjection";
import { authorizeRecords, maskPhoneNumber, maskEmail } from "@/lib/phoneAccess";

export const dynamic = "force-dynamic";

/** Activity lists are capped — a long-standing partner should not return
 *  hundreds of rows into a drawer that shows a scrollable recent history. */
const ACTIVITY_LIMIT = 100;

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  // 0a-1A: a live session (a deactivated or revoked user is refused, which the old
  // getServerSession call did not do) with one of the six CRM roles that may view
  // channel partners. HR and values outside the six are refused here; cpRbac stays
  // underneath as the local list.
  const gate = await requireCrmSession(["admin", "sales manager", "sourcing manager", "site head", "receptionist"]);
  if (!gate.ok) return gate.response;
  const session = gate.session;
  if (!canViewPartners(session.role)) {
    return NextResponse.json(
      { success: false, message: "Your role cannot view channel partners." },
      { status: 403 }
    );
  }

  const { id } = await params;
  const cpId = Number(id);
  if (!Number.isInteger(cpId)) {
    return NextResponse.json({ success: false, message: "Invalid partner id." }, { status: 400 });
  }

  try {
    const partnerRows = await query(
      `SELECT cp.id, cp.name, cp.company_name, cp.rera_registration_no, cp.pan_number,
              cp.phone, cp.email, cp.office_address, cp.pin_code, cp.city,
              cp.owner_contact_person, cp.gst_number, cp.status,
              cp.created_by, cp.created_at, cp.updated_by, cp.updated_at,
              cp.assigned_sourcing_manager_id,
              cp.assigned_sales_manager_id,
              cp.assigned_sourcing_manager_at,
              cp.assigned_sourcing_manager_by,
              sm.name            AS assigned_sourcing_manager_name,
              sm.username        AS assigned_sourcing_manager_username,
              sm.email           AS assigned_sourcing_manager_email,
              sm.whatsapp_number AS assigned_sourcing_manager_phone,
              sm.is_active       AS assigned_sourcing_manager_active
         FROM channel_partners cp
         LEFT JOIN users sm
                ON sm.id = cp.assigned_sourcing_manager_id AND sm.organization_id = cp.organization_id
        WHERE cp.id = $1 AND cp.organization_id = $2`,
      [cpId, await getOrganizationId()]
    );

    if (partnerRows.length === 0) {
      return NextResponse.json(
        { success: false, message: `Channel partner ${id} not found.` },
        { status: 404 }
      );
    }

    // A Sourcing Manager may only open partners assigned to them. This is the
    // richest CP endpoint — client names, phone numbers, follow-up notes — so the
    // scope check matters more here than anywhere else. Answered as 404, since a
    // 403 would still confirm the partner exists and belongs to someone else.
    if (
      !canViewAllPartners(session.role) &&
      String(partnerRows[0].assigned_sourcing_manager_id ?? "") !==
        String(getSessionUserId(session) ?? "")
    ) {
      return NextResponse.json(
        { success: false, message: `Channel partner ${id} not found.` },
        { status: 404 }
      );
    }

    // Four independent reads against the same partner — run together rather than
    // sequentially, since none of them depends on another's result.
    // cpId comes from the URL. Every read below is organization-scoped so a
    // partner id belonging to another builder yields nothing rather than their
    // client list.
    const cpOrgId = await getOrganizationId();

    // ── Per-lead scope (0a-1B) ────────────────────────────────────────────────
    // Entering the overview is still a partner-level decision. Inside it, a Sourcing
    // Manager sees only the leads they effectively own (lead-level assignment first,
    // the partner's as the fallback), and a Sales Manager only the leads canEditLead
    // allows, which is what the general follow-up API already enforces. Admin, Site
    // Head and Receptionist keep the whole partner. Every list below carries the
    // same predicate, and the counts are taken from what survives it.
    const role = normalizeRole(session.role);
    const me = getSessionUserId(session);
    const scopeParams: unknown[] = [];
    let scopeSql = "";
    if (role === "sourcing manager") {
      scopeParams.push(me);
      scopeSql = ` AND ${ownedBySourcingSql("$3")}`;
    } else if (role === "sales manager") {
      scopeParams.push(me, String(session.name ?? "").trim().toLowerCase());
      scopeSql = ` AND ${ownedLeadSql("w", "$3", "$4")}`;
    }
    const scoped = scopeSql !== "";
    const [enquiriesRaw, siteVisitsRaw, followUpsRaw, bookingsRaw] = await Promise.all([
      query(
        `SELECT w.id, w.sr_no, w.created_at, w.enquiry_date, w.status,
                w.name AS client_name, w.phone AS client_phone, w.alt_phone, w.email,
                w.city, w.pin_code, w.preferred_location,
                w.budget, w.configuration, w.purpose, w.loan_planned,
                w.assigned_to, w.assigned_receptionist,
                w.sourcing_manager_id,
                w.assigned_to_user_id, w.assigned_receptionist_user_id,
                w.overseeing_site_head_user_id, w.overseeing_site_head,
                sm.name AS sourcing_manager_name
           FROM walkin_enquiries w
           ${cpJoinSql("w", "cp")}
           LEFT JOIN users sm
             ON sm.id = w.sourcing_manager_id AND sm.organization_id = w.organization_id
          WHERE w.channel_partner_id = $1 AND w.organization_id = $2${scopeSql}
          ORDER BY w.created_at DESC
          LIMIT ${ACTIVITY_LIMIT}`,
        [cpId, cpOrgId, ...scopeParams]
      ),
      query(
        `SELECT v.id, v.lead_id, v.visit_date, v.status, v.notes,
                v.created_by, v.role, v.created_at,
                w.name AS client_name
           FROM site_visits v
           JOIN walkin_enquiries w
             ON w.id = v.lead_id AND w.organization_id = v.organization_id
           ${cpJoinSql("w", "cp")}
          WHERE w.channel_partner_id = $1 AND v.organization_id = $2${scopeSql}
          ORDER BY v.visit_date DESC NULLS LAST, v.id DESC
          LIMIT ${ACTIVITY_LIMIT}`,
        [cpId, cpOrgId, ...scopeParams]
      ),
      query(
        `SELECT f.id, f.lead_id, f.message, f.created_by_name, f.created_at,
                f.followup_date, f.site_visit_date,
                f.follow_up_type,
                w.name AS client_name
           FROM follow_ups f
           JOIN walkin_enquiries w
             ON w.id = f.lead_id AND w.organization_id = f.organization_id
           ${cpJoinSql("w", "cp")}
          WHERE w.channel_partner_id = $1 AND f.organization_id = $2
            ${scoped ? "AND COALESCE(f.follow_up_type, 'note') NOT IN ('internal_message', 'sm_reply')" : ""}${scopeSql}
          ORDER BY f.created_at DESC
          LIMIT ${ACTIVITY_LIMIT}`,
        [cpId, cpOrgId, ...scopeParams]
      ),
      query(
        // The two expected dates live in the booking's child tables, not on the
        // application row — joined here so the CP chat's BOOKING UPDATE card can
        // state them instead of leaving the partner to ask.
        `SELECT b.id, b.booking_number, b.lead_id, b.created_at,
                b.booking_status, b.booking_date,
                r.expected_registration_date,
                l.expected_disbursement_date
           FROM booking_applications b
           LEFT JOIN booking_registration_details r ON r.booking_id = b.id
           LEFT JOIN booking_loan_details          l ON l.booking_id = b.id
           ${scoped ? `JOIN walkin_enquiries w ON w.id = b.lead_id AND w.organization_id = b.organization_id
           ${cpJoinSql("w", "cp")}` : ""}
          WHERE b.sourced_by_channel_partner_id = $1 AND b.organization_id = $2${scopeSql}
          ORDER BY b.created_at DESC
          LIMIT ${ACTIVITY_LIMIT}`,
        [cpId, cpOrgId, ...scopeParams]
      ),
    ]);

    // ── Contact details follow the organization's phone policy (0a-1A) ─────────
    //
    // Customer phones, alternate phones and emails on the partner's enquiries, and
    // the partner's own phone and email, used to be returned raw to every role that
    // could open this route. The same decision resolvePhones makes elsewhere now
    // applies here: scope LEAD_PHONE for the customer rows, CP_ENQUIRY for the
    // partner. The ownership columns selected above exist only to make that
    // decision; they are removed again, so the response keeps exactly its old fields.
    const actor = { _id: session._id, name: session.name, role: session.role };
    const enquiryAuth = await authorizeRecords(actor, enquiriesRaw, "LEAD_PHONE", cpOrgId);
    const isSourcing = role === "sourcing manager";
    const enquiries = enquiriesRaw.map((row: any, i: number) => {
      const {
        assigned_to_user_id: _a, assigned_receptionist_user_id: _b,
        overseeing_site_head_user_id: _c, overseeing_site_head: _d, ...kept
      } = row;
      // A Sourcing Manager never receives raw customer contact details, whatever
      // the organization's default phone policy says (decision D3, safe default).
      if (isSourcing) return projectEnquiry(kept);
      return enquiryAuth[i]
        ? kept
        : {
            ...kept,
            client_phone: maskPhoneNumber(kept.client_phone),
            alt_phone: maskPhoneNumber(kept.alt_phone),
            email: maskEmail(kept.email),
          };
    });

    const partnerRow: any = partnerRows[0];
    const [partnerAuth] = await authorizeRecords(actor, [partnerRow], "CP_ENQUIRY", cpOrgId);
    const { assigned_sales_manager_id: _sm, ...partnerKept } = partnerRow;
    const partnerResolved = partnerAuth
      ? partnerKept
      : { ...partnerKept, phone: maskPhoneNumber(partnerKept.phone), email: maskEmail(partnerKept.email) };
    const partner = isSourcing ? projectPartner(partnerResolved) : partnerResolved;

    // A Sourcing Manager's lists go through the allow-list projection. Counts are
    // taken from what the projection keeps, never from rows they cannot read.
    const siteVisits = isSourcing ? siteVisitsRaw.map(projectSiteVisit) : siteVisitsRaw;
    const bookings = isSourcing ? bookingsRaw.map(projectBooking) : bookingsRaw;
    const followUps: any[] = isSourcing
      ? followUpsRaw.map(projectFollowUp).filter((f: SmFollowUp | null): f is SmFollowUp => f !== null)
      : followUpsRaw.map(({ follow_up_type: _t, ...rest }: any) => rest);

    return NextResponse.json(
      {
        success: true,
        data: {
          partner,
          enquiries,
          siteVisits,
          followUps,
          bookings,
          counts: {
            enquiries: enquiries.length,
            siteVisits: siteVisits.length,
            followUps: followUps.length,
            bookings: bookings.length,
          },
          // The UI says "showing the most recent N" rather than implying the
          // lists are complete when a partner is busy enough to hit the cap.
          truncated: {
            enquiries: enquiries.length === ACTIVITY_LIMIT,
            siteVisits: siteVisits.length === ACTIVITY_LIMIT,
            followUps: followUpsRaw.length === ACTIVITY_LIMIT,
            bookings: bookings.length === ACTIVITY_LIMIT,
          },
        },
      },
      { status: 200 }
    );
  } catch (err: any) {
    console.error("[GET /api/channel-partners/[id]/overview]", err);
    return NextResponse.json(
      { success: false, message: "Failed to load the partner overview." },
      { status: 500 }
    );
  }
}
