// GET /api/leads/[id]/interactions — the unified, read-only interaction timeline of one lead.
//
// Aggregates, at read time, follow-ups, CP Feedback threads, active reminders and
// submitted Site Visit Reports. Nothing is stored or migrated; every write still
// goes through its existing API.
//
// Server-side kill switch: INTERACTIONS_API_ENABLED must be the string "true";
// otherwise the route answers 404 (before authentication) as if it did not exist.
//
// Authorization (lib/interactions/access.ts) runs before any source is read:
//   admin, site head → org; receptionist → org-wide read (as today); sales manager →
//   canEditLead; sourcing manager → effective owner; HR / other roles → 403;
//   a lead that is missing, in another tenant or not yours → 404.
//
// Modes (mutually exclusive):
//   (none) / cursor     one page, newest first         ?limit=1..100 (50) &order=created|activity
//                       a later page may carry the client's manifest: ?cursor=…&manifest=… (the
//                       token closing exactly at that cursor); the response then extends it
//   since               items changed since an instant ?since=<epoch ms | ISO>
//   manifest            reconcile a loaded window       ?manifest=<token from a previous response>
//   ids                 full items by composite id      ?ids=followup:1,cp_feedback:<uuid>,… (≤100)

import { NextRequest, NextResponse } from "next/server";
import {
  checkManifest, decodeCursor, decodeManifest, interactionsEnabled, loadByIds, loadDelta,
  loadTimelinePage, resolveInteractionAccess, splitCompositeId, SOURCE_KEY, MAX_WINDOW,
  type InteractionSource, type SortOrder,
} from "@/lib/interactions";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };
const bad = (message: string) =>
  NextResponse.json({ success: false, message }, { status: 400, headers: NO_STORE });

const DELTA_CAP = 100;
const MAX_IDS = 100;
const MAX_SINCE_AGE_MS = 366 * 24 * 3600 * 1000;

function parseSince(raw: string): number | null {
  const ms = /^[0-9]{10,15}$/.test(raw) ? Number(raw) : Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  const now = Date.now();
  if (ms > now + 60_000 || ms < now - MAX_SINCE_AGE_MS) return null;
  return ms;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!interactionsEnabled()) {
    // `code` lets the client tell "the feature is off" (render the legacy UI) from
    // "this lead is not available to you" (LEAD_NOT_FOUND, below) without revealing
    // whether any lead exists. Nothing about a lead is read before this answer.
    return NextResponse.json({ success: false, message: "Not found", code: "INTERACTIONS_DISABLED" }, { status: 404, headers: NO_STORE });
  }
  try {
    const sp = req.nextUrl.searchParams;
    const known = new Set(["cursor", "since", "manifest", "ids", "limit", "order"]);
    for (const k of sp.keys()) if (!known.has(k)) return bad(`Unknown parameter: ${k.slice(0, 20)}`);

    const orderRaw = sp.get("order") ?? "created";
    if (orderRaw !== "created" && orderRaw !== "activity") return bad("order must be created or activity");
    const order: SortOrder = orderRaw;

    const limitRaw = sp.get("limit");
    let limit = 50;
    if (limitRaw !== null) {
      if (!/^[0-9]{1,3}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > 100) return bad("limit must be 1..100");
      limit = Number(limitRaw);
    }

    // cursor + manifest is the one allowed pair (a later page extending the client's token).
    const modes = [sp.has("cursor") || sp.has("manifest") ? "window" : null, sp.has("since") ? "since" : null, sp.has("ids") ? "ids" : null]
      .filter(Boolean);
    if (modes.length > 1) return bad("cursor/manifest, since and ids cannot be combined");

    // Parse the request before touching the database…
    let sinceMs: number | null = null;
    let cursor = null as ReturnType<typeof decodeCursor>;
    let token = null as ReturnType<typeof decodeManifest>;
    let idList: { source: InteractionSource; sourceId: string }[] | null = null;
    if (sp.has("since")) {
      sinceMs = parseSince(sp.get("since") ?? "");
      if (sinceMs === null) return bad("since is not a valid recent instant");
    }
    if (sp.has("cursor")) {
      cursor = decodeCursor(sp.get("cursor"));
      if (cursor === "invalid") return bad("cursor is invalid");
      if (cursor && cursor.o !== order) return bad("cursor was issued for a different order");
    }
    if (sp.has("manifest")) {
      token = decodeManifest(sp.get("manifest"));
      if (!token) return bad("manifest is invalid");
      if (token.o !== order && (sp.has("order") || sp.has("cursor"))) return bad("manifest was issued for a different order");
      if (sp.has("cursor") && token.v !== 2) return bad("a manifest sent with a cursor must be a current (v2) token");
    }
    if (sp.has("ids")) {
      const raw = (sp.get("ids") ?? "");
      if (raw.length === 0 || raw.length > 4000) return bad("ids is empty or too long");
      const parts = raw.split(",");
      if (parts.length > MAX_IDS) return bad(`at most ${MAX_IDS} ids`);
      idList = [];
      for (const part of parts) {
        const c = splitCompositeId(part.trim());
        if (!c) return bad("ids must be composite ids such as followup:123");
        idList.push(c);
      }
    }

    // …then authorize, once, before any source is read.
    const access = await resolveInteractionAccess((await params).id);
    if (!access.ok) return access.response;
    const { ctx, lead } = access;
    const serverNow = String(Date.now());

    // Bindings that need the authorized request: a cursor belongs to one lead and one viewer,
    // a token to one lead. (Authorization itself was just re-evaluated; these only keep a
    // value from being replayed somewhere it was not issued for.)
    if (cursor && cursor !== "invalid" && (cursor.l !== ctx.leadId || cursor.u !== ctx.userId)) {
      return bad("cursor was not issued for this request");
    }
    if (token && token.l !== undefined && token.l !== ctx.leadId) return bad("manifest was issued for a different lead");
    if (token && cursor && cursor !== "invalid" &&
        (token.tid !== `${cursor.s}:${cursor.i}` || token.through !== cursor.t)) {
      return bad("manifest does not close at this cursor");
    }

    if (idList) {
      const r = await loadByIds(ctx, idList, order);
      return NextResponse.json(
        { success: true, lead, items: r.items, gone: r.gone, reminders: r.reminders, sources: r.status, sync: { version: serverNow } },
        { headers: NO_STORE },
      );
    }

    if (token && !cursor) {
      const r = await checkManifest(ctx, token);
      return NextResponse.json(
        {
          success: true, lead, sources: r.status, reminders: r.reminders,
          manifestCheck: Object.fromEntries(Object.entries(r.check).map(([k, v]) => [SOURCE_KEY[k as InteractionSource], v])),
          reconcile: r.reconcile,
          sync: { version: serverNow, manifest: r.manifest, reset: r.reset, ...(r.resetReason ? { resetReason: r.resetReason } : {}), maxWindow: MAX_WINDOW },
        },
        { headers: NO_STORE },
      );
    }

    if (sinceMs !== null) {
      const r = await loadDelta(ctx, sinceMs, order, DELTA_CAP);
      return NextResponse.json(
        {
          success: true, lead, items: r.tooMany ? [] : r.items, reminders: r.reminders, nextCursor: null, sources: r.status,
          sync: { version: serverNow, manifest: null, reset: r.tooMany, ...(r.tooMany ? { resetReason: "too_many_changes" } : {}) },
        },
        { headers: NO_STORE },
      );
    }

    const r = await loadTimelinePage(ctx, { limit, cursor: cursor as Exclude<typeof cursor, "invalid">, order, prev: token });
    return NextResponse.json(
      {
        success: true, lead, items: r.items, reminders: r.reminders, nextCursor: r.nextCursor, sources: r.status,
        sync: { version: serverNow, manifest: r.manifest, reset: false },
      },
      { headers: NO_STORE },
    );
  } catch (err) {
    console.error("GET /api/leads/[id]/interactions failed:", (err as { code?: string })?.code ?? "error");
    return NextResponse.json({ success: false, message: "Failed to load interactions" }, { status: 500, headers: NO_STORE });
  }
}
