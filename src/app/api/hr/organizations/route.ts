// app/api/hr/organizations/route.ts
//
// GET /api/hr/organizations — returns the list of organizations this HR user
// is authorized to access, for populating the org filter dropdown.
//
// Gate: requireHR() — HR users see their granted orgs; admin sees own org.
// Never returns orgs outside the caller's authorized list.

import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { requireHR } from "@/lib/serverAuth";

export const dynamic = "force-dynamic";

export async function GET() {
  const gate = await requireHR();
  if (!gate.ok) return gate.response;

  const { authorizedOrgIds } = gate;

  try {
    if (authorizedOrgIds.length === 0) {
      return NextResponse.json({ success: true, data: { organizations: [] } });
    }

    const rows = await query<{ id: string; name: string }>(
      "SELECT id, name FROM organizations WHERE id = ANY($1::uuid[]) ORDER BY name ASC",
      [authorizedOrgIds]
    );

    return NextResponse.json({
      success: true,
      data: { organizations: rows },
    });
  } catch (err: any) {
    console.error("[GET /api/hr/organizations]", err);
    return NextResponse.json(
      { success: false, message: "Failed to load organizations." },
      { status: 500 }
    );
  }
}
