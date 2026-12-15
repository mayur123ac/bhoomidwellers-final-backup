"use client";
// SiteVisitInsightsForm — "Site Visit & Customer Insights", the replacement for the Sales Form.
//
// Tap-first: radios, checkboxes, dropdowns and number+unit inputs; every
// descriptive field is optional. One report per visit, many flats per report,
// drafts resume, and submitted reports can be reopened and updated by their
// author (or an admin / site head). All permission decisions are made by the
// server; this component only renders what the API says the user may see.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FaChevronDown, FaPlus, FaTrash, FaTimes, FaHistory, FaLock, FaBuilding } from "react-icons/fa";
import * as SV from "@/lib/siteVisitInsights";
import type { FlatEntry, Money, Opt, ReportInput } from "@/lib/siteVisitInsights";
import * as ED from "@/lib/enquiryDetails";
import type { EnquiryContext, EnquiryEditable, EnquiryField } from "@/lib/enquiryDetails";

// Provides isDark to custom Select dropdowns without prop-drilling.
const ThemeCtx = React.createContext(false);

type Theme = Record<string, any>;
type Unit = { id: number; project_id: number | null; project_name: string; tower: string; wing: string | null; flat_no: string; unit_type: string; floor: number; status: string };
type Options = { projects: { id: number; name: string }[]; units: Unit[]; employees: { id: number; name: string; role: string }[] };
type Dto = {
  id: number; status: "draft" | "submitted"; createdBy: { id: number | null; name: string }; supervisorName: string | null;
  updatedAt: string; submittedAt: string | null; canEdit: boolean; financialsVisible: boolean; report: ReportInput;
  /** False when the server withheld Section 6 (internal feedback) from this viewer. */
  internalVisible?: boolean;
  priceHistory: { id: number; field: string; flatLabel: string | null; old: Money; new: Money; changedBy: string; changedAt: string }[];
  enquirySnapshot?: EnquirySnapshot | null;
};
type EnquirySnapshot = {
  schemaVersion: number; revision: number; capturedAt: string; original: EnquiryEditable; pending: boolean;
  corrections: Partial<Record<EnquiryField, { from: unknown; to: unknown; at: string; by: string }>>;
};
type EnquiryBlock = {
  values: EnquiryEditable; budgetUnparsed: string | null; context: EnquiryContext; canCorrect: boolean;
  corrections: { field: EnquiryField; oldValue: string | null; newValue: string | null; changedBy: string; changedAt: string; reportId: number | null }[];
};
type LeadInfo = { id: number; name: string; enquirySource: string | null; preferredLocation: string | null; locked: boolean };
type ListData = {
  lead: LeadInfo; reports: Dto[]; permissions: { canCreate: boolean; canSeeFinancials: boolean; canSeeInternal?: boolean }; suggestedVisitCount: number;
  /** Absent from an older server: the enquiry section is then simply not shown. */
  enquiry?: EnquiryBlock;
};

/** Fields where the form differs from the lead, as `{ from, to }` for the API. */
function enquiryDiff(base: EnquiryEditable, cur: EnquiryEditable) {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const k of ED.ENQUIRY_FIELD_KEYS) {
    if (!ED.sameEnquiryValue(k, base[k], cur[k])) out[k] = { from: base[k], to: cur[k] };
  }
  return out;
}

export interface SiteVisitInsightsFormProps {
  leadId: number;
  currentUserId?: number | null;
  isDark: boolean;
  theme: Theme;
  onClose: () => void;
  /** Called after a successful submit/update (not after Save Draft). */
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
  quoted_price: "Quoted price", customer_offer: "Customer offer", customer_budget: "Customer budget", own_contribution: "Own contribution",
};

// ── Small controls ──────────────────────────────────────────────────────────
function useStyles(isDark: boolean, theme: Theme) {
  return useMemo(() => {
    // One surface for every control. Width is deliberately NOT part of it:
    // each control is sized by the grid cell or wrapper it sits in, so no
    // caller ever has to fight a built-in w-full with a second width class.
    const surface = `text-xs rounded-lg border outline-none transition-colors focus:ring-2 ${isDark
      ? "bg-white/[0.04] border-white/10 text-white placeholder-gray-500 hover:border-white/20 focus:border-[#d946a8]/60 focus:ring-[#d946a8]/15"
      : "bg-white border-black/10 text-gray-900 placeholder-gray-400 hover:border-black/20 focus:border-[#9E217B]/50 focus:ring-[#9E217B]/10"} disabled:opacity-60 disabled:cursor-not-allowed`;
    // Fixed height (with a matching min-height) so inputs, dates and selects line
    // up exactly, and panel-level rules such as .recep-panel's select min-height
    // cannot make one control taller than its neighbour.
    const control = `${surface} h-9 min-h-9 px-3 py-0 leading-9`;
    return {
      input: `${control} w-full min-w-0`,
      textarea: `${surface} w-full min-w-0 px-3 py-2 min-h-[64px] resize-y leading-relaxed`,
      select: `${control} w-full min-w-0 appearance-none pr-8 truncate cursor-pointer ${isDark ? "[color-scheme:dark]" : ""}`,
      /** Number field inside an amount + unit pair: no spinner eating the narrow box. */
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

function Field({ label, error, children, s, hint }: { label: string; error?: string; children: React.ReactNode; s: S; hint?: string }) {
  return (
    // min-w-0: a grid item defaults to min-width:auto, and a <select>'s
    // min-content width is its LONGEST option — without this, one long flat or
    // employee label widens the whole column past its container.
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
          // Tapping the selected option clears it: "not captured" is always reachable.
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
 * clipped by the scrollable Shell container. Accepts <option> children exactly
 * like a native select; onChange receives a synthetic event with the chosen value.
 */
function Select({ s, className = "", children, disabled, value, onChange, "aria-label": ariaLabel }: React.SelectHTMLAttributes<HTMLSelectElement> & { s: S }) {
  const isDark = React.useContext(ThemeCtx);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0, width: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Parse <option> children into a plain array.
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

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!triggerRef.current?.contains(e.target as Node) && !panelRef.current?.contains(e.target as Node))
        setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  // Close on scroll / resize so the panel doesn't drift from its trigger.
  // Guard: ignore scroll events that originate inside the panel itself
  // (the user scrolling through the option list to find their flat).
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
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={openPanel}
        onKeyDown={handleKey}
        aria-label={ariaLabel as string | undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`${s.select} w-full flex items-center ${isPlaceholder ? "opacity-60" : ""}`}
      >
        <span className="flex-1 min-w-0 truncate text-left">{selOpt?.label ?? ""}</span>
      </button>
      <FaChevronDown aria-hidden className={`pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[9px] ${s.muted} transition-transform duration-150 ${open ? "rotate-180" : ""}`} />

      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={panelRef}
          role="listbox"
          aria-label={ariaLabel as string | undefined}
          style={{ position: "fixed", top: pos.top, left: pos.left, width: pos.width, zIndex: 9999 }}
          className={`rounded-xl border overflow-hidden ${isDark ? "bg-[#2C2C2E] border-white/15 shadow-[0_8px_40px_rgba(0,0,0,0.65)]" : "bg-white border-black/10 shadow-[0_8px_40px_rgba(0,0,0,0.14)]"}`}
        >
          <div className="max-h-52 overflow-y-auto custom-scrollbar py-1">
            {opts.map((opt, i) => {
              const sel = opt.value === String(value ?? "");
              return (
                <button
                  key={`${i}-${opt.value}`}
                  type="button"
                  role="option"
                  aria-selected={sel}
                  onClick={() => pick(opt.value)}
                  className={`w-full text-left px-3 py-2 text-xs transition-colors
                    ${sel
                      ? isDark ? "bg-[#9E217B]/25 text-[#f0a8d8] font-semibold" : "bg-[#9E217B]/10 text-[#9E217B] font-semibold"
                      : !opt.value
                        ? isDark ? "text-gray-500 hover:bg-white/[0.05]" : "text-gray-400 hover:bg-black/[0.03]"
                        : isDark ? "text-gray-200 hover:bg-white/[0.07]" : "text-gray-800 hover:bg-black/[0.04]"}`}
                >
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

/**
 * Amount + unit pair (money, duration). The number gets a guaranteed usable
 * width and ~35% of the row; the unit takes the rest and may shrink to its own
 * floor. Both cells are the same height via the shared control style.
 */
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

function Section({ n, title, open, onToggle, children, s, isDark, filled, badge }: {
  n: number; title: string; open: boolean; onToggle: () => void; children: React.ReactNode; s: S; isDark: boolean; filled: number;
  /** Replaces the "N filled" count when set. */
  badge?: string | null;
}) {
  // Collapsible: the header is the toggle, and a closed section renders no body
  // (its values stay in form state, so collapsing never loses input).
  const bodyId = `sv-section-${n}`;
  return (

    <section className={s.card}>
      <div className="w-full flex items-center gap-3 px-4 py-3 text-left">
        <span
          className={`w-6 h-6 shrink-0 rounded-full grid place-items-center text-[11px] font-bold ${isDark
            ? "bg-[#9E217B]/25 text-[#f0a8d8]"
            : "bg-[#9E217B]/10 text-[#9E217B]"
            }`}
        >
          {n}
        </span>

        <span className={`flex-1 text-[13px] font-semibold tracking-tight ${s.text}`}>
          {title}
        </span>

        {badge ? (
          <span
            className={`text-[10px] font-semibold ${isDark ? "text-amber-300" : "text-amber-700"
              }`}
          >
            {badge}
          </span>
        ) : filled > 0 ? (
          <span className={`text-[10px] font-medium ${s.muted}`}>
            {filled} filled
          </span>
        ) : null}
      </div>

      <div
        id={bodyId}
        className="@container px-4 pb-4 flex flex-col gap-3.5"
      >
        {children}
      </div>
    </section>

  );
}

// ── Main ────────────────────────────────────────────────────────────────────
export default function SiteVisitInsightsForm({ leadId, currentUserId, isDark, theme, onClose, onSubmitted }: SiteVisitInsightsFormProps) {
  const s = useStyles(isDark, theme);
  const [data, setData] = useState<ListData | null>(null);
  const [options, setOptions] = useState<Options>({ projects: [], units: [], employees: [] });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | "new">("new");
  const [form, setForm] = useState<ReportInput>(SV.emptyReport);
  const [baseline, setBaseline] = useState<string>("");
  // Walk-in enquiry: `enqBase` is what the lead holds now, `enq` what the form shows.
  const [enq, setEnq] = useState<EnquiryEditable | null>(null);
  const [enqBase, setEnqBase] = useState<EnquiryEditable | null>(null);
  const [enqBaseline, setEnqBaseline] = useState<string>("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [banner, setBanner] = useState<{ tone: "error" | "ok"; text: string } | null>(null);
  const [busy, setBusy] = useState<null | "draft" | "submit">(null);
  const [open, setOpen] = useState<Record<number, boolean>>({ 0: false, 1: true, 2: false, 3: false, 4: false, 5: false, 6: true, 7: false });
  const [confirmClose, setConfirmClose] = useState(false);
  const topRef = useRef<HTMLDivElement>(null);

  const current = typeof selected === "number" ? data?.reports.find((r) => r.id === selected) ?? null : null;
  const readOnly = !!data && (data.lead.locked || (current ? !current.canEdit : !data.permissions.canCreate));
  const enquiryCorrectable = !!data && !readOnly && !!data.enquiry?.canCorrect;
  const financialsVisible = current ? current.financialsVisible : !!data?.permissions.canSeeFinancials;
  const internalVisible = current ? current.internalVisible !== false : data?.permissions.canSeeInternal !== false;
  // Sections renumber so the visible sequence has no gaps; the walk-in enquiry
  // section (when the server sends it) comes first.
  const hasEnquiry = false; // Walk-in Enquiry section removed
  const secNo = (base: number) => base + (hasEnquiry ? 1 : 0) - (!financialsVisible && base > 4 ? 1 : 0) - (!internalVisible && base > 6 ? 1 : 0);
  const dirty = (baseline !== "" && JSON.stringify(form) !== baseline) || (enqBaseline !== "" && JSON.stringify(enq) !== enqBaseline);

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
    if (d.enquiry) {
      const base = structuredClone(d.enquiry.values);
      const shown = structuredClone(base);
      // A draft's corrections are not on the lead yet: show them again, but only
      // where the lead still holds the value they were made against.
      const snap = r?.status === "draft" ? r.enquirySnapshot : null;
      if (snap?.pending) {
        for (const [k, c] of Object.entries(snap.corrections ?? {})) {
          const f = k as EnquiryField;
          if (c && ED.ENQUIRY_FIELD_KEYS.includes(f) && ED.sameEnquiryValue(f, c.from, base[f])) (shown as any)[f] = c.to;
        }
      }
      setEnqBase(base);
      setEnq(shown);
      setEnqBaseline(JSON.stringify(shown));
    } else {
      setEnqBase(null); setEnq(null); setEnqBaseline("");
    }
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
      }
      // The report itself still loads; the dropdowns say why they are empty.
      else setOptionsError(optJson.message || `Could not load projects, flats and employees (${opt.status}).`);
      const d: ListData = json.data;
      setData(d);
      // Resume my draft if there is one; otherwise start a new report.
      const myDraft = d.reports.find((r) => r.status === "draft" && r.createdBy.id === currentUserId);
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
      } else setOptionsError(optJson.message || `Could not load projects, flats and employees (${opt.status}).`);
    } catch (e: any) {
      setOptionsError(e?.message || "Network error.");
    }
  };

  // Unsaved changes survive neither a tab close nor a reload without a warning.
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

  const save = async (action: "draft" | "submit") => {
    if (!data || busy) return;
    setBusy(action);
    setBanner(null);
    try {
      const isNew = selected === "new";
      const res = await fetch(isNew ? `/api/leads/${leadId}/site-visit-reports` : `/api/site-visit-reports/${selected}`, {
        method: isNew ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          report: form, action, expectedUpdatedAt: current?.updatedAt,
          ...(enq && enqBase && enquiryCorrectable ? { enquiry: { corrections: enquiryDiff(enqBase, enq) } } : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        setErrors(json.errors ?? {});
        setBanner({ tone: "error", text: json.message || `Could not save (${res.status}).` });
        if (json.errors) {
          // Open every section holding an error so it is visible.
          const keys = Object.keys(json.errors).join(" ");
          setOpen((o) => ({
            ...o,
            0: o[0] || /enquiry/.test(keys),
            1: o[1] || /visitDate|duration|project|flats/.test(keys), 3: o[3] || /Budget|Contribution|registration/.test(keys),
            4: o[4] || /financials|loanPlanned/.test(keys), 5: o[5] || /useType|planningPurchase|loanPlanned|familyMembers/.test(keys), 6: o[6] || /smAssessment|nextAction|supervisor/.test(keys), 7: o[7] || /nextVisit/.test(keys)
          }));
        }
        topRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
        return;
      }
      const saved: Dto = json.data;
      setErrors({});
      setBaseline(JSON.stringify(saved.report));
      if (action === "submit") {
        const msg = current?.status === "submitted" ? "Visit report updated." : "Visit report submitted.";
        onSubmitted?.(msg);
        await load(saved.id);
        setBanner({ tone: "ok", text: msg });
      } else {
        await load(saved.id);
        setBanner({ tone: "ok", text: "Draft saved. You can come back and finish it any time." });
      }
    } catch (e: any) {
      setBanner({ tone: "error", text: e?.message || "Network error. Your changes are still here — try again." });
    } finally {
      setBusy(null);
    }
  };

  const discardDraft = async () => {
    if (!current || current.status !== "draft" || busy) return;
    setBusy("draft");
    try {
      const res = await fetch(`/api/site-visit-reports/${current.id}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) { setBanner({ tone: "error", text: json.message || "Could not discard the draft." }); return; }
      await load("new");
    } finally { setBusy(null); }
  };

  const requestClose = () => (dirty && !readOnly ? setConfirmClose(true) : onClose());
  const switchTo = (id: number | "new") => {
    if (!data || id === selected) return;
    if (dirty && !readOnly && !window.confirm("Discard your unsaved changes to this report?")) return;
    const autoProject = id === "new" && options.projects.length === 1 ? options.projects[0] : undefined;
    openReport(data, id, autoProject);
  };

  const filled = (keys: unknown[]) => keys.filter((v) => (Array.isArray(v) ? v.length > 0 : v != null && v !== "" && v !== false)).length;
  const ro = readOnly;
  const loanPlannedField = (
    <Field label="Loan Planned" s={s} error={errors.loanPlanned}>
      <Radio name="Loan planned" disabled={ro} value={form.loanPlanned} options={SV.LOAN_PLANNED} onChange={(v) => set("loanPlanned", v)} s={s} />
    </Field>
  );
  // Next visit: separate date and time inputs, composed into one local timestamp.
  // Picking a date pre-fills a visible 11:00 that the user can change.
  const nextLocal = form.nextVisitAt ? toLocalInput(form.nextVisitAt) : "";
  const [nextDate, nextTime] = nextLocal ? nextLocal.split("T") : ["", ""];
  const setNext = (date: string, time: string) =>
    set("nextVisitAt", date ? new Date(`${date}T${time || "11:00"}`).toISOString() : null);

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

  return (
    <Shell s={s} theme={theme} isDark={isDark} onClose={requestClose} title={SV.MODULE_NAME} subtitle={data.lead.name}>
      <div ref={topRef} />
      {/* Visit history / draft switcher */}
      <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-0.5 px-0.5 custom-scrollbar">
        {data.permissions.canCreate && !data.reports.some((r) => r.status === "draft" && r.createdBy.id === currentUserId) && (
          <button type="button" onClick={() => switchTo("new")} className={`${s.pill(selected === "new")} cursor-pointer shrink-0`}>
            <FaPlus className="inline text-[8px] mr-1" />New Visit
          </button>
        )}
        {data.reports.map((r) => (
          <button key={r.id} type="button" onClick={() => switchTo(r.id)} className={`${s.pill(selected === r.id)} cursor-pointer shrink-0`}>
            {r.status === "draft" ? "Draft · " : ""}{new Date(r.report.visitDate + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}
            {r.status === "submitted" && <span className="opacity-60"> · {r.createdBy.name.split(" ")[0]}</span>}
          </button>
        ))}
      </div>

      {(ro || banner) && (
        <div className="flex flex-col gap-1.5">
          {ro && (
            <div className={`flex items-center gap-2 rounded-xl px-3 py-2 text-[11px] ${isDark ? "bg-white/5 text-gray-300" : "bg-black/[0.04] text-gray-600"}`}>
              <FaLock className="text-[9px]" />
              {data.lead.locked ? "This lead is closed or lost, so its visit reports are read-only."
                : current ? `Submitted by ${current.createdBy.name}. Only the author or an admin can edit it.` : "You can view visit reports for this lead."}
            </div>
          )}
          {banner && (
            <div role={banner.tone === "error" ? "alert" : "status"} className={`rounded-xl px-3 py-2 text-[11px] ${banner.tone === "error"
              ? "bg-red-500/10 text-red-500 border border-red-500/20" : isDark ? "bg-emerald-500/10 text-emerald-400" : "bg-emerald-50 text-emerald-700"}`}>
              {banner.text}
            </div>
          )}
        </div>
      )}


      {/* 1 ── Site visit details */}
      <Section n={secNo(1)} title="Site Visit Details" open={!!open[1]} onToggle={() => setOpen((o) => ({ ...o, 1: !o[1] }))} s={s} isDark={isDark}
        filled={filled([form.projectId, form.visitDate, form.duration.value, form.otherProjectVisited, form.visitPlannedBy])}>
        {optionsError && (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-[11px] bg-amber-500/10 text-amber-600 border border-amber-500/20">
            <span className="flex-1 min-w-0">{optionsError} Project, flat and supervisor lists are empty until they load.</span>
            <button type="button" onClick={() => void reloadOptions()} className="px-2.5 py-1 rounded-lg font-semibold border border-current cursor-pointer">Retry</button>
          </div>
        )}
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Project / Building" s={s} error={errors.projectId}>
            <Select s={s} disabled value={form.projectId ?? ""} aria-label="Project"
              onChange={(e) => {
                const p = options.projects.find((x) => x.id === Number(e.target.value));
                // Flats picked from the previous project's inventory no longer apply.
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
              <option value="">{optionsError ? "Projects unavailable" : options.projects.length ? "Select project" : "No projects in inventory"}</option>
              {options.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
          {/* <Field label="Site Visit Date" s={s} error={errors.visitDate}>
            <input type="date" disabled={ro} value={form.visitDate || SV.todayIso()} onChange={(e) => set("visitDate", e.target.value)} className={s.input} aria-label="Site visit date" />
          </Field> */}
          <Field label="Duration at Site" s={s} error={errors.duration}>
            <AmountUnit>
              <input type="number" inputMode="numeric" min={1} disabled={ro} placeholder="0" aria-label="Duration" value={form.duration.value ?? ""}
                onChange={(e) => set("duration", { ...form.duration, value: numOrNull(e.target.value), unit: form.duration.unit ?? "minutes" })}
                className={s.amount} />
              <Select s={s} disabled={ro} aria-label="Duration unit" value={form.duration.unit ?? "minutes"} onChange={(e) => set("duration", { ...form.duration, unit: e.target.value })}>
                {SV.DURATION_UNITS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
              </Select>
            </AmountUnit>
          </Field>
          <Field label="Other Project Visited" s={s} error={errors.otherProjectVisited}>
            <Radio name="Other project visited" disabled={ro} value={form.otherProjectVisited === true ? "yes" : form.otherProjectVisited === false ? "no" : null}
              options={[{ value: "yes", label: "Yes" }, { value: "no", label: "No" }]}
              onChange={(v) => set("otherProjectVisited", v === "yes" ? true : v === "no" ? false : null)} s={s} />
          </Field>
          <Field label="Project Code Name" s={s}>
            <input type="text" disabled={ro} placeholder="Marketing / code name (optional)"
              value={form.projectCodeName} onChange={(e) => set("projectCodeName", e.target.value)} className={s.input} aria-label="Project code name" />
          </Field>
        </div>
        <Field label="Visit Planned By" s={s} error={errors.visitPlannedBy}>
          <Radio name="Visit planned by" disabled={ro} value={form.visitPlannedBy} options={SV.PLANNED_BY} onChange={(v) => set("visitPlannedBy", v)} s={s} />
        </Field>

        <div className="flex items-center justify-between pt-1">
          <span className={`text-[12px] font-semibold ${s.text}`}>Flats Shown <span className={`font-normal ${s.muted}`}>({form.flats.length})</span></span>
          {errors.flats && <span className={s.error}>{errors.flats}</span>}
        </div>
        {form.flats.map((flat, i) => (
          <FlatCard key={flat.id ?? `new-${i}`} i={i} flat={flat} s={s} isDark={isDark} ro={ro} wings={wings} units={projectUnits}
            canRemove={form.flats.length > 1} errors={errors}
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
      </Section>

      {/* 2 ── Customer feedback & property preferences */}
      <Section n={secNo(2)} title="Customer Feedback & Property Preferences" open={!!open[2]} onToggle={() => setOpen((o) => ({ ...o, 2: !o[2] }))} s={s} isDark={isDark}
        filled={filled([form.directionVastu, form.buildingPreferences, form.preferredView, form.futurePreferredLocation, form.previousSiteVisits, form.developerConnection, form.competitorPlans])}>
        <Field label="Direction & Vastu" s={s} error={errors.directionVastu}>
          <Checks name="Direction and vastu" disabled={ro} value={form.directionVastu} options={SV.DIRECTIONS} s={s}
            onToggle={(v) => set("directionVastu", SV.toggleDirection(form.directionVastu, v))} />
        </Field>
        <Field label="Building Preferences" s={s}>
          <Checks name="Building preferences" disabled={ro} value={form.buildingPreferences} options={SV.BUILDING_PREFERENCES} s={s}
            onToggle={(v) => set("buildingPreferences", toggle(form.buildingPreferences, v))} />
          {form.buildingPreferences.includes("other") && (
            <input disabled={ro} value={form.buildingPreferencesOther} onChange={(e) => set("buildingPreferencesOther", e.target.value)}
              placeholder="Other building preference" className={`${s.input} mt-2`} aria-label="Other building preference" />
          )}
        </Field>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Preferred View" hint="optional" s={s}>
            <input disabled={ro} value={form.preferredView} onChange={(e) => set("preferredView", e.target.value)} className={s.input} aria-label="Preferred view" />
          </Field>
          <Field label="Future Preferred Location" hint="optional" s={s}>
            <input disabled={ro} value={form.futurePreferredLocation} onChange={(e) => set("futurePreferredLocation", e.target.value)} className={s.input} aria-label="Future preferred location" />
          </Field>
          <Field label="Previous Site Visits" hint="optional" s={s}>
            <input disabled={ro} value={form.previousSiteVisits} onChange={(e) => set("previousSiteVisits", e.target.value)} placeholder="Other projects seen" className={s.input} aria-label="Previous site visits" />
          </Field>
          <Field label="Connections with Developer" s={s}>
            <Radio name="Connections with developer" disabled={ro} value={form.developerConnection} options={SV.DEVELOPER_CONNECTION} onChange={(v) => set("developerConnection", v)} s={s} />
          </Field>
        </div>
        <Field label="Competitor Visit Plans" s={s}>
          <Checks name="Competitor visit plans" disabled={ro} value={form.competitorPlans} options={SV.COMPETITOR_PLANS} s={s}
            onToggle={(v) => set("competitorPlans", toggle(form.competitorPlans, v))} />
          {form.competitorPlans.length > 0 && (
            <input disabled={ro} value={form.competitorDetails} onChange={(e) => set("competitorDetails", e.target.value)}
              placeholder="Which builder / project? (optional)" className={`${s.input} mt-2`} aria-label="Competitor visit details" />
          )}
        </Field>
      </Section>

      {/* 3 ── Pricing & negotiation (visit level; per-flat quote/offer live on each flat) */}
      <Section n={secNo(3)} title="Pricing & Negotiation" open={!!open[3]} onToggle={() => setOpen((o) => ({ ...o, 3: !o[3] }))} s={s} isDark={isDark}
        filled={filled([form.customerBudget.amount, form.ownContribution.amount, form.specialOffers, form.registrationPlan])}>
        <p className={`text-[10px] ${s.muted}`}>Quoted price, unit offered and the customer&apos;s offer are recorded on each flat in Section 1.</p>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Customer's Budget" s={s} error={errors.customerBudget}>
            <MoneyInput label="Customer budget" disabled={ro} value={form.customerBudget} units={SV.MONEY_UNITS} s={s} onChange={(m) => set("customerBudget", m)} />
          </Field>
          <Field label="Own Contribution" s={s} error={errors.ownContribution}>
            <MoneyInput label="Own contribution" disabled={ro} value={form.ownContribution} units={SV.MONEY_UNITS} s={s} onChange={(m) => set("ownContribution", m)} />
          </Field>
        </div>
        <Field label="Special Offers Given" hint="optional" s={s}>
          <input disabled={ro} value={form.specialOffers} onChange={(e) => set("specialOffers", e.target.value)} className={s.input} aria-label="Special offers given" />
        </Field>
        <Field label="Registration Plan" s={s}>
          <Radio name="Registration plan" disabled={ro} value={form.registrationPlan} options={SV.REGISTRATION_PLANS} onChange={(v) => set("registrationPlan", v)} s={s} />
        </Field>
        {current && current.priceHistory.length > 0 && (
          <details className={`rounded-xl px-3 py-2 ${isDark ? "bg-white/[0.03]" : "bg-black/[0.03]"}`}>
            <summary className={`text-[11px] font-semibold cursor-pointer ${s.muted}`}><FaHistory className="inline text-[9px] mr-1.5" />Price & offer history ({current.priceHistory.length})</summary>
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
      </Section>

      {/* 4 ── Financial profile (server decides who may see it) */}
      {financialsVisible && (
        <Section n={secNo(4)} title="Customer Financial Profile" open={!!open[4]} onToggle={() => setOpen((o) => ({ ...o, 4: !o[4] }))} s={s} isDark={isDark}
          filled={form.financials.notDisclosed ? 1 : filled([form.financials.workProfile, form.financials.jobLocation, form.financials.monthlyIncome.amount, form.financials.loanEligibility, form.financials.cibilScore, form.financials.preferredBank])}>
          <label className={`flex items-center gap-2 text-[12px] cursor-pointer ${s.text}`}>
            <input type="checkbox" disabled={ro} checked={form.financials.notDisclosed}
              onChange={(e) => setFin(e.target.checked ? { ...SV.emptyFinancials(), notDisclosed: true } : { notDisclosed: false })} />
            Customer did not disclose financial details
          </label>
          {!form.financials.notDisclosed && (
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
              <Field label="Work Profile" s={s} error={errors["financials.workProfile"]}>
                <Select s={s} disabled={ro} value={form.financials.workProfile ?? ""} onChange={(e) => setFin({ workProfile: e.target.value || null })} aria-label="Work profile">
                  <option value="">Not captured</option>
                  {SV.WORK_PROFILES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </Field>
              <Field label="Job Location" hint="optional" s={s}>
                <input disabled={ro} value={form.financials.jobLocation} onChange={(e) => setFin({ jobLocation: e.target.value })} className={s.input} aria-label="Job location" />
              </Field>
              <Field label="Monthly Salary / Income" s={s} error={errors["financials.monthlyIncome"]}>
                <MoneyInput label="Monthly income" disabled={ro} value={form.financials.monthlyIncome} units={SV.INCOME_UNITS} s={s} onChange={(m) => setFin({ monthlyIncome: m })} />
              </Field>
              <Field label="CIBIL Score" hint="300–900" s={s} error={errors["financials.cibilScore"]}>
                <input type="number" inputMode="numeric" min={300} max={900} disabled={ro} value={form.financials.cibilScore ?? ""}
                  onChange={(e) => setFin({ cibilScore: numOrNull(e.target.value) })} className={s.input} aria-label="CIBIL score" />
              </Field>
              <Field label="Preferred Bank" s={s}>
                <Select s={s} disabled={ro} value={form.financials.preferredBank ?? ""} onChange={(e) => setFin({ preferredBank: e.target.value || null })} aria-label="Preferred bank">
                  <option value="">Not captured</option>
                  {SV.BANKS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </Field>
            </div>
          )}
          {!form.financials.notDisclosed && (
            <Field label="Loan Eligibility" s={s}>
              <Radio name="Loan eligibility" disabled={ro} value={form.financials.loanEligibility} options={SV.LOAN_ELIGIBILITY} onChange={(v) => setFin({ loanEligibility: v })} s={s} />
            </Field>
          )}
          {loanPlannedField}
        </Section>
      )}

      {/* 5 ── Customer background */}
      <Section n={secNo(5)} title="Customer Background & Purchase Intent" open={!!open[5]} onToggle={() => setOpen((o) => ({ ...o, 5: !o[5] }))} s={s} isDark={isDark}
        filled={filled([form.decisionMakerName, form.familyMembers, form.currentResidence, form.desiredConfigurations, form.useType, form.planningPurchase, ...(financialsVisible ? [] : [form.loanPlanned])])}>
        <div className={`grid grid-cols-2 gap-2 rounded-xl px-3 py-2 ${isDark ? "bg-white/[0.03]" : "bg-black/[0.03]"}`}>
          <div className="min-w-0"><span className={s.label}>Enquiry Source</span><span className={`block truncate text-[12px] ${s.text}`}>{data.lead.enquirySource || "—"}</span></div>
          <div className="min-w-0"><span className={s.label}>Preferred Location</span><span className={`block truncate text-[12px] ${s.text}`}>{data.lead.preferredLocation || "—"}</span></div>
        </div>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Decision Maker Name" hint="optional" s={s}>
            <input disabled={ro} value={form.decisionMakerName} onChange={(e) => set("decisionMakerName", e.target.value)} className={s.input} aria-label="Decision maker name" />
          </Field>
          <Field label="Family Members" hint="optional" s={s} error={errors.familyMembers}>
            <input type="number" inputMode="numeric" min={0} disabled={ro} value={form.familyMembers ?? ""} onChange={(e) => set("familyMembers", numOrNull(e.target.value))} className={s.input} aria-label="Family members" />
          </Field>
        </div>
        <Field label="Current Residence" s={s}>
          <Radio name="Current residence" disabled={ro} value={form.currentResidence} options={SV.RESIDENCE} onChange={(v) => set("currentResidence", v)} s={s} />
        </Field>
        <Field label="Desired Configuration" s={s}>
          <Checks name="Desired configuration" disabled={ro} value={form.desiredConfigurations} options={SV.CONFIGURATIONS} s={s}
            onToggle={(v) => set("desiredConfigurations", toggle(form.desiredConfigurations, v))} />
        </Field>
        <Field label="Use Type" s={s} error={errors.useType}>
          <Radio name="Use type" disabled={ro} value={form.useType} options={SV.USE_TYPES} onChange={(v) => set("useType", v)} s={s} />
        </Field>
        <Field label="Planning to Purchase" s={s} error={errors.planningPurchase}>
          <Radio name="Planning to purchase" disabled={ro} value={form.planningPurchase} options={SV.PURCHASE_TIMELINES} onChange={(v) => set("planningPurchase", v)} s={s} />
        </Field>
        {/* Without the financial section, Loan Planned (not itself a financial
            figure, and visible on the lead to every role) is asked here. */}
        {!financialsVisible && loanPlannedField}
      </Section>

      {/* 6 ── Internal sales feedback (withheld by the server from receptionists on others' reports) */}
      {internalVisible && (
        <Section n={secNo(6)} title="Internal Sales Feedback" open={!!open[6]} onToggle={() => setOpen((o) => ({ ...o, 6: !o[6] }))} s={s} isDark={isDark}
          filled={filled([form.supervisorUserId, form.smAssessment, form.objections, form.nextAction, form.smComments])}>
          <Field label="Sales Manager Assessment" s={s} error={errors.smAssessment}>
            <Radio name="Sales manager assessment" disabled={ro} value={form.smAssessment} options={SV.ASSESSMENTS} onChange={(v) => set("smAssessment", v)} s={s} />
          </Field>
          <Field label="Next Action Required" s={s} error={errors.nextAction}>
            <Radio name="Next action required" disabled={ro} value={form.nextAction} options={SV.NEXT_ACTIONS} onChange={(v) => set("nextAction", v)} s={s} />
          </Field>
          <Field label="Main Customer Objections" s={s}>
            <Checks name="Main customer objections" disabled={ro} value={form.objections} options={SV.OBJECTIONS} s={s} onToggle={(v) => set("objections", toggle(form.objections, v))} />
            {form.objections.includes("other") && (
              <input disabled={ro} value={form.objectionOther} onChange={(e) => set("objectionOther", e.target.value)} placeholder="Other objection" className={`${s.input} mt-2`} aria-label="Other objection details" />
            )}
          </Field>
          <Field label="Supervisor / Senior Present" s={s} error={errors.supervisorUserId}>
            <Select s={s} disabled={ro} value={form.supervisorUserId ?? ""} onChange={(e) => set("supervisorUserId", e.target.value ? Number(e.target.value) : null)} aria-label="Supervisor present">
              <option value="">None</option>
              {options.employees.map((u) => <option key={u.id} value={u.id}>{u.name} · {u.role}</option>)}
            </Select>
          </Field>
          <Field label="Sales Manager Comments" hint="internal · optional" s={s}>
            <textarea rows={2} disabled={ro} value={form.smComments} onChange={(e) => set("smComments", e.target.value)} className={s.textarea} aria-label="Sales manager comments" />
          </Field>
        </Section>
      )}

      {/* 7 ── Follow-up & next visit */}
      <Section n={secNo(7)} title="Follow-up & Next Visit" open={!!open[7]} onToggle={() => setOpen((o) => ({ ...o, 7: !o[7] }))} s={s} isDark={isDark}
        filled={filled([form.nextVisitPlanned, form.followupRemarks])}>
        <Field label="Next Site Visit Planned" s={s}>
          <Radio name="Next site visit planned" disabled={ro} value={form.nextVisitPlanned == null ? null : form.nextVisitPlanned ? "yes" : "no"}
            options={[{ value: "yes", label: "Yes" }, { value: "no", label: "No" }]}
            onChange={(v) => setForm((f) => ({ ...f, nextVisitPlanned: v == null ? null : v === "yes", ...(v === "yes" ? {} : { nextVisitAt: null, nextVisitPlannedBy: null }) }))} s={s} />
        </Field>
        {form.nextVisitPlanned && (
          <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
            <Field label="Planned Visit Date *" s={s} error={errors.nextVisitAt}>
              <input type="date" disabled={ro} aria-label="Planned visit date" min={SV.todayIso()}
                value={nextDate} onChange={(e) => setNext(e.target.value, nextTime)} className={s.input} />
            </Field>
            <Field label="Planned Visit Time" s={s}>
              <input type="time" disabled={ro || !nextDate} aria-label="Planned visit time"
                value={nextTime} onChange={(e) => setNext(nextDate, e.target.value)} className={s.input} />
            </Field>
            <Field label="Planned Visit By" s={s}>
              <Radio name="Planned visit by" disabled={ro} value={form.nextVisitPlannedBy} options={SV.PLANNED_BY} onChange={(v) => set("nextVisitPlannedBy", v)} s={s} />
            </Field>
          </div>
        )}
        <Field label="Follow-up Remarks" hint="optional" s={s}>
          <textarea rows={2} disabled={ro} value={form.followupRemarks} onChange={(e) => set("followupRemarks", e.target.value)} className={s.textarea} aria-label="Follow-up remarks" />
        </Field>
      </Section>

      {/* Footer */}
      {!ro && (
        <div className={`sticky bottom-0 -mx-3 px-3 pt-2 pb-1 flex flex-wrap items-center gap-2 ${isDark ? "bg-gradient-to-t from-[#1C1C1E] via-[#1C1C1E]/95" : "bg-gradient-to-t from-white via-white/95"} to-transparent`}>
          {current?.status === "draft" && (
            <button type="button" onClick={discardDraft} disabled={!!busy} className="px-3 py-2 rounded-xl text-[11px] font-semibold text-red-500 hover:bg-red-500/10 cursor-pointer disabled:opacity-50">
              <FaTrash className="inline text-[9px] mr-1" />Discard Draft
            </button>
          )}
          <span className={`text-[10px] ${s.muted} mr-auto`}>{dirty ? "Unsaved changes" : ""}</span>
          {current?.status !== "submitted" && (
            <button type="button" onClick={() => save("draft")} disabled={!!busy}
              className={`px-4 py-2 rounded-xl text-xs font-semibold border cursor-pointer disabled:opacity-50 ${isDark ? "border-white/15 text-white hover:bg-white/5" : "border-black/10 text-gray-800 hover:bg-black/[0.03]"}`}>
              {busy === "draft" ? "Saving…" : "Save Draft"}
            </button>
          )}
          <button type="button" onClick={() => save("submit")} disabled={!!busy}
            className={`px-5 py-2 rounded-xl text-xs font-bold cursor-pointer disabled:opacity-50 ${theme.btnPrimary}`}>
            {busy === "submit" ? "Submitting…" : current?.status === "submitted" ? "Update Report" : "Submit Visit Report"}
          </button>
        </div>
      )}

      {confirmClose && (
        <div role="alertdialog" aria-label="Unsaved changes" className={`sticky bottom-0 rounded-xl p-3 border flex flex-wrap items-center gap-2 ${isDark ? "bg-[#2C2C2E] border-white/10" : "bg-white border-black/10 shadow-lg"}`}>
          <span className={`text-[12px] flex-1 ${s.text}`}>You have unsaved changes.</span>
          <button type="button" onClick={() => setConfirmClose(false)} className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer ${s.text}`}>Keep Editing</button>
          {current?.status !== "submitted" && (
            <button type="button" onClick={async () => { setConfirmClose(false); await save("draft"); onClose(); }} className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer ${theme.btnSecondary ?? ""}`}>Save Draft & Close</button>
          )}
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-[11px] font-semibold text-red-500 cursor-pointer">Discard</button>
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

function Shell({ children, s, theme, isDark, onClose, title, subtitle }: { children: React.ReactNode; s: S; theme: Theme; isDark: boolean; onClose: () => void; title: string; subtitle?: string }) {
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
          {wings.length ? (
            <Select s={s} disabled={ro} value={flat.wing} onChange={(e) => onChange({ wing: e.target.value, inventoryUnitId: null, flatNo: "" })} aria-label={`Flat ${i + 1} wing`}>
              <option value="">Wing</option>
              {wings.map((w) => <option key={w} value={w}>{w}</option>)}
            </Select>
          ) : (
            <Select s={s} disabled={ro} value={flat.wing} onChange={(e) => onChange({ wing: e.target.value })} aria-label={`Flat ${i + 1} wing`}>
              <option value="">Wing</option>
              {["A", "B", "C", "D"].map((w) => <option key={w} value={w}>{w}</option>)}
            </Select>
          )}
        </Field>
        <Field label="Flat Number" s={s} error={err("flatNo")}>
          {hasInventory ? (
            <Select s={s} disabled={ro} value={flat.inventoryUnitId ?? ""} onChange={(e) => pickUnit(e.target.value, "shown")} aria-label={`Flat ${i + 1} number`}>
              <option value="">{flat.flatNo && !flat.inventoryUnitId ? flat.flatNo : "Flat"}</option>
              {flatsIn(flat.wing).map((u) => <option key={u.id} value={u.id}>{u.flat_no} · {u.unit_type}{u.status !== "available" ? ` (${u.status})` : ""}</option>)}
            </Select>
          ) : (
            <input type="text" inputMode="numeric" disabled={ro} value={flat.flatNo} onChange={(e) => onChange({ flatNo: e.target.value })} placeholder="e.g. 704" className={s.input} aria-label={`Flat ${i + 1} number`} />
          )}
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
        {hasInventory ? (
          <Select s={s} disabled={ro} value={flat.offeredUnitId ?? ""} onChange={(e) => pickUnit(e.target.value, "offered")} aria-label={`Flat ${i + 1} unit offered`}>
            <option value="">{flat.offeredFlatNo && !flat.offeredUnitId ? `${flat.offeredWing}-${flat.offeredFlatNo}` : "Same as shown / not offered"}</option>
            {units.map((u) => <option key={u.id} value={u.id}>{unitWing(u)}-{u.flat_no} · {u.unit_type}</option>)}
          </Select>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            <input disabled={ro} value={flat.offeredWing} onChange={(e) => onChange({ offeredWing: e.target.value })} placeholder="Wing" className={s.input} aria-label={`Flat ${i + 1} offered wing`} />
            <input disabled={ro} value={flat.offeredFlatNo} onChange={(e) => onChange({ offeredFlatNo: e.target.value })} placeholder="Flat no." className={s.input} aria-label={`Flat ${i + 1} offered flat number`} />
          </div>
        )}
      </Field>
      <Field label="Customer Comments on Flat" hint="optional" s={s}>
        <textarea rows={2} disabled={ro} value={flat.customerComments} onChange={(e) => onChange({ customerComments: e.target.value })} className={s.textarea} aria-label={`Flat ${i + 1} customer comments`} />
      </Field>
    </div>
  );
}

// ── Walk-in enquiry details ──────────────────────────────────────────────────
// The lead's own record, shown inside the report. Editable fields start at the
// lead's current values; a field that differs is a correction ("was …"), sent
// with the report and applied to the lead on submit. Mobile, alternate mobile,
// source and assignment are read-only (phones arrive masked by the server).
const asOpts = (xs: readonly string[]): Opt[] => xs.map((x) => ({ value: x, label: x }));
const fmtDate = (iso: string | null, withTime = false) => {
  if (!iso) return null;
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("en-IN", {
    day: "2-digit", month: "short", year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" } : {}),
  });
};

function ReadOnlyValue({ label, value, s }: { label: string; value: string | null | undefined; s: S }) {
  return (
    <div className="min-w-0">
      <span className={s.label}>{label}</span>
      <span className={`block truncate text-[12px] ${value ? s.text : `${s.muted} italic`}`}>{value || "Not provided"}</span>
    </div>
  );
}

function EnquiryDetails({ s, isDark, block, value, base, errors, ro, snapshot, onChange }: {
  s: S; isDark: boolean; block: EnquiryBlock; value: EnquiryEditable; base: EnquiryEditable; errors: Record<string, string>;
  ro: boolean; snapshot: EnquirySnapshot | null; onChange: (patch: Partial<EnquiryEditable>) => void;
}) {
  const ctx = block.context;
  const changed = (f: EnquiryField) => !ED.sameEnquiryValue(f, base[f], value[f]);
  const lastFix = (f: EnquiryField) => block.corrections.find((c) => c.field === f);
  const group = `rounded-xl px-3 py-2.5 flex flex-col gap-3 ${isDark ? "bg-white/[0.03]" : "bg-black/[0.025]"}`;
  const heading = `text-[11px] font-semibold ${s.text}`;

  /** Label row for an editable field: correction marker + undo, or the last recorded correction. */
  const Note = ({ f }: { f: EnquiryField }) => {
    if (changed(f)) {
      return (
        <p className={`mt-1 text-[10px] flex flex-wrap items-center gap-1.5 ${isDark ? "text-amber-300" : "text-amber-700"}`} data-testid={`enquiry-corrected-${f}`}>
          <span className="font-semibold">Corrected</span>
          <span className="opacity-80">· was {ED.displayEnquiryValue(f, base[f])}</span>
          {!ro && (
            <button type="button" onClick={() => onChange({ [f]: structuredClone(base[f]) } as Partial<EnquiryEditable>)}
              className="underline cursor-pointer" aria-label={`Undo ${ED.enquiryFieldLabel(f)} correction`}>Undo</button>
          )}
        </p>
      );
    }
    const h = lastFix(f);
    return h ? (
      <p className={`mt-1 text-[10px] ${s.muted}`}>
        Corrected by {h.changedBy}, {fmtDate(h.changedAt, true)} · originally {h.oldValue ?? "Not provided"}
      </p>
    ) : null;
  };
  const err = (f: string) => errors[`enquiry.${f}`];
  const text = (f: "name" | "email" | "address" | "pinCode" | "city" | "preferredLocation", label: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <Field label={label} s={s} error={err(f)}>
      <input disabled={ro} value={value[f]} placeholder={ro ? "Not provided" : ""} aria-label={label}
        onChange={(e) => onChange({ [f]: e.target.value } as Partial<EnquiryEditable>)} className={s.input} {...extra} />
      <Note f={f} />
    </Field>
  );
  const b = value.budget;
  const setBound = (which: "min" | "max", patch: Partial<ED.BudgetBound>) =>
    onChange({ budget: { ...b, [which]: { ...b[which], ...patch } } });
  const configOpts = value.configuration && !(ED.CONFIG_OPTIONS as readonly string[]).includes(value.configuration)
    ? [value.configuration, ...ED.CONFIG_OPTIONS] : [...ED.CONFIG_OPTIONS];
  const snapFixes = snapshot && !snapshot.pending ? Object.entries(snapshot.corrections ?? {}) : [];

  return (
    <div className="flex flex-col gap-3" data-testid="enquiry-details">
      {!ro && (
        <p className={`text-[11px] ${s.muted}`}>
          These are the lead&apos;s walk-in details. Correct anything the customer clarified during the visit; corrections are saved to the lead when you submit.
        </p>
      )}

      <div className={group}>
        <span className={heading}>Enquiry &amp; Assignment</span>
        <div className="grid grid-cols-2 @md:grid-cols-3 gap-3">
          <ReadOnlyValue s={s} label="Enquiry Date" value={fmtDate(ctx.enquiryDate)} />
          <ReadOnlyValue s={s} label="Site Location" value={ctx.siteLocation} />
          <ReadOnlyValue s={s} label="Assigned Sales Manager" value={ctx.assignedTo} />
          <ReadOnlyValue s={s} label="Assigned By" value={ctx.assignedBy} />
          <ReadOnlyValue s={s} label="Assignment Date" value={fmtDate(ctx.assignedAt, true)} />
        </div>
      </div>

      <div className={group}>
        <span className={heading}>Personal Details</span>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          {text("name", "Customer Name")}
          {text("email", "Email", { type: "email", inputMode: "email" })}
          <ReadOnlyValue s={s} label="Mobile" value={ctx.mobile} />
          <ReadOnlyValue s={s} label="Alternate Mobile" value={ctx.altMobile} />
        </div>
        {text("address", "Address")}
        <div className="grid grid-cols-2 gap-3">
          {text("pinCode", "PIN Code", { inputMode: "numeric", maxLength: 6 })}
          {text("city", "City")}
        </div>
        <Field label="Occupation" s={s} error={err("occupation")}>
          <Radio name="Occupation" disabled={ro} value={value.occupation || null} options={asOpts(ED.OCCUPATIONS)} s={s}
            onChange={(v) => onChange({ occupation: v ?? "" })} />
          <Note f="occupation" />
        </Field>
      </div>

      <div className={group}>
        <span className={heading}>Dream Home Preferences</span>
        <Field label="Budget" s={s} error={err("budget")}>
          <div className="flex flex-col gap-2">
            <button type="button" role="switch" aria-checked={b.notDisclosed} disabled={ro}
              onClick={() => onChange({ budget: b.notDisclosed ? ED.emptyBudget() : { ...ED.emptyBudget(), notDisclosed: true } })}
              className={`${s.pill(b.notDisclosed)} self-start ${ro ? "cursor-default" : "cursor-pointer"}`}>
              {b.notDisclosed ? "✓ Not Disclosed" : "Not Disclosed?"}
            </button>
            {b.notDisclosed ? (
              <p className={`text-[11px] ${s.muted}`}>The customer chose not to share a budget.</p>
            ) : (
              <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
                {(["min", "max"] as const).map((w) => (
                  <div key={w} className="min-w-0">
                    <span className={s.label}>{w === "min" ? "Minimum" : "Maximum"}</span>
                    <AmountUnit>
                      <input type="number" inputMode="decimal" min={0} step="0.01" disabled={ro} placeholder={ro ? "—" : "0"}
                        aria-label={`Budget ${w === "min" ? "minimum" : "maximum"}`} value={b[w].amount ?? ""}
                        onChange={(e) => setBound(w, { amount: numOrNull(e.target.value) })} className={s.amount} />
                      <Select s={s} disabled={ro} aria-label={`Budget ${w === "min" ? "minimum" : "maximum"} unit`} value={b[w].unit}
                        onChange={(e) => setBound(w, { unit: e.target.value === "crore" ? "crore" : "lakh" })}>
                        {ED.BUDGET_UNITS.map((u) => <option key={u.value} value={u.value}>{u.label}</option>)}
                      </Select>
                    </AmountUnit>
                    {errors[`enquiry.budget.${w}`] && <p className={s.error} role="alert">{errors[`enquiry.budget.${w}`]}</p>}
                  </div>
                ))}
              </div>
            )}
            {block.budgetUnparsed && !changed("budget") && (
              <p className={`text-[10px] ${s.muted}`}>Recorded at the desk as “{block.budgetUnparsed}”. Enter a range only to replace it.</p>
            )}
            {!b.notDisclosed && b.min.amount == null && b.max.amount == null && !block.budgetUnparsed && (
              <p className={`text-[10px] ${s.muted} italic`} data-testid="budget-not-provided">Not provided</p>
            )}
          </div>
          <Note f="budget" />
        </Field>
        <div className="grid grid-cols-1 @md:grid-cols-2 gap-3">
          <Field label="Configuration" s={s} error={err("configuration")}>
            <Select s={s} disabled={ro} aria-label="Configuration" value={value.configuration}
              onChange={(e) => onChange({ configuration: e.target.value })}>
              <option value="">{ro ? "Not provided" : "Select configuration"}</option>
              {configOpts.map((c) => <option key={c} value={c}>{c}</option>)}
            </Select>
            <Note f="configuration" />
          </Field>
          {text("preferredLocation", "Preferred Location")}
        </div>
        <Field label="Purpose" s={s} error={err("purpose")}>
          <Radio name="Purpose" disabled={ro} value={value.purpose || null} options={asOpts(ED.PURPOSES)} s={s}
            onChange={(v) => onChange({ purpose: v ?? "" })} />
          <Note f="purpose" />
        </Field>
        <Field label="Loan Planned" s={s} error={err("loanPlanned")}>
          <Radio name="Enquiry loan planned" disabled={ro} value={value.loanPlanned || null} options={asOpts(ED.LOAN_PLANNED_OPTIONS)} s={s}
            onChange={(v) => onChange({ loanPlanned: v ?? "" })} />
          <Note f="loanPlanned" />
        </Field>
      </div>

      <div className={group}>
        <span className={heading}>Enquiry Source</span>
        <div className="grid grid-cols-2 @md:grid-cols-3 gap-3">
          <ReadOnlyValue s={s} label="Source" value={ctx.source} />
          {ctx.source === "Others" && <ReadOnlyValue s={s} label="Other Source" value={ctx.sourceOther} />}
          {ctx.referralName && <ReadOnlyValue s={s} label="Referred By" value={ctx.referralName} />}
          {(ctx.cpName || ctx.cpCompany || ctx.source === "Channel Partner") && (
            <>
              <ReadOnlyValue s={s} label="Channel Partner" value={ctx.cpName} />
              <ReadOnlyValue s={s} label="CP Company" value={ctx.cpCompany} />
              <ReadOnlyValue s={s} label="CP Phone" value={ctx.cpPhone} />
            </>
          )}
        </div>
      </div>

      {snapFixes.length > 0 && (
        <div className={group} data-testid="enquiry-snapshot">
          <span className={heading}>Corrected in this report</span>
          <ul className="flex flex-col gap-1">
            {snapFixes.map(([k, c]) => c && (
              <li key={k} className={`text-[11px] ${s.text}`}>
                <span className="font-semibold">{ED.enquiryFieldLabel(k)}</span>
                <span className={s.muted}> · {ED.displayEnquiryValue(k as EnquiryField, c.from)} → </span>
                {ED.displayEnquiryValue(k as EnquiryField, c.to)}
                <span className={s.muted}> · {c.by}, {fmtDate(c.at, true)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
