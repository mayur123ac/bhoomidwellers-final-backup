// lib/interactions/cursor.ts — the opaque keyset cursor of the interactions API (server only).
//
// A cursor is the position of the last item of the previous page in the global order
// (common.ts), bound to the lead and the viewer it was issued for and to the ordering
// mode, and signed (HMAC-SHA256 with the server's session secret) so a manipulated
// value is rejected as malformed. The signature is integrity, not authorization:
// every request — including one carrying a valid cursor — re-runs the full access
// check, so a cursor can never widen what its holder may read.

import { createHmac, timingSafeEqual } from "crypto";
import type { PageCursor, TimelineSource } from "./types";
import { TIMELINE_SOURCES } from "./types";
import { validSourceId } from "./common";

const key = () => process.env.SESSION_SECRET || "interactions-cursor-unsigned-dev-key";
const sign = (payload: string) => createHmac("sha256", key()).update(payload).digest("base64url").slice(0, 22);

export function encodeCursor(c: PageCursor): string {
  const payload = Buffer.from(JSON.stringify({ t: c.t, s: c.s, i: c.i, o: c.o, l: c.l, u: c.u }), "utf8").toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function decodeCursor(raw: string | null): PageCursor | null | "invalid" {
  if (raw === null || raw === "") return null;
  if (raw.length > 400 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/.test(raw)) return "invalid";
  const [payload, sig] = raw.split(".");
  const want = Buffer.from(sign(payload)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return "invalid";
  try {
    const o = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (
      typeof o?.t === "number" && Number.isFinite(o.t) && o.t >= 0 &&
      (TIMELINE_SOURCES as readonly string[]).includes(o?.s) && typeof o?.i === "string" &&
      validSourceId(o.s as TimelineSource, o.i) &&
      (o?.o === "created" || o?.o === "activity") &&
      Number.isInteger(o?.l) && o.l > 0 && Number.isInteger(o?.u) && o.u > 0
    ) {
      return { t: o.t, s: o.s, i: o.i, o: o.o, l: o.l, u: o.u };
    }
  } catch { /* fall through */ }
  return "invalid";
}
