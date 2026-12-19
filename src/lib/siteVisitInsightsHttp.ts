// lib/siteVisitInsightsHttp.ts — request plumbing shared by the Site Visit & Customer Insights routes.
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { isDbError } from "@/lib/db";
import { SvError, type Viewer } from "@/lib/siteVisitInsightsDb";

/** Identity, role and organization come from the signed session only. */
export async function viewerFromSession(): Promise<{ ok: true; v: Viewer } | { ok: false; res: NextResponse }> {
  const gate = await requireSession();
  if (!gate.ok) return { ok: false, res: gate.response };
  const s: any = gate.session;
  return { ok: true, v: { userId: gate.userId, role: String(s.role ?? ""), name: String(s.name ?? "").trim(), orgId: await getOrganizationId() } };
}

export const positiveId = (raw: string) => {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export function svErrorResponse(err: unknown, where: string) {
  if (err instanceof SvError) {
    return NextResponse.json({ success: false, message: err.message, code: err.code, errors: err.errors }, { status: err.status });
  }
  const code = (err as any)?.code;
  // Missing schema, told apart so the fix is obvious: 42P01 = a table is
  // missing (migration never ran on this database, or the server is connected
  // to a different database than expected — restart it after changing
  // DATABASE_URL); 42703 = the tables exist but a later column is missing
  // (the idempotent migration needs re-running).
  if (code === "42P01") {
    console.error(`[${where}] site visit tables missing (42P01):`, (err as any)?.message);
    return NextResponse.json({ success: false, message: "Site visit reports are not set up on this database yet.", code: "SETUP_PENDING" }, { status: 503 });
  }
  if (code === "42703") {
    console.error(`[${where}] site visit schema outdated (42703):`, (err as any)?.message);
    return NextResponse.json({
      success: false, code: "SCHEMA_OUTDATED",
      message: "Site visit reports need a database update on this server (the latest migration has not been applied).",
    }, { status: 503 });
  }
  if (code === "23505") {
    // Two "Save Draft" clicks racing past the resume-my-draft lookup hit
    // uq_svr_one_draft_per_author; the second one should reload, not 500.
    return NextResponse.json({ success: false, message: "You already have a draft for this lead. Reload to continue it.", code: "CONFLICT" }, { status: 409 });
  }
  if (code === "23514" || code === "23503") {
    return NextResponse.json({ success: false, message: "Some values were rejected. Please review the form.", code: "CONSTRAINT" }, { status: 400 });
  }
  if (isDbError(err)) {
    console.error(`[${where}] DB_UNAVAILABLE (code=${code}):`, (err as any)?.message, err);
    return NextResponse.json({ success: false, message: "Service temporarily unavailable.", code: "DB_UNAVAILABLE" }, { status: 503 });
  }
  console.error(`[${where}]`, err);
  return NextResponse.json({ success: false, message: "Something went wrong." }, { status: 500 });
}
