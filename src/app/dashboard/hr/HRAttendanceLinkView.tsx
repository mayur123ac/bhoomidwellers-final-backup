"use client";

/**
 * HRAttendanceLinkView — Link Attendance tab in the HR panel.
 *
 * Two sections:
 *   1. Employee Identity Links — link the same real person across two orgs
 *      so their attendance is shared.
 *   2. Attendance Sharing Rules — configure which org's attendance is
 *      projected to which.
 *
 * Polls /api/hr/attendance-links every 5 s for live sync.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// ── Types ─────────────────────────────────────────────────────────────────────

interface LinkedMember {
  id: number;
  username: string;
  orgName: string;
}

interface Employee {
  id: number;
  username: string;
  email: string | null;
  role: string;
  orgId: string;
  orgName: string;
  canonicalEmployeeId: string | null;
  linkedWith: LinkedMember[];
}

interface SharingRule {
  id: string;
  sourceOrgId: string;
  sourceOrgName: string;
  targetOrgId: string;
  targetOrgName: string;
  isActive: boolean;
  createdAt: string;
}

interface Org {
  id: string;
  name: string;
}

// ── Link Modal ────────────────────────────────────────────────────────────────

function LinkModal({
  isDark,
  source,
  employees,
  onConfirm,
  onClose,
  saving,
}: {
  isDark: boolean;
  source: Employee;
  employees: Employee[];
  onConfirm: (targetIds: number[]) => void;
  onClose: () => void;
  saving: boolean;
}) {
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const surface = isDark ? "bg-[#1C1C1E] border-[#38383A]" : "bg-white border-[#E5E5EA]";
  const textPri = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSec = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const inputCls = `w-full px-3 py-2 rounded-xl text-sm border outline-none ${
    isDark
      ? "bg-[#2C2C2E] border-[#38383A] text-white placeholder:text-[#58585A]"
      : "bg-white border-[#D1D1D6] text-[#1D1D1F] placeholder:text-[#C7C7CC]"
  }`;

  const candidates = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const alreadyLinked = new Set(source.linkedWith.map(m => m.id));
    alreadyLinked.add(source.id);
    return employees.filter(e =>
      e.orgId !== source.orgId &&
      !alreadyLinked.has(e.id) &&
      (
        !needle ||
        (e.username ?? "").toLowerCase().includes(needle) ||
        (e.email ?? "").toLowerCase().includes(needle) ||
        (e.orgName ?? "").toLowerCase().includes(needle)
      )
    );
  }, [employees, source, q]);

  const toggle = (id: number) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.5)", backdropFilter: "blur(4px)" }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className={`w-full max-w-md rounded-2xl p-6 flex flex-col gap-4 border ${surface}`} style={{ maxHeight: "80vh" }}>
        <div>
          <h3 className={`text-[15px] font-semibold tracking-tight ${textPri}`}>Link Attendance</h3>
          <p className={`text-xs mt-1 ${textSec}`}>
            Select one or more employees from other orgs who represent the same real person as{" "}
            <strong className={textPri}>{source.username}</strong> ({source.orgName}).
          </p>
        </div>

        <input
          className={inputCls}
          placeholder="Search name, email or org…"
          value={q}
          onChange={e => setQ(e.target.value)}
        />

        <div className={`overflow-y-auto rounded-xl border flex-1 min-h-[160px] ${isDark ? "border-[#38383A]" : "border-[#E5E5EA]"}`}>
          {candidates.length === 0 ? (
            <div className="flex items-center justify-center h-full py-8">
              <p className={`text-xs ${textSec}`}>No candidates found</p>
            </div>
          ) : (
            candidates.map((emp, i) => {
              const isChecked = selected.has(emp.id);
              return (
                <button
                  key={emp.id}
                  onClick={() => toggle(emp.id)}
                  className={`w-full text-left px-4 py-3 flex items-center gap-3 transition-colors ${
                    isChecked
                      ? isDark ? "bg-blue-500/10" : "bg-blue-50"
                      : isDark ? "hover:bg-[#2C2C2E]" : "hover:bg-[#F5F5F7]"
                  } ${i > 0 ? isDark ? "border-t border-[#38383A]" : "border-t border-[#E5E5EA]" : ""}`}
                >
                  {/* Checkbox */}
                  <span
                    className={`w-4 h-4 rounded border-2 flex-shrink-0 flex items-center justify-center transition-colors ${
                      isChecked ? "border-blue-500 bg-blue-500" : isDark ? "border-[#48484A]" : "border-[#D1D1D6]"
                    }`}
                  >
                    {isChecked && (
                      <svg width="8" height="8" viewBox="0 0 8 8" fill="none">
                        <path d="M1.5 4L3 5.5L6.5 2" stroke="white" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className={`text-[13px] font-medium truncate ${textPri}`}>{emp.username}</p>
                    <p className={`text-[11px] truncate ${textSec}`}>{emp.orgName} · {emp.role}</p>
                  </div>
                  {emp.canonicalEmployeeId && (
                    <span className={`text-[10px] px-2 py-0.5 rounded-full whitespace-nowrap flex-shrink-0 ${
                      isDark ? "bg-amber-500/10 text-amber-400" : "bg-amber-50 text-amber-600"
                    }`}>
                      Has link
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        {selected.size > 0 && (
          <p className={`text-[11px] ${isDark ? "text-blue-400" : "text-blue-600"}`}>
            {selected.size} employee{selected.size > 1 ? "s" : ""} selected
          </p>
        )}

        <div className="flex gap-2 justify-end pt-1">
          <button
            onClick={onClose}
            className={`px-4 py-2 rounded-xl text-[13px] font-medium transition-colors ${
              isDark ? "bg-[#2C2C2E] text-white hover:bg-[#38383A]" : "bg-[#F5F5F7] text-[#1D1D1F] hover:bg-[#E5E5EA]"
            }`}
          >
            Cancel
          </button>
          <button
            disabled={selected.size === 0 || saving}
            onClick={() => onConfirm(Array.from(selected))}
            className="px-4 py-2 rounded-xl text-[13px] font-medium bg-blue-500 text-white transition-opacity disabled:opacity-50"
          >
            {saving ? "Linking…" : `Link ${selected.size > 1 ? `${selected.size} employees` : "employee"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Add Sharing Rule Modal ────────────────────────────────────────────────────

function AddRuleModal({
  isDark,
  orgs,
  onConfirm,
  onClose,
  saving,
}: {
  isDark: boolean;
  orgs: Org[];
  onConfirm: (sourceOrgId: string, targetOrgId: string) => void;
  onClose: () => void;
  saving: boolean;
}) {
  const [sourceOrgId, setSourceOrgId] = useState("");
  const [targetOrgId, setTargetOrgId] = useState("");

  const surface = isDark ? "bg-[#1C1C1E] border-[#38383A]" : "bg-white border-[#E5E5EA]";
  const textPri = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSec = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const selectCls = `w-full px-3 py-2 rounded-xl text-[13px] border outline-none ${
    isDark ? "bg-[#2C2C2E] border-[#38383A] text-white" : "bg-white border-[#D1D1D6] text-[#1D1D1F]"
  }`;
  const disabled = !sourceOrgId || !targetOrgId || sourceOrgId === targetOrgId || saving;

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.5)", backdropFilter: "blur(4px)" }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className={`w-full max-w-sm rounded-2xl p-6 flex flex-col gap-4 border ${surface}`}>
        <div>
          <h3 className={`text-[15px] font-semibold tracking-tight ${textPri}`}>Add Sharing Rule</h3>
          <p className={`text-xs mt-1 ${textSec}`}>
            Attendance marked at the source org will be projected to the target org for linked employees.
          </p>
        </div>

        <div className="flex flex-col gap-3">
          <div>
            <label className={`text-[11px] font-medium uppercase tracking-wider block mb-1.5 ${textSec}`}>
              Source org (where employees mark attendance)
            </label>
            <select className={selectCls} value={sourceOrgId} onChange={e => setSourceOrgId(e.target.value)}>
              <option value="">Select organisation…</option>
              {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>
          <div>
            <label className={`text-[11px] font-medium uppercase tracking-wider block mb-1.5 ${textSec}`}>
              Target org (receives the projection)
            </label>
            <select className={selectCls} value={targetOrgId} onChange={e => setTargetOrgId(e.target.value)}>
              <option value="">Select organisation…</option>
              {orgs.filter(o => o.id !== sourceOrgId).map(o => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex gap-2 justify-end pt-1">
          <button
            onClick={onClose}
            className={`px-4 py-2 rounded-xl text-[13px] font-medium transition-colors ${
              isDark ? "bg-[#2C2C2E] text-white hover:bg-[#38383A]" : "bg-[#F5F5F7] text-[#1D1D1F] hover:bg-[#E5E5EA]"
            }`}
          >
            Cancel
          </button>
          <button
            disabled={disabled}
            onClick={() => onConfirm(sourceOrgId, targetOrgId)}
            className="px-4 py-2 rounded-xl text-[13px] font-medium bg-blue-500 text-white transition-opacity disabled:opacity-50"
          >
            {saving ? "Adding…" : "Add Rule"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Main View ─────────────────────────────────────────────────────────────────

export default function HRAttendanceLinkView({ isDark }: { isDark: boolean }) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [sharingRules, setSharingRules] = useState<SharingRule[]>([]);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [q, setQ] = useState("");
  const [orgFilter, setOrgFilter] = useState<string>("all");

  const [linkTarget, setLinkTarget] = useState<Employee | null>(null);
  const [addRuleOpen, setAddRuleOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const textPri = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSec = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const card = isDark ? "bg-[#1C1C1E] border border-[#38383A]" : "bg-white border border-[#E5E5EA] shadow-sm";
  const raised = isDark ? "bg-[#2C2C2E]" : "bg-[#F5F5F7]";
  const border = isDark ? "border-[#38383A]" : "border-[#E5E5EA]";
  const inputCls = `px-3 py-2 rounded-xl text-xs font-medium border outline-none ${
    isDark
      ? "bg-[#2C2C2E] border-[#38383A] text-white placeholder:text-[#58585A]"
      : "bg-white border-[#D1D1D6] text-[#1D1D1F] placeholder:text-[#C7C7CC]"
  }`;

  // ── Fetch ──────────────────────────────────────────────────────────────────

  const load = useCallback(async (quiet = false) => {
    try {
      const res = await fetch("/api/hr/attendance-links");
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      setEmployees(data.employees ?? []);
      setSharingRules(data.sharingRules ?? []);
      setOrgs(data.orgs ?? []);
      setError(null);
    } catch {
      if (!quiet) setError("Failed to load attendance link data.");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    pollRef.current = setInterval(() => load(true), 5000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [load]);

  // ── Toast ──────────────────────────────────────────────────────────────────

  const showToast = (msg: string, ok: boolean) => {
    setToast({ msg, ok });
    setTimeout(() => setToast(null), 3000);
  };

  // ── POST helper ────────────────────────────────────────────────────────────

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/hr/attendance-links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Failed");
    return data;
  };

  const handleLink = async (targetIds: number[]) => {
    if (!linkTarget || targetIds.length === 0) return;
    setSaving(true);
    try {
      // Link sequentially so the merge logic can chain canonical IDs correctly
      for (const targetId of targetIds) {
        await post({ action: "link", userIdA: linkTarget.id, userIdB: targetId });
      }
      const count = targetIds.length;
      showToast(
        count === 1 ? "Employee linked successfully" : `${count} employees linked successfully`,
        true
      );
      setLinkTarget(null);
      await load();
    } catch (err) {
      showToast((err as Error).message, false);
    } finally {
      setSaving(false);
    }
  };

  const handleUnlink = async (userId: number, username: string) => {
    setSaving(true);
    try {
      await post({ action: "unlink", userId });
      showToast(`${username} unlinked`, true);
      await load();
    } catch (err) {
      showToast((err as Error).message, false);
    } finally {
      setSaving(false);
    }
  };

  const handleAddRule = async (sourceOrgId: string, targetOrgId: string) => {
    setSaving(true);
    try {
      await post({ action: "add_rule", sourceOrgId, targetOrgId });
      showToast("Sharing rule added", true);
      setAddRuleOpen(false);
      await load();
    } catch (err) {
      showToast((err as Error).message, false);
    } finally {
      setSaving(false);
    }
  };

  const handleDeactivateRule = async (ruleId: string) => {
    setSaving(true);
    try {
      await post({ action: "deactivate_rule", ruleId });
      showToast("Rule deactivated", true);
      await load();
    } catch (err) {
      showToast((err as Error).message, false);
    } finally {
      setSaving(false);
    }
  };

  // ── Filtered employees ─────────────────────────────────────────────────────

  const orgOptions = useMemo(() => ["all", ...orgs.map(o => o.name)], [orgs]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return employees.filter(e => {
      if (orgFilter !== "all" && e.orgName !== orgFilter) return false;
      if (!needle) return true;
      return (
        (e.username ?? "").toLowerCase().includes(needle) ||
        (e.email ?? "").toLowerCase().includes(needle) ||
        (e.orgName ?? "").toLowerCase().includes(needle) ||
        e.role.toLowerCase().includes(needle)
      );
    });
  }, [employees, q, orgFilter]);

  // ── Render ─────────────────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="space-y-4 animate-pulse">
        <div className={`h-10 rounded-xl w-72 ${raised}`} />
        <div className={`h-80 rounded-2xl ${raised}`} />
        <div className={`h-48 rounded-2xl ${raised}`} />
      </div>
    );
  }

  if (error) {
    return (
      <div className={`rounded-2xl p-6 text-center ${card}`}>
        <p className="text-sm text-red-400">{error}</p>
        <button
          onClick={() => load()}
          className="mt-3 px-4 py-2 rounded-xl text-[13px] font-medium bg-blue-500 text-white"
        >
          Retry
        </button>
      </div>
    );
  }

  const linkedCount = employees.filter(e => e.canonicalEmployeeId).length;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <p className={`text-[10px] font-bold uppercase tracking-[0.2em] mb-1 ${isDark ? "text-emerald-400" : "text-emerald-600"}`}>
          HR Panel
        </p>
        <h2 className={`text-xl font-black ${textPri}`}>Link Attendance</h2>
        <p className={`text-sm mt-0.5 ${textSec}`}>
          Link the same person across organisations and configure attendance sharing rules.
        </p>
      </div>

      {/* Toast */}
      {toast && (
        <div className={`fixed top-4 right-4 z-[300] px-4 py-3 rounded-2xl text-[13px] font-medium shadow-lg ${
          toast.ok
            ? isDark ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400" : "bg-emerald-50 border border-emerald-200 text-emerald-700"
            : isDark ? "bg-red-500/10 border border-red-500/30 text-red-400" : "bg-red-50 border border-red-200 text-red-700"
        }`}>
          {toast.msg}
        </div>
      )}

      {/* Live sync */}
      <div className="flex items-center gap-2">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
        <span className={`text-[11px] ${textSec}`}>
          Live sync · updates every 5 s · {linkedCount} linked employee{linkedCount !== 1 ? "s" : ""}
        </span>
      </div>

      {/* ════ Section 1: Employee Identity Links ════ */}
      <div>
        <h3 className={`text-[13px] font-semibold mb-0.5 ${textPri}`}>Employee Identity Links</h3>
        <p className={`text-xs ${textSec}`}>
          Link the same real person across two organisations so their attendance is shared.
        </p>
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between">
        <input
          className={`${inputCls} w-64`}
          placeholder="Search name, email or role…"
          value={q}
          onChange={e => setQ(e.target.value)}
        />
        <div className="flex items-center gap-2 overflow-x-auto">
          {orgOptions.map(o => (
            <button
              key={o}
              onClick={() => setOrgFilter(o)}
              className={`px-3 py-1.5 rounded-full text-[11px] font-medium whitespace-nowrap transition-colors ${
                orgFilter === o
                  ? "bg-blue-500 text-white"
                  : isDark ? "bg-[#2C2C2E] text-[#98989D] hover:bg-[#38383A]" : "bg-[#F5F5F7] text-[#86868B] hover:bg-[#E5E5EA]"
              }`}
            >
              {o === "all" ? "All orgs" : o}
            </button>
          ))}
        </div>
      </div>

      <div className={`rounded-2xl ${card}`}>
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 gap-2">
            <p className={`text-sm font-medium ${textPri}`}>No employees found</p>
            <p className={`text-xs ${textSec}`}>Try a different filter.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr className={raised}>
                  {["Status", "Employee", "Organisation", "Role", "Linked With", ""].map(h => (
                    <th
                      key={h}
                      className={`text-left text-[11px] font-medium uppercase tracking-[0.06em] px-4 py-3 ${textSec} border-b ${border}`}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map((emp, i) => (
                  <tr key={emp.id} className={i > 0 ? `border-t ${border}` : ""}>
                    <td className="px-4 py-3">
                      {emp.canonicalEmployeeId ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-emerald-400/25" />
                          <span className="text-[11px] font-semibold text-emerald-400">Linked</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          <span className={`w-2 h-2 rounded-full border ${isDark ? "border-[#58585A]" : "border-[#C7C7CC]"}`} />
                          <span className={`text-[11px] ${textSec}`}>Not linked</span>
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <p className={`text-[13px] font-medium ${textPri}`}>{emp.username}</p>
                      {emp.email && <p className={`text-[11px] mt-0.5 ${textSec}`}>{emp.email}</p>}
                    </td>
                    <td className={`px-4 py-3 text-[12px] ${textSec}`}>{emp.orgName}</td>
                    <td className={`px-4 py-3 text-[12px] ${textPri}`}>{emp.role}</td>
                    <td className="px-4 py-3">
                      {emp.linkedWith.length > 0 ? (
                        <div className="flex flex-col gap-1">
                          {emp.linkedWith.map(m => (
                            <span key={m.id} className="text-[12px]">
                              <span className={`font-medium ${textPri}`}>{m.username}</span>{" "}
                              <span className={textSec}>@ {m.orgName}</span>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className={`text-[12px] ${textSec}`}>—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => setLinkTarget(emp)}
                          className="px-3 py-1.5 rounded-lg text-[11px] font-medium bg-blue-500/10 text-blue-400 hover:bg-blue-500/20 transition-colors"
                        >
                          Link
                        </button>
                        {emp.canonicalEmployeeId && (
                          <button
                            onClick={() => handleUnlink(emp.id, emp.username)}
                            disabled={saving}
                            className="px-3 py-1.5 rounded-lg text-[11px] font-medium bg-red-500/10 text-red-400 hover:bg-red-500/20 transition-colors disabled:opacity-50"
                          >
                            Unlink
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ════ Section 2: Attendance Sharing Rules ════ */}
      <div className="flex items-center justify-between">
        <div>
          <h3 className={`text-[13px] font-semibold mb-0.5 ${textPri}`}>Attendance Sharing Rules</h3>
          <p className={`text-xs ${textSec}`}>
            When a linked employee marks attendance at the source org, a projection appears in the target org.
          </p>
        </div>
        <button
          onClick={() => setAddRuleOpen(true)}
          className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-[12px] font-medium bg-blue-500 text-white hover:bg-blue-600 transition-colors"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
          Add Rule
        </button>
      </div>

      <div className={`rounded-2xl ${card}`}>
        {sharingRules.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 gap-2">
            <p className={`text-sm font-medium ${textPri}`}>No sharing rules</p>
            <p className={`text-xs ${textSec}`}>Add a rule to start projecting attendance across orgs.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr className={raised}>
                  {["Source Org", "Target Org", "Status", "Actions"].map(h => (
                    <th
                      key={h}
                      className={`text-left text-[11px] font-medium uppercase tracking-[0.06em] px-4 py-3 ${textSec} border-b ${border}`}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sharingRules.map((rule, i) => (
                  <tr key={rule.id} className={i > 0 ? `border-t ${border}` : ""}>
                    <td className={`px-4 py-3 text-[13px] font-medium ${textPri}`}>{rule.sourceOrgName}</td>
                    <td className={`px-4 py-3 text-[13px] ${textSec}`}>→ {rule.targetOrgName}</td>
                    <td className="px-4 py-3">
                      {rule.isActive ? (
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-400">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                          Active
                        </span>
                      ) : (
                        <span className={`text-[11px] ${textSec}`}>Inactive</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {rule.isActive && (
                        <button
                          onClick={() => handleDeactivateRule(rule.id)}
                          disabled={saving}
                          className="px-3 py-1.5 rounded-lg text-[11px] font-medium bg-red-500/10 text-red-400 hover:bg-red-500/20 transition-colors disabled:opacity-50"
                        >
                          Deactivate
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modals */}
      {linkTarget && (
        <LinkModal
          isDark={isDark}
          source={linkTarget}
          employees={employees}
          onConfirm={handleLink}
          onClose={() => setLinkTarget(null)}
          saving={saving}
        />
      )}
      {addRuleOpen && (
        <AddRuleModal
          isDark={isDark}
          orgs={orgs}
          onConfirm={handleAddRule}
          onClose={() => setAddRuleOpen(false)}
          saving={saving}
        />
      )}
    </div>
  );
}
