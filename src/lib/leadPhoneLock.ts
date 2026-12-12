// src/lib/leadPhoneLock.ts
//
// Serialises walk-in lead creation per (organization, customer phone).
//
// Root cause it fixes: POST /api/walkin_enquiries used to look for a prior lead
// with the same phone BEFORE opening its transaction, and nothing in the schema
// enforces one lead per phone. Two simultaneous submissions both saw "no prior
// lead" and both inserted (reproduced 4/4 against real Postgres).
//
// Now, inside the creating transaction:
//   1. lockLeadPhone()          pg_advisory_xact_lock on (org, normalised phone)
//   2. findPriorLeadsByPhone()  the 24-hour duplicate check, AFTER the lock
//   3. INSERT                   only if the check passed
// The lock is transaction-scoped: COMMIT or ROLLBACK releases it. A waiter wakes
// after the holder commits and, under READ COMMITTED, its check statement takes a
// fresh snapshot that already contains the holder's row → 409.
//
// Key space: the TWO-int4 form pg_advisory_xact_lock(int4, int4). Postgres keeps
// two-key and single-bigint advisory locks in separate key spaces, so this can
// never collide with the single-key per-manager lock in walkInQueue
// ('wiq_<org>_<user>'). Lock order is always phone → manager.
//
// Different phones hash to different keys and do not wait on each other (a
// 32-bit hashtext collision only costs a brief extra wait, never a wrong answer:
// correctness comes from the re-check, not the key).
//
// Normalisation is the existing duplicate rule verbatim: digits only, last 10.

type Queryable = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
};

/** SQL for the canonical phone of a column/param — the existing duplicate rule. */
export const normalizedPhoneSql = (expr: string) =>
  `RIGHT(regexp_replace(${expr}, '[^0-9]', '', 'g'), 10)`;

/** Same rule in JS, for tests and logging. */
export function normalizeLeadPhone(phone: unknown): string {
  return String(phone ?? "").replace(/[^0-9]/g, "").slice(-10);
}

/** Namespace for the first int4 key — constant, so it is computed once by Postgres. */
const LOCK_NAMESPACE = "walkin_lead_phone";

/**
 * How long a request waits for the (org, phone) lock before giving up with a
 * retryable error. A holder normally keeps it for one request's transaction
 * (well under a second); waiting longer means that transaction is stuck, and
 * the caller is better served by "try again" than by hanging. Must stay below
 * the pool's 30 s statement_timeout. Override: LEAD_PHONE_LOCK_TIMEOUT_MS.
 */
export function leadPhoneLockTimeoutMs(): number {
  const raw = Number(process.env.LEAD_PHONE_LOCK_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return 5000;
  return Math.min(Math.max(Math.round(raw), 50), 25_000);
}

/** Thrown when the (org, phone) lock is not granted in time. Carries no DB text. */
export class LeadLockTimeoutError extends Error {
  readonly code = "LEAD_LOCK_TIMEOUT" as const;
  constructor(readonly timeoutMs: number) {
    super("Timed out waiting for the lead phone lock.");
    this.name = "LeadLockTimeoutError";
  }
}

export function isLeadLockTimeoutError(err: unknown): err is LeadLockTimeoutError {
  return err instanceof LeadLockTimeoutError ||
    (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "LEAD_LOCK_TIMEOUT");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The lock key text: '<org uuid>:<last 10 digits>' — same as the SQL rule. */
export function leadPhoneLockKey(orgId: string, phone: unknown): string {
  if (!UUID_RE.test(String(orgId))) throw new Error("lockLeadPhone: organization id is not a UUID");
  return `${String(orgId).toLowerCase()}:${normalizeLeadPhone(phone)}`;
}

/**
 * Blocks until this transaction holds the (org, phone) lock, for at most
 * `timeoutMs`; released on COMMIT/ROLLBACK.
 *
 * The wait is bounded with lock_timeout, but ONLY for this statement: one
 * round trip runs SET LOCAL → lock → SET LOCAL … TO DEFAULT, so later waits in
 * the same transaction (the per-manager lock, Sr. No. row locks) keep their
 * existing, unbounded behaviour. A multi-statement text cannot carry bind
 * parameters, so the key is inlined — safe because it is built only from a
 * validated UUID and digits (leadPhoneLockKey). The key text is identical to
 * the former `$org || ':' || RIGHT(regexp_replace($phone,'[^0-9]','','g'),10)`.
 */
export async function lockLeadPhone(
  client: Queryable,
  orgId: string,
  phone: string,
  timeoutMs: number = leadPhoneLockTimeoutMs()
): Promise<void> {
  const key = leadPhoneLockKey(orgId, phone);
  if (!/^[0-9a-f-]{36}:[0-9]{0,10}$/.test(key)) throw new Error("lockLeadPhone: unsafe key");
  const ms = Math.max(1, Math.round(timeoutMs));
  try {
    await client.query(
      `SET LOCAL lock_timeout = '${ms}ms';` +
      ` SELECT pg_advisory_xact_lock(hashtext('${LOCK_NAMESPACE}'), hashtext('${key}'));` +
      ` SET LOCAL lock_timeout TO DEFAULT`
    );
  } catch (err) {
    // 55P03 lock_not_available: lock_timeout fired while waiting.
    if ((err as { code?: unknown })?.code === "55P03") throw new LeadLockTimeoutError(ms);
    throw err;
  }
}

export type PriorLead = {
  id: number;
  name: string | null;
  assigned_to: string | null;
  created_at: Date;
  seconds_ago: number | string;
  sr_no?: number | null;
};

/** Most recent leads in this org with the same canonical phone (the existing query). */
export async function findPriorLeadsByPhone(
  client: Queryable,
  orgId: string,
  phone: string
): Promise<PriorLead[]> {
  const res = await client.query(
    `SELECT id, name, assigned_to, created_at, sr_no,
            EXTRACT(EPOCH FROM (NOW() - created_at)) AS seconds_ago
       FROM walkin_enquiries
      WHERE ${normalizedPhoneSql("phone")} = ${normalizedPhoneSql("$1")}
        AND organization_id = $2
      ORDER BY created_at DESC
      LIMIT 5`,
    [phone, orgId]
  );
  return res.rows as PriorLead[];
}

export type DuplicateReason = "double_submit" | "within_24h";

export type PhoneDuplicateVerdict =
  | { duplicate: true; message: string; reason: DuplicateReason; existing: PriorLead }
  | { duplicate: false; olderMatch: PriorLead | null };

/**
 * The unchanged 24-hour policy:
 *   < 15 s  → 409 "Enquiry has already been submitted."
 *   < 24 h  → 409 "A lead with this phone number was already created today."
 *   ≥ 24 h  → allowed; the older lead is returned for revisit linking.
 */
export function judgePhoneDuplicate(prior: PriorLead[]): PhoneDuplicateVerdict {
  if (prior.length === 0) return { duplicate: false, olderMatch: null };
  const mostRecent = prior[0];
  const secondsAgo = Number(mostRecent.seconds_ago);
  if (secondsAgo < 15) {
    return { duplicate: true, message: "Enquiry has already been submitted.", reason: "double_submit", existing: mostRecent };
  }
  if (secondsAgo < 86400) {
    return {
      duplicate: true, message: "A lead with this phone number was already created today.",
      reason: "within_24h", existing: mostRecent,
    };
  }
  return { duplicate: false, olderMatch: mostRecent };
}

/**
 * Revisit fallback: the client-supplied previous lead, re-validated in this org.
 * Returns null when it does not exist here. The caller applies the ≥ 24 h rule.
 */
export async function findRevisitLead(
  client: Queryable,
  orgId: string,
  leadId: unknown
): Promise<PriorLead | null> {
  const res = await client.query(
    `SELECT id, name, assigned_to, created_at,
            EXTRACT(EPOCH FROM (NOW() - created_at)) AS seconds_ago
       FROM walkin_enquiries
      WHERE id = $1 AND organization_id = $2
      LIMIT 1`,
    [leadId, orgId]
  );
  return (res.rows[0] as PriorLead | undefined) ?? null;
}
