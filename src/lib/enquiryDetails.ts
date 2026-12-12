// lib/enquiryDetails.ts — the walk-in enquiry's customer details, as shown and
// corrected inside Site Visit & Customer Insights.
//
// Pure module (client + server). The lead row in walkin_enquiries is the one
// canonical copy of these values. The feedback form shows them, and a Sales
// Manager may correct them there; a correction is applied to the lead inside
// the report's own save transaction (lib/siteVisitInsightsDb.ts), audited in
// lead_enquiry_corrections, and the report keeps a snapshot of what the lead
// said before and after. Nothing here is copied into a second customer record.
//
// Stored formats are exactly what the walk-in POST writes, so every existing
// reader (lead tables, filters, analytics, formatBudget) keeps working:
//   budget            "40 LAKH" | "40 LAKH - 1 CRORE" | "Not Disclosed" | "Pending"
//   email / address / occupation / configuration / purpose   value or "N/A"
//   loan_planned      "Yes" | "No" | "Pending"
//   pin_code / city / preferred_location                      value or NULL
//
// Mobile, alternate mobile, enquiry source (with its Channel Partner link and
// "Others" text) and the assignment details are read-only here: a phone change
// must go through the duplicate-phone rule, and source / assignment drive CP
// commission and the assignment log, which have their own audited paths.
import { composeBudgetString } from "@/lib/formatBudget";

// ── Option lists (shared with the walk-in form) ─────────────────────────────
export const OCCUPATIONS = ["Salaried", "Self Employed", "Business owner", "House maker"] as const;
export const PURPOSES = ["Personal use", "Investment", "Second home"] as const;
export const LOAN_PLANNED_OPTIONS = ["Yes", "No"] as const;
export const BUDGET_UNITS = [{ value: "lakh", label: "Lakh" }, { value: "crore", label: "Crore" }] as const;

// Full standardised Indian real-estate configuration list. Order here
// determines order in the walk-in combobox and in every configuration chart.
export const CONFIG_OPTIONS = [
  // ── Residential Apartments ──
  "Studio", "1 RK", "1 BHK", "1.5 BHK", "2 BHK", "2.5 BHK", "3 BHK", "3.5 BHK", "4 BHK", "4.5 BHK", "5 BHK", "5+ BHK",
  "Duplex", "Penthouse", "Loft",
  // ── Independent Residential ──
  "Villa", "Bungalow", "Row House", "Townhouse", "Independent House", "Farm House",
  // ── Land ──
  "Residential Plot", "NA Plot", "Agricultural Land",
  // ── Commercial ──
  "Office", "Retail Shop", "Showroom", "Commercial Space", "Warehouse", "Industrial Unit", "Co-working Space",
  // ── Fallback ──
  "Other",
] as const;

// ── Shapes ──────────────────────────────────────────────────────────────────
export type BudgetUnit = "lakh" | "crore";
export type BudgetBound = { amount: number | null; unit: BudgetUnit };
export type EnquiryBudget = {
  /** Customer declined to share a budget — distinct from "not provided" (both bounds empty). */
  notDisclosed: boolean;
  min: BudgetBound;
  max: BudgetBound;
};

/** The correctable fields, keyed by their form name. */
export type EnquiryEditable = {
  name: string;
  email: string;
  address: string;
  pinCode: string;
  city: string;
  occupation: string;
  budget: EnquiryBudget;
  configuration: string;
  preferredLocation: string;
  purpose: string;
  loanPlanned: string;
};
export type EnquiryField = keyof EnquiryEditable;

export const ENQUIRY_FIELDS: { key: EnquiryField; label: string; column: string; section: "personal" | "preferences" }[] = [
  { key: "name", label: "Customer Name", column: "name", section: "personal" },
  { key: "address", label: "Address", column: "address", section: "personal" },
  { key: "pinCode", label: "PIN Code", column: "pin_code", section: "personal" },
  { key: "city", label: "City", column: "city", section: "personal" },
  { key: "email", label: "Email", column: "email", section: "personal" },
  { key: "occupation", label: "Occupation", column: "occupation", section: "personal" },
  { key: "budget", label: "Budget", column: "budget", section: "preferences" },
  { key: "configuration", label: "Configuration", column: "configuration", section: "preferences" },
  { key: "preferredLocation", label: "Preferred Location", column: "preferred_location", section: "preferences" },
  { key: "purpose", label: "Purpose", column: "purpose", section: "preferences" },
  { key: "loanPlanned", label: "Loan Planned", column: "loan_planned", section: "preferences" },
];
export const ENQUIRY_FIELD_KEYS = ENQUIRY_FIELDS.map((f) => f.key);
export const enquiryFieldLabel = (k: string) => ENQUIRY_FIELDS.find((f) => f.key === k)?.label ?? k;

/** Read-only context shown beside the correctable fields. Phones arrive already masked by the server. */
export type EnquiryContext = {
  mobile: string | null;
  altMobile: string | null;
  siteLocation: string | null;
  source: string | null;
  sourceOther: string | null;
  referralName: string | null;
  cpName: string | null;
  cpCompany: string | null;
  cpPhone: string | null;
  enquiryDate: string | null;   // ISO
  assignedTo: string | null;
  assignedBy: string | null;
  assignedAt: string | null;    // ISO
};

// ── Lead row → form values ──────────────────────────────────────────────────
const EMPTY_SENTINELS = new Set(["", "n/a", "na", "pending", "-", "—", "null", "undefined"]);
/** The walk-in form stores "N/A" / "Pending" for a skipped field; the form shows those as empty. */
export const cleanLeadText = (v: unknown): string => {
  const s = v == null ? "" : String(v).trim();
  return EMPTY_SENTINELS.has(s.toLowerCase()) ? "" : s;
};

const emptyBound = (): BudgetBound => ({ amount: null, unit: "lakh" });
export const emptyBudget = (): EnquiryBudget => ({ notDisclosed: false, min: emptyBound(), max: emptyBound() });

const BOUND_RE = /^(\d+(?:\.\d+)?)\s*(lakh|lakhs|lac|lacs|l|crore|crores|cr)$/i;
function parseBound(s: string): BudgetBound | null {
  const m = s.trim().match(BOUND_RE);
  if (!m) return null;
  const unit: BudgetUnit = /^c/i.test(m[2]) ? "crore" : "lakh";
  return { amount: Number(m[1]), unit };
}

/**
 * Splits a stored lead budget back into the form's min / max.
 * `parsed: false` means a legacy free-text value the form cannot represent;
 * it is shown as-is and stays untouched unless the user enters a new budget.
 */
export function parseLeadBudget(raw: unknown): { budget: EnquiryBudget; parsed: boolean; raw: string } {
  const text = raw == null ? "" : String(raw).trim();
  if (/^not\s+disclosed$/i.test(text)) return { budget: { ...emptyBudget(), notDisclosed: true }, parsed: true, raw: text };
  if (!cleanLeadText(text)) return { budget: emptyBudget(), parsed: true, raw: "" };
  const parts = text.split(/\s+-\s+/);
  if (parts.length <= 2) {
    const a = parseBound(parts[0]);
    const b = parts[1] != null ? parseBound(parts[1]) : null;
    if (a && (parts.length === 1 || b)) return { budget: { notDisclosed: false, min: a, max: b ?? emptyBound() }, parsed: true, raw: text };
  }
  return { budget: emptyBudget(), parsed: false, raw: text };
}

/** Same string the walk-in form sends for the same inputs. */
export function composeLeadBudget(b: EnquiryBudget): string {
  if (b.notDisclosed) return "Not Disclosed";
  const n = (x: number | null) => (x == null ? "" : String(Number(x.toFixed(2))));
  return composeBudgetString(n(b.min.amount), b.min.unit, n(b.max.amount), b.max.unit) || "Pending";
}

export const budgetInLakh = (x: BudgetBound) => (x.amount == null ? null : x.amount * (x.unit === "crore" ? 100 : 1));

export function leadEnquiryValues(lead: Record<string, any>): EnquiryEditable {
  return {
    name: lead.name == null ? "" : String(lead.name).trim(),
    email: cleanLeadText(lead.email),
    address: cleanLeadText(lead.address),
    pinCode: cleanLeadText(lead.pin_code),
    city: cleanLeadText(lead.city),
    occupation: cleanLeadText(lead.occupation),
    budget: parseLeadBudget(lead.budget).budget,
    configuration: cleanLeadText(lead.configuration),
    preferredLocation: cleanLeadText(lead.preferred_location),
    purpose: cleanLeadText(lead.purpose),
    loanPlanned: cleanLeadText(lead.loan_planned),
  };
}

// ── Comparison / display ────────────────────────────────────────────────────
const sameBudget = (a: EnquiryBudget, b: EnquiryBudget) =>
  a.notDisclosed === b.notDisclosed && (a.notDisclosed || composeLeadBudget(a) === composeLeadBudget(b));

export function sameEnquiryValue(field: EnquiryField, a: unknown, b: unknown): boolean {
  if (field === "budget") return sameBudget(a as EnquiryBudget, b as EnquiryBudget);
  return String(a ?? "").trim() === String(b ?? "").trim();
}

/** "Not disclosed" (the customer declined) is never shown as "Not provided" (nothing captured). */
export function displayEnquiryValue(field: EnquiryField, v: unknown): string {
  if (field === "budget") {
    const b = v as EnquiryBudget;
    if (b?.notDisclosed) return "Not disclosed";
    const s = b ? composeLeadBudget(b) : "Pending";
    return s === "Pending" ? "Not provided" : s;
  }
  const s = String(v ?? "").trim();
  return s || "Not provided";
}

// ── Corrections (server-side source of truth) ───────────────────────────────
/** One correction: the value the form was showing (`from`) and the new value (`to`). */
export type EnquiryCorrection<K extends EnquiryField = EnquiryField> = { from: EnquiryEditable[K]; to: EnquiryEditable[K] };
export type EnquiryCorrections = Partial<{ [K in EnquiryField]: EnquiryCorrection<K> }>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LIMITS: Partial<Record<EnquiryField, number>> = {
  name: 255, email: 255, address: 500, city: 100, preferredLocation: 255, configuration: 100, occupation: 255, purpose: 100,
};

function normText(field: EnquiryField, v: unknown, errors: Record<string, string>, key: string): string {
  if (v == null) return "";
  if (typeof v !== "string") { errors[key] = "Must be text."; return ""; }
  const t = v.trim().replace(/\s+/g, " ");
  const max = LIMITS[field];
  if (max && t.length > max) errors[key] = `Keep it under ${max} characters.`;
  return t;
}

function normBound(v: any, errors: Record<string, string>, key: string): BudgetBound {
  const unit: BudgetUnit = v?.unit === "crore" ? "crore" : v?.unit == null || v?.unit === "lakh" ? "lakh" : (errors[`${key}Unit`] = "Invalid unit.", "lakh");
  if (v?.amount == null || v?.amount === "") return { amount: null, unit };
  const n = Number(v.amount);
  if (!Number.isFinite(n) || n <= 0) { errors[key] = "Enter an amount above 0."; return { amount: null, unit }; }
  if (n > 999) { errors[key] = "Enter at most 999."; return { amount: null, unit }; }
  if (Math.round(n * 100) !== n * 100) { errors[key] = "Use at most two decimals."; return { amount: null, unit }; }
  return { amount: n, unit };
}

/** Validates one value against the same rules the walk-in form applies. */
export function normalizeEnquiryValue(field: EnquiryField, raw: unknown, errors: Record<string, string>, key = `enquiry.${field}`): any {
  switch (field) {
    case "budget": {
      const b = (raw && typeof raw === "object" ? raw : {}) as any;
      if (b.notDisclosed === true) return { ...emptyBudget(), notDisclosed: true };
      const min = normBound(b.min, errors, `${key}.min`);
      const max = normBound(b.max, errors, `${key}.max`);
      const lo = budgetInLakh(min), hi = budgetInLakh(max);
      if (lo != null && hi != null && hi < lo) errors[`${key}.max`] = "Maximum budget must be at least the minimum.";
      return { notDisclosed: false, min, max };
    }
    case "name": {
      const t = normText(field, raw, errors, key);
      if (!t) errors[key] = "Customer name cannot be empty.";
      return t;
    }
    case "email": {
      const t = normText(field, raw, errors, key);
      if (t && !EMAIL_RE.test(t)) errors[key] = "Enter a valid email address.";
      return t;
    }
    case "pinCode": {
      const t = normText(field, raw, errors, key);
      if (t && !/^\d{6}$/.test(t)) errors[key] = "PIN code must be 6 digits.";
      return t;
    }
    case "occupation": return oneOf(field, raw, OCCUPATIONS, errors, key);
    case "purpose": return oneOf(field, raw, PURPOSES, errors, key);
    case "loanPlanned": return oneOf(field, raw, LOAN_PLANNED_OPTIONS, errors, key);
    case "configuration": return oneOf(field, raw, CONFIG_OPTIONS, errors, key);
    default: return normText(field, raw, errors, key);
  }
}

function oneOf(field: EnquiryField, raw: unknown, opts: readonly string[], errors: Record<string, string>, key: string): string {
  const t = normText(field, raw, errors, key);
  if (t && !opts.includes(t)) errors[key] = "Invalid choice.";
  return t;
}

/**
 * Parses `{ [field]: { from, to } }`. Unknown fields are rejected, `to` is
 * validated like the walk-in form, and `from` is kept as sent (it is compared
 * with the live lead, not validated). No-op entries (to === from) are dropped.
 */
export function normalizeEnquiryCorrections(raw: unknown):
  { ok: true; value: EnquiryCorrections } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (raw == null) return { ok: true, value: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: { enquiry: "Invalid enquiry corrections." } };
  const out: EnquiryCorrections = {};
  for (const [k, c] of Object.entries(raw as Record<string, any>)) {
    if (!ENQUIRY_FIELD_KEYS.includes(k as EnquiryField)) { errors[`enquiry.${k}`] = "This field cannot be corrected here."; continue; }
    const field = k as EnquiryField;
    if (!c || typeof c !== "object" || !("to" in c)) { errors[`enquiry.${k}`] = "Invalid correction."; continue; }
    const to = normalizeEnquiryValue(field, c.to, errors);
    const fromErrors: Record<string, string> = {};
    // `from` is only compared, never stored as-is: normalise it the same way
    // (without reporting errors) so formatting differences do not look stale.
    const from = field === "budget" ? normalizeEnquiryValue(field, c.from, fromErrors)
      : typeof c.from === "string" ? c.from.trim().replace(/\s+/g, " ") : "";
    if (!sameEnquiryValue(field, from, to)) (out as any)[field] = { from, to };
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value: out };
}

/** Lead column values for a set of corrections, in the walk-in POST's stored format. */
export function enquiryLeadColumns(c: EnquiryCorrections): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of ENQUIRY_FIELDS) {
    const entry = (c as any)[f.key] as EnquiryCorrection | undefined;
    if (!entry) continue;
    const v = entry.to as any;
    switch (f.key) {
      case "budget": out.budget = composeLeadBudget(v); out.budget_unit = null; break;
      case "loanPlanned": out.loan_planned = v || "Pending"; break;
      case "pinCode": case "city": case "preferredLocation": out[f.column] = v || null; break;
      case "name": out.name = v; break;
      default: out[f.column] = v || "N/A";
    }
  }
  return out;
}

/** Text kept in the audit trail for one value. */
export const auditText = (field: EnquiryField, v: unknown): string | null => {
  if (field === "budget") {
    const s = composeLeadBudget(v as EnquiryBudget);
    return s === "Pending" ? null : s;
  }
  const s = String(v ?? "").trim();
  return s || null;
};
