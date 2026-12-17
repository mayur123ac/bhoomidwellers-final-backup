"use client";
// SiteVisitInsightsForm — single-scroll data-entry experience.
// Closing with unsaved changes shows a 3-option guard: Save as Draft / Submit / Discard.
// Submitted reports are permanently immutable. Existing drafts are auto-resumed on open.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FaChevronDown, FaChevronUp, FaPlus, FaTrash, FaTimes, FaHistory, FaBuilding } from "react-icons/fa";
import * as SV from "@/lib/siteVisitInsights";
import type { FlatEntry, Money, Opt, ReportInput } from "@/lib/siteVisitInsights";
import { registerNavGuard, unregisterNavGuard } from "@/lib/navGuard";

const ThemeCtx = React.createContext(false);

type Theme = Record<string, any>;
type Unit = { id: number; project_id: number | null; project_name: string; tower: string; wing: string | null; flat_no: string; unit_type: string; floor: number; status: string };
type Options = { projects: { id: number; name: string }[]; units: Unit[]; employees: { id: number; name: string; role: string }[] };
type Dto = {
  id: number; status: "draft" | "submitted"; createdBy: { id: number | null; name: string }; supervisorName: string | null;
  updatedAt: string; submittedAt: string | null; canEdit: boolean; financialsVisible: boolean; report: ReportInput;
  internalVisible?: boolean;
  priceHistory: { id: number; field: string; flatLabel: string | null; old: Money; new: Money; changedBy: string; changedAt: string }[];
  linkedReminder?: { id: number; reminderType: string; remindAt: string; status: string; note: string | null } | null;
};
type LeadInfo = { id: number; name: string; enquirySource: string | null; preferredLocation: string | null; locked: boolean };
type ListData = {
  lead: LeadInfo; reports: Dto[];
  permissions: { canCreate: boolean; canSeeFinancials: boolean; canSeeInternal?: boolean };
  suggestedVisitCount: number;
};

export interface SiteVisitInsightsFormProps {
  leadId: number;
  currentUserId?: number | null;
  isDark: boolean;
  theme: Theme;
  onClose: () => void;
  onSubmitted?: (message: string) => void;
}

const unitTypeToConfig = (t: string | null | undefined) => {
  const m = String(t ?? "").toLowerCase().match(/(\d)(?:\.(5))?\s*bhk/);
  if (!m) return null;
  const key = m[2] ? `${m[1]}_5bhk` : `${m[1]}bhk`;
  return SV.CONFIGURATIONS.some((c) => c.value === key) ? key : null;
};
const unitWing = (u: Unit) => u.wing || u.tower || "";
const fmtMoney = (m: Money) => (m.amount == null ? "—" : `${m.amount} ${m.unit === "crore" ? "Cr" : m.unit === "thousand" ? "K" : "L"}`);
const FIELD_LABEL: Record<string, string> = {
  quoted_price: "Quoted price", customer_offer: "Customer offer",
  customer_budget: "Customer budget", own_contribution: "Own contribution",
};

// ── Styles ──────────────────────────────────────────────────────────────────
function useStyles(isDark: boolean, theme: Theme) {
  return useMemo(() => {
    const surface = `text-xs rounded-lg border outline-none transition-colors focus:ring-2 ${isDark
      ? "bg-white/[0.04] border-white/10 text-white placeholder-gray-500 hover:border-white/20 focus:border-[#d946a8]/60 focus:ring-[#d946a8]/15"
      : "bg-white border-black/10 text-gray-900 placeholder-gray-400 hover:border-black/20 focus:border-[#9E217B]/50 focus:ring-[#9E217B]/10"} disabled:opacity-60 disabled:cursor-not-allowed`;
    const control = `${surface} h-9 min-h-9 px-3 py-0 leading-9`;
    return {
      input: `${control} w-full min-w-0`,
      textarea: `${surface} w-full min-w-0 px-3 py-2 min-h-[64px] resize-y leading-relaxed`,
      select: `${control} w-full min-w-0 appearance-none pr-8 truncate cursor-pointer ${isDark ? "[color-scheme:dark]" : ""}`,
      amount: `${control} w-full min-w-0 tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none`,
      label: `block text-[10px] font-semibold uppercase tracking-wide mb-1.5 ${isDark ? "text-gray-400" : "text-gray-500"}`,
      pill: (on: boolean) => `px-3 py-1.5 rounded-full text-[11px] font-medium border transition-colors select-none ${on
        ? isDark ? "bg-[#9E217B]/25 border-[#d946a8]/60 text-[#f0a8d8]" : "bg-[#9E217B]/10 border-[#9E217B]/50 text-[#9E217B]"
        : isDark ? "bg-white/[0.03] border-white/10 text-gray-300 hover:bg-white/[0.07]" : "bg-white border-black/10 text-gray-700 hover:bg-black/[0.03]"}`,
      card: `rounded-2xl border ${isDark ? "bg-white/[0.02] border-white/10" : "bg-white border-black/[0.07]"}`,
      text: theme.text ?? (isDark ? "text-white" : "text-gray-900"),
      muted: theme.textMuted ?? (isDark ? "text-gray-400" : "text-gray-500"),
      error: "text-[10px] text-red-500 mt-1",
    };
  }, [isDark, theme]);
}
type S = ReturnType<typeof useStyles>;

// ── Small controls ──────────────────────────────────────────────────────────
function Field({ label, error, children, s, hint }: { label: string; error?: string; children: React.ReactNode; s: S; hint?: string }) {
  return (
    <div className="min-w-0">
      <span className={s.label}>{label}{hint && <span className="normal-case font-normal opacity-70"> · {hint}</span>}</span>
      {children}
      {error && <p className={s.error} role="alert">{error}</p>}
    </div>
  );
}

function Radio({ value, options, onChange, s, disabled, name }: { value: string | null; options: Opt[]; onChange: (v: string | null) => void; s: S; disabled?: boolean; name: string }) {
  return (
    <div role="radiogroup" aria-label={name} className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} disabled={disabled}
          onClick={() => onChange(value === o.value ? null : o.value)} className={`${s.pill(value === o.value)} ${disabled ? "cursor-default" : "cursor-pointer"}`}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Checks({ value, options, onToggle, s, disabled, name }: { value: string[]; options: Opt[]; onToggle: (v: string) => void; s: S; disabled?: boolean; name: string }) {
  return (
    <div role="group" aria-label={name} className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <button key={o.value} type="button" role="checkbox" aria-checked={value.includes(o.value)} disabled={disabled}
          onClick={() => onToggle(o.value)} className={`${s.pill(value.includes(o.value))} ${disabled ? "cursor-default" : "cursor-pointer"}`}>
          {value.includes(o.value) && <span aria-hidden="true">✓ </span>}{o.label}
        </button>
      ))}
    </div>
  );
}

const toggle = (arr: string[], v: string) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
const numOrNull = (raw: string) => (raw.trim() === "" ? null : Number(raw));

/**
 * Custom-styled dropdown — replaces native <select> so the panel matches the
 * form's dark/light theme. Renders via a fixed-position portal so it is never
 * clipped by the scrollable Shell container.
 */
function Select({ s, className = "", children, disabled, value, onChange, "aria-label": ariaLabel }: React.SelectHTMLAttributes<HTMLSelectElement> & { s: S }) {
  const isDark = React.useContext(ThemeCtx);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0, width: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const opts = useMemo((): { value: string; label: string }[] => {
    const result: { value: string; label: string }[] = [];
    React.Children.forEach(children, (child) => {
      if (React.isValidElement(child)) {
        const p = child.props as { value?: unknown; children?: React.ReactNode };
        result.push({ value: String(p.value ?? ""), label: String(p.children ?? "") });
      }
    });
    return result;
  }, [children]);

  const selOpt = opts.find((o) => o.value === String(value ?? ""));
  const isPlaceholder = !selOpt?.value;

  const openPanel = () => {
    if (disabled) return;
    if (!open) {
      const r = triggerRef.current?.getBoundingClientRect();
      if (r) setPos({ top: r.bottom + 4, left: r.left, width: r.width });
      setOpen(true);
    } else {
      setOpen(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!triggerRef.current?.contains(e.target as Node) && !panelRef.current?.contains(e.target as Node))
        setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const h = (e: Event) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    window.addEventListener("scroll", h, true);
    window.addEventListener("resize", h);
    return () => { window.removeEventListener("scroll", h, true); window.removeEventListener("resize", h); };
  }, [open]);

  const pick = (v: string) => {
    onChange?.({ target: { value: v } } as React.ChangeEvent<HTMLSelectElement>);
    setOpen(false);
  };

  const handleKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { setOpen(false); return; }
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPanel(); return; }
    if (!open) return;
    const cur = opts.findIndex((o) => o.value === String(value ?? ""));
    if (e.key === "ArrowDown") { e.preventDefault(); const n = opts[Math.min(cur + 1, opts.length - 1)]; if (n) pick(n.value); }
    if (e.key === "ArrowUp") { e.preventDefault(); const n = opts[Math.max(cur - 1, 0)]; if (n) pick(n.value); }
  };

  return (
    <div className={`relative min-w-0 ${className}`}>
      <button ref={triggerRef} type="button" disabled={disabled} onClick={openPanel} onKeyDown={handleKey}
        aria-label={ariaLabel as string | undefined} aria-haspopup="listbox" aria-expanded={open}
        className={`${s.select} w-full flex items-center ${isPlaceholder ? "opacity-60" : ""}`}>
        <span className="flex-1 min-w-0 truncate text-left">{selOpt?.label ?? ""}</span>
      </button>
      <FaChevronDown aria-hidden className={`pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[9px] ${s.muted} transition-transform duration-150 ${open ? "rotate-180" : ""}`} />

      {open && typeof document !== "undefined" && createPortal(
        <div ref={panelRef} role="listbox" aria-label={ariaLabel as string | undefined}
          style={{ position: "fixed", top: pos.top, left: pos.left, width: pos.width, zIndex: 9999 }}
          className={`rounded-xl border overflow-hidden ${isDark ? "bg-[#2C2C2E] border-white/15 shadow-[0_8px_40px_rgba(0,0,0,0.65)]" : "bg-white border-black/10 shadow-[0_8px_40px_rgba(0,0,0,0.14)]"}`}>
          <div className="max-h-52 overflow-y-auto custom-scrollbar py-1">
            {opts.map((opt, i) => {
              const sel = opt.value === String(value ?? "");
              return (
                <button key={`${i}-${opt.value}`} type="button" role="option" aria-selected={sel} onClick={() => pick(opt.value)}
                  className={`w-full text-left px-3 py-2 text-xs transition-colors ${sel
                    ? isDark ? "bg-[#9E217B]/25 text-[#f0a8d8] font-semibold" : "bg-[#9E217B]/10 text-[#9E217B] font-semibold"
                    : !opt.value
                      ? isDark ? "text-gray-500 hover:bg-white/[0.05]" : "text-gray-400 hover:bg-black/[0.03]"
                      : isDark ? "text-gray-200 hover:bg-white/[0.07]" : "text-gray-800 hover:bg-black/[0.04]"}`}>
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

function AmountUnit({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-[minmax(96px,0.8fr)_minmax(76px,1.5fr)] gap-2">{children}</div>;
}

function MoneyInput({ value, onChange, units, s, disabled, label }: { value: Money; onChange: (m: Money) => void; units: Opt[]; s: S; disabled?: boolean; label: string }) {
  return (
    <AmountUnit>
      <input type="number" inputMode="decimal" min={0} step="0.01" aria-label={label} disabled={disabled} placeholder="0"
        value={value.amount ?? ""} onChange={(e) => onChange({ amount: numOrNull(e.target.value), unit: value.unit ?? units[0].value })}
        className={s.amount} />
      <Select s={s} aria-label={`${label} unit`} disabled={disabled} value={value.unit ?? units[0].value}
        onChange={(e) => onChange({ ...value, unit: e.target.value })}>
        {units.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
      </Select>
    </AmountUnit>
  );
}

// Non-collapsible group — replaces the old Section component (which had broken
// open/onToggle props that were never wired up).
function Group({ title, children, s, isDark }: { title: string; children: React.ReactNode; s: S; isDark: boolean }) {
  return (
    <div className={`rounded-2xl border ${isDark ? "bg-white/[0.02] border-white/10" : "bg-white border-black/[0.07]"}`}>
      <div className="px-4 pt-3.5 pb-1">
        <h4 className={`text-[12px] font-semibold tracking-tight ${s.text}`}>{title}</h4>
      </div>
      <div className="@container px-4 pb-4 flex flex-col gap-3.5">{children}</div>
    </div>
  );
}

// Confirmation modal shown before the final submit API call.
function ConfirmModal({ form, internalVisible, s, isDark, theme, busy, onCancel, onConfirm }: {
  form: ReportInput; internalVisible: boolean; s: S; isDark: boolean; theme: Theme;
  busy: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const flatsSummary = form.flats
    .filter((f) => f.configuration || f.flatNo || f.inventoryUnitId)
    .map((f) => [SV.labelOf(SV.CONFIGURATIONS, f.configuration), [f.wing, f.flatNo].filter(Boolean).join("-")].filter(Boolean).join(" "))
    .join(", ") || "—";

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-6 bg-black/50 backdrop-blur-sm">
      <div className={`w-full max-w-sm rounded-2xl border p-5 flex flex-col gap-4 ${isDark ? "bg-[#1C1C1E] border-white/15 shadow-2xl" : "bg-white border-black/10 shadow-2xl"}`}>
        <div>
          <h3 className={`text-[14px] font-bold mb-0.5 ${s.text}`}>Submit this report?</h3>
          <p className={`text-[11px] ${s.muted}`}>Once submitted, the report cannot be changed.</p>
        </div>
        <dl className={`rounded-xl px-3 py-2.5 flex flex-col gap-1.5 ${isDark ? "bg-white/[0.04]" : "bg-black/[0.03]"}`}>
          <ConfirmRow label="Date" value={form.visitDate} s={s} />
          {form.projectName && <ConfirmRow label="Project" value={form.projectName} s={s} />}
          <ConfirmRow label="Flats shown" value={flatsSummary} s={s} />
          {internalVisible && form.smAssessment && <ConfirmRow label="Assessment" value={SV.labelOf(SV.ASSESSMENTS, form.smAssessment)} s={s} />}
          {form.nextAction && <ConfirmRow label="Next action" value={SV.labelOf(SV.NEXT_ACTIONS, form.nextAction)} s={s} />}
          {form.nextVisitPlanned && form.nextVisitAt && (
            <ConfirmRow label="Next visit"
              value={new Date(form.nextVisitAt).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })} s={s} />
          )}
        </dl>
        <div className="flex gap-2 justify-end pt-1">
          <button type="button" onClick={onCancel} disabled={busy}
            className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-50 border ${isDark ? "border-white/15 text-white hover:bg-white/5" : "border-black/10 text-gray-800 hover:bg-black/[0.03]"}`}>
            Cancel
          </button>
          <button type="button" onClick={onConfirm} disabled={busy}
            className={`px-5 py-2 rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50 ${theme.btnPrimary}`}>
            {busy ? "Submitting…" : "Confirm & Submit"}
          </button>
        </div>
      </div>
    </div>
  );
}

function ConfirmRow({ label, value, s }: { label: string; value: string; s: S }) {
  return (
    <div className="flex gap-2 text-[11px] min-w-0">
      <dt className={`w-24 shrink-0 ${s.muted}`}>{label}</dt>
      <dd className={`flex-1 min-w-0 truncate ${s.text}`}>{value}</dd>
    </div>
  );
}

// ── Main component ───────────────────────────────────────────────────────────
export default function SiteVisitInsightsForm({ leadId, currentUserId, isDark, theme, onClose, onSubmitted }: SiteVisitInsightsFormProps) {
  const s = useStyles(isDark, theme);
  const [data, setData] = useState<ListData | null>(null);
  const [options, setOptions] = useState<Options>({ projects: [], units: [], employees: [] });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  // "new" = new entry (or continuing a draft); number = viewing a submitted report
  const [selected, setSelected] = useState<number | "new">("new");
  const [form, setForm] = useState<ReportInput>(SV.emptyReport());
  const [baseline, setBaseline] = useState("");
  const [hasDraft, setHasDraft] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<{ tone: "error" | "ok"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [showOptional, setShowOptional] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const topRef = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(false);
  const pendingNavRef = useRef<(() => void) | null>(null);
  // Auto-tracks elapsed time from when the form was mounted so duration fills itself in.
  const mountedAtRef = useRef(Date.now());
  const [autoTrack, setAutoTrack] = useState(true);

  const current = typeof selected === "number" ? data?.reports.find((r) => r.id === selected) ?? null : null;
  // Submitted reports are permanently immutable. Locked leads are always read-only.
  const readOnly = !!data && (data.lead.locked || (current ? current.status === "submitted" : !data.permissions.canCreate));
  const financialsVisible = current ? current.financialsVisible : !!data?.permissions.canSeeFinancials;
  const internalVisible = current ? current.internalVisible !== false : data?.permissions.canSeeInternal !== false;
  // In read-only mode, always show all detail groups so the reviewer sees the full report.
  const showDetails = showOptional || readOnly;
  const dirty = !readOnly && selected === "new" && baseline !== "" && JSON.stringify(form) !== baseline;

  // Keep dirtyRef in sync and register/unregister the sidebar nav guard.
  useEffect(() => { dirtyRef.current = dirty; }, [dirty]);
  useEffect(() => {
    registerNavGuard({
      isDirty: () => dirtyRef.current,
      triggerModal: (onProceed) => { pendingNavRef.current = onProceed; setConfirmClose(true); },
    });
    return () => unregisterNavGuard();
  }, []);

  // Auto-fill duration from elapsed time (mount → now), updating every minute.
  // Stops updating once the user manually edits the field.
  useEffect(() => {
    if (readOnly || selected !== "new" || !autoTrack) return;
    const compute = () => {
      const mins = Math.round((Date.now() - mountedAtRef.current) / 60000);
      if (mins < 60) return { value: Math.max(1, mins), unit: "minutes" };
      const hrs = Math.round((mins / 60) * 2) / 2; // nearest 0.5
      return { value: hrs, unit: "hours" };
    };
    setForm((f) => ({ ...f, duration: compute() }));
    const id = setInterval(() => setForm((f) => ({ ...f, duration: compute() })), 60000);
    return () => clearInterval(id);
  }, [readOnly, selected, autoTrack]);

  const openReport = useCallback((d: ListData, id: number | "new", defaultProject?: { id: number; name: string }) => {
    const r = typeof id === "number" ? d.reports.find((x) => x.id === id) : null;
    const next = r ? structuredClone(r.report) : {
      ...SV.emptyReport(), visitDate: SV.todayIso(),
      ...(defaultProject ? { projectId: defaultProject.id, projectName: defaultProject.name } : {}),
    };
    if (!next.flats.length) next.flats = [SV.emptyFlat()];
    setSelected(id);
    setForm(next);
    setBaseline(JSON.stringify(next));
    setErrors({});
    setBanner(null);
  }, []);

  const load = useCallback(async (focus?: number | "new") => {
    setLoadError(null);
    try {
      const [res, opt] = await Promise.all([
        fetch(`/api/leads/${leadId}/site-visit-reports`, { cache: "no-store" }),
        fetch(`/api/site-visit-reports/options`, { cache: "no-store" }),
      ]);
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json.message || `Could not load visit reports (${res.status}).`);
      const optJson = await opt.json().catch(() => ({}));
      let autoProject: { id: number; name: string } | undefined;
      if (opt.ok && optJson.success) {
        setOptions(optJson.data); setOptionsError(null);
        if (optJson.data.projects?.length === 1) autoProject = optJson.data.projects[0];
      } else {
        setOptionsError(optJson.message || `Could not load projects, flats and employees (${opt.status}).`);
      }
      const d: ListData = json.data;
      setData(d);
      const myDraft = d.reports.find((r) => r.status === "draft" && r.createdBy.id === currentUserId);
      setHasDraft(!!myDraft);
      openReport(d, focus ?? myDraft?.id ?? "new", autoProject);
    } catch (e: any) {
      setLoadError(e?.message || "Network error.");
    }
  }, [leadId, currentUserId, openReport]);

  useEffect(() => { void load(); }, [load]);

  const reloadOptions = async () => {
    setOptionsError(null);
    try {
      const opt = await fetch(`/api/site-visit-reports/options`, { cache: "no-store" });
      const optJson = await opt.json().catch(() => ({}));
      if (opt.ok && optJson.success) {
        setOptions(optJson.data);
        if (optJson.data.projects?.length === 1) {
          const p = optJson.data.projects[0];
          setForm((f) => f.projectId == null ? { ...f, projectId: p.id, projectName: p.name } : f);
        }
      } else {
        setOptionsError(optJson.message || `Could not load projects, flats and employees (${opt.status}).`);
      }
    } catch (e: any) {
      setOptionsError(e?.message || "Network error.");
    }
  };

  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const set = <K extends keyof ReportInput>(k: K, v: ReportInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const setFlat = (i: number, patch: Partial<FlatEntry>) =>
    setForm((f) => ({ ...f, flats: f.flats.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));
  const setFin = (patch: Partial<ReportInput["financials"]>) => setForm((f) => ({ ...f, financials: { ...f.financials, ...patch } }));

  const projectUnits = useMemo(
    () => options.units.filter((u) => form.projectId == null || u.project_id === form.projectId),
    [options.units, form.projectId]);
  const wings = useMemo(() => [...new Set(projectUnits.map(unitWing).filter(Boolean))].sort(), [projectUnits]);

  // Client-side pre-validation before showing the confirmation modal.
  const handleSubmitClick = () => {
    if (busy) return;
    const checked = SV.normalizeReport(form, "submit");
    if (!checked.ok) {
      setErrors(checked.errors);
      setBanner({ tone: "error", text: "Please check the highlighted fields." });
      topRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      return;
    }
    setErrors({});
    setBanner(null);
    setShowConfirm(true);
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setBanner(null);
    try {
      // Always POST — the server's draft-resume logic finds and transitions any
      // existing draft for this author+lead automatically.
      const res = await fetch(`/api/leads/${leadId}/site-visit-reports`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ report: form, action: "submit" }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setErrors(json.errors ?? {});
        setBanner({ tone: "error", text: json.message || `Could not submit (${res.status}).` });
        topRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
        return;
      }
      setErrors({});
      setBaseline(JSON.stringify(form));
      onSubmitted?.("Visit report submitted.");
      const nav = pendingNavRef.current; pendingNavRef.current = null;
      await load(json.data.id);
      setBanner({ tone: "ok", text: "Visit report submitted." });
      nav?.();
    } catch (e: any) {
      setBanner({ tone: "error", text: e?.message || "Network error. Your data is still here — please try again." });
    } finally {
      setBusy(false);
      setShowConfirm(false);
    }
  };

  const discardDraft = async () => {
    if (!current || current.status !== "draft" || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/site-visit-reports/${current.id}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) { setBanner({ tone: "error", text: json.message || "Could not discard the draft." }); return; }
      setHasDraft(false);
      await load("new");
    } finally { setBusy(false); }
  };

  const switchTo = (id: number | "new") => {
    if (!data || id === selected) return;
    if (dirty && !window.confirm("Discard your unsaved changes?")) return;
    const autoProject = id === "new" && options.projects.length === 1 ? options.projects[0] : undefined;
    openReport(data, id, autoProject);
    setShowOptional(false);
  };

  const saveDraft = async (thenClose = false) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/leads/${leadId}/site-visit-reports`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ report: form, action: "draft" }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setBanner({ tone: "error", text: json.message || "Could not save draft." });
        setConfirmClose(false);
        return;
      }
      setBaseline(JSON.stringify(form));
      setHasDraft(true);
      if (thenClose) {
        const nav = pendingNavRef.current; pendingNavRef.current = null;
        onClose(); nav?.(); return;
      }
      await load(json.data.id);
      setBanner({ tone: "ok", text: "Draft saved." });
      setConfirmClose(false);
    } catch (e: any) {
      setBanner({ tone: "error", text: e?.message || "Network error." });
    } finally {
      setBusy(false);
    }
  };

  const requestClose = () => (dirty ? setConfirmClose(true) : onClose());

  const df = form;
  const ro = readOnly;

  const nextLocal = df.nextVisitAt ? toLocalInput(df.nextVisitAt) : "";
  const [nextDate, nextTime] = nextLocal ? nextLocal.split("T") : ["", ""];
  const setNext = (date: string, time: string) =>
    set("nextVisitAt", date ? new Date(`${date}T${time || "11:00"}`).toISOString() : null);

  const callbackLocal = df.callbackAt ? toLocalInput(df.callbackAt) : "";
  const [callbackDate, callbackTime] = callbackLocal ? callbackLocal.split("T") : ["", ""];
  const setCallback = (date: string, time: string) =>
    set("callbackAt", date ? new Date(`${date}T${time || "10:00"}`).toISOString() : null);

  const loanPlannedField = (
    <Field label="Loan planned" s={s} error={errors.loanPlanned}>
      <Radio name="Loan planned" disabled={ro} value={df.loanPlanned} options={SV.LOAN_PLANNED} onChange={(v) => set("loanPlanned", v)} s={s} />
    </Field>
  );

  if (loadError) {
    return (
      <Shell s={s} theme={theme} isDark={isDark} onClose={onClose} title={SV.MODULE_NAME}>
        <div className="p-6 text-center">
          <p className={`text-xs mb-3 ${s.muted}`}>{loadError}</p>
          <button type="button" onClick={() => void load()} className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer ${theme.btnPrimary}`}>Try Again</button>
        </div>
      </Shell>
    );
  }
  if (!data) {
    return (
      <Shell s={s} theme={theme} isDark={isDark} onClose={onClose} title={SV.MODULE_NAME}>
        <div className="flex flex-col gap-2 p-1" aria-busy="true" aria-label="Loading">
          {[0, 1, 2, 3].map((i) => <div key={i} className={`h-12 rounded-2xl animate-pulse ${isDark ? "bg-white/5" : "bg-black/5"}`} />)}
        </div>
      </Shell>
    );
  }

  const submittedReports = data.reports.filter((r) => r.status === "submitted");

  return (
    <Shell s={s} theme={theme} isDark={isDark} onClose={requestClose} title={SV.MODULE_NAME} subtitle={data.lead.name}>
      {/* <div ref={topRef} /> */}

      {/* History: "New Visit" pill + submitted report pills */}
      {/* {(data.permissions.canCreate || submittedReports.length > 0) && (
        <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-0.5 px-0.5 custom-scrollbar">
          {data.permissions.canCreate && (
            <button type="button" onClick={() => switchTo("new")} className={`${s.pill(selected === "new")} cursor-pointer shrink-0`}>
              New Visit
            </button>
          )}
          {submittedReports.map((r) => (
            <button key={r.id} type="button" onClick={() => switchTo(r.id)} className={`${s.pill(selected === r.id)} cursor-pointer shrink-0`}>
              {new Date(r.report.visitDate + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}
              <span className="opacity-60"> · {r.createdBy.name.split(" ")[0]}</span>
            </button>
          ))}
        </div>
      )} */}

      {/* Status banners */}
      <div className="flex flex-col gap-1.5">
        {data.lead.locked && (
          <div className={`flex items-center gap-2 rounded-xl px-3 py-2 text-[11px] ${isDark ? "bg-white/5 text-gray-300" : "bg-black/[0.04] text-gray-600"}`}>
            🔒 This lead is closed — visit reports are read-only.
          </div>
        )}
        {!data.lead.locked && current?.status === "submitted" && (
          <div className={`flex items-center gap-2 rounded-xl px-3 py-2 text-[11px] ${isDark ? "bg-white/5 text-gray-300" : "bg-black/[0.04] text-gray-600"}`}>
            Submitted by {current.createdBy.name}
            {current.submittedAt && ` · ${new Date(current.submittedAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })}`}. Reports are permanent.
          </div>
        )}
        {banner && (
          <div role={banner.tone === "error" ? "alert" : "status"}
            className={`rounded-xl px-3 py-2 text-[11px] ${banner.tone === "error"
              ? "bg-red-500/10 text-red-500 border border-red-500/20"
              : isDark ? "bg-emerald-500/10 text-emerald-400" : "bg-emerald-50 text-emerald-700"}`}>
            {banner.text}
          </div>
        )}
      </div>

      {/* Draft resume banner */}
      {!ro && hasDraft && current?.status === "draft" && (
        <div className={`flex items-center gap-2 rounded-xl px-3 py-2 text-[11px] ${isDark ? "bg-amber-500/10 text-amber-300 border border-amber-500/20" : "bg-amber-50 text-amber-700 border border-amber-200"}`}>
          <span className="flex-1 min-w-0">Resuming a saved draft from {current.updatedAt ? new Date(current.updatedAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short" }) : "earlier"}.</span>
          <button type="button" onClick={discardDraft} disabled={busy}
            className="text-[10px] font-semibold underline cursor-pointer disabled:opacity-50 shrink-0">
            Discard draft
          </button>
        </div>
      )}

      {/* ── Group 1: Where and when ──────────────────────────────────────── */}
      <Group title="Where and when" s={s} isDark={isDark}>
        {optionsError && (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-[11px] bg-amber-500/10 text-amber-600 border border-amber-500/20">
            <span className="flex-1 min-w-0">{optionsError}</span>
            <button type="button" onClick={() => void reloadOptions()} className="px-2.5 py-1 rounded-lg font-semibold border border-current cursor-pointer">Retry</button>
          </div>
        )}
        {/* <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Project" s={s} error={errors.projectId}>
            <Select s={s} disabled={ro} value={df.projectId ?? ""} aria-label="Project"
              onChange={(e) => {
                const p = options.projects.find((x) => x.id === Number(e.target.value));
                const inProject = (id: number | null) => id == null || !p || options.units.some((u) => u.id === id && u.project_id === p.id);
                setForm((f) => ({
                  ...f, projectId: p?.id ?? null, projectName: p?.name ?? "",
                  flats: f.flats.map((x) => ({
                    ...x,
                    ...(inProject(x.inventoryUnitId) ? {} : { inventoryUnitId: null, wing: "", flatNo: "" }),
                    ...(inProject(x.offeredUnitId) ? {} : { offeredUnitId: null, offeredWing: "", offeredFlatNo: "" }),
                  })),
                }));
              }}>
              <option value="">{optionsError ? "Unavailable" : options.projects.length ? "Select project" : "No projects in inventory"}</option>
              {options.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
          <Field label="Visit date" s={s} error={errors.visitDate}>
            <input type="date" disabled={ro} value={df.visitDate || SV.todayIso()}
              onChange={(e) => set("visitDate", e.target.value)} className={s.input} aria-label="Visit date" />
          </Field>
        </div> */}
        {/* <Field
          label="Duration at site"
          hint={!ro && autoTrack ? "auto · tracking time" : !ro ? "manual" : undefined}
          s={s}
          error={errors.duration}
        >
          <AmountUnit>
            <input type="number" inputMode="numeric" min={1} disabled={ro} placeholder="0" aria-label="Duration"
              value={df.duration.value ?? ""}
              onChange={(e) => { setAutoTrack(false); set("duration", { ...df.duration, value: numOrNull(e.target.value), unit: df.duration.unit ?? "minutes" }); }}
              className={s.amount} />
            <Select s={s} disabled={ro} aria-label="Duration unit" value={df.duration.unit ?? "minutes"}
              onChange={(e) => { setAutoTrack(false); set("duration", { ...df.duration, unit: e.target.value }); }}>
              {SV.DURATION_UNITS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
            </Select>
          </AmountUnit>
          {!ro && !autoTrack && (
            <button type="button" onClick={() => { mountedAtRef.current = Date.now(); setAutoTrack(true); }}
              className={`mt-1.5 text-[10px] font-semibold underline cursor-pointer ${s.muted}`}>
              Reset to auto
            </button>
          )}
        </Field> */}
        <Field label="Did they also visit another project?" s={s}>
          <Radio name="Other project visited" disabled={ro}
            value={df.otherProjectVisited === true ? "yes" : df.otherProjectVisited === false ? "no" : null}
            options={[{ value: "yes", label: "Yes" }, { value: "no", label: "No" }]}
            onChange={(v) => set("otherProjectVisited", v === "yes" ? true : v === "no" ? false : null)} s={s} />
          {df.otherProjectVisited === true && (
            <input disabled={ro} value={df.otherProjectName} onChange={(e) => set("otherProjectName", e.target.value)}
              placeholder="Name of project" className={`${s.input} mt-2`} aria-label="Other project name" />
          )}
        </Field>
      </Group>

      {/* ── Group 2: Flats shown ─────────────────────────────────────────── */}
      <Group title="Flats shown" s={s} isDark={isDark}>
        {errors.flats && <p className={s.error} role="alert">{errors.flats}</p>}
        {df.flats.map((flat, i) => (
          <FlatCard key={flat.id ?? `new-${i}`} i={i} flat={flat} s={s} isDark={isDark} ro={ro}
            wings={wings} units={projectUnits} canRemove={df.flats.length > 1} errors={errors}
            onChange={(patch) => setFlat(i, patch)}
            onRemove={() => setForm((f) => ({ ...f, flats: f.flats.filter((_, j) => j !== i) }))} />
        ))}
        {!ro && (
          <button type="button" onClick={() => setForm((f) => ({ ...f, flats: [...f.flats, SV.emptyFlat()] }))}
            className={`w-full py-2.5 rounded-xl border border-dashed text-[12px] font-semibold cursor-pointer transition-colors ${isDark
              ? "border-white/15 text-gray-300 hover:bg-white/5" : "border-black/15 text-gray-600 hover:bg-black/[0.03]"}`}>
            <FaPlus className="inline text-[9px] mr-1.5" />Add Another Flat
          </button>
        )}
      </Group>

      {/* ── Group 3: Pricing ─────────────────────────────────────────────── */}
      <Group title="Pricing" s={s} isDark={isDark}>
        <p className={`text-[10px] ${s.muted}`}>Quoted price and customer offer are recorded on each flat above.</p>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Customer's budget" s={s} error={errors.customerBudget}>
            <MoneyInput label="Customer budget" disabled={ro} value={df.customerBudget} units={SV.MONEY_UNITS} s={s} onChange={(m) => set("customerBudget", m)} />
          </Field>
          <Field label="Own contribution (OCR)" s={s} error={errors.ownContribution}>
            <MoneyInput label="Own contribution" disabled={ro} value={df.ownContribution} units={SV.MONEY_UNITS} s={s} onChange={(m) => set("ownContribution", m)} />
          </Field>
        </div>
        <Field label="Registration plan" s={s}>
          <Radio name="Registration plan" disabled={ro} value={df.registrationPlan} options={SV.REGISTRATION_PLANS} onChange={(v) => set("registrationPlan", v)} s={s} />
        </Field>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Special offers given" hint="optional" s={s}>
            <input disabled={ro} value={df.specialOffers} onChange={(e) => set("specialOffers", e.target.value)} className={s.input} aria-label="Special offers given" />
          </Field>
          <Field label="Banker connected to" hint="optional" s={s}>
            <input disabled={ro} value={df.bankerConnected} onChange={(e) => set("bankerConnected", e.target.value)}
              placeholder="Banker name / branch" className={s.input} aria-label="Banker connected to" />
          </Field>
        </div>
        {current && current.priceHistory.length > 0 && (
          <details className={`rounded-xl px-3 py-2 ${isDark ? "bg-white/[0.03]" : "bg-black/[0.03]"}`}>
            <summary className={`text-[11px] font-semibold cursor-pointer ${s.muted}`}>
              <FaHistory className="inline text-[9px] mr-1.5" />Price history ({current.priceHistory.length})
            </summary>
            <ul className="mt-2 flex flex-col gap-1">
              {current.priceHistory.map((h) => (
                <li key={h.id} className={`text-[11px] ${s.muted}`}>
                  <span className={s.text}>{FIELD_LABEL[h.field] ?? h.field}{h.flatLabel ? ` · ${h.flatLabel}` : ""}</span>
                  {": "}{fmtMoney(h.old)} → {fmtMoney(h.new)} · {h.changedBy} · {new Date(h.changedAt).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}
                </li>
              ))}
            </ul>
          </details>
        )}
      </Group>

      {/* ── Group 4: Customer response (internalVisible only) ────────────── */}
      {internalVisible && (
        <Group title="Customer response" s={s} isDark={isDark}>
          <Field label="How did it go?" s={s} error={errors.smAssessment}>
            <Radio name="SM assessment" disabled={ro} value={df.smAssessment} options={SV.ASSESSMENTS} onChange={(v) => set("smAssessment", v)} s={s} />
          </Field>
          {df.smAssessment === "not_interested" && (
            <Field label="Main objections" hint="optional" s={s}>
              <Checks name="Objections" disabled={ro} value={df.objections} options={SV.OBJECTIONS} s={s}
                onToggle={(v) => set("objections", toggle(df.objections, v))} />
              {df.objections.includes("other") && (
                <input disabled={ro} value={df.objectionOther} onChange={(e) => set("objectionOther", e.target.value)}
                  placeholder="Describe the objection" className={`${s.input} mt-2`} aria-label="Other objection" />
              )}
            </Field>
          )}
          <Field label="Decision maker name" hint="optional" s={s}>
            <input disabled={ro} value={df.decisionMakerName} onChange={(e) => set("decisionMakerName", e.target.value)} className={s.input} aria-label="Decision maker name" />
          </Field>
        </Group>
      )}

      {/* ── Group 5: Next step (all roles) ──────────────────────────────── */}
      <Group title="Next step" s={s} isDark={isDark}>
        <Field label="What happens next?" s={s} error={errors.nextAction}>
          <Radio name="Next action" disabled={ro} value={df.nextAction}
            options={SV.NEXT_ACTIONS}
            onChange={(v) => {
              set("nextAction", v);
              if (v !== "followup") set("notifyFollowup", false);
              // callbackAt is shared between scheduled_callback and followup-notify; always clear on action switch
              set("callbackAt", null);
              if (v !== "scheduled_next_visit") { set("nextVisitPlanned", null); set("nextVisitAt", null); }
            }} s={s} />
        </Field>

        {/* Followup sub-options */}
        {df.nextAction === "followup" && (
          <>
            <label className={`flex items-center gap-2 text-[12px] cursor-pointer ${s.text}`}>
              <input type="checkbox" disabled={ro} checked={df.notifyFollowup}
                onChange={(e) => set("notifyFollowup", e.target.checked)} />
              Notify employee for follow-up
            </label>
            {df.notifyFollowup && (
              <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
                <Field label="Remind at date *" s={s}>
                  <input type="date" disabled={ro} aria-label="Remind at date" min={SV.todayIso()}
                    value={callbackDate} onChange={(e) => setCallback(e.target.value, callbackTime)} className={s.input} />
                </Field>
                <Field label="Remind at time" s={s}>
                  <input type="time" disabled={ro || !callbackDate} aria-label="Remind at time"
                    value={callbackTime} onChange={(e) => setCallback(callbackDate, e.target.value)} className={s.input} />
                </Field>
              </div>
            )}
          </>
        )}

        {/* Scheduled Call Back — date + time */}
        {df.nextAction === "scheduled_callback" && (
          <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
            <Field label="Call back date *" s={s}>
              <input type="date" disabled={ro} aria-label="Call back date" min={SV.todayIso()}
                value={callbackDate} onChange={(e) => setCallback(e.target.value, callbackTime)} className={s.input} />
            </Field>
            <Field label="Call back time" s={s}>
              <input type="time" disabled={ro || !callbackDate} aria-label="Call back time"
                value={callbackTime} onChange={(e) => setCallback(callbackDate, e.target.value)} className={s.input} />
            </Field>
          </div>
        )}

        {/* Scheduled Next Visit — date + time */}
        {df.nextAction === "scheduled_next_visit" && (
          <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
            <Field label="Visit date *" s={s} error={errors.nextVisitAt}>
              <input type="date" disabled={ro} aria-label="Planned visit date" min={SV.todayIso()}
                value={nextDate} onChange={(e) => setNext(e.target.value, nextTime)} className={s.input} />
            </Field>
            <Field label="Visit time" s={s}>
              <input type="time" disabled={ro || !nextDate} aria-label="Planned visit time"
                value={nextTime} onChange={(e) => setNext(nextDate, e.target.value)} className={s.input} />
            </Field>
          </div>
        )}

        {/* Linked reminder — shown in read-only view when a reminder was auto-created */}
        {ro && current?.linkedReminder && (
          <div className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${isDark ? "bg-white/[0.06] text-gray-300" : "bg-black/[0.04] text-gray-600"}`}>
            <span className="mt-0.5 shrink-0">🔔</span>
            <span>
              <span className="font-medium">Reminder set: </span>
              {new Date(current.linkedReminder.remindAt).toLocaleString("en-IN", {
                day: "2-digit", month: "short", year: "numeric",
                hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata",
              })}
              {current.linkedReminder.status !== "pending" && (
                <span className={`ml-2 capitalize ${current.linkedReminder.status === "completed" ? "text-green-500" : "text-gray-400"}`}>
                  · {current.linkedReminder.status}
                </span>
              )}
            </span>
          </div>
        )}
      </Group>

      {/* ── Group 6: Follow-up ───────────────────────────────────────────── */}
      <Group title="Follow-up" s={s} isDark={isDark}>
        <Field label="Next site visit planned?" s={s}>
          <Radio name="Next visit planned" disabled={ro}
            value={df.nextVisitPlanned == null ? null : df.nextVisitPlanned ? "yes" : "no"}
            options={[{ value: "yes", label: "Yes" }, { value: "no", label: "No" }]}
            onChange={(v) => setForm((f) => ({ ...f, nextVisitPlanned: v == null ? null : v === "yes", ...(v === "yes" ? {} : { nextVisitAt: null }) }))} s={s} />
        </Field>
        {df.nextVisitPlanned && (
          <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
            <Field label="Planned visit date *" s={s} error={errors.nextVisitAt}>
              <input type="date" disabled={ro} aria-label="Planned visit date" min={SV.todayIso()}
                value={nextDate} onChange={(e) => setNext(e.target.value, nextTime)} className={s.input} />
            </Field>
            <Field label="Planned visit time" s={s}>
              <input type="time" disabled={ro || !nextDate} aria-label="Planned visit time"
                value={nextTime} onChange={(e) => setNext(nextDate, e.target.value)} className={s.input} />
            </Field>
          </div>
        )}
        <Field label="Follow-up remarks" hint="optional" s={s}>
          <textarea rows={2} disabled={ro} value={df.followupRemarks} onChange={(e) => set("followupRemarks", e.target.value)}
            className={s.textarea} aria-label="Follow-up remarks" />
        </Field>
      </Group>

      {/* ── Group 6b: Financial profile (financialsVisible, always shown) ── */}
      {financialsVisible && (
        <Group title="Financial profile" s={s} isDark={isDark}>
          <label className={`flex items-center gap-2 text-[12px] cursor-pointer ${s.text}`}>
            <input type="checkbox" disabled={ro} checked={df.financials.notDisclosed}
              onChange={(e) => setFin(e.target.checked ? { ...SV.emptyFinancials(), notDisclosed: true } : { notDisclosed: false })} />
            Customer did not disclose financial details
          </label>
          {!df.financials.notDisclosed && (
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
              <Field label="Work profile" s={s} error={errors["financials.workProfile"]}>
                <Select s={s} disabled={ro} value={df.financials.workProfile ?? ""} onChange={(e) => setFin({ workProfile: e.target.value || null })} aria-label="Work profile">
                  <option value="">Not captured</option>
                  {SV.WORK_PROFILES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </Field>
              <Field label="Job location" hint="optional" s={s}>
                <input disabled={ro} value={df.financials.jobLocation} onChange={(e) => setFin({ jobLocation: e.target.value })} className={s.input} aria-label="Job location" />
              </Field>
              <Field label="Monthly income" s={s} error={errors["financials.monthlyIncome"]}>
                <MoneyInput label="Monthly income" disabled={ro} value={df.financials.monthlyIncome} units={SV.INCOME_UNITS} s={s} onChange={(m) => setFin({ monthlyIncome: m })} />
              </Field>
              <Field label="CIBIL score" hint="300–900" s={s} error={errors["financials.cibilScore"]}>
                <input type="number" inputMode="numeric" min={300} max={900} disabled={ro} value={df.financials.cibilScore ?? ""}
                  onChange={(e) => setFin({ cibilScore: numOrNull(e.target.value) })} className={s.input} aria-label="CIBIL score" />
              </Field>
              <Field label="Preferred bank" s={s}>
                <input type="text" disabled={ro} placeholder="e.g. HDFC, SBI, ICICI…" value={df.financials.preferredBank ?? ""}
                  onChange={(e) => setFin({ preferredBank: e.target.value || null })} className={s.input} aria-label="Preferred bank" />
              </Field>
            </div>
          )}
          <Field label="Loan eligibility" s={s}>
            <Radio name="Loan eligibility" disabled={ro} value={df.financials.loanEligibility} options={SV.LOAN_ELIGIBILITY} onChange={(v) => setFin({ loanEligibility: v })} s={s} />
          </Field>
          {loanPlannedField}
        </Group>
      )}

      {/* ── Internal notes (internalVisible only, always shown) ─────────── */}
      {internalVisible && (
        <Group title="Internal notes" s={s} isDark={isDark}>
          <Field label="Supervisor / senior present" s={s} error={errors.supervisorUserId}>
            <Select s={s} disabled={ro} value={df.supervisorUserId ?? ""} onChange={(e) => set("supervisorUserId", e.target.value ? Number(e.target.value) : null)} aria-label="Supervisor present">
              <option value="">None</option>
              {options.employees.map((u) => <option key={u.id} value={u.id}>{u.name} · {u.role}</option>)}
            </Select>
          </Field>
          <Field label="Internal comments" hint="optional" s={s}>
            <textarea rows={2} disabled={ro} value={df.smComments} onChange={(e) => set("smComments", e.target.value)}
              className={s.textarea} aria-label="Internal comments" />
          </Field>
        </Group>
      )}
      {!readOnly && (
        <button type="button" onClick={() => setShowOptional(!showOptional)}
          className={`w-full py-2.5 rounded-xl border text-[12px] font-semibold cursor-pointer transition-colors flex items-center justify-center gap-2 ${isDark
            ? "border-white/15 text-gray-300 hover:bg-white/5" : "border-black/15 text-gray-600 hover:bg-black/[0.03]"}`}>
          {showOptional
            ? <><FaChevronUp className="text-[9px]" />Hide additional details</>
            : <><FaChevronDown className="text-[9px]" />Add more details</>}
        </button>
      )}

      {/* ── Optional groups (always shown in read-only mode) ─────────────── */}
      {showDetails && (
        <>
          {/* Group 7: Preferences & background */}
          <Group title="Customer preferences &amp; background" s={s} isDark={isDark}>
            <div className={`grid grid-cols-2 gap-2 rounded-xl px-3 py-2 ${isDark ? "bg-white/[0.03]" : "bg-black/[0.03]"}`}>
              <div className="min-w-0">
                <span className={s.label}>Enquiry Source</span>
                <span className={`block truncate text-[12px] ${s.text}`}>{data.lead.enquirySource || "—"}</span>
              </div>
              <div className="min-w-0">
                <span className={s.label}>Preferred Location</span>
                <span className={`block truncate text-[12px] ${s.text}`}>{data.lead.preferredLocation || "—"}</span>
              </div>
            </div>
            <Field label="Direction &amp; vastu" s={s}>
              <Checks name="Direction and vastu" disabled={ro} value={df.directionVastu} options={SV.DIRECTIONS} s={s}
                onToggle={(v) => set("directionVastu", SV.toggleDirection(df.directionVastu, v))} />
            </Field>
            <Field label="Building preferences" s={s}>
              <Checks name="Building preferences" disabled={ro} value={df.buildingPreferences} options={SV.BUILDING_PREFERENCES} s={s}
                onToggle={(v) => set("buildingPreferences", toggle(df.buildingPreferences, v))} />
              {df.buildingPreferences.includes("other") && (
                <input disabled={ro} value={df.buildingPreferencesOther} onChange={(e) => set("buildingPreferencesOther", e.target.value)}
                  placeholder="Other" className={`${s.input} mt-2`} aria-label="Other building preference" />
              )}
            </Field>
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
              <Field label="Preferred view" hint="optional" s={s}>
                <input disabled={ro} value={df.preferredView} onChange={(e) => set("preferredView", e.target.value)} className={s.input} aria-label="Preferred view" />
              </Field>
              <Field label="Future preferred location" hint="optional" s={s}>
                <input disabled={ro} value={df.futurePreferredLocation} onChange={(e) => set("futurePreferredLocation", e.target.value)} className={s.input} aria-label="Future preferred location" />
              </Field>
              <Field label="Previous site visits" hint="optional" s={s}>
                <input disabled={ro} value={df.previousSiteVisits} onChange={(e) => set("previousSiteVisits", e.target.value)}
                  placeholder="Other projects seen" className={s.input} aria-label="Previous site visits" />
              </Field>
              <Field label="Developer connection" s={s}>
                <Radio name="Developer connection" disabled={ro} value={df.developerConnection} options={SV.DEVELOPER_CONNECTION} onChange={(v) => set("developerConnection", v)} s={s} />
              </Field>
            </div>
            <Field label="Competitor visit plans" s={s}>
              <Checks name="Competitor plans" disabled={ro} value={df.competitorPlans} options={SV.COMPETITOR_PLANS} s={s}
                onToggle={(v) => set("competitorPlans", toggle(df.competitorPlans, v))} />
              {df.competitorPlans.length > 0 && (
                <input disabled={ro} value={df.competitorDetails} onChange={(e) => set("competitorDetails", e.target.value)}
                  placeholder="Which builder / project? (optional)" className={`${s.input} mt-2`} aria-label="Competitor details" />
              )}
            </Field>
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
              <Field label="Job designation" hint="optional" s={s}>
                <input disabled={ro} value={df.jobDesignation} onChange={(e) => set("jobDesignation", e.target.value)}
                  placeholder="e.g. Software Engineer, Doctor…" className={s.input} aria-label="Job designation" />
              </Field>
              <Field label="Family members" hint="optional" s={s} error={errors.familyMembers}>
                <input type="number" inputMode="numeric" min={0} disabled={ro} value={df.familyMembers ?? ""}
                  onChange={(e) => set("familyMembers", numOrNull(e.target.value))} className={s.input} aria-label="Family members" />
              </Field>
            </div>
            <Field label="Current residence" s={s}>
              <Radio name="Current residence" disabled={ro} value={df.currentResidence} options={SV.RESIDENCE} onChange={(v) => set("currentResidence", v)} s={s} />
            </Field>
            <Field label="Desired configuration" s={s}>
              <Checks name="Desired configuration" disabled={ro} value={df.desiredConfigurations} options={SV.CONFIGURATIONS} s={s}
                onToggle={(v) => set("desiredConfigurations", toggle(df.desiredConfigurations, v))} />
            </Field>
            <Field label="Use type" s={s} error={errors.useType}>
              <Radio name="Use type" disabled={ro} value={df.useType} options={SV.USE_TYPES} onChange={(v) => set("useType", v)} s={s} />
            </Field>
            <Field label="Planning to purchase" s={s} error={errors.planningPurchase}>
              <Radio name="Planning to purchase" disabled={ro} value={df.planningPurchase} options={SV.PURCHASE_TIMELINES} onChange={(v) => set("planningPurchase", v)} s={s} />
            </Field>
            {!financialsVisible && loanPlannedField}
          </Group>


        </>
      )}

      {/* ── Footer: submit button (new-entry mode only) ───────────────────── */}
      {!ro && (
        <div className={`sticky bottom-0 -mx-3 px-3 pt-2 pb-1 flex flex-wrap items-center gap-2 ${isDark ? "bg-gradient-to-t from-[#1C1C1E] via-[#1C1C1E]/95" : "bg-gradient-to-t from-white via-white/95"} to-transparent`}>
          <span className={`text-[10px] ${s.muted} mr-auto`}>{dirty ? "Unsaved changes" : ""}</span>
          <button type="button" onClick={handleSubmitClick} disabled={busy}
            className={`px-6 py-2 rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50 ${theme.btnPrimary}`}>
            {busy ? "Submitting…" : "Submit Visit Report"}
          </button>
        </div>
      )}

      {/* Confirmation modal */}
      {showConfirm && (
        <ConfirmModal form={form} internalVisible={internalVisible} s={s} isDark={isDark} theme={theme}
          busy={busy} onCancel={() => setShowConfirm(false)} onConfirm={submit} />
      )}

      {/* Unsaved-changes guard on close — 3-action modal */}
      {confirmClose && (
        <div role="alertdialog" aria-label="Unsaved changes"
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-3 sm:p-6 bg-black/50 backdrop-blur-sm">
          <div className={`w-full max-w-sm rounded-2xl border p-5 flex flex-col gap-4 ${isDark ? "bg-[#1C1C1E] border-white/15 shadow-2xl" : "bg-white border-black/10 shadow-2xl"}`}>
            <div>
              <h3 className={`text-[14px] font-bold mb-1 ${s.text}`}>You have unsaved changes</h3>
              <p className={`text-[11px] ${s.muted}`}>What would you like to do before leaving?</p>
            </div>
            <div className="flex flex-col gap-2">
              <button type="button" disabled={busy} onClick={() => saveDraft(true)}
                className={`w-full px-4 py-2.5 rounded-xl text-[12px] font-bold cursor-pointer disabled:opacity-50 transition-colors ${theme.btnPrimary}`}>
                {busy ? "Saving…" : "Save as Draft"}
              </button>
              <button type="button" disabled={busy} onClick={() => { setConfirmClose(false); setShowConfirm(false); handleSubmitClick(); }}
                className={`w-full px-4 py-2.5 rounded-xl text-[12px] font-semibold cursor-pointer disabled:opacity-50 border transition-colors ${isDark ? "border-white/15 text-white hover:bg-white/5" : "border-black/10 text-gray-800 hover:bg-black/[0.03]"}`}>
                Submit Report
              </button>
              <button type="button" disabled={busy} onClick={() => { const nav = pendingNavRef.current; pendingNavRef.current = null; onClose(); nav?.(); }}
                className="w-full px-4 py-2.5 rounded-xl text-[12px] font-semibold text-red-500 cursor-pointer disabled:opacity-50 hover:bg-red-500/5 transition-colors">
                Discard &amp; Close
              </button>
            </div>
            <button type="button" onClick={() => setConfirmClose(false)}
              className={`text-[11px] text-center cursor-pointer ${s.muted} hover:underline`}>
              Keep editing
            </button>
          </div>
        </div>
      )}
    </Shell>
  );
}

function toLocalInput(iso: string) {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function Shell({ children, s, theme, isDark, onClose, title, subtitle }: {
  children: React.ReactNode; s: S; theme: Theme; isDark: boolean; onClose: () => void; title: string; subtitle?: string;
}) {
  return (
    <ThemeCtx.Provider value={isDark}>
      <div className={`lp-fade flex-1 lg:min-h-0 overflow-y-auto custom-scrollbar rounded-xl p-3 border ${theme.chatPanel}`} style={theme.chatPanelGl}>
        <div className="flex items-start justify-between gap-2 mb-3">
          <div className="min-w-0">
            <h3 className={`text-[14px] font-bold tracking-tight flex items-center gap-2 ${s.text}`}><FaBuilding className="text-[11px] opacity-70" />{title}</h3>
            {subtitle && <p className={`text-[11px] truncate ${s.muted}`}>{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className={`p-1.5 rounded-lg cursor-pointer ${s.muted} hover:opacity-70`}><FaTimes /></button>
        </div>
        <div className="flex flex-col gap-2.5">{children}</div>
      </div>
    </ThemeCtx.Provider>
  );
}

function FlatCard({ i, flat, s, isDark, ro, wings, units, canRemove, onChange, onRemove, errors }: {
  i: number; flat: FlatEntry; s: S; isDark: boolean; ro: boolean; wings: string[]; units: Unit[]; canRemove: boolean;
  onChange: (p: Partial<FlatEntry>) => void; onRemove: () => void; errors: Record<string, string>;
}) {
  const flatsIn = (wing: string) => units.filter((u) => !wing || unitWing(u) === wing);
  const pickUnit = (id: string, kind: "shown" | "offered") => {
    const u = units.find((x) => x.id === Number(id));
    if (kind === "shown") {
      onChange(u ? { inventoryUnitId: u.id, wing: unitWing(u), flatNo: u.flat_no, configuration: flat.configuration ?? unitTypeToConfig(u.unit_type) }
        : { inventoryUnitId: null });
    } else {
      onChange(u ? { offeredUnitId: u.id, offeredWing: unitWing(u), offeredFlatNo: u.flat_no } : { offeredUnitId: null });
    }
  };
  const err = (k: string) => errors[`flats.${i}.${k}`];
  const hasInventory = units.length > 0;
  return (
    <div className={`@container min-w-0 rounded-xl border p-3 flex flex-col gap-3 ${isDark ? "border-white/10 bg-black/20" : "border-black/[0.07] bg-[#FAFAFB]"}`}>
      <div className="flex items-center justify-between">
        <span className={`text-[12px] font-semibold ${s.text}`}>Flat {i + 1}{flat.wing || flat.flatNo ? ` · ${[flat.wing, flat.flatNo].filter(Boolean).join("-")}` : ""}</span>
        {!ro && canRemove && (
          <button type="button" onClick={onRemove} aria-label={`Remove flat ${i + 1}`} className="p-1 rounded-md text-red-500 hover:bg-red-500/10 cursor-pointer"><FaTrash className="text-[10px]" /></button>
        )}
      </div>

      <div className="grid grid-cols-1 @xs:grid-cols-2 gap-2">
        <Field label="Wing" s={s}>
          <input type="text" disabled={ro} value={flat.wing ?? ""} onChange={(e) => onChange({ wing: e.target.value, inventoryUnitId: null })} placeholder="Enter wing" className={s.input} aria-label={`Flat ${i + 1} wing`} />
        </Field>
        <Field label="Flat Number" s={s} error={err("flatNo")}>
          <input type="text" disabled={ro} value={flat.flatNo ?? ""} onChange={(e) => onChange({ flatNo: e.target.value, inventoryUnitId: null })} placeholder="Enter flat number" className={s.input} aria-label={`Flat ${i + 1} number`} />
        </Field>
      </div>

      <Field label="Configuration Shown" s={s} error={err("configuration")}>
        <Radio name={`Flat ${i + 1} configuration`} disabled={ro} value={flat.configuration} options={SV.CONFIGURATIONS} onChange={(v) => onChange({ configuration: v })} s={s} />
        {flat.configuration === "other" && (
          <input disabled={ro} value={flat.configurationOther} onChange={(e) => onChange({ configurationOther: e.target.value })} placeholder="Describe configuration" className={`${s.input} mt-2`} aria-label={`Flat ${i + 1} other configuration`} />
        )}
      </Field>

      <Field label="Flat Preferences" s={s}>
        <Checks name={`Flat ${i + 1} preferences`} disabled={ro} value={flat.flatPreferences} options={SV.FLAT_PREFERENCES} s={s} onToggle={(v) => onChange({ flatPreferences: toggle(flat.flatPreferences, v) })} />
        {flat.flatPreferences.includes("other") && (
          <input disabled={ro} value={flat.flatPreferencesOther} onChange={(e) => onChange({ flatPreferencesOther: e.target.value })} placeholder="Other preference" className={`${s.input} mt-2`} aria-label={`Flat ${i + 1} other preference`} />
        )}
      </Field>

      <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
        <Field label="Final Price Quoted" s={s} error={err("quotedPrice")}>
          <MoneyInput label={`Flat ${i + 1} quoted price`} disabled={ro} value={flat.quotedPrice} units={SV.MONEY_UNITS} s={s} onChange={(m) => onChange({ quotedPrice: m })} />
        </Field>
        <Field label="Customer's Final Offer" s={s} error={err("customerOffer")}>
          <MoneyInput label={`Flat ${i + 1} customer offer`} disabled={ro} value={flat.customerOffer} units={SV.MONEY_UNITS} s={s} onChange={(m) => onChange({ customerOffer: m })} />
        </Field>
      </div>

      <Field label="Unit Offered" hint="if different from the flat shown" s={s}>
        <input
          type="text"
          disabled={ro}
          value={[flat.offeredWing, flat.offeredFlatNo].filter(Boolean).join("-")}
          onChange={(e) => onChange({ offeredWing: "", offeredFlatNo: e.target.value, offeredUnitId: null })}
          placeholder="Enter unit offered"
          className={s.input}
          aria-label={`Flat ${i + 1} unit offered`}
        />
      </Field>

      <Field label="Customer Comments on Flat" hint="optional" s={s}>
        <textarea rows={2} disabled={ro} value={flat.customerComments} onChange={(e) => onChange({ customerComments: e.target.value })} className={s.textarea} aria-label={`Flat ${i + 1} customer comments`} />
      </Field>
    </div>
  );
}
