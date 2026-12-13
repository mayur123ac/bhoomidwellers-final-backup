//walkin_enquiries/route.ts
import { NextResponse } from "next/server";
import { query, transaction, recalculateSrNos, isDbError } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { isChannelPartnerSource, resolveChannelPartnerId } from "@/lib/cpCommissionEngine";
import { claimPartnerForSourcingManager, resolvePartnerOwner } from "@/lib/sourcingAssignment";
import { getServerSession, getSessionUserId } from "@/lib/serverAuth";
import { normalizeRole } from "@/lib/cpRbac";
import { RECEPTIONIST_ASSIGNABLE_TARGETS } from "@/lib/leadAuth";
import { isAssigneeEligibleForHandover } from "@/lib/walkInQueue";
import { resolveLeadAssignee, parseAssigneeId, ASSIGNEE_ERROR_MESSAGES } from "@/lib/assigneeResolution";
import { lockLeadPhone, findPriorLeadsByPhone, findRevisitLead, judgePhoneDuplicate, isLeadLockTimeoutError } from "@/lib/leadPhoneLock";
import { buildDuplicateLeadBody, buildLockTimeoutBody, buildDbUnavailableBody, buildFailedBody } from "@/lib/enquirySubmitOutcome";
import { notifyCpLeadAssigned } from "@/services/whatsapp.service";
import { jsonCompressed } from "@/lib/apiResponse";
import { resolvePhones } from "@/lib/phoneAccess";
import { broadcastToOrg } from "@/lib/supabase/broadcast";
import { pushNewLead } from "@/lib/fcm/feedPushHandler";
import { insertOutboxEvent, buildEventKey } from "@/lib/dealStageOutbox";
import { batchGetVisitDepths } from "@/lib/visitChain";
import { EmailService } from "@/lib/email/EmailService";
import { isValidRecipient } from "@/lib/email/types";

export const dynamic = "force-dynamic";

/* ── Server-side search and sort ───────────────────────────────────────────────
 * All of this is OPT-IN. With none of these query params present the handler
 * behaves exactly as it always has, so every existing caller is unaffected.
 *
 * ── Why only these fields ────────────────────────────────────────────────────
 * The enquiry table also filters on Property Type, Budget and Lead Status. Those
 * look like columns but are NOT: for most leads the UI derives them at render
 * time by regex-parsing the latest "Detailed Salesform Submitted" follow-up.
 * Measured on production: 122 leads display such a value, but only 21 have the
 * normalized column set, and NOT ONE has the column without the note — the
 * columns are a newer write path that was never backfilled.
 *
 * Filtering those three in SQL would therefore silently miss 101 of 122 leads.
 * They are deliberately absent from the map below, and the dashboard keeps
 * filtering them client-side. Do not add them here without backfilling first.
 */
// Values are fully table-qualified expressions; the orderBy clause uses them verbatim.
// Receptionist column key aliases (client_name, date_created, etc.) are included so
// the Front Desk Log can pass its col.key directly as sortKey without re-mapping.
const SORTABLE_COLUMNS: Record<string, string> = {
  lead_no:              "w.sr_no",
  client_name:          "w.name",
  name:                 "w.name",
  phone:                "w.phone",
  alt_phone:            "w.alt_phone",
  email:                "w.email",
  status:               "w.status",
  source:               "w.source",
  budget:               "w.budget",
  configuration:        "w.configuration",
  assigned_to:          "w.assigned_to",
  sales_manager:        "w.assigned_to",
  assigned_receptionist:"w.assigned_receptionist",
  cp_name:              "w.cp_name",
  cp_company:           "w.cp_company",
  cp_phone:             "w.cp_phone",
  created_at:           "w.created_at",
  date_created:         "w.created_at",
  enquiry_date:         "w.enquiry_date",
  backdated:            "w.enquiry_date",
  site_location:        "sl.name",
  sourcing_manager:     "COALESCE(esm.name, psm.name)",
};

// Columns that can be filtered by value via filter[colKey]=val query params.
// Values are table-qualified SQL expressions; "(Blanks)" is translated to IS NULL.
const FILTERABLE_COLUMNS: Record<string, string> = {
  source:           "w.source",
  cp_name:          "w.cp_name",
  cp_company:       "w.cp_company",
  cp_phone:         "w.cp_phone",
  sales_manager:    "w.assigned_to",
  client_name:      "w.name",
  site_location:    "sl.name",
  sourcing_manager: "COALESCE(esm.name, psm.name)",
};

/* Which real columns a given searchColumn looks at. `basic` exists for the
 * receptionist queue, whose search has always matched exactly name, lead number
 * and phone — keeping it as its own entry preserves that behaviour rather than
 * silently widening it to everything `all` covers. */
const SEARCH_FIELDS: Record<string, string[]> = {
  all: [
    "name", "phone", "alt_phone", "email", "source", "budget", "configuration",
    "cp_name", "cp_company", "cp_phone", "status", "assigned_to",
    "assigned_receptionist", "address", "city",
  ],
  basic: ["name", "phone"],
  name: ["name"],
  phone: ["phone", "alt_phone"],
  email: ["email"],
  source: ["source"],
  status: ["status"],
  assigned_to: ["assigned_to", "assigned_receptionist"],
  cp: ["cp_name", "cp_company", "cp_phone"],
};

export async function GET(req: Request) {
  try {
    // This route has no role scoping — it is a plain SELECT * across every lead,
    // CP or not. A Sourcing Manager's only sanctioned view is /api/cp-enquiries,
    // which forces their own id into the WHERE clause; nothing does that here. So
    // rather than widen this endpoint's WHERE clause (and risk missing a caller
    // elsewhere that still expects the full unfiltered set), a Sourcing Manager is
    // refused outright and pointed at the endpoint that is actually scoped for them.
    const session = await getServerSession();
    // MT-08 (CRITICAL, pre-existing): the session was fetched but a NULL one was
    // never rejected. Every check below is `session?.role === ...`, which an
    // anonymous caller fails — so they fell straight through and received the
    // entire lead table: names, phones, emails, addresses. Reject first, then
    // apply the role rule; the Sourcing Manager behaviour below is unchanged.
    if (!session?.role) {
      return NextResponse.json({ success: false, message: "You must be signed in." }, { status: 401 });
    }
    if (normalizeRole(session.role) === "sourcing manager") {
      return NextResponse.json(
        {
          success: false,
          message: "Sourcing Managers cannot list all leads. Use /api/cp-enquiries for your assigned channel partners.",
        },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const rawLimit = parseInt(searchParams.get("limit") ?? "20", 10);
    // Allow bulk admin fetches (> 1000 = bypass cap), otherwise cap at 500
    const limit = rawLimit > 1000 ? rawLimit : Math.min(rawLimit, 500);
    const offset = Math.max(parseInt(searchParams.get("offset") ?? "0", 10), 0);

    // Because this uses SELECT *, the new Site Head columns will be fetched automatically
    const listOrgId = await getOrganizationId();

    /* The tenant filter is ALWAYS $1 and always the first predicate. Everything
       below appends to it; nothing can replace it, and no branch can omit it.
       It stays inside the query, before LIMIT/OFFSET — paginating an unscoped
       set and filtering afterwards would make page 1 another organization's
       rows, and the total would count both builders' leads. */
    const params: any[] = [listOrgId];
    // Always qualify with the table alias `w`. The LEFT JOIN on
    // walk_in_assignment_queue introduces a second table that also has
    // `organization_id`, `status`, and `id`, making unqualified references
    // ambiguous (SQLSTATE 42702). The COUNT query uses the same `where` string
    // with `FROM walkin_enquiries w`, so `w.` is valid in both contexts.
    let where = "w.organization_id = $1";

    /* Free-text search. The term is a bound parameter, never interpolated; only
       the COLUMN NAMES come from the code, and only via the SEARCH_FIELDS
       whitelist, so an unrecognised searchColumn falls back to `all` rather
       than reaching the query. */
    const q = (searchParams.get("q") ?? "").trim();
    if (q) {
      const requested = searchParams.get("searchColumn") ?? "all";
      const fields = SEARCH_FIELDS[requested] ?? SEARCH_FIELDS.all;
      params.push(`%${q}%`);
      const pattern = `$${params.length}`;
      // All search-field columns belong to walkin_enquiries (w). Qualifying them
      // prevents the `status ILIKE` clause from being ambiguous with the
      // walk_in_assignment_queue.status column added by the LEFT JOIN.
      const clauses = fields.map((f) => `w.${f} ILIKE ${pattern}`);
      // Lead number and id are numeric; match as text. Both exist in
      // walk_in_assignment_queue too, so qualify with w.
      clauses.push(`CAST(w.sr_no AS TEXT) LIKE ${pattern}`);
      clauses.push(`CAST(w.id AS TEXT) LIKE ${pattern}`);
      where += ` AND (${clauses.join(" OR ")})`;
    }

    // Exact status match, when asked for.
    const statusFilter = (searchParams.get("status") ?? "").trim();
    if (statusFilter) {
      params.push(statusFilter);
      where += ` AND w.status = $${params.length}`;
    }

    // ?myLeads=1 — filter to only the leads assigned to the current session's
    // user. Used by the Sales Manager dashboard so it fetches its own ~50 leads
    // rather than the full 511-lead set.  The session id is never taken from the
    // request body or query string — only from the signed session cookie.
    const myLeads = searchParams.get("myLeads") === "1";
    if (myLeads) {
      const sessionUserId = session._id ?? (session as any).id;
      if (sessionUserId != null && String(sessionUserId).trim() !== "") {
        params.push(Number(sessionUserId));
        where += ` AND w.assigned_to_user_id = $${params.length}`;
      }
    }

    // ?myReception=1 — scopes the Front Desk Log to leads owned by the current
    // receptionist. Mirrors the predicate in /api/receptionist/leads and
    // /api/receptionist/assigned: ID-first on both ownership columns, with a
    // name-string fallback for pre-migration rows where the FK is still NULL.
    // Identity is never taken from the request — always from the signed cookie.
    const myReception = searchParams.get("myReception") === "1";
    if (myReception) {
      const sessionUserId = session._id ?? (session as any).id;
      const hasId = sessionUserId != null && String(sessionUserId).trim() !== "";
      if (hasId) {
        params.push(Number(sessionUserId));
        const idParam = `$${params.length}`;
        const sessionName = String(session.name ?? "").trim().toLowerCase();
        if (sessionName) {
          params.push(sessionName);
          const nameParam = `$${params.length}`;
          where += ` AND (
            w.assigned_receptionist_user_id = ${idParam}
            OR w.assigned_to_user_id = ${idParam}
            OR (w.assigned_receptionist_user_id IS NULL AND LOWER(TRIM(w.assigned_receptionist)) = ${nameParam})
            OR (w.assigned_to_user_id IS NULL AND LOWER(TRIM(w.assigned_to)) = ${nameParam})
          )`;
        } else {
          where += ` AND (
            w.assigned_receptionist_user_id = ${idParam}
            OR w.assigned_to_user_id = ${idParam}
          )`;
        }
      }
    }

    /* Sorting. The column expression comes from SORTABLE_COLUMNS (never from raw
       input), and the direction is reduced to one of two literals — so neither
       can carry anything into the SQL text. SORTABLE_COLUMNS values are already
       fully table-qualified, so no w. prefix is added here. Default unchanged. */
    const requestedSort = searchParams.get("sortKey");
    const sortColumn = requestedSort ? SORTABLE_COLUMNS[requestedSort] : undefined;
    const sortDir = searchParams.get("sortDir") === "asc" ? "ASC" : "DESC";
    const orderBy = sortColumn
      ? `${sortColumn} ${sortDir} NULLS LAST, w.id ${sortDir}`
      : "w.sr_no DESC NULLS LAST";

    /* Column value filters (filter[colKey]=val, repeatable for OR within a column).
       The column expression comes from FILTERABLE_COLUMNS (never raw input).
       "(Blanks)" is a UI sentinel translated to IS NULL. */
    for (const [rcpKey, dbExpr] of Object.entries(FILTERABLE_COLUMNS)) {
      const vals = searchParams.getAll(`filter[${rcpKey}]`);
      if (vals.length === 0) continue;
      const nonBlank = vals.filter(v => v !== "(Blanks)");
      const includeBlank = vals.includes("(Blanks)");
      const conds: string[] = [];
      if (nonBlank.length > 0) {
        const placeholders = nonBlank.map(v => { params.push(v); return `$${params.length}`; });
        conds.push(`${dbExpr} IN (${placeholders.join(", ")})`);
      }
      if (includeBlank) conds.push(`${dbExpr} IS NULL`);
      if (conds.length > 0) where += ` AND (${conds.join(" OR ")})`;
    }

    /* sales_form filter — derived field (sales_form_submitted_at + deal_stage_outbox).
       Only two meaningful values: "Submitted" / "Not Submitted". */
    const salesFormFilter = (searchParams.getAll("filter[sales_form]"));
    if (salesFormFilter.length === 1) {
      if (salesFormFilter[0] === "Submitted") {
        where += ` AND (w.sales_form_submitted_at IS NOT NULL OR EXISTS (
          SELECT 1 FROM deal_stage_outbox o
           WHERE o.lead_id = w.id AND o.organization_id = w.organization_id
             AND o.event_type = 'sales_form_submitted'))`;
      } else if (salesFormFilter[0] === "Not Submitted") {
        where += ` AND w.sales_form_submitted_at IS NULL AND NOT EXISTS (
          SELECT 1 FROM deal_stage_outbox o
           WHERE o.lead_id = w.id AND o.organization_id = w.organization_id
             AND o.event_type = 'sales_form_submitted')`;
      }
    }

    // Distinct values for column-filter dropdown population.
    // Returns all org-scoped distinct values for the requested column, used to
    // populate the checkbox list in the Front Desk Log column filter dropdown.
    const distinctCol = searchParams.get("distinct");
    if (distinctCol) {
      const dbExpr = FILTERABLE_COLUMNS[distinctCol];
      if (!dbExpr) return NextResponse.json({ values: [] });
      const distinctRows = await query(
        `SELECT DISTINCT ${dbExpr} AS val
         FROM walkin_enquiries w
         LEFT JOIN site_locations sl ON sl.id = w.site_location_id
         LEFT JOIN users esm ON esm.id = w.sourcing_manager_id AND esm.organization_id = w.organization_id
         LEFT JOIN channel_partners lcp ON lcp.id = w.channel_partner_id AND lcp.organization_id = w.organization_id
         LEFT JOIN users psm ON psm.id = lcp.assigned_sourcing_manager_id AND psm.organization_id = w.organization_id
         WHERE ${where}
         ORDER BY val NULLS LAST
         LIMIT 500`,
        params
      );
      const values = distinctRows
        .map((r: any) => r.val)
        .filter((v: any) => v != null && String(v).trim() !== '');
      return NextResponse.json({ values });
    }

    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;

    // ?noCount=1 — skip the COUNT query when the caller fetches all rows in one
    // shot (e.g. the SM dashboard with limit=10000) and doesn't need a total for
    // pagination. Saves one Neon round-trip (~82 ms) per request.
    const skipCount = searchParams.get("noCount") === "1";

    const [rows, countRows] = await Promise.all([
      query(
        // LEFT JOIN instead of a correlated scalar subquery: the planner can
        // use the partial index idx_walk_in_queue_lead_pending (status='pending')
        // via a nested-loop index scan rather than a per-row heap fetch.
        // The UNIQUE(lead_id) constraint guarantees at most one pending row per
        // lead, so no DISTINCT or LIMIT 1 is needed on the join side.
        `SELECT w.*,
                q.target_sm_name AS pending_sm_name,
                COALESCE(
                  sl.name,
                  def_sl.name
                ) AS site_location_name,
                -- Sourcing Manager for CP leads: the enquiry-level owner, else the
                -- partner-level owner. Organization-scoped on both joins.
                COALESCE(esm.name, psm.name) AS sourcing_manager_name,
                -- Sales form submitted: stamped on first submit since 2026-10-10;
                -- earlier submissions are known from the deal-stage event (the
                -- historical backfill). Indexed lookup (idx_dso_lead).
                (w.sales_form_submitted_at IS NOT NULL OR EXISTS (
                   SELECT 1 FROM deal_stage_outbox o
                    WHERE o.lead_id = w.id
                      AND o.organization_id = w.organization_id
                      AND o.event_type = 'sales_form_submitted'
                 )) AS sales_form_submitted,
                -- Current deal stage: highest stage reached by this lead.
                -- Uses idx_dsh_lead_ordinal(lead_id, stage_ordinal DESC) — indexed.
                (SELECT dsh.stage
                   FROM deal_stage_history dsh
                  WHERE dsh.lead_id = w.id
                  ORDER BY dsh.stage_ordinal DESC
                  LIMIT 1) AS current_deal_stage
         FROM walkin_enquiries w
         LEFT JOIN walk_in_assignment_queue q
           ON q.lead_id = w.id AND q.status = 'pending'
         LEFT JOIN site_locations sl
           ON sl.id = w.site_location_id
         LEFT JOIN site_locations def_sl
           ON def_sl.organization_id = w.organization_id AND def_sl.is_default = true
         LEFT JOIN users esm
           ON esm.id = w.sourcing_manager_id AND esm.organization_id = w.organization_id
         LEFT JOIN channel_partners lcp
           ON lcp.id = w.channel_partner_id AND lcp.organization_id = w.organization_id
         LEFT JOIN users psm
           ON psm.id = lcp.assigned_sourcing_manager_id AND psm.organization_id = w.organization_id
         WHERE ${where}
         ORDER BY ${orderBy}
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...params, limit, offset]
      ),
      // Counted with the SAME predicate, so `total` describes the filtered set
      // and the pager cannot promise pages that do not exist.
      // Uses alias `w` to keep the WHERE clause consistent with the main query.
      // Skipped when the caller passes ?noCount=1 (e.g. bulk fetch dashboards).
      skipCount
        ? Promise.resolve([{ total: null }])
        : query(`SELECT COUNT(*)::int AS total FROM walkin_enquiries w WHERE ${where}`, params),
    ]);

    const total: number = countRows[0]?.total ?? 0;

    // ── Phone masking (LEAD_PHONE scope) ─────────────────────────────────────
    // Raw phone/alt_phone MUST NOT reach an unauthorized browser.
    // Authorization model: Admin → full; assigned employee → full (overrides
    // policy); other employee → role policy determines access.
    // NOTE: phone-based search still works (DB matches before masking), but the
    // raw number only appears in the response when authorized — an unauthorized
    // user can confirm a number exists via search but cannot retrieve the digits.
    const actor = {
      _id: session._id ?? (session as any).id,
      name: session.name,
      role: session.role,
    };

    // These two are independent: resolvePhones makes one policy DB query;
    // batchGetVisitDepths makes one recursive-CTE DB query. Running them
    // sequentially added a full extra Neon round trip (~82 ms on a warm pool,
    // several seconds on a cold-start compute) to every list response.
    // Promise.all halves that to a single parallel round trip.
    const leadIds = rows.map((r: any) => r.id as number);
    const [maskedRows, visitDepths] = await Promise.all([
      resolvePhones(actor, rows, "LEAD_PHONE", listOrgId, ["phone", "alt_phone"]),
      batchGetVisitDepths(leadIds, listOrgId),
    ]);

    const rowsWithVisits = maskedRows.map((r: any) => {
      return {
        ...r,
        visitNumber: visitDepths.get(r.id) ?? 1,
      };
    });

    // Compressed: the admin dashboard requests limit=10000 here, which is ~13 MB
    // of highly repetitive JSON (60 identical keys per row) and gzips ~35×.
    return jsonCompressed(req, { success: true, data: rowsWithVisits, total }, { status: 200 });
  } catch (error: any) {
    console.error("GET Enquiries Error:", error);
    return NextResponse.json({ success: false, message: error.message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const session = await getServerSession();
    const {
      name, phone, alt_phone, email, address, occupation, organization,
      pin_code, city,          // ← geographic capture; CP-to-area matching comes later
      preferred_location,      // ← where the client wants to buy (≠ their address)
      sourcing_manager_id,     // ← CP enquiries only; assigned at creation by reception
      budget, configuration, purpose, source, source_other,
      referral_name,           // ← ADD THIS
      cp_name, cp_company, cp_phone, loan_planned,
      assignedTo,
      assignedToUserId: assignedToUserIdBody, // ← authoritative assignee id (name is fallback only)
      assigned_receptionist,
      status,
      is_global_shared,
      overseeing_site_head,
      enquiry_date,            // ← Backdated enquiry date support
      auto_date_enabled,       // ← Backdated enquiry state
      isRevisit,               // ← Explicit manual revisit flag from the receptionist checkbox
      revisitLeadId,           // ← Client-supplied previous lead id (server re-validates this)
      budget_unit,
      site_location_id,        // ← FK to site_locations; selected in the enquiry form header
    } = body;

    const requestedAssigneeId = parseAssigneeId(assignedToUserIdBody);
    if (!name || !phone || (!assignedTo && requestedAssigneeId === null)) {
      return NextResponse.json(
        { success: false, message: "Missing required fields: name, phone, assignedTo" },
        { status: 400 }
      );
    }
    // A present-but-malformed id is rejected rather than silently falling back
    // to the name, so a bad client cannot downgrade to name matching.
    if (assignedToUserIdBody != null && assignedToUserIdBody !== "" && requestedAssigneeId === null) {
      return NextResponse.json(
        { success: false, message: "Invalid assignee id.", code: "ASSIGNEE_NOT_FOUND" },
        { status: 422 }
      );
    }

    // P0-1: Universal auth gate — must be authenticated before any DB access.
    // Previously only CP enquiries had this check; unauthenticated callers could
    // create non-CP leads without a session.
    if (!session?.role) {
      return NextResponse.json(
        { success: false, message: "You must be signed in to create an enquiry." },
        { status: 401 }
      );
    }

    // Server-side duplicate & returning-lead detection.
    //
    // Three outcomes for the same normalized phone within this organization:
    //   1. No prior lead         → UNIQUE (proceed normally)
    //   2. Prior lead < 24h ago  → DUPLICATE (reject — idempotency / accidental resubmit)
    //   3. Prior lead >= 24h ago → RETURNING_LEAD (proceed, but tag the new row)
    //
    // The 15-second window from the original check is widened to 24 hours for the
    // reject gate: a genuinely new walk-in of someone who was here yesterday is a
    // returning lead, not a duplicate. Within 24 hours it is almost certainly a
    // double-click or a page reload.
    //
    // AUTHORITATIVE check runs INSIDE the transaction below, under a per
    // (organization, phone) advisory lock — see lib/leadPhoneLock.ts. It used to
    // run here, before the transaction, so simultaneous submissions of the same
    // phone all passed it and all inserted. The 24-hour policy is unchanged.
    const orgIdForCheck = await getOrganizationId();

    // Filled in by the transaction (classification happens under the lock).
    let leadClassification: "UNIQUE" | "DUPLICATE" | "RETURNING_LEAD" = "UNIQUE";
    let returningFromLeadId: number | null = null;
    let returningFromLeadName: string | null = null;
    let returningFromAssignedTo: string | null = null;

    // Effective source is resolved once so the CP gate and the stored value agree.
    const effectiveSource = source || "Direct Walk-in";
    const isCpEnquiry = isChannelPartnerSource(effectiveSource);
    const sessionRole = normalizeRole(session.role);

    // P0-7: actorName derives ONLY from the signed session cookie — never from
    // the request body. The previous fallback to `assigned_receptionist` (a body
    // field) let any caller forge the audit trail identity.
    const actorName = String(session.name || "system").trim() || "system";
    const actorUserId = getSessionUserId(session);

    // P0-5: The assignedTo target must be a role that can own leads. This
    // prevents admins or sourcing managers being stamped as lead owners, which
    // would break ownership filters on every downstream query. The check is
    // against the USER'S ROLE in the DB, not the string in the body — but the
    // lookup is deferred to the transaction where we can inspect the DB record.
    // A pre-flight check on the name alone would fail for valid employees whose
    // role hasn't been resolved yet, so the validation happens inside the
    // transaction after resolving the user row.

    // P1-6 pre-flight name-string guard removed by FIX-G — replaced with a
    // stable user-ID comparison inside the transaction further below.

    if (isCpEnquiry) {
      if (!["receptionist", "admin"].includes(sessionRole)) {
        return NextResponse.json(
          { success: false, message: "Only Receptionists and Admins can create Channel Partner enquiries." },
          { status: 403 }
        );
      }
    }

    // CP-sourced enquiries must carry the partner's phone. It is the only
    // high-confidence identity key: without it the partner can only be matched by
    // name, which both creates duplicates and — where two partners share a name —
    // silently merges them, sending commission to the wrong person.
    //
    // New writes only. Historical rows without a phone are untouched and stay valid.
    if (isCpEnquiry && !String(cp_phone || "").trim()) {
      return NextResponse.json(
        {
          success: false,
          message: "Channel Partner phone number is required for Channel Partner enquiries.",
          code: "CP_PHONE_REQUIRED",
        },
        { status: 400 }
      );
    }

    // Validate site_location_id belongs to this organization (tenant isolation).
    // If none provided, fall back to the org's configured default location.
    let effectiveSiteLocationId: number | null = site_location_id ? Number(site_location_id) : null;
    if (effectiveSiteLocationId) {
      const locRows = await query(
        `SELECT id FROM site_locations WHERE id = $1 AND organization_id = $2 LIMIT 1`,
        [effectiveSiteLocationId, orgIdForCheck]
      );
      if (locRows.length === 0) {
        return NextResponse.json(
          { success: false, message: "Invalid site location." },
          { status: 400 }
        );
      }
    } else {
      // No location selected — resolve org default
      const defRows = await query<{ id: number }>(
        `SELECT id FROM site_locations WHERE organization_id = $1 AND is_default = true LIMIT 1`,
        [orgIdForCheck]
      );
      if (defRows.length > 0) effectiveSiteLocationId = defRows[0].id;
    }

    const rawSourcingManagerId = isCpEnquiry ? Number(sourcing_manager_id) : null;
    const requestedSourcingManagerId = Number.isInteger(rawSourcingManagerId)
      ? rawSourcingManagerId
      : null;

    if (isCpEnquiry) {
      // Sourcing Manager is optional: a CP enquiry may be saved unassigned and an
      // Admin can assign it later from Channel Partner Management. When the phone
      // resolves to an already-registered partner, resolvePartnerOwner in the
      // transaction below routes the lead to that partner's owner regardless.
      //
      // A supplied id is still validated even when it will be overridden — a bad
      // one means the form is out of sync, and failing loudly beats silently
      // substituting a different manager than the operator saw on screen.
      if (requestedSourcingManagerId !== null) {
        const managerRows = await query(
          // The id comes from the form, so the organization predicate is what
          // stops a manager in another tenant being accepted as the assignee.
          `SELECT id FROM users
            WHERE id = $1
              AND organization_id = $2
              AND is_active = true
              AND REPLACE(LOWER(TRIM(role)), '_', ' ') = 'sourcing manager'
            LIMIT 1`,
          [requestedSourcingManagerId, await getOrganizationId()]
        );

        if (managerRows.length === 0) {
          return NextResponse.json(
            {
              success: false,
              message: "Selected user is not an active Sourcing Manager.",
              code: "INVALID_SOURCING_MANAGER",
            },
            { status: 400 }
          );
        }
      }
    }

    const result = await transaction(async (client) => {
      // MT-05: resolved once per transaction, on this client.
      const orgId = await getOrganizationId(client);

      // ── Duplicate / returning-lead check, serialised per (org, phone) ───────
      // Lock FIRST (before any manager lock — order is always phone → manager),
      // then re-read. A concurrent submission of the same phone waits here until
      // the first commits, then sees its row and gets 409. Released on
      // COMMIT/ROLLBACK. Different phones use different keys and do not wait.
      await lockLeadPhone(client, orgId, String(phone));
      const priorLeads = await findPriorLeadsByPhone(client, orgId, String(phone));
      const verdict = judgePhoneDuplicate(priorLeads);
      if (verdict.duplicate) {
        return { duplicatePhone: verdict } as const;
      }
      // Reset per attempt so nothing leaks between calls of this closure.
      leadClassification = "UNIQUE";
      returningFromLeadId = null;
      returningFromLeadName = null;
      returningFromAssignedTo = null;
      // ≥ 24 h match: a RETURNING_LEAD only when the receptionist explicitly
      // ticked "Mark as Revisit"; the link is always the server-resolved row.
      if (verdict.olderMatch && isRevisit === true) {
        leadClassification = "RETURNING_LEAD";
        returningFromLeadId = verdict.olderMatch.id;
        returningFromLeadName = verdict.olderMatch.name;
        returningFromAssignedTo = verdict.olderMatch.assigned_to;
      }
      // Revisit ticked but the phone matched nothing older (the match was on alt
      // phone / email / name+address): re-validate the client's revisitLeadId —
      // same org, and more than 24 h old.
      if (isRevisit === true && leadClassification !== "RETURNING_LEAD" && revisitLeadId) {
        const fb = await findRevisitLead(client, orgId, revisitLeadId);
        if (fb && Number(fb.seconds_ago) >= 86400) {
          leadClassification = "RETURNING_LEAD";
          returningFromLeadId = fb.id;
          returningFromLeadName = fb.name;
          returningFromAssignedTo = fb.assigned_to;
        }
      }

      // P0-5 + assignee hardening (2026-12-08): resolve the assignee on the
      // server. The employee ID is authoritative; the name is a fallback for
      // callers that send none. Must be ONE active employee of THIS org with a
      // lead-owning role, else the request is rejected and nothing is written.
      // Previously the name lookup had no active filter and an unmatched name
      // was inserted as free text with a NULL user id.
      const resolution = await resolveLeadAssignee(client, orgId, {
        id: requestedAssigneeId,
        name: assignedTo,
      });
      if (!resolution.ok) {
        // Sentinel instead of throw so the transaction rolls back cleanly.
        return { assigneeError: resolution.code } as const;
      }
      const assignee = resolution.assignee;
      // Canonical display name from the users row, used for every write below.
      const assigneeName = assignee.name;
      const assignedToUserRow = {
        rows: [{ id: assignee.id, normalized_role: assignee.normalizedRole }],
      };

      // P0-6: Derive assigned_receptionist from the session, not from the body.
      // If the session role is receptionist AND they are also the primary
      // assignee (self-assign flow), mark them as the receptionist too.
      // If the session role is not receptionist, assigned_receptionist is NULL —
      // a receptionist cannot forge another receptionist's name into this field.
      const sessionIsReceptionist = sessionRole === "receptionist";
      const sessionNameLower = actorName.trim().toLowerCase();
      const assignedToLower = assigneeName.trim().toLowerCase();
      const effectiveAssignedReceptionist: string | null =
        sessionIsReceptionist && sessionNameLower && sessionNameLower === assignedToLower
          ? actorName.trim()
          : null;

      // Resolve name-based ownership to user IDs within this org.
      // These run inside the transaction so the lookups are consistent with
      // the INSERT and cannot race against a concurrent employee rename.
      // Rows where the name has no matching user get NULL (not an error).
      const [recepUserRow, siteHeadUserRow] = await Promise.all([
        effectiveAssignedReceptionist
          ? client.query(
              `SELECT id FROM users
               WHERE organization_id = $1
                 AND LOWER(TRIM(name)) = LOWER(TRIM($2))
                 AND deleted_at IS NULL
               ORDER BY is_active DESC, id ASC LIMIT 1`,
              [orgId, effectiveAssignedReceptionist]
            )
          : Promise.resolve({ rows: [] as { id: number }[] }),
        overseeing_site_head
          ? client.query(
              `SELECT id FROM users
               WHERE organization_id = $1
                 AND LOWER(TRIM(name)) = LOWER(TRIM($2))
                 AND deleted_at IS NULL
               ORDER BY is_active DESC, id ASC LIMIT 1`,
              [orgId, overseeing_site_head]
            )
          : Promise.resolve({ rows: [] as { id: number }[] }),
      ]);

      const assignedToUserId: number | null =
        assignedToUserRow.rows[0]?.id ?? null;

      // P1-6 / FIX-G / FIX-H: Receptionist assignment guard.
      // A receptionist may assign to themselves, or to a Sales Manager /
      // Senior Sales Manager / Site Head. Assignment to Admin, Super Admin,
      // Sourcing Manager, or another Receptionist is denied.
      if (sessionRole === "receptionist") {
        const isSelf = actorUserId !== null && assignedToUserId === actorUserId;
        const targetRole = assignedToUserRow.rows[0]?.normalized_role ?? "";
        if (!isSelf && !RECEPTIONIST_ASSIGNABLE_TARGETS.has(targetRole)) {
          return { forbiddenSelfAssign: true } as const;
        }
      }

      // ── Sequential walk-in queue logic ──────────────────────────────────────
      // Applies ONLY when a receptionist assigns to an SM/SSM/Site Head
      // (not to themselves). If the SM already has an unworked receptionist
      // lead, the new enquiry is queued rather than assigned immediately.
      const targetRole = assignedToUserRow.rows[0]?.normalized_role ?? "";
      const isReceptionistToSmPath =
        sessionRole === "receptionist" &&
        actorUserId !== null &&
        assignedToUserId !== null &&
        assignedToUserId !== actorUserId &&
        RECEPTIONIST_ASSIGNABLE_TARGETS.has(targetRole);

      let isQueuedAssignment = false;

      if (isReceptionistToSmPath) {
        // Advisory lock: serialize concurrent receptionist submissions for the same SM.
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext(concat('wiq_', $1::text, '_', $2::text)))`,
          [orgId, String(assignedToUserId)]
        );
        // Sales Managers bypass the busy rule while it is temporarily disabled;
        // Site Heads are still checked (see lib/salesManagerAvailability.ts).
        const eligible = await isAssigneeEligibleForHandover(client, assignedToUserId, orgId, targetRole);
        isQueuedAssignment = !eligible;
      }

      // CRITICAL: do NOT fall back to actorUserId here.
      // assigned_receptionist_user_id must remain NULL whenever assigned_receptionist
      // was not explicitly provided — i.e. when the receptionist assigned the lead to
      // another employee (Sales Manager / Site Head / etc.).
      // The previous `?? actorUserId` fallback was the root cause of the dual-ownership
      // bug: it stamped every receptionist-created lead with the receptionist's own ID
      // even when the lead was intentionally assigned to a different employee.
      const assignedReceptionistUserId: number | null =
        recepUserRow.rows[0]?.id ?? null;
      const overseeingSiteHeadUserId: number | null =
        siteHeadUserRow.rows[0]?.id ?? null;

      // Resolve the channel partner (find-or-create) in the same transaction as the
      // enquiry insert, so a failure here rolls back both. Non-CP sources are
      // skipped entirely — their cp_name is sub-source noise, not partner data.
      const channelPartnerId = isCpEnquiry
        ? await resolveChannelPartnerId(
          client,
          { cp_name, cp_company, cp_phone, source: effectiveSource },
          actorName
        )
        : null;

      // ── Route by the partner, not by the dropdown ───────────────────────────
      // The CP phone has now resolved to a partner row. If that partner is already
      // registered under a Sourcing Manager, THEY get the lead — whatever the form
      // sent. A partner belongs to one manager, so every lead they bring must land
      // on the same desk; letting a front-desk pick override that would scatter one
      // partner's leads across managers and break the "who brought us what" view.
      //
      // Checked here rather than trusting the client's pre-submit lookup, so a lead
      // routes correctly even from a stale form or a hand-rolled request.
      const partnerOwner =
        isCpEnquiry && channelPartnerId ? await resolvePartnerOwner(client, channelPartnerId) : null;

      const effectiveSourcingManagerId = partnerOwner?.id ?? requestedSourcingManagerId;
      const routedByPartner =
        !!partnerOwner && partnerOwner.id !== requestedSourcingManagerId;

      // When the enquiry is queued, clear the SM assignment — the lead sits with
      // no owner until processQueueForManager assigns it after the form submit.
      const effectiveAssignedTo   = isQueuedAssignment ? null : assigneeName;
      const effectiveAssignedToId = isQueuedAssignment ? null : assignedToUserId;
      const effectiveStatus       = isQueuedAssignment ? "Pending Assignment" : (status || "Assigned");

      const insertRes = await client.query(
        `INSERT INTO walkin_enquiries (
          name, phone, email, address, occupation, organization,
          budget, configuration, purpose, source,
          alt_phone, source_other, referral_name,
          cp_name, cp_company, cp_phone,
          loan_planned, assigned_to, assigned_receptionist, status,
          is_global_shared, overseeing_site_head,
          enquiry_date, auto_date_enabled, channel_partner_id,
          pin_code, city, preferred_location,
          sourcing_manager_id, sourcing_manager_assigned_at, sourcing_manager_assigned_by,
          organization_id,
          lead_classification, returning_from_lead_id,
          assigned_to_user_id, assigned_receptionist_user_id, overseeing_site_head_user_id,
          budget_unit, receptionist_submitted,
          site_location_id,
          assigned_by_user_id, assigned_by_name
        )
        VALUES (
          $1,  $2,  $3,  $4,  $5,  $6,
          $7,  $8,  $9,  $10,
          $11, $12, $13,
          $14, $15, $16,
          $17, $18, $19, $20,
          $21, $22,
          $23, $24, $25,
          $26, $27, $28,
          $29,
          CASE WHEN $29::int IS NULL THEN NULL ELSE now() END,
          CASE WHEN $29::int IS NULL THEN NULL ELSE $30 END,
          $31,
          $32, $33,
          $34, $35, $36, $37, $38, $39,
          $40, $41
        )
        RETURNING id`,
        [
          name,                               // $1
          phone,                              // $2
          email || "N/A",                     // $3
          address || "N/A",                   // $4
          occupation || "N/A",                // $5
          organization || "N/A",              // $6
          budget || "Pending",                // $7
          configuration || "N/A",             // $8
          purpose || "N/A",                   // $9
          effectiveSource,                    // $10
          alt_phone || null,                  // $11
          source_other || null,               // $12
          referral_name || null,              // $13
          cp_name || null,                    // $14
          cp_company || null,                 // $15
          cp_phone || null,                   // $16
          loan_planned || "Pending",          // $17
          effectiveAssignedTo,                // $18 — null when queued
          effectiveAssignedReceptionist,      // $19 — server-derived, never from body
          effectiveStatus,                    // $20 — "Pending Assignment" when queued
          is_global_shared || false,          // $21
          overseeing_site_head || null,       // $22
          enquiry_date || new Date().toISOString(), // $23
          auto_date_enabled ?? true,          // $24
          channelPartnerId,                   // $25
          // Left NULL rather than defaulted to "N/A": these feed a future
          // pincode/city match against channel partners, and a literal "N/A"
          // would look like a real area value to that query.
          pin_code || null,                   // $26
          city || null,                       // $27
          preferred_location || null,         // $28
          // Only meaningful for Channel Partner sources; every other source sends
          // null and the assigned_at/by columns stay NULL via the CASE above.
          // This is the *effective* manager — the registered partner's owner when
          // there is one, otherwise whoever the form selected.
          effectiveSourcingManagerId,         // $29
          actorName,                          // $30
          orgId,                              // $31
          leadClassification,                 // $32
          returningFromLeadId,                // $33
          effectiveAssignedToId,              // $34 — null when queued
          assignedReceptionistUserId,         // $35 — integer FK, may be null
          overseeingSiteHeadUserId,           // $36 — integer FK, may be null
          budget_unit || null,                // $37
          isReceptionistToSmPath,             // $38 — true for walk-in sequential pipeline
          effectiveSiteLocationId,            // $39 — site location FK (default-resolved)
          actorUserId,                        // $40 — who submitted this enquiry (session FK)
          actorName,                          // $41 — who submitted this enquiry (session name)
        ]
      );

      const newId = insertRes.rows[0].id;

      // A partner with no owner yet — typically one auto-created by this very
      // enquiry — is claimed by the manager the form selected, so their next lead
      // routes automatically via the branch above.
      if (isCpEnquiry && channelPartnerId && effectiveSourcingManagerId) {
        await claimPartnerForSourcingManager(
          client,
          channelPartnerId,
          effectiveSourcingManagerId,
          actorName
        );
      }

      if (isCpEnquiry) {
        await client.query(
          `INSERT INTO cp_assignment_history (
             lead_id,
             previous_sourcing_manager_id,
             new_sourcing_manager_id,
             assigned_by_user_id,
             assigned_by_name,
             assigned_by_role,
             action,
             assigned_at,
             organization_id
           )
           SELECT
             id,
             NULL,
             sourcing_manager_id,
             $2,
             $3,
             $4,
             'assigned',
             COALESCE(sourcing_manager_assigned_at, now()),
             organization_id
           FROM walkin_enquiries
           WHERE id = $1`,
          [newId, actorUserId, actorName, session?.role || null]
        );
      }

      // Always recalculate Sr. No. to maintain strictly chronological gapless order
      await recalculateSrNos(client);

      // Insert into queue when the SM is not yet eligible. The UNIQUE(lead_id)
      // constraint makes this idempotent in the unlikely event of a retry.
      if (isQueuedAssignment && assignedToUserId !== null) {
        await client.query(
          `INSERT INTO walk_in_assignment_queue
             (organization_id, lead_id, target_sm_user_id, target_sm_name)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (lead_id) DO NOTHING`,
          [orgId, newId, assignedToUserId, assigneeName]
        );
      }

      // Deal stage hook: record the lead_assigned event when directly assigned
      // (queued leads get their event when processQueueForManager assigns them).
      if (effectiveAssignedToId && !isQueuedAssignment) {
        await insertOutboxEvent(client, {
          lead_id: newId,
          event_type: "lead_assigned",
          event_ts: new Date().toISOString(),
          event_key: buildEventKey("lead_assigned", "walkin_enquiries", newId),
          actor_id: actorUserId ?? null,
          payload: { source: "receptionist_form", source_table: "walkin_enquiries", source_record_id: newId },
          organization_id: orgId,
        });
      }

      const finalRes = await client.query(
        "SELECT * FROM walkin_enquiries WHERE id = $1",
        [newId]
      );
      return { row: finalRes.rows[0], routedByPartner, partnerOwner, isQueuedAssignment, assigneeName };
    });

    // Duplicate phone within 24 h — decided under the (org, phone) lock.
    // Structured: the existing lead's id/date only for roles that can already
    // list this organization's leads (lib/enquirySubmitOutcome.ts).
    if (result && "duplicatePhone" in result && result.duplicatePhone) {
      const v = result.duplicatePhone;
      return NextResponse.json(
        buildDuplicateLeadBody({ reason: v.reason, message: v.message, existing: v.existing, sessionRole: session.role }),
        { status: 409 }
      );
    }

    // P1-6/FIX-G: receptionist tried to assign to someone other than themselves
    // (ID-based guard runs inside the transaction after the P0-5 user-ID lookup).
    if (result && "forbiddenSelfAssign" in result) {
      return NextResponse.json(
        { success: false, message: "Receptionists can only assign leads to themselves." },
        { status: 403 }
      );
    }

    // P0-5 + assignee hardening: unknown, inactive, ambiguous or non-assignable
    // assignee. INVALID_ASSIGNEE_ROLE keeps its original code and status.
    if (result && "assigneeError" in result && result.assigneeError) {
      return NextResponse.json(
        {
          success: false,
          message: ASSIGNEE_ERROR_MESSAGES[result.assigneeError],
          code: result.assigneeError,
        },
        { status: 422 }
      );
    }

    // ── Realtime: push a "lead.created" broadcast so the assigned SM's client
    // refreshes the notification feed without waiting for the next poll.
    // For revisit leads this also triggers the "revisit_lead" notification
    // kind which the feed derives from lead_classification = 'RETURNING_LEAD'.
    // Fire-and-forget: a failed broadcast is not worse than the previous
    // poll-only behaviour — it just means the SM sees the notification on the
    // next poll cycle rather than immediately.
    const broadcastOrgId = result.row?.organization_id;
    if (broadcastOrgId) {
      broadcastToOrg(broadcastOrgId, "lead.created", {
        leadId: result.row.id,
        leadClassification,
        assignedTo: result.row.assigned_to ?? null,
      }).catch(() => {/* fire-and-forget */ });

      // FCM push: notify all users with registered devices in this org
      pushNewLead(broadcastOrgId, {
        id: result.row.id,
        name: result.row.name,
        srNo: result.row.sr_no ?? null,
      }).catch(() => {/* fire-and-forget */});
    }

    // ── WhatsApp: tell the Sourcing Manager the lead landed on ───────────────
    // sourcing_manager_id on the saved row is the EFFECTIVE manager — the
    // partner's registered owner when there is one, otherwise the form's pick
    // (see effectiveSourcingManagerId above). So this always pages whoever the
    // lead actually went to, not whoever the receptionist happened to select.
    //
    // result.row is used rather than result.partnerOwner because the latter
    // carries only {id, name} and is null whenever the routing came from the
    // form pick — relying on it would silently skip half the cases.
    //
    // Fires after COMMIT, never awaited. A failure here cannot fail the enquiry.
    if (isCpEnquiry && result.row?.sourcing_manager_id) {
      notifyCpLeadAssigned({ lead: result.row, loggedBy: actorName });
    }

    // ── Confirmation email: notify the customer their enquiry was received ────
    // Fires after COMMIT, never awaited. An SMTP failure here cannot fail the
    // enquiry. The org name is fetched so the email names the actual company
    // rather than a hard-coded fallback.
    if (isValidRecipient(result.row?.email)) {
      (async () => {
        try {
          const orgRows = await query(
            "SELECT name FROM organizations WHERE id = $1",
            [orgIdForCheck]
          ) as any[];
          const orgName: string = orgRows[0]?.name ?? "Bhoomi Dwellers";
          await EmailService.sendEnquiryConfirmation(
            result.row.email,
            {
              clientName: result.row.name,
              orgName,
              assignedTo: result.isQueuedAssignment ? null : (result.row.assigned_to ?? null),
            },
            {}
          );
        } catch (err) {
          console.error(
            "[email] enquiry confirmation failed:",
            err instanceof Error ? err.message : String(err)
          );
        }
      })();
    }

    return NextResponse.json(
      {
        success: true,
        data: result.row,
        // Surfaced so the receptionist is told the lead went somewhere other than
        // the manager shown in the form, rather than discovering it later.
        routedByPartner: result.routedByPartner,
        routedTo: result.partnerOwner?.name ?? null,
        // Revisit-lead metadata — the receptionist gets a distinct toast, and
        // the admin/sales dashboards can show a green highlight.
        leadClassification,
        returningFromLeadId,
        returningFromLeadName,
        returningFromAssignedTo,
        // Sequential queue status: "pending" means the SM was busy and the lead
        // was queued; "assigned" means it was handed to the SM immediately.
        assignmentStatus: result.isQueuedAssignment ? "pending" : "assigned",
        // Only present for pending: the intended manager's name for display.
        pendingSmName: result.isQueuedAssignment ? result.assigneeName : null,
      },
      { status: 201 }
    );
  } catch (error: any) {
    // Never return the raw error text: it can carry SQL, constraint and column
    // names. Details go to the server log only.
    if (isLeadLockTimeoutError(error)) {
      console.warn("POST Enquiry: phone lock wait exceeded", { timeoutMs: (error as any).timeoutMs });
      const body = buildLockTimeoutBody();
      return NextResponse.json(body, { status: 503, headers: { "Retry-After": String(body.retryAfterSeconds) } });
    }
    console.error("POST Enquiry Error:", error);
    if (isDbError(error)) {
      const body = buildDbUnavailableBody();
      return NextResponse.json(body, { status: 503, headers: { "Retry-After": String(body.retryAfterSeconds) } });
    }
    return NextResponse.json(buildFailedBody(), { status: 500 });
  }
}
