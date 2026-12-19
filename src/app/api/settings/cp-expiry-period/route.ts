// api/settings/cp-expiry-period/route.ts
//
// Org-configurable "how many days without a new lead before a Channel Partner
// expires". Every call site that used to hardcode 60 days now reads this
// value instead (see migration 2026-12-19_cp_expiry_days_setting.sql).
import { NextRequest, NextResponse } from "next/server";
import { requireRoles, requireSession } from "@/lib/serverAuth";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";

export const CP_EXPIRY_DEFAULT_DAYS = 60;
const MIN_DAYS = 7;
const MAX_DAYS = 365;

// GET /api/settings/cp-expiry-period
// Readable by any signed-in role: the configured period drives the expiry
// timeline shown to Sourcing Managers, Sales Managers and Site Heads too, not
// just Admin — only changing it (POST, below) is admin-gated.
export async function GET() {
  const gate = await requireSession();
  if (!gate.ok) return gate.response;

  const orgId = gate.session.org;
  try {
    if (orgId) {
      const rows = await query<{ cp_expiry_days: number }>(
        `SELECT cp_expiry_days FROM organization_settings WHERE organization_id = $1 LIMIT 1`,
        [orgId]
      );
      if (rows.length > 0 && rows[0].cp_expiry_days != null) {
        return NextResponse.json({ success: true, data: { days: Number(rows[0].cp_expiry_days) } });
      }
    }
    return NextResponse.json({ success: true, data: { days: CP_EXPIRY_DEFAULT_DAYS } });
  } catch (err: any) {
    console.error("[GET /api/settings/cp-expiry-period]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}

// POST /api/settings/cp-expiry-period
export async function POST(req: NextRequest) {
  const gate = await requireRoles(["admin", "super_admin"]);
  if (!gate.ok) return gate.response;

  const orgId = gate.session.org;
  if (!orgId) {
    return NextResponse.json({ success: false, message: "No organization context." }, { status: 400 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const days = Number(body?.days);
    if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
      return NextResponse.json(
        { success: false, message: `days must be a whole number between ${MIN_DAYS} and ${MAX_DAYS}.` },
        { status: 400 }
      );
    }

    await query(
      `INSERT INTO organization_settings (organization_id, cp_expiry_days)
       VALUES ($1, $2)
       ON CONFLICT (organization_id)
       DO UPDATE SET cp_expiry_days = EXCLUDED.cp_expiry_days`,
      [orgId, days]
    );

    return NextResponse.json({ success: true, data: { days } });
  } catch (err: any) {
    console.error("[POST /api/settings/cp-expiry-period]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}
