// app/api/hr/attendance-links/route.ts
//
// HR endpoint for managing canonical employee identity links and attendance
// sharing rules across the HR user's authorized organisations.
//
// GET  — employees + sharing rules + org list (filtered to authorizedOrgIds)
// POST — actions: link, unlink, add_rule, deactivate_rule

import { NextRequest, NextResponse } from "next/server";
import { query, transaction } from "@/lib/db";
import { requireHR } from "@/lib/serverAuth";

export const dynamic = "force-dynamic";

// ── GET ──────────────────────────────────────────────────────────────────────

export async function GET() {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  if (authorizedOrgIds.length === 0) {
    return NextResponse.json(
      { success: false, message: "No organization access configured." },
      { status: 403 }
    );
  }

  const employeeRows = await query<{
    id: number;
    username: string;
    email: string | null;
    role: string;
    org_id: string;
    org_name: string;
    canonical_employee_id: string | null;
  }>(`
    SELECT
      u.id,
      u.username,
      u.email,
      u.role,
      u.organization_id  AS org_id,
      o.name             AS org_name,
      u.canonical_employee_id
    FROM users u
    JOIN organizations o ON o.id = u.organization_id
    WHERE u.organization_id = ANY($1::uuid[])
      AND u.role NOT IN ('super_admin')
      AND u.deleted_at IS NULL
    ORDER BY o.name, u.username
  `, [authorizedOrgIds]);

  // Resolve linkedWith for each canonical group
  const canonicalGroups: Record<string, Array<{ id: number; username: string; orgName: string }>> = {};
  for (const emp of employeeRows) {
    if (!emp.canonical_employee_id) continue;
    if (!canonicalGroups[emp.canonical_employee_id]) {
      canonicalGroups[emp.canonical_employee_id] = [];
    }
    canonicalGroups[emp.canonical_employee_id].push({
      id: emp.id,
      username: emp.username,
      orgName: emp.org_name,
    });
  }

  const employees = employeeRows.map(emp => ({
    id: emp.id,
    username: emp.username,
    email: emp.email,
    role: emp.role,
    orgId: emp.org_id,
    orgName: emp.org_name,
    canonicalEmployeeId: emp.canonical_employee_id,
    linkedWith: emp.canonical_employee_id
      ? (canonicalGroups[emp.canonical_employee_id] ?? []).filter(m => m.id !== emp.id)
      : [],
  }));

  // Sharing rules where BOTH orgs are in the HR user's authorized list
  const ruleRows = await query<{
    id: string;
    source_org_id: string;
    source_org_name: string;
    target_org_id: string;
    target_org_name: string;
    is_active: boolean;
    created_at: string;
  }>(`
    SELECT
      asr.id,
      asr.source_org_id,
      src.name  AS source_org_name,
      asr.target_org_id,
      tgt.name  AS target_org_name,
      asr.is_active,
      asr.created_at
    FROM attendance_sharing_rules asr
    JOIN organizations src ON src.id = asr.source_org_id
    JOIN organizations tgt ON tgt.id = asr.target_org_id
    WHERE asr.source_org_id = ANY($1::uuid[])
      AND asr.target_org_id = ANY($1::uuid[])
    ORDER BY src.name, tgt.name
  `, [authorizedOrgIds]);

  const sharingRules = ruleRows.map(r => ({
    id: r.id,
    sourceOrgId: r.source_org_id,
    sourceOrgName: r.source_org_name,
    targetOrgId: r.target_org_id,
    targetOrgName: r.target_org_name,
    isActive: r.is_active,
    createdAt: r.created_at,
  }));

  const orgRows = await query<{ id: string; name: string }>(`
    SELECT id, name FROM organizations
    WHERE id = ANY($1::uuid[])
    ORDER BY name
  `, [authorizedOrgIds]);

  return NextResponse.json({ success: true, employees, sharingRules, orgs: orgRows });
}

// ── POST ─────────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest) {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  const body = await req.json();
  const { action } = body;

  // ── Link two employees ───────────────────────────────────────────────────
  if (action === "link") {
    const { userIdA, userIdB } = body;
    if (!userIdA || !userIdB || userIdA === userIdB) {
      return NextResponse.json(
        { success: false, message: "userIdA and userIdB required and must differ" },
        { status: 400 }
      );
    }

    const users = await query<{
      id: number;
      username: string;
      organization_id: string;
      canonical_employee_id: string | null;
    }>(`
      SELECT id, username, organization_id, canonical_employee_id
      FROM users WHERE id = ANY($1::int[])
    `, [[userIdA, userIdB]]);

    if (users.length !== 2) {
      return NextResponse.json({ success: false, message: "One or both users not found" }, { status: 404 });
    }

    const [a, b] = users;

    // IDOR: both users must be in the HR's authorized orgs
    if (!authorizedOrgIds.includes(a.organization_id) || !authorizedOrgIds.includes(b.organization_id)) {
      return NextResponse.json({ success: false, message: "Not authorized to link these employees" }, { status: 403 });
    }

    if (a.organization_id === b.organization_id) {
      return NextResponse.json(
        { success: false, message: "Both users are in the same organization" },
        { status: 400 }
      );
    }

    const canonicalId = await transaction(async (client) => {
      let cid = a.canonical_employee_id ?? b.canonical_employee_id;

      if (!cid) {
        const created = await client.query<{ id: string }>(`
          INSERT INTO canonical_employees (created_by_org_id) VALUES ($1) RETURNING id
        `, [a.organization_id]);
        cid = created.rows[0].id;
      } else if (
        a.canonical_employee_id &&
        b.canonical_employee_id &&
        a.canonical_employee_id !== b.canonical_employee_id
      ) {
        // Merge B's canonical identity into A's
        await client.query(`
          UPDATE users SET canonical_employee_id = $1 WHERE canonical_employee_id = $2
        `, [a.canonical_employee_id, b.canonical_employee_id]);
        await client.query(`
          UPDATE canonical_attendance_events SET canonical_employee_id = $1 WHERE canonical_employee_id = $2
        `, [a.canonical_employee_id, b.canonical_employee_id]);
        await client.query(`
          DELETE FROM canonical_employees WHERE id = $1
        `, [b.canonical_employee_id]);
        cid = a.canonical_employee_id;
      }

      await client.query(`
        UPDATE users SET canonical_employee_id = $1 WHERE id = ANY($2::int[])
      `, [cid, [userIdA, userIdB]]);

      return cid;
    });

    return NextResponse.json({ success: true, canonicalEmployeeId: canonicalId });
  }

  // ── Unlink one employee ──────────────────────────────────────────────────
  if (action === "unlink") {
    const { userId } = body;
    if (!userId) {
      return NextResponse.json({ success: false, message: "userId required" }, { status: 400 });
    }

    const user = await query<{ canonical_employee_id: string | null; organization_id: string }>(`
      SELECT canonical_employee_id, organization_id FROM users WHERE id = $1
    `, [userId]);

    if (!user.length) {
      return NextResponse.json({ success: false, message: "User not found" }, { status: 404 });
    }

    // IDOR check
    if (!authorizedOrgIds.includes(user[0].organization_id)) {
      return NextResponse.json({ success: false, message: "Not authorized" }, { status: 403 });
    }

    if (!user[0].canonical_employee_id) {
      return NextResponse.json({ success: false, message: "User is not linked" }, { status: 404 });
    }

    const canonicalId = user[0].canonical_employee_id;

    await transaction(async (client) => {
      await client.query(`UPDATE users SET canonical_employee_id = NULL WHERE id = $1`, [userId]);

      const remaining = await client.query<{ n: string }>(`
        SELECT COUNT(*)::text AS n FROM users WHERE canonical_employee_id = $1
      `, [canonicalId]);

      if (remaining.rows[0].n === "0") {
        await client.query(`DELETE FROM canonical_employees WHERE id = $1`, [canonicalId]);
      }
    });

    return NextResponse.json({ success: true });
  }

  // ── Add sharing rule ─────────────────────────────────────────────────────
  if (action === "add_rule") {
    const { sourceOrgId, targetOrgId } = body;
    if (!sourceOrgId || !targetOrgId || sourceOrgId === targetOrgId) {
      return NextResponse.json(
        { success: false, message: "sourceOrgId and targetOrgId required and must differ" },
        { status: 400 }
      );
    }

    // IDOR: both orgs must be in the HR's authorized list
    if (!authorizedOrgIds.includes(sourceOrgId) || !authorizedOrgIds.includes(targetOrgId)) {
      return NextResponse.json({ success: false, message: "Not authorized for one or both organizations" }, { status: 403 });
    }

    const result = await query<{ id: string }>(`
      INSERT INTO attendance_sharing_rules (source_org_id, target_org_id)
      VALUES ($1, $2)
      ON CONFLICT (source_org_id, target_org_id)
      DO UPDATE SET is_active = TRUE
      RETURNING id
    `, [sourceOrgId, targetOrgId]);

    return NextResponse.json({ success: true, id: result[0].id });
  }

  // ── Deactivate sharing rule ──────────────────────────────────────────────
  if (action === "deactivate_rule") {
    const { ruleId } = body;
    if (!ruleId) {
      return NextResponse.json({ success: false, message: "ruleId required" }, { status: 400 });
    }

    // Verify the rule belongs to authorized orgs before deactivating
    const rule = await query<{ source_org_id: string; target_org_id: string }>(`
      SELECT source_org_id, target_org_id FROM attendance_sharing_rules WHERE id = $1
    `, [ruleId]);

    if (!rule.length) {
      return NextResponse.json({ success: false, message: "Rule not found" }, { status: 404 });
    }

    if (
      !authorizedOrgIds.includes(rule[0].source_org_id) ||
      !authorizedOrgIds.includes(rule[0].target_org_id)
    ) {
      return NextResponse.json({ success: false, message: "Not authorized" }, { status: 403 });
    }

    await query(`UPDATE attendance_sharing_rules SET is_active = FALSE WHERE id = $1`, [ruleId]);
    return NextResponse.json({ success: true });
  }

  return NextResponse.json({ success: false, message: "Unknown action" }, { status: 400 });
}
