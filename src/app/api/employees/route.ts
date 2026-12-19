// app/api/employees/route.ts
import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { requireRole } from "@/lib/serverAuth";
import { hashPassword } from "@/lib/passwords";
import { propagateUserRename } from "@/lib/renameUserReferences";

// ── GET: Fetch all employees ──────────────────────────────────────────────────
//
// Default list: current employees only. A row with `deleted_at` set is an
// employee HR removed through the hand-over flow (lib/employeeRemoval.ts); the
// row is kept only so history can still name who did what, and it must not
// show up as a manageable employee here.
//
// `?view=past`: those removed employees, newest first, with the reason and the
// person who removed them, read from the `employee.removed` audit row. Rows
// removed some other way (e.g. the Settings soft delete) have no such audit row
// and come back with reason/deletedBy null.
export async function GET(req: Request) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ message: auth.error }, { status: auth.status });
    }

    const view = new URL(req.url).searchParams.get("view");
    if (view === "past") {
      const past = await query(
        `SELECT u.id, u.name, u.username, u.email, u.role,
                u.deleted_at AS "deletedAt",
                a.reason, a.actor_name AS "deletedBy"
         FROM users u
         LEFT JOIN LATERAL (
           SELECT CASE WHEN al.new_value ~ '^\\s*\\{' THEN al.new_value::jsonb ->> 'reason' END AS reason,
                  al.actor_name
           FROM audit_logs al
           WHERE al.action = 'employee.removed'
             AND al.entity_type = 'user'
             AND al.entity_id = u.id::text
           ORDER BY al.created_at DESC
           LIMIT 1
         ) a ON true
         WHERE u.organization_id = $1
           AND u.deleted_at IS NOT NULL
         ORDER BY u.deleted_at DESC`,
        [await getOrganizationId()]
      );
      return NextResponse.json(
        past.map(u => ({ ...u, _id: String(u.id) })),
        { status: 200 }
      );
    }

    // MT-06 (CRITICAL): `password` is NOT selected.
    //
    // This endpoint returned the stored password for EVERY user in the
    // organization — and because passwords in this database are still stored in
    // plaintext, that was the entire staff's credentials in one admin API
    // response. The employees screen rendered them behind a reveal toggle; it
    // falls back to "N/A" when the field is absent, and its edit form skips the
    // password update when the field is empty, so both degrade rather than break.
    //
    // The column list is an allow-list for exactly this reason: SELECT * here
    // would silently re-expose the column the moment anyone added one.
    // organization_id is included so the admin employee view can show which
    // organization each employee belongs to. `password` remains excluded — the
    // plaintext exception is limited to the creation response in POST below.
    const users = await query(
      `SELECT id, name, username, email, role, is_active as "isActive", created_at,
              organization_id, sales_form_exception
       FROM users
       WHERE organization_id = $1
         AND deleted_at IS NULL
       ORDER BY created_at DESC`,
      [await getOrganizationId()]
    );

    // Map id → _id so the frontend (employees page) keeps working without any changes
    const mapped = users.map(u => ({ ...u, _id: String(u.id) }));
    return NextResponse.json(mapped, { status: 200 });

  } catch (error: any) {
    console.error("GET /api/employees error:", error);
    return NextResponse.json({ message: "Error fetching employees." }, { status: 500 });
  }
}

// ── Approved roles for assignment ─────────────────────────────────────────────
// Only these roles may be assigned through the employee management UI.
// The comparison is case-insensitive and whitespace-trimmed.
const APPROVED_ROLES = [
  "Admin",
  "Sales Manager",
  "Site Head",
  "Receptionist",
  "Sourcing Manager",
  "Human Resources",
];

/**
 * Map a Postgres 23505 unique_violation to a user-facing message.
 * Never exposes raw SQL, constraint names, or database internals.
 */
function uniqueViolationMessage(err: { constraint?: string }): string {
  const c = err.constraint ?? "";
  if (c.includes("email")) return "Email already exists.";
  if (c.includes("username")) return "Username already taken.";
  return "A duplicate record already exists.";
}

function isApprovedRole(role: string | undefined | null): boolean {
  if (!role) return false;
  const normalized = role.trim().toLowerCase();
  return APPROVED_ROLES.some(r => r.toLowerCase() === normalized);
}

// ── POST: Add new employee ────────────────────────────────────────────────────
export async function POST(req: Request) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ message: auth.error }, { status: auth.status });
    }

    const { name, username, email, password, role } = await req.json();

    // Server-side enforcement: reject unapproved roles
    if (!isApprovedRole(role)) {
      return NextResponse.json(
        { message: `Role "${role}" is not an approved role. Allowed roles: ${APPROVED_ROLES.join(", ")}.` },
        { status: 400 }
      );
    }

    // The organization is taken from the creating Admin's session and NOTHING
    // else. It is not destructured from the request body, so a browser cannot
    // supply one: an Admin of organization A physically cannot create a user in
    // organization B through this endpoint, whatever it sends.
    const orgId = await getOrganizationId();

    // Check email conflict (org-scoped, case-insensitive)
    if (email?.trim()) {
      const emailCheck = await query(
        `SELECT id FROM users
         WHERE LOWER(email) = LOWER($1) AND organization_id = $2
           AND deleted_at IS NULL
         LIMIT 1`,
        [email.trim(), orgId]
      );
      if (emailCheck.length > 0) {
        return NextResponse.json({ message: "Email already exists." }, { status: 409 });
      }
    }

    // Check username conflict (org-scoped, case-insensitive)
    if (username?.trim()) {
      const usernameCheck = await query(
        `SELECT id FROM users
         WHERE LOWER(username) = LOWER($1) AND organization_id = $2
           AND deleted_at IS NULL
         LIMIT 1`,
        [username.trim(), orgId]
      );
      if (usernameCheck.length > 0) {
        return NextResponse.json({ message: "Username already taken." }, { status: 409 });
      }
    }

    // Hash the password with scrypt before storing. This replaces the plaintext
    // storage that existed here and in every row created before this change.
    // verifyPassword() in lib/passwords.ts accepts both formats, so existing
    // plaintext rows continue to work until each user next changes their password.
    const hashed = await hashPassword(password);

    const created = await query<{
      id: number;
      name: string;
      email: string;
      role: string;
      organization_id: string;
    }>(
      `INSERT INTO users (name, username, email, password, role, is_active, organization_id)
       VALUES ($1, $2, $3, $4, $5, true, $6)
       RETURNING id, name, email, role, organization_id`,
      [name?.trim(), username?.trim(), email?.trim().toLowerCase(), hashed, role, orgId]
    );

    const row = created[0];

    // The password is NOT echoed back. The admin supplied it a moment ago and
    // does not need the response to confirm it. Sending it back would expose
    // the credential in browser devtools, CDN access logs, and any monitoring
    // tool that captures response bodies.
    return NextResponse.json(
      {
        message: "Employee added successfully.",
        employee: {
          id: row.id,
          _id: String(row.id),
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
      return NextResponse.json({ message: uniqueViolationMessage(error) }, { status: 409 });
    }
    // Logs the error only — never the request body, which holds the password.
    // `password` carries no unique constraint, so a Postgres constraint-violation
    // detail string cannot echo it either.
    console.error("POST /api/employees error:", error?.message ?? error);
    return NextResponse.json({ message: "Error adding employee." }, { status: 500 });
  }
}

// ── PUT: Update employee (full edit OR status toggle) ────────────────────────
export async function PUT(req: Request) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ message: auth.error }, { status: auth.status });
    }

    const body = await req.json();
    const { userId } = body;

    if (!userId) {
      return NextResponse.json({ message: "User ID is required." }, { status: 400 });
    }

    // ── FULL EDIT ──
    if (body.editData) {
      // `password` is intentionally not destructured here. Password changes go
      // through the OTP-gated POST /api/admin/password-change/confirm endpoint,
      // which hashes the value and revokes the target's sessions. Accepting a
      // raw password field on this general-edit path would bypass both controls.
      const { name: rawName, username, email, role } = body.editData;
      const name = rawName?.trim();

      const orgId = await getOrganizationId();

      // Username conflict check (exclude self, org-scoped, case-insensitive)
      if (username) {
        const conflict = await query(
          `SELECT id FROM users
           WHERE LOWER(username) = LOWER($1) AND id != $2 AND organization_id = $3
             AND deleted_at IS NULL
           LIMIT 1`,
          [username.trim(), userId, orgId]
        );
        if (conflict.length > 0) {
          return NextResponse.json({ message: "Username already taken by another user." }, { status: 409 });
        }
      }

      // Email conflict check (exclude self, org-scoped, case-insensitive)
      if (email) {
        const conflict = await query(
          `SELECT id FROM users
           WHERE LOWER(email) = LOWER($1) AND id != $2 AND organization_id = $3
             AND deleted_at IS NULL
           LIMIT 1`,
          [email.trim(), userId, orgId]
        );
        if (conflict.length > 0) {
          return NextResponse.json({ message: "Email already in use by another user." }, { status: 409 });
        }
      }

      const setClauses: string[] = [];
      const values: any[] = [];
      let p = 1;

      if (name) { setClauses.push(`name = $${p++}`); values.push(name); }
      if (username) { setClauses.push(`username = $${p++}`); values.push(username.trim()); }
      if (email) { setClauses.push(`email = $${p++}`); values.push(email.trim().toLowerCase()); }
      if (role) {
        // Server-side enforcement: reject unapproved roles on edit
        if (!isApprovedRole(role)) {
          return NextResponse.json(
            { message: `Role "${role}" is not an approved role. Allowed roles: ${APPROVED_ROLES.join(", ")}.` },
            { status: 400 }
          );
        }
        setClauses.push(`role = $${p++}`); values.push(role);
      }

      if (setClauses.length === 0) {
        return NextResponse.json({ message: "No fields to update." }, { status: 400 });
      }

      // MT-05: userId comes from the request body, so the organization boundary is
      // part of the WHERE clause. Another organization's id matches 0 rows and the
      // handler below answers 404 — the same answer a nonexistent id gets, so this
      // cannot be used to probe which ids exist.

      // Read old name before overwriting so rename propagation has a baseline.
      let oldName: string | null = null;
      if (name) {
        const existing = await query<{ name: string }>(
          `SELECT name FROM users WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1`,
          [userId, orgId]
        );
        oldName = existing[0]?.name ?? null;
      }

      values.push(userId);
      values.push(orgId);
      const updated = await query(
        `UPDATE users SET ${setClauses.join(", ")} WHERE id = $${p} AND organization_id = $${p + 1} AND deleted_at IS NULL RETURNING *`,
        values
      );

      if (updated.length === 0) {
        return NextResponse.json({ message: "User not found." }, { status: 404 });
      }

      // Keep name-keyed lead ownership in sync with the new name.
      if (name && oldName && oldName.trim() !== name) {
        propagateUserRename(oldName, name).catch((e: any) =>
          console.error("[PUT /api/employees] propagateUserRename failed:", e?.message)
        );
      }

      const u = updated[0];
      // RETURNING * includes the password column, so the row is NOT spread into
      // the response. The plaintext exception is limited to the creation response
      // in POST; an edit must not hand back the stored password of an account the
      // Admin may not have set. Explicit allow-list rather than a delete, so a
      // column added later cannot leak by default.
      return NextResponse.json(
        {
          message: "Employee updated successfully.",
          user: {
            id: u.id,
            _id: String(u.id),
            name: u.name,
            username: u.username,
            email: u.email,
            role: u.role,
            isActive: u.is_active,
            organization_id: u.organization_id,
          },
        },
        { status: 200 }
      );
    }

    // ── SALES FORM EXCEPTION TOGGLE ──
    if (typeof body.salesFormException === "boolean") {
      const updated = await query(
        `UPDATE users SET sales_form_exception = $1 WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL RETURNING id`,
        [body.salesFormException, userId, await getOrganizationId()]
      );
      if (updated.length === 0) {
        return NextResponse.json({ message: "User not found." }, { status: 404 });
      }
      return NextResponse.json({ message: "Site visit report exception updated." }, { status: 200 });
    }

    // ── STATUS TOGGLE ──
    if (typeof body.isActive === "boolean") {
      const updated = await query(
        `UPDATE users SET is_active = $1 WHERE id = $2 AND organization_id = $3 AND deleted_at IS NULL RETURNING id`,
        [body.isActive, userId, await getOrganizationId()]
      );
      if (updated.length === 0) {
        return NextResponse.json({ message: "User not found." }, { status: 404 });
      }
      return NextResponse.json({ message: "Employee status updated successfully." }, { status: 200 });
    }

    return NextResponse.json({ message: "No valid update data provided." }, { status: 400 });

  } catch (error: any) {
    if (error?.code === "23505") {
      return NextResponse.json({ message: uniqueViolationMessage(error) }, { status: 409 });
    }
    console.error("PUT /api/employees error:", error);
    return NextResponse.json({ message: "Error updating employee." }, { status: 500 });
  }
}

// ── DELETE: Permanently remove an employee ────────────────────────────────────
export async function DELETE(req: Request) {
  try {
    const auth = await requireRole(["admin"]);
    if (!auth.isAuthorized) {
      return NextResponse.json({ message: auth.error }, { status: auth.status });
    }

    const { userId } = await req.json();

    if (!userId) {
      return NextResponse.json({ message: "User ID is required." }, { status: 400 });
    }

    const deleted = await query(
      // MT-05: deleting another organization's user must affect 0 rows.
      `DELETE FROM users WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL RETURNING id`,
      [userId, await getOrganizationId()]
    );

    if (deleted.length === 0) {
      return NextResponse.json({ message: "User not found." }, { status: 404 });
    }

    return NextResponse.json({ message: "User deleted successfully." }, { status: 200 });

  } catch (error: any) {
    if (error?.code === "23503") {
      return NextResponse.json(
        { message: "This employee has associated records (e.g. payroll, attendance, bookings) and cannot be permanently deleted. Deactivate the employee instead." },
        { status: 409 }
      );
    }
    console.error("DELETE /api/employees error:", error);
    return NextResponse.json({ message: "Error deleting employee." }, { status: 500 });
  }
}