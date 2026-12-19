// lib/loginSecurity.ts — failed-login thresholds and device trust tokens.
//
// Two concerns that both belong to the sign-in path and both need to stay out
// of the login route itself, which is already the busiest handler in the app.
//
// ── On "Lock status" ────────────────────────────────────────────────────────
// The spec asks the burst alert to report a lock status. This CRM does not lock
// accounts after failed attempts, and this module does not add that — automatic
// lockout is a denial-of-service primitive as much as a defence (anyone who
// knows a colleague's email can lock them out of work), and switching it on is
// a policy decision for the business, not a side effect of adding an email.
//
// So the field reports the truth: the account is not locked, and it says what
// would have to change for that to be otherwise. `describeLockStatus()` is the
// single place to revise if a lockout policy is later adopted.

import crypto from "node:crypto";
import { query, transaction } from "@/lib/db";

export const FAILED_LOGIN_THRESHOLD = 5;
export const FAILED_LOGIN_WINDOW_MINUTES = 15;

/**
 * Master switch for blocking sign-ins after repeated failures.
 *
 * false (current) — login attempts are UNLIMITED. checkLoginRateLimit() returns
 * null without touching the database, so no attempt is ever answered with a 429.
 *
 * Disabled deliberately on 2026-12-19 at the business's request. What this gives
 * up is the only automated brake on password guessing: an attacker can now make
 * unlimited attempts against any account, at whatever rate the network allows,
 * and nothing in the application will slow them down.
 *
 * What still works, and is now the ONLY defence:
 *   - every failure is still recorded in failed_login_attempts
 *   - the burst alert email still fires at FAILED_LOGIN_THRESHOLD (see
 *     recordFailedLogin) so the account holder is told someone is guessing
 *
 * Detection without prevention. Set this back to true to restore blocking —
 * nothing else needs to change, both thresholds and both call sites are intact.
 */
export const LOGIN_RATE_LIMIT_ENABLED = false;

/** How long a "Was this you?" link stays usable. */
const DEVICE_CONFIRM_TTL_HOURS = 72;

export interface FailedAttemptRecord {
  created_at: string;
  ip_address: string | null;
  user_agent: string | null;
}

export interface FailedLoginOutcome {
  /** Attempts inside the window, including the one just recorded. */
  count: number;
  /** True only on the attempt that crosses the threshold. */
  thresholdCrossed: boolean;
  recent: FailedAttemptRecord[];
}

/**
 * Record a failed sign-in and report whether it has just crossed the threshold.
 *
 * `thresholdCrossed` is true on exactly one attempt per burst, not on every
 * attempt from the fifth onward. Without that, a sustained attack would send an
 * email per guess — turning a security feature into an outbound mailbomb aimed
 * at the victim.
 *
 * The suppression works by looking for an already-alerted attempt inside the
 * window rather than by a cooldown timestamp: once an alert has fired, no
 * further alert fires until the window clears of alerted rows, which is the same
 * thing but needs no extra column.
 */
export async function recordFailedLogin(params: {
  userId: number | null;
  identifier: string;
  ip: string;
  userAgent: string;
}): Promise<FailedLoginOutcome> {
  const identifier = params.identifier.trim().toLowerCase().slice(0, 255);

  try {
    // Upgrade the probe row inserted by checkLoginRateLimit() rather than
    // inserting a duplicate. The probe has user_agent='__rate_limit_probe__'
    // and user_id=NULL. If no probe exists (e.g. rate limiting was skipped),
    // fall back to a fresh INSERT.
    const upgraded = await query<{ id: number }>(
      `UPDATE failed_login_attempts
          SET user_id = $1, user_agent = $4, ip_address = $3
        WHERE id = (
          SELECT id FROM failed_login_attempts
           WHERE identifier = $2
             AND user_agent = '__rate_limit_probe__'
           ORDER BY created_at DESC LIMIT 1
        )
        RETURNING id`,
      [
        params.userId,
        identifier,
        (params.ip || "").split(",")[0].trim().slice(0, 64) || null,
        params.userAgent || null,
      ]
    );

    if (upgraded.length === 0) {
      // No probe to upgrade — insert fresh (rate limiting may have been skipped)
      await query(
        `INSERT INTO failed_login_attempts (user_id, identifier, ip_address, user_agent)
         VALUES ($1, $2, $3, $4)`,
        [
          params.userId,
          identifier,
          (params.ip || "").split(",")[0].trim().slice(0, 64) || null,
          params.userAgent || null,
        ]
      );
    }

    const rows = await query<FailedAttemptRecord & { alerted_at: string | null }>(
      `SELECT created_at, ip_address, user_agent, alerted_at
         FROM failed_login_attempts
        WHERE identifier = $1
          AND created_at >= NOW() - ($2 || ' minutes')::interval
        ORDER BY created_at DESC`,
      [identifier, String(FAILED_LOGIN_WINDOW_MINUTES)]
    );

    const count = rows.length;
    const alreadyAlerted = rows.some((r) => r.alerted_at !== null);
    const thresholdCrossed = count >= FAILED_LOGIN_THRESHOLD && !alreadyAlerted;

    if (thresholdCrossed) {
      // Stamp every attempt in the window, so the suppression check above sees
      // the burst as handled no matter which row it inspects.
      await query(
        `UPDATE failed_login_attempts
            SET alerted_at = NOW()
          WHERE identifier = $1
            AND created_at >= NOW() - ($2 || ' minutes')::interval
            AND alerted_at IS NULL`,
        [identifier, String(FAILED_LOGIN_WINDOW_MINUTES)]
      );
    }

    // Opportunistic retention sweep — see the note at the foot of
    // notification_routing_phase2_2026-08-07.sql.
    if (Math.random() < 0.005) {
      await query(
        `DELETE FROM failed_login_attempts WHERE created_at < NOW() - INTERVAL '30 days'`
      );
    }

    return {
      count,
      thresholdCrossed,
      recent: rows.slice(0, FAILED_LOGIN_THRESHOLD),
    };
  } catch (err) {
    // A tracking failure must never fail a login attempt — not even a failed
    // one, which still needs to return its 401 rather than a 500.
    console.error(
      "[loginSecurity] could not record failed attempt:",
      err instanceof Error ? err.message : String(err)
    );
    return { count: 0, thresholdCrossed: false, recent: [] };
  }
}

/**
 * Per-IP threshold. Intentionally higher than per-identifier (which is 5)
 * because NAT / corporate egress can legitimately share an IP among many users.
 * This catches a single source spraying passwords across many accounts.
 */
export const FAILED_LOGIN_IP_THRESHOLD = 20;

/**
 * Rate-limit failure policy.
 *
 * "fail-open" — a DB outage lets the login attempt proceed.
 * Rationale: if the DB is unreachable, the user lookup in the login route
 * will fail anyway, so blocking here would add no security while producing
 * a misleading "rate limited" error for a system-level outage.
 *
 * "fail-closed" — a DB outage blocks the login attempt.
 * Safer if the DB can be down while user lookup uses a cache or fallback.
 *
 * This is an explicit, documented policy. Changing it is a one-line edit.
 */
const RATE_LIMIT_FAILURE_POLICY: "fail-open" | "fail-closed" = "fail-open";

/**
 * Advisory lock namespaces for the two-argument form of pg_advisory_xact_lock.
 * Namespace 0 = identifier, Namespace 1 = IP. Separate namespaces guarantee
 * that hashtext("admin@test.com") and hashtext("10.0.0.1") never collide.
 */
const LOCK_NS_IDENTIFIER = 0;
const LOCK_NS_IP = 1;

/**
 * Check whether a login attempt should be blocked due to rate limiting.
 *
 * Two independent thresholds are evaluated:
 *   1. Per-identifier: >= 5 failures in 15 minutes for the same username/email.
 *   2. Per-IP: >= 20 failures in 15 minutes from the same source IP.
 *
 * Either threshold triggers a 429. The two are independent: a locked-out
 * identifier does not punish other users behind the same NAT, and a
 * locked-out IP does not punish other identifiers from other IPs.
 *
 * ── Serialization via dual advisory locks ────────────────────────────────
 * The INSERT and COUNT run as separate statements inside a transaction with
 * two advisory locks acquired in a fixed order:
 *
 *   1. `pg_advisory_xact_lock(0, hashtext(identifier))` — serializes all
 *      concurrent rate checks for the same username/email.
 *   2. `pg_advisory_xact_lock(1, hashtext(ip))` — serializes all concurrent
 *      rate checks from the same source IP. Acquired only when IP is known.
 *
 * Fixed order (identifier first, IP second) prevents deadlocks: no
 * transaction ever holds an IP lock while waiting for an identifier lock.
 *
 * This guarantees:
 *   - The COUNT (a separate statement) sees the just-inserted row, because
 *     READ COMMITTED takes a fresh snapshot per statement within a txn.
 *   - Concurrent rate checks for the same identifier OR the same IP
 *     serialize: while txn A holds the lock, txn B waits. When B acquires
 *     the lock, its COUNT snapshot includes A's committed insert.
 *
 * Trade-off: the IP lock serializes all logins from the same source (e.g.
 * a corporate NAT). With ~33 users this costs ~250ms × concurrent logins.
 * If this becomes a bottleneck, the IP lock can be removed without breaking
 * the per-identifier threshold, which is the primary defense.
 *
 * The previous CTE-based approach (`WITH ins AS (INSERT) SELECT COUNT(*)`)
 * had a snapshot flaw: PostgreSQL data-modifying CTEs share one snapshot for
 * the entire statement, so the subqueries could not see the CTE's own INSERT
 * (off-by-one), and concurrent CTEs all saw the same stale committed count.
 *
 * Called BEFORE password verification so a brute-force attacker cannot use
 * timing to distinguish valid from invalid credentials.
 *
 * ── Future: organization-aware keys ──────────────────────────────────────
 * When the login identity architecture adds multi-org support, the per-
 * identifier lock key should become `hashtext(organization_id || '/' || email)`
 * so that the same email at two different organizations has independent rate
 * limits. The IP lock stays org-agnostic (a spray attack from one IP targets
 * infrastructure, not a single tenant).
 *
 * IP extraction: Vercel sets `x-real-ip` as the definitive client IP. The
 * login route reads that header first, with `x-forwarded-for` as fallback.
 * The IP passed here should already be the first (leftmost) value.
 */
export async function checkLoginRateLimit(
  identifier: string,
  ip?: string,
): Promise<{ blocked: true; retryAfterSeconds: number; reason: "identifier" | "ip" } | null> {
  // Unlimited attempts: return before any DB work. Skipping the probe INSERT
  // also skips both advisory locks, which were serializing every concurrent
  // sign-in behind a shared NAT — so this path is strictly faster.
  // recordFailedLogin() handles the missing probe row on its own (it falls back
  // to a fresh INSERT), so failure tracking and the burst alert are unaffected.
  if (!LOGIN_RATE_LIMIT_ENABLED) return null;

  const clean = identifier.trim().toLowerCase().slice(0, 255);
  const cleanIp = ip ? ip.split(",")[0].trim().slice(0, 64) : null;

  try {
    const result = await transaction(async (client) => {
      // ── Lock 1: identifier (always acquired) ──────────────────────────
      // Serializes all concurrent rate-limit checks for the same
      // username/email. The two-argument form uses namespace 0 so
      // identifier hashes never collide with IP hashes.
      await client.query(
        `SELECT pg_advisory_xact_lock($1, hashtext($2))`,
        [LOCK_NS_IDENTIFIER, clean]
      );

      // ── Lock 2: IP (acquired only when IP is known) ──────────────────
      // Serializes all concurrent rate-limit checks from the same source
      // IP, regardless of identifier. Namespace 1 keeps it in a separate
      // lock space. Acquired AFTER the identifier lock — fixed order
      // prevents deadlocks.
      if (cleanIp) {
        await client.query(
          `SELECT pg_advisory_xact_lock($1, hashtext($2))`,
          [LOCK_NS_IP, cleanIp]
        );
      }

      // Insert provisional probe row (user_id=NULL since we haven't verified
      // identity yet). On successful login, clearFailedLogins() deletes all
      // rows for the identifier. On failed login, recordFailedLogin() upgrades
      // this probe with the real user_id.
      await client.query(
        `INSERT INTO failed_login_attempts (user_id, identifier, ip_address, user_agent)
         VALUES (NULL, $1, $2, '__rate_limit_probe__')`,
        [clean, cleanIp]
      );

      // Count all attempts in the window. This is a SEPARATE statement in the
      // same transaction, so READ COMMITTED gives it a fresh snapshot that
      // includes the INSERT above. Both advisory locks ensure all prior
      // transactions' inserts are also visible.
      const counts = await client.query(
        `SELECT
           (SELECT COUNT(*)::text FROM failed_login_attempts
             WHERE identifier = $1
               AND created_at >= NOW() - ($3 || ' minutes')::interval) AS id_cnt,
           (SELECT MIN(created_at)::text FROM failed_login_attempts
             WHERE identifier = $1
               AND created_at >= NOW() - ($3 || ' minutes')::interval) AS id_oldest,
           (SELECT COUNT(*)::text FROM failed_login_attempts
             WHERE ip_address = $2 AND $2 IS NOT NULL
               AND created_at >= NOW() - ($3 || ' minutes')::interval) AS ip_cnt,
           (SELECT MIN(created_at)::text FROM failed_login_attempts
             WHERE ip_address = $2 AND $2 IS NOT NULL
               AND created_at >= NOW() - ($3 || ' minutes')::interval) AS ip_oldest`,
        [clean, cleanIp, String(FAILED_LOGIN_WINDOW_MINUTES)]
      );

      return {
        idCount: parseInt(counts.rows[0]?.id_cnt ?? "0", 10),
        ipCount: parseInt(counts.rows[0]?.ip_cnt ?? "0", 10),
        idOldest: counts.rows[0]?.id_oldest as string | null,
        ipOldest: counts.rows[0]?.ip_oldest as string | null,
      };
    });

    // Check per-identifier first (more specific)
    if (result.idCount >= FAILED_LOGIN_THRESHOLD) {
      const oldest = result.idOldest ? new Date(result.idOldest) : new Date();
      const windowEnd = new Date(oldest.getTime() + FAILED_LOGIN_WINDOW_MINUTES * 60_000);
      const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd.getTime() - Date.now()) / 1000));
      return { blocked: true, retryAfterSeconds, reason: "identifier" };
    }

    // Check per-IP (broader, higher threshold)
    if (cleanIp && result.ipCount >= FAILED_LOGIN_IP_THRESHOLD) {
      const oldest = result.ipOldest ? new Date(result.ipOldest) : new Date();
      const windowEnd = new Date(oldest.getTime() + FAILED_LOGIN_WINDOW_MINUTES * 60_000);
      const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd.getTime() - Date.now()) / 1000));
      return { blocked: true, retryAfterSeconds, reason: "ip" };
    }

    return null;
  } catch (err) {
    console.error(
      "[loginSecurity] rate limit check failed:",
      err instanceof Error ? err.message : String(err)
    );

    if (RATE_LIMIT_FAILURE_POLICY === "fail-closed") {
      return { blocked: true, retryAfterSeconds: 60, reason: "identifier" };
    }

    // fail-open: a tracking-table outage must not lock everyone out.
    return null;
  }
}

/** Clear the burst history for an identifier after a successful sign-in. */
export async function clearFailedLogins(identifier: string): Promise<void> {
  try {
    await query(`DELETE FROM failed_login_attempts WHERE identifier = $1`, [
      identifier.trim().toLowerCase(),
    ]);
  } catch {
    /* non-fatal: the rows age out on their own */
  }
}

/**
 * What to print in the alert's "Lock status" field.
 *
 * See the module header. This tells the truth rather than implying a protection
 * that is not in place.
 */
export function describeLockStatus(): string {
  return "Not locked — this CRM does not lock accounts automatically after failed attempts.";
}

/* ══════════════════════════════════════════════════════════════════════════
   Device trust
   ══════════════════════════════════════════════════════════════════════════ */

export interface DeviceConfirmLinks {
  confirmUrl: string;
  secureUrl: string;
}

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Mint the "Was this you?" links for a newly-seen device.
 *
 * One token covers both actions, with the action carried as a separate query
 * parameter. Two tokens would be no more secure — anyone holding the email holds
 * both — and would double what has to be stored and expired.
 *
 * Returns null if the token cannot be stored, so the caller renders the email
 * without a call to action rather than with links that would 404.
 */
export async function issueDeviceConfirmLinks(params: {
  userId: number;
  deviceHash: string;
  origin: string;
}): Promise<DeviceConfirmLinks | null> {
  try {
    const token = crypto.randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + DEVICE_CONFIRM_TTL_HOURS * 3600_000).toISOString();

    const updated = await query<{ id: number }>(
      // Minted during login, before any session exists. The organization comes
      // from the users row in-statement; see checkAndRecordDevice for the rationale.
      `UPDATE known_login_devices
          SET confirm_token_hash = $3, confirm_expires_at = $4
        WHERE user_id = $1 AND device_hash = $2
          AND organization_id = (SELECT organization_id FROM users WHERE id = $1)
        RETURNING id`,
      [params.userId, params.deviceHash, hashToken(token), expires]
    );

    if (updated.length === 0) return null;

    const base = `${params.origin}/api/security/device?uid=${params.userId}&token=${encodeURIComponent(token)}`;
    return {
      confirmUrl: `${base}&action=confirm`,
      secureUrl: `${base}&action=secure`,
    };
  } catch (err) {
    console.error(
      "[loginSecurity] could not issue device confirm links:",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

export type DeviceTrustOutcome =
  | { ok: true; action: "confirm" | "secure"; deviceLabel: string; sessionsEnded: number }
  | { ok: false; message: string };

/**
 * Apply a "Was this you?" response.
 *
 * The token is single-use: it is cleared whichever way the user answers, so a
 * forwarded email cannot be replayed to flip the decision back.
 */
export async function respondToDevicePrompt(params: {
  userId: number;
  token: string;
  action: "confirm" | "secure";
}): Promise<DeviceTrustOutcome> {
  const rows = await query<{
    id: number;
    device_label: string;
    confirm_token_hash: string | null;
    confirm_expires_at: string | null;
    organization_id: string | null;
  }>(
    // Reached from an emailed link, so there is no session here either — and
    // params.userId arrives in the URL. It is not trusted for authorization (the
    // single-use token below is what authorizes), and it is not trusted as a tenant
    // claim either: the organization is read from the users row server-side.
    `SELECT id, device_label, confirm_token_hash, confirm_expires_at, organization_id
       FROM known_login_devices
      WHERE user_id = $1 AND confirm_token_hash IS NOT NULL
        AND organization_id = (SELECT organization_id FROM users WHERE id = $1)`,
    [params.userId]
  );

  const supplied = Buffer.from(hashToken(params.token), "hex");

  // Compared against every outstanding token for this user rather than looked up
  // by hash, so the comparison stays constant-time per row. A user has at most a
  // handful of devices, so the scan is trivial.
  const match = rows.find((row) => {
    if (!row.confirm_token_hash) return false;
    const stored = Buffer.from(row.confirm_token_hash, "hex");
    return supplied.length === stored.length && crypto.timingSafeEqual(supplied, stored);
  });

  if (!match) return { ok: false, message: "This link is not valid or has already been used." };

  if (match.confirm_expires_at && new Date(match.confirm_expires_at).getTime() <= Date.now()) {
    await query(
      `UPDATE known_login_devices SET confirm_token_hash = NULL, confirm_expires_at = NULL
        WHERE id = $1 AND organization_id = $2`,
      [match.id, match.organization_id]
    );
    return { ok: false, message: "This link has expired." };
  }

  await query(
    `UPDATE known_login_devices
        SET trusted = $2, trust_responded_at = NOW(),
            confirm_token_hash = NULL, confirm_expires_at = NULL
      WHERE id = $1 AND organization_id = $3`,
    [match.id, params.action === "confirm", match.organization_id]
  );

  let sessionsEnded = 0;

  if (params.action === "secure") {
    // Closes the tracked login sessions. The same caveat applies as in
    // /api/settings/password: sessions are stateless signed cookies, so an
    // already-issued cookie stays valid for its remaining TTL and cannot be torn
    // up from here. This ends what CAN be ended and is honest in the response
    // about what that means, rather than claiming a full revocation.
    const ended = await query<{ id: number }>(
      `UPDATE employee_sessions
          SET is_active = false, session_end = NOW(), session_end_reason = 'device_not_recognised'
        WHERE user_id = $1 AND is_active = true AND organization_id = $2
        RETURNING id`,
      [params.userId, match.organization_id]
    );
    sessionsEnded = ended.length;
  }

  return {
    ok: true,
    action: params.action,
    deviceLabel: match.device_label,
    sessionsEnded,
  };
}
