// GET /api/auth/organizations — public list of active organizations
//
// Pre-login endpoint: returns id, name, slug for every active organization.
// No authentication required (this powers the org-selection dropdown on the
// login screen). No sensitive data is exposed.
//
// ── Organization enumeration ───────────────────────────────────────────────
// This endpoint intentionally exposes organization names and slugs publicly.
// This is a product decision: users need to identify their organization
// before they can authenticate. The trade-off is that an unauthenticated
// caller can discover which organizations exist on the platform. This is
// acceptable because:
//   1. Organization names are not secret (they are real-estate companies).
//   2. No employee, user, or configuration data is exposed.
//   3. Rate limiting constrains enumeration speed.
//   4. The list alone grants no access — authentication still requires
//      valid credentials scoped to a specific organization.
//
// ── Rate limiting ──────────────────────────────────────────────────────────
// The in-memory rate limiter is per-process. On Vercel (serverless), each
// invocation may run in a different isolate, so the effective limit is
// per-instance, not global. This is a known limitation accepted for pre-login
// endpoints where the stakes are low (no authentication, no mutation). For
// higher-stakes paths (login), the advisory-lock rate limiter in
// loginSecurity.ts uses PostgreSQL and is consistent across instances.

import { NextRequest, NextResponse } from "next/server";
import { query, isDbError } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * In-memory rate limiter — same pattern as the org/select endpoint.
 * More generous here because one page-load = one GET.
 */
const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30; // 30/min per IP
const ipBuckets = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - WINDOW_MS;

  let timestamps = ipBuckets.get(ip);
  if (!timestamps) {
    timestamps = [];
    ipBuckets.set(ip, timestamps);
  }

  const pruned = timestamps.filter(t => t > cutoff);
  ipBuckets.set(ip, pruned);

  if (pruned.length >= MAX_REQUESTS) return true;

  pruned.push(now);
  return false;
}

// Periodic cleanup (every 5 min)
if (typeof globalThis !== "undefined") {
  const KEY = "__orgListCleanupInterval";
  if (!(globalThis as any)[KEY]) {
    (globalThis as any)[KEY] = setInterval(() => {
      const cutoff = Date.now() - WINDOW_MS;
      for (const [ip, ts] of ipBuckets) {
        const live = ts.filter(t => t > cutoff);
        if (live.length === 0) ipBuckets.delete(ip);
        else ipBuckets.set(ip, live);
      }
    }, 300_000);
  }
}

export async function GET(req: NextRequest) {
  const forwarded = req.headers.get("x-forwarded-for");
  const ip = forwarded?.split(",")[0]?.trim() || "unknown";

  if (isRateLimited(ip)) {
    return NextResponse.json(
      { success: false, message: "Too many requests. Please try again later." },
      { status: 429 }
    );
  }

  try {
    // status is NOT NULL DEFAULT 'active' with CHECK (status IN ('active',
    // 'suspended', 'archived')). No COALESCE needed — the schema guarantees
    // the column is never NULL or empty.
    const rows = await query<{ id: string; name: string; slug: string }>(
      `SELECT id, name, slug
         FROM organizations
        WHERE status = 'active'
        ORDER BY name ASC`
    );

    return NextResponse.json({ success: true, organizations: rows });
  } catch (err: any) {
    console.error("[GET /api/auth/organizations]", err?.message ?? err);
    if (isDbError(err)) {
      return NextResponse.json(
        { success: false, message: "Service temporarily unavailable. Please try again." },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { success: false, message: "Could not load organizations." },
      { status: 500 }
    );
  }
}
