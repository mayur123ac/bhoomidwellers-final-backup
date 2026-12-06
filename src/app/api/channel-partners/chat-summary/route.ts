// POST /api/channel-partners/chat-summary
//   { seen: { [cpId]: epochMs }, baseline: epochMs }
//   → { items: [{ cpId, lastMessageAt, unread }] }
//
// Feeds the CP Chat rail: newest conversation on top, and an unread count per
// partner. "Seen" is the browser's existing per-partner marker (localStorage
// cpChatSeen); `baseline` stands in for partners never opened, so a first visit
// does not count a partner's entire history as unread.
//
// Unread = chat messages from someone else, sent after the marker. One grouped
// query on idx_cp_chat_messages_org_cp_sent_at. Scoped exactly like the partner
// list: organization from the session, and a Sourcing Manager only gets the
// partners assigned to them. The client's markers only shape the viewer's own
// counts, but they are still validated.

import { NextResponse } from "next/server";
import { query, isDbError } from "@/lib/db";
import { getServerSession, getSessionUserId } from "@/lib/serverAuth";
import { getOrganizationId } from "@/lib/tenantContext";
import { canViewAllPartners, canViewPartners } from "@/lib/cpRbac";

export const dynamic = "force-dynamic";

const MAX_SEEN = 5000;
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

const bad = (status: number, message: string) => NextResponse.json({ success: false, message }, { status });

export async function POST(req: Request) {
  const session = await getServerSession();
  if (!session?.role) return bad(401, "Not signed in.");
  if (!canViewPartners(session.role)) return bad(403, "Your role cannot view channel partners.");
  const userId = getSessionUserId(session);
  if (userId == null) return bad(401, "Cannot determine current user.");

  const body = await req.json().catch(() => null);
  const baseline = Number(body?.baseline);
  if (!Number.isFinite(baseline) || baseline <= 0) return bad(422, "baseline must be a timestamp.");
  const rawSeen = body?.seen && typeof body.seen === "object" ? body.seen : {};
  const entries = Object.entries(rawSeen as Record<string, unknown>);
  if (entries.length > MAX_SEEN) return bad(422, "Too many seen markers.");
  const seenIds: number[] = [];
  const seenAt: number[] = [];
  for (const [k, v] of entries) {
    const id = Number(k);
    const at = Number(v);
    if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(at) || at <= 0) continue;
    seenIds.push(id);
    seenAt.push(at);
  }

  try {
    const orgId = await getOrganizationId();
    const scopedToMe = !canViewAllPartners(session.role);
    const rows = await query<{ cp_id: number; last_at: string; unread: number }>(
      `WITH seen AS (
         SELECT * FROM unnest($3::int[], $4::float8[]) AS s(cp_id, at_ms)
       )
       SELECT m.channel_partner_id AS cp_id,
              TO_CHAR(max(m.sent_at) AT TIME ZONE 'UTC', ${ISO}) AS last_at,
              (count(*) FILTER (
                 WHERE m.sender_user_id IS DISTINCT FROM $2
                   AND m.sent_at > to_timestamp(COALESCE(s.at_ms, $5) / 1000.0)
              ))::int AS unread
         FROM cp_chat_messages m
         JOIN channel_partners cp
           ON cp.id = m.channel_partner_id AND cp.organization_id = m.organization_id
         LEFT JOIN seen s ON s.cp_id = m.channel_partner_id
        WHERE m.organization_id = $1
          ${scopedToMe ? "AND cp.assigned_sourcing_manager_id = $2" : ""}
        GROUP BY m.channel_partner_id`,
      [orgId, userId, seenIds, seenAt, baseline]
    );
    return NextResponse.json({
      success: true,
      data: { items: rows.map((r) => ({ cpId: Number(r.cp_id), lastMessageAt: r.last_at, unread: r.unread })) },
    });
  } catch (err) {
    console.error("[cp chat-summary]", err);
    if (isDbError(err)) return bad(503, "Service temporarily unavailable.");
    return bad(500, "Internal Server Error");
  }
}
