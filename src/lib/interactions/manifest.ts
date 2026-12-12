// lib/interactions/manifest.ts — source-aware change tracking, with no stored state.
//
// A client that has loaded the newest N interactions holds a manifest token:
//   { v: 2, o, through, tid, n, l, d: { <source>: digest } }
// `through` + `tid` are the EXACT edge of the loaded window: the sort time and the
// composite id of the oldest loaded item. The window is "everything at or before that
// item in the global order" (common.ts), the same order pagination uses — so a page
// boundary that cuts through rows sharing one millisecond describes precisely the rows
// the client holds, never a superset. `d` holds a digest per source over the window's
// (composite id, version) pairs.
//
// The digest is an ADDITIVE set hash: "<count>-<sum of per-item hashes mod 2^64>".
// Being additive it composes: the digest of pages 1+2 is digest(page 1) combined with
// digest(page 2), so the server can extend a client's token with the items it just
// returned, without reading the database again — and the token then describes what
// the client actually holds, not what the database looked like a moment later.
//
// A check recomputes the digests from the database. A mismatch means something in
// the window was added, edited or hard-deleted (also beyond page one, also a late
// commit that landed inside the window): the response then carries that source's
// authoritative (id, version) list and the client reconciles — fetching changed ids
// with `?ids=` and dropping the ones that are gone. A source that cannot be read is
// reported unavailable and left unchecked; it is never treated as empty.
//
// The token carries only hashes and counts: no content, no customer data. This file
// is pure (no node-only imports besides Buffer for base64) so a browser can compute
// the very same digests from the items it already holds.

import type { InteractionSource, ManifestToken, SortOrder, TimelineSource } from "./types";
import { INTERACTION_SOURCES, TIMELINE_SOURCES, splitCompositeId } from "./types";
import { validSourceId } from "./common";

/** Largest loaded window the manifest path reconciles; beyond it the client must reload. */
export const MAX_WINDOW = 500;

/** cyrb53: 53-bit string hash, deterministic and dependency-free. */
function cyrb53(str: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

const MOD = (BigInt(1) << BigInt(64)) - BigInt(1);
const itemHash = (r: { id: string; version: string }) => BigInt("0x" + cyrb53(`${r.id}@${r.version}`));

export const DIGEST_RE = /^[0-9]{1,6}-[0-9a-f]{1,16}$/;
export const EMPTY_DIGEST = "0-0";

/** Order-independent, composable digest of a window: "<count>-<hash>". */
export function digestOf(rows: ReadonlyArray<{ id: string; version: string }>): string {
  let sum = BigInt(0);
  for (const r of rows) sum = (sum + itemHash(r)) & MOD;
  return `${rows.length}-${sum.toString(16)}`;
}

/** digestOf(a ∪ b) for disjoint windows a and b — no database needed. */
export function combineDigests(a: string, b: string): string | null {
  if (!DIGEST_RE.test(a) || !DIGEST_RE.test(b)) return null;
  const [na, ha] = a.split("-"), [nb, hb] = b.split("-");
  const sum = (BigInt("0x" + ha) + BigInt("0x" + hb)) & MOD;
  return `${Number(na) + Number(nb)}-${sum.toString(16)}`;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url").toString("utf8");

export function encodeManifest(t: ManifestToken): string {
  return b64(JSON.stringify(t));
}

/** The exact window edge of a token as a Boundary; v1 tokens have none and are inclusive of ties. */
export function boundaryOf(t: ManifestToken) {
  if (t.through === null) return null;
  const c = t.tid ? splitCompositeId(t.tid) : null;
  const s = c && (TIMELINE_SOURCES as readonly string[]).includes(c.source) ? (c.source as TimelineSource) : null;
  return { t: t.through, s, i: s && c ? c.sourceId : null };
}

/** Strict decode: anything that is not exactly the documented shape is rejected. */
export function decodeManifest(raw: string | null): ManifestToken | null {
  if (!raw || raw.length > 2000 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  let o: unknown;
  try { o = JSON.parse(unb64(raw)); } catch { return null; }
  if (!o || typeof o !== "object") return null;
  const t = o as Record<string, unknown>;
  if ((t.v !== 1 && t.v !== 2) || (t.o !== "created" && t.o !== "activity")) return null;
  if (t.through !== null && !(typeof t.through === "number" && Number.isFinite(t.through) && t.through >= 0)) return null;
  if (!(typeof t.n === "number" && Number.isInteger(t.n) && t.n >= 0)) return null;
  if (!t.d || typeof t.d !== "object" || Array.isArray(t.d)) return null;
  const d: ManifestToken["d"] = {};
  for (const [k, v] of Object.entries(t.d as Record<string, unknown>)) {
    if (!INTERACTION_SOURCES.includes(k as InteractionSource) || typeof v !== "string" || !DIGEST_RE.test(v)) return null;
    d[k as InteractionSource] = v;
  }
  const out: ManifestToken = { v: t.v, o: t.o as SortOrder, through: t.through as number | null, n: t.n as number, d };
  if (t.v === 2) {
    // v2 must say which item closes the window (or that the window is unbounded) and for which lead.
    if (t.through === null) { if (t.tid !== null) return null; }
    else {
      if (typeof t.tid !== "string") return null;
      const c = splitCompositeId(t.tid);
      if (!c || !(TIMELINE_SOURCES as readonly string[]).includes(c.source)) return null;
      if (!validSourceId(c.source as TimelineSource, c.sourceId)) return null;
    }
    if (!(typeof t.l === "number" && Number.isInteger(t.l) && t.l > 0)) return null;
    out.tid = t.tid as string | null;
    out.l = t.l;
  }
  return out;
}
