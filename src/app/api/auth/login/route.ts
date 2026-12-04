// src/app/api/auth/login/route.ts
//
// Phase 1D: Organization-scoped authentication.
//
// Flow:
//   1. Frontend sends { identifier, password, organizationSlug, latitude, longitude }
//   2. If organizationSlug is provided:
//      a. Resolve org by slug → get authoritative UUID
//      b. Verify org is active
//      c. Path A: scope user lookup to that organization
//      d. If Path A fails → Path B fallback (super-admin by identifier)
//      e. If Path B fails → Path O (org-admin master-password impersonation)
//      f. If Path O fails → Path M fallback (platform SA impersonation)
//   3. If organizationSlug is absent:
//      a. Path B only: query platform super-admin (organization_id IS NULL + role)
//      b. Normal employees are structurally excluded — they never match
//   4. Verify password, issue session
//
// Path O (organization-admin master-password impersonation):
//   When an org-scoped employee is found (Path A) but their password doesn't
//   match, AND Path B did not match, the entered password is verified against
//   active Organization Admin account(s) in the SAME organization. If it
//   matches, the session is issued for the EMPLOYEE — not the admin. Strictly
//   same-org: an admin in org X cannot impersonate an employee in org Y.
//
// Path M (platform super-admin master-password impersonation):
//   Same as Path O but checks the platform super-admin (organization_id IS NULL).
//   Only fires if Path O also missed. This is the platform-level override.
//
// Both Path O and Path M are tracked on employee_sessions.impersonated_by
// and in audit_logs.
//
// RUN THIS SQL ONCE BEFORE DEPLOYING (the session INSERT below uses the column):
//
//   ALTER TABLE employee_sessions ADD COLUMN IF NOT EXISTS impersonated_by TEXT;
//
// If lib/sessionCookie.ts types its payload strictly, add `impersonatedBy?: string`.

import { NextResponse } from "next/server";
import { query, isDbError } from "@/lib/db";
import { signSession } from "@/lib/sessionCookie";
import { verifyPassword, needsRehash, hashPassword } from "@/lib/passwords";
import { writeAuditLog } from "@/lib/auditLog";
import { handleFailedLogin, notifyLogin } from "@/lib/loginNotification";
import { clearFailedLogins, checkLoginRateLimit } from "@/lib/loginSecurity";
import { avatarSrc } from "@/lib/settingsUser";
import { enrichSessionLocation } from "@/lib/reverseGeocode";
import { describeDevice } from "@/lib/emailRouting";
import { broadcastToOrg } from "@/lib/supabase/broadcast";

/** Slug format — must match the CHECK on organizations.slug. */
const SLUG_FORMAT = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { identifier, password, latitude, longitude, accuracy, organizationSlug } = body;

    // Accuracy is optional enrichment — not validated as strictly as coordinates.
    // A non-finite or negative value is silently discarded rather than blocking login.
    const gpsAccuracy: number | null =
      typeof accuracy === "number" && Number.isFinite(accuracy) && accuracy >= 0
        ? accuracy
        : null;

    if (!identifier || !password) {
      return NextResponse.json(
        { message: "Please provide both a username/email and password." },
        { status: 400 },
      );
    }

    // ── Location is mandatory ──────────────────────────────────────────────
    // Rejected BEFORE credentials are checked, so an unauthenticated caller
    // learns nothing about which accounts exist. Validation is server-side.
    if (
      latitude == null ||
      longitude == null ||
      typeof latitude !== "number" ||
      typeof longitude !== "number" ||
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return NextResponse.json(
        { message: "Location access is required to log in. Please enable location permission and try again." },
        { status: 400 },
      );
    }

    const cleanIdentifier = identifier.trim();

    // ── Organization resolution ──────────────────────────────────────────
    // When organizationSlug is provided, resolve it server-side. The UUID
    // is NEVER accepted from the client — it comes from the database.
    let resolvedOrgId: string | null = null;
    let resolvedOrgSlug: string | null = null;
    let resolvedOrgName: string | null = null;

    if (organizationSlug && typeof organizationSlug === "string") {
      const slug = organizationSlug.trim().toLowerCase();

      if (slug.length === 0 || slug.length > 64 || !SLUG_FORMAT.test(slug)) {
        return NextResponse.json(
          { message: "Invalid organization." },
          { status: 400 },
        );
      }

      const orgRows = await query<{ id: string; status: string; name: string }>(
        `SELECT id, status, name FROM organizations WHERE slug = $1 LIMIT 1`,
        [slug],
      );

      if (orgRows.length === 0) {
        return NextResponse.json(
          { message: "Invalid credentials." },
          { status: 401 },
        );
      }

      if (orgRows[0].status !== "active") {
        return NextResponse.json(
          { message: "This organization's access has been suspended. Please contact your administrator." },
          { status: 403 },
        );
      }

      resolvedOrgId = orgRows[0].id;
      resolvedOrgSlug = slug;
      resolvedOrgName = orgRows[0].name;
    }

    // ── Rate limit check ────────────────────────────────────────────────
    // The identifier key is org-scoped when an org is selected. This
    // means the same email at two different orgs has independent rate limits.
    // IP-based protection stays org-agnostic (infrastructure-level).
    const ip = req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for") || "Unknown";
    const rateLimitKey = resolvedOrgSlug
      ? `${resolvedOrgSlug}/${cleanIdentifier}`
      : cleanIdentifier;
    const rateLimit = await checkLoginRateLimit(rateLimitKey, ip);
    if (rateLimit) {
      return NextResponse.json(
        { message: `Too many failed attempts. Please try again in ${Math.ceil(rateLimit.retryAfterSeconds / 60)} minute(s).` },
        { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } },
      );
    }

    // When an org slug is provided, also check the plain-identifier bucket.
    // Super-admin attempts must share a single rate-limit bucket regardless
    // of which org slug was selected. Without this, an attacker could try N
    // passwords per org and bypass the per-identifier limit.
    if (resolvedOrgSlug) {
      const saRateLimit = await checkLoginRateLimit(cleanIdentifier, ip);
      if (saRateLimit) {
        return NextResponse.json(
          { message: `Too many failed attempts. Please try again in ${Math.ceil(saRateLimit.retryAfterSeconds / 60)} minute(s).` },
          { status: 429, headers: { "Retry-After": String(saRateLimit.retryAfterSeconds) } },
        );
      }
    }

    // Request context — needed by both failure and success paths below.
    const userAgent = req.headers.get("user-agent") || "Unknown Device";
    const forwardedHost = req.headers.get("x-forwarded-host") || req.headers.get("host");
    const forwardedProto = req.headers.get("x-forwarded-proto") || "http";
    const origin = forwardedHost
      ? `${forwardedProto}://${forwardedHost}`
      : new URL(req.url).origin;

    // ── Authentication ────────────────────────────────────────────────────
    // Path A (org-scoped employee) is attempted first when an org slug is
    // provided. Path B (super-admin only, organization_id IS NULL + role)
    // is attempted as a fallback whenever Path A does not produce an
    // authenticated user. When no org slug is provided, only Path B runs.
    //
    // This allows a super-admin to log in after selecting any active org
    // from the dropdown, while still giving priority to the org-scoped
    // employee if one exists with the same identifier.
    let authenticatedUser: any = null;
    let impersonatedBy: number | null = null;
    let impersonationSource: "org-admin" | "platform-sa" | null = null;
    // Remembered so Path O / Path M can impersonate the employee after Path B misses.
    let pathACandidate: any = null;

    // ── Path A: Organization-scoped employee lookup ──────────────────────
    if (resolvedOrgId) {
      const pathARows = await query(
        `SELECT u.*
           FROM users u
           LEFT JOIN notification_preferences np ON np.user_id = u.id
          WHERE u.organization_id = $2
            AND u.deleted_at IS NULL
            AND (
              LOWER(u.email) = LOWER($1)
              OR LOWER(u.name) = LOWER($1)
              OR (np.alternative_email_verified = true
                  AND LOWER(np.alternative_email) = LOWER($1))
            )
          LIMIT 1`,
        [cleanIdentifier, resolvedOrgId],
      );

      if (pathARows.length > 0) {
        const candidate = pathARows[0];

        if (candidate.is_active !== false) {
          const passwordOk = await verifyPassword(password, candidate.password);

          if (passwordOk) {
            // Opportunistic rehash (fire-and-forget).
            if (needsRehash(candidate.password)) {
              void (async () => {
                try {
                  const hashed = await hashPassword(password);
                  await query(
                    `UPDATE users SET password = $1 WHERE id = $2 AND password = $3`,
                    [hashed, candidate.id, candidate.password],
                  );
                } catch (err) {
                  console.error("[login] opportunistic rehash failed:", err instanceof Error ? err.message : String(err));
                }
              })();
            }
            authenticatedUser = candidate;
          } else {
            // Path A password failed — log before attempting Path B / M fallback.
            pathACandidate = candidate;
            void handleFailedLogin({
              userId: candidate.id,
              name: candidate.name,
              role: candidate.role,
              accountEmail: candidate.email,
              identifier: cleanIdentifier,
              ip,
              userAgent,
              origin,
            });
            await writeAuditLog({
              userId: candidate.id,
              actorName: candidate.name,
              action: "login.failed",
              entityType: "user",
              entityId: candidate.id,
              newValue: { reason: "incorrect password", identifier: cleanIdentifier },
              ipAddress: ip,
              userAgent,
            });
          }
        }
        // If is_active === false, silently fall through to Path B.
      }
    }

    // ── Path B: Super-admin lookup (fallback) ────────────────────────────
    // Attempted whenever Path A did not produce an authenticated user.
    // The SQL enforces: organization_id IS NULL, deleted_at IS NULL, AND
    // role normalizes to "super admin". Only the platform super-admin can
    // be returned — never a tenant employee.
    if (!authenticatedUser) {
      const pathBRows = await query(
        `SELECT u.*
           FROM users u
           LEFT JOIN notification_preferences np ON np.user_id = u.id
          WHERE u.organization_id IS NULL
            AND u.deleted_at IS NULL
            AND LOWER(BTRIM(REPLACE(u.role, '_', ' '))) = 'super admin'
            AND (
              LOWER(u.email) = LOWER($1)
              OR LOWER(u.name) = LOWER($1)
              OR (np.alternative_email_verified = true
                  AND LOWER(np.alternative_email) = LOWER($1))
            )
          LIMIT 1`,
        [cleanIdentifier],
      );

      if (pathBRows.length > 0) {
        const candidate = pathBRows[0];

        if (candidate.is_active !== false) {
          const passwordOk = await verifyPassword(password, candidate.password);

          if (passwordOk) {
            if (needsRehash(candidate.password)) {
              void (async () => {
                try {
                  const hashed = await hashPassword(password);
                  await query(
                    `UPDATE users SET password = $1 WHERE id = $2 AND password = $3`,
                    [hashed, candidate.id, candidate.password],
                  );
                } catch (err) {
                  console.error("[login] opportunistic rehash failed:", err instanceof Error ? err.message : String(err));
                }
              })();
            }
            authenticatedUser = candidate;
          }
        }
      }
    }

    // ── Path O: Organization-admin master-password impersonation ─────────
    // Reached when: Path A found an active employee whose own password did
    // not match, AND Path B did not match. Verifies the entered password
    // against active Organization Admin(s) in the SAME organization.
    //
    // Strictly same-org: the admin query is scoped to pathACandidate's
    // organization_id. The target employee is excluded (their password
    // already failed in Path A — no point re-checking the same hash).
    // Multiple admins are supported: the loop stops on the first match.
    if (!authenticatedUser && pathACandidate) {
      const orgAdminRows = await query<{ id: number; password: string }>(
        `SELECT u.id, u.password
           FROM users u
          WHERE u.organization_id = $1
            AND u.deleted_at IS NULL
            AND LOWER(BTRIM(REPLACE(u.role, '_', ' '))) = 'admin'
            AND u.is_active != false
            AND u.id != $2`,
        [pathACandidate.organization_id, pathACandidate.id],
      );

      for (const admin of orgAdminRows) {
        const adminPasswordOk = await verifyPassword(password, admin.password);
        if (adminPasswordOk) {
          authenticatedUser = pathACandidate;
          impersonatedBy = admin.id;
          impersonationSource = "org-admin";
          break;
        }
      }
    }

    // ── Path M: Platform super-admin master-password impersonation ───────
    // Last resort. Reached only when Path A, Path B, AND Path O all failed.
    // Verifies the entered password against the platform super-admin's
    // stored hash. If it matches, the session is issued for the EMPLOYEE.
    //
    // Priority: employee's own password (A) > SA's own login (B) >
    //           org-admin impersonation (O) > platform SA impersonation (M).
    if (!authenticatedUser && pathACandidate) {
      const saRows = await query<{ id: number; password: string }>(
        `SELECT u.id, u.password
           FROM users u
          WHERE u.organization_id IS NULL
            AND u.deleted_at IS NULL
            AND LOWER(BTRIM(REPLACE(u.role, '_', ' '))) = 'super admin'
            AND u.is_active != false
          LIMIT 1`,
        [],
      );

      if (saRows.length > 0) {
        const saPasswordOk = await verifyPassword(password, saRows[0].password);
        if (saPasswordOk) {
          authenticatedUser = pathACandidate;
          impersonatedBy = saRows[0].id;
          impersonationSource = "platform-sa";
        }
      }
    }

    if (!authenticatedUser) {
      return NextResponse.json(
        { message: "Invalid credentials." },
        { status: 401 },
      );
    }

    const user = authenticatedUser;

    // ── Organization status (belt + suspenders) ────────────────────────────
    // For org-scoped logins, the org was already verified active above.
    // This defense-in-depth check catches the edge case where the user row
    // references an org different from the one resolved from the slug.
    // Path B now returns only organization_id IS NULL users, so this block
    // only fires for Path A.
    if (user.organization_id && resolvedOrgId && user.organization_id !== resolvedOrgId) {
      console.error("[login] org mismatch: resolved", resolvedOrgId, "but user has", user.organization_id);
      return NextResponse.json(
        { message: "Invalid credentials." },
        { status: 401 },
      );
    }

    const userData = {
      _id: String(user.id),
      name: user.name,
      email: user.email,
      role: user.role,
      isActive: user.is_active,
      // MT-05: tenant claim, taken from the authenticated row, never the client.
      org: (user.organization_id as string | null) ?? undefined,
    };

    // Short device label stored on employee_sessions (kept as-is; the
    // Attendance Tracker and Active Sessions screens display these strings).
    let device_info = userAgent;
    if (userAgent.includes("Windows")) device_info = "Windows PC";
    else if (userAgent.includes("Mac OS")) device_info = "Mac";
    else if (userAgent.includes("Android")) device_info = "Android Device";
    else if (userAgent.includes("iPhone") || userAgent.includes("iPad")) device_info = "iOS Device";
    else if (userAgent.includes("Linux")) device_info = "Linux PC";

    if (userAgent.includes("Chrome") && !userAgent.includes("Edge") && !userAgent.includes("OPR")) device_info += " / Chrome";
    else if (userAgent.includes("Safari") && !userAgent.includes("Chrome")) device_info += " / Safari";
    else if (userAgent.includes("Firefox")) device_info += " / Firefox";
    else if (userAgent.includes("Edge")) device_info += " / Edge";

    const parsedDevice = describeDevice(userAgent);

    const now = new Date();
    const sessionRes = await query(
      `INSERT INTO employee_sessions (user_id, session_start, last_heartbeat, ip_address, device_info, is_active, organization_id, login_latitude, login_longitude, login_location_accuracy, login_device_name, login_device_type, login_os, login_browser)
       SELECT $1, $2, $3, $4, $5, true, u.organization_id, $6, $7, $8, $9, $10, $11, $12 FROM users u WHERE u.id = $1 RETURNING id`,
      [
        user.id,
        now,
        now,
        ip,
        device_info,
        latitude,
        longitude,
        gpsAccuracy,
        parsedDevice.deviceName,
        parsedDevice.deviceType,
        parsedDevice.osWithVersion,
        parsedDevice.browser,
      ],
    );
    const loginSessionId = sessionRes[0].id;

    // Stamp impersonation on the session record (fire-and-forget so a missing
    // column before the migration is applied does not break login).
    if (impersonatedBy) {
      void (async () => {
        try {
          await query(
            `UPDATE employee_sessions SET impersonated_by = $1 WHERE id = $2`,
            [String(impersonatedBy), loginSessionId],
          );
        } catch (err) {
          console.error("[login] could not stamp impersonated_by:", err instanceof Error ? err.message : String(err));
        }
      })();
    }

    // Fire-and-forget reverse geocode; a Nominatim outage must never block sign-in.
    void enrichSessionLocation(loginSessionId, latitude, longitude, gpsAccuracy);

    if (user.organization_id) {
      void broadcastToOrg(
        user.organization_id as string,
        "activity.attendance_sync",
        { type: "ATTENDANCE_SYNC", userId: user.id },
      );
    }

    try {
      await query(
        `UPDATE users
            SET last_login_at = $1,
                first_login_at = COALESCE(first_login_at, $1)
          WHERE id = $2`,
        [now, user.id],
      );
    } catch (err) {
      console.error(
        "[login] could not stamp last_login_at:",
        err instanceof Error ? err.message : String(err),
      );
    }

    await writeAuditLog({
      userId: user.id,
      actorName: user.name,
      action: impersonatedBy ? "login.impersonated" : "login",
      entityType: "user",
      entityId: user.id,
      newValue: impersonatedBy
        ? {
            latitude,
            longitude,
            impersonatedBy,
            note: impersonationSource === "org-admin"
              ? "org-admin master password"
              : "super-admin master password",
          }
        : { latitude, longitude },
      ipAddress: ip,
      userAgent,
    });

    // Super-admin rate-limit bucket is the plain identifier (org-agnostic).
    // Employee rate-limit bucket is the org-scoped key.
    // Impersonation clears the employee's org-scoped key (the failed attempt
    // was counted against it, and the login ultimately succeeded).
    const effectiveRateLimitKey = user.organization_id ? rateLimitKey : cleanIdentifier;
    void clearFailedLogins(effectiveRateLimitKey);

    void notifyLogin({
      userId: user.id,
      name: user.name,
      role: user.role,
      accountEmail: user.email,
      identifierUsed: cleanIdentifier,
      ip,
      userAgent,
      sessionId: loginSessionId,
      status: "Successful",
      origin,
      latitude,
      longitude,
      accuracy: gpsAccuracy,
    });

    // Refuse to issue a session when no secret is configured.
    const sessionValue = await signSession(userData);
    if (!sessionValue) {
      console.error("[login] SESSION_SECRET is not configured — refusing to issue a session.");
      return NextResponse.json(
        { message: "Sign-in is unavailable: the server is missing its session secret." },
        { status: 503 },
      );
    }

    const response = NextResponse.json(
      {
        message: "Login successful.",
        // MT-06 (CRITICAL): the password is NOT returned, in any form.
        user: userData,
        // Durable theme preference, sibling of `user` (not signed into the cookie).
        theme: user.theme_preference ?? null,
        // Profile picture as one ready-to-use URL (R2 vs local resolved server-side).
        avatarUrl: avatarSrc({
          avatar_key: user.avatar_key ?? null,
          avatar_url: user.avatar_url ?? null,
        }),
        // Onboarding state: false means the user should see the walkthrough.
        onboardingCompleted: user.onboarding_completed_at != null,
        organizationName: resolvedOrgName ?? null,
      },
      { status: 200 },
    );

    // HttpOnly session cookie (valid for 7 days)
    response.cookies.set({
      name: "crm_session",
      value: sessionValue,
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });

    return response;
  } catch (error) {
    console.error("Login error:", error);
    if (isDbError(error)) {
      return NextResponse.json(
        { message: "Service temporarily unavailable. Please try again." },
        { status: 503 },
      );
    }
    return NextResponse.json({ message: "Login failed. Something went wrong." }, { status: 500 });
  }
}
