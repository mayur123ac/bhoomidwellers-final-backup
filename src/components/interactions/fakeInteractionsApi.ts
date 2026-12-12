// Test helper only (never imported by app code): an in-memory stand-in for
// GET /api/leads/[id]/interactions that follows the Phase 1 contract closely enough to
// exercise the client — pages with a keyset cursor, a manifest token whose digests are
// the real digestOf(), `since` deltas, manifest checks with `reconcile`, `ids` with `gone`,
// per-source status, the feature flag and access-lost answers.

import { digestOf } from "@/lib/interactions/manifest";
import type { InteractionItem, InteractionReminder, SourceKey, SourceStatus } from "@/lib/interactions/types";
import { SOURCE_KEY } from "@/lib/interactions/types";
import { compareItems } from "./interactionFormatters";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const unb64 = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

export const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);

export function mkItem(source: InteractionItem["source"], sourceId: string | number, minutesAgo: number, over: Partial<InteractionItem> = {}): InteractionItem {
  const ms = T0 - minutesAgo * 60_000;
  const type = source === "followup" ? "note" : source === "cp_feedback" ? "cp_feedback" : "site_visit_report";
  return {
    id: `${source}:${sourceId}`, source, sourceId: String(sourceId), leadId: 1, type,
    title: `${source} ${sourceId}`, content: `content of ${source} ${sourceId}`,
    author: { id: 1, name: "Alex Writer", role: "admin" },
    createdAt: new Date(ms).toISOString(), updatedAt: null, version: `v${ms}`, redacted: false, meta: {},
    sort: { createdMs: ms, activityMs: ms }, ...over,
  };
}

export class FakeInteractionsApi {
  items: InteractionItem[] = [];
  reminders: InteractionReminder[] = [];
  sources: Record<SourceKey, SourceStatus> = { followups: "available", cpFeedback: "available", reminders: "available", siteVisitReports: "available" };
  mode: "ok" | "disabled" | "lost" | "forbidden" | "error" | "html404" = "ok";
  /** When set, the page/cursor responses carry `sync.manifest: null`. */
  nullManifest = false;
  /** Force `sync.reset` on the next manifest or delta call. */
  forceReset: string | null = null;
  calls: URL[] = [];
  now = T0;
  /** Which lead id the server answers for; any other is access-lost. */
  leadId = "1";
  /** The authorised lead header (origin + destination), exactly as the server derives it. Default: a CP lead with a manager. */
  lead: Record<string, unknown> = { id: 1, leadNumber: "#1", name: "Lead", leadOrigin: "cp", sourcingManager: { id: 7, name: "Priya S." }, noManagerReason: null };

  private sorted = () => [...this.items].sort((a, b) => compareItems(a, b, "created"));
  private digestsOf(window: InteractionItem[]) {
    const d: Record<string, string> = {};
    for (const s of ["followup", "cp_feedback", "site_visit_report"] as const) {
      d[s] = digestOf(window.filter((i) => i.source === s).map((i) => ({ id: i.id, version: i.version })));
    }
    return d;
  }
  private avail(i: InteractionItem) { return this.sources[SOURCE_KEY[i.source]] === "available"; }
  private visible = () => this.sorted().filter((i) => this.avail(i));

  handler = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    this.calls.push(url);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const m = url.pathname.match(/^\/api\/leads\/([^/]+)\/interactions$/);
    if (!m) return json(500, { success: false });
    if (this.mode === "html404") return new Response("<html>not found</html>", { status: 404 });
    if (this.mode === "disabled") return json(404, { success: false, message: "Not found", code: "INTERACTIONS_DISABLED" });
    if (this.mode === "lost" || m[1] !== this.leadId) return json(404, { success: false, message: "Lead not found", code: "LEAD_NOT_FOUND" });
    if (this.mode === "forbidden") return json(403, { success: false, message: "Forbidden" });
    if (this.mode === "error") return json(500, { success: false, message: "Failed to load interactions" });

    const q = url.searchParams;
    const sync = (manifest: string | null, extra: Record<string, unknown> = {}) => ({ version: String(this.now), manifest, reset: false, ...extra });
    const reminders = this.sources.reminders === "available" ? this.reminders : [];
    const base = { success: true, lead: this.lead, sources: { ...this.sources }, reminders };

    if (q.has("ids")) {
      const want = (q.get("ids") as string).split(",");
      const all = this.sorted();
      const items = want.map((id) => all.find((i) => i.id === id)).filter(Boolean) as InteractionItem[];
      const gone = want.filter((id) => !all.some((i) => i.id === id) && this.sources[SOURCE_KEY[id.split(":")[0] as InteractionItem["source"]]] === "available");
      return json(200, { ...base, items: items.filter((i) => this.avail(i)), gone, sync: { version: String(this.now) } });
    }
    if (q.has("since") && !q.has("cursor")) {
      const since = Number(q.get("since"));
      const items = this.visible().filter((i) => i.sort.activityMs >= since);
      if (this.forceReset) { const r = this.forceReset; this.forceReset = null; return json(200, { ...base, items: [], nextCursor: null, sync: sync(null, { reset: true, resetReason: r }) }); }
      return json(200, { ...base, items, nextCursor: null, sync: sync(null) });
    }
    if (q.has("manifest") && !q.has("cursor")) {
      const tok = unb64(q.get("manifest") as string) as { n: number; d: Record<string, string> };
      if (this.forceReset) { const r = this.forceReset; this.forceReset = null; return json(200, { ...base, manifestCheck: {}, reconcile: {}, sync: sync(null, { reset: true, resetReason: r }) }); }
      const window = this.visible().slice(0, Math.max(tok.n, 0));
      const check: Record<string, string> = {}; const reconcile: Record<string, { id: string; version: string }[]> = {};
      const d = { ...tok.d };
      for (const s of ["followup", "cp_feedback", "site_visit_report"] as const) {
        const key = SOURCE_KEY[s];
        if (this.sources[key] !== "available") { check[key] = "unchecked"; continue; }
        const rows = window.filter((i) => i.source === s);
        const dg = digestOf(rows.map((i) => ({ id: i.id, version: i.version })));
        check[key] = tok.d[s] === dg ? "match" : "mismatch";
        if (check[key] === "mismatch") reconcile[key] = rows.map((i) => ({ id: i.id, version: i.version }));
        d[s] = dg;
      }
      const next = b64({ n: window.length, d });
      return json(200, { ...base, manifestCheck: check, reconcile, sync: sync(this.nullManifest ? null : next, { maxWindow: 500 }) });
    }
    // page / cursor page
    const limit = Number(q.get("limit") ?? 50);
    const offset = q.has("cursor") ? Number(unb64(q.get("cursor") as string).o) : 0;
    const all = this.visible();
    const page = all.slice(offset, offset + limit);
    const end = offset + page.length;
    const nextCursor = end < all.length ? b64({ o: end }) : null;
    let manifest: string | null = null;
    if (!this.nullManifest) {
      if (q.has("manifest")) {
        const tok = unb64(q.get("manifest") as string) as { n: number };
        if (tok.n === offset) manifest = b64({ n: end, d: this.digestsOf(all.slice(0, end)) });
      } else if (!q.has("cursor")) {
        manifest = b64({ n: end, d: this.digestsOf(all.slice(0, end)) });
      }
    }
    return json(200, { ...base, items: page, nextCursor, sync: sync(manifest) });
  };
}
