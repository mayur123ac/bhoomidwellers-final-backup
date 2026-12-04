import { NextResponse } from "next/server";
import { requireSession } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const gate = await requireSession();
  if (!gate.ok) return gate.response;

  try {
    const orgId = await getOrganizationId();
    const rows = await query<{ name: string | null }>(
      "SELECT name FROM public.organizations WHERE id = $1 LIMIT 1",
      [orgId]
    );

    return NextResponse.json({
      success: true,
      name: rows[0]?.name ?? null,
    });
  } catch (err: any) {
    console.error("[GET /api/settings/org-name]", err);
    return NextResponse.json({ success: false, name: null }, { status: 500 });
  }
}
