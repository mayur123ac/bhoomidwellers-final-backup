"use client";

/**
 * HREmployeeRemoval — the "Delete employee" page, opened from the HR directory.
 *
 * Deleting takes the person out of the CRM for good (they can't sign in and
 * vanish from every list and picker) while everything they did stays as
 * history. The page walks HR through it:
 *   1. Hand over open work — blocks the deletion until every count is 0
 *   2. Check before deleting — each item needs a tick
 *   3. Kept as history — read-only counts
 *   4. Removed with the employee
 * then a reason + type-the-name confirmation. The server re-checks everything
 * (lib/employeeRemoval.ts), so this page is guidance, not the gate.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

interface Target { id: number; name: string; role: string }
interface BlockingItem {
  key: string; title: string; description: string; receivers: string;
  clearLabel: string | null; count: number; sample: string[]; targets: Target[];
}
interface CheckItem { key: string; title: string; description: string; count: number; sample: string[] }
interface CountItem { key: string; label: string; count: number }
interface HardStop { code: string; message: string }
interface RemovalReport {
  employee: { id: number; name: string; email: string | null; role: string; isActive: boolean; organizationId: string; organizationName: string | null };
  hardStops: HardStop[];
  blocking: BlockingItem[];
  checks: CheckItem[];
  history: CountItem[];
  removed: CountItem[];
  canRemove: boolean;
}

interface Props {
  employee: { id: number; name: string };
  isDark: boolean;
  onBack: () => void;
  /** Called after a successful deletion, when HR leaves the confirmation screen. */
  onRemoved: () => void;
}

const NONE = "__none__";
const sameName = (a: string, b: string) =>
  a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();
/** Parses a JSON reply; a non-JSON page (404, proxy error) becomes a readable message. */
async function readJson(res: Response): Promise<any> {
  try {
    return await res.json();
  } catch {
    return {
      success: false,
      message: res.status === 404
        ? "The server couldn't find this action (404). Reload the page and try again. Nothing was changed."
        : `The server returned an unexpected response (${res.status}). Nothing was changed.`,
    };
  }
}
const capitalize = (s: string | null) => (s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ") : "—");

export default function HREmployeeRemoval({ employee, isDark, onBack, onRemoved }: Props) {
  const [report, setReport] = useState<RemovalReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [picks, setPicks] = useState<Record<string, string>>({});
  const [transferring, setTransferring] = useState<string | null>(null);
  const [flash, setFlash] = useState<Record<string, { ok: boolean; text: string }>>({});

  const [acks, setAcks] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState("");
  const [confirmName, setConfirmName] = useState("");
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [done, setDone] = useState<{ removed: CountItem[]; history: CountItem[] } | null>(null);

  // ── styles (match the rest of the HR panel) ────────────────────────────────
  const card = isDark ? "bg-[#1C1C1E] border border-[#38383A]" : "bg-white border border-[#E5E5EA] shadow-sm";
  const subtle = isDark ? "bg-[#2C2C2E]/60" : "bg-[#F5F5F7]";
  const textSec = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const textPri = isDark ? "text-white" : "text-[#1D1D1F]";
  const accent = isDark ? "text-emerald-400" : "text-emerald-600";
  const inputCls = `w-full rounded-xl px-3 py-2 text-sm border outline-none ${isDark
    ? "bg-[#2C2C2E] border-[#38383A] text-white placeholder:text-[#58585A]"
    : "bg-white border-[#D1D1D6] text-[#1D1D1F] placeholder:text-[#C7C7CC]"}`;
  const btnSecondary = `px-3 py-1.5 rounded-xl text-xs font-bold border cursor-pointer ${isDark
    ? "border-[#38383A] text-[#98989D] hover:text-white" : "border-[#D1D1D6] text-[#86868B] hover:text-[#1D1D1F]"}`;

  const base = `/api/hr/employees/${employee.id}/removal`;

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(base, { cache: "no-store" });
      const j = await readJson(res);
      if (!res.ok || !j.success) throw new Error(j.message ?? "Couldn't load the deletion check.");
      setReport(j.data);
    } catch (e: any) {
      setLoadError(e.message ?? "Couldn't load the deletion check.");
    } finally {
      setLoading(false);
    }
  }, [base]);

  useEffect(() => { load(); }, [load]);

  const transfer = useCallback(async (item: BlockingItem) => {
    const pick = picks[item.key] ?? "";
    if (!pick) return;
    setTransferring(item.key);
    setFlash((f) => { const n = { ...f }; delete n[item.key]; return n; });
    try {
      const res = await fetch(`${base}/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category: item.key, toUserId: pick === NONE ? null : Number(pick) }),
      });
      const j = await readJson(res);
      if (!res.ok || !j.success) throw new Error(j.message ?? "Hand-over failed. Nothing was changed.");
      const who = j.data.to?.name ?? item.clearLabel ?? "nobody";
      setFlash((f) => ({ ...f, [item.key]: { ok: true, text: `Moved ${j.data.moved} to ${who}.` } }));
      if (j.data.report) setReport(j.data.report);
      else await load();
      setPicks((p) => { const n = { ...p }; delete n[item.key]; return n; });
    } catch (e: any) {
      setFlash((f) => ({ ...f, [item.key]: { ok: false, text: e.message } }));
    } finally {
      setTransferring(null);
    }
  }, [base, picks, load]);

  const openBlocking = useMemo(() => report?.blocking.filter((b) => b.count > 0) ?? [], [report]);
  const clearBlocking = useMemo(() => report?.blocking.filter((b) => b.count === 0) ?? [], [report]);
  const openChecks = useMemo(() => report?.checks.filter((c) => c.count > 0) ?? [], [report]);
  const clearChecks = useMemo(() => report?.checks.filter((c) => c.count === 0) ?? [], [report]);
  const history = useMemo(() => report?.history.filter((h) => h.count > 0) ?? [], [report]);
  const removedItems = useMemo(() => report?.removed.filter((r) => r.count > 0) ?? [], [report]);

  const blockedReason = useMemo(() => {
    if (!report) return "Loading…";
    if (report.hardStops.length > 0) return report.hardStops[0].message;
    if (openBlocking.length > 0) {
      return `Hand over ${openBlocking.length === 1 ? "the last group" : `the ${openBlocking.length} remaining groups`} in step 1 first.`;
    }
    const unticked = openChecks.filter((c) => !acks.has(c.key));
    if (unticked.length > 0) return `Tick ${unticked.length === 1 ? "the check" : `all ${unticked.length} checks`} in step 2.`;
    if (!reason.trim()) return "Give a reason.";
    if (!sameName(confirmName, report.employee.name)) return `Type "${report.employee.name}" to confirm.`;
    return null;
  }, [report, openBlocking, openChecks, acks, reason, confirmName]);

  const remove = useCallback(async () => {
    if (!report || blockedReason) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      const res = await fetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reason.trim(), confirmName, acknowledged: Array.from(acks) }),
      });
      const j = await readJson(res);
      if (res.ok && j.success) {
        setDone({ removed: j.data.removed ?? [], history: j.data.history ?? [] });
        return;
      }
      // 409 comes back with the fresh report: something new landed on them.
      if (j.data) setReport(j.data);
      setRemoveError(j.message ?? "Couldn't delete the employee. Nothing was changed.");
    } catch (e: any) {
      setRemoveError(e.message ?? "Network error. Nothing was changed.");
    } finally {
      setRemoving(false);
    }
  }, [report, blockedReason, base, reason, confirmName, acks]);

  const name = report?.employee.name ?? employee.name;

  // ── header ────────────────────────────────────────────────────────────────
  const header = (
    <div className="flex items-center gap-3">
      <button onClick={done ? onRemoved : onBack} className={btnSecondary}>&larr; Back</button>
      <div className="min-w-0">
        <p className="text-[10px] font-bold uppercase tracking-[0.2em] text-red-500">Delete employee</p>
        <h2 className={`text-lg font-black truncate ${textPri}`}>{name}</h2>
        {report && (
          <p className={`text-xs ${textSec}`}>
            {capitalize(report.employee.role)} · {report.employee.organizationName ?? "—"}
            {report.employee.email ? ` · ${report.employee.email}` : ""}
            {!report.employee.isActive && <span className="ml-1.5 text-amber-500 font-semibold">· Deactivated</span>}
          </p>
        )}
      </div>
    </div>
  );

  // ── done ──────────────────────────────────────────────────────────────────
  if (done) {
    const kept = done.history.filter((h) => h.count > 0);
    return (
      <div className="space-y-5">
        {header}
        <div className={`rounded-2xl p-6 ${card}`}>
          <p className={`text-base font-bold ${textPri}`}>{name} has been deleted.</p>
          <p className={`text-sm mt-1 ${textSec}`}>
            They're signed out everywhere, can't sign in again, and no longer appear in lists or assignment pickers.
          </p>
          {kept.length > 0 && (
            <p className={`text-sm mt-3 ${textSec}`}>
              Kept as history: {kept.map((h) => `${h.count.toLocaleString("en-IN")} ${h.label.toLowerCase()}`).join(", ")}.
            </p>
          )}
          <button onClick={onRemoved}
            className="mt-5 px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer">
            Back to Employee Directory
          </button>
        </div>
      </div>
    );
  }

  if (loading && !report) {
    return (
      <div className="space-y-5">
        {header}
        <div className={`rounded-2xl animate-pulse h-64 ${isDark ? "bg-[#1C1C1E]" : "bg-gray-100"}`} />
      </div>
    );
  }

  if (loadError || !report) {
    return (
      <div className="space-y-5">
        {header}
        <div className="rounded-xl p-4 text-sm font-medium bg-red-500/10 border border-red-500/30 text-red-400">
          {loadError ?? "Couldn't load the deletion check."}
          <button onClick={load} className="ml-3 underline cursor-pointer">Try again</button>
        </div>
      </div>
    );
  }

  const sectionTitle = (n: number, title: string, status: ReactNode) => (
    <div className="flex items-center justify-between gap-3 mb-3">
      <h3 className={`text-sm font-black ${textPri}`}>
        <span className={`inline-flex items-center justify-center w-5 h-5 mr-2 rounded-full text-[11px] ${isDark ? "bg-[#2C2C2E] text-white" : "bg-[#F2F2F7] text-[#1D1D1F]"}`}>{n}</span>
        {title}
      </h3>
      {status}
    </div>
  );
  const okPill = (text: string) => (
    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-500">{text}</span>
  );
  const warnPill = (text: string) => (
    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-500/15 text-red-500">{text}</span>
  );
  const sampleList = (sample: string[], count: number) => (
    <ul className={`mt-2 space-y-0.5 text-xs ${textSec}`}>
      {sample.map((s, i) => <li key={i} className="truncate">• {s}</li>)}
      {count > sample.length && <li className="italic">+ {(count - sample.length).toLocaleString("en-IN")} more</li>}
    </ul>
  );

  return (
    <div className="space-y-5">
      {header}

      <div className={`rounded-2xl p-4 text-sm ${card} ${textSec}`}>
        Deleting removes <span className={`font-semibold ${textPri}`}>{name}</span> from the CRM for good: they can't
        sign in and won't appear in any list or assignment picker. Everything they did (payroll, attendance, calls,
        follow-ups, leads) stays as history under their name. If they might come back, go back and use{" "}
        <span className="font-semibold">Deactivate</span> instead.
      </div>

      {report.hardStops.length > 0 && (
        <div className="rounded-2xl p-4 bg-red-500/10 border border-red-500/30">
          <p className="text-sm font-bold text-red-500">This employee can't be deleted</p>
          <ul className="mt-1 text-sm text-red-400 space-y-0.5">
            {report.hardStops.map((s) => <li key={s.code}>• {s.message}</li>)}
          </ul>
        </div>
      )}

      {/* 1 ── Hand over open work */}
      <section className={`rounded-2xl p-5 ${card}`}>
        {sectionTitle(1, "Hand over open work",
          openBlocking.length === 0 ? okPill("All handed over") : warnPill(`${openBlocking.length} left`))}
        <p className={`text-xs mb-4 ${textSec}`}>
          This work would be left without an owner. Move each group to someone who can carry it on.
        </p>

        <div className="space-y-3">
          {openBlocking.map((item) => {
            const pick = picks[item.key] ?? "";
            const noReceivers = item.targets.length === 0 && !item.clearLabel;
            const msg = flash[item.key];
            return (
              <div key={item.key} className={`rounded-xl p-4 ${subtle}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className={`text-sm font-bold ${textPri}`}>{item.title}</p>
                    <p className={`text-xs mt-0.5 ${textSec}`}>{item.description}</p>
                  </div>
                  <span className="shrink-0 px-2 py-0.5 rounded-full text-[11px] font-black bg-red-500/15 text-red-500">
                    {item.count.toLocaleString("en-IN")}
                  </span>
                </div>
                {sampleList(item.sample, item.count)}

                {noReceivers ? (
                  <p className="mt-3 text-xs font-semibold text-amber-500">
                    No active {item.receivers} in {report.employee.organizationName ?? "this organization"}. Add or
                    activate one first, then come back.
                  </p>
                ) : (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <select
                      className={`${inputCls} !w-auto min-w-[240px] text-xs`}
                      value={pick}
                      onChange={(e) => setPicks((p) => ({ ...p, [item.key]: e.target.value }))}
                      disabled={transferring !== null}
                    >
                      <option value="">Choose who takes over…</option>
                      {item.clearLabel && <option value={NONE}>{item.clearLabel}</option>}
                      {item.targets.map((t) => (
                        <option key={t.id} value={String(t.id)}>{t.name} · {capitalize(t.role)}</option>
                      ))}
                    </select>
                    <button
                      onClick={() => transfer(item)}
                      disabled={!pick || transferring !== null}
                      className="px-4 py-2 rounded-xl text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer flex items-center gap-2"
                    >
                      {transferring === item.key && (
                        <span className="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      )}
                      Transfer all {item.count.toLocaleString("en-IN")}
                    </button>
                    <span className={`text-[11px] ${textSec}`}>Can go to: {item.receivers}</span>
                  </div>
                )}
                {msg && (
                  <p className={`mt-2 text-xs font-semibold ${msg.ok ? "text-emerald-500" : "text-red-500"}`}>{msg.text}</p>
                )}
              </div>
            );
          })}
        </div>

        {Object.entries(flash).filter(([k, v]) => v.ok && !openBlocking.some((b) => b.key === k)).map(([k, v]) => (
          <p key={k} className="mt-2 text-xs font-semibold text-emerald-500">✓ {v.text}</p>
        ))}

        {clearBlocking.length > 0 && (
          <p className={`mt-3 text-xs ${textSec}`}>
            Nothing open in: {clearBlocking.map((b) => b.title.toLowerCase()).join(" · ")}.
          </p>
        )}
      </section>

      {/* 2 ── Check before deleting */}
      <section className={`rounded-2xl p-5 ${card}`}>
        {sectionTitle(2, "Check before deleting",
          openChecks.length === 0 ? okPill("Nothing to check")
            : openChecks.every((c) => acks.has(c.key)) ? okPill("All checked")
              : warnPill(`${openChecks.filter((c) => !acks.has(c.key)).length} to tick`))}
        {openChecks.length > 0 && (
          <div className="space-y-3">
            {openChecks.map((c) => (
              <label key={c.key} className={`block rounded-xl p-4 cursor-pointer ${subtle}`}>
                <div className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    className="mt-1 w-4 h-4 accent-emerald-600 cursor-pointer"
                    checked={acks.has(c.key)}
                    onChange={(e) => setAcks((prev) => {
                      const n = new Set(prev);
                      if (e.target.checked) n.add(c.key); else n.delete(c.key);
                      return n;
                    })}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-3">
                      <p className={`text-sm font-bold ${textPri}`}>{c.title}</p>
                      <span className="shrink-0 px-2 py-0.5 rounded-full text-[11px] font-black bg-amber-500/15 text-amber-500">
                        {c.count.toLocaleString("en-IN")}
                      </span>
                    </div>
                    <p className={`text-xs mt-0.5 ${textSec}`}>{c.description}</p>
                    {sampleList(c.sample, c.count)}
                    <p className={`mt-2 text-xs font-semibold ${acks.has(c.key) ? "text-emerald-500" : textSec}`}>
                      {acks.has(c.key) ? "✓ Handled" : "Tick once you've handled this"}
                    </p>
                  </div>
                </div>
              </label>
            ))}
          </div>
        )}
        {clearChecks.length > 0 && (
          <p className={`mt-3 text-xs ${textSec}`}>
            Nothing found for: {clearChecks.map((c) => c.title.toLowerCase()).join(" · ")}.
          </p>
        )}
      </section>

      {/* 3 ── Kept as history */}
      <section className={`rounded-2xl p-5 ${card}`}>
        {sectionTitle(3, "Kept as history", <span className={`text-[11px] ${textSec}`}>Nothing here is deleted</span>)}
        {history.length === 0 ? (
          <p className={`text-xs ${textSec}`}>No recorded history for this employee.</p>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
            {history.map((h) => (
              <div key={h.key} className={`rounded-xl px-3 py-2.5 ${subtle}`}>
                <p className={`text-lg font-black ${textPri}`}>{h.count.toLocaleString("en-IN")}</p>
                <p className={`text-[11px] ${textSec}`}>{h.label}</p>
              </div>
            ))}
          </div>
        )}
        <p className={`mt-3 text-xs ${textSec}`}>
          These keep showing {name}'s name wherever they appear (reports, lead timelines, payroll).
        </p>
      </section>

      {/* 4 ── Removed with the employee */}
      <section className={`rounded-2xl p-5 ${card}`}>
        {sectionTitle(4, "Removed with the employee", null)}
        <ul className={`text-sm space-y-1 ${textSec}`}>
          <li>• Their sign-in: the email and password stop working</li>
          {removedItems.map((r) => (
            <li key={r.key}>• {r.label}: <span className={`font-semibold ${textPri}`}>{r.count.toLocaleString("en-IN")}</span></li>
          ))}
        </ul>
        <p className={`mt-3 text-xs ${textSec}`}>
          Their email and username become free, so the same person can be added again later as a new employee.
        </p>
      </section>

      {/* Confirm */}
      <section className={`rounded-2xl p-5 border ${isDark ? "bg-[#1C1C1E] border-red-500/30" : "bg-white border-red-200"}`}>
        <h3 className={`text-sm font-black mb-3 ${textPri}`}>Confirm deletion</h3>
        <div className="space-y-3">
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5 text-[#8E8E93]">
              Reason (kept in the audit log)
            </label>
            <textarea
              className={`${inputCls} min-h-[72px]`}
              maxLength={500}
              placeholder="e.g. Resigned on 15 Dec, last working day 19 Dec"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-wider mb-1.5 text-[#8E8E93]">
              Type <span className={textPri}>{name}</span> to confirm
            </label>
            <input
              className={inputCls}
              value={confirmName}
              onChange={(e) => setConfirmName(e.target.value)}
              placeholder={name}
              autoComplete="off"
            />
          </div>
        </div>

        {removeError && (
          <div className="mt-3 rounded-xl p-3 text-sm font-medium bg-red-500/10 border border-red-500/30 text-red-400">
            {removeError}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button
            onClick={remove}
            disabled={!!blockedReason || removing}
            className="px-5 py-2.5 rounded-xl text-[13px] font-bold bg-red-500 text-white hover:bg-red-600 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer flex items-center gap-2"
          >
            {removing && <span className="inline-block w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />}
            Delete employee
          </button>
          <button onClick={onBack} disabled={removing} className={btnSecondary}>Cancel</button>
          {blockedReason && <span className={`text-xs ${textSec}`}>{blockedReason}</span>}
        </div>
      </section>
    </div>
  );
}
