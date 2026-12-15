// lib/attendanceProjection.ts
//
// Canonical attendance projection for Option C (shared lifecycle, org-specific
// reporting). When a user has a canonical_employee_id and active
// attendance_sharing_rules point from their org to other orgs, their attendance
// lifecycle events are projected to those target orgs.
//
// Source org controls the lifecycle — checkout, remark, and auto-complete only
// fire from the source. Target orgs get read-only projection rows; auto-complete
// must skip them (is_projection = TRUE guard).
//
// Projection rows differ from source rows:
//   - login_session_id IS NULL   (no CRM session in the target org)
//   - is_projection = TRUE
//   - canonical_event_id → the canonical_attendance_events row

import { PoolClient } from "pg";
import { query } from "@/lib/db";

export interface ProjectionTarget {
  targetOrgId: string;
  targetEmployeeId: number;
}

/**
 * Fetch target orgs for a canonical employee. Returns orgs where:
 *   1. An active attendance_sharing_rule exists between sourceOrgId and the peer
 *      (rule may point in EITHER direction — marking at either end fans out to
 *      the other, so a single rule covers both orgs)
 *   2. The canonical employee has a users row in that peer org.
 *
 * Returns [] when the employee has no canonical_employee_id or no sharing rules.
 */
export async function getProjectionTargets(
  canonicalEmployeeId: string,
  sourceOrgId: string
): Promise<ProjectionTarget[]> {
  // The CASE selects the "other" org: if sourceOrgId is the source in the rule,
  // the peer is the target, and vice versa. This makes one rule bidirectional.
  const rows = await query<{ target_org_id: string; target_employee_id: number }>(`
    SELECT
      CASE
        WHEN asr.source_org_id = $2 THEN asr.target_org_id
        ELSE asr.source_org_id
      END AS target_org_id,
      u.id AS target_employee_id
    FROM attendance_sharing_rules asr
    JOIN users u
      ON  u.canonical_employee_id = $1
      AND u.organization_id = CASE
            WHEN asr.source_org_id = $2 THEN asr.target_org_id
            ELSE asr.source_org_id
          END
    WHERE (asr.source_org_id = $2 OR asr.target_org_id = $2)
      AND asr.is_active = TRUE
  `, [canonicalEmployeeId, sourceOrgId]);

  return rows.map(r => ({
    targetOrgId: r.target_org_id,
    targetEmployeeId: r.target_employee_id,
  }));
}

/**
 * Write a canonical attendance event to the lifecycle ledger.
 * Returns the new event's UUID.
 * Must be called within an open transaction (client already holds BEGIN).
 */
export async function createCanonicalEvent(
  client: PoolClient,
  eventType: "ATTENDANCE_MARKED" | "ATTENDANCE_CHECKED_OUT" | "ATTENDANCE_RESUMED" | "ATTENDANCE_AUTO_COMPLETED",
  canonicalEmployeeId: string,
  attendanceDate: string,
  sourceOrgId: string,
  sourceEmployeeId: number,
  payload?: {
    loginTime?: string | null;
    logoutTime?: string | null;
    workingSeconds?: number | null;
    metadata?: Record<string, unknown>;
  }
): Promise<string> {
  const result = await client.query<{ id: string }>(`
    INSERT INTO canonical_attendance_events
      (canonical_employee_id, event_type, attendance_date, source_org_id,
       source_employee_id, login_time, logout_time, working_seconds, metadata)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING id
  `, [
    canonicalEmployeeId,
    eventType,
    attendanceDate,
    sourceOrgId,
    sourceEmployeeId,
    payload?.loginTime ?? null,
    payload?.logoutTime ?? null,
    payload?.workingSeconds ?? null,
    payload?.metadata ? JSON.stringify(payload.metadata) : null,
  ]);
  return result.rows[0].id;
}

/**
 * Fan out ATTENDANCE_MARKED to all projection targets.
 *
 * Creates attendance_records + first attendance_periods row in each target org.
 * Called AFTER the source mark has committed — this is best-effort (non-fatal).
 * Idempotent: ON CONFLICT DO NOTHING on the INSERT, plus an existence check.
 */
export async function fanOutMark(
  canonicalEmployeeId: string,
  sourceOrgId: string,
  sourceLoginTime: string,
  eventId: string
): Promise<void> {
  const targets = await getProjectionTargets(canonicalEmployeeId, sourceOrgId);
  if (targets.length === 0) return;

  for (const target of targets) {
    try {
      // Check existence first to avoid a noisy ON CONFLICT
      const exists = await query<{ id: number }>(`
        SELECT id FROM attendance_records
        WHERE employee_id      = $1
          AND organization_id  = $2
          AND is_projection    = TRUE
          AND DATE(login_time AT TIME ZONE 'Asia/Kolkata')
              = DATE($3::timestamptz AT TIME ZONE 'Asia/Kolkata')
        LIMIT 1
      `, [target.targetEmployeeId, target.targetOrgId, sourceLoginTime]);

      if (exists.length > 0) continue;

      const inserted = await query<{ id: number }>(`
        INSERT INTO attendance_records
          (organization_id, employee_id, login_session_id, attendance_status,
           login_time, canonical_event_id, is_projection)
        VALUES ($1, $2, NULL, 'Present', $3::timestamptz, $4::uuid, TRUE)
        ON CONFLICT DO NOTHING
        RETURNING id
      `, [target.targetOrgId, target.targetEmployeeId, sourceLoginTime, eventId]);

      if (inserted.length === 0) continue;

      await query(`
        INSERT INTO attendance_periods
          (attendance_id, organization_id, employee_id, period_number, started_at)
        VALUES ($1, $2, $3, 1, $4::timestamptz)
        ON CONFLICT (attendance_id, period_number) DO NOTHING
      `, [inserted[0].id, target.targetOrgId, target.targetEmployeeId, sourceLoginTime]);
    } catch (err) {
      console.error(
        `[attendanceProjection] fanOutMark failed for target org ${target.targetOrgId}:`,
        err
      );
    }
  }
}

/**
 * Fan out ATTENDANCE_CHECKED_OUT to all projection targets.
 *
 * Completes the active attendance_periods and sets logout_time on projection
 * attendance_records. Must be called within the source checkout transaction
 * (client holds BEGIN) for atomicity — if the source checkout rolls back,
 * the projection updates roll back too.
 */
export async function fanOutCheckout(
  client: PoolClient,
  targets: ProjectionTarget[],
  sourceLoginTime: string,
  logoutTime: string,
  workingSeconds: number
): Promise<void> {
  for (const target of targets) {
    // Complete active period for projection
    await client.query(`
      UPDATE attendance_periods ap
      SET completed_at     = $1::timestamptz,
          duration_seconds = EXTRACT(EPOCH FROM ($1::timestamptz - ap.started_at))::integer,
          updated_at       = CURRENT_TIMESTAMP
      FROM attendance_records ar
      WHERE ar.id             = ap.attendance_id
        AND ar.employee_id    = $2
        AND ar.organization_id = $3
        AND ar.is_projection  = TRUE
        AND DATE(ar.login_time AT TIME ZONE 'Asia/Kolkata')
            = DATE($4::timestamptz AT TIME ZONE 'Asia/Kolkata')
        AND ap.completed_at   IS NULL
    `, [logoutTime, target.targetEmployeeId, target.targetOrgId, sourceLoginTime]);

    // Update projection record
    await client.query(`
      UPDATE attendance_records
      SET logout_time       = $1::timestamptz,
          working_track     = $2,
          completion_source = 'projection'
      WHERE employee_id    = $3
        AND organization_id = $4
        AND is_projection  = TRUE
        AND DATE(login_time AT TIME ZONE 'Asia/Kolkata')
            = DATE($5::timestamptz AT TIME ZONE 'Asia/Kolkata')
        AND logout_time    IS NULL
    `, [logoutTime, workingSeconds, target.targetEmployeeId, target.targetOrgId, sourceLoginTime]);
  }
}

/**
 * Fan out ATTENDANCE_RESUMED (remark) to all projection targets.
 *
 * Clears logout_time on projection records and starts a new period, mirroring
 * what the source remark CTE does. Must be called within the source remark
 * transaction (client holds BEGIN) for atomicity.
 */
export async function fanOutRemark(
  client: PoolClient,
  targets: ProjectionTarget[],
  sourceLoginTime: string,
  newPeriodStartedAt: string
): Promise<void> {
  for (const target of targets) {
    // Find the projection record for this org+employee+date
    const projRow = await client.query<{ id: number }>(`
      SELECT id FROM attendance_records
      WHERE employee_id    = $1
        AND organization_id = $2
        AND is_projection  = TRUE
        AND DATE(login_time AT TIME ZONE 'Asia/Kolkata')
            = DATE($3::timestamptz AT TIME ZONE 'Asia/Kolkata')
      ORDER BY id ASC
      LIMIT 1
    `, [target.targetEmployeeId, target.targetOrgId, sourceLoginTime]);

    if (projRow.rows.length === 0) continue;

    const projRecordId = projRow.rows[0].id;

    // Get the next period number
    const nextNum = await client.query<{ n: number }>(`
      SELECT COALESCE(MAX(period_number), 0) + 1 AS n
      FROM attendance_periods
      WHERE attendance_id = $1
    `, [projRecordId]);

    const n = nextNum.rows[0].n;

    // Insert new period for the projection
    await client.query(`
      INSERT INTO attendance_periods
        (attendance_id, organization_id, employee_id, period_number, started_at)
      VALUES ($1, $2, $3, $4, $5::timestamptz)
      ON CONFLICT (attendance_id, period_number) DO NOTHING
    `, [projRecordId, target.targetOrgId, target.targetEmployeeId, n, newPeriodStartedAt]);

    // Clear logout on the projection record
    await client.query(`
      UPDATE attendance_records
      SET logout_time = NULL, working_track = NULL
      WHERE id = $1
    `, [projRecordId]);
  }
}
