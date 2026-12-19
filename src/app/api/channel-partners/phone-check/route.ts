// api/channel-partners/phone-check/route.ts
//
// "Does this Channel Partner already exist?" — asked by the registration form
// while CP Name, CP Company Name or Contact Phone are still being typed, so a
// duplicate is a red warning on the form rather than a surprise after saving,
// or worse, a second record silently splitting one partner's lead/booking
// history in two.
//
// Two independent match paths:
//   phone        — exact, on the normalized last-10-digits. Strong signal:
//                  the phone is the dedup key the POST route itself enforces,
//                  so this path alone can offer "update existing partner instead".
//   name+company — case-insensitive, trimmed exact match on name (and on
//                  company_name too, when the operator has typed one). Common
//                  names make this weaker evidence, so it is surfaced as a
//                  blocking warning only — never offered as a one-click merge,
//                  because the POST route has no name-based dedup to merge into.
//
// Separate from /lookup, which answers a richer question (who owns this partner,
// how many leads have they brought) and is therefore limited to roles that can see
// the whole registry. This one has to be callable by everyone who can register a
// partner — Receptionist and Sourcing Manager included — so it returns the bare
// minimum: whether a match exists, which field matched, and a name only when the
// caller is entitled to see that partner anyway.
import { NextRequest, NextResponse } from "next/server";
import { query } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { getServerSession } from "@/lib/serverAuth";
import { canCreatePartners, canViewAllPartners, normalizeCpPhone } from "@/lib/cpRbac";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const session = await getServerSession();
  if (!session?.role) {
    return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });
  }
  if (!canCreatePartners(session.role)) {
    return NextResponse.json(
      { success: false, message: "Your role cannot register channel partners." },
      { status: 403 }
    );
  }

  const phone = normalizeCpPhone(req.nextUrl.searchParams.get("phone"));
  const name = (req.nextUrl.searchParams.get("name") || "").trim();
  const companyName = (req.nextUrl.searchParams.get("company_name") || "").trim();
  // Editing a partner must not flag that partner's own record as a duplicate.
  const excludeIdRaw = Number(req.nextUrl.searchParams.get("exclude_id"));
  const excludeId = Number.isInteger(excludeIdRaw) ? excludeIdRaw : null;

  // A name under 2 characters is a half-typed first letter, not a real match
  // candidate — checking it would flag nearly every record in the registry.
  const nameUsable = name.length >= 2;

  if (!phone && !nameUsable) {
    return NextResponse.json(
      { success: true, exists: false, incomplete: true, partner: null },
      { status: 200 }
    );
  }

  try {
    const orgId = await getOrganizationId();

    // Phone is the stronger signal and the one the POST route can actually merge
    // on, so it is checked first and wins if both would otherwise match.
    if (phone) {
      const rows = await query(
        `SELECT cp.id, cp.name, cp.company_name, cp.status,
                cp.assigned_sourcing_manager_id,
                sm.name AS assigned_sourcing_manager_name
           FROM channel_partners cp
           LEFT JOIN users sm
                  ON sm.id = cp.assigned_sourcing_manager_id AND sm.organization_id = cp.organization_id
          WHERE right(regexp_replace(COALESCE(cp.phone, ''), '\\D', '', 'g'), 10) = $1
            AND ($2::int IS NULL OR cp.id <> $2::int)
            AND cp.organization_id = $3
          ORDER BY cp.id ASC
          LIMIT 1`,
        [phone, excludeId, orgId]
      );
      if (rows.length > 0) {
        return NextResponse.json(buildMatchResponse(rows[0], "phone", session), { status: 200 });
      }
    }

    if (nameUsable) {
      const rows = await query(
        `SELECT cp.id, cp.name, cp.company_name, cp.status,
                cp.assigned_sourcing_manager_id,
                sm.name AS assigned_sourcing_manager_name
           FROM channel_partners cp
           LEFT JOIN users sm
                  ON sm.id = cp.assigned_sourcing_manager_id AND sm.organization_id = cp.organization_id
          WHERE lower(trim(cp.name)) = lower(trim($1))
            AND ($2::text = '' OR lower(trim(COALESCE(cp.company_name, ''))) = lower(trim($2)))
            AND ($3::int IS NULL OR cp.id <> $3::int)
            AND cp.organization_id = $4
          ORDER BY cp.id ASC
          LIMIT 1`,
        [name, companyName, excludeId, orgId]
      );
      if (rows.length > 0) {
        return NextResponse.json(buildMatchResponse(rows[0], "name", session), { status: 200 });
      }
    }

    return NextResponse.json({ success: true, exists: false, partner: null }, { status: 200 });
  } catch (err: any) {
    console.error("[GET /api/channel-partners/phone-check]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}

function buildMatchResponse(hit: any, matchedBy: "phone" | "name", session: any) {
  const selfId = String(session._id ?? session.id ?? "");
  const mine = String(hit.assigned_sourcing_manager_id ?? "") === selfId;
  const canSeeIt = canViewAllPartners(session.role) || mine;

  return {
    success: true,
    exists: true,
    matchedBy,
    // Owned by someone else and the caller cannot see the registry: they still
    // need to know a match exists — otherwise they retry forever — but not who
    // holds it. Mirrors what POST already discloses in the same situation.
    ownedByOther: !canSeeIt,
    partner: canSeeIt
      ? {
          id: hit.id,
          name: hit.name,
          company_name: hit.company_name,
          status: hit.status,
          assigned_sourcing_manager_name: hit.assigned_sourcing_manager_name,
        }
      : null,
  };
}
