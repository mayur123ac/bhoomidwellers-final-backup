// Shared fixtures for the /api/followups characterization suite.
//
// Everything here is fake: names, usernames, emails and phone numbers are made up
// for the test and never resemble a real customer. Ids sit in 960001–960999, a
// range no other test file uses, and the two organizations use the f0110000-…
// UUID prefix, which is also unique to this suite.
//
// Nothing in this file imports application code at module load. Routes, the DB
// pool and the session helpers are imported lazily, after the test file has set
// DATABASE_URL from its localhost-only guard.
import type { Pool } from "pg";
import { writeFileSync } from "node:fs";

export const ORG_A = "f0110000-0000-4000-8000-0000000000a1";
export const ORG_B = "f0110000-0000-4000-8000-0000000000b1";

/** Callers. One per role in org A, an admin in org B, and a platform Super Admin. */
export const USERS = [
  { key: "admin", id: 960001, name: "Ava Admin", role: "admin", org: ORG_A },
  { key: "siteHead", id: 960002, name: "Sia Sitehead", role: "site head", org: ORG_A },
  { key: "smOwner", id: 960003, name: "Sam Owner", role: "sales manager", org: ORG_A },
  { key: "smOther", id: 960004, name: "Oli Other", role: "sales manager", org: ORG_A },
  { key: "seniorSm", id: 960005, name: "Sen Senior", role: "senior_sales_manager", org: ORG_A },
  { key: "receptionist", id: 960006, name: "Rae Reception", role: "receptionist", org: ORG_A },
  { key: "sourcing", id: 960007, name: "Sol Sourcing", role: "sourcing_manager", org: ORG_A },
  { key: "caller", id: 960008, name: "Cal Caller", role: "caller", org: ORG_A },
  { key: "closing", id: 960009, name: "Clo Closing", role: "closing manager", org: ORG_A },
  { key: "hr", id: 960010, name: "Hal Hr", role: "hr", org: ORG_A },
  { key: "superAdmin", id: 960011, name: "Sup Platform", role: "super_admin", org: null },
  { key: "adminB", id: 960012, name: "Bea Admin B", role: "admin", org: ORG_B },
] as const;
export type Who = (typeof USERS)[number]["key"];
export const user = (who: Who) => USERS.find((u) => u.key === who)!;

/** The roles in the GET matrix, in report order, plus the unauthenticated caller. */
export const CALLERS: (Who | "noCookie")[] = [
  "admin", "siteHead", "smOwner", "smOther", "seniorSm", "receptionist", "sourcing",
  "caller", "closing", "hr", "superAdmin", "adminB", "noCookie",
];

/**
 * Leads. L1/L2 are owned by the two Sales Managers (id and name, as intake
 * writes them), L3 by the receptionist, LG carries enough text to cross the
 * 2,048-byte gzip threshold, LB is in org B.
 */
export const LEADS = [
  { label: "L1", id: 960101, org: ORG_A, owner: "smOwner" as Who, receptionist: null as Who | null, followUps: 3 },
  { label: "L2", id: 960102, org: ORG_A, owner: "smOther" as Who, receptionist: null as Who | null, followUps: 2 },
  { label: "L3", id: 960103, org: ORG_A, owner: null as Who | null, receptionist: "receptionist" as Who, followUps: 2 },
  { label: "LG", id: 960104, org: ORG_A, owner: "smOther" as Who, receptionist: null as Who | null, followUps: 20 },
  { label: "LB", id: 960105, org: ORG_B, owner: null as Who | null, receptionist: null as Who | null, followUps: 2 },
] as const;
export type LeadLabel = (typeof LEADS)[number]["label"];
export const lead = (label: LeadLabel) => LEADS.find((l) => l.label === label)!;
export const labelOf = (leadId: string | number) =>
  LEADS.find((l) => String(l.id) === String(leadId))?.label ?? `?${leadId}`;

/** Org-A follow-up count seeded per lead, for expectations. */
export const ORG_A_SEEDED = LEADS.filter((l) => l.org === ORG_A).reduce((n, l) => n + l.followUps, 0);

export const CALL_SESSION_ID = 960301;

const FILLER =
  "Characterization filler text so that one lead's follow-ups exceed the gzip threshold deterministically. ";

/**
 * Delete only what this suite owns, children first (the DB_WIPE_ORDER order from
 * src/test/dbWipe.ts, extended with the tables the routes under test write).
 * Never the unscoped wipeAll.
 */
export async function cleanup(db: Pool) {
  const orgs = [ORG_A, ORG_B];
  await db.query(`DELETE FROM call_sessions WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM deal_stage_outbox WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM deal_stage_history WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM follow_ups WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM walkin_enquiries WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  await db.query(`DELETE FROM users WHERE organization_id = ANY($1::uuid[])`, [orgs]);
  // The Super Admin has no organization, so it is removed by its own fixed id only.
  await db.query(`DELETE FROM users WHERE id = $1 AND organization_id IS NULL`, [user("superAdmin").id]);
  await db.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [orgs]);
}

/** Seed organizations, users, leads and follow-ups. Every relaxed column is filled. */
export async function seed(db: Pool) {
  await db.query(
    `INSERT INTO organizations (id, name, slug, status)
     VALUES ($1, 'FU Char A', 'fu-char-a', 'active'), ($2, 'FU Char B', 'fu-char-b', 'active')`,
    [ORG_A, ORG_B]
  );
  for (const u of USERS) {
    await db.query(
      `INSERT INTO users (id, name, username, email, password, role, organization_id, is_active)
       VALUES ($1, $2, $3, $4, 'x', $5, $6, true)`,
      [u.id, u.name, `fuchar_${u.id}`, `fuchar_${u.id}@example.test`, u.role, u.org]
    );
  }
  for (const [i, l] of LEADS.entries()) {
    const owner = l.owner ? user(l.owner) : null;
    const rec = l.receptionist ? user(l.receptionist) : null;
    await db.query(
      `INSERT INTO walkin_enquiries
         (id, name, phone, organization_id, assigned_to, assigned_to_user_id,
          assigned_receptionist, assigned_receptionist_user_id, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Assigned', TIMESTAMPTZ '2026-12-01 10:00:00+00')`,
      [l.id, `Test Lead ${l.label}`, `90000000${String(i + 1).padStart(2, "0")}`, l.org,
       owner?.name ?? null, owner?.id ?? null, rec?.name ?? null, rec?.id ?? null]
    );
    for (let n = 1; n <= l.followUps; n++) {
      const text = l.label === "LG" ? `${l.label} note ${n}. ${FILLER}` : `${l.label} note ${n}`;
      await db.query(
        `INSERT INTO follow_ups (lead_id, message, created_by_name, organization_id, created_at)
         VALUES ($1, $2, 'Seed Writer', $3, TIMESTAMPTZ '2026-12-01 11:00:00+00' + make_interval(mins => $4::int))`,
        [l.id, text, l.org, n]
      );
    }
  }
}

/** A call session for the call-completion twin case: SM owner on L1. */
export async function seedCallSession(db: Pool) {
  const sm = user("smOwner");
  await db.query(
    `INSERT INTO call_sessions (id, organization_id, lead_id, user_id, user_name, phone_number, status, call_log_duration)
     VALUES ($1, $2, $3, $4, $5, '9000000099', 'initiated', 42)`,
    [CALL_SESSION_ID, ORG_A, lead("L1").id, sm.id, sm.name]
  );
}

// ── Observation table ───────────────────────────────────────────────────────
// One line per case, without row ids, timestamps or names, so two runs on fresh
// databases can be compared line for line.

const observations: string[] = [];

export function observe(fields: Record<string, string | number | boolean | null | undefined>) {
  observations.push(
    Object.entries(fields)
      .map(([k, v]) => `${k}=${v === undefined ? "-" : String(v)}`)
      .join(" | ")
  );
}

export function writeObservations() {
  const path = process.env.FOLLOWUPS_OBS_FILE;
  if (!path) return;
  writeFileSync(path, [...observations].sort().join("\n") + "\n", "utf8");
}

/** Lead labels from a list of follow-up rows, distinct and sorted. */
export const leadSet = (rows: { leadId?: string | number }[]) =>
  [...new Set(rows.map((r) => labelOf(r.leadId ?? "")))].sort().join(",") || "none";

/** "key:type" for each key, in key order, as the JSON wire format carries it. */
export const shapeOf = (obj: Record<string, unknown>) =>
  Object.entries(JSON.parse(JSON.stringify(obj)) as Record<string, unknown>)
    .map(([k, v]) => `${k}:${v === null ? "null" : typeof v}`)
    .join(",");
