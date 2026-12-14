// app/api/attendance/canonical-link/route.ts
//
// Admin-only: manage canonical employee identity links.
//
// A canonical employee is a real person who works at multiple organisations.
// When two users (from different orgs) represent the same person, link them
// to the same canonical_employees row so attendance can be projected.
//
// GET  — list all canonical employees visible to the current org, with their
//        linked user accounts across all orgs
// POST — link two users as the same canonical identity. If neither has a
//        canonical_employee_id, a new canonical_employees row is created.
//        If one already has one, the other inherits it.
// DELETE (via ?userId=) — unlink a user from their canonical identity

import { NextRequest, NextResponse } from "next/server";
import { query, transaction } from "@/lib/db";
import { requireRole, getSessionUserId } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const orgId = await getOrganizationId();

    // Return canonical employees that include at least one user from this org
    const rows = await query<{
      canonical_employee_id: string;
      user_id: number;
      org_id: string;
      org_name: string;
      username: string;
      email: string | null;
      role: string;
    }>(`
      SELECT
        u.canonical_employee_id,
        u.id          AS user_id,
        u.organization_id AS org_id,
        o.name        AS org_name,
        u.username,
        u.email,
        u.role
      FROM users u
      JOIN organizations o ON o.id = u.organization_id
      WHERE u.canonical_employee_id IN (
        SELECT canonical_employee_id FROM users
        WHERE organization_id = $1
          AND canonical_employee_id IS NOT NULL
      )
      ORDER BY u.canonical_employee_id, u.organization_id
    `, [orgId]);

    // Group by canonical_employee_id
    const grouped: Record<string, {
      canonicalEmployeeId: string;
      members: Array<{ userId: number; orgId: string; orgName: string; username: string; email: string | null; role: string }>;
    }> = {};

    for (const row of rows) {
      if (!grouped[row.canonical_employee_id]) {
        grouped[row.canonical_employee_id] = {
          canonicalEmployeeId: row.canonical_employee_id,
          members: [],
        };
      }
      grouped[row.canonical_employee_id].members.push({
        userId: row.user_id,
        orgId: row.org_id,
        orgName: row.org_name,
        username: row.username,
        email: row.email,
        role: row.role,
      });
    }

    return NextResponse.json({ success: true, links: Object.values(grouped) });
  } catch (err) {
    console.error("GET /api/attendance/canonical-link error:", err);
    return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const orgId = await getOrganizationId();
    const adminUserId = getSessionUserId(auth.session);

    const { user_id_a, user_id_b } = await req.json();

    if (!user_id_a || !user_id_b || user_id_a === user_id_b) {
      return NextResponse.json(
        { success: false, message: "user_id_a and user_id_b are required and must be different" },
        { status: 400 }
      );
    }

    // Load both users — at least one must belong to current org
    const users = await query<{
      id: number;
      organization_id: string;
      username: string;
      canonical_employee_id: string | null;
    }>(`
      SELECT id, organization_id, username, canonical_employee_id
      FROM users WHERE id = ANY($1::int[])
    `, [[user_id_a, user_id_b]]);

    if (users.length !== 2) {
      return NextResponse.json({ success: false, message: "One or both users not found" }, { status: 404 });
    }

    const [a, b] = users;
    const belongsToCurrentOrg = a.organization_id === orgId || b.organization_id === orgId;
    if (!belongsToCurrentOrg) {
      return NextResponse.json(
        { success: false, message: "At least one user must belong to your organisation" },
        { status: 403 }
      );
    }

    // Determine canonical_employee_id: prefer existing, otherwise create new
    const existingId = a.canonical_employee_id ?? b.canonical_employee_id;

    const canonicalId = await transaction(async (client) => {
      let cid = existingId;

      if (!cid) {
        const created = await client.query<{ id: string }>(`
          INSERT INTO canonical_employees (created_by_org_id) VALUES ($1) RETURNING id
        `, [orgId]);
        cid = created.rows[0].id;
      } else if (a.canonical_employee_id && b.canonical_employee_id
                 && a.canonical_employee_id !== b.canonical_employee_id) {
        // Merge: move all users from b's canonical_id to a's
        await client.query(`
          UPDATE users SET canonical_employee_id = $1
          WHERE canonical_employee_id = $2
        `, [a.canonical_employee_id, b.canonical_employee_id]);

        // Move canonical_attendance_events too
        await client.query(`
          UPDATE canonical_attendance_events
          SET canonical_employee_id = $1
          WHERE canonical_employee_id = $2
        `, [a.canonical_employee_id, b.canonical_employee_id]);

        // Delete the now-orphaned canonical_employees row
        await client.query(`
          DELETE FROM canonical_employees WHERE id = $1
        `, [b.canonical_employee_id]);

        cid = a.canonical_employee_id;
      }

      // Link both users
      await client.query(`
        UPDATE users SET canonical_employee_id = $1 WHERE id = ANY($2::int[])
      `, [cid, [user_id_a, user_id_b]]);

      return cid;
    });

    return NextResponse.json({
      success: true,
      canonicalEmployeeId: canonicalId,
      message: `${a.username} and ${b.username} are now linked as the same canonical employee`,
    });
  } catch (err) {
    console.error("POST /api/attendance/canonical-link error:", err);
    return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    const orgId = await getOrganizationId();
    const userIdParam = req.nextUrl.searchParams.get("userId");

    if (!userIdParam) {
      return NextResponse.json({ success: false, message: "userId query param required" }, { status: 400 });
    }

    const userId = parseInt(userIdParam, 10);

    // Can only unlink a user from the current org
    const result = await query<{ id: number }>(`
      UPDATE users SET canonical_employee_id = NULL
      WHERE id = $1 AND organization_id = $2
      RETURNING id
    `, [userId, orgId]);

    if (result.length === 0) {
      return NextResponse.json(
        { success: false, message: "User not found in your organisation" },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, message: "User unlinked from canonical identity" });
  } catch (err) {
    console.error("DELETE /api/attendance/canonical-link error:", err);
    return NextResponse.json({ success: false, message: "Internal Server Error" }, { status: 500 });
  }
}
