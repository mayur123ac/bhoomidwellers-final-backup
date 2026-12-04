// api/platform/password-audit/route.ts — password format audit and batch rehash.
//
// GET  → counts of plaintext, scrypt-hashed, null, and unknown password formats.
//        Never returns actual password values or hashes.
//
// POST → batch rehashes plaintext passwords in bounded pages (default 50 rows)
//        to stay within Vercel's execution limits. Each plaintext value is hashed
//        with the canonical scrypt parameters and written back atomically per row
//        via CAS (WHERE password = $3). Retry-safe: re-running processes only
//        rows still classified as plaintext.
//
// Super-admin only (requireSuperAdmin gate).
// No schema migration required.

import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireSuperAdmin } from "@/lib/superAdmin";
import { hashPassword, isHashed } from "@/lib/passwords";

export const dynamic = "force-dynamic";

// Upper bound on rows processed per POST to stay within Vercel's execution
// budget (~10s for Hobby, ~60s for Pro). scrypt at N=65536 costs ~100ms per
// hash, so 50 rows ≈ 5 seconds of CPU. Callers can override with ?batch=N
// capped at this ceiling.
const MAX_BATCH_SIZE = 100;
const DEFAULT_BATCH_SIZE = 50;

function classifyFormat(pw: string | null): "null" | "scrypt" | "plaintext" | "unknown" {
  if (pw == null || pw === "") return "null";
  if (pw.startsWith("scrypt$") && pw.split("$").length === 6) return "scrypt";
  // The old accept-invite format was salt:hash (32hex:128hex)
  if (/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(pw)) return "unknown";
  // Everything else is plaintext
  return "plaintext";
}

// GET — audit password format counts (no values exposed)
export async function GET() {
  const gate = await requireSuperAdmin();
  if (!gate.ok) return gate.response;

  try {
    // Count by classification server-side. Only id+password are fetched,
    // and password never leaves this function scope.
    const rows = await query<{ password: string | null }>(
      `SELECT password FROM users WHERE deleted_at IS NULL ORDER BY id`
    );

    const counts = { total: 0, scrypt: 0, plaintext: 0, null: 0, unknown: 0 };
    for (const row of rows) {
      counts.total++;
      counts[classifyFormat(row.password)]++;
    }

    // No password values in the response — only aggregate counts.
    return NextResponse.json({ success: true, data: counts });
  } catch (err: any) {
    console.error("[GET /api/platform/password-audit] audit failed");
    return NextResponse.json(
      { success: false, message: "Could not audit password formats." },
      { status: 500 },
    );
  }
}

// POST — batch rehash plaintext passwords (bounded, retry-safe)
export async function POST(req: NextRequest) {
  const gate = await requireSuperAdmin();
  if (!gate.ok) return gate.response;

  // Parse batch size from query string, capped at MAX_BATCH_SIZE.
  const rawBatch = req.nextUrl.searchParams.get("batch");
  let batchSize = DEFAULT_BATCH_SIZE;
  if (rawBatch) {
    const parsed = parseInt(rawBatch, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      batchSize = Math.min(parsed, MAX_BATCH_SIZE);
    }
  }

  try {
    // Select only rows that COULD be plaintext. The classification runs
    // server-side, so we fetch all non-scrypt, non-null passwords. The LIMIT
    // bounds the work to stay within Vercel execution limits.
    const rows = await query<{ id: number; password: string | null }>(
      `SELECT id, password FROM users
        WHERE deleted_at IS NULL
          AND password IS NOT NULL
          AND password != ''
          AND NOT password LIKE 'scrypt$%'
        ORDER BY id
        LIMIT $1`,
      [batchSize]
    );

    let rehashed = 0;
    let skipped = 0;
    let failed = 0;
    // Collect only user IDs for failed rows — never password values or hashes.
    const failedIds: number[] = [];

    for (const row of rows) {
      const fmt = classifyFormat(row.password);
      if (fmt !== "plaintext") {
        // unknown or null format — skip, do not attempt to rehash
        skipped++;
        continue;
      }

      try {
        const hashed = await hashPassword(row.password!);
        // Atomic CAS: only update if the password hasn't changed since we read it.
        // This protects against a concurrent login rehash or password change.
        const result = await query<{ id: number }>(
          `UPDATE users SET password = $1, updated_at = now()
            WHERE id = $2 AND password = $3 RETURNING id`,
          [hashed, row.id, row.password]
        );
        if (result.length > 0) {
          rehashed++;
        } else {
          // Password changed between SELECT and UPDATE — concurrent rehash won.
          skipped++;
        }
      } catch {
        failed++;
        failedIds.push(row.id);
      }
    }

    // Verify: re-count after this batch.
    const verifyRows = await query<{ password: string | null }>(
      `SELECT password FROM users WHERE deleted_at IS NULL`
    );
    const afterCounts = { total: 0, scrypt: 0, plaintext: 0, null: 0, unknown: 0 };
    for (const row of verifyRows) {
      afterCounts.total++;
      afterCounts[classifyFormat(row.password)]++;
    }

    // hasMore indicates whether another POST is needed to finish.
    const hasMore = afterCounts.plaintext > 0;

    return NextResponse.json({
      success: true,
      batch: { size: batchSize, rehashed, skipped, failed, failedIds: failedIds.slice(0, 20) },
      verification: afterCounts,
      hasMore,
    });
  } catch (err: any) {
    console.error("[POST /api/platform/password-audit] batch rehash failed");
    return NextResponse.json(
      { success: false, message: "Could not complete the batch rehash." },
      { status: 500 },
    );
  }
}
