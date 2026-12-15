// Turns a Site Visit Report into labelled, non-empty rows. Pure; used by the
// Follow-ups card (browser) and the CP Feedback card (server).
//
// Both audiences are built from an explicit list of fields. The "cp" audience is
// read by the Sourcing Manager, so own contribution and the financial profile
// (work profile, income, loan eligibility, CIBIL, bank) are never included.

import {
  labelOf, ASSESSMENTS, BANKS, BUILDING_PREFERENCES, COMPETITOR_PLANS, CONFIGURATIONS, DEVELOPER_CONNECTION,
  DIRECTIONS, FLAT_PREFERENCES, LOAN_ELIGIBILITY, LOAN_PLANNED, NEXT_ACTIONS, OBJECTIONS,
  PURCHASE_TIMELINES, REGISTRATION_PLANS, RESIDENCE, USE_TYPES, WORK_PROFILES,
  type FlatEntry, type Money, type Opt, type ReportInput,
} from "@/lib/siteVisitInsights";

export type ReportRow = { label: string; value: string };
export type ReportSection = { title: string; rows: ReportRow[] };
export type ReportAudience = "staff" | "cp";

type RowInput = [string, string | number | null | undefined];

const section = (title: string, rows: RowInput[]): ReportSection => ({
  title,
  rows: rows
    .map(([label, v]) => ({ label, value: v == null ? "" : String(v).trim() }))
    .filter((r) => r.value !== ""),
});

export function formatReportMoney(m: Money | undefined | null): string {
  if (!m || m.amount == null) return "";
  const unit = m.unit === "crore" ? "Crore" : m.unit === "thousand" ? "Thousand" : "Lakh";
  return `₹${m.amount} ${unit}`;
}

/** "2026-12-08" → "8 Dec 2026", with no timezone shift. */
export function formatReportDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function formatReportDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-IN", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true,
    timeZone: "Asia/Kolkata",
  });
}

/** Option labels joined; "Other" is replaced by what was typed for it. */
const many = (opts: Opt[], values: string[] | undefined, other?: string) =>
  (values ?? [])
    .map((v) => (v === "other" && other?.trim() ? other.trim() : labelOf(opts, v) || v))
    .join(", ");

export function formatReportDuration(d: ReportInput["duration"] | undefined): string {
  return d?.value == null ? "" : `${d.value} ${d.unit === "hours" ? "hour(s)" : "minutes"}`;
}

const flatName = (wing: string | undefined, no: string | undefined) =>
  [wing?.trim(), no?.trim()].filter(Boolean).join("-");

function flatSection(f: FlatEntry, i: number): ReportSection {
  const name = flatName(f.wing, f.flatNo);
  return section(`Flat ${i + 1}${name ? `: ${name}` : ""}`, [
    ["Wing", f.wing],
    ["Flat number", f.flatNo],
    ["Configuration", f.configuration === "other" && f.configurationOther ? f.configurationOther : labelOf(CONFIGURATIONS, f.configuration)],
    ["Flat preferences", many(FLAT_PREFERENCES, f.flatPreferences, f.flatPreferencesOther)],
    ["Quoted price", formatReportMoney(f.quotedPrice)],
    ["Offer made on flat", flatName(f.offeredWing, f.offeredFlatNo)],
    ["Customer offer", formatReportMoney(f.customerOffer)],
    ["Customer comments", f.customerComments],
  ]);
}

export function buildReportSections(
  r: Partial<ReportInput>,
  opts: { audience: ReportAudience; supervisorName?: string | null },
): ReportSection[] {
  const staff = opts.audience === "staff";
  const fin = staff ? r.financials : undefined;
  const nextVisit = r.nextVisitPlanned === true ? "Yes" : r.nextVisitPlanned === false ? "No" : "";

  return [
    section("Sales Feedback", [
      ["Other project visited", r.otherProjectVisited == null ? null : r.otherProjectVisited ? "Yes" : "No"],
      ["Other project name", r.otherProjectVisited ? r.otherProjectName : null],
      ["Job designation", r.jobDesignation],
      ["Customer budget", formatReportMoney(r.customerBudget)],
      ["Own contribution", staff ? formatReportMoney(r.ownContribution) : ""],
      ["Loan eligibility", labelOf(LOAN_ELIGIBILITY, fin?.loanEligibility)],
      ["Banker connected", r.bankerConnected],
      ["Special offers", r.specialOffers],
    ]),
    section("Site Visit Details", [
      ["Project", r.projectName],
      ["Visit date", formatReportDate(r.visitDate)],
      ["Visit duration", formatReportDuration(r.duration)],
      ["Project code name", r.projectCodeName || null],
    ]),
    section("Customer Preferences", [
      ["Configuration preferences", many(CONFIGURATIONS, r.desiredConfigurations)],
      ["Preferred Vastu direction", many(DIRECTIONS, r.directionVastu)],
      ["Building preferences", many(BUILDING_PREFERENCES, r.buildingPreferences, r.buildingPreferencesOther)],
      ["Preferred view", r.preferredView],
      ["Future preferred location", r.futurePreferredLocation],
      ["Use type", labelOf(USE_TYPES, r.useType)],
      ["Planning to purchase", labelOf(PURCHASE_TIMELINES, r.planningPurchase)],
      ["Previous site visits", r.previousSiteVisits],
      ["Developer connection", labelOf(DEVELOPER_CONNECTION, r.developerConnection)],
      ["Competitor plans", many(COMPETITOR_PLANS, r.competitorPlans)],
      ["Competitor details", r.competitorDetails],
    ]),
    section(staff ? "Financial Information" : "Registration", [
      ["Registration plan", labelOf(REGISTRATION_PLANS, r.registrationPlan)],
      ["Loan planned", labelOf(LOAN_PLANNED, r.loanPlanned)],
      ["Financial profile", fin?.notDisclosed ? "Not disclosed" : ""],
      ["Work profile", labelOf(WORK_PROFILES, fin?.workProfile)],
      ["Job location", fin?.jobLocation],
      ["Monthly income", formatReportMoney(fin?.monthlyIncome)],
      ["CIBIL score", fin?.cibilScore],
      ["Preferred bank", labelOf(BANKS, fin?.preferredBank)],
    ]),
    ...(r.flats ?? []).map(flatSection),
    section("Customer and Sales Feedback", [
      ["Decision maker", r.decisionMakerName],
      ["Family members", r.familyMembers],
      ["Current residence", labelOf(RESIDENCE, r.currentResidence)],
      ["Sales Manager assessment", labelOf(ASSESSMENTS, r.smAssessment)],
      ["Objections", many(OBJECTIONS, r.objections, r.objectionOther)],
      ["Next action", labelOf(NEXT_ACTIONS, r.nextAction)],
      ["Supervisor", opts.supervisorName],
      ["Sales Manager comments", r.smComments],
      ["Follow-up remarks", r.followupRemarks],
    ]),
    section("Next Visit", [
      ["Another visit planned", nextVisit],
      ["Planned date and time", formatReportDateTime(r.nextVisitAt)],
    ]),
  ].filter((s) => s.rows.length > 0);
}
