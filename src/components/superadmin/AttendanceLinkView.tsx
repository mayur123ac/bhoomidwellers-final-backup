"use client";

// components/superadmin/AttendanceLinkView.tsx
//
// Super Admin → "Link Attendance" tab.
//
// Two sections:
//   1. Employee Identity Links — table of every employee across all orgs, with
//      their canonical identity status and Link / Unlink controls.
//   2. Attendance Sharing Rules — which org's attendance is projected to which.
//
// Live sync: polls /api/platform/attendance-links every 5 s so the green dot
// reflects changes made by other operators without a manual refresh.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SuperAdminTheme } from "./theme";
import { tint } from "./theme";
import { Panel, SectionHead, SearchField, EmptyState } from "./ui";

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

// ── Helpers ───────────────────────────────────────────────────────────────────

function LinkedBadge({ t }: { t: SuperAdminTheme }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className="w-2 h-2 rounded-full flex-shrink-0"
        style={{ background: t.positive, boxShadow: `0 0 0 2px ${tint(t.positive, 0.25)}` }}
      />
      <span className="text-[11px] font-semibold" style={{ color: t.positive }}>Linked</span>
    </span>
  );
}

function UnlinkedBadge({ t }: { t: SuperAdminTheme }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className="w-2 h-2 rounded-full flex-shrink-0 border"
        style={{ borderColor: t.textMuted, background: "transparent" }}
      />
      <span className="text-[11px]" style={{ color: t.textMuted }}>Not linked</span>
    </span>
  );
}

// ── Link Modal ────────────────────────────────────────────────────────────────

function LinkModal({
  t,
  source,
  employees,
  onConfirm,
  onClose,
  saving,
}: {
  t: SuperAdminTheme;
  source: Employee;
  employees: Employee[];
  onConfirm: (targetId: number) => void;
  onClose: () => void;
  saving: boolean;
}) {
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<number | null>(null);

  // Candidates: different org, not already in the same canonical group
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

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.5)", backdropFilter: "blur(4px)" }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="w-full max-w-md rounded-2xl p-6 flex flex-col gap-4"
        style={{ background: t.surface, border: `1px solid ${t.border}`, maxHeight: "80vh" }}
      >
        {/* Header */}
        <div>
          <h3 className="text-[15px] font-semibold tracking-tight" style={{ color: t.text }}>
            Link Attendance
          </h3>
          <p className="text-[12px] mt-1" style={{ color: t.textMuted }}>
            Select an employee from another org who represents the same real person as{" "}
            <strong style={{ color: t.text }}>{source.username}</strong> ({source.orgName}).
          </p>
        </div>

        {/* Search */}
        <SearchField t={t} value={q} onChange={setQ} placeholder="Search name, email or org…" />

        {/* Candidate list */}
        <div
          className="overflow-y-auto rounded-xl border flex-1 min-h-[160px]"
          style={{ borderColor: t.border }}
        >
          {candidates.length === 0 ? (
            <div className="flex items-center justify-center h-full py-8">
              <p className="text-[12px]" style={{ color: t.textMuted }}>No candidates found</p>
            </div>
          ) : (
            candidates.map((emp, i) => (
              <button
                key={emp.id}
                onClick={() => setSelected(emp.id === selected ? null : emp.id)}
                className="w-full text-left px-4 py-3 flex items-center gap-3 transition-colors"
                style={{
                  borderTop: i === 0 ? "none" : `1px solid ${t.border}`,
                  background: selected === emp.id ? tint(t.accent, 0.08) : "transparent",
                }}
                onMouseEnter={e => { if (selected !== emp.id) e.currentTarget.style.background = t.hover; }}
                onMouseLeave={e => { if (selected !== emp.id) e.currentTarget.style.background = "transparent"; }}
              >
                {/* Selection indicator */}
                <span
                  className="w-4 h-4 rounded-full border-2 flex-shrink-0 flex items-center justify-center transition-colors"
                  style={{
                    borderColor: selected === emp.id ? t.accent : t.border,
                    background: selected === emp.id ? t.accent : "transparent",
                  }}
                >
                  {selected === emp.id && (
                    <svg width="8" height="8" viewBox="0 0 8 8" fill="white">
                      <path d="M1.5 4L3 5.5L6.5 2" stroke="white" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" fill="none"/>
                    </svg>
                  )}
                </span>

                <div className="min-w-0 flex-1">
                  <p className="text-[13px] font-medium truncate" style={{ color: t.text }}>{emp.username}</p>
                  <p className="text-[11px] truncate" style={{ color: t.textMuted }}>
                    {emp.orgName} · {emp.role}
                  </p>
                </div>

                {emp.canonicalEmployeeId && (
                  <span
                    className="text-[10px] px-2 py-0.5 rounded-full whitespace-nowrap flex-shrink-0"
                    style={{ background: tint(t.warning, 0.12), color: t.warning }}
                  >
                    Has link
                  </span>
                )}
              </button>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="flex gap-2 justify-end pt-1">
          <button
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-[13px] font-medium transition-colors"
            style={{ color: t.text, background: t.raised }}
          >
            Cancel
          </button>
          <button
            disabled={!selected || saving}
            onClick={() => selected && onConfirm(selected)}
            className="px-4 py-2 rounded-xl text-[13px] font-medium transition-opacity"
            style={{
              background: t.accent,
              color: "#fff",
              opacity: !selected || saving ? 0.5 : 1,
            }}
          >
            {saving ? "Linking…" : "Confirm Link"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Add Sharing Rule Modal ────────────────────────────────────────────────────

function AddRuleModal({
  t,
  orgs,
  onConfirm,
  onClose,
  saving,
}: {
  t: SuperAdminTheme;
  orgs: Org[];
  onConfirm: (sourceOrgId: string, targetOrgId: string) => void;
  onClose: () => void;
  saving: boolean;
}) {
  const [sourceOrgId, setSourceOrgId] = useState("");
  const [targetOrgId, setTargetOrgId] = useState("");

  return (
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.5)", backdropFilter: "blur(4px)" }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="w-full max-w-sm rounded-2xl p-6 flex flex-col gap-4"
        style={{ background: t.surface, border: `1px solid ${t.border}` }}
      >
        <h3 className="text-[15px] font-semibold tracking-tight" style={{ color: t.text }}>
          Add Sharing Rule
        </h3>
        <p className="text-[12px] -mt-2" style={{ color: t.textMuted }}>
          Attendance marked at the source org will be projected to the target org for linked employees.
        </p>

        <div className="flex flex-col gap-3">
          <div>
            <label className="text-[11px] font-medium uppercase tracking-wider block mb-1.5" style={{ color: t.textMuted }}>
              Source org (where employees mark attendance)
            </label>
            <select
              value={sourceOrgId}
              onChange={e => setSourceOrgId(e.target.value)}
              className="w-full px-3 py-2 rounded-xl text-[13px] border outline-none"
              style={{ background: t.raised, borderColor: t.border, color: t.text }}
            >
              <option value="">Select organisation…</option>
              {orgs.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </div>

          <div>
            <label className="text-[11px] font-medium uppercase tracking-wider block mb-1.5" style={{ color: t.textMuted }}>
              Target org (receives the projection)
            </label>
            <select
              value={targetOrgId}
              onChange={e => setTargetOrgId(e.target.value)}
              className="w-full px-3 py-2 rounded-xl text-[13px] border outline-none"
              style={{ background: t.raised, borderColor: t.border, color: t.text }}
            >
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
            className="px-4 py-2 rounded-xl text-[13px] font-medium"
            style={{ color: t.text, background: t.raised }}
          >
            Cancel
          </button>
          <button
            disabled={!sourceOrgId || !targetOrgId || sourceOrgId === targetOrgId || saving}
            onClick={() => onConfirm(sourceOrgId, targetOrgId)}
            className="px-4 py-2 rounded-xl text-[13px] font-medium"
            style={{
              background: t.accent,
              color: "#fff",
              opacity: (!sourceOrgId || !targetOrgId || sourceOrgId === targetOrgId || saving) ? 0.5 : 1,
            }}
          >
            {saving ? "Adding…" : "Add Rule"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Main View ─────────────────────────────────────────────────────────────────

export default function AttendanceLinkView({ t }: { t: SuperAdminTheme }) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [sharingRules, setSharingRules] = useState<SharingRule[]>([]);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [q, setQ] = useState("");
  const [orgFilter, setOrgFilter] = useState<string>("all");

  const [linkTarget, setLinkTarget] = useState<Employee | null>(null); // employee being linked
  const [addRuleOpen, setAddRuleOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ msg: string; ok: boolean } | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // ── Fetch ──────────────────────────────────────────────────────────────────

  const fetch = useCallback(async (quiet = false) => {
    try {
      const res = await window.fetch("/api/platform/attendance-links");
      if (!res.ok) throw new Error(await res.text());
      const data = await res.json();
      setEmployees(data.employees ?? []);
      setSharingRules(data.sharingRules ?? []);
      setOrgs(data.orgs ?? []);
      setError(null);
    } catch (err) {
      if (!quiet) setError("Failed to load data");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetch();
    pollRef.current = setInterval(() => fetch(true), 5000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [fetch]);

  // ── Toast ──────────────────────────────────────────────────────────────────

  const showToast = (msg: string, ok: boolean) => {
    setToast({ msg, ok });
    setTimeout(() => setToast(null), 3000);
  };

  // ── POST helper ────────────────────────────────────────────────────────────

  const post = async (body: Record<string, unknown>) => {
    const res = await window.fetch("/api/platform/attendance-links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.success) throw new Error(data.message || "Failed");
    return data;
  };

  // ── Link ───────────────────────────────────────────────────────────────────

  const handleLink = async (targetId: number) => {
    if (!linkTarget) return;
    setSaving(true);
    try {
      await post({ action: "link", userIdA: linkTarget.id, userIdB: targetId });
      showToast("Employees linked successfully", true);
      setLinkTarget(null);
      await fetch();
    } catch (err) {
      showToast((err as Error).message, false);
    } finally {
      setSaving(false);
    }
  };

  // ── Unlink ─────────────────────────────────────────────────────────────────

  const handleUnlink = async (userId: number, username: string) => {
    setSaving(true);
    try {
      await post({ action: "unlink", userId });
      showToast(`${username} unlinked`, true);
      await fetch();
    } catch (err) {
      showToast((err as Error).message, false);
    } finally {
      setSaving(false);
    }
  };

  // ── Add rule ───────────────────────────────────────────────────────────────

  const handleAddRule = async (sourceOrgId: string, targetOrgId: string) => {
    setSaving(true);
    try {
      await post({ action: "add_rule", sourceOrgId, targetOrgId });
      showToast("Sharing rule added", true);
      setAddRuleOpen(false);
      await fetch();
    } catch (err) {
      showToast((err as Error).message, false);
    } finally {
      setSaving(false);
    }
  };

  // ── Deactivate rule ────────────────────────────────────────────────────────

  const handleDeactivateRule = async (ruleId: string) => {
    setSaving(true);
    try {
      await post({ action: "deactivate_rule", ruleId });
      showToast("Rule deactivated", true);
      await fetch();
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
        <div className="h-10 rounded-xl w-72" style={{ background: t.surface }} />
        <div className="h-80 rounded-2xl" style={{ background: t.surface }} />
        <div className="h-48 rounded-2xl" style={{ background: t.surface }} />
      </div>
    );
  }

  if (error) {
    return (
      <Panel t={t} className="px-5 py-6 text-center">
        <p className="text-[13px]" style={{ color: t.danger }}>{error}</p>
        <button
          onClick={() => fetch()}
          className="mt-3 px-4 py-2 rounded-xl text-[13px] font-medium"
          style={{ background: t.accent, color: "#fff" }}
        >
          Retry
        </button>
      </Panel>
    );
  }

  const linkedCount = employees.filter(e => e.canonicalEmployeeId).length;

  return (
    <div className="space-y-6">
      {/* ── Toast ── */}
      {toast && (
        <div
          className="fixed top-4 right-4 z-[300] px-4 py-3 rounded-2xl text-[13px] font-medium shadow-lg"
          style={{
            background: toast.ok ? tint(t.positive, 0.12) : tint(t.danger, 0.12),
            border: `1px solid ${toast.ok ? tint(t.positive, 0.3) : tint(t.danger, 0.3)}`,
            color: toast.ok ? t.positive : t.danger,
          }}
        >
          {toast.msg}
        </div>
      )}

      {/* ── Live sync indicator ── */}
      <div className="flex items-center gap-2">
        <span className="w-1.5 h-1.5 rounded-full" style={{ background: t.positive }} />
        <span className="text-[11px]" style={{ color: t.textMuted }}>
          Live sync · updates every 5 s · {linkedCount} linked employee{linkedCount !== 1 ? "s" : ""}
        </span>
      </div>

      {/* ════ Section 1: Employee Identity Links ════ */}
      <SectionHead
        t={t}
        title="Employee Identity Links"
        sub="Link the same real person across two organisations so their attendance is shared."
      />

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between">
        <SearchField t={t} value={q} onChange={setQ} placeholder="Search name, email or role…" />
        <div className="flex items-center gap-2 overflow-x-auto">
          {orgOptions.map(o => (
            <button
              key={o}
              onClick={() => setOrgFilter(o)}
              className="px-3 py-1.5 rounded-full text-[11px] font-medium whitespace-nowrap transition-colors"
              style={{
                background: orgFilter === o ? t.accent : t.raised,
                color: orgFilter === o ? "#fff" : t.textMuted,
              }}
            >
              {o === "all" ? "All orgs" : o}
            </button>
          ))}
        </div>
      </div>

      <Panel t={t}>
        {filtered.length === 0 ? (
          <EmptyState t={t} title="No employees found" sub="Try a different filter." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr style={{ background: t.raised }}>
                  {["Status", "Employee", "Organisation", "Role", "Linked With", ""].map(h => (
                    <th
                      key={h}
                      className="text-left text-[11px] font-medium uppercase tracking-[0.06em] px-4 py-3"
                      style={{ color: t.textMuted, borderBottom: `1px solid ${t.border}` }}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filtered.map((emp, i) => (
                  <tr
                    key={emp.id}
                    style={{ borderTop: i === 0 ? "none" : `1px solid ${t.border}` }}
                  >
                    {/* Status */}
                    <td className="px-4 py-3">
                      {emp.canonicalEmployeeId
                        ? <LinkedBadge t={t} />
                        : <UnlinkedBadge t={t} />
                      }
                    </td>

                    {/* Employee */}
                    <td className="px-4 py-3">
                      <p className="text-[13px] font-medium" style={{ color: t.text }}>{emp.username}</p>
                      {emp.email && (
                        <p className="text-[11px] mt-0.5" style={{ color: t.textMuted }}>{emp.email}</p>
                      )}
                    </td>

                    {/* Org */}
                    <td className="px-4 py-3 text-[12px]" style={{ color: t.textMuted }}>
                      {emp.orgName}
                    </td>

                    {/* Role */}
                    <td className="px-4 py-3 text-[12px]" style={{ color: t.text }}>
                      {emp.role}
                    </td>

                    {/* Linked with */}
                    <td className="px-4 py-3">
                      {emp.linkedWith.length > 0 ? (
                        <div className="flex flex-col gap-1">
                          {emp.linkedWith.map(m => (
                            <span key={m.id} className="text-[12px]" style={{ color: t.text }}>
                              <span className="font-medium">{m.username}</span>{" "}
                              <span style={{ color: t.textMuted }}>@ {m.orgName}</span>
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-[12px]" style={{ color: t.textMuted }}>—</span>
                      )}
                    </td>

                    {/* Actions */}
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <button
                          onClick={() => setLinkTarget(emp)}
                          className="px-3 py-1.5 rounded-lg text-[11px] font-medium transition-colors"
                          style={{ background: tint(t.accent, 0.1), color: t.accent }}
                          onMouseEnter={e => e.currentTarget.style.background = tint(t.accent, 0.18)}
                          onMouseLeave={e => e.currentTarget.style.background = tint(t.accent, 0.1)}
                        >
                          Link
                        </button>
                        {emp.canonicalEmployeeId && (
                          <button
                            onClick={() => handleUnlink(emp.id, emp.username)}
                            disabled={saving}
                            className="px-3 py-1.5 rounded-lg text-[11px] font-medium transition-colors"
                            style={{ background: tint(t.danger, 0.08), color: t.danger }}
                            onMouseEnter={e => e.currentTarget.style.background = tint(t.danger, 0.15)}
                            onMouseLeave={e => e.currentTarget.style.background = tint(t.danger, 0.08)}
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
      </Panel>

      {/* ════ Section 2: Attendance Sharing Rules ════ */}
      <SectionHead
        t={t}
        title="Attendance Sharing Rules"
        sub="When a linked employee marks attendance at the source org, a projection appears in the target org."
        right={
          <button
            onClick={() => setAddRuleOpen(true)}
            className="px-3.5 py-2 rounded-xl text-[12px] font-medium flex items-center gap-1.5"
            style={{ background: t.accent, color: "#fff" }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
            Add Rule
          </button>
        }
      />

      <Panel t={t}>
        {sharingRules.length === 0 ? (
          <EmptyState t={t} title="No sharing rules" sub="Add a rule to start projecting attendance across orgs." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead>
                <tr style={{ background: t.raised }}>
                  {["Source Org", "Target Org", "Status", "Actions"].map(h => (
                    <th
                      key={h}
                      className="text-left text-[11px] font-medium uppercase tracking-[0.06em] px-4 py-3"
                      style={{ color: t.textMuted, borderBottom: `1px solid ${t.border}` }}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sharingRules.map((rule, i) => (
                  <tr key={rule.id} style={{ borderTop: i === 0 ? "none" : `1px solid ${t.border}` }}>
                    <td className="px-4 py-3 text-[13px] font-medium" style={{ color: t.text }}>
                      {rule.sourceOrgName}
                    </td>
                    <td className="px-4 py-3 text-[13px]" style={{ color: t.textMuted }}>
                      → {rule.targetOrgName}
                    </td>
                    <td className="px-4 py-3">
                      {rule.isActive ? (
                        <span
                          className="inline-flex items-center gap-1.5 text-[11px] font-semibold"
                          style={{ color: t.positive }}
                        >
                          <span className="w-1.5 h-1.5 rounded-full" style={{ background: t.positive }} />
                          Active
                        </span>
                      ) : (
                        <span className="text-[11px]" style={{ color: t.textMuted }}>Inactive</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {rule.isActive && (
                        <button
                          onClick={() => handleDeactivateRule(rule.id)}
                          disabled={saving}
                          className="px-3 py-1.5 rounded-lg text-[11px] font-medium transition-colors"
                          style={{ background: tint(t.danger, 0.08), color: t.danger }}
                          onMouseEnter={e => e.currentTarget.style.background = tint(t.danger, 0.15)}
                          onMouseLeave={e => e.currentTarget.style.background = tint(t.danger, 0.08)}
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
      </Panel>

      {/* ── Modals ── */}
      {linkTarget && (
        <LinkModal
          t={t}
          source={linkTarget}
          employees={employees}
          onConfirm={handleLink}
          onClose={() => setLinkTarget(null)}
          saving={saving}
        />
      )}

      {addRuleOpen && (
        <AddRuleModal
          t={t}
          orgs={orgs}
          onConfirm={handleAddRule}
          onClose={() => setAddRuleOpen(false)}
          saving={saving}
        />
      )}
    </div>
  );
}
