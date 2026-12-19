// lib/siteVisitInsightsDb.ts — server side of Site Visit & Customer Insights.
//
// Access model (all enforced here, never trusted from the client):
//   • Organization: every read and write is scoped to the session's organization;
//     a lead or report in another tenant is indistinguishable from a missing one (404).
//   • Lead: the caller must be allowed to work the lead — admin / site head
//     org-wide, everyone else only on leads they own (canEditLead), and only in
//     a role that fills visit reports at all.
//   • Report: drafts are private to their author; a submitted report can be
//     edited by its author or an admin / site head.
//   • Financial profile: only admin / site head, the lead's owner, or the
//     report's author — and never a receptionist. For everyone else it is not
//     returned and any financial input they send is ignored.
import type { PoolClient } from "pg";
import { query, transaction } from "@/lib/db";
import { canEditLead } from "@/lib/leadAuth";
import { insertOutboxEvent, buildEventKey } from "@/lib/dealStageOutbox";
import { processQueueForManager } from "@/lib/walkInQueue";
import {
  canUseSiteVisitInsights, isFinancialRole, isOrgWideRole, legacyLeadColumns, timelineMessage, normalizeSvRole,
  type FlatEntry, type Financials, type Money, type ReportInput,
} from "@/lib/siteVisitInsights";
import {
  leadEnquiryValues, parseLeadBudget, sameEnquiryValue, displayEnquiryValue, enquiryLeadColumns, auditText,
  type EnquiryContext, type EnquiryCorrections, type EnquiryEditable, type EnquiryField,
} from "@/lib/enquiryDetails";
import { resolvePhone } from "@/lib/phoneAccess";
import { postReportFeedback, touchReportFeedback } from "@/lib/cpFeedbackReport";
import { canCreateCpFeedback, loadThread, makeViewer, notifyThread } from "@/lib/cpFeedback";
import { broadcastReminderCreated } from "@/lib/reminderEvents";

/** Closed / Closing (any casing) and Lost leads are read-only. */
export const isLockedLead = (lead: { status?: unknown; is_lost_lead?: unknown }) =>
  !!lead.is_lost_lead || ["closing", "closed"].includes(String(lead.status ?? "").trim().toLowerCase());

/**
 * Section 6 (internal sales feedback: assessment, objections, next action,
 * SM comments, supervisor) is not for receptionists — except on a report
 * they wrote themselves, which only echoes back their own input.
 */
const canSeeInternal = (v: Viewer, authorId: number | null | undefined) =>
  normalizeSvRole(v.role) !== "receptionist" || (v.userId != null && Number(authorId) === v.userId);

/** site_visits.role in the labels the retired Sales Form and the calendar wrote. */
const LEGACY_ROLE_LABEL: Record<string, string> = {
  admin: "Admin", "site head": "Site Head", "sales manager": "Sales Manager",
  "senior sales manager": "Senior Sales Manager", receptionist: "Receptionist",
};
const SUPERVISOR_ROLES = ["admin", "site head", "sales manager", "senior sales manager"];

export type Viewer = { userId: number | null; role: string; name: string; orgId: string };

export class SvError extends Error {
  constructor(public status: number, message: string, public code: string, public errors?: Record<string, string>) {
    super(message);
  }
}

type Db = Pick<PoolClient, "query">;
const rowsOf = async (db: Db | null, sql: string, params: unknown[]) =>
  db ? (await db.query(sql, params)).rows : await query(sql, params);

// ── Lead ────────────────────────────────────────────────────────────────────
const LEAD_COLS = `id, name, source, preferred_location, location, configuration, budget, status, is_lost_lead,
  assigned_to_user_id, assigned_receptionist_user_id, overseeing_site_head_user_id,
  assigned_to, assigned_receptionist, overseeing_site_head,
  receptionist_submitted, sales_form_submitted_at, organization_id,
  phone, alt_phone, email, address, occupation, pin_code, city, budget, purpose, loan_planned,
  site_location_id, source_other, referral_name, cp_name, cp_company, cp_phone, sourcing_manager_id,
  to_char(enquiry_date, 'YYYY-MM-DD') AS enquiry_date_text, assigned_at`;

async function loadLead(db: Db | null, v: Viewer, leadId: number, lock = false) {
  const rows = await rowsOf(db,
    `SELECT ${LEAD_COLS} FROM walkin_enquiries WHERE id = $1 AND organization_id = $2${lock ? " FOR UPDATE" : ""}`,
    [leadId, v.orgId]);
  const lead = rows[0];
  if (!lead) throw new SvError(404, "Lead not found.", "NOT_FOUND");
  if (!canUseSiteVisitInsights(v.role)) throw new SvError(403, "Your role cannot use site visit reports.", "FORBIDDEN");
  const ok = canEditLead({ sessionRole: v.role, sessionUserId: v.userId, sessionName: v.name, lead });
  // Same answer as a missing lead, so ids cannot be probed.
  if (!ok) throw new SvError(404, "Lead not found.", "NOT_FOUND");
  return lead;
}

const canSeeFinancials = (v: Viewer, lead: any, authorId?: number | null) =>
  isFinancialRole(v.role) && (
    isOrgWideRole(v.role) ||
    (v.userId != null && (Number(lead.assigned_to_user_id) === v.userId || Number(authorId) === v.userId))
  );

// Submitted reports are permanently immutable. Only the author can edit their own draft.
const canEditReport = (v: Viewer, report: any) =>
  report.status === "draft" && v.userId != null && Number(report.created_by_id) === v.userId;

// ── Row ⇄ DTO ───────────────────────────────────────────────────────────────
const money = (amount: any, unit: any): Money => ({ amount: amount == null ? null : Number(amount), unit: unit ?? null });

function flatDto(f: any): FlatEntry {
  return {
    id: f.id, inventoryUnitId: f.inventory_unit_id, wing: f.wing ?? "", flatNo: f.flat_no ?? "",
    configuration: f.configuration, configurationOther: f.configuration_other ?? "",
    flatPreferences: f.flat_preferences ?? [], flatPreferencesOther: f.flat_preferences_other ?? "",
    customerComments: f.customer_comments ?? "",
    quotedPrice: money(f.quoted_price_amount, f.quoted_price_unit),
    offeredUnitId: f.offered_unit_id, offeredWing: f.offered_wing ?? "", offeredFlatNo: f.offered_flat_no ?? "",
    customerOffer: money(f.customer_offer_amount, f.customer_offer_unit),
  };
}

function financialDto(f: any | undefined): Financials | null {
  if (!f) return null;
  return {
    notDisclosed: !!f.not_disclosed, workProfile: f.work_profile, jobLocation: f.job_location ?? "",
    monthlyIncome: money(f.monthly_income_amount, f.monthly_income_unit),
    loanEligibility: f.loan_eligibility, cibilScore: f.cibil_score, preferredBank: f.preferred_bank,
  };
}

function reportDto(r: any, flats: any[], fin: any | undefined, history: any[], v: Viewer, lead: any, reminder?: any) {
  const finOk = canSeeFinancials(v, lead, r.created_by_id);
  const internalOk = canSeeInternal(v, r.created_by_id);
  const report: ReportInput = {
    projectId: r.project_id, projectName: r.project_name ?? "",
    visitDate: r.visit_date_text,
    duration: { value: r.duration_value == null ? null : Number(r.duration_value), unit: r.duration_unit },
    otherProjectVisited: r.other_project_visited ?? null,
    otherProjectName: r.other_project_name ?? "",
    flats: flats.map(flatDto),
    directionVastu: r.direction_vastu ?? [], buildingPreferences: r.building_preferences ?? [],
    buildingPreferencesOther: r.building_preferences_other ?? "", preferredView: r.preferred_view ?? "",
    futurePreferredLocation: r.future_preferred_location ?? "", previousSiteVisits: r.previous_site_visits ?? "",
    developerConnection: r.developer_connection, competitorPlans: r.competitor_plans ?? [],
    competitorDetails: r.competitor_details ?? "",
    customerBudget: money(r.customer_budget_amount, r.customer_budget_unit),
    ownContribution: money(r.own_contribution_amount, r.own_contribution_unit),
    specialOffers: r.special_offers ?? "", registrationPlan: r.registration_plan,
    financials: (finOk ? financialDto(fin) : null) ?? { notDisclosed: false, workProfile: null, jobLocation: "", monthlyIncome: { amount: null, unit: "thousand" }, loanEligibility: null, cibilScore: null, preferredBank: null },
    decisionMakerName: r.decision_maker_name ?? "", familyMembers: r.family_members,
    currentResidence: r.current_residence, desiredConfigurations: r.desired_configurations ?? [],
    useType: r.use_type ?? null, planningPurchase: r.planning_purchase ?? null, loanPlanned: r.loan_planned ?? null,
    bankerConnected: r.banker_connected ?? "", jobDesignation: r.job_designation ?? "",
    // Section 6 is filtered here, server-side, so it never reaches a receptionist's browser.
    supervisorUserId: internalOk ? r.supervisor_user_id : null,
    smAssessment: internalOk ? r.sm_assessment : null,
    objections: internalOk ? r.objections ?? [] : [],
    objectionOther: internalOk ? r.objection_other ?? "" : "",
    nextAction: r.next_action ?? null,
    notifyFollowup: r.notify_followup === true,
    callbackAt: r.callback_at ? new Date(r.callback_at).toISOString() : null,
    smComments: internalOk ? r.sm_comments ?? "" : "",
    nextVisitPlanned: r.next_visit_planned, nextVisitAt: r.next_visit_at ? new Date(r.next_visit_at).toISOString() : null,
    followupRemarks: r.followup_remarks ?? "",
  };
  return {
    id: r.id as number,
    status: r.status as "draft" | "submitted",
    createdBy: { id: r.created_by_id as number | null, name: r.created_by_name as string },
    supervisorName: internalOk ? r.supervisor_name ?? null : null,
    createdAt: r.created_at, updatedAt: new Date(r.updated_at).toISOString(), submittedAt: r.submitted_at,
    canEdit: canEditReport(v, r),
    financialsVisible: finOk,
    internalVisible: internalOk,
    report,
    /** The walk-in enquiry as this report saw it, and what it corrected (see 2026-12-08 migration). */
    enquirySnapshot: (r.enquiry_snapshot ?? null) as EnquirySnapshot | null,
    priceHistory: history.map((h) => ({
      id: h.id, field: h.field, flatId: h.flat_id, flatLabel: h.flat_label,
      old: money(h.old_amount, h.old_unit), new: money(h.new_amount, h.new_unit),
      changedBy: h.changed_by_name, changedAt: h.changed_at,
    })),
    linkedReminder: reminder ? {
      id: reminder.id as number,
      reminderType: reminder.reminder_type as string,
      remindAt: new Date(reminder.remind_at).toISOString(),
      status: reminder.status as string,
      note: (reminder.note as string | null) ?? null,
    } : null,
  };
}
export type ReportDto = ReturnType<typeof reportDto>;

const REPORT_SELECT = `SELECT r.*, to_char(r.visit_date, 'YYYY-MM-DD') AS visit_date_text, s.name AS supervisor_name
  FROM site_visit_reports r LEFT JOIN users s ON s.id = r.supervisor_user_id AND s.organization_id = r.organization_id`;

async function loadReports(db: Db | null, v: Viewer, lead: any, onlyId?: number): Promise<ReportDto[]> {
  // Submitted reports, plus the caller's own drafts. Other people's drafts stay private.
  const reports = await rowsOf(db,
    `${REPORT_SELECT}
      WHERE r.organization_id = $1 AND r.lead_id = $2
        AND (r.status = 'submitted' OR r.created_by_id = $3)
        ${onlyId ? "AND r.id = $4" : ""}
      ORDER BY r.visit_date DESC, r.id DESC`,
    onlyId ? [v.orgId, lead.id, v.userId ?? -1, onlyId] : [v.orgId, lead.id, v.userId ?? -1]);
  if (reports.length === 0) return [];
  const ids = reports.map((r: any) => r.id);
  const reads = [
    `SELECT * FROM site_visit_report_flats WHERE organization_id = $1 AND report_id = ANY($2::int[]) ORDER BY position, id`,
    `SELECT * FROM site_visit_financials WHERE organization_id = $1 AND report_id = ANY($2::int[])`,
    `SELECT * FROM site_visit_price_history WHERE organization_id = $1 AND report_id = ANY($2::int[]) ORDER BY changed_at, id`,
  ];
  // Pool reads run in parallel (each is a Neon round trip); inside a transaction
  // they share one client, which must not be given overlapping queries.
  const [flats, fins, hist] = db
    ? [await rowsOf(db, reads[0], [v.orgId, ids]), await rowsOf(db, reads[1], [v.orgId, ids]), await rowsOf(db, reads[2], [v.orgId, ids])]
    : await Promise.all(reads.map((sql) => rowsOf(null, sql, [v.orgId, ids])));
  // Fetch auto-created reminders linked by source_report_id; silently skip if
  // the column was not yet added (migration pending on this branch).
  //
  // A plain try/catch is only safe here when `db` is null (a standalone pool
  // query). When `db` is the shared client of an open transaction (saveReport
  // passes its `c`), a missing-column error aborts the whole Postgres
  // transaction — every later statement on that connection then fails with
  // 25P02, and COMMIT on an aborted transaction is silently downgraded to a
  // ROLLBACK by Postgres without the pg driver raising anything, so the
  // caller sees "success" while nothing was actually saved. A SAVEPOINT keeps
  // a missing column from taking the rest of the transaction down with it.
  let reminders: any[] = [];
  const remindersSql = `SELECT * FROM lead_reminders WHERE organization_id = $1 AND source_report_id = ANY($2::int[]) AND status = 'pending'`;
  if (db) {
    try {
      await db.query(`SAVEPOINT sp_reminders_read`);
      reminders = (await db.query(remindersSql, [v.orgId, ids])).rows;
      await db.query(`RELEASE SAVEPOINT sp_reminders_read`);
    } catch {
      await db.query(`ROLLBACK TO SAVEPOINT sp_reminders_read`).catch(() => {});
    }
  } else {
    try {
      reminders = await query(remindersSql, [v.orgId, ids]);
    } catch { /* source_report_id column not yet migrated */ }
  }
  return reports.map((r: any) => reportDto(
    r,
    flats.filter((f: any) => f.report_id === r.id),
    fins.find((f: any) => f.report_id === r.id),
    hist.filter((h: any) => h.report_id === r.id),
    v, lead,
    reminders.find((rem: any) => rem.source_report_id === r.id),
  ));
}

// ── Walk-in enquiry details ─────────────────────────────────────────────────
export type EnquirySnapshot = {
  schemaVersion: 1;
  revision: number;
  capturedAt: string;
  original: EnquiryEditable;
  corrections: Partial<Record<EnquiryField, { from: unknown; to: unknown; at: string; by: string }>>;
  pending: boolean;
};

export type EnquiryCorrectionRow = {
  field: EnquiryField; oldValue: string | null; newValue: string | null;
  changedBy: string; changedAt: string; reportId: number | null;
};

/** Undefined table/column = the 2026-12-08 migration has not run here yet: show no history rather than fail the form. */
const missingSchema = (err: unknown) => ["42P01", "42703"].includes((err as any)?.code);

async function loadEnquiryBlock(v: Viewer, lead: any) {
  const actor = { _id: v.userId, name: v.name, role: v.role };
  // phoneAccess's CP check looks for the sales manager under this name.
  const record = { ...lead, assigned_sales_manager_id: lead.assigned_to_user_id };
  const [loc, log, history, mobile, altMobile, cpPhone] = await Promise.all([
    lead.site_location_id == null ? Promise.resolve([]) : query(
      `SELECT COALESCE(NULLIF(TRIM(display_name), ''), name) AS name FROM site_locations WHERE id = $1 AND organization_id = $2`,
      [lead.site_location_id, v.orgId]),
    query(
      `SELECT assigned_by, assigned_at FROM lead_assignment_logs WHERE lead_id = $1 AND organization_id = $2
        ORDER BY assigned_at DESC NULLS LAST, id DESC LIMIT 1`, [lead.id, v.orgId]),
    query(
      `SELECT field, old_value, new_value, changed_by_name, changed_at, report_id FROM lead_enquiry_corrections
        WHERE organization_id = $1 AND lead_id = $2 ORDER BY changed_at DESC, id DESC LIMIT 100`, [v.orgId, lead.id],
    ).catch((err) => { if (missingSchema(err)) return []; throw err; }),
    resolvePhone(actor, record, "LEAD_PHONE", v.orgId, lead.phone),
    resolvePhone(actor, record, "LEAD_PHONE", v.orgId, lead.alt_phone),
    resolvePhone(actor, record, "CP_LINKED_LEAD", v.orgId, lead.cp_phone),
  ]);
  const t = (x: unknown) => (x == null || String(x).trim() === "" ? null : String(x).trim());
  const iso = (x: unknown) => (x ? new Date(x as string).toISOString() : null);
  const context: EnquiryContext = {
    mobile: t(mobile), altMobile: t(altMobile), siteLocation: t(loc[0]?.name),
    source: t(lead.source), sourceOther: t(lead.source_other), referralName: t(lead.referral_name),
    cpName: t(lead.cp_name), cpCompany: t(lead.cp_company), cpPhone: t(cpPhone),
    enquiryDate: lead.enquiry_date_text ?? null,
    assignedTo: t(lead.assigned_to), assignedBy: t(log[0]?.assigned_by),
    assignedAt: iso(lead.assigned_at ?? log[0]?.assigned_at),
  };
  const budget = parseLeadBudget(lead.budget);
  return {
    values: leadEnquiryValues(lead),
    /** A stored budget the min / max fields cannot represent (legacy free text), shown as-is. */
    budgetUnparsed: budget.parsed ? null : budget.raw,
    context,
    canCorrect: !isLockedLead(lead),
    corrections: history.map((h: any): EnquiryCorrectionRow => ({
      field: h.field, oldValue: h.old_value, newValue: h.new_value, changedBy: h.changed_by_name,
      changedAt: new Date(h.changed_at).toISOString(), reportId: h.report_id,
    })),
  };
}

// ── Public reads ────────────────────────────────────────────────────────────
export async function getLeadReports(v: Viewer, leadId: number) {
  const lead = await loadLead(null, v, leadId);
  const [reports, enquiry] = await Promise.all([loadReports(null, v, lead), loadEnquiryBlock(v, lead)]);
  const submitted = reports.filter((r) => r.status === "submitted").length;
  return {
    lead: {
      id: lead.id, name: lead.name,
      // Section 5 shows these from the lead itself; they are never copied into the report.
      enquirySource: lead.source ?? null,
      preferredLocation: lead.preferred_location || lead.location || null,
      configuration: lead.configuration ?? null,
      locked: isLockedLead(lead),
    },
    enquiry,
    reports,
    permissions: {
      canCreate: !isLockedLead(lead),
      // For a new report the caller is its author.
      canSeeFinancials: canSeeFinancials(v, lead, v.userId),
      canSeeInternal: canSeeInternal(v, v.userId),
    },
    suggestedVisitCount: submitted + 1,
  };
}

export async function getOptions(v: Viewer) {
  if (!canUseSiteVisitInsights(v.role)) throw new SvError(403, "Your role cannot use site visit reports.", "FORBIDDEN");
  const [projects, units, employees] = await Promise.all([
    query(`SELECT id, name FROM inventory_projects WHERE organization_id = $1 AND deleted_at IS NULL ORDER BY name`, [v.orgId]),
    query(`SELECT id, project_id, project_name, tower, wing, flat_no, unit_type, floor, status
             FROM inventory_units WHERE organization_id = $1 AND deleted_at IS NULL
            ORDER BY project_name, COALESCE(wing, tower), floor, flat_no`, [v.orgId]),
    // Same rule saveReport enforces for supervisor_user_id.
    query(`SELECT id, name, role FROM users
            WHERE organization_id = $1 AND is_active IS NOT FALSE
              AND REPLACE(LOWER(TRIM(role)), '_', ' ') = ANY($2::text[])
            ORDER BY name`, [v.orgId, SUPERVISOR_ROLES]),
  ]);
  return { projects, units, employees };
}

// ── Save ────────────────────────────────────────────────────────────────────
/**
 * Every id the report points at must be live, in the caller's organization and
 * consistent: the project not deleted, each flat shown / offered a non-deleted
 * unit of the selected project, the supervisor an active admin / site head /
 * (senior) sales manager.
 *
 * References the report ALREADY holds are grandfathered: a unit deleted, or a
 * supervisor deactivated, after the visit must not make the old report
 * impossible to edit. Only new or changed references are checked.
 */
async function assertOwnedRefs(c: PoolClient, v: Viewer, input: ReportInput, existing: any | null, oldFlats: any[]) {
  const errors: Record<string, string> = {};
  const held = new Set<number>(oldFlats.flatMap((f: any) => [f.inventory_unit_id, f.offered_unit_id]).filter((x: any) => x != null).map(Number));
  const projectChanged = input.projectId != null && Number(existing?.project_id) !== input.projectId;
  if (projectChanged) {
    const p = await c.query(
      `SELECT 1 FROM inventory_projects WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`, [input.projectId, v.orgId]);
    if (p.rows.length === 0) errors.projectId = "Unknown or deleted project.";
  }
  const fresh = [...new Set(input.flats.flatMap((f) => [f.inventoryUnitId, f.offeredUnitId]).filter((x): x is number => x != null))]
    .filter((id) => !held.has(id));
  if (fresh.length) {
    const u = await c.query(
      `SELECT id, project_id FROM inventory_units WHERE id = ANY($1::int[]) AND organization_id = $2 AND deleted_at IS NULL`,
      [fresh, v.orgId]);
    const found = new Map<number, number | null>(u.rows.map((r: any) => [Number(r.id), r.project_id == null ? null : Number(r.project_id)]));
    input.flats.forEach((f, i) => {
      for (const id of [f.inventoryUnitId, f.offeredUnitId]) {
        if (id == null || held.has(id)) continue;
        if (!found.has(id)) errors[`flats.${i}.flatNo`] = "This flat is not in your inventory (or was deleted).";
        else if (input.projectId != null && found.get(id) !== input.projectId) {
          errors[`flats.${i}.flatNo`] = "This flat is not in the selected project.";
        }
      }
    });
    if (Object.keys(errors).some((k) => k.startsWith("flats."))) errors.flats = "Check the flats: each must be a live unit of the selected project.";
  }
  if (input.supervisorUserId != null && Number(existing?.supervisor_user_id) !== input.supervisorUserId) {
    const s = await c.query(
      `SELECT 1 FROM users WHERE id = $1 AND organization_id = $2 AND is_active IS NOT FALSE
          AND REPLACE(LOWER(TRIM(role)), '_', ' ') = ANY($3::text[])`,
      [input.supervisorUserId, v.orgId, SUPERVISOR_ROLES]);
    if (s.rows.length === 0) errors.supervisorUserId = "Pick an active admin, site head or sales manager.";
  }
  if (Object.keys(errors).length) throw new SvError(400, "Please check the highlighted fields.", "VALIDATION", errors);
}

const REPORT_COLS = [
  "project_id", "project_name", "visit_date", "duration_value", "duration_unit", "other_project_visited", "other_project_name",
  "direction_vastu", "building_preferences", "building_preferences_other", "preferred_view", "future_preferred_location",
  "previous_site_visits", "developer_connection", "competitor_plans", "competitor_details",
  "customer_budget_amount", "customer_budget_unit", "own_contribution_amount", "own_contribution_unit",
  "special_offers", "registration_plan", "decision_maker_name", "family_members", "current_residence",
  "desired_configurations", "supervisor_user_id", "sm_assessment", "objections", "objection_other", "next_action",
  "notify_followup", "callback_at",
  "sm_comments", "next_visit_planned", "next_visit_at", "followup_remarks",
  "use_type", "planning_purchase", "loan_planned",
  "banker_connected", "job_designation",
] as const;

const nz = (s: string) => (s ? s : null);
function reportValues(i: ReportInput): unknown[] {
  return [
    i.projectId, nz(i.projectName), i.visitDate, i.duration.value, i.duration.unit, i.otherProjectVisited, nz(i.otherProjectName),
    i.directionVastu, i.buildingPreferences, nz(i.buildingPreferencesOther), nz(i.preferredView), nz(i.futurePreferredLocation),
    nz(i.previousSiteVisits), i.developerConnection, i.competitorPlans, nz(i.competitorDetails),
    i.customerBudget.amount, i.customerBudget.unit, i.ownContribution.amount, i.ownContribution.unit,
    nz(i.specialOffers), i.registrationPlan, nz(i.decisionMakerName), i.familyMembers, i.currentResidence,
    i.desiredConfigurations, i.supervisorUserId, i.smAssessment, i.objections, nz(i.objectionOther), i.nextAction,
    i.notifyFollowup, i.callbackAt ?? null,
    nz(i.smComments), i.nextVisitPlanned, i.nextVisitPlanned ? i.nextVisitAt : null, nz(i.followupRemarks),
    i.useType, i.planningPurchase, i.loanPlanned,
    nz(i.bankerConnected), nz(i.jobDesignation),
  ];
}

function flatValues(f: FlatEntry): unknown[] {
  return [
    f.inventoryUnitId, nz(f.wing), nz(f.flatNo), f.configuration, nz(f.configurationOther), f.flatPreferences,
    nz(f.flatPreferencesOther), nz(f.customerComments), f.quotedPrice.amount, f.quotedPrice.unit,
    f.offeredUnitId, nz(f.offeredWing), nz(f.offeredFlatNo), f.customerOffer.amount, f.customerOffer.unit,
  ];
}
const FLAT_COLS = [
  "inventory_unit_id", "wing", "flat_no", "configuration", "configuration_other", "flat_preferences",
  "flat_preferences_other", "customer_comments", "quoted_price_amount", "quoted_price_unit",
  "offered_unit_id", "offered_wing", "offered_flat_no", "customer_offer_amount", "customer_offer_unit",
] as const;

const sameMoney = (a: Money, b: Money) =>
  (a.amount == null && b.amount == null) || (a.amount != null && b.amount != null && Number(a.amount) === Number(b.amount) && a.unit === b.unit);
const flatLabel = (f: { wing?: string | null; flatNo?: string | null; flat_no?: string | null }, i: number) =>
  [f.wing, f.flatNo ?? f.flat_no].filter(Boolean).join("-") || `Flat ${i + 1}`;

/** Key-order-independent JSON, so a DTO read back from the database compares equal to the input. */
const stable = (x: unknown): string =>
  Array.isArray(x) ? `[${x.map(stable).join(",")}]`
    : x && typeof x === "object" ? `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stable((x as any)[k])}`).join(",")}}`
    : JSON.stringify(x ?? null);
/** Same report content, ignoring flat row ids and the financial profile (which
 *  is not echoed to every author, and never differs between double-clicks). */
const sameReportContent = (a: ReportInput, b: ReportInput) => {
  const strip = (r: ReportInput) => ({ ...r, financials: null, flats: r.flats.map(({ id: _id, ...f }) => f) });
  return stable(strip(a)) === stable(strip(b));
};

export async function saveReport(args: {
  v: Viewer; leadId: number; reportId?: number; input: ReportInput;
  action: "draft" | "submit"; expectedUpdatedAt?: string | null;
  /** Corrections to the walk-in enquiry, already validated by normalizeEnquiryCorrections. */
  enquiry?: EnquiryCorrections;
}): Promise<ReportDto> {
  const { v, leadId, action } = args;
  let input = args.input;
  // The CP Feedback message created by this save, pushed only after commit.
  let reportMessageId: string | null = null;
  // The reminder auto-created on submit, broadcast after commit.
  let autoReminderRow: any = null;
  let autoReminderLead: any = null;
  const saved = await transaction(async (c) => {
    // Lead row lock: the same lock the Closing / Lost transitions take, so a
    // report cannot land on a lead that is being closed at the same moment.
    const lead = await loadLead(c, v, leadId, true);
    if (isLockedLead(lead)) {
      throw new SvError(403, "This lead is closed or lost; its visit reports are read-only.", "LEAD_LOCKED");
    }

    let reportId = args.reportId;
    if (reportId == null && action === "submit") {
      // Double-submit guard. The lead row lock above serialises concurrent
      // requests, so a second click waits here, then finds the report the first
      // one just submitted (same author, lead and visit date, seconds ago) and
      // gets that report back instead of a duplicate report, note and event.
      const dup = await c.query(
        `SELECT id FROM site_visit_reports
          WHERE organization_id = $1 AND lead_id = $2 AND created_by_id = $3 AND status = 'submitted'
            AND visit_date = $4 AND submitted_at > NOW() - INTERVAL '20 seconds'
          ORDER BY id DESC LIMIT 1`,
        [v.orgId, leadId, v.userId, input.visitDate]);
      if (dup.rows[0]) {
        const [dto] = await loadReports(c, v, lead, dup.rows[0].id);
        // Only an identical payload is a duplicate; a different report for the
        // same day is a real second report and is saved normally.
        if (dto && sameReportContent(dto.report, input)) return dto;
      }
    }
    if (reportId == null && v.userId != null) {
      // Save Draft resumes the author's open draft, and a direct Submit turns
      // that draft into the report, so a draft is never left behind (and the
      // one-draft-per-author unique index is never hit).
      const d = await c.query(
        `SELECT id FROM site_visit_reports WHERE organization_id = $1 AND lead_id = $2 AND created_by_id = $3 AND status = 'draft'`,
        [v.orgId, leadId, v.userId]);
      reportId = d.rows[0]?.id;
    }

    let existing: any = null;
    if (reportId != null) {
      const r = await c.query(
        `SELECT *, to_char(visit_date, 'YYYY-MM-DD') AS visit_date_text FROM site_visit_reports
          WHERE id = $1 AND organization_id = $2 AND lead_id = $3 FOR UPDATE`, [reportId, v.orgId, leadId]);
      existing = r.rows[0];
      // Another author's draft is invisible, not forbidden.
      if (!existing || (existing.status === "draft" && Number(existing.created_by_id) !== v.userId)) {
        throw new SvError(404, "Report not found.", "NOT_FOUND");
      }
      if (!canEditReport(v, existing)) throw new SvError(403, "Only the author or an admin can edit this report.", "FORBIDDEN");
      if (args.expectedUpdatedAt && new Date(existing.updated_at).toISOString() !== new Date(args.expectedUpdatedAt).toISOString()) {
        throw new SvError(409, "This report was changed by someone else. Reload to see the latest version.", "STALE");
      }
      if (existing.status === "submitted" && action === "draft") {
        throw new SvError(409, "This report is already submitted; save your changes with Update Report.", "ALREADY_SUBMITTED");
      }
    }

    const oldFlats = existing
      ? (await c.query(`SELECT * FROM site_visit_report_flats WHERE report_id = $1 AND organization_id = $2`, [reportId, v.orgId])).rows
      : [];
    await assertOwnedRefs(c, v, input, existing, oldFlats);
    if (existing && !canSeeInternal(v, existing.created_by_id)) {
      // Someone who was never shown Section 6 cannot blank or rewrite it.
      input = {
        ...input, supervisorUserId: existing.supervisor_user_id, smAssessment: existing.sm_assessment,
        objections: existing.objections ?? [], objectionOther: existing.objection_other ?? "",
        nextAction: existing.next_action, smComments: existing.sm_comments ?? "",
      };
    }

    const wasSubmitted = existing?.status === "submitted";
    const nowSubmitted = action === "submit";
    const vals = reportValues(input);

    // ── Walk-in enquiry corrections ──
    // The lead row is locked (FOR UPDATE above) and the caller has already
    // passed canEditLead + the report's edit rule, so the comparison below
    // cannot race and the correction is made under the same authority as the
    // report. Each `from` must still match the lead: if someone else changed
    // the field after the form loaded, the save is refused (nothing silently
    // overwritten).
    const liveEnquiry = leadEnquiryValues(lead);
    const effective: EnquiryCorrections = {};
    const stale: Record<string, string> = {};
    for (const [k, c] of Object.entries(args.enquiry ?? {})) {
      const f = k as EnquiryField;
      if (!c) continue;
      if (!sameEnquiryValue(f, c.from, liveEnquiry[f])) {
        stale[`enquiry.${f}`] = `Changed since you opened the form (now: ${displayEnquiryValue(f, liveEnquiry[f])}). Reload to see it.`;
        continue;
      }
      if (!sameEnquiryValue(f, c.to, liveEnquiry[f])) (effective as any)[f] = { from: liveEnquiry[f], to: c.to };
    }
    if (Object.keys(stale).length) {
      throw new SvError(409, "Some enquiry details were changed by someone else. Reload to see the latest values.", "STALE_ENQUIRY", stale);
    }
    const nowIso = new Date().toISOString();
    const actorName = v.name || "Unknown";
    const prevSnap: EnquirySnapshot | null = existing?.enquiry_snapshot ?? null;
    const applied = prevSnap && !prevSnap.pending ? prevSnap : null; // a submitted report's snapshot
    const withMeta = Object.fromEntries(Object.entries(effective).map(([k, c]) => [k, { ...c, at: nowIso, by: actorName }]));
    const snapshot: EnquirySnapshot | null = nowSubmitted
      ? {
          schemaVersion: 1,
          revision: (applied?.revision ?? 0) + 1,
          capturedAt: applied?.capturedAt ?? nowIso,
          // What the enquiry said before this report first corrected anything.
          original: applied?.original ?? liveEnquiry,
          corrections: { ...(applied?.corrections ?? {}), ...withMeta },
          pending: false,
        }
      : Object.keys(effective).length || prevSnap
        ? { schemaVersion: 1, revision: (prevSnap?.revision ?? 0) + 1, capturedAt: nowIso, original: liveEnquiry, corrections: withMeta, pending: true }
        : null;
    const snapshotJson = snapshot ? JSON.stringify(snapshot) : null;

    if (!existing) {
      const cols = ["organization_id", "lead_id", "status", "created_by_id", "created_by_name", "updated_by_id", "submitted_at", ...REPORT_COLS];
      const params = [v.orgId, leadId, nowSubmitted ? "submitted" : "draft", v.userId, v.name || "Unknown", v.userId, nowSubmitted ? new Date() : null, ...vals];
      if (snapshotJson) { cols.push("enquiry_snapshot"); params.push(snapshotJson); }
      const ins = await c.query(
        `INSERT INTO site_visit_reports (${cols.join(", ")}) VALUES (${params.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
        params);
      reportId = ins.rows[0].id as number;
    } else {
      const sets = REPORT_COLS.map((col, i) => `${col} = $${i + 1}`);
      const n = REPORT_COLS.length;
      const params: unknown[] = [...vals, nowSubmitted ? "submitted" : "draft", v.userId, reportId, v.orgId];
      if (snapshotJson) { params.push(snapshotJson); sets.push(`enquiry_snapshot = $${params.length}::jsonb`); }
      await c.query(
        `UPDATE site_visit_reports SET ${sets.join(", ")},
            status = $${n + 1}, updated_by_id = $${n + 2}, updated_at = clock_timestamp(),
            submitted_at = COALESCE(submitted_at, CASE WHEN $${n + 1} = 'submitted' THEN NOW() END)
          WHERE id = $${n + 3} AND organization_id = $${n + 4}`,
        params);
    }

    // ── Flats: update by id, insert new, remove the ones dropped ──
    const keepIds = new Set<number>();
    const history: unknown[][] = [];
    const audit = nowSubmitted;   // prices are audited once a report is (or becomes) submitted
    const actor = [v.userId, v.name || "Unknown"];
    const record = (flatId: number | null, label: string | null, field: string, o: Money, n: Money) => {
      if (audit && !sameMoney(o, n)) history.push([v.orgId, reportId, flatId, label, field, o.amount, o.unit, n.amount, n.unit, ...actor]);
    };
    const none: Money = { amount: null, unit: null };

    for (let i = 0; i < input.flats.length; i++) {
      const f = input.flats[i];
      const fv = flatValues(f);
      const prev = f.id != null ? oldFlats.find((x: any) => x.id === f.id) : undefined;
      if (f.id != null && !prev) throw new SvError(400, "A flat in this report no longer exists. Reload and try again.", "VALIDATION");
      let flatId: number;
      if (prev) {
        await c.query(
          `UPDATE site_visit_report_flats SET ${FLAT_COLS.map((col, j) => `${col} = $${j + 1}`).join(", ")},
              position = $${FLAT_COLS.length + 1}, updated_at = NOW()
            WHERE id = $${FLAT_COLS.length + 2} AND report_id = $${FLAT_COLS.length + 3}`,
          [...fv, i, prev.id, reportId]);
        flatId = prev.id;
      } else {
        const cols = ["organization_id", "report_id", "position", ...FLAT_COLS];
        const params = [v.orgId, reportId, i, ...fv];
        flatId = (await c.query(
          `INSERT INTO site_visit_report_flats (${cols.join(", ")}) VALUES (${params.map((_, j) => `$${j + 1}`).join(", ")}) RETURNING id`,
          params)).rows[0].id;
      }
      keepIds.add(flatId);
      const base = wasSubmitted && prev;
      record(flatId, flatLabel(f, i), "quoted_price", base ? money(prev.quoted_price_amount, prev.quoted_price_unit) : none, f.quotedPrice);
      record(flatId, flatLabel(f, i), "customer_offer", base ? money(prev.customer_offer_amount, prev.customer_offer_unit) : none, f.customerOffer);
    }
    const dropped = oldFlats.filter((x: any) => !keepIds.has(x.id));
    for (const [i, d] of dropped.entries()) {
      if (wasSubmitted) {
        record(d.id, flatLabel(d, i), "quoted_price", money(d.quoted_price_amount, d.quoted_price_unit), none);
        record(d.id, flatLabel(d, i), "customer_offer", money(d.customer_offer_amount, d.customer_offer_unit), none);
      }
    }
    if (dropped.length) {
      await c.query(`DELETE FROM site_visit_report_flats WHERE id = ANY($1::int[]) AND report_id = $2`, [dropped.map((d: any) => d.id), reportId]);
    }
    record(null, null, "customer_budget",
      wasSubmitted ? money(existing.customer_budget_amount, existing.customer_budget_unit) : none, input.customerBudget);
    record(null, null, "own_contribution",
      wasSubmitted ? money(existing.own_contribution_amount, existing.own_contribution_unit) : none, input.ownContribution);
    for (const h of history) {
      await c.query(
        `INSERT INTO site_visit_price_history
           (organization_id, report_id, flat_id, flat_label, field, old_amount, old_unit, new_amount, new_unit, changed_by_id, changed_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, h);
    }

    // ── Financial profile: written only by someone allowed to read it ──
    if (canSeeFinancials(v, lead, existing ? existing.created_by_id : v.userId)) {
      const f = input.financials;
      await c.query(
        `INSERT INTO site_visit_financials
           (report_id, organization_id, not_disclosed, work_profile, job_location, monthly_income_amount,
            monthly_income_unit, loan_eligibility, cibil_score, preferred_bank, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
         ON CONFLICT (report_id) DO UPDATE SET
           not_disclosed = EXCLUDED.not_disclosed, work_profile = EXCLUDED.work_profile,
           job_location = EXCLUDED.job_location, monthly_income_amount = EXCLUDED.monthly_income_amount,
           monthly_income_unit = EXCLUDED.monthly_income_unit, loan_eligibility = EXCLUDED.loan_eligibility,
           cibil_score = EXCLUDED.cibil_score, preferred_bank = EXCLUDED.preferred_bank, updated_at = NOW()`,
        [reportId, v.orgId, f.notDisclosed, f.workProfile, nz(f.jobLocation), f.monthlyIncome.amount,
          f.monthlyIncome.amount == null ? null : f.monthlyIncome.unit, f.loanEligibility, f.cibilScore, f.preferredBank]);
    }

    // ── Hand-offs the old Sales Form performed, on submit only ──
    if (nowSubmitted) {
      const firstSubmit = !wasSubmitted;
      const fu = await c.query(
        `INSERT INTO follow_ups (lead_id, message, created_by_name, created_by_id, site_visit_date, organization_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
        [String(leadId), timelineMessage(input, !firstSubmit, { location: lead.preferred_location || lead.location || null }), v.name || "Unknown", v.userId,
          input.nextVisitPlanned ? input.nextVisitAt : null, v.orgId]);
      const otherSubmitted = firstSubmit
        ? (await c.query(
            `SELECT 1 FROM site_visit_reports WHERE organization_id = $1 AND lead_id = $2 AND status = 'submitted' AND id <> $3 LIMIT 1`,
            [v.orgId, leadId, reportId])).rows.length > 0
        : true;
      if (!otherSubmitted) {
        // Deal stage: same event type the Sales Form emitted (→ Contacted), on
        // the lead's FIRST visit report only.
        // Keyed by LEAD, not by note: the outbox's ON CONFLICT (event_key) then
        // records it once per lead however many visits are reported, and a
        // retried or duplicated submit cannot add a second one.
        await insertOutboxEvent(c, {
          lead_id: leadId, event_type: "sales_form_submitted", event_ts: fu.rows[0].created_at,
          event_key: buildEventKey("sales_form_submitted", "site_visit_reports_lead", leadId), actor_id: v.userId,
          payload: { source: "site_visit_insights", source_table: "follow_ups", source_record_id: fu.rows[0].id, report_id: reportId },
          organization_id: v.orgId,
        });
      }

      // Legacy lead columns: written only from the lead's most recent submitted
      // report, so editing an older visit does not overwrite newer answers.
      const latest = await c.query(
        `SELECT id FROM site_visit_reports WHERE organization_id = $1 AND lead_id = $2 AND status = 'submitted'
          ORDER BY visit_date DESC, id DESC LIMIT 1`, [v.orgId, leadId]);
      const isLatest = latest.rows[0]?.id === reportId;
      const legacy = isLatest ? legacyLeadColumns(input) : {};
      const sets = ["last_activity_at = NOW()", "sales_form_submitted_at = COALESCE(sales_form_submitted_at, NOW())"];
      const params: unknown[] = [];
      for (const [col, val] of Object.entries(legacy)) { params.push(val); sets.push(`${col} = $${params.length}`); }
      // Enquiry corrections land on the canonical lead in the same UPDATE. They
      // touch only the walk-in columns (name, email, address, pin_code, city,
      // occupation, budget, configuration, preferred_location, purpose,
      // loan_planned), never the report-owned legacy ones above, so applying
      // them to any visit (not just the latest) cannot overwrite newer answers.
      for (const [col, val] of Object.entries(enquiryLeadColumns(effective))) { params.push(val); sets.push(`${col} = $${params.length}`); }
      const fields = Object.keys(effective) as EnquiryField[];
      if (fields.length) {
        const rows: unknown[] = [];
        const ph = fields.map((f, i) => {
          const c = (effective as any)[f];
          rows.push(v.orgId, leadId, reportId, f, auditText(f, c.from), auditText(f, c.to), v.userId, actorName);
          const b = i * 8;
          return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8})`;
        });
        await c.query(
          `INSERT INTO lead_enquiry_corrections
             (organization_id, lead_id, report_id, field, old_value, new_value, changed_by_id, changed_by_name)
           VALUES ${ph.join(", ")}`, rows);
      }
      const willSchedule = input.nextVisitPlanned && input.nextVisitAt;
      if (willSchedule && isLatest) sets.push(`status = 'Visit Scheduled'`);
      params.push(leadId, v.orgId);
      await c.query(`UPDATE walkin_enquiries SET ${sets.join(", ")} WHERE id = $${params.length - 1} AND organization_id = $${params.length}`, params);

      // Walk-in queue: one lead's first visit report unlocks exactly one queued lead.
      if (!lead.sales_form_submitted_at && lead.receptionist_submitted && lead.assigned_to_user_id) {
        await processQueueForManager(c, Number(lead.assigned_to_user_id), String(lead.assigned_to ?? ""), v.orgId);
      }

      // Next visit → a scheduled site_visits row (existing pipeline), created once
      // and moved if the planned date changes while it is still only scheduled.
      const linked = existing?.next_site_visit_id;
      if (!willSchedule && linked) {
        // The next visit was un-planned on update: withdraw the visit this report
        // scheduled, if it is still only scheduled (never a completed one).
        const cancelled = await c.query(
          `UPDATE site_visits SET status = 'cancelled' WHERE id = $1 AND organization_id = $2 AND status = 'scheduled'`,
          [linked, v.orgId]);
        if (cancelled.rowCount) {
          // "Visit Scheduled" no longer holds once no visit is scheduled. The
          // status before scheduling is not stored, so it is derived the way the
          // rest of the CRM sets it: a completed visit → "Site Visit Done",
          // otherwise "Assigned" (what assignment writes). Only touched while the
          // lead still says "Visit Scheduled" and has no other scheduled visit.
          await c.query(
            `UPDATE walkin_enquiries w
                SET status = CASE WHEN EXISTS (SELECT 1 FROM site_visits s WHERE s.lead_id = w.id
                                                 AND s.organization_id = w.organization_id AND s.status = 'completed')
                                  THEN 'Site Visit Done' ELSE 'Assigned' END
              WHERE w.id = $1 AND w.organization_id = $2 AND w.status = 'Visit Scheduled'
                AND NOT EXISTS (SELECT 1 FROM site_visits s WHERE s.lead_id = w.id
                                  AND s.organization_id = w.organization_id AND s.status = 'scheduled')`,
            [leadId, v.orgId]);
        }
      }
      if (willSchedule) {
        // One live visit per lead per date-time, the same rule the calendar
        // (/api/site-visits POST) applies. Both paths hold this lead's row lock
        // (FOR UPDATE) while checking, so the check cannot race.
        const clash = async (exceptId: number | null) => (await c.query(
          `SELECT 1 FROM site_visits WHERE lead_id = $1 AND organization_id = $2 AND visit_date = $3
              AND status <> 'cancelled' AND ($4::int IS NULL OR id <> $4) LIMIT 1`,
          [leadId, v.orgId, input.nextVisitAt, exceptId])).rows.length > 0;
        const clashError = () => new SvError(409, "A site visit is already scheduled for this lead at that date and time.", "VISIT_CLASH",
          { nextVisitAt: "Another visit is already booked at this time. Pick a different time." });
        // Move the visit this report already scheduled; if there is none (or it
        // was cancelled / completed meanwhile), schedule a new one.
        let moved = 0;
        if (linked) {
          if (await clash(Number(linked))) throw clashError();
          moved = (await c.query(
            `UPDATE site_visits SET visit_date = $1 WHERE id = $2 AND organization_id = $3 AND status = 'scheduled'`,
            [input.nextVisitAt, linked, v.orgId])).rowCount ?? 0;
        }
        if (!moved) {
          if (await clash(null)) throw clashError();
          const sv = await c.query(
            `INSERT INTO site_visits (lead_id, visit_date, created_by, created_by_id, role, status, notes, organization_id)
             VALUES ($1, $2, $3, $4, $5, 'scheduled', $6, $7) RETURNING id, created_at`,
            [leadId, input.nextVisitAt, v.name || "Unknown", v.userId, LEGACY_ROLE_LABEL[normalizeSvRole(v.role)] ?? "Sales Manager",
              "Scheduled via Site Visit & Customer Insights", v.orgId]);
          await c.query(`UPDATE site_visit_reports SET next_site_visit_id = $1 WHERE id = $2`, [sv.rows[0].id, reportId]);
          await insertOutboxEvent(c, {
            lead_id: leadId, event_type: "site_visit_scheduled_via_salesform", event_ts: sv.rows[0].created_at,
            event_key: buildEventKey("site_visit_scheduled_via_salesform", "site_visits", sv.rows[0].id), actor_id: v.userId,
            payload: { source: "site_visit_insights", source_table: "site_visits", source_record_id: sv.rows[0].id, visit_date: input.nextVisitAt },
            organization_id: v.orgId,
          });
        }
      }
    }

    // ── Auto-create a lead reminder for scheduled next actions ──────────────
    // On every submit (first or update), delete the previous auto-created
    // reminder for this report and replace it with a fresh one that reflects
    // the current next_action + time fields. Only future times get a reminder;
    // past times are silently skipped. The source_report_id column may not
    // exist yet if the migration has not run; both queries are wrapped so they
    // fail gracefully in that case.
    if (nowSubmitted && v.userId != null) {
      let reminderTime: Date | null = null;
      let reminderType: string | null = null;
      let reminderNote: string | null = null;
      if (input.nextAction === "scheduled_callback" && input.callbackAt) {
        const d = new Date(input.callbackAt);
        if (d.getTime() > Date.now()) {
          reminderTime = d; reminderType = "callback";
          reminderNote = "Scheduled call back (from site visit report)";
        }
      } else if (input.nextAction === "scheduled_next_visit" && input.nextVisitAt) {
        const d = new Date(input.nextVisitAt);
        if (d.getTime() > Date.now()) {
          reminderTime = d; reminderType = "site_visit";
          reminderNote = "Scheduled next visit (from site visit report)";
        }
      } else if (input.nextAction === "followup" && input.notifyFollowup && input.callbackAt) {
        const d = new Date(input.callbackAt);
        if (d.getTime() > Date.now()) {
          reminderTime = d; reminderType = "follow_up";
          reminderNote = "Follow-up reminder (from site visit report)";
        }
      }
      // A savepoint around each statement, not a bare try/catch: once any
      // statement in a Postgres transaction errors, the whole transaction is
      // aborted and every later statement on `c` fails with 25P02 until a
      // ROLLBACK — a bare catch here does not make the error "non-fatal", it
      // just hides it while poisoning the rest of this report's save.
      try {
        await c.query(`SAVEPOINT sp_reminder_delete`);
        await c.query(
          `DELETE FROM lead_reminders WHERE source_report_id = $1 AND organization_id = $2 AND status = 'pending'`,
          [reportId, v.orgId]);
        await c.query(`RELEASE SAVEPOINT sp_reminder_delete`);
      } catch {
        await c.query(`ROLLBACK TO SAVEPOINT sp_reminder_delete`).catch(() => {});
        /* source_report_id column not yet migrated */
      }
      if (reminderTime && reminderType) {
        try {
          await c.query(`SAVEPOINT sp_reminder_insert`);
          const rm = await c.query(
            `INSERT INTO lead_reminders
               (lead_id, organization_id, assigned_user_id, created_by_id, created_by_name, reminder_type, note, remind_at, source_report_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
            [leadId, v.orgId, v.userId, v.userId, v.name || "Unknown", reminderType, reminderNote, reminderTime.toISOString(), reportId]);
          await c.query(`RELEASE SAVEPOINT sp_reminder_insert`);
          if (rm.rows[0]) { autoReminderRow = rm.rows[0]; autoReminderLead = lead; }
        } catch (err) {
          await c.query(`ROLLBACK TO SAVEPOINT sp_reminder_insert`).catch(() => {});
          console.error("[site-visit-insights] Reminder auto-create failed (non-fatal):", err);
        }
      }
    }

    // ── CP Feedback: tell the Sourcing Manager, in the lead's existing thread ──
    // Same transaction as the report. Only the first submit posts; a later
    // update refreshes the same card. Only roles that may write CP Feedback.
    if (nowSubmitted) {
      if (wasSubmitted) {
        await touchReportFeedback(c, v.orgId, reportId!);
      } else if (v.userId != null && canCreateCpFeedback(v.role)) {
        reportMessageId = await postReportFeedback(c, {
          orgId: v.orgId, leadId, reportId: reportId!, authorUserId: v.userId, authorRole: normalizeSvRole(v.role),
          projectName: input.projectName, visitDate: input.visitDate,
        });
      }
    }

    const [dto] = await loadReports(c, v, lead, reportId);
    return dto;
  });
  if (reportMessageId) await announceReport(v, reportMessageId);
  if (autoReminderRow && autoReminderLead) {
    try {
      await broadcastReminderCreated(v.orgId, {
        id: autoReminderRow.id,
        leadId: Number(autoReminderRow.lead_id),
        leadName: autoReminderLead.name ?? undefined,
        leadPhone: undefined,
        assignedUserId: Number(autoReminderRow.assigned_user_id),
        createdByName: autoReminderRow.created_by_name ?? v.name,
        reminderType: autoReminderRow.reminder_type,
        note: autoReminderRow.note ?? null,
        remindAt: new Date(autoReminderRow.remind_at).toISOString(),
        status: autoReminderRow.status ?? "pending",
        notifiedAt: null, completedAt: null, cancelledAt: null,
        createdAt: autoReminderRow.created_at ? new Date(autoReminderRow.created_at).toISOString() : new Date().toISOString(),
      });
    } catch (err) {
      console.error("[site-visit-insights] Reminder broadcast failed (non-fatal):", err);
    }
  }
  return saved;
}

/** Push the new report message. The report is already saved, so never throws. */
async function announceReport(v: Viewer, messageId: string) {
  try {
    const viewer = makeViewer(v, v.userId!, v.orgId);
    const thread = await loadThread(viewer, messageId);
    if (!thread) return;
    await notifyThread(viewer, thread, {
      kind: "cp_feedback", title: "Site Visit Report",
      body: `#${thread.lead_sr_no ?? thread.lead_id} ${thread.lead_name ?? ""}: ${thread.comment ?? ""}`,
      messageId,
    });
  } catch (err) {
    console.error("[site-visit-insights] CP Feedback notify failed (non-fatal):", err);
  }
}

export async function deleteDraft(v: Viewer, reportId: number) {
  return transaction(async (c) => {
    const r = await c.query(
      `SELECT id, lead_id, status, created_by_id FROM site_visit_reports WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [reportId, v.orgId]);
    const row = r.rows[0];
    if (!row || Number(row.created_by_id) !== v.userId) throw new SvError(404, "Report not found.", "NOT_FOUND");
    if (row.status !== "draft") throw new SvError(409, "Submitted reports are kept as history and cannot be deleted.", "SUBMITTED");
    await c.query(`DELETE FROM site_visit_reports WHERE id = $1 AND organization_id = $2`, [reportId, v.orgId]);
    return { id: reportId };
  });
}

/** Resolve which lead a report belongs to (org-scoped), for routes keyed by report id. */
export async function leadIdOfReport(v: Viewer, reportId: number): Promise<number> {
  const rows = await query(`SELECT lead_id FROM site_visit_reports WHERE id = $1 AND organization_id = $2`, [reportId, v.orgId]);
  if (!rows[0]) throw new SvError(404, "Report not found.", "NOT_FOUND");
  return rows[0].lead_id;
}
