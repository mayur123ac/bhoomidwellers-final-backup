// src/lib/enquirySubmitOutcome.ts
//
// One contract for the walk-in enquiry POST's non-success answers, shared by
// the route (builders) and the receptionist form (interpreter). Pure: no DB,
// no React — safe to import on either side.
//
//   409 DUPLICATE_LEAD     same phone, same organization, within 24 h
//   503 LEAD_LOCK_TIMEOUT  another submission for this phone is still running
//   503 DB_UNAVAILABLE     the database could not be reached / timed out
//   500 ENQUIRY_FAILED     anything else — never the raw database message
//
// Organization isolation: the duplicate is found by an org-scoped query, so it
// is always the caller's own organization's lead. Its id/date/lead number are
// included only for roles that can already list every lead of their
// organization via GET /api/walkin_enquiries (everyone except Sourcing Manager,
// whose sanctioned view is /api/cp-enquiries). The customer's name, phone and
// email are never included — the receptionist just typed the phone, and the
// form opens the lead through the normal, masked lead views.

export type DuplicateLeadInfo = {
  leadId: number;
  leadNumber: number | null; // sr_no, as shown in the lead tables
  createdAt: string | null;  // ISO-8601
  assignedTo: string | null; // manager name, already visible in the lead list
};

export type DuplicateLeadBody = {
  success: false;
  code: "DUPLICATE_LEAD";
  reason: "double_submit" | "within_24h";
  message: string;
  canOpen: boolean;
  duplicate: DuplicateLeadInfo | null;
};

export type RetryableBody = {
  success: false;
  code: "LEAD_LOCK_TIMEOUT" | "DB_UNAVAILABLE";
  message: string;
  retryable: true;
  retryAfterSeconds: number;
};

export type FailedBody = { success: false; code: "ENQUIRY_FAILED"; message: string; retryable: false };

const ROLES_WITHOUT_ORG_LEAD_LIST = new Set(["sourcing manager"]);

const normalizeRole = (role: unknown) =>
  String(role ?? "").trim().toLowerCase().replace(/[_\s]+/g, " ");

/** Same rule as GET /api/walkin_enquiries: every role but Sourcing Manager lists the org's leads. */
export function canOpenOrgLead(role: unknown): boolean {
  const r = normalizeRole(role);
  return r !== "" && !ROLES_WITHOUT_ORG_LEAD_LIST.has(r);
}

const toIso = (v: unknown): string | null => {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function buildDuplicateLeadBody(args: {
  reason: "double_submit" | "within_24h";
  message: string;
  existing: { id: number; created_at: Date | string; sr_no?: number | null; assigned_to?: string | null };
  sessionRole: unknown;
}): DuplicateLeadBody {
  const canOpen = canOpenOrgLead(args.sessionRole);
  return {
    success: false,
    code: "DUPLICATE_LEAD",
    reason: args.reason,
    message: args.message,
    canOpen,
    duplicate: canOpen
      ? {
          leadId: Number(args.existing.id),
          leadNumber: args.existing.sr_no == null ? null : Number(args.existing.sr_no),
          createdAt: toIso(args.existing.created_at),
          assignedTo: args.existing.assigned_to ?? null,
        }
      : null,
  };
}

export const LOCK_TIMEOUT_RETRY_AFTER_S = 2;
export const DB_UNAVAILABLE_RETRY_AFTER_S = 5;

export function buildLockTimeoutBody(): RetryableBody {
  return {
    success: false,
    code: "LEAD_LOCK_TIMEOUT",
    message: "Another submission for this phone number is still being processed. Please try again in a few seconds.",
    retryable: true,
    retryAfterSeconds: LOCK_TIMEOUT_RETRY_AFTER_S,
  };
}

export function buildDbUnavailableBody(): RetryableBody {
  return {
    success: false,
    code: "DB_UNAVAILABLE",
    message: "The server is temporarily busy. Your enquiry was not saved — please try again.",
    retryable: true,
    retryAfterSeconds: DB_UNAVAILABLE_RETRY_AFTER_S,
  };
}

export function buildFailedBody(): FailedBody {
  return {
    success: false,
    code: "ENQUIRY_FAILED",
    message: "The enquiry could not be saved. Please try again, or contact your administrator if it keeps happening.",
    retryable: false,
  };
}

// ── Client side ───────────────────────────────────────────────────────────────

export type EnquirySubmitOutcome =
  | { kind: "duplicate"; message: string; reason: "double_submit" | "within_24h" | "unknown"; canOpen: boolean; lead: DuplicateLeadInfo | null }
  | { kind: "retry"; message: string; retryAfterSeconds: number }
  | { kind: "error"; message: string };

/** Turns a failed POST response into what the form should show. Never throws. */
export function interpretEnquirySubmitError(
  status: number,
  body: unknown,
  retryAfterHeader?: string | null
): EnquirySubmitOutcome {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, any>;
  const message = typeof b.message === "string" && b.message.trim() ? b.message : "";

  if (status === 409) {
    const d = b.duplicate;
    const lead: DuplicateLeadInfo | null =
      b.canOpen === true && d && Number.isSafeInteger(Number(d.leadId)) && Number(d.leadId) > 0
        ? {
            leadId: Number(d.leadId),
            leadNumber: d.leadNumber == null ? null : Number(d.leadNumber),
            createdAt: typeof d.createdAt === "string" && d.createdAt ? d.createdAt : null,
            assignedTo: d.assignedTo ?? null,
          }
        : null;
    return {
      kind: "duplicate",
      message: message || "A lead with this phone number already exists.",
      reason: b.reason === "double_submit" || b.reason === "within_24h" ? b.reason : "unknown",
      canOpen: lead !== null,
      lead,
    };
  }

  if (status === 503 || b.retryable === true) {
    const fromHeader = Number(retryAfterHeader);
    const fromBody = Number(b.retryAfterSeconds);
    const retryAfterSeconds =
      Number.isFinite(fromBody) && fromBody > 0 ? fromBody : Number.isFinite(fromHeader) && fromHeader > 0 ? fromHeader : 3;
    return {
      kind: "retry",
      message: message || "The server is temporarily busy. Your enquiry was not saved — please try again.",
      retryAfterSeconds,
    };
  }

  return { kind: "error", message: message || `The enquiry could not be saved (error ${status}).` };
}
