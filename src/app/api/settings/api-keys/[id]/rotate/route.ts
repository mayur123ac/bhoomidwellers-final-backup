import { NextRequest, NextResponse } from "next/server";
import { requireRoles } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { generateApiKey } from "@/lib/apiKeys";
import { transaction } from "@/lib/db";

export const dynamic = "force-dynamic";

// POST /api/settings/api-keys/[id]/rotate — rotate a key
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const gate = await requireRoles(["admin", "super_admin"]);
  if (!gate.ok) return gate.response;

  const { id } = await params;
  const keyId = parseInt(id, 10);
  if (!Number.isFinite(keyId)) {
    return NextResponse.json({ success: false, message: "Invalid key ID." }, { status: 400 });
  }

  try {
    const orgId = await getOrganizationId();
    const body = await req.json();
    const graceMinutes = Math.max(0, parseInt(body.graceMinutes ?? "0", 10) || 0);

    // The format authenticateApiKey() accepts (`bk_live_<id>_<secret>`).
    const { plaintext: rawKey, prefix, hash } = generateApiKey();

    // One transaction: a failure after the insert must not leave two live keys.
    const rotated = await transaction(async (client) => {
      // Load the existing key — only if it belongs to this tenant. Without the
      // organization predicate any admin could rotate, and so receive the
      // plaintext replacement for, another tenant's key.
      const existing = await client.query(
        `SELECT name, scopes, rate_limit_per_min, ip_whitelist, organization_id
           FROM api_keys
          WHERE id = $1 AND organization_id = $2 AND revoked_at IS NULL
          LIMIT 1`,
        [keyId, orgId]
      );
      if (existing.rows.length === 0) return false;
      const old = existing.rows[0];

      // Create the replacement key
      await client.query(
        `INSERT INTO api_keys (name, key_hash, key_prefix, scopes, rate_limit_per_min,
                               ip_whitelist, organization_id, created_by)
         VALUES ($1, $2, $3, $4::text[], $5, $6::text[], $7, $8)`,
        [
          old.name, hash, prefix,
          old.scopes ?? [],
          old.rate_limit_per_min,
          old.ip_whitelist ?? [],
          old.organization_id,
          gate.userId,
        ]
      );

      // Revoke the old key (with optional grace period)
      await client.query(
        `UPDATE api_keys
            SET revoked_at = NOW() + $2 * INTERVAL '1 minute',
                revoked_reason = $3
          WHERE id = $1 AND organization_id = $4`,
        [keyId, graceMinutes, graceMinutes > 0 ? "Rotated (grace period)" : "Rotated", orgId]
      );
      return true;
    });

    if (!rotated) {
      return NextResponse.json({ success: false, message: "Key not found." }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      message: graceMinutes > 0
        ? `Key rotated. Old key remains valid for ${graceMinutes} minutes.`
        : "Key rotated. Old key revoked immediately.",
      plaintextKey: rawKey,
    });
  } catch (err: any) {
    console.error("[POST /api/settings/api-keys/[id]/rotate]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}
