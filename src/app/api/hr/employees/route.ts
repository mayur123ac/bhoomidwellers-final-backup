// app/api/hr/employees/route.ts
//
// GET /api/hr/employees — paginated, cross-organization HR employee directory.
//
// Authorization:
//   - requireHR() returns the list of org IDs this HR user may access.
//   - Admin users see their own org only.
//   - HR users with hr_org_access rows see all granted orgs.
//   - Client-supplied ?organization_id= is validated against the authorized list
//     before use — IDOR prevention.
//
// Query parameters:
//   page           default 1
//   limit          default 50, max 100
//   search         ILIKE on name, email, employee_code
//   status         "active" | "inactive"
//   organization_id  filter to one org (must be in authorized list)
//   role           filter by role (case-insensitive)
//   completeness   "complete" | "incomplete"

import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireHR } from "@/lib/serverAuth";
import { hashPassword } from "@/lib/passwords";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  if (authorizedOrgIds.length === 0) {
    return NextResponse.json(
      { success: false, message: "No organization access configured for this account." },
      { status: 403 }
    );
  }

  try {
    const sp = req.nextUrl.searchParams;
    const page = Math.max(1, Number(sp.get("page") || "1"));
    const limit = Math.min(100, Math.max(1, Number(sp.get("limit") || "50")));
    const offset = (page - 1) * limit;
    const search = (sp.get("search") || "").trim();
    const status = (sp.get("status") || "").trim();
    const orgFilter = (sp.get("organization_id") || "").trim();
    const roleFilter = (sp.get("role") || "").trim();
    const completeness = sp.get("completeness"); // "complete" | "incomplete"

    // ── Validate org filter against authorized orgs ──────────────────────────
    // Never bind a client-supplied UUID into the query without first confirming
    // it is in the HR user's authorized list. This prevents IDOR where an HR
    // user could query a sibling org by guessing its UUID.
    let effectiveOrgIds: string[];
    if (orgFilter) {
      if (!authorizedOrgIds.includes(orgFilter)) {
        return NextResponse.json(
          { success: false, message: "Organization not authorized." },
          { status: 403 }
        );
      }
      effectiveOrgIds = [orgFilter];
    } else {
      effectiveOrgIds = authorizedOrgIds;
    }

    // ── Build WHERE conditions ───────────────────────────────────────────────
    const conditions: string[] = [
      "u.organization_id = ANY($1::uuid[])",
      "u.deleted_at IS NULL",
    ];
    const values: any[] = [effectiveOrgIds];
    let idx = 2;

    if (search) {
      conditions.push(
        `(u.name ILIKE $${idx} OR u.email ILIKE $${idx} OR u.employee_code ILIKE $${idx})`
      );
      values.push(`%${search}%`);
      idx++;
    }

    if (status === "active") {
      conditions.push("u.is_active = true");
    } else if (status === "inactive") {
      conditions.push("u.is_active = false");
    }

    if (roleFilter) {
      conditions.push(`lower(trim(u.role)) = $${idx}`);
      values.push(roleFilter.toLowerCase().trim());
      idx++;
    }

    const where = conditions.join(" AND ");

    // ── Completeness subquery ────────────────────────────────────────────────
    const completenessSelect = `
      COALESCE(md.total_mandatory, 0) AS total_mandatory,
      COALESCE(ed.fulfilled, 0)       AS docs_fulfilled
    `;
    const completenessJoins = `
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS total_mandatory
          FROM hr_mandatory_documents m
         WHERE m.organization_id = u.organization_id AND m.is_active = true
      ) md ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(DISTINCT d.document_type) AS fulfilled
          FROM employee_documents d
          JOIN hr_mandatory_documents m2
            ON m2.organization_id = d.organization_id
           AND m2.document_type = d.document_type
           AND m2.is_active = true
         WHERE d.user_id = u.id
           AND d.organization_id = u.organization_id
           AND d.verification_status IN ('verified', 'pending')
           AND d.superseded_by IS NULL
      ) ed ON true
    `;

    let havingClause = "";
    if (completeness === "complete") {
      havingClause = "HAVING COALESCE(md.total_mandatory, 0) = COALESCE(ed.fulfilled, 0)";
    } else if (completeness === "incomplete") {
      havingClause = "HAVING COALESCE(md.total_mandatory, 0) > COALESCE(ed.fulfilled, 0)";
    }

    // ── Main query ───────────────────────────────────────────────────────────
    // Sorted by org name then employee name so multi-org results are grouped.
    // CTE so the HAVING filter and total count both see the same filtered set.
    const sql = `
      WITH emp AS (
        SELECT
          u.id,
          u.name,
          u.email,
          u.role,
          u.designation,
          u.department,
          u.employee_code,
          u.joining_date,
          u.employment_status,
          u.employment_type,
          u.is_active,
          u.created_at,
          u.organization_id,
          o.name AS organization_name,
          u.reporting_manager_id,
          rm.name AS reporting_manager_name,
          ${completenessSelect}
        FROM users u
        LEFT JOIN organizations o ON o.id = u.organization_id
        LEFT JOIN users rm        ON rm.id = u.reporting_manager_id
        ${completenessJoins}
        WHERE ${where}
        GROUP BY u.id, o.name, rm.name, md.total_mandatory, ed.fulfilled
        ${havingClause}
      )
      SELECT *, (SELECT COUNT(*) FROM emp) AS _total
      FROM emp
      ORDER BY organization_name ASC, name ASC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const rows = await query<any>(sql, values);
    const total = rows.length > 0 ? Number(rows[0]._total) : 0;

    const employees = rows.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
      role: r.role,
      designation: r.designation,
      department: r.department,
      employeeCode: r.employee_code,
      joiningDate: r.joining_date,
      employmentStatus: r.employment_status,
      employmentType: r.employment_type,
      isActive: r.is_active,
      organizationId: r.organization_id,
      organizationName: r.organization_name,
      reportingManager: r.reporting_manager_name,
      profileComplete: Number(r.total_mandatory) <= Number(r.docs_fulfilled),
      docsTotal: Number(r.total_mandatory),
      docsFulfilled: Number(r.docs_fulfilled),
    }));

    return NextResponse.json({
      success: true,
      data: {
        employees,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      },
    });
  } catch (err: any) {
    console.error("[GET /api/hr/employees]", err);
    return NextResponse.json(
      { success: false, message: "Failed to load employees." },
      { status: 500 }
    );
  }
}

// ── Approved roles for assignment ─────────────────────────────────────────────
const APPROVED_ROLES = [
  "Admin",
  "Sales Manager",
  "Site Head",
  "Receptionist",
  "Sourcing Manager",
  "Human Resources",
];

function isApprovedRole(role: string | undefined | null): boolean {
  if (!role) return false;
  return APPROVED_ROLES.some(r => r.toLowerCase() === role.trim().toLowerCase());
}

function uniqueViolationMessage(err: { constraint?: string }): string {
  const c = err.constraint ?? "";
  if (c.includes("email")) return "Email already exists.";
  if (c.includes("username")) return "Username already taken.";
  return "A duplicate record already exists.";
}

// ── POST: Create employee in an authorized organization ──────────────────────
export async function POST(req: NextRequest) {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  if (authorizedOrgIds.length === 0) {
    return NextResponse.json(
      { success: false, message: "No organization access configured for this account." },
      { status: 403 }
    );
  }

  try {
    const { name, email, password, role, organization_id } = await req.json();

    if (!name?.trim() || !email?.trim() || !password || !role || !organization_id) {
      return NextResponse.json(
        { success: false, message: "name, email, password, role, and organization_id are required." },
        { status: 400 }
      );
    }

    // IDOR prevention: HR user can only create in orgs they're authorized for
    if (!authorizedOrgIds.includes(organization_id)) {
      return NextResponse.json(
        { success: false, message: "Organization not authorized." },
        { status: 403 }
      );
    }

    if (!isApprovedRole(role)) {
      return NextResponse.json(
        { success: false, message: `Role "${role}" is not approved. Allowed: ${APPROVED_ROLES.join(", ")}.` },
        { status: 400 }
      );
    }

    const username = name.trim().toLowerCase().replace(/\s+/g, ".");

    // Org-scoped email uniqueness
    const emailCheck = await query(
      `SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND organization_id = $2 LIMIT 1`,
      [email.trim(), organization_id]
    );
    if (emailCheck.length > 0) {
      return NextResponse.json({ success: false, message: "Email already exists in this organization." }, { status: 409 });
    }

    // Org-scoped username uniqueness
    const usernameCheck = await query(
      `SELECT id FROM users WHERE LOWER(username) = LOWER($1) AND organization_id = $2 LIMIT 1`,
      [username, organization_id]
    );
    if (usernameCheck.length > 0) {
      return NextResponse.json({ success: false, message: "Username already taken in this organization." }, { status: 409 });
    }

    const hashed = await hashPassword(password);

    const created = await query<{
      id: number; name: string; email: string; role: string; organization_id: string;
    }>(
      `INSERT INTO users (name, username, email, password, role, is_active, organization_id)
       VALUES ($1, $2, $3, $4, $5, true, $6)
       RETURNING id, name, email, role, organization_id`,
      [name.trim(), username, email.trim().toLowerCase(), hashed, role, organization_id]
    );

    const row = created[0];

    return NextResponse.json(
      {
        success: true,
        message: "Employee created successfully.",
        employee: {
          id: row.id,
          name: row.name,
          email: row.email,
          role: row.role,
          organization_id: row.organization_id,
        },
      },
      { status: 201 }
    );
  } catch (error: any) {
    if (error?.code === "23505") {
      return NextResponse.json({ success: false, message: uniqueViolationMessage(error) }, { status: 409 });
    }
    console.error("[POST /api/hr/employees]", error?.message ?? error);
    return NextResponse.json(
      { success: false, message: "Failed to create employee." },
      { status: 500 }
    );
  }
}

// ── PUT: Edit employee in an authorized organization ─────────────────────────
export async function PUT(req: NextRequest) {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  if (authorizedOrgIds.length === 0) {
    return NextResponse.json(
      { success: false, message: "No organization access configured for this account." },
      { status: 403 }
    );
  }

  try {
    const { userId, organization_id, editData, isActive } = await req.json();

    if (!userId || !organization_id) {
      return NextResponse.json(
        { success: false, message: "userId and organization_id are required." },
        { status: 400 }
      );
    }

    if (!authorizedOrgIds.includes(organization_id)) {
      return NextResponse.json(
        { success: false, message: "Organization not authorized." },
        { status: 403 }
      );
    }

    // ── Status toggle ──
    if (typeof isActive === "boolean") {
      const updated = await query(
        `UPDATE users SET is_active = $1 WHERE id = $2 AND organization_id = $3 RETURNING id`,
        [isActive, userId, organization_id]
      );
      if (updated.length === 0) {
        return NextResponse.json({ success: false, message: "Employee not found." }, { status: 404 });
      }
      return NextResponse.json({ success: true, message: "Employee status updated." });
    }

    // ── Full edit ──
    if (editData) {
      const { name: rawName, email, role } = editData;
      const name = rawName?.trim();

      if (email) {
        const conflict = await query(
          `SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2 AND organization_id = $3 LIMIT 1`,
          [email.trim(), userId, organization_id]
        );
        if (conflict.length > 0) {
          return NextResponse.json({ success: false, message: "Email already in use by another employee." }, { status: 409 });
        }
      }

      if (role && !isApprovedRole(role)) {
        return NextResponse.json(
          { success: false, message: `Role "${role}" is not approved. Allowed: ${APPROVED_ROLES.join(", ")}.` },
          { status: 400 }
        );
      }

      const setClauses: string[] = [];
      const values: any[] = [];
      let p = 1;

      if (name) { setClauses.push(`name = $${p++}`); values.push(name); }
      if (email) { setClauses.push(`email = $${p++}`); values.push(email.trim().toLowerCase()); }
      if (role) { setClauses.push(`role = $${p++}`); values.push(role); }

      if (setClauses.length === 0) {
        return NextResponse.json({ success: false, message: "No fields to update." }, { status: 400 });
      }

      values.push(userId);
      values.push(organization_id);
      const updated = await query(
        `UPDATE users SET ${setClauses.join(", ")} WHERE id = $${p} AND organization_id = $${p + 1} RETURNING id, name, email, role, is_active`,
        values
      );

      if (updated.length === 0) {
        return NextResponse.json({ success: false, message: "Employee not found." }, { status: 404 });
      }

      const u = updated[0];
      return NextResponse.json({
        success: true,
        message: "Employee updated successfully.",
        employee: { id: u.id, name: u.name, email: u.email, role: u.role, isActive: u.is_active },
      });
    }

    return NextResponse.json({ success: false, message: "No valid update data provided." }, { status: 400 });
  } catch (error: any) {
    if (error?.code === "23505") {
      return NextResponse.json({ success: false, message: uniqueViolationMessage(error) }, { status: 409 });
    }
    console.error("[PUT /api/hr/employees]", error?.message ?? error);
    return NextResponse.json({ success: false, message: "Failed to update employee." }, { status: 500 });
  }
}

// ── DELETE: Remove employee from an authorized organization ───────────────────
export async function DELETE(req: NextRequest) {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  if (authorizedOrgIds.length === 0) {
    return NextResponse.json(
      { success: false, message: "No organization access configured for this account." },
      { status: 403 }
    );
  }

  try {
    const { userId, organization_id } = await req.json();

    if (!userId || !organization_id) {
      return NextResponse.json(
        { success: false, message: "userId and organization_id are required." },
        { status: 400 }
      );
    }

    // IDOR prevention: HR can only delete from authorized orgs
    if (!authorizedOrgIds.includes(organization_id)) {
      return NextResponse.json(
        { success: false, message: "Organization not authorized." },
        { status: 403 }
      );
    }

    const deleted = await query(
      `DELETE FROM users WHERE id = $1 AND organization_id = $2 RETURNING id`,
      [userId, organization_id]
    );

    if (deleted.length === 0) {
      return NextResponse.json(
        { success: false, message: "Employee not found in this organization." },
        { status: 404 }
      );
    }

    return NextResponse.json({ success: true, message: "Employee deleted successfully." });
  } catch (error: any) {
    if (error?.code === "23503") {
      return NextResponse.json(
        { success: false, message: "This employee has associated records (payroll, attendance, bookings, etc.) and cannot be deleted. Deactivate the employee instead." },
        { status: 409 }
      );
    }
    console.error("[DELETE /api/hr/employees]", error?.message ?? error);
    return NextResponse.json(
      { success: false, message: "Failed to delete employee." },
      { status: 500 }
    );
  }
}
