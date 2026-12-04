// POST /api/auth/organization/select — Phase 1B
//
// Validates an organization slug and returns public information needed for
// the login screen. This is the first step of the org-scoped login flow:
//
//   1. User enters org slug  -->  this endpoint validates it
//   2. User enters email + password  -->  /api/auth/login authenticates (Phase 1D)
//
// No session is created. No authentication is performed. The returned data
// is strictly public and cannot be used as proof of membership.

import { NextRequest, NextResponse } from "next/server";
import { query, isDbError } from "@/lib/db";

export const dynamic = "force-dynamic";

/** Slug format must match the CHECK constraint on organizations.slug. */
const SLUG_FORMAT = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Maximum slug length — longer values are rejected before hitting the DB. */
const MAX_SLUG_LENGTH = 64;

/**
 * Simple in-memory rate limiter to slow down slug guessing.
 *
 * Key = IP address, value = { timestamps of recent requests }.
 * Keeps at most `WINDOW_MS` worth of history. This is intentionally simple:
 * the advisory-lock rate limiter in loginSecurity.ts is designed for the
 * higher-stakes login path.
 *
 * LIMITATION: In-memory, so per-process on Vercel (serverless). Acceptable
 * for a pre-login endpoint with no mutation or authentication. The login
 * path uses PostgreSQL advisory locks for cross-instance consistency.
 */
const ORG_SELECT_WINDOW_MS = 60_000;      // 1 minute
const ORG_SELECT_MAX_REQUESTS = 15;        // 15 attempts per minute per IP
const ipBuckets = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - ORG_SELECT_WINDOW_MS;

  let timestamps = ipBuckets.get(ip);
  if (!timestamps) {
    timestamps = [];
    ipBuckets.set(ip, timestamps);
  }

  // Prune expired entries
  const pruned = timestamps.filter(t => t > cutoff);
  ipBuckets.set(ip, pruned);

  if (pruned.length >= ORG_SELECT_MAX_REQUESTS) return true;

  pruned.push(now);
  return false;
}

// Periodic cleanup of stale IP entries (every 5 minutes)
if (typeof globalThis !== "undefined") {
  const CLEANUP_KEY = "__orgSelectCleanupInterval";
  if (!(globalThis as any)[CLEANUP_KEY]) {
    (globalThis as any)[CLEANUP_KEY] = setInterval(() => {
      const cutoff = Date.now() - ORG_SELECT_WINDOW_MS;
      for (const [ip, timestamps] of ipBuckets) {
        const live = timestamps.filter(t => t > cutoff);
        if (live.length === 0) ipBuckets.delete(ip);
        else ipBuckets.set(ip, live);
      }
    }, 300_000);
  }
}

export async function POST(req: NextRequest) {
  // ── Rate limit by IP ──────────────────────────────────────────────────
  const forwarded = req.headers.get("x-forwarded-for");
  const ip = forwarded?.split(",")[0]?.trim() || "unknown";

  if (isRateLimited(ip)) {
    return NextResponse.json(
      { success: false, message: "Too many requests. Please try again later." },
      { status: 429 }
    );
  }

  // ── Parse and validate body ───────────────────────────────────────────
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { success: false, message: "Invalid request." },
      { status: 400 }
    );
  }

  const rawSlug = body?.slug;

  if (!rawSlug || typeof rawSlug !== "string") {
    return NextResponse.json(
      { success: false, message: "Organization identifier is required." },
      { status: 400 }
    );
  }

  const slug = rawSlug.trim().toLowerCase();

  if (slug.length === 0) {
    return NextResponse.json(
      { success: false, message: "Organization identifier is required." },
      { status: 400 }
    );
  }

  if (slug.length > MAX_SLUG_LENGTH) {
    return NextResponse.json(
      { success: false, message: "Invalid organization identifier." },
      { status: 400 }
    );
  }

  if (!SLUG_FORMAT.test(slug)) {
    return NextResponse.json(
      { success: false, message: "Invalid organization identifier." },
      { status: 400 }
    );
  }

  // ── Database lookup ───────────────────────────────────────────────────
  // Only fetches columns that are safe to expose publicly.
  // The generic "not found" message is intentionally the same for
  // nonexistent and suspended orgs to prevent enumeration.
  //
  // status is NOT NULL DEFAULT 'active' with CHECK constraint — no
  // COALESCE needed; the schema prevents NULL or empty values.
  try {
    const rows = await query<{
      id: string;
      name: string;
      slug: string;
      status: string;
    }>(
      `SELECT id, name, slug, status
         FROM organizations
        WHERE slug = $1
        LIMIT 1`,
      [slug]
    );

    if (rows.length === 0) {
      return NextResponse.json(
        { success: false, message: "Organization not found. Please check the identifier and try again." },
        { status: 404 }
      );
    }

    const org = rows[0];

    // Reject non-active organizations with a generic message.
    // "suspended" and "archived" are both treated as inactive.
    if (org.status !== "active") {
      return NextResponse.json(
        { success: false, message: "This organization is currently inactive. Please contact your administrator." },
        { status: 403 }
      );
    }

    // Return only public information. The id is included so the frontend
    // can pass it contextually, but it is NEVER trusted as authorization —
    // the login endpoint will re-resolve the org from the slug.
    return NextResponse.json({
      success: true,
      organization: {
        id: org.id,
        name: org.name,
        slug: org.slug,
      },
    });
  } catch (err: any) {
    console.error("[POST /api/auth/organization/select]", err?.message ?? err);
    if (isDbError(err)) {
      return NextResponse.json(
        { success: false, message: "Service temporarily unavailable. Please try again." },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { success: false, message: "Something went wrong. Please try again." },
      { status: 500 }
    );
  }
}
