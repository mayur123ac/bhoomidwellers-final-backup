"use client";
// AssignedChannelPartnersView.tsx — the Channel Partners a Sourcing Manager owns.
//
// Distinct from ChannelPartnerEnquiriesTable, which lists CP *enquiries* (one row
// per client walk-in). This lists CP *records* (one row per partner), the unit the
// Sourcing Manager actually manages, and opens each one's full history.
//
// Scope note: the list is filtered by `assigned_to_me`, not restricted by it.
// /api/channel-partners applies no per-manager scoping — assignment here organizes
// ownership, it does not isolate data, and a Sourcing Manager can still browse the
// whole registry from the "Channel Partners" tab exactly as before.
//
// The detail drawer reads /api/channel-partners/[id]/overview. There are no
// partner-level notes or follow-up tables in this CRM: all three live on the lead,
// so visit history / follow-ups / notes are reached through the partner's
// enquiries. The drawer says so rather than showing empty sections that look broken.
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  FaSearch, FaTimes, FaUserTie, FaHandshake, FaMapMarkerAlt, FaPhone,
  FaClipboardList, FaRegCommentDots, FaWalking, FaFileSignature, FaPlus,
  FaFilter, FaSortAlphaDown, FaSortAlphaUp, FaSlidersH, FaUndo, FaGripVertical
} from "react-icons/fa";
import { useCpResource, invalidateCpCache } from "@/lib/hooks/useCpResource";
import {
  CpTableSkeletonRows, CpStatCardsSkeleton, CpDrawerSkeleton, SkeletonBar,
} from "@/components/cp/CpSkeletons";
import SharedColumnFilterDropdown, {
  useColumnFilters, FilterableColumnHeader,
  type FilterableColumn,
} from "@/components/ColumnFilterDropdown";
import { useTablePreferences, SR_NO_KEY, type TableColumnDef } from "@/hooks/useTablePreferences";
import { AdjustColumnsPopover, AdjustColumnsButton } from "@/components/AdjustColumnsPanel";
import LeadInteractionTimeline from "@/components/interactions/LeadInteractionTimeline";
import { useInteractionsEnabled } from "@/components/interactions/useLeadInteractions";
import { useCpFeedbackUnread } from "@/components/cpFeedback/useCpFeedback";

interface Props {
  isDark: boolean;
  t: any;
  title?: string;
  subtitle?: string;
  /** Opens the office-visit registration form. Omit to hide the button. */
  onNewEntry?: () => void;
  /** Bumped by the parent after a save, to force a refetch. */
  refreshKey?: number;
}

const dash = (t: any) => <span className={t.textFaint}>—</span>;

const fmtDate = (raw: any, withTime = false) => {
  if (!raw) return null;
  try {
    return new Date(raw).toLocaleDateString("en-IN", {
      day: "2-digit", month: "short", year: "numeric",
      ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
    });
  } catch { return null; }
};

/** Values the enquiry form writes as placeholders rather than leaving null. */
const real = (v: any) => (v && v !== "N/A" && v !== "Pending" ? v : null);

/** Whether a partner row has all four profile fields filled in. */
const profileComplete = (p: any) =>
  !!(p.office_address && p.gst_number && p.rera_registration_no && p.owner_contact_person);

/**
 * Compute expiry timeline from a partner row. `periodDays` is the org's
 * configured expiry window (organization_settings.cp_expiry_days via
 * /api/settings/cp-expiry-period), default 60 while it loads.
 */
function getExpiryInfo(p: Record<string, any>, periodDays = 60) {
  const baseline = p.last_lead_at || p.assigned_sourcing_manager_at || p.created_at;
  if (!baseline) return { daysLeft: periodDays, color: "green" as const, label: `${periodDays}d left` };
  const ms = Date.now() - new Date(baseline).getTime();
  const daysSince = Math.floor(ms / 86_400_000);
  const daysLeft = Math.max(0, periodDays - daysSince);
  if (p.status === "expired") return { daysLeft: 0, color: "gray" as const, label: "Expired" };
  if (daysLeft > 30) return { daysLeft, color: "green" as const, label: `${daysLeft}d left` };
  if (daysLeft > 10) return { daysLeft, color: "orange" as const, label: `${daysLeft}d left` };
  return { daysLeft, color: "red" as const, label: `${daysLeft}d left` };
}

/** One partner row, as this table reads it. */
type PartnerRow = Record<string, any>;

/** Stable empty list — a `[]` literal would be a new identity on every render. */
const NO_ROWS: PartnerRow[] = [];

/** Per-column skeleton widths mapped to column keys */
const COL_WIDTHS_MAP: Record<string, number> = {
  name: 110,
  company_name: 120,
  owner_contact_person: 100,
  phone: 84,
  city: 70,
  pin_code: 52,
  rera_registration_no: 96,
  gst_number: 104,
  lead_count: 28,
  booking_count: 28,
  _profile: 68,
  status: 56,
  assigned_sourcing_manager_at: 88,
  expiry_timeline: 80,
};

// The signed-in user is never passed in: "assigned to me" is resolved server-side
// from the session cookie, so this component cannot be pointed at another manager.
function AssignedChannelPartnersView({
  isDark, t, title, subtitle, onNewEntry, refreshKey = 0,
}: Props) {
  const [search, setSearch] = useState("");

  // Cached read path. This panel is mounted by `activeView === …`, so leaving the
  // tab and coming back used to unmount it, blank the table and pay the round
  // trip again; now a return paints the previous rows on the first render and
  // revalidates behind them.
  const {
    data: rows, loading, error: loadError, refetch,
  } = useCpResource<PartnerRow[]>("/api/channel-partners?assigned_to_me=true", {
    initial: NO_ROWS,
    refreshKey,
  });

  // The org's configured expiry window (default 60 while this loads).
  const { data: expirySettings } = useCpResource<{ days: number }>("/api/settings/cp-expiry-period", {
    initial: { days: 60 },
  });
  const cpExpiryDays = expirySettings.days;

  const fetchRows = useCallback(() => {
    invalidateCpCache("/api/channel-partners");
    refetch();
  }, [refetch]);

  // Defaults to most-leads-first, not alphabetical: the question this table exists
  // to answer is which partners are actually delivering.
  const [sortBy, setSortBy] = useState<"leads" | "bookings" | "name" | "recent">("leads");

  // ── Excel-style per-column filter / sort ──
  const {
    colFilters, colSort, openFilterCol, setOpenFilterCol,
    applyFilter, applySort, filterRows, sortRows,
  } = useColumnFilters();

  const [detailFor, setDetailFor] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"profile" | "enquiries" | "visits" | "followups" | "bookings">("profile");
  const timelineOn = useInteractionsEnabled(!!detailFor);
  const [followUpLeadId, setFollowUpLeadId] = useState<number | null>(null);
  const feedbackUnread = useCpFeedbackUnread(!!detailFor);

  // Fetch the full history whenever a partner is opened. Kept keyed on the id so
  // reopening the same partner after an edit elsewhere re-reads rather than
  // showing a stale drawer.
  useEffect(() => {
    if (!detailFor) { setDetail(null); return; }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    setDetail(null);
    setDetailTab("profile");
    (async () => {
      try {
        const res = await fetch(`/api/channel-partners/${detailFor.id}/overview`);
        const json = await res.json();
        if (cancelled) return;
        if (res.ok && json.success) setDetail(json.data);
        else setDetailError(json.message || `Request failed (${res.status}).`);
      } catch (e: any) {
        if (!cancelled) setDetailError(e?.message || "Network error.");
      } finally {
        if (!cancelled) setDetailLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [detailFor]);

  /** Schema for Excel-style column filter dropdowns. */
  const filterableCols: TableColumnDef[] = useMemo(() => [
    { key: "name", label: "CP Name", mandatory: true },
    { key: "company_name", label: "Company" },
    { key: "owner_contact_person", label: "Primary Contact" },
    { key: "phone", label: "Phone" },
    { key: "city", label: "City" },
    { key: "pin_code", label: "Pin" },
    { key: "rera_registration_no", label: "RERA" },
    { key: "gst_number", label: "GST" },
    { key: "lead_count", label: "Leads", type: "number" },
    { key: "booking_count", label: "Bookings", type: "number" },
    { key: "_profile", label: "Profile" },
    { key: "expiry_timeline", label: "Expiry Timeline" },
    { key: "status", label: "Status" },
    { key: "assigned_sourcing_manager_at", label: "Assigned On", type: "date" },
  ], []);

  /* ── Column preferences (order, visibility, drag-and-drop) ── */
  const {
    orderedVisibleCols, allOrderedCols, hiddenCols, mandatoryKeys,
    isCustomizing, setIsCustomizing,
    getThDragProps, toggleColumnVisibility, moveColumn, resetToDefaults, getSrNo,
  } = useTablePreferences({ tableId: "cp_assigned", columns: filterableCols });
  const [adjustOpen, setAdjustOpen] = useState(false);
  const adjustBtnRef = useRef<HTMLButtonElement>(null);

  /** Map a row + column key to the display string shown in filter dropdowns. */
  const getDisplayValue = useCallback((row: PartnerRow, colKey: string): string => {
    switch (colKey) {
      case "_profile":
        return profileComplete(row) ? "Complete" : "Incomplete";
      case "expiry_timeline":
        return getExpiryInfo(row, cpExpiryDays).label;
      case "status": {
        if (row.status !== "active") return "Inactive";
        const ei = getExpiryInfo(row, cpExpiryDays);
        return ei.daysLeft <= 0 ? "Inactive" : "Active";
      }
      case "lead_count":
        return String(Number(row.lead_count || 0));
      case "booking_count":
        return String(Number(row.booking_count || 0));
      case "assigned_sourcing_manager_at":
        return fmtDate(row.assigned_sourcing_manager_at) || "";
      default:
        return row[colKey] != null ? String(row[colKey]) : "";
    }
  }, [cpExpiryDays]);

  /** Rows with display values pre-mapped for the filter dropdown's data prop. */
  const filterDisplayRows = useMemo(() =>
    rows.map(r => {
      const mapped: Record<string, unknown> = {};
      for (const col of filterableCols) {
        mapped[col.key] = getDisplayValue(r, col.key);
      }
      return mapped;
    }),
    [rows, filterableCols, getDisplayValue]);

  // Client-side: one manager's partner list is tens of rows, so filtering in
  // place beats a round trip per keystroke. Deferred so the character the
  // operator just typed paints before the list is re-filtered and re-sorted.
  const deferredSearch = useDeferredValue(search);
  const visible = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    let filtered = !q ? rows : rows.filter(r =>
      [r.name, r.company_name, r.owner_contact_person, r.gst_number,
      r.rera_registration_no, r.city, r.pin_code, r.office_address]
        .some(v => String(v ?? "").toLowerCase().includes(q)) ||
      (digits.length >= 3 && String(r.phone ?? "").replace(/\D/g, "").includes(digits))
    );

    // Apply Excel-style per-column filters (after text search).
    filtered = filterRows(filtered, getDisplayValue);

    // If a per-column sort is active it takes precedence over the header dropdown;
    // otherwise fall back to the existing sortBy selector.
    if (colSort) {
      return sortRows(filtered, getDisplayValue);
    }

    const byName = (a: any, b: any) => String(a.name || "").localeCompare(String(b.name || ""));
    return [...filtered].sort((a, b) => {
      switch (sortBy) {
        case "leads":
          return (Number(b.lead_count || 0) - Number(a.lead_count || 0)) || byName(a, b);
        case "bookings":
          return (Number(b.booking_count || 0) - Number(a.booking_count || 0)) || byName(a, b);
        case "recent":
          return new Date(b.assigned_sourcing_manager_at || b.created_at || 0).getTime()
            - new Date(a.assigned_sourcing_manager_at || a.created_at || 0).getTime();
        default:
          return byName(a, b);
      }
    });
  }, [rows, deferredSearch, sortBy, filterRows, sortRows, colSort, getDisplayValue]);

  // Portfolio totals, computed from the unfiltered list so the headline numbers
  // don't change as the operator types in the search box.
  const totals = useMemo(() => {
    const leads = rows.reduce((n, r) => n + Number(r.lead_count || 0), 0);
    const bookings = rows.reduce((n, r) => n + Number(r.booking_count || 0), 0);
    const producing = rows.filter(r => Number(r.lead_count || 0) > 0).length;
    const top = [...rows].sort((a, b) => Number(b.lead_count || 0) - Number(a.lead_count || 0))[0];
    return {
      leads, bookings, producing,
      // Only a partner who has actually brought something counts as "top" — with
      // every partner on zero, naming one would be meaningless.
      top: top && Number(top.lead_count || 0) > 0 ? top : null,
    };
  }, [rows]);

  const inputCls = `rounded-xl px-3 py-2 text-xs outline-none transition-all w-[170px] sm:w-56 max-w-full ${isDark
    ? "bg-[#1C1C1E] text-white placeholder-gray-500 border border-[#38383A] focus:bg-[#2C2C2E] focus:border-[#9E217B] focus:ring-2 focus:ring-[#9E217B]/10"
    : "bg-white text-gray-900 placeholder-gray-400 border border-gray-200 focus:bg-white focus:border-[#9E217B] focus:ring-2 focus:ring-[#9E217B]/10"
    }`;
  const cell = `px-3 py-3 whitespace-nowrap ${t.textMuted}`;

  const detailTabs = [
    { id: "profile", label: "Profile", icon: <FaUserTie /> },
    { id: "enquiries", label: `Walk-in Visits${detail ? ` (${detail.counts.enquiries})` : ""}`, icon: <FaWalking /> },
    { id: "visits", label: `Site Visits${detail ? ` (${detail.counts.siteVisits})` : ""}`, icon: <FaMapMarkerAlt /> },
    { id: "followups", label: `Follow-ups${detail ? ` (${detail.counts.followUps})` : ""}`, icon: <FaRegCommentDots /> },
    { id: "bookings", label: `Bookings${detail ? ` (${detail.counts.bookings})` : ""}`, icon: <FaFileSignature /> },
  ] as const;

  const fieldBlock = (heading: string, fields: [string, any][], highlight = false) => (
    <div
      key={heading}
      className={`mb-4 rounded-2xl p-4 transition-colors ${highlight
        ? isDark
          ? "bg-[#9E217B]/20 border border-[#9E217B]/30"
          : "bg-[#9E217B]/10 border border-[#9E217B]/20"
        : isDark
          ? "bg-white/5 border border-white/5"
          : "bg-black/5 border border-transparent"
        }`}
      style={highlight ? {} : t.modalBlockGl}
    >
      <p className={`crm-eyebrow mb-3 ${highlight ? t.accentText : t.sectionTitle}`}>
        {heading}
      </p>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
        {fields.map(([label, value]) => (
          <div key={label}>
            <p className={`text-[10px] font-medium mb-0.5 ${t.textFaint}`}>{label}</p>
            <p className={`text-xs font-semibold break-words ${t.text}`}>
              {value ? String(value) : <span className={t.textFaint}>N/A</span>}
            </p>
          </div>
        ))}
      </div>
    </div>
  );

  const emptyActivity = (what: string, why: string) => (
    <div className={`rounded-xl p-8 text-center border ${t.modalBlock}`} style={t.modalBlockGl}>
      <FaClipboardList className={`mx-auto mb-3 text-2xl ${t.textFaint}`} />
      <p className={`text-sm font-bold mb-1 ${t.text}`}>{what}</p>
      <p className={`text-xs ${t.textMuted}`}>{why}</p>
    </div>
  );

  return (
    <div className="flex flex-col h-full overflow-hidden p-2">
      {/* ── Header ── */}
      {/* ── Header ── */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3 px-2 pt-2">
        <div className="flex items-center gap-2 shrink-0">
          <FaHandshake className={t.accentText} />
          <div>
            <h2 className={`text-base font-bold ${t.text}`}>{title || "My Channel Partners"}</h2>
            {subtitle && <p className={`text-[11px] ${t.textFaint}`}>{subtitle}</p>}
          </div>
          {loading
            ? <SkeletonBar isDark={isDark} w="26px" h={12} className="inline-block" />
            : <span className={`text-xs ${t.textFaint}`}>({rows.length})</span>}
        </div>

        {/* ADDED flex-wrap HERE so buttons drop to a new line if they don't fit */}
        <div className="flex flex-wrap items-center gap-2">
          <select value={sortBy} onChange={e => setSortBy(e.target.value as any)}
            className={`${inputCls} cursor-pointer`} aria-label="Sort partners">
            <option value="leads">Most leads brought</option>
            <option value="bookings">Most bookings</option>
            <option value="recent">Recently assigned</option>
            <option value="name">Name (A–Z)</option>
          </select>
          <div className="relative">
            <FaSearch className={`absolute left-2.5 top-1/2 -translate-y-1/2 text-[10px] ${t.textFaint}`} />
            <input type="text" value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search name, company, phone…" className={`${inputCls} pl-7 w-56`} />
          </div>

          <button
            ref={adjustBtnRef}
            onClick={() => setAdjustOpen(!adjustOpen)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${adjustOpen
              ? isDark ? "bg-[#9E217B]/20 text-[#d946a8]" : "bg-[#9E217B]/10 text-[#9E217B]"
              : `${t.textMuted} ${isDark ? "hover:bg-[#222]" : "hover:bg-slate-100"}`
              }`}
            title="Adjust column layout"
          >
            <FaSlidersH className="text-[10px]" />
            <span className="hidden sm:inline">Adjust</span>
          </button>
          <AdjustColumnsPopover
            open={adjustOpen}
            onClose={() => setAdjustOpen(false)}
            anchorRef={adjustBtnRef}
            allOrderedCols={allOrderedCols}
            hiddenCols={hiddenCols}
            mandatoryKeys={mandatoryKeys}
            toggleColumnVisibility={toggleColumnVisibility}
            moveColumn={moveColumn}
            resetToDefaults={resetToDefaults}
            isDark={isDark}
            accent="#9E217B"
          />

          <button onClick={fetchRows} className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${t.textMuted} ${isDark ? "hover:bg-[#222]" : "hover:bg-slate-100"}`}>
            ↻ <span className="hidden sm:inline">Refresh</span>
          </button>

          {onNewEntry && (
            <button onClick={onNewEntry}
              className={`flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${t.btnPrimary}`}>
              <FaPlus className="text-[10px]" />
              <span className="hidden sm:inline">New Entry</span>
            </button>
          )}
        </div>
      </div>

      {/* ── Portfolio summary ──
          What this manager's partners have actually produced, so the answer to
          "who is bringing us business" is on screen before any scrolling. */}
      {loading && <CpStatCardsSkeleton isDark={isDark} />}

      {!loading && rows.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 mx-2 mb-3">
          {[
            { label: "Partners", value: rows.length, hint: `${totals.producing} have brought leads` },
            { label: "Leads Brought", value: totals.leads, hint: "across all your partners" },
            { label: "Bookings", value: totals.bookings, hint: "sourced by your partners" },
            {
              label: "Top Partner",
              value: totals.top ? Number(totals.top.lead_count) : "—",
              hint: totals.top ? totals.top.name : "no leads yet",
            },
          ].map(card => (
            <div
              key={card.label}
              className={`rounded-2xl px-4 py-3 shadow-sm transition-all ${isDark
                ? "bg-[#1C1C1E] border border-white/5 shadow-black/50"
                : "bg-white border border-black/5 shadow-gray-200/50"
                }`}>
              <p className={`crm-eyebrow ${t.textMuted}`}>{card.label}</p>
              <p className={`text-xl font-black leading-tight ${t.text}`}>{card.value}</p>
              <p className={`text-[10px] truncate ${t.textFaint}`} title={String(card.hint)}>{card.hint}</p>
            </div>
          ))}
        </div>
      )}

      {loadError && (
        <div className="mx-2 mb-3 rounded-lg px-3 py-2 text-[11px] bg-red-500/10 border border-red-500/30 text-red-500">
          Couldn&apos;t load your channel partners ({loadError}).{" "}
          <button onClick={fetchRows} className="underline cursor-pointer font-bold">Retry</button>
        </div>
      )}

      <div className={`mx-2 mb-3 rounded-lg px-3 py-2 text-[11px] ${isDark ? "bg-[#14141B] border border-[#2A2A35] text-[#888899]"
        : "bg-slate-50 border border-slate-200 text-slate-600"}`}>
        Channel Partners assigned to you, and the leads each has brought in. Click any row
        for their full profile, walk-in visits, site visits, follow-ups and bookings.
        A partner is matched by phone number, so every enquiry logged against a partner
        registered to you lands here automatically.
      </div>

      {/* ── Table ── */}
      <div className={`flex-1 overflow-auto mx-2 rounded-3xl ${t.card} custom-scrollbar`}>
        <table className="w-full text-left border-collapse">
          <thead className={`sticky top-0 z-10 backdrop-blur-xl ${isDark
            ? "bg-[#000000]/70 border-b border-white/10"
            : "bg-white/70 border-b border-black/5"
            }`}>
            <tr className={`text-[10px] uppercase ${t.textMuted}`}>
              {orderedVisibleCols.map(col => {
                if (col.key === SR_NO_KEY) {
                  return (
                    <th key={col.key} className={`px-3 py-3 text-[10px] font-bold uppercase tracking-wider border-b whitespace-nowrap ${isDark ? "border-slate-800 text-slate-400" : "border-slate-200 text-[#475569]"}`}>
                      {col.label}
                    </th>
                  );
                }
                const isFiltered = !!colFilters[col.key];
                const isOpen = openFilterCol === col.key;
                const dragProps = getThDragProps(col.key);

                return (
                  <FilterableColumnHeader
                    key={col.key}
                    column={{
                      ...col,
                      label: isCustomizing ? (
                        <div className="flex items-center gap-1.5 pointer-events-none whitespace-nowrap">
                          <FaGripVertical className="opacity-50 shrink-0" />
                          <span>{col.label}</span>
                        </div>
                      ) : col.label
                    } as any}
                    isFiltered={isFiltered}
                    colSort={colSort}
                    isOpen={isOpen}
                    onToggle={() => {
                      if (isCustomizing) return;
                      setOpenFilterCol(isOpen ? null : col.key);
                    }}
                    isDark={isDark}
                    accent="#9E217B"
                    className={dragProps.className}
                    data-colkey={dragProps["data-colkey"]}
                    draggable={dragProps.draggable}
                    onDragStart={dragProps.onDragStart}
                    onDragOver={dragProps.onDragOver}
                    onDrop={dragProps.onDrop}
                    onDragEnd={dragProps.onDragEnd}
                    onTouchStart={dragProps.onTouchStart}
                    onTouchMove={dragProps.onTouchMove}
                    onTouchEnd={dragProps.onTouchEnd}
                  >
                    {isOpen && !isCustomizing && (
                      <SharedColumnFilterDropdown
                        column={col}
                        data={filterDisplayRows}
                        activeFilter={colFilters[col.key] ?? null}
                        activeSort={colSort?.key === col.key ? colSort : null}
                        onApply={vals => applyFilter(col.key, vals)}
                        onSort={dir => applySort(col.key, dir)}
                        onClose={() => setOpenFilterCol(null)}
                        isDark={isDark}
                        accent="#9E217B"
                      />
                    )}
                  </FilterableColumnHeader>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {loading && (
              <CpTableSkeletonRows
                isDark={isDark}
                columns={orderedVisibleCols.length}
                rows={8}
                widths={orderedVisibleCols.map(c => COL_WIDTHS_MAP[c.key] || 80)}
              />
            )}

            {!loading && rows.length === 0 && loadError && (
              <tr>
                <td colSpan={orderedVisibleCols.length} className="px-4 py-16 text-center">
                  <p className={`text-sm font-bold mb-1 ${t.text}`}>Couldn&apos;t load your channel partners</p>
                  <p className={`text-xs mb-3 ${t.textMuted}`}>{loadError}</p>
                  <button
                    onClick={fetchRows}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${t.btnPrimary}`}
                  >
                    Try again
                  </button>
                </td>
              </tr>
            )}

            {!loading && visible.length === 0 && !(rows.length === 0 && loadError) && (
              <tr>
                <td colSpan={orderedVisibleCols.length} className="px-4 py-16 text-center">
                  <FaUserTie className={`mx-auto mb-3 text-2xl ${t.textFaint}`} />
                  <p className={`text-sm font-bold mb-1 ${t.text}`}>
                    {search ? "No partners match your search" : "No channel partners assigned to you yet"}
                  </p>
                  <p className={`text-xs ${t.textMuted}`}>
                    {search
                      ? "Try a different name, company or phone number."
                      : "Partners appear here once a Receptionist assigns one to you — either on a Channel Partner enquiry or when registering an office visit."}
                  </p>
                </td>
              </tr>
            )}

            {!loading && visible.map((p, rowIdx) => (
              <tr key={p.id} onClick={() => setDetailFor(p)}
                className={`text-xs cursor-pointer ${t.tableRow} ${isDark ? "border-b border-[#222]" : "border-b border-slate-100"}`}>

                {orderedVisibleCols.map((col) => {
                  if (col.key === SR_NO_KEY) {
                    return <td key={col.key} className={`px-3 py-3 whitespace-nowrap text-[11px] font-semibold ${t.textMuted}`}>{getSrNo(rowIdx)}</td>;
                  }
                  switch (col.key) {
                    case 'name':
                      return <td key={col.key} className={`px-3 py-3 font-bold whitespace-nowrap ${t.text}`}>{p.name}</td>;
                    case 'company_name':
                      return <td key={col.key} className={cell}>{p.company_name || dash(t)}</td>;
                    case 'owner_contact_person':
                      return <td key={col.key} className={cell}>{p.owner_contact_person || dash(t)}</td>;
                    case 'phone':
                      return <td key={col.key} className={cell}>{p.phone || dash(t)}</td>;
                    case 'city':
                      return <td key={col.key} className={cell}>{p.city || dash(t)}</td>;
                    case 'pin_code':
                      return <td key={col.key} className={cell}>{p.pin_code || dash(t)}</td>;
                    case 'rera_registration_no':
                      return <td key={col.key} className={cell}>{p.rera_registration_no || dash(t)}</td>;
                    case 'gst_number':
                      return <td key={col.key} className={cell}>{p.gst_number || dash(t)}</td>;
                    case 'lead_count':
                      return (
                        <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                          {Number(p.lead_count || 0) > 0 ? (
                            <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${isDark ? "bg-[#9E217B]/20 text-[#d946a8]" : "bg-[#9E217B]/10 text-[#9E217B]"}`}>
                              {p.lead_count}
                            </span>
                          ) : (
                            <span className={t.textFaint}>0</span>
                          )}
                        </td>
                      );
                    case 'booking_count':
                      return (
                        <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                          <span className={Number(p.booking_count || 0) > 0 ? `font-bold ${t.text}` : t.textFaint}>
                            {p.booking_count ?? 0}
                          </span>
                        </td>
                      );
                    case '_profile':
                      return (
                        <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                          {profileComplete(p) ? (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-500">Complete</span>
                          ) : (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-500">Incomplete</span>
                          )}
                        </td>
                      );
                    case 'expiry_timeline': {
                      const ei = getExpiryInfo(p, cpExpiryDays);
                      const pillCls = ei.color === "green"
                        ? "bg-emerald-500/15 text-emerald-500"
                        : ei.color === "orange"
                          ? "bg-amber-500/15 text-amber-600"
                          : ei.color === "red"
                            ? "bg-red-500/15 text-red-500"
                            : isDark ? "bg-gray-500/20 text-gray-400" : "bg-gray-500/15 text-gray-500";
                      return (
                        <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${pillCls}`}>
                            {ei.label}
                          </span>
                        </td>
                      );
                    }
                    case 'status': {
                      const statusEi = getExpiryInfo(p, cpExpiryDays);
                      const isActive = p.status === "active" && statusEi.daysLeft > 0;
                      return (
                        <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                          <span className={`px-2.5 py-1 rounded-full text-[10px] font-semibold tracking-wide ${isActive
                            ? isDark ? "bg-emerald-500/20 text-emerald-400" : "bg-emerald-500/10 text-emerald-700"
                            : isDark ? "bg-red-500/20 text-red-400" : "bg-red-500/10 text-red-700"
                            }`}>
                            {isActive ? "Active" : "Inactive"}
                          </span>
                        </td>
                      );
                    }
                    case 'assigned_sourcing_manager_at':
                      return <td key={col.key} className={cell}>{fmtDate(p.assigned_sourcing_manager_at) || dash(t)}</td>;
                    default:
                      return <td key={col.key} className={cell}>—</td>;
                  }
                })}

              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Detail drawer ── */}
      <AnimatePresence>
        {detailFor && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 backdrop-blur-md p-4"
            onClick={() => setDetailFor(null)}
          >
            <motion.div
              initial={{ scale: 0.96, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: 12 }}
              onClick={e => e.stopPropagation()}
              className={`w-full max-w-4xl max-h-[88vh] overflow-y-auto custom-scrollbar rounded-[2rem] p-6 shadow-2xl ${isDark
                ? "bg-[#1C1C1E]/85 backdrop-blur-3xl border border-white/10"
                : "bg-white/85 backdrop-blur-3xl border border-black/5"
                }`}
            >
              <div className="flex items-start justify-between mb-4">
                <div>
                  <h2 className={`text-lg font-bold ${t.text}`}>{detailFor.name}</h2>
                  <p className={`text-[11px] mt-0.5 ${t.textMuted}`}>
                    {detailFor.company_name || "No company on file"}
                    {detailFor.phone ? ` · +91 ${detailFor.phone}` : ""}
                    {` · assigned to you${detailFor.assigned_sourcing_manager_at ? ` on ${fmtDate(detailFor.assigned_sourcing_manager_at)}` : ""}`}
                  </p>
                </div>
                <button onClick={() => setDetailFor(null)} className={`p-1.5 rounded-lg cursor-pointer ${t.textMuted}`}>
                  <FaTimes />
                </button>
              </div>

              {detailLoading && <CpDrawerSkeleton isDark={isDark} />}

              {detailError && (
                <div className="rounded-lg px-3 py-2 text-xs bg-red-500/10 border border-red-500/30 text-red-500">
                  {detailError}
                </div>
              )}

              {detail && (
                <>
                  {/* ── Tabs ── */}
                  <div className="flex flex-wrap gap-2 mb-4">
                    {detailTabs.map(tab => (
                      <button
                        key={tab.id}
                        onClick={() => setDetailTab(tab.id)}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer transition-all ${detailTab === tab.id ? t.btnPrimary : `${t.textMuted} ${isDark ? "hover:bg-[#222]" : "hover:bg-slate-100"}`
                          }`}
                      >
                        <span className="text-[9px]">{tab.icon}</span> {tab.label}
                      </button>
                    ))}
                  </div>

                  {detailTab === "profile" && (
                    <>
                      {fieldBlock("Assignment", [
                        ["Assigned Sourcing Manager", detail.partner.assigned_sourcing_manager_name],
                        ["Employee ID", detail.partner.assigned_sourcing_manager_id ? `#${detail.partner.assigned_sourcing_manager_id}` : null],
                        ["Username", detail.partner.assigned_sourcing_manager_username],
                        ["Assigned On", fmtDate(detail.partner.assigned_sourcing_manager_at, true)],
                        ["Assigned By", detail.partner.assigned_sourcing_manager_by],
                        ["Partner Status", detail.partner.status === "active" ? "Active" : "Inactive"],
                      ], true)}

                      {fieldBlock("Business Profile", [
                        ["CP Name", detail.partner.name],
                        ["Company Name", detail.partner.company_name],
                        ["Primary Contact", detail.partner.owner_contact_person],
                        ["RERA Number", detail.partner.rera_registration_no],
                        ["GST Number", detail.partner.gst_number],
                        ["PAN Number", detail.partner.pan_number],
                      ])}

                      {fieldBlock("Contact & Office", [
                        ["Phone Number", detail.partner.phone],
                        ["Email", detail.partner.email],
                        ["Office Address", detail.partner.office_address],
                        ["City", detail.partner.city],
                        ["Pin Code", detail.partner.pin_code],
                      ])}

                      {/* The registration row IS the office-visit record — there is
                          no separate visits table for partners themselves. */}
                      {fieldBlock("Registration", [
                        ["Registered By", detail.partner.created_by || "Auto (lead intake)"],
                        ["Registered On", fmtDate(detail.partner.created_at, true)],
                        ["Last Updated By", detail.partner.updated_by],
                        ["Last Updated On", fmtDate(detail.partner.updated_at, true)],
                        ["Total Walk-in Visits", detail.counts.enquiries],
                        ["Total Bookings", detail.counts.bookings],
                      ])}
                    </>
                  )}

                  {detailTab === "enquiries" && (
                    detail.enquiries.length === 0
                      ? emptyActivity("No walk-in visits yet", "Client enquiries this partner brings in will be listed here.")
                      : (
                        <div className="space-y-3">
                          {[...detail.enquiries].sort((a: any, b: any) => {
                            const ua = feedbackUnread.byLead[a.id] ?? 0;
                            const ub = feedbackUnread.byLead[b.id] ?? 0;
                            if (ua > 0 && ub === 0) return -1;
                            if (ub > 0 && ua === 0) return 1;
                            return 0;
                          }).map((e: any) => {
                            const unreadCount = feedbackUnread.byLead[e.id] ?? 0;
                            return (
                              <div key={e.id}
                                onClick={() => { setFollowUpLeadId(e.id); setDetailTab("followups"); }}
                                className={`relative rounded-xl p-4 border cursor-pointer transition-colors ${t.modalBlock} ${isDark ? "hover:border-[#d946a8]/40" : "hover:border-[#9E217B]/40"} ${unreadCount > 0 ? (isDark ? "border-red-500/40" : "border-red-400/50") : ""}`}
                                style={t.modalBlockGl}
                              >
                                {unreadCount > 0 && (
                                  <span className="absolute top-3 right-3 flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-red-500 text-white text-[9px] font-bold">
                                    <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                                    {unreadCount} new
                                  </span>
                                )}
                                <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
                                  <div>
                                    <p className={`text-sm font-bold ${t.text}`}>
                                      #{String(e.sr_no || e.id).padStart(3, "0")} · {e.client_name}
                                    </p>
                                    <p className={`text-[11px] ${t.textMuted}`}>
                                      <FaPhone className="inline text-[8px] mr-1" />
                                      {e.client_phone ? String(e.client_phone) : "No phone"}
                                      {real(e.email) ? ` · ${e.email}` : ""}
                                    </p>
                                  </div>
                                  <div className="text-right">
                                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${t.statusAssigned}`}>
                                      {e.status || "Assigned"}
                                    </span>
                                    <p className={`text-[10px] mt-1 ${t.textFaint}`}>{fmtDate(e.created_at)}</p>
                                  </div>
                                </div>
                                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                  {([
                                    ["Preferred Location", e.preferred_location],
                                    ["Budget", real(e.budget)],
                                    ["Configuration", real(e.configuration)],
                                    ["Purpose", real(e.purpose)],
                                    ["City", e.city],
                                    ["Pin Code", e.pin_code],
                                    ["Sales Owner", e.assigned_to],
                                    ["Logged By", e.assigned_receptionist],
                                  ] as [string, any][]).map(([label, value]) => (
                                    <div key={label}>
                                      <p className={`text-[10px] ${t.textFaint}`}>{label}</p>
                                      <p className={`text-[11px] font-semibold ${t.text}`}>
                                        {value ? String(value) : <span className={t.textFaint}>N/A</span>}
                                      </p>
                                    </div>
                                  ))}
                                </div>
                                <p className={`text-[10px] font-medium mt-2 text-right ${isDark ? "text-[#d946a8]/70" : "text-[#9E217B]/70"}`}>
                                  View activity →
                                </p>
                              </div>
                            );
                          })}
                          {detail.truncated.enquiries && (
                            <p className={`text-[10px] text-center ${t.textFaint}`}>Showing the 100 most recent.</p>
                          )}
                        </div>
                      )
                  )}

                  {detailTab === "visits" && (
                    detail.siteVisits.length === 0
                      ? emptyActivity("No site visits recorded", "Site visits are logged against this partner's client leads; none have been scheduled yet.")
                      : (
                        <div className="space-y-3">
                          {detail.siteVisits.map((v: any) => (
                            <div key={v.id} className={`rounded-xl p-4 border ${t.modalBlock}`} style={t.modalBlockGl}>
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div>
                                  <p className={`text-sm font-bold ${t.text}`}>{v.client_name}</p>
                                  <p className={`text-[11px] ${t.textMuted}`}>
                                    Visit {fmtDate(v.visit_date, true) || "date not set"}
                                    {v.created_by ? ` · logged by ${v.created_by}` : ""}
                                    {v.role ? ` (${v.role})` : ""}
                                  </p>
                                </div>
                                {v.status && (
                                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${t.textMuted} ${isDark ? "bg-[#222]" : "bg-slate-100"}`}>
                                    {v.status}
                                  </span>
                                )}
                              </div>
                              {v.notes && (
                                <p className={`text-[11px] mt-2 pt-2 border-t ${t.tableBorder} ${t.text}`}>{v.notes}</p>
                              )}
                            </div>
                          ))}
                          {detail.truncated.siteVisits && (
                            <p className={`text-[10px] text-center ${t.textFaint}`}>Showing the 100 most recent.</p>
                          )}
                        </div>
                      )
                  )}

                  {detailTab === "followups" && (
                    // Unified, lead-scoped timeline while the server has it on; otherwise the
                    // original flat list below, untouched.
                    timelineOn === true && detail.enquiries.length === 0 ? (
                      <p data-testid="followups-no-leads" className={`py-10 text-center text-xs ${t.textMuted}`}>
                        No leads assigned to you under this partner.
                      </p>
                    ) : timelineOn === true ? (
                      (() => {
                        const selected = detail.enquiries.find((e: { id: number }) => e.id === followUpLeadId) ?? detail.enquiries[0];
                        return (
                          <div className="flex flex-col gap-3" data-testid="followups-timeline-tab">
                            <div className="flex items-center gap-2">
                              <label htmlFor="followup-lead-picker" className={`text-[11px] flex-shrink-0 ${t.textMuted}`}>Lead</label>
                              <select id="followup-lead-picker" value={selected.id} onChange={(e) => setFollowUpLeadId(Number(e.target.value))}
                                className={`min-w-0 flex-1 text-xs rounded-lg px-2 py-1.5 border ${t.modalBlock} ${t.text}`}>
                                {detail.enquiries.map((e: { id: number; sr_no?: number | string | null; client_name?: string | null }) => (
                                  <option key={e.id} value={e.id}>#{String(e.sr_no || e.id).padStart(3, "0")} · {e.client_name || "No client yet"}</option>
                                ))}
                              </select>
                            </div>
                            <div className="h-[460px]">
                              <LeadInteractionTimeline key={String(selected.id)} leadId={Number(selected.id)}
                                currentUser={{ name: null, role: "sourcing manager" }} isDark={isDark} composer="none" />
                            </div>
                          </div>
                        );
                      })()
                    ) : detail.followUps.length === 0
                      ? emptyActivity("No follow-ups or notes yet", "Notes recorded on this partner's client leads appear here.")
                      : (
                        <div className="space-y-3">
                          {detail.followUps.map((f: any) => (
                            <div key={f.id} className={`rounded-xl p-4 border ${t.modalBlock}`} style={t.modalBlockGl}>
                              <div className="flex flex-wrap items-start justify-between gap-2 mb-1.5">
                                <p className={`text-sm font-bold ${t.text}`}>{f.client_name}</p>
                                <p className={`text-[10px] ${t.textFaint}`}>
                                  {f.created_by_name ? `${f.created_by_name} · ` : ""}{fmtDate(f.created_at, true)}
                                </p>
                              </div>
                              {f.message && <p className={`text-[11px] ${t.text}`}>{f.message}</p>}
                              {(f.followup_date || f.site_visit_date) && (
                                <p className={`text-[10px] mt-2 ${t.textMuted}`}>
                                  {f.followup_date ? `Next follow-up: ${f.followup_date}` : ""}
                                  {f.followup_date && f.site_visit_date ? " · " : ""}
                                  {f.site_visit_date ? `Site visit: ${f.site_visit_date}` : ""}
                                </p>
                              )}
                            </div>
                          ))}
                          {detail.truncated.followUps && (
                            <p className={`text-[10px] text-center ${t.textFaint}`}>Showing the 100 most recent.</p>
                          )}
                        </div>
                      )
                  )}

                  {detailTab === "bookings" && (
                    detail.bookings.length === 0
                      ? emptyActivity("No bookings yet", "Bookings attributed to this partner will be listed here.")
                      : (
                        <div className="space-y-2">
                          {detail.bookings.map((b: any) => (
                            <div key={b.id} className={`rounded-xl px-4 py-3 border flex items-center justify-between ${t.modalBlock}`} style={t.modalBlockGl}>
                              <p className={`text-xs font-bold ${t.text}`}>{b.booking_number || `Booking #${b.id}`}</p>
                              <p className={`text-[10px] ${t.textFaint}`}>{fmtDate(b.created_at)}</p>
                            </div>
                          ))}
                        </div>
                      )
                  )}
                </>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// Memoised: the sourcing dashboard re-renders on theme changes, sidebar toggles
// and its own header state, none of which alter this panel's props.
export default React.memo(AssignedChannelPartnersView);