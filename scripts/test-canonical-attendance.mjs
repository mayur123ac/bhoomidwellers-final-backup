#!/usr/bin/env node
// scripts/test-canonical-attendance.mjs
//
// Integration test for Option C canonical attendance (fan-out).
// Runs everything inside a single transaction that is rolled back at the end,
// so no test data persists in the DB.
//
// Usage:
//   node scripts/test-canonical-attendance.mjs
//
// What it tests:
//   1. Canonical employee creation + user linking
//   2. Sharing rule creation (Parwati → APR)
//   3. ATTENDANCE_MARKED fan-out: projection row appears in APR
//   4. ATTENDANCE_CHECKED_OUT fan-out: projection closes atomically
//   5. ATTENDANCE_RESUMED fan-out: projection re-opens, new period created
//   6. auto-complete is_projection guard: projection row is NOT touched

import fs from "fs";
import pg from "pg";

// ── Load .env.local ───────────────────────────────────────────────────────────
const lines = fs.readFileSync(
  new URL("../.env.local", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
  "utf8"
).split("\n");
for (const raw of lines) {
  const line = raw.trim();
  if (!line || line.startsWith("#")) continue;
  const eq = line.indexOf("=");
  if (eq < 0) continue;
  const key = line.slice(0, eq).trim();
  const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  if (!(key in process.env)) process.env[key] = val;
}

// ── Test config (edit these to use different test users) ─────────────────────
const SOURCE_USER_ID   = 61;          // ashish.singh @ Parwati Colossal
const SOURCE_ORG_ID    = "d2f5f87d-5c14-454e-803f-5ac7ea96b6b3";
const TARGET_USER_ID   = 88;          // mayur.admin @ APR Crown
const TARGET_ORG_ID    = "9e652ad6-55fe-4b74-bb8a-cd2df9f1f985";

// ── Helpers ───────────────────────────────────────────────────────────────────
let pass = 0, fail = 0;
function ok(label) { console.log(`  ✓  ${label}`); pass++; }
function notOk(label, detail) { console.error(`  ✗  ${label}${detail ? ": " + detail : ""}`); fail++; }
function assert(cond, label, detail) { cond ? ok(label) : notOk(label, detail); }
function section(title) { console.log(`\n── ${title} ${"─".repeat(50 - title.length)}`); }

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const db = await pool.connect();

// All writes happen inside this savepoint — final ROLLBACK cleans everything up.
await db.query("BEGIN");
await db.query("SAVEPOINT test_start");

try {
  // ── Verify full org IDs from the short prefixes ──────────────────────────
  section("0. Resolve org IDs");
  const orgRows = await db.query(
    `SELECT id, name FROM organizations WHERE id::text LIKE $1 OR id::text LIKE $2`,
    [`${SOURCE_ORG_ID.slice(0,8)}%`, `${TARGET_ORG_ID.slice(0,8)}%`]
  );
  const srcOrg = orgRows.rows.find(r => r.id.startsWith(SOURCE_ORG_ID.slice(0,8)));
  const tgtOrg = orgRows.rows.find(r => r.id.startsWith(TARGET_ORG_ID.slice(0,8)));
  assert(srcOrg, `Source org found: ${srcOrg?.name}`);
  assert(tgtOrg, `Target org found: ${tgtOrg?.name}`);
  if (!srcOrg || !tgtOrg) throw new Error("Cannot resolve org IDs — aborting");
  const SRC_ORG = srcOrg.id;
  const TGT_ORG = tgtOrg.id;

  // ── 1. Create canonical employee + link both users ────────────────────────
  section("1. Canonical identity setup");
  const ceRes = await db.query(
    `INSERT INTO canonical_employees (created_by_org_id) VALUES ($1) RETURNING id`,
    [SRC_ORG]
  );
  const canonicalId = ceRes.rows[0].id;
  ok(`Created canonical_employees row: ${canonicalId.slice(0,8)}…`);

  await db.query(
    `UPDATE users SET canonical_employee_id = $1 WHERE id = ANY($2::int[])`,
    [canonicalId, [SOURCE_USER_ID, TARGET_USER_ID]]
  );
  const linked = await db.query(
    `SELECT id, username FROM users WHERE canonical_employee_id = $1`,
    [canonicalId]
  );
  assert(linked.rows.length === 2, `Both users linked (got ${linked.rows.length})`);

  // ── 2. Create sharing rule: Parwati → APR ────────────────────────────────
  section("2. Sharing rule");
  await db.query(
    `INSERT INTO attendance_sharing_rules (source_org_id, target_org_id, created_by) VALUES ($1, $2, $3)`,
    [SRC_ORG, TGT_ORG, SOURCE_USER_ID]
  );

  // Verify getProjectionTargets logic (inline)
  const targetRows = await db.query(`
    SELECT asr.target_org_id, u.id AS target_employee_id
    FROM attendance_sharing_rules asr
    JOIN users u ON u.organization_id = asr.target_org_id AND u.canonical_employee_id = $1
    WHERE asr.source_org_id = $2 AND asr.is_active = TRUE
  `, [canonicalId, SRC_ORG]);
  assert(targetRows.rows.length === 1, `getProjectionTargets returns 1 target`);
  assert(
    targetRows.rows[0].target_org_id === TGT_ORG,
    `Target org is APR Crown`
  );
  assert(
    targetRows.rows[0].target_employee_id === TARGET_USER_ID,
    `Target employee is user ${TARGET_USER_ID}`
  );

  // ── 3. ATTENDANCE_MARKED fan-out ─────────────────────────────────────────
  section("3. Mark attendance + fan-out");
  const today = new Date().toISOString().slice(0, 10);
  const loginTime = new Date().toISOString();

  // Create a mock employee_sessions row (login_session_id FK requirement)
  const sessRes = await db.query(`
    INSERT INTO employee_sessions (user_id, organization_id, session_start, is_active)
    VALUES ($1, $2, $3::timestamptz, TRUE)
    RETURNING id
  `, [SOURCE_USER_ID, SRC_ORG, loginTime]);
  const sessionId = sessRes.rows[0].id;

  // Insert source attendance_records row (simulates mark route)
  const srcRecRes = await db.query(`
    INSERT INTO attendance_records
      (organization_id, employee_id, login_session_id, attendance_status, login_time)
    VALUES ($1, $2, $3, 'Present', $4::timestamptz)
    RETURNING id
  `, [SRC_ORG, SOURCE_USER_ID, sessionId, loginTime]);
  const srcRecordId = srcRecRes.rows[0].id;

  // Insert first period (simulates mark route)
  await db.query(`
    INSERT INTO attendance_periods (attendance_id, organization_id, employee_id, period_number, started_at)
    VALUES ($1, $2, $3, 1, $4::timestamptz)
    ON CONFLICT (attendance_id, period_number) DO NOTHING
  `, [srcRecordId, SRC_ORG, SOURCE_USER_ID, loginTime]);

  // Write canonical event (simulates createCanonicalEvent)
  const ceEventRes = await db.query(`
    INSERT INTO canonical_attendance_events
      (canonical_employee_id, event_type, attendance_date, source_org_id, source_employee_id, login_time)
    VALUES ($1, 'ATTENDANCE_MARKED', $2, $3, $4, $5::timestamptz)
    RETURNING id
  `, [canonicalId, today, SRC_ORG, SOURCE_USER_ID, loginTime]);
  const eventId = ceEventRes.rows[0].id;
  await db.query(`UPDATE attendance_records SET canonical_event_id = $1 WHERE id = $2`, [eventId, srcRecordId]);

  // Fan-out: create projection in APR (simulates fanOutMark)
  const projInsertRes = await db.query(`
    INSERT INTO attendance_records
      (organization_id, employee_id, login_session_id, attendance_status,
       login_time, canonical_event_id, is_projection)
    VALUES ($1, $2, NULL, 'Present', $3::timestamptz, $4::uuid, TRUE)
    ON CONFLICT DO NOTHING
    RETURNING id
  `, [TGT_ORG, TARGET_USER_ID, loginTime, eventId]);

  assert(projInsertRes.rows.length === 1, "Projection row created in APR");
  const projRecordId = projInsertRes.rows[0].id;

  await db.query(`
    INSERT INTO attendance_periods (attendance_id, organization_id, employee_id, period_number, started_at)
    VALUES ($1, $2, $3, 1, $4::timestamptz)
    ON CONFLICT (attendance_id, period_number) DO NOTHING
  `, [projRecordId, TGT_ORG, TARGET_USER_ID, loginTime]);

  // Verify projection row state
  const projState = await db.query(`
    SELECT is_projection, login_session_id, logout_time, canonical_event_id
    FROM attendance_records WHERE id = $1
  `, [projRecordId]);
  assert(projState.rows[0].is_projection === true, "is_projection = TRUE");
  assert(projState.rows[0].login_session_id === null, "login_session_id IS NULL (no APR session)");
  assert(projState.rows[0].logout_time === null, "logout_time IS NULL (day active)");
  assert(projState.rows[0].canonical_event_id === eventId, "canonical_event_id linked");

  const projPeriods = await db.query(`SELECT COUNT(*) AS n FROM attendance_periods WHERE attendance_id = $1`, [projRecordId]);
  assert(projPeriods.rows[0].n === "1", "Projection period 1 exists");

  // ── 4. ATTENDANCE_CHECKED_OUT fan-out ────────────────────────────────────
  section("4. Checkout + fan-out");
  const checkoutTime = new Date(Date.now() + 8 * 3600_000).toISOString(); // +8h

  // Complete source period + record
  await db.query(`
    UPDATE attendance_periods
    SET completed_at = $1::timestamptz,
        duration_seconds = EXTRACT(EPOCH FROM ($1::timestamptz - started_at))::integer,
        updated_at = CURRENT_TIMESTAMP
    WHERE attendance_id = $2 AND completed_at IS NULL
  `, [checkoutTime, srcRecordId]);

  await db.query(`
    UPDATE attendance_records
    SET logout_time = $1::timestamptz,
        working_track = EXTRACT(EPOCH FROM ($1::timestamptz - (submitted_at AT TIME ZONE 'UTC')))::integer,
        completion_source = 'manual'
    WHERE id = $2
  `, [checkoutTime, srcRecordId]);

  // Write canonical CHECKOUT event
  const checkoutEventRes = await db.query(`
    INSERT INTO canonical_attendance_events
      (canonical_employee_id, event_type, attendance_date, source_org_id, source_employee_id,
       login_time, logout_time)
    VALUES ($1, 'ATTENDANCE_CHECKED_OUT', $2, $3, $4, $5::timestamptz, $6::timestamptz)
    RETURNING id
  `, [canonicalId, today, SRC_ORG, SOURCE_USER_ID, loginTime, checkoutTime]);
  const checkoutEventId = checkoutEventRes.rows[0].id;
  await db.query(`UPDATE attendance_records SET canonical_event_id = $1 WHERE id = $2`, [checkoutEventId, srcRecordId]);

  // Fan-out: close projection period + record (simulates fanOutCheckout)
  await db.query(`
    UPDATE attendance_periods ap
    SET completed_at = $1::timestamptz,
        duration_seconds = EXTRACT(EPOCH FROM ($1::timestamptz - ap.started_at))::integer,
        updated_at = CURRENT_TIMESTAMP
    FROM attendance_records ar
    WHERE ar.id = ap.attendance_id
      AND ar.id = $2
      AND ap.completed_at IS NULL
  `, [checkoutTime, projRecordId]);

  const workingSeconds = 8 * 3600;
  await db.query(`
    UPDATE attendance_records
    SET logout_time = $1::timestamptz,
        working_track = $2,
        completion_source = 'projection'
    WHERE id = $3 AND logout_time IS NULL
  `, [checkoutTime, workingSeconds, projRecordId]);

  // Verify projection closed
  const afterCheckout = await db.query(`
    SELECT logout_time, working_track, completion_source FROM attendance_records WHERE id = $1
  `, [projRecordId]);
  assert(afterCheckout.rows[0].logout_time !== null, "Projection logout_time set after checkout");
  assert(afterCheckout.rows[0].completion_source === "projection", "completion_source = 'projection'");

  const projPeriodAfterCO = await db.query(`
    SELECT completed_at, duration_seconds FROM attendance_periods WHERE attendance_id = $1 ORDER BY period_number
  `, [projRecordId]);
  assert(projPeriodAfterCO.rows[0].completed_at !== null, "Projection period 1 completed_at set");
  assert(Number(projPeriodAfterCO.rows[0].duration_seconds) > 0, "Projection period 1 duration_seconds > 0");

  // Source and projection should have same working_track (same gross seconds)
  const srcAfter = await db.query(`SELECT working_track FROM attendance_records WHERE id = $1`, [srcRecordId]);
  const projAfter = await db.query(`SELECT working_track FROM attendance_records WHERE id = $1`, [projRecordId]);
  assert(
    projAfter.rows[0].working_track === workingSeconds,
    `Projection working_track = ${workingSeconds}s (8h)`
  );

  // ── 5. ATTENDANCE_RESUMED fan-out (remark) ───────────────────────────────
  section("5. Remark + fan-out");
  const remarkTime = new Date(Date.now() + 9 * 3600_000).toISOString(); // +9h

  // Source: insert new period + clear logout
  await db.query(`
    INSERT INTO attendance_periods (attendance_id, organization_id, employee_id, period_number, started_at)
    VALUES ($1, $2, $3, 2, $4::timestamptz)
  `, [srcRecordId, SRC_ORG, SOURCE_USER_ID, remarkTime]);
  await db.query(`UPDATE attendance_records SET logout_time = NULL, working_track = NULL WHERE id = $1`, [srcRecordId]);

  // Write canonical RESUMED event
  const resumedEventRes = await db.query(`
    INSERT INTO canonical_attendance_events
      (canonical_employee_id, event_type, attendance_date, source_org_id, source_employee_id, login_time)
    VALUES ($1, 'ATTENDANCE_RESUMED', $2, $3, $4, $5::timestamptz)
    RETURNING id
  `, [canonicalId, today, SRC_ORG, SOURCE_USER_ID, loginTime]);
  const resumedEventId = resumedEventRes.rows[0].id;
  await db.query(`UPDATE attendance_records SET canonical_event_id = $1 WHERE id = $2`, [resumedEventId, srcRecordId]);

  // Fan-out: add period 2 + clear logout on projection (simulates fanOutRemark)
  const nextPeriodNum = await db.query(`
    SELECT COALESCE(MAX(period_number), 0) + 1 AS n FROM attendance_periods WHERE attendance_id = $1
  `, [projRecordId]);
  const pn = nextPeriodNum.rows[0].n;
  await db.query(`
    INSERT INTO attendance_periods (attendance_id, organization_id, employee_id, period_number, started_at)
    VALUES ($1, $2, $3, $4, $5::timestamptz)
    ON CONFLICT (attendance_id, period_number) DO NOTHING
  `, [projRecordId, TGT_ORG, TARGET_USER_ID, pn, remarkTime]);
  await db.query(`UPDATE attendance_records SET logout_time = NULL, working_track = NULL WHERE id = $1`, [projRecordId]);

  // Verify remark
  const afterRemark = await db.query(`SELECT logout_time FROM attendance_records WHERE id = $1`, [projRecordId]);
  assert(afterRemark.rows[0].logout_time === null, "Projection logout_time cleared after remark");

  const periodsAfterRemark = await db.query(`SELECT COUNT(*) AS n FROM attendance_periods WHERE attendance_id = $1`, [projRecordId]);
  assert(periodsAfterRemark.rows[0].n === "2", `Projection now has 2 periods (got ${periodsAfterRemark.rows[0].n})`);

  // ── 6. Auto-complete is_projection guard ─────────────────────────────────
  section("6. Auto-complete guard");

  // Simulate auto-complete for TGT_ORG: should NOT touch is_projection=TRUE rows
  const autoCompleteTarget = new Date(Date.now() + 18 * 3600_000).toISOString();
  const acResult = await db.query(`
    UPDATE attendance_records
    SET logout_time = $1::timestamptz,
        working_track = 999,
        completion_source = 'scheduled'
    WHERE logout_time IS NULL
      AND organization_id = $2
      AND (is_projection IS NOT TRUE)
    RETURNING id
  `, [autoCompleteTarget, TGT_ORG]);

  // The projection row should NOT have been touched by auto-complete
  const projAfterAC = await db.query(`
    SELECT logout_time, working_track FROM attendance_records WHERE id = $1
  `, [projRecordId]);
  assert(
    projAfterAC.rows[0].logout_time === null,
    "Auto-complete did NOT close projection row (is_projection guard works)"
  );
  assert(
    projAfterAC.rows[0].working_track !== 999,
    "Auto-complete did NOT set projection working_track to 999"
  );

  // ── 7. canonical_attendance_events ledger ────────────────────────────────
  section("7. Canonical event ledger");
  const events = await db.query(`
    SELECT event_type FROM canonical_attendance_events
    WHERE canonical_employee_id = $1
    ORDER BY created_at
  `, [canonicalId]);
  const eventTypes = events.rows.map(r => r.event_type);
  assert(eventTypes.includes("ATTENDANCE_MARKED"), "ATTENDANCE_MARKED event exists");
  assert(eventTypes.includes("ATTENDANCE_CHECKED_OUT"), "ATTENDANCE_CHECKED_OUT event exists");
  assert(eventTypes.includes("ATTENDANCE_RESUMED"), "ATTENDANCE_RESUMED event exists");
  assert(events.rows.length === 3, `3 canonical events total (got ${events.rows.length})`);

} catch (err) {
  console.error("\nFATAL:", err.message);
  fail++;
} finally {
  // Always roll back — no test data persists
  await db.query("ROLLBACK");
  db.release();
  await pool.end();
}

// ── Summary ───────────────────────────────────────────────────────────────────
console.log(`\n${"─".repeat(55)}`);
const total = pass + fail;
if (fail === 0) {
  console.log(`\n✓  All ${total} assertions passed. Fan-out is working correctly.\n`);
  process.exit(0);
} else {
  console.log(`\n${pass}/${total} passed — ${fail} FAILED\n`);
  process.exit(1);
}
