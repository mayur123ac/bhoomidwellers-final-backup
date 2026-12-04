// @vitest-environment node
//
// Phase 0.1.5 — Session revocation validation tests.
//
// Source-code validation (readFileSync pattern) verifying that five endpoints
// correctly revoke sessions when deactivating, deleting, or changing roles/passwords.

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";

const EMPLOYEES_ROUTE = "src/app/api/settings/employees/route.ts";
const FORCE_LOGOUT_ROUTE = "src/app/api/attendance/force-logout/route.ts";
const PERMISSIONS_FILE = "src/lib/permissions.ts";
const SERVER_AUTH_FILE = "src/lib/serverAuth.ts";

function readSrc(path: string): string {
  return readFileSync(path, "utf8");
}

// ══════════════════════════════════════════════════════════════════════════════
// 1. Employee DELETE revocation
// ══════════════════════════════════════════════════════════════════════════════

describe("Employee DELETE revocation", () => {
  const src = readSrc(EMPLOYEES_ROUTE);

  it("imports invalidateRevocationCache from serverAuth", () => {
    expect(src).toMatch(/import\s*\{[^}]*invalidateRevocationCache[^}]*\}\s*from\s*["']@\/lib\/serverAuth["']/);
  });

  it("imports sessionRevocationNow from passwordReset", () => {
    expect(src).toMatch(/import\s*\{[^}]*sessionRevocationNow[^}]*\}\s*from\s*["']@\/lib\/passwordReset["']/);
  });

  it("DELETE handler sets sessions_revoked_at in its UPDATE query", () => {
    // Extract the DELETE handler (export async function DELETE ... to end)
    const deleteStart = src.indexOf("export async function DELETE");
    expect(deleteStart).toBeGreaterThan(-1);
    const deleteBody = src.slice(deleteStart);
    expect(deleteBody).toContain("sessions_revoked_at");
    // Verify it uses sessionRevocationNow() as the value
    expect(deleteBody).toContain("sessionRevocationNow()");
  });

  it("DELETE handler calls invalidateRevocationCache", () => {
    const deleteStart = src.indexOf("export async function DELETE");
    const deleteBody = src.slice(deleteStart);
    expect(deleteBody).toContain("invalidateRevocationCache");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 2. Employee setStatus deactivation revocation
// ══════════════════════════════════════════════════════════════════════════════

describe("Employee setStatus deactivation revocation", () => {
  const src = readSrc(EMPLOYEES_ROUTE);

  it("setStatus block sets sessions_revoked_at when deactivating", () => {
    // Find the setStatus action block
    const setStatusIdx = src.indexOf('action === "setStatus"');
    expect(setStatusIdx).toBeGreaterThan(-1);
    // Look at the code between setStatus and the next action block or end
    const setStatusBlock = src.slice(setStatusIdx, src.indexOf('action === "resendInvite"'));
    expect(setStatusBlock).toContain("sessions_revoked_at");
    expect(setStatusBlock).toContain("sessionRevocationNow()");
  });

  it("setStatus block calls invalidateRevocationCache", () => {
    const setStatusIdx = src.indexOf('action === "setStatus"');
    const setStatusBlock = src.slice(setStatusIdx, src.indexOf('action === "resendInvite"'));
    expect(setStatusBlock).toContain("invalidateRevocationCache");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 3. Employee bulkStatus deactivation revocation
// ══════════════════════════════════════════════════════════════════════════════

describe("Employee bulkStatus deactivation revocation", () => {
  const src = readSrc(EMPLOYEES_ROUTE);

  it("bulkStatus block sets sessions_revoked_at when deactivating", () => {
    const bulkIdx = src.indexOf('action === "bulkStatus"');
    expect(bulkIdx).toBeGreaterThan(-1);
    const bulkBlock = src.slice(bulkIdx, src.indexOf('action === "setStatus"'));
    expect(bulkBlock).toContain("sessions_revoked_at");
    expect(bulkBlock).toContain("sessionRevocationNow()");
  });

  it("bulkStatus block calls invalidateRevocationCache in a loop for each user", () => {
    const bulkIdx = src.indexOf('action === "bulkStatus"');
    const bulkBlock = src.slice(bulkIdx, src.indexOf('action === "setStatus"'));
    // Must loop over ids and call invalidateRevocationCache for each
    expect(bulkBlock).toMatch(/for\s*\(\s*const\s+\w+\s+of\s+ids\s*\)\s*invalidateRevocationCache/);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 4. Employee update — role and password change revocation
// ══════════════════════════════════════════════════════════════════════════════

describe("Employee update — role and password change revocation", () => {
  const src = readSrc(EMPLOYEES_ROUTE);

  it("reads the current role before the UPDATE (SELECT includes role)", () => {
    // The update block fetches existing row with role before performing the UPDATE
    // Find the update block: it starts after resendInvite ends, at "if (body.id)"
    const resendEnd = src.indexOf('action === "resendInvite"');
    const updateBlock = src.slice(resendEnd);
    // Must SELECT the old role before UPDATE
    expect(updateBlock).toMatch(/SELECT\s+[^;]*role[^;]*FROM\s+users\s+WHERE\s+id\s*=\s*\$1/);
  });

  it("detects role changes and sets sessions_revoked_at", () => {
    const resendEnd = src.indexOf('action === "resendInvite"');
    const updateBlock = src.slice(resendEnd);
    expect(updateBlock).toContain("roleChanged");
    expect(updateBlock).toContain("sessions_revoked_at");
    expect(updateBlock).toContain("sessionRevocationNow()");
  });

  it("sets password_changed_at when password changes", () => {
    const resendEnd = src.indexOf('action === "resendInvite"');
    const updateBlock = src.slice(resendEnd);
    expect(updateBlock).toContain("password_changed_at");
    expect(updateBlock).toContain("sessionRevocationNow()");
  });

  it("calls invalidateRevocationCache on role or password change", () => {
    const resendEnd = src.indexOf('action === "resendInvite"');
    const updateBlock = src.slice(resendEnd);
    // Must call invalidateRevocationCache when roleChanged OR passwordChanged
    expect(updateBlock).toContain("roleChanged || passwordChanged");
    expect(updateBlock).toContain("invalidateRevocationCache");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 5. Force-logout revocation
// ══════════════════════════════════════════════════════════════════════════════

describe("Force-logout revocation", () => {
  const src = readSrc(FORCE_LOGOUT_ROUTE);

  it("imports invalidateRevocationCache from serverAuth", () => {
    expect(src).toMatch(/import\s*\{[^}]*invalidateRevocationCache[^}]*\}\s*from\s*["']@\/lib\/serverAuth["']/);
  });

  it("imports sessionRevocationNow from passwordReset", () => {
    expect(src).toMatch(/import\s*\{[^}]*sessionRevocationNow[^}]*\}\s*from\s*["']@\/lib\/passwordReset["']/);
  });

  it("sets sessions_revoked_at on the users table", () => {
    expect(src).toMatch(/UPDATE\s+users\s+SET\s+sessions_revoked_at/);
  });

  it("calls invalidateRevocationCache", () => {
    expect(src).toContain("invalidateRevocationCache");
  });

  it("sessions_revoked_at stamp comes BEFORE the employee_sessions UPDATE", () => {
    const revocationIdx = src.indexOf("sessions_revoked_at");
    const employeeSessionsIdx = src.indexOf("UPDATE employee_sessions");
    expect(revocationIdx).toBeGreaterThan(-1);
    expect(employeeSessionsIdx).toBeGreaterThan(-1);
    expect(revocationIdx).toBeLessThan(employeeSessionsIdx);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 6. Permissions PUT is NOT a revocation gap
// ══════════════════════════════════════════════════════════════════════════════

describe("Permissions PUT is NOT a revocation gap", () => {
  it("getPermissions does a fresh DB query (contains SELECT)", () => {
    const src = readSrc(PERMISSIONS_FILE);
    // Find the getPermissions function and verify it contains a SELECT
    const fnIdx = src.indexOf("async function getPermissions");
    expect(fnIdx).toBeGreaterThan(-1);
    const fnBody = src.slice(fnIdx, src.indexOf("async function hasPermission"));
    expect(fnBody).toContain("SELECT");
    expect(fnBody).toContain("query");
  });

  it("permissions are NOT stored in the session cookie (SessionUser has no permissions field)", () => {
    const src = readSrc(SERVER_AUTH_FILE);
    // Extract the SessionUser interface
    const ifaceStart = src.indexOf("export interface SessionUser");
    expect(ifaceStart).toBeGreaterThan(-1);
    // Find the closing brace of the interface
    const ifaceEnd = src.indexOf("}", ifaceStart);
    const ifaceBody = src.slice(ifaceStart, ifaceEnd + 1);
    // Must NOT contain any permissions-related field
    expect(ifaceBody).not.toContain("permissions");
    expect(ifaceBody).not.toContain("can_change_password");
  });
});
