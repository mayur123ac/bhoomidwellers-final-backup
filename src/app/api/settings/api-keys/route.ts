import { NextRequest, NextResponse } from "next/server";
import { requireRoles } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { generateApiKey } from "@/lib/apiKeys";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";

const SCOPES = [
  { value: "leads:read", label: "Read Leads", description: "List and retrieve lead records." },
  { value: "leads:write", label: "Write Leads", description: "Create and update lead records." },
  { value: "bookings:read", label: "Read Bookings", description: "List and retrieve booking records." },
  { value: "bookings:write", label: "Write Bookings", description: "Create and update booking records." },
  { value: "users:read", label: "Read Users", description: "List team members." },
  { value: "reports:read", label: "Read Reports", description: "Access dashboard analytics." },
];

// GET /api/settings/api-keys
export async function GET() {
  const gate = await requireRoles(["admin", "super_admin"]);
  if (!gate.ok) return gate.response;

  try {
    // Always this tenant's keys. The old "no organization claim → every key"
    // branch listed other tenants' keys to an admin whose session lacked one.
    const orgId = await getOrganizationId();

    // usage_count is not a column; request counts live in api_key_usage and are
    // served by /api/settings/api-keys/usage.
    const keys = await query<any>(
      `SELECT id, name, key_prefix, scopes, rate_limit_per_min, ip_whitelist,
              created_at, last_used_at, expires_at
         FROM api_keys
        WHERE revoked_at IS NULL AND organization_id = $1
        ORDER BY created_at DESC`,
      [orgId]
    );

    return NextResponse.json({
      success: true,
      data: keys,
      scopes: SCOPES,
      defaults: { rateLimitPerMin: 120, maxRateLimitPerMin: 1000 },
    });
  } catch (err: any) {
    console.error("[GET /api/settings/api-keys]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}

// POST /api/settings/api-keys — create a new API key
export async function POST(req: NextRequest) {
  const gate = await requireRoles(["admin", "super_admin"]);
  if (!gate.ok) return gate.response;

  const userId = gate.userId;

  try {
    const orgId = await getOrganizationId();
    const body = await req.json();

    if (!body.name?.trim()) {
      return NextResponse.json({ success: false, message: "Key name is required." }, { status: 400 });
    }

    // The format authenticateApiKey() accepts (`bk_live_<id>_<secret>`). Keys in
    // any other shape are stored but can never authenticate.
    const { plaintext: rawKey, prefix, hash } = generateApiKey();

    const scopes = Array.isArray(body.scopes) ? body.scopes : [];
    const rateLimitPerMin = body.rateLimitPerMin || null;
    const ipWhitelist = Array.isArray(body.ipWhitelist) ? body.ipWhitelist : [];
    const expiresAt = body.expiresAt || null;

    const rows = await query<any>(
      `INSERT INTO api_keys (name, key_hash, key_prefix, scopes, rate_limit_per_min,
                             ip_whitelist, organization_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4::text[], $5, $6::text[], $7, $8, $9)
       RETURNING id`,
      [
        body.name.trim(), hash, prefix,
        scopes.map(String), rateLimitPerMin,
        ipWhitelist.map(String),
        orgId, userId, expiresAt,
      ]
    );

    return NextResponse.json({
      success: true,
      message: "API key created.",
      plaintextKey: rawKey,
      key: {
        id: rows[0]?.id,
        name: body.name.trim(),
        key_prefix: prefix,
        scopes,
      },
    });
  } catch (err: any) {
    console.error("[POST /api/settings/api-keys]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}
