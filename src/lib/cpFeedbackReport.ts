// CP Feedback messages that announce a submitted Site Visit Report.
//
// The cp_feedback row holds only the link (site_visit_report_id, see
// scripts/migrations/2026-12-09_cp_feedback_site_visit_report.sql). The card is
// built here, at read time, from an explicit list of report columns. Who may
// see a card is exactly who may read the thread (lib/cpFeedback canReadThread).
// own_contribution and site_visit_financials are never selected.

import type { PoolClient } from "pg";
import { query } from "@/lib/db";
import {
  buildReportSections, formatReportDate, formatReportDuration, formatReportMoney,
  type ReportSection,
} from "@/lib/siteVisitReportView";
import { labelOf, ASSESSMENTS, NEXT_ACTIONS, type ReportInput, type Money } from "@/lib/siteVisitInsights";

export interface FeedbackReportCard {
  reportId: number;
  submittedBy: string;
  submittedAt: string | null;
  /** Set when the report was edited after it was submitted. */
  updatedAt: string | null;
  summary: { label: string; value: string }[];
  sections: ReportSection[];
}

/** Whether the linking column exists. Without it, nothing is posted. */
async function linkColumnExists(c: PoolClient): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'cp_feedback' AND column_name = 'site_visit_report_id'`);
  return r.rows.length > 0;
}

/**
 * Post the message for a newly submitted report, inside the report's own
 * transaction. Returns the new message id, or null when there is nothing to
 * post: no Channel Partner on the lead, already posted, or not migrated.
 */
export async function postReportFeedback(c: PoolClient, args: {
  orgId: string; leadId: number; reportId: number; authorUserId: number; authorRole: string;
  projectName: string; visitDate: string;
}): Promise<string | null> {
  if (!(await linkColumnExists(c))) return null;
  const date = formatReportDate(args.visitDate);
  const comment = [`Site Visit Report submitted`, args.projectName.trim().slice(0, 200), date ? `visit on ${date}` : ""]
    .filter(Boolean).join(" · ");
  const r = await c.query(
    `INSERT INTO cp_feedback
       (organization_id, channel_partner_id, lead_id, author_user_id, author_role, comment, site_visit_report_id)
     SELECT w.organization_id, w.channel_partner_id, w.id, $3, $4, $5, $6
       FROM walkin_enquiries w
       JOIN channel_partners cp ON cp.id = w.channel_partner_id AND cp.organization_id = w.organization_id
      WHERE w.id = $1 AND w.organization_id = $2
     ON CONFLICT (organization_id, site_visit_report_id) WHERE site_visit_report_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [args.leadId, args.orgId, args.authorUserId, args.authorRole, comment, args.reportId]);
  return r.rows[0]?.id ?? null;
}

/** A submitted report was edited: make open threads re-read its card. No new message. */
export async function touchReportFeedback(c: PoolClient, orgId: string, reportId: number): Promise<void> {
  if (!(await linkColumnExists(c))) return;
  await c.query(
    `UPDATE cp_feedback SET last_activity_at = clock_timestamp()
      WHERE organization_id = $1 AND site_visit_report_id = $2 AND deleted_at IS NULL`,
    [orgId, reportId]);
}

const money = (amount: unknown, unit: unknown): Money => ({
  amount: amount == null ? null : Number(amount), unit: (unit as string) ?? null,
});
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/**
 * Cards for the given report ids, keyed by `${reportId}:${leadId}` so a card can
 * only ever be attached to a thread on the report's own lead.
 */
export async function loadReportCards(orgId: string, reportIds: number[]): Promise<Map<string, FeedbackReportCard>> {
  const out = new Map<string, FeedbackReportCard>();
  if (reportIds.length === 0) return out;
  const [reports, flats] = await Promise.all([
    query(
      `SELECT r.id, r.lead_id, r.project_name, to_char(r.visit_date, 'YYYY-MM-DD') AS visit_date_text,
              r.duration_value, r.duration_unit, r.project_visit_count,
              r.other_project_name,
              r.direction_vastu, r.building_preferences, r.building_preferences_other, r.preferred_view,
              r.future_preferred_location, r.previous_site_visits, r.developer_connection,
              r.competitor_plans, r.competitor_details, r.customer_budget_amount, r.customer_budget_unit,
              r.special_offers, r.registration_plan, r.decision_maker_name, r.family_members,
              r.current_residence, r.desired_configurations, r.use_type, r.planning_purchase, r.loan_planned,
              r.sm_assessment, r.objections, r.objection_other, r.next_action, r.sm_comments,
              r.next_visit_planned, r.next_visit_at, r.followup_remarks,
              r.banker_connected, r.job_designation,
              r.created_by_name, r.submitted_at, r.updated_at, s.name AS supervisor_name
         FROM site_visit_reports r
         LEFT JOIN users s ON s.id = r.supervisor_user_id AND s.organization_id = r.organization_id
        WHERE r.organization_id = $1 AND r.id = ANY($2::int[]) AND r.status = 'submitted'`,
      [orgId, reportIds]),
    query(
      `SELECT report_id, wing, flat_no, configuration, configuration_other, flat_preferences,
              flat_preferences_other, customer_comments, quoted_price_amount, quoted_price_unit,
              offered_wing, offered_flat_no, customer_offer_amount, customer_offer_unit
         FROM site_visit_report_flats
        WHERE organization_id = $1 AND report_id = ANY($2::int[])
        ORDER BY position, id`,
      [orgId, reportIds]),
  ]);

  for (const r of reports) {
    const input: Partial<ReportInput> = {
      projectName: r.project_name ?? "", visitDate: r.visit_date_text,
      duration: { value: r.duration_value == null ? null : Number(r.duration_value), unit: r.duration_unit },
      otherProjectVisited: r.other_project_visited ?? null,
      otherProjectName: r.other_project_name ?? "",
      flats: flats.filter((f) => f.report_id === r.id).map((f) => ({
        inventoryUnitId: null, offeredUnitId: null,
        wing: f.wing ?? "", flatNo: f.flat_no ?? "", configuration: f.configuration,
        configurationOther: f.configuration_other ?? "", flatPreferences: f.flat_preferences ?? [],
        flatPreferencesOther: f.flat_preferences_other ?? "", customerComments: f.customer_comments ?? "",
        quotedPrice: money(f.quoted_price_amount, f.quoted_price_unit),
        offeredWing: f.offered_wing ?? "", offeredFlatNo: f.offered_flat_no ?? "",
        customerOffer: money(f.customer_offer_amount, f.customer_offer_unit),
      })),
      directionVastu: r.direction_vastu ?? [], buildingPreferences: r.building_preferences ?? [],
      buildingPreferencesOther: r.building_preferences_other ?? "", preferredView: r.preferred_view ?? "",
      futurePreferredLocation: r.future_preferred_location ?? "", previousSiteVisits: r.previous_site_visits ?? "",
      developerConnection: r.developer_connection, competitorPlans: r.competitor_plans ?? [],
      competitorDetails: r.competitor_details ?? "",
      customerBudget: money(r.customer_budget_amount, r.customer_budget_unit),
      specialOffers: r.special_offers ?? "", registrationPlan: r.registration_plan,
      decisionMakerName: r.decision_maker_name ?? "", familyMembers: r.family_members,
      currentResidence: r.current_residence, desiredConfigurations: r.desired_configurations ?? [],
      useType: r.use_type, planningPurchase: r.planning_purchase, loanPlanned: r.loan_planned,
      smAssessment: r.sm_assessment, objections: r.objections ?? [], objectionOther: r.objection_other ?? "",
      nextAction: r.next_action, smComments: r.sm_comments ?? "",
      nextVisitPlanned: r.next_visit_planned, nextVisitAt: iso(r.next_visit_at),
      followupRemarks: r.followup_remarks ?? "",
      bankerConnected: r.banker_connected ?? "", jobDesignation: r.job_designation ?? "",
    };
    const submittedAt = iso(r.submitted_at);
    const updatedAt = iso(r.updated_at);
    out.set(`${r.id}:${r.lead_id}`, {
      reportId: Number(r.id),
      submittedBy: r.created_by_name,
      submittedAt,
      // A first submit stamps both within the same transaction.
      updatedAt: submittedAt && updatedAt && Date.parse(updatedAt) - Date.parse(submittedAt) > 2000 ? updatedAt : null,
      summary: [
        { label: "Project", value: input.projectName! },
        { label: "Visit date", value: formatReportDate(input.visitDate) },
        { label: "Duration", value: formatReportDuration(input.duration) },
        { label: "Budget", value: formatReportMoney(input.customerBudget) },
        { label: "Flats shown", value: input.flats!.length ? String(input.flats!.length) : "" },
        { label: "Assessment", value: labelOf(ASSESSMENTS, input.smAssessment) },
        { label: "Next action", value: labelOf(NEXT_ACTIONS, input.nextAction) },
      ].filter((x) => x.value),
      sections: buildReportSections(input, { audience: "cp", supervisorName: r.supervisor_name }),
    });
  }
  return out;
}
