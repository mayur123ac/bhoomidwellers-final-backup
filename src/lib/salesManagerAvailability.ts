// src/lib/salesManagerAvailability.ts
//
// Sales Manager Busy / Available tracking.
//
// A Sales Manager is "busy" while they hold a receptionist-handed walk-in lead
// whose Sales Manager Feedback form (lib/siteVisitInsights.ts, the Site Visit &
// Customer Insights form that replaced the old Sales Form) has not been
// submitted (walkin_enquiries.sales_form_submitted_at IS NULL — still the same
// column, stamped by both the old form and the new one). While busy, new
// walk-ins for them are queued in walk_in_assignment_queue instead of assigned.
// Once the feedback form is submitted, the Sales Manager shows AVAILABLE again
// and the next queued lead is handed to them (processQueueForManager).
//
// RE-ENABLED 2026-12-19 — was switched off 2026-12-08 while the Sales Form was
// mid-replacement by Site Visit Insights; now that the new form is the stable
// production path and still stamps the same column, the rule applies to it
// unchanged. Site Heads were never affected by the switch either way.
//
/** The single switch. false = Sales Manager busy/available tracking is off. */
export const SALES_MANAGER_BUSY_TRACKING_ENABLED = true;

/** Normalised roles (lower-case, underscores → spaces) the switch applies to. */
const SALES_MANAGER_ROLES: ReadonlySet<string> = new Set([
  "sales manager",
  "senior sales manager",
]);

export function normalizeRole(role: string | null | undefined): string {
  return String(role ?? "").trim().toLowerCase().replace(/_/g, " ");
}

/**
 * True when the old sales-form-based busy rule must NOT be applied to a user
 * with this role. Only Sales Managers / Senior Sales Managers are bypassed,
 * and only while the switch is off.
 */
export function isBusyTrackingBypassedForRole(role: string | null | undefined): boolean {
  if (SALES_MANAGER_BUSY_TRACKING_ENABLED) return false;
  return SALES_MANAGER_ROLES.has(normalizeRole(role));
}

/**
 * Legacy SQL expression (preserved verbatim) that classifies a user as
 * 'busy' / 'available'. Expects the users row aliased as `u` and the org id at
 * `$1`. Still used as-is by /api/users/site-head.
 */
export const LEGACY_ASSIGNMENT_AVAILABILITY_SQL = `CASE
                WHEN u.sales_form_exception = true THEN 'available'
                WHEN EXISTS (
                  SELECT 1 FROM walkin_enquiries w
                   WHERE w.assigned_to_user_id = u.id
                     AND w.organization_id      = $1
                     AND w.receptionist_submitted   = true
                     AND w.sales_form_submitted_at  IS NULL
                     AND w.is_lost_lead             = false
                     AND w.status NOT IN ('Closing', 'Closed', 'Pending Assignment')
                ) THEN 'busy'
                ELSE 'available'
              END`;

/**
 * The availability column for the Sales Manager list. While tracking is off it
 * is NULL — "not tracked" — so the UI shows no BUSY/AVAILABLE badge at all
 * rather than a misleading "AVAILABLE" for everyone.
 */
export function salesManagerAvailabilitySql(): string {
  return SALES_MANAGER_BUSY_TRACKING_ENABLED
    ? LEGACY_ASSIGNMENT_AVAILABILITY_SQL
    : "NULL::text";
}
