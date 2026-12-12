// lib/sourcingProjection.ts
//
// The Sourcing Manager's view of a partner's activity (Stage 0a-1B). Pure and
// server-side: it runs before a response is built, so the browser never receives
// what it must not show. Every projector is an ALLOW-LIST: a key that is not
// named here is dropped, so a column added to a query later cannot leak by default.
//
// What a Sourcing Manager reads, by design:
//   - ordinary typed notes, with phone numbers and email addresses masked
//     (best effort: regex masking cannot promise that nothing sensitive remains
//     in free text, and this file does not claim it does);
//   - calls as a duration / recording-available / note line, never the dialled
//     number, the recording key or the session id;
//   - loan updates as "Loan required / Status" only, from fixed vocabularies;
//   - booking submissions without the amount line;
//   - reminder notes as a header only.
// Never: internal_message / sm_reply, any other follow-up type, voice-call AI
// summaries (header only, pending decision D31), customer address, occupation or
// employer, raw customer phone / email.
//
// Pending decisions this file implements as the SAFE default (none is silently
// widened): D3 phone mask format, D30 address/occupation/employer hidden, D31
// system-note content hidden, D32 typed notes shown with best-effort masking.

type Row = Record<string, unknown>;

const pick = (row: Row, keys: readonly string[]): Row => {
  const out: Row = {};
  for (const k of keys) if (k in row) out[k] = row[k];
  return out;
};

// ── Contact masking ─────────────────────────────────────────────────────────

/** `98••••3210`: first two and last four digits of the last ten. Non-phone values pass through. */
export function maskPhoneFixed(phone: unknown): string {
  const s = String(phone ?? "").trim();
  if (!s) return "";
  const digits = s.replace(/\D/g, "");
  if (digits.length < 7) return s; // "N/A", "Pending", too short to be a number
  const d = digits.slice(-10);
  return `${d.slice(0, 2)}${"•".repeat(Math.max(1, d.length - 6))}${d.slice(-4)}`;
}

/** `a•••@domain`. A separate function: an email is not a phone number. */
export function maskEmailAddress(email: unknown): string {
  const s = String(email ?? "").trim();
  if (!s || s === "N/A") return s;
  const at = s.lastIndexOf("@");
  if (at < 1) return "•••";
  return `${s[0]}•••${s.slice(at)}`;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// A run of digits with common separators, at least 8 digits in total.
const PHONE_RUN_RE = /(?<![\w])\+?\d[\d\s().-]{6,}\d(?![\w])/g;
const DATE_LIKE_RE = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4})$/;

/**
 * Mask emails and phone-like digit runs in typed text. Best effort by nature:
 * it will over-mask long digit strings such as an unformatted amount, and it
 * cannot recognise a number spelled out in words.
 */
export function redactFreeText(text: unknown): string {
  const s = String(text ?? "");
  return s
    .replace(EMAIL_RE, (m) => maskEmailAddress(m))
    .replace(PHONE_RUN_RE, (m) => {
      const t = m.trim();
      if (DATE_LIKE_RE.test(t)) return m;
      return t.replace(/\D/g, "").length >= 8 ? maskPhoneFixed(t) : m;
    });
}

// ── Follow-ups ──────────────────────────────────────────────────────────────

/** Follow-up types a Sourcing Manager may see at all. Anything else is excluded. */
export const SM_VISIBLE_FOLLOWUP_TYPES: ReadonlySet<string> = new Set(["note", "call", "voice_call"]);

export type SmFollowUpKind = "note" | "call" | "voice_call" | "loan" | "booking" | "reminder";

export interface SmFollowUp {
  id: unknown;
  lead_id: unknown;
  message: string;
  created_by_name: unknown;
  created_at: unknown;
  followup_date: unknown;
  site_visit_date: unknown;
  client_name: unknown;
  kind: SmFollowUpKind;
  /** True when part of the original text was dropped or replaced. */
  redacted: boolean;
}

const LOAN_REQUIRED = new Map([["yes", "Yes"], ["no", "No"], ["not sure", "Not Sure"]]);
const LOAN_STATUS = new Map([["approved", "Approved"], ["in progress", "In Progress"], ["rejected", "Rejected"]]);

function loanSummary(message: string): string {
  const field = (label: string) => {
    const m = message.match(new RegExp(`•\\s*${label}:\\s*([^\\n\\r]*)`, "i"));
    return (m?.[1] ?? "").trim().toLowerCase();
  };
  const required = LOAN_REQUIRED.get(field("Loan Required")) ?? "—";
  const status = LOAN_STATUS.get(field("Status")) ?? "—";
  return `🏦 Loan Update: Loan required: ${required} · Status: ${status}`;
}

function callSummary(raw: string): string {
  let o: Row | null = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") o = parsed as Row;
  } catch { /* not JSON: fall through to the bare label */ }
  if (!o) return "Call";
  const secs = Math.max(0, Math.floor(Number(o.duration_seconds) || 0));
  let line = `Call · ${Math.floor(secs / 60)}m ${secs % 60}s`;
  if (o.recording_r2_key) line += " · recording available";
  const note = typeof o.note === "string" ? o.note.trim() : "";
  if (note) line += ` · ${redactFreeText(note)}`;
  return line;
}

const REMINDER_PREFIXES = ["🔔", "✅ Reminder completed", "❌ Reminder cancelled", "🗑️ Reminder deleted", "✅ Reminder completed", "❌ Reminder cancelled"];

/**
 * One follow-up row, or null when a Sourcing Manager may not see it. The row must
 * carry follow_up_type; a missing type is an ordinary note (the column default).
 */
export function projectFollowUp(row: Row): SmFollowUp | null {
  const type = String(row.follow_up_type ?? "note").trim().toLowerCase() || "note";
  if (!SM_VISIBLE_FOLLOWUP_TYPES.has(type)) return null;
  const raw = String(row.message ?? "");

  let kind: SmFollowUpKind = "note";
  let message: string;
  let redacted = false;

  if (type === "call") {
    kind = "call";
    message = callSummary(raw);
    redacted = true;
  } else if (type === "voice_call") {
    kind = "voice_call";
    message = "AI voice call (summary not shown)";
    redacted = true;
  } else if (raw.includes("🏦 Loan Update")) {
    kind = "loan";
    message = loanSummary(raw);
    redacted = true;
  } else if (raw.trimStart().startsWith("📋 Booking Application Submitted")) {
    kind = "booking";
    const kept = raw.split(/\r?\n/).filter((l) => !/^\s*•\s*Amount\b/i.test(l));
    message = redactFreeText(kept.join("\n"));
    redacted = kept.length !== raw.split(/\r?\n/).length;
  } else if (REMINDER_PREFIXES.some((p) => raw.trimStart().startsWith(p))) {
    kind = "reminder";
    const cut = raw.indexOf(": ");
    message = cut === -1 ? raw : raw.slice(0, cut);
    redacted = cut !== -1;
  } else {
    message = redactFreeText(raw);
    redacted = message !== raw;
  }

  return {
    id: row.id,
    lead_id: row.lead_id,
    message,
    created_by_name: row.created_by_name,
    created_at: row.created_at,
    followup_date: row.followup_date ?? null,
    site_visit_date: row.site_visit_date ?? null,
    client_name: row.client_name,
    kind,
    redacted,
  };
}

// ── Enquiries, visits, bookings, partner ────────────────────────────────────

const ENQUIRY_KEYS = [
  "id", "sr_no", "created_at", "enquiry_date", "status", "client_name",
  "city", "pin_code", "preferred_location", "budget", "configuration", "purpose", "loan_planned",
  "assigned_to", "assigned_receptionist", "sourcing_manager_id", "sourcing_manager_name",
] as const;

/** Customer address, occupation and employer are not in this list on purpose (D30). */
export function projectEnquiry(row: Row): Row {
  return {
    ...pick(row, ENQUIRY_KEYS),
    client_phone: maskPhoneFixed(row.client_phone),
    alt_phone: maskPhoneFixed(row.alt_phone),
    email: maskEmailAddress(row.email),
  };
}

const SITE_VISIT_KEYS = ["id", "lead_id", "visit_date", "status", "created_by", "role", "created_at", "client_name"] as const;

export function projectSiteVisit(row: Row): Row {
  return { ...pick(row, SITE_VISIT_KEYS), notes: row.notes == null ? row.notes : redactFreeText(row.notes) };
}

const BOOKING_KEYS = [
  "id", "booking_number", "lead_id", "created_at", "booking_status", "booking_date",
  "expected_registration_date", "expected_disbursement_date",
] as const;

/** No commercial figure is in the list, and a booking with no lead never reaches here. */
export function projectBooking(row: Row): Row {
  return pick(row, BOOKING_KEYS);
}

const PARTNER_KEYS = [
  "id", "name", "company_name", "rera_registration_no", "pan_number", "phone", "email",
  "office_address", "pin_code", "city", "owner_contact_person", "gst_number", "status",
  "created_by", "created_at", "updated_by", "updated_at",
  "assigned_sourcing_manager_id", "assigned_sourcing_manager_at", "assigned_sourcing_manager_by",
  "assigned_sourcing_manager_name", "assigned_sourcing_manager_username",
  "assigned_sourcing_manager_email", "assigned_sourcing_manager_phone", "assigned_sourcing_manager_active",
] as const;

/** The partner's own profile: the Sourcing Manager is its owner. Other columns are dropped. */
export function projectPartner(row: Row): Row {
  return pick(row, PARTNER_KEYS);
}

// ── CP enquiry list / detail rows ───────────────────────────────────────────

const HIDDEN_ENQUIRY_COLUMNS = ["address", "occupation", "organization"] as const;

/**
 * A /api/cp-enquiries row for a Sourcing Manager: customer contact masked, and the
 * customer's address, occupation and employer nulled (keys stay so the drawer's
 * null checks keep working). The row's other columns are unchanged: this is a
 * redaction of the known-sensitive set on a wide row, not an allow-list.
 */
export function redactCpEnquiryRow<T extends Row>(row: T): T {
  const out: Row = { ...row };
  for (const k of HIDDEN_ENQUIRY_COLUMNS) if (k in out) out[k] = null;
  if ("client_phone" in out) out.client_phone = maskPhoneFixed(out.client_phone);
  if ("alt_phone" in out) out.alt_phone = maskPhoneFixed(out.alt_phone);
  if ("email" in out) out.email = maskEmailAddress(out.email);
  return out as T;
}
