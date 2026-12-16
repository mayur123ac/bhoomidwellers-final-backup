// lib/siteVisitInsights.ts — Site Visit & Customer Insights (replaces the Sales Form).
//
// Pure module, safe on client and server: option sets, the report shape, payload
// normalisation/validation, and the mapping onto the legacy walkin_enquiries
// columns that the rest of the CRM still reads. Option keys mirror the CHECK
// constraints in scripts/migrations/2026-12-07_site_visit_insights.sql.

export type Opt = { value: string; label: string };
const o = (value: string, label: string): Opt => ({ value, label });

export const MODULE_NAME = "Site Visit & Customer Insights";

export const DURATION_UNITS = [o("minutes", "Minutes"), o("hours", "Hours")];
export const CONFIGURATIONS = [
  o("1bhk", "1 BHK"), o("1_5bhk", "1.5 BHK"), o("2bhk", "2 BHK"), o("2_5bhk", "2.5 BHK"),
  o("3bhk", "3 BHK"), o("3_5bhk", "3.5 BHK"), o("4bhk", "4 BHK"), o("other", "Other"),
];
export const DIRECTIONS = [o("north", "North"), o("south", "South"), o("east", "East"), o("west", "West"), o("no_preference", "No Preference")];
export const FLAT_PREFERENCES = [
  o("higher_floor", "Higher Floor"), o("lower_floor", "Lower Floor"), o("garden_view", "Garden View"),
  o("road_view", "Road View"), o("corner_flat", "Corner Flat"), o("balcony", "Balcony"),
  o("ventilation", "Ventilation"), o("other", "Other"),
];
export const BUILDING_PREFERENCES = [
  o("amenities", "Amenities"), o("parking", "Parking"), o("security", "Security"), o("lift", "Lift"),
  o("clubhouse", "Clubhouse"), o("open_space", "Open Space"), o("other", "Other"),
];
export const DEVELOPER_CONNECTION = [o("yes", "Yes"), o("no", "No"), o("not_sure", "Not Sure")];
export const COMPETITOR_PLANS = [
  o("other_builder", "Other Builder"), o("other_project", "Other Project"),
  o("site_visit_scheduled", "Site Visit Scheduled"), o("comparing_prices", "Comparing Prices"),
];
export const MONEY_UNITS = [o("lakh", "Lakh"), o("crore", "Crore")];
export const INCOME_UNITS = [o("thousand", "Thousand"), o("lakh", "Lakh")];
export const REGISTRATION_PLANS = [
  o("immediate", "Immediate"), o("within_30_days", "Within 30 Days"), o("within_60_days", "Within 60 Days"),
  o("later", "Later"), o("not_decided", "Not Decided"),
];
export const WORK_PROFILES = [
  o("salaried", "Salaried"), o("business", "Business"), o("self_employed", "Self-employed"),
  o("professional", "Professional"), o("retired", "Retired"), o("other", "Other"), o("not_disclosed", "Not Disclosed"),
];
export const LOAN_ELIGIBILITY = [
  o("eligible", "Eligible"), o("not_eligible", "Not Eligible"), o("not_checked", "Not Checked"),
  o("not_required", "Not Required"), o("not_disclosed", "Not Disclosed"),
];
export const BANKS = [
  o("hdfc", "HDFC"), o("icici", "ICICI"), o("sbi", "SBI"), o("axis", "Axis"), o("kotak", "Kotak"),
  o("other", "Other"), o("not_decided", "Not Decided"),
];
export const RESIDENCE = [
  o("rented", "Rented"), o("owned", "Owned"), o("with_family", "Living with Family"), o("other", "Other"),
  o("not_disclosed", "Not Disclosed"),
];
// "ngd" keeps the old form's NON GENUINE DEMAND option, which analytics still count.
export const ASSESSMENTS = [
  o("interested", "Interested"), o("neutral", "Neutral"), o("not_interested", "Not Interested"),
  o("ngd", "Non-Genuine (NGD)"),
];
export const OBJECTIONS = [
  o("price", "Price"), o("location", "Location"), o("configuration", "Configuration"), o("floor", "Floor"),
  o("view", "View"), o("amenities", "Amenities"), o("loan", "Loan"), o("family_approval", "Family Approval"),
  o("other", "Other"),
];
export const NEXT_ACTIONS = [
  o("followup", "Followup"),
  o("scheduled_callback", "Scheduled Call Back"),
  o("scheduled_next_visit", "Scheduled Next Visit"),
  o("not_sure_followup", "Not Sure Followup"),
  o("not_interested", "Not Interested"),
];

// Legacy-backed fields. Each label is the EXACT string the retired Sales Form
// stored in walkin_enquiries (use_type / planning_purchase /
// loan_planned_confirmed), which the AI assistant, CP Feedback, the public v1
// API and the lead-table note parsers read. Do not reword them.
export const USE_TYPES = [o("self_use", "Self-use"), o("investment", "Investment")];
export const PURCHASE_TIMELINES = [
  o("immediately", "Immediately"), o("within_3_months", "Within 3 months"), o("3_6_months", "3-6 months"),
  o("after_6_months", "After 6 months"), o("just_looking", "Just looking"),
];
export const LOAN_PLANNED = [
  o("yes", "Yes"), o("no", "No"), o("not_decided", "Not Decided"), o("not_disclosed", "Not Disclosed"),
];
/** Stored value for loan_planned_confirmed. The old form's "Not Sure" is the
 *  equivalent of Not Decided; Not Disclosed has no legacy value (left unchanged). */
const LOAN_PLANNED_LEGACY: Record<string, string> = { yes: "Yes", no: "No", not_decided: "Not Sure" };

export const labelOf = (opts: Opt[], v: string | null | undefined) =>
  (v && opts.find((x) => x.value === v)?.label) || "";

// ── Shapes ──────────────────────────────────────────────────────────────────
export type Money = { amount: number | null; unit: string | null };

export type FlatEntry = {
  id?: number | null;                 // present when editing an existing flat
  inventoryUnitId: number | null;
  wing: string;
  flatNo: string;
  configuration: string | null;
  configurationOther: string;
  flatPreferences: string[];
  flatPreferencesOther: string;
  customerComments: string;
  quotedPrice: Money;
  offeredUnitId: number | null;
  offeredWing: string;
  offeredFlatNo: string;
  customerOffer: Money;
};

export type Financials = {
  notDisclosed: boolean;
  workProfile: string | null;
  jobLocation: string;
  monthlyIncome: { amount: number | null; unit: string | null };
  loanEligibility: string | null;
  cibilScore: number | null;
  preferredBank: string | null;
};

export type ReportInput = {
  projectId: number | null;
  projectName: string;
  projectCodeName: string;            // marketing / internal code name for the project
  visitDate: string;                  // YYYY-MM-DD
  duration: { value: number | null; unit: string | null };
  otherProjectVisited: boolean | null; // did the customer visit another project?
  otherProjectName: string;            // name of the other project (when otherProjectVisited = true)
  flats: FlatEntry[];
  directionVastu: string[];
  buildingPreferences: string[];
  buildingPreferencesOther: string;
  preferredView: string;
  futurePreferredLocation: string;
  previousSiteVisits: string;
  developerConnection: string | null;
  competitorPlans: string[];
  competitorDetails: string;
  customerBudget: Money;
  ownContribution: Money;
  specialOffers: string;
  registrationPlan: string | null;
  financials: Financials;
  decisionMakerName: string;
  familyMembers: number | null;
  currentResidence: string | null;
  desiredConfigurations: string[];
  useType: string | null;
  planningPurchase: string | null;
  loanPlanned: string | null;
  bankerConnected: string;
  jobDesignation: string;
  supervisorUserId: number | null;
  smAssessment: string | null;
  objections: string[];
  objectionOther: string;
  nextAction: string | null;
  notifyFollowup: boolean;            // send notification when nextAction=followup
  callbackAt: string | null;          // ISO datetime for scheduled_callback
  smComments: string;
  nextVisitPlanned: boolean | null;
  nextVisitAt: string | null;         // ISO / datetime-local
  followupRemarks: string;
};

export const todayIso = () => {
  // Local calendar date (IST in practice), not the UTC date.
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export const emptyFlat = (): FlatEntry => ({
  id: null, inventoryUnitId: null, wing: "", flatNo: "", configuration: null, configurationOther: "",
  flatPreferences: [], flatPreferencesOther: "", customerComments: "",
  quotedPrice: { amount: null, unit: "lakh" }, offeredUnitId: null, offeredWing: "", offeredFlatNo: "",
  customerOffer: { amount: null, unit: "lakh" },
});

export const emptyFinancials = (): Financials => ({
  notDisclosed: false, workProfile: null, jobLocation: "", monthlyIncome: { amount: null, unit: "thousand" },
  loanEligibility: null, cibilScore: null, preferredBank: null,
});

export const emptyReport = (): ReportInput => ({
  projectId: null, projectName: "", projectCodeName: "", visitDate: todayIso(), duration: { value: null, unit: "minutes" },
  otherProjectVisited: null, otherProjectName: "", flats: [emptyFlat()],
  directionVastu: [], buildingPreferences: [], buildingPreferencesOther: "", preferredView: "",
  futurePreferredLocation: "", previousSiteVisits: "", developerConnection: null, competitorPlans: [],
  competitorDetails: "", customerBudget: { amount: null, unit: "lakh" }, ownContribution: { amount: null, unit: "lakh" },
  specialOffers: "", registrationPlan: null, financials: emptyFinancials(), decisionMakerName: "",
  familyMembers: null, currentResidence: null, desiredConfigurations: [],
  useType: null, planningPurchase: null, loanPlanned: null,
  bankerConnected: "", jobDesignation: "",
  supervisorUserId: null,
  smAssessment: null, objections: [], objectionOther: "", nextAction: null, notifyFollowup: false, callbackAt: null, smComments: "",
  nextVisitPlanned: null, nextVisitAt: null, followupRemarks: "",
});

/** "No Preference" excludes the four directions, and vice versa. */
export function toggleDirection(current: string[], value: string): string[] {
  if (current.includes(value)) return current.filter((v) => v !== value);
  if (value === "no_preference") return ["no_preference"];
  return [...current.filter((v) => v !== "no_preference"), value];
}

// ── Validation / normalisation (server-side source of truth) ────────────────
const TEXT_MAX = 2000;
const SHORT_MAX = 200;

export type Normalized = { ok: true; value: ReportInput } | { ok: false; errors: Record<string, string> };

export function normalizeReport(raw: any, mode: "draft" | "submit"): Normalized {
  const errors: Record<string, string> = {};
  const r = raw && typeof raw === "object" ? raw : {};

  const str = (v: any, key: string, max = SHORT_MAX) => {
    if (v == null) return "";
    if (typeof v !== "string") { errors[key] = "Must be text."; return ""; }
    const t = v.trim();
    if (t.length > max) errors[key] = `Keep it under ${max} characters.`;
    return t;
  };
  const one = (v: any, opts: Opt[], key: string): string | null => {
    if (v == null || v === "") return null;
    if (!opts.some((x) => x.value === v)) { errors[key] = "Invalid choice."; return null; }
    return v;
  };
  const many = (v: any, opts: Opt[], key: string): string[] => {
    if (v == null) return [];
    if (!Array.isArray(v)) { errors[key] = "Invalid selection."; return []; }
    const out = [...new Set(v)].filter((x): x is string => typeof x === "string");
    if (out.some((x) => !opts.some((y) => y.value === x))) errors[key] = "Invalid selection.";
    return out;
  };
  const num = (v: any, key: string, { min, max, int }: { min?: number; max?: number; int?: boolean } = {}): number | null => {
    if (v == null || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n)) { errors[key] = "Must be a number."; return null; }
    if (int && !Number.isInteger(n)) { errors[key] = "Must be a whole number."; return null; }
    if (min != null && n < min) { errors[key] = `Must be at least ${min}.`; return null; }
    if (max != null && n > max) { errors[key] = `Must be at most ${max}.`; return null; }
    return n;
  };
  const id = (v: any, key: string) => num(v, key, { min: 1, int: true });
  const money = (v: any, key: string, units: Opt[], allowZero = false): Money => {
    const amount = num(v?.amount, key, { min: allowZero ? 0 : 0.01, max: 9_999_999 });
    const unit = amount == null ? null : one(v?.unit ?? units[0].value, units, `${key}Unit`);
    return { amount, unit };
  };

  const visitDate = typeof r.visitDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.visitDate) ? r.visitDate : "";
  if (!visitDate) errors.visitDate = "Pick the site visit date.";

  const durationValue = num(r.duration?.value, "duration", { min: 1, max: 10_000 });
  const directionVastu = many(r.directionVastu, DIRECTIONS, "directionVastu");
  if (directionVastu.includes("no_preference") && directionVastu.length > 1) {
    errors.directionVastu = "No Preference cannot be combined with a direction.";
  }

  const flatsRaw: any[] = Array.isArray(r.flats) ? r.flats : [];
  if (flatsRaw.length > 20) errors.flats = "At most 20 flats per visit.";
  const flats: FlatEntry[] = flatsRaw.slice(0, 20).map((f, i) => ({
    id: f?.id == null ? null : id(f.id, `flats.${i}.id`),
    inventoryUnitId: id(f?.inventoryUnitId, `flats.${i}.inventoryUnitId`),
    wing: str(f?.wing, `flats.${i}.wing`, 20),
    flatNo: str(f?.flatNo, `flats.${i}.flatNo`, 20),
    configuration: one(f?.configuration, CONFIGURATIONS, `flats.${i}.configuration`),
    configurationOther: str(f?.configurationOther, `flats.${i}.configurationOther`),
    flatPreferences: many(f?.flatPreferences, FLAT_PREFERENCES, `flats.${i}.flatPreferences`),
    flatPreferencesOther: str(f?.flatPreferencesOther, `flats.${i}.flatPreferencesOther`),
    customerComments: str(f?.customerComments, `flats.${i}.customerComments`, TEXT_MAX),
    quotedPrice: money(f?.quotedPrice, `flats.${i}.quotedPrice`, MONEY_UNITS),
    offeredUnitId: id(f?.offeredUnitId, `flats.${i}.offeredUnitId`),
    offeredWing: str(f?.offeredWing, `flats.${i}.offeredWing`, 20),
    offeredFlatNo: str(f?.offeredFlatNo, `flats.${i}.offeredFlatNo`, 20),
    customerOffer: money(f?.customerOffer, `flats.${i}.customerOffer`, MONEY_UNITS),
  }));

  const fin = r.financials ?? {};
  const notDisclosed = fin.notDisclosed === true;
  const financials: Financials = notDisclosed ? { ...emptyFinancials(), notDisclosed: true, monthlyIncome: { amount: null, unit: null } } : {
    notDisclosed: false,
    workProfile: one(fin.workProfile, WORK_PROFILES, "financials.workProfile"),
    jobLocation: str(fin.jobLocation, "financials.jobLocation"),
    monthlyIncome: money(fin.monthlyIncome, "financials.monthlyIncome", INCOME_UNITS),
    loanEligibility: one(fin.loanEligibility, LOAN_ELIGIBILITY, "financials.loanEligibility"),
    cibilScore: num(fin.cibilScore, "financials.cibilScore", { min: 300, max: 900, int: true }),
    preferredBank: one(fin.preferredBank, BANKS, "financials.preferredBank"),
  };

  const nextVisitPlanned = r.nextVisitPlanned === true ? true : r.nextVisitPlanned === false ? false : null;
  let nextVisitAt: string | null = null;
  if (nextVisitPlanned && r.nextVisitAt) {
    const d = new Date(r.nextVisitAt);
    if (Number.isNaN(d.getTime())) errors.nextVisitAt = "Invalid date.";
    else nextVisitAt = d.toISOString();
  }

  const otherProjectVisited: boolean | null =
    r.otherProjectVisited == null ? null : typeof r.otherProjectVisited === "boolean" ? r.otherProjectVisited : null;

  const value: ReportInput = {
    projectId: id(r.projectId, "projectId"),
    projectName: str(r.projectName, "projectName"),
    projectCodeName: str(r.projectCodeName, "projectCodeName"),
    visitDate,
    duration: { value: durationValue, unit: durationValue == null ? null : one(r.duration?.unit ?? "minutes", DURATION_UNITS, "durationUnit") },
    otherProjectVisited,
    otherProjectName: otherProjectVisited ? str(r.otherProjectName, "otherProjectName") : "",
    flats,
    directionVastu,
    buildingPreferences: many(r.buildingPreferences, BUILDING_PREFERENCES, "buildingPreferences"),
    buildingPreferencesOther: str(r.buildingPreferencesOther, "buildingPreferencesOther"),
    preferredView: str(r.preferredView, "preferredView"),
    futurePreferredLocation: str(r.futurePreferredLocation, "futurePreferredLocation"),
    previousSiteVisits: str(r.previousSiteVisits, "previousSiteVisits"),
    developerConnection: one(r.developerConnection, DEVELOPER_CONNECTION, "developerConnection"),
    competitorPlans: many(r.competitorPlans, COMPETITOR_PLANS, "competitorPlans"),
    competitorDetails: str(r.competitorDetails, "competitorDetails"),
    customerBudget: money(r.customerBudget, "customerBudget", MONEY_UNITS),
    ownContribution: money(r.ownContribution, "ownContribution", MONEY_UNITS, true),
    specialOffers: str(r.specialOffers, "specialOffers"),
    registrationPlan: one(r.registrationPlan, REGISTRATION_PLANS, "registrationPlan"),
    financials,
    decisionMakerName: str(r.decisionMakerName, "decisionMakerName"),
    familyMembers: num(r.familyMembers, "familyMembers", { min: 0, max: 50, int: true }),
    currentResidence: one(r.currentResidence, RESIDENCE, "currentResidence"),
    desiredConfigurations: many(r.desiredConfigurations, CONFIGURATIONS, "desiredConfigurations"),
    useType: one(r.useType, USE_TYPES, "useType"),
    planningPurchase: one(r.planningPurchase, PURCHASE_TIMELINES, "planningPurchase"),
    loanPlanned: one(r.loanPlanned, LOAN_PLANNED, "loanPlanned"),
    bankerConnected: str(r.bankerConnected, "bankerConnected"),
    jobDesignation: str(r.jobDesignation, "jobDesignation"),
    supervisorUserId: id(r.supervisorUserId, "supervisorUserId"),
    smAssessment: one(r.smAssessment, ASSESSMENTS, "smAssessment"),
    objections: many(r.objections, OBJECTIONS, "objections"),
    objectionOther: str(r.objectionOther, "objectionOther"),
    nextAction: one(r.nextAction, NEXT_ACTIONS, "nextAction"),
    notifyFollowup: r.notifyFollowup === true,
    callbackAt: (() => {
      if (!r.callbackAt) return null;
      const d = new Date(r.callbackAt as string);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    })(),
    smComments: str(r.smComments, "smComments", TEXT_MAX),
    nextVisitPlanned,
    nextVisitAt,
    followupRemarks: str(r.followupRemarks, "followupRemarks", TEXT_MAX),
  };

  // Submit asks only for the few things a report is meaningless without.
  // Everything descriptive stays optional; empty means "not captured", never "no".
  if (mode === "submit") {
    const hasFlat = value.flats.some((f) => f.configuration || f.flatNo || f.inventoryUnitId);
    if (!hasFlat) errors.flats = "Add at least one flat shown (configuration or flat number).";
    if (value.nextVisitPlanned && !value.nextVisitAt) errors.nextVisitAt = "Pick the planned visit date.";
  }

  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

// ── Legacy columns on walkin_enquiries (kept in sync on submit) ─────────────
export function formatMoney(m: Money | null | undefined): string {
  if (!m || m.amount == null) return "";
  const n = Number.isInteger(m.amount) ? String(m.amount) : String(Number(m.amount.toFixed(2)));
  return `${n} ${m.unit === "crore" ? "CRORE" : m.unit === "thousand" ? "THOUSAND" : "LAKH"}`;
}

/**
 * The legacy Sales Form columns that filters, analytics, the walk-in queue and
 * the lead header still read. Only fields with a faithful mapping are written;
 * `undefined` means "leave the lead's current value alone".
 */
export function legacyLeadColumns(r: ReportInput): {
  property_type?: string; sales_budget?: string; lead_interest_status?: string;
  use_type?: string; planning_purchase?: string; loan_planned_confirmed?: string;
} {
  const out: ReturnType<typeof legacyLeadColumns> = {};
  const cfg = r.flats.find((f) => f.configuration)?.configuration ?? r.desiredConfigurations[0];
  if (cfg) {
    const flat = r.flats.find((f) => f.configuration === cfg);
    out.property_type = cfg === "other" ? (flat?.configurationOther || "Other") : labelOf(CONFIGURATIONS, cfg);
  }
  const budget = formatMoney(r.customerBudget);
  if (budget) out.sales_budget = budget;
  const interest: Record<string, string> = {
    interested: "Interested", not_interested: "Not Interested", ngd: "NON GENUINE DEMAND (NGD)",
  };
  // "Neutral" has no legacy equivalent, so the lead keeps whatever it had.
  if (r.smAssessment && interest[r.smAssessment]) out.lead_interest_status = interest[r.smAssessment];
  if (r.useType) out.use_type = labelOf(USE_TYPES, r.useType);
  if (r.planningPurchase) out.planning_purchase = labelOf(PURCHASE_TIMELINES, r.planningPurchase);
  if (r.loanPlanned && LOAN_PLANNED_LEGACY[r.loanPlanned]) out.loan_planned_confirmed = LOAN_PLANNED_LEGACY[r.loanPlanned];
  // sales_remark is deliberately NOT written. It held the old form's free-text
  // "Remark"; internal Sales Manager comments live in site_visit_reports.sm_comments
  // and must not be published into a lead-level column.
  return out;
}

/** Heading of the timeline note this module writes. */
export const SITE_VISIT_NOTE_MARKER = `${MODULE_NAME} `;
/** Heading the retired Sales Form wrote. Historical notes still carry it. */
export const LEGACY_SALESFORM_MARKER = "Detailed Salesform Submitted";
/** Exact prefixes. Both writers put the heading first (580/580 legacy notes checked). */
export const SALES_NOTE_PREFIXES = ["📝 Detailed Salesform Submitted:", `🏢 ${SITE_VISIT_NOTE_MARKER}`] as const;
/**
 * True for both the old Sales Form note and the new visit-report note. The lead
 * tables derive Property Type / Budget / Lead Status / Location from the latest
 * such note, so every reader must recognise both.
 *
 * Prefix match, not substring: a free-text note that merely mentions the
 * heading must not be parsed as a report.
 */
export function isSalesFormNote(message: unknown): boolean {
  if (typeof message !== "string") return false;
  return SALES_NOTE_PREFIXES.some((p) => message.startsWith(p));
}

/**
 * True when user-typed text would be read as a report note. Only the report
 * writers (site-visit-reports, the deprecated sales-form-submit) may create
 * those; /api/followups refuses them so a note cannot forge the Property Type,
 * Budget or Lead Status the lead tables display.
 */
export function looksLikeReservedSalesNote(message: unknown): boolean {
  return typeof message === "string" && isSalesFormNote(message.replace(/^\s+/, ""));
}

/**
 * The follow-up timeline note. It leaves out quoted prices, customer offers,
 * own contribution and the whole financial profile, because every role on the
 * lead reads the timeline. It keeps the "• Label: value" lines the old Sales
 * Form note had (Property Type, Location, Budget, Use Type, Planning to
 * Purchase, Loan Planned, Lead Status) so the lead tables, which parse those
 * lines, keep working. Those values were already visible to every role under
 * the old form; SM comments and the financial profile never appear here.
 */
export function timelineMessage(r: ReportInput, isUpdate = false, ctx: { location?: string | null } = {}): string {
  const flats = r.flats
    .filter((f) => f.configuration || f.flatNo)
    .map((f) => [labelOf(CONFIGURATIONS, f.configuration), [f.wing, f.flatNo].filter(Boolean).join("-")].filter(Boolean).join(" "))
    .join(", ");
  // No Section 6 lines (assessment, next action, objections, SM comments):
  // receptionists read this timeline and must not see internal feedback.
  // "Lead Status" below is the legacy interest status every role always saw.
  const lines = [
    `🏢 ${MODULE_NAME} ${isUpdate ? "updated" : "submitted"}:`,
    `• Visit: ${r.visitDate}${r.projectName ? ` · ${r.projectName}` : ""}`,
    `• Flats shown: ${flats || "N/A"}`,
  ];
  const legacy = legacyLeadColumns(r);
  if (legacy.property_type) lines.push(`• Property Type: ${legacy.property_type}`);
  if (ctx.location) lines.push(`• Location: ${ctx.location}`);
  if (legacy.sales_budget) lines.push(`• Budget: ${legacy.sales_budget}`);
  if (legacy.use_type) lines.push(`• Use Type: ${legacy.use_type}`);
  if (legacy.planning_purchase) lines.push(`• Planning to Purchase: ${legacy.planning_purchase}`);
  if (legacy.loan_planned_confirmed) lines.push(`• Loan Planned: ${legacy.loan_planned_confirmed}`);
  if (legacy.lead_interest_status) lines.push(`• Lead Status: ${legacy.lead_interest_status}`);
  if (r.nextVisitPlanned && r.nextVisitAt) {
    lines.push(`• Next visit: ${new Date(r.nextVisitAt).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })}`);
  }
  return lines.join("\n");
}

// ── Access (mirrored by the server; the UI only uses it to shape the form) ───
const norm = (role: unknown) => String(role ?? "").trim().toLowerCase().replace(/_/g, " ");
export const SITE_VISIT_WRITE_ROLES = new Set(["admin", "site head", "sales manager", "senior sales manager", "receptionist"]);
export const ORG_WIDE_ROLES = new Set(["admin", "site head"]);
/** Roles that may ever see the financial profile; the lead owner/author check is server-side. */
export const FINANCIAL_ROLES = new Set(["admin", "site head", "sales manager", "senior sales manager"]);
export const canUseSiteVisitInsights = (role: unknown) => SITE_VISIT_WRITE_ROLES.has(norm(role));
export const isFinancialRole = (role: unknown) => FINANCIAL_ROLES.has(norm(role));
export const isOrgWideRole = (role: unknown) => ORG_WIDE_ROLES.has(norm(role));
export { norm as normalizeSvRole };
