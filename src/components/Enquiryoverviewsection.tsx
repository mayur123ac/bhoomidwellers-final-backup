"use client";

/* ══════════════════════════════════════════════════════════════════════════
   EnquiryOverviewSection.tsx
   Redesigned "Enquiry Overview" for the Bhoomi Dwellers CRM admin dashboard.

   Replaces the whole `perfMode === "overall"` JSX block in the parent.
   Usage in parent:

     {perfMode === "overall" ? (
       <EnquiryOverviewSection
         allLeads={allLeads}
         filteredOverviewLeads={filteredOverviewLeads}
         isLoading={isLoading}
         theme={theme}
         isDark={isDark}
         isAdmin={isAdmin}
         siteHeads={siteHeads}
         lostLeadFilter={lostLeadFilter}
         setLostLeadFilter={setLostLeadFilter}
         showLostLeads={showLostLeads}
         setShowLostLeads={setShowLostLeads}
         duplicateIds={duplicateIds}
         dupGroupByLeadId={dupGroupByLeadId}
         showDuplicatesOnly={showDuplicatesOnly}
         setShowDuplicatesOnly={setShowDuplicatesOnly}
         overviewSearch={overviewSearch}
         setOverviewSearch={setOverviewSearch}
         overviewSearchColumn={overviewSearchColumn}
         setOverviewSearchColumn={setOverviewSearchColumn}
         selectMode={selectMode}
         setSelectMode={setSelectMode}
         exitSelectMode={exitSelectMode}
         selectedIds={selectedIds}
         setSelectedIds={setSelectedIds}
         toggleSelectOne={toggleSelectOne}
         onOpenBulkDelete={() => { setBulkDeleteError(null); setBulkDeleteOpen(true); }}
         onToast={setToastMsg}
         onDeleteLead={(lead) => { setDeleteError(null); setDeleteConfirmLead(lead); }}
         onReassign={(lead) => { setReassignLead(lead); setReassignTarget(""); setReassignNote(""); setIsReassignModalOpen(true); }}
         onNavigateToSales={onNavigateToSales}
         refetch={refetch}
         formatDate={formatDate}
         downloadCSV={downloadCSV}
         formatLeadForExport={formatLeadForExport}
         DashboardAnalytics={DashboardAnalytics}
         UploadLeadSheet={UploadLeadSheet}
         InterestBadge={InterestBadge}
       />
     ) : ...}

   The parent's infinite-scroll machinery (`visibleCount`, `loadMoreRef`,
   `loadLessRef` and their IntersectionObservers) is no longer used — this
   component paginates instead. Those can be deleted from the parent.
   ══════════════════════════════════════════════════════════════════════════ */

import React, { useEffect, useMemo, useState, useRef, useCallback } from "react";
import { useTablePreferences, SR_NO_KEY, type TableColumnDef } from "@/hooks/useTablePreferences";
import { AdjustColumnsPopover } from "@/components/AdjustColumnsPanel";

// ── Deal Stage Chip ───────────────────────────────────────────────────────────
// 6 stages: Fresh → Contacted → Site Visit → Negotiation → Sales → Booked
// Colors deliberately distinct so the stage is readable at a glance.
// Colors validated against HubSpot / Pipedrive / Monday.com conventions:
// cold → cool → warm (action) → caution → positive → closed-won
const STAGE_STYLES: Record<string, { dark: string; light: string; dot: string }> = {
    Fresh:       { dark: "bg-white/[0.05] text-gray-400 border-white/15",           light: "bg-gray-50 text-gray-500 border-gray-200",          dot: "text-gray-400"    },
    Contacted:   { dark: "bg-blue-500/10 text-blue-300 border-blue-500/30",         light: "bg-blue-50 text-blue-700 border-blue-200",           dot: "text-blue-400"    },
    "Site Visit":{ dark: "bg-orange-500/10 text-orange-300 border-orange-500/30",   light: "bg-orange-50 text-orange-700 border-orange-200",     dot: "text-orange-400"  },
    Negotiation: { dark: "bg-amber-500/10 text-amber-300 border-amber-500/30",      light: "bg-amber-50 text-amber-700 border-amber-200",        dot: "text-amber-400"   },
    Sales:       { dark: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30",light: "bg-emerald-50 text-emerald-700 border-emerald-200",  dot: "text-emerald-400" },
    Booked:      { dark: "bg-violet-500/10 text-violet-300 border-violet-500/30",   light: "bg-violet-50 text-violet-700 border-violet-200",     dot: "text-violet-400"  },
};
// Ordinal used for sorting (higher = further in pipeline)
const STAGE_ORDINAL: Record<string, number> = { Fresh: 1, Contacted: 2, "Site Visit": 3, Negotiation: 4, Sales: 5, Booked: 6 };

function DealStageChip({ stage, isDark }: { stage: string; isDark: boolean }) {
    const style = STAGE_STYLES[stage] ?? STAGE_STYLES["Fresh"];
    return (
        <span className={`inline-flex items-center gap-1.5 rounded-full border font-bold uppercase whitespace-nowrap tracking-wide px-2.5 py-[5px] text-[10px] transition-colors ${isDark ? style.dark : style.light}`}>
            <span className={`w-[7px] h-[7px] rounded-full bg-current ${style.dot} shrink-0`} aria-hidden />
            {stage}
        </span>
    );
}

function DraggableTableContainer({ children, className, isDark }: { children: React.ReactNode, className?: string, isDark: boolean }) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const [isDragging, setIsDragging] = useState(false);
    const [startX, setStartX] = useState(0);
    const [scrollLeft, setScrollLeft] = useState(0);
    const onMouseDown = (e: React.MouseEvent) => {
        if (!scrollRef.current) return;
        setIsDragging(true);
        setStartX(e.pageX - scrollRef.current.offsetLeft);
        setScrollLeft(scrollRef.current.scrollLeft);
    };
    const onMouseLeave = () => setIsDragging(false);
    const onMouseUp = () => setIsDragging(false);
    const onMouseMove = (e: React.MouseEvent) => {
        if (!isDragging || !scrollRef.current) return;
        e.preventDefault();
        const x = e.pageX - scrollRef.current.offsetLeft;
        const walk = (x - startX) * 1.5;
        scrollRef.current.scrollLeft = scrollLeft - walk;
    };
    return (
        <div className={`relative ${className || ""}`}>
            <div
                ref={scrollRef}
                onMouseDown={onMouseDown}
                onMouseLeave={onMouseLeave}
                onMouseUp={onMouseUp}
                onMouseMove={onMouseMove}
                className={`overflow-auto custom-scrollbar draggable-table-scroll ${isDragging ? "cursor-grabbing select-none" : "cursor-grab"} pb-2`}
                style={{ maxHeight: "calc(100vh - 200px)" }}
            >
                <style>{`
          .draggable-table-scroll::-webkit-scrollbar {
            height: 6px !important;
          }
          .draggable-table-scroll::-webkit-scrollbar-thumb {
            border-radius: 10px;
          }
          @media (min-width: 640px) {
            .draggable-table-scroll::-webkit-scrollbar {
              height: 10px !important;
            }
          }
          @media (max-width: 639px) {
            .mobile-compact-search input {
              height: 32px !important;
              font-size: 12px !important;
              padding-left: 28px !important;
              padding-right: 8px !important;
            }
            .mobile-compact-search input::placeholder {
              text-overflow: ellipsis;
              overflow: hidden;
              white-space: nowrap;
            }
            .mobile-compact-search svg {
              width: 12px !important;
              height: 12px !important;
            }
            .mobile-contact-cell .flex,
            .mobile-contact-cell div {
              gap: 4px !important;
            }
            .mobile-contact-cell a {
              font-size: 11px !important;
              letter-spacing: -0.2px;
            }
            .mobile-contact-cell .text-xs,
            .mobile-contact-cell span {
              font-size: 10px !important;
            }
            .mobile-compact-toolbar button {
              height: 28px !important;
              padding: 0 8px !important;
              font-size: 11px !important;
            }
            .mobile-compact-filters select {
              height: 28px !important;
              font-size: 11px !important;
              padding: 0 6px !important;
            }
          }
        `}</style>
                {children}
            </div>
        </div>
    );
}

import {
    FaChartPie,
    FaTable,
    FaDownload,
    FaCheckCircle,
    FaTrashAlt,
    FaExchangeAlt,
    FaEye,
    FaSyncAlt,
    FaPhoneAlt,
    FaFilter,
    FaSlidersH,
    FaGripVertical,
    FaUndo,
} from "react-icons/fa";
import type { BolnaStatusResponse } from "@/types/bolna.types";
import {
    Checkbox,
    ToggleSwitch,
    StatusChip,
    ContactCell,
    ActionMenu,
    SearchBar,
    ToolbarButton,
    ColumnSelector,
    SortIcon,
    SkeletonRows,
    EmptyState,
    Pagination,
    ColumnFilterDropdown,
    isBlank,
    type MenuItem,
} from "./Tableui";

/* ───────────────── types ───────────────── */

type Lead = Record<string, any>;
type Align = "left" | "right" | "center";

type Ctx = {
    theme: any;
    isDark: boolean;
    isAdmin: boolean;
    siteHeads?: any[];
    formatDate: (d: any) => string;
    onReassign: (lead: Lead) => void;
    onDeleteLead: (lead: Lead) => void;
    onNavigateToSales?: (lead: Lead) => void;
    InterestBadge: any;
    /* Bolna calling is set up and switched on. Resolved once for the whole
       table (see the effect in the component) and passed down here rather than
       fetched per row — a status request per rendered row would be 25 identical
       calls on every page change. */
    bolnaReady: boolean;
};

type Column = {
    key: string;
    label: string;
    align?: Align;
    minWidth: string;
    locked?: boolean;
    defaultHidden?: boolean;
    sortValue?: (l: Lead) => string | number;
    /** Returns the normalised string used to populate and match filter options.
     *  Defaults to the string-coerced sortValue when absent.
     *  Return null / undefined / empty to surface the row as "(Blanks)". */
    filterValue?: (l: Lead) => string | null | undefined;
    render: (l: Lead, ctx: Ctx) => React.ReactNode;
};

export type EnquiryOverviewSectionProps = {
    allLeads: Lead[];
    filteredOverviewLeads: Lead[];
    isLoading: boolean;

    theme: any;
    isDark: boolean;
    isAdmin: boolean;
    siteHeads?: any[];

    lostLeadFilter: string;
    setLostLeadFilter: (v: any) => void;
    showLostLeads: boolean;
    setShowLostLeads: (v: boolean) => void;

    duplicateIds: Set<number>;
    dupGroupByLeadId: Map<number, number[]>;
    showDuplicatesOnly: boolean;
    setShowDuplicatesOnly: (v: boolean) => void;

    overviewSearch: string;
    setOverviewSearch: (v: string) => void;
    overviewSearchColumn: string;
    setOverviewSearchColumn: (v: string) => void;

    selectMode: boolean;
    setSelectMode: (v: boolean) => void;
    exitSelectMode: () => void;
    selectedIds: Set<number>;
    setSelectedIds: React.Dispatch<React.SetStateAction<Set<number>>>;
    toggleSelectOne: (id: number) => void;

    onOpenBulkDelete: () => void;
    onToast: (msg: string | null) => void;
    onDeleteLead: (lead: Lead) => void;
    onReassign: (lead: Lead) => void;
    onNavigateToSales?: (lead: Lead) => void;
    refetch: () => void;

    formatDate: (d: any) => string;
    downloadCSV: (rows: any[], filename: string) => void;
    formatLeadForExport: (l: Lead) => any;

    DashboardAnalytics: any;
    UploadLeadSheet: any;
    InterestBadge: any;
};

/* ───────────────── helpers ───────────────── */

const txt = (v: any, fallback = "—") => (isBlank(v) ? fallback : String(v));
/** Sourcing Manager for Channel Partner leads; "-" for every other source or when none is assigned. */
const sourcingManagerOf = (l: any): string =>
    l?.source === "Channel Partner" && !isBlank(l?.sourcing_manager_name) ? String(l.sourcing_manager_name).trim() : "-";

const propTypeOf = (l: Lead) => {
    const a = l.propType;
    if (!isBlank(a)) return String(a);
    const b = l.configuration;
    if (!isBlank(b)) return String(b);
    return "Pending";
};

const isClosedOut = (l: Lead) =>
    l.status === "Closing" || l.status === "Closed" || !!l.closingDate;

const assignedInfo = (l: Lead, siteHeads?: any[]) => {
    const name = l.assigned_receptionist || l.assigned_to || "";
    let role = "Unassigned";
    if (l.assigned_receptionist) role = "Receptionist";
    else if (siteHeads?.some((sh: any) => sh.name === l.assigned_to)) role = "Site Head";
    else if (l.assigned_to) role = "Sales Manager";
    return { name, role };
};
const COLS_STORAGE_KEY = "bd:overview:hiddenCols:v2";
const COL_ORDER_STORAGE_KEY = "bd:overview:colOrder:v1";

/* ───────────────── column definitions ─────────────────
   Order follows the redesign spec; every column that existed before is
   still here, just hideable via the Columns selector.
   ────────────────────────────────────────────────────── */

const COLUMNS: Column[] = [
    {
        key: "lead_no",
        label: "Sr. No.",
        minWidth: "min-w-[60px] sm:min-w-[76px]",
        locked: true,
        sortValue: (l) => Number(l.sr_no || l.id) || 0,
        filterValue: (l) => l.sr_no != null ? `#${l.sr_no}` : l.id != null ? `#${l.id}` : null,
        render: (l, { isDark }) => (
            <span className={`font-bold text-[11px] sm:text-[13px] ${isDark ? "text-[#d946a8]" : "text-[#9E217B]"}`}>
                #{l.sr_no || l.id}
            </span>
        ),
    },
    {
        key: "name",
        label: "Name",
        minWidth: "min-w-[110px] sm:min-w-[190px]",
        locked: true,
        sortValue: (l) => String(l.name || "").toLowerCase(),
        filterValue: (l) => isBlank(l.name) ? null : String(l.name).trim(),
        render: (l, { isDark, theme, onNavigateToSales }) => (
            <div className="flex flex-col gap-0.5">
                <span
                    className={`font-bold text-[12px] sm:text-[13px] leading-tight transition-colors whitespace-normal break-words sm:whitespace-nowrap ${theme.text} ${onNavigateToSales
                        ? isDark
                            ? "hover:text-[#d946a8] cursor-pointer"
                            : "hover:text-[#9E217B] cursor-pointer"
                        : ""
                        }`}
                    title={onNavigateToSales ? `Open lead detail for ${l.name}` : undefined}
                    onClick={(e) => {
                        if (!onNavigateToSales) return;
                        e.stopPropagation();
                        onNavigateToSales(l);
                    }}
                >
                    {l.name}
                </span>
                {l.lead_classification === "RETURNING_LEAD" && (
                    <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider border border-[rgba(5,150,105,0.45)] text-[#059669] bg-[rgba(5,150,105,0.12)] w-fit">
                        REVISIT
                    </span>
                )}
                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider border border-[rgba(100,116,139,0.35)] text-[#64748B] bg-[rgba(100,116,139,0.08)] w-fit">
                    {(l.visitNumber ?? 1)} {(l.visitNumber ?? 1) === 1 ? "VISIT" : "VISITS"}
                </span>
            </div>
        ),
    },
    {
        key: "contact",
        label: "Contact",
        minWidth: "min-w-[125px] sm:min-w-[180px]",
        sortValue: (l) => String(l.phone || ""),
        filterValue: (l) => isBlank(l.phone) ? null : String(l.phone).trim(),
        render: (l, { isDark }) => (
            <div className="mobile-contact-cell">
                <ContactCell phone={l.phone} email={l.email} isDark={isDark} />
            </div>
        ),
    },
    {
        key: "alt_phone",
        label: "Alt. Phone",
        minWidth: "min-w-[95px] sm:min-w-[115px]",
        defaultHidden: true,
        sortValue: (l) => String(l.alt_phone || ""),
        filterValue: (l) => isBlank(l.alt_phone) ? null : String(l.alt_phone).trim(),
        render: (l, { theme }) => {
            const v = l.alt_phone;
            if (isBlank(v)) return <span className="text-[11px] sm:text-xs italic opacity-35">—</span>;
            return (
                <a
                    href={`tel:${String(v).replace(/[^0-9+]/g, "")}`}
                    onClick={(e) => e.stopPropagation()}
                    className={`font-mono text-[11px] sm:text-xs hover:underline ${theme.textMuted}`}
                >
                    {v}
                </a>
            );
        },
    },
    {
        key: "prop_type",
        label: "Property Type",
        minWidth: "min-w-[90px] sm:min-w-[110px]",
        sortValue: (l) => propTypeOf(l).toLowerCase(),
        filterValue: (l) => { const v = propTypeOf(l); return v === "Pending" ? null : v; },
        render: (l, { theme }) => (
            <span className={`text-xs ${theme.textMuted}`}>{propTypeOf(l)}</span>
        ),
    },
    {
        key: "budget",
        label: "Budget",
        align: "right",
        minWidth: "min-w-[75px] sm:min-w-[100px]",
        filterValue: (l) => { const v = l.salesBudget || l.budget; return isBlank(v) ? null : String(v).trim(); },
        sortValue: (l) => {
            const raw = String(l.salesBudget || l.budget || "");
            const n = parseFloat(raw.replace(/[^0-9.]/g, ""));
            if (isNaN(n)) return -1;
            return /cr/i.test(raw) ? n * 100 : n; // normalise Cr → Lakh
        },
        render: (l, { isDark }) => {
            const v = l.salesBudget || l.budget;
            return isBlank(v) ? (
                <span className="text-xs italic opacity-35">—</span>
            ) : (
                <span
                    className={`font-semibold text-[11px] sm:text-[13px] tabular-nums ${isDark ? "text-emerald-400" : "text-emerald-600"
                        }`}
                >
                    {v}
                </span>
            );
        },
    },
    {
        key: "source",
        label: "Source",
        minWidth: "min-w-[90px] sm:min-w-[110px]",
        sortValue: (l) => String(l.source || "").toLowerCase(),
        filterValue: (l) => isBlank(l.source) ? null : String(l.source).trim(),
        render: (l, { theme }) => (
            <span className={`text-[11px] sm:text-xs ${theme.textMuted}`}>{txt(l.source)}</span>
        ),
    },
    {
        key: "cp_name",
        label: "CP Name",
        minWidth: "min-w-[100px] sm:min-w-[130px]",
        sortValue: (l) => String(l.cpName || l.cp_name || "").toLowerCase(),
        filterValue: (l) => { const v = l.cpName || l.cp_name; return isBlank(v) ? null : String(v).trim(); },
        render: (l, { theme }) => (
            <span className={`text-[11px] sm:text-xs ${theme.textMuted}`}>{txt(l.cpName || l.cp_name)}</span>
        ),
    },
    {
        key: "cp_company",
        label: "CP Company",
        minWidth: "min-w-[100px] sm:min-w-[120px]",
        sortValue: (l) => String(l.cpCompany || l.cp_company || "").toLowerCase(),
        filterValue: (l) => { const v = l.cpCompany || l.cp_company; return isBlank(v) ? null : String(v).trim(); },
        render: (l, { theme }) => (
            <span className={`text-[11px] sm:text-xs ${theme.textMuted}`}>{txt(l.cpCompany || l.cp_company)}</span>
        ),
    },
    {
        key: "cp_phone",
        label: "CP Phone",
        minWidth: "min-w-[95px] sm:min-w-[115px]",
        sortValue: (l) => String(l.cpPhone || l.cp_phone || ""),
        filterValue: (l) => { const v = l.cpPhone || l.cp_phone; return isBlank(v) ? null : String(v).trim(); },
        render: (l, { theme }) => {
            const v = l.cpPhone || l.cp_phone;
            if (isBlank(v)) return <span className="text-[11px] sm:text-xs italic opacity-35">—</span>;
            return (
                <a
                    href={`tel:${String(v).replace(/[^0-9+]/g, "")}`}
                    onClick={(e) => e.stopPropagation()}
                    className={`font-mono text-[11px] sm:text-xs hover:underline ${theme.textMuted}`}
                >
                    {v}
                </a>
            );
        },
    },
    {
        // Sourcing Manager for Channel Partner leads; "-" for any other source.
        key: "sourcing_manager",
        label: "Sourcing Manager",
        minWidth: "min-w-[110px] sm:min-w-[140px]",
        sortValue: (l) => sourcingManagerOf(l).toLowerCase(),
        filterValue: (l) => sourcingManagerOf(l),
        render: (l, { theme }) => (
            <span className={`text-[11px] sm:text-xs ${theme.textMuted}`}>{sourcingManagerOf(l)}</span>
        ),
    },
    {
        key: "status",
        label: "Stage",
        align: "center",
        minWidth: "min-w-[110px] sm:min-w-[140px]",
        sortValue: (l) => STAGE_ORDINAL[l.current_deal_stage] ?? 0,
        filterValue: (l) => l.current_deal_stage || "Fresh",
        render: (l, { isDark }) => <DealStageChip stage={l.current_deal_stage || "Fresh"} isDark={isDark} />,
    },
    {
        key: "lost_status",
        label: "Lost Status",
        align: "center",
        minWidth: "min-w-[90px] sm:min-w-[110px]",
        sortValue: (l) => (l.is_lost_lead ? 1 : 0),
        filterValue: (l) => l.is_lost_lead ? "Lost Lead" : "Active",
        render: (l, { isDark }) => (
            <StatusChip status={l.is_lost_lead ? "Lost Lead" : "Active"} isDark={isDark} size="sm" />
        ),
    },
    {
        key: "interest",
        label: "Interest",
        align: "center",
        minWidth: "min-w-[95px] sm:min-w-[115px]",
        sortValue: (l) => String(l.leadInterestStatus || "").toLowerCase(),
        filterValue: (l) => isBlank(l.leadInterestStatus) || l.leadInterestStatus === "Pending" ? null : String(l.leadInterestStatus).trim(),
        render: (l, { isDark, InterestBadge }) =>
            l.leadInterestStatus && l.leadInterestStatus !== "Pending" ? (
                <InterestBadge status={l.leadInterestStatus} size="sm" isDark={isDark} />
            ) : (
                <span className="text-[11px] sm:text-xs italic opacity-35">—</span>
            ),
    },
    {
        key: "site_visit",
        label: "Site Visit",
        minWidth: "min-w-[85px] sm:min-w-[105px]",
        sortValue: (l) => (l.mongoVisitDate ? new Date(l.mongoVisitDate).getTime() : 0),
        filterValue: (l) => l.mongoVisitDate
            ? new Date(l.mongoVisitDate).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })
            : null,
        render: (l, { formatDate }) =>
            l.mongoVisitDate ? (
                <span className="text-orange-500 font-semibold text-[11px] sm:text-xs whitespace-nowrap">
                    {formatDate(l.mongoVisitDate).split(",")[0]}
                </span>
            ) : (
                <span className="text-[11px] sm:text-xs italic opacity-35">Pending</span>
            ),
    },
    {
        key: "created_at",
        label: "Created On",
        minWidth: "min-w-[95px] sm:min-w-[115px]",
        sortValue: (l) => (l.created_at ? new Date(l.created_at).getTime() : 0),
        filterValue: (l) => l.created_at
            ? new Date(l.created_at).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })
            : null,
        render: (l, { theme, formatDate }) =>
            l.created_at ? (
                <span className={`text-[11px] sm:text-xs whitespace-nowrap ${theme.textFaint}`}>
                    {formatDate(l.created_at)}
                </span>
            ) : (
                <span className="text-[11px] sm:text-xs italic opacity-35">—</span>
            ),
    },
    {
        key: "backdated",
        label: "Backdated Entry",
        minWidth: "min-w-[100px] sm:min-w-[120px]",
        sortValue: (l) =>
            l.auto_date_enabled === false && l.enquiry_date
                ? new Date(l.enquiry_date).getTime()
                : 0,
        filterValue: (l) =>
            l.auto_date_enabled === false && l.enquiry_date
                ? new Date(l.enquiry_date).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })
                : null,
        render: (l, { isDark, formatDate }) =>
            l.auto_date_enabled === false && l.enquiry_date ? (
                <span
                    className={`inline-flex items-center px-2 py-[3px] rounded-md text-[9px] sm:text-[10px] font-bold border whitespace-nowrap ${isDark
                        ? "bg-amber-500/10 text-amber-300 border-amber-500/25"
                        : "bg-amber-50 text-amber-700 border-amber-200"
                        }`}
                    title="Enquiry date taken from source, not the day it was entered"
                >
                    {formatDate(l.enquiry_date).split(",")[0]}
                </span>
            ) : (
                <span className="text-[11px] sm:text-xs italic opacity-30">—</span>
            ),
    },
    {
        key: "assigned_to",
        label: "Assigned To",
        minWidth: "min-w-[110px] sm:min-w-[150px]",
        sortValue: (l) => String(l.assigned_receptionist || l.assigned_to || "").toLowerCase(),
        filterValue: (l) => { const n = l.assigned_receptionist || l.assigned_to; return isBlank(n) ? null : String(n).trim(); },
        render: (l, { theme, isDark, siteHeads }) => {
            const { name, role } = assignedInfo(l, siteHeads);
            if (!name) return <span className="text-[11px] sm:text-xs italic opacity-35">—</span>;
            return (
                <div className="flex flex-col gap-[2px] sm:gap-[3px]">
                    <span className={`font-semibold text-[11px] sm:text-xs ${theme.text}`}>{name}</span>
                    <span
                        className={`text-[8px] sm:text-[9px] font-bold uppercase tracking-wide px-1 sm:px-1.5 py-[2px] rounded border w-fit ${isDark
                            ? "bg-white/[0.04] border-white/10 text-gray-400"
                            : "bg-gray-50 border-gray-200 text-gray-500"
                            }`}
                    >
                        {role}
                    </span>
                </div>
            );
        },
    },
    {
        key: "assigned_by",
        label: "Assigned By",
        minWidth: "min-w-[110px] sm:min-w-[140px]",
        sortValue: (l) => String(l.assigned_receptionist || "").toLowerCase(),
        filterValue: (l) => { const n = l.assigned_receptionist; return isBlank(n) ? null : String(n).trim(); },
        render: (l, { theme, isDark }) => {
            const name = l.assigned_receptionist;
            if (!name) return <span className="text-[11px] sm:text-xs italic opacity-35">—</span>;
            return (
                <div className="flex flex-col gap-[2px] sm:gap-[3px]">
                    <span className={`font-semibold text-[11px] sm:text-xs ${theme.text}`}>{name}</span>
                    <span className={`text-[8px] sm:text-[9px] font-bold uppercase tracking-wide px-1 sm:px-1.5 py-[2px] rounded border w-fit ${isDark ? "bg-white/[0.04] border-white/10 text-gray-400" : "bg-gray-50 border-gray-200 text-gray-500"}`}>
                        Receptionist
                    </span>
                </div>
            );
        },
    },
    {
        key: "reassign",
        label: "Reassign",
        align: "center",
        minWidth: "min-w-[100px] sm:min-w-[115px]",
        defaultHidden: true, // available inside the ⋮ actions menu
        render: (l, { isDark, onReassign }) =>
            isClosedOut(l) ? (
                <StatusChip status="Closed" isDark={isDark} size="sm" />
            ) : (
                <button
                    onClick={(e) => {
                        e.stopPropagation();
                        onReassign(l);
                    }}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[10px] sm:text-[11px] font-bold whitespace-nowrap transition-all duration-200 hover:-translate-y-[1px] ${isDark
                        ? "bg-orange-600/90 hover:bg-orange-500 text-white"
                        : "bg-orange-100 hover:bg-orange-200 text-orange-700"
                        }`}
                >
                    <FaExchangeAlt className="text-[9px]" /> Reassign
                </button>
            ),
    },
    {
        key: "actions",
        label: "Actions",
        align: "center",
        minWidth: "min-w-[80px] sm:min-w-[96px]",
        locked: true,
        render: (l, ctx) => {
            const items: MenuItem[] = [];
            if (ctx.onNavigateToSales)
                items.push({
                    label: "View lead",
                    icon: <FaEye className="text-[10px]" />,
                    onClick: () => ctx.onNavigateToSales!(l),
                });
            items.push({
                label: "Reassign",
                icon: <FaExchangeAlt className="text-[10px]" />,
                onClick: () => ctx.onReassign(l),
                disabled: isClosedOut(l),
                disabledReason: "This lead is already marked closed",
            });
            if (ctx.isAdmin) {
                items.push({ label: "", icon: null, divider: true });
                items.push({
                    label: "Delete lead",
                    icon: <FaTrashAlt className="text-[10px]" />,
                    onClick: () => ctx.onDeleteLead(l),
                    danger: true,
                });
            }

            /* A navigation shortcut, not a dialler. It opens the same lead
               detail view as a row click and the "View lead" menu item — the
               call widget lives there, and firing a real call straight from a
               table row would be a one-click irreversible action sitting
               directly beside Delete.

               Absent rather than disabled when unavailable: a greyed-out phone
               on every row of a table belonging to a CRM that has never set up
               Bolna is permanent clutter that teaches users to ignore it. */
            const canCall =
                ctx.bolnaReady && !isBlank(l.phone) && !!ctx.onNavigateToSales;

            return (
                <div className="flex items-center justify-center gap-1">
                    {canCall && (
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                ctx.onNavigateToSales!(l);
                            }}
                            title="AI Call Lead"
                            aria-label={`AI call ${l.name || "lead"}`}
                            className={`
                w-7 h-7 sm:w-8 sm:h-8 grid place-items-center rounded-lg transition-all duration-200
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#d946a8]
                ${ctx.isDark
                                    ? "text-gray-400 hover:bg-[#9E217B]/20 hover:text-[#d946a8]"
                                    : "text-gray-500 hover:bg-[#9E217B]/10 hover:text-[#9E217B]"
                                }
              `}
                        >
                            <FaPhoneAlt className="text-[10px] sm:text-[11px]" />
                        </button>
                    )}
                    <ActionMenu items={items} isDark={ctx.isDark} />
                </div>
            );
        },
    },
];

/* ══════════════════════════════════════════════════════════════════════
   EnquiryTableRow
   ──────────────────────────────────────────────────────────────────────
   Handles hover via React state so the correct green-tinted background
   can be applied on hover for revisit rows.

   Green tint palette (Apple-like, professional, semantic):
     Normal revisit  → rgba(34, 197, 94, 0.08)   dark / rgba(34, 197, 94, 0.07) light
     Hover revisit   → rgba(34, 197, 94, 0.13)   dark / rgba(34, 197, 94, 0.10) light
     Selected row    → magenta brand tint (existing brand identity)
     Normal hover    → very subtle neutral
   ══════════════════════════════════════════════════════════════════════ */

function EnquiryTableRow({
    lead,
    rowTitle,
    isReturned,
    isSelected,
    isDuplicate,
    isDark,
    zebraClass,
    selectMode,
    toggleSelectOne,
    onNavigateToSales,
    colSpan: _colSpan,
    children,
}: {
    lead: Record<string, any>;
    rowTitle?: string;
    isReturned: boolean;
    isSelected: boolean;
    isDuplicate: boolean;
    isDark: boolean;
    zebraClass: string;
    selectMode: boolean;
    toggleSelectOne: (id: number) => void;
    onNavigateToSales?: ((lead: Record<string, any>) => void) | undefined;
    colSpan: number;
    children: React.ReactNode;
}) {
    const [hovered, setHovered] = React.useState(false);
    const id = Number(lead.id);

    let bgStyle: React.CSSProperties = {};

    if (isSelected) {
        bgStyle.backgroundColor = isDark ? "rgba(158, 33, 123, 0.14)" : "rgba(158, 33, 123, 0.06)";
    } else if (isReturned) {
        // Revisit row: green tint — slightly stronger on hover
        bgStyle.backgroundColor = hovered
            ? isDark
                ? "rgba(34, 197, 94, 0.13)"
                : "rgba(34, 197, 94, 0.10)"
            : isDark
                ? "rgba(34, 197, 94, 0.08)"
                : "rgba(34, 197, 94, 0.07)";
    } else if (hovered) {
        bgStyle.backgroundColor = isDark ? "rgba(255,255,255,0.03)" : "rgba(147,51,234,0.04)";
    }

    if (lead.is_lost_lead) {
        bgStyle.opacity = 0.55;
    }

    return (
        <tr
            title={rowTitle}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onClick={() =>
                selectMode ? toggleSelectOne(id) : onNavigateToSales?.(lead)
            }
            className={`cursor-pointer transition-colors duration-150 ${zebraClass}`}
            style={bgStyle}
        >
            {selectMode && (
                <td
                    onClick={(e) => e.stopPropagation()}
                    className={`px-2 py-2 sm:px-4 sm:py-2.5 border-b ${isDark ? "border-white/[0.04]" : "border-gray-100"
                        }`}
                >
                    <Checkbox checked={isSelected} onChange={() => toggleSelectOne(id)} />
                </td>
            )}
            {children}
        </tr>
    );
}

/* ══════════════════════════════════════════════════════════════════════
   Component
   ══════════════════════════════════════════════════════════════════════ */

export default function EnquiryOverviewSection(props: EnquiryOverviewSectionProps) {
    const {
        allLeads,
        filteredOverviewLeads,
        isLoading,
        theme,
        isDark,
        isAdmin,
        siteHeads,
        lostLeadFilter,
        setLostLeadFilter,
        showLostLeads,
        setShowLostLeads,
        duplicateIds,
        dupGroupByLeadId,
        showDuplicatesOnly,
        setShowDuplicatesOnly,
        overviewSearch,
        setOverviewSearch,
        overviewSearchColumn,
        setOverviewSearchColumn,
        selectMode,
        setSelectMode,
        exitSelectMode,
        selectedIds,
        setSelectedIds,
        toggleSelectOne,
        onOpenBulkDelete,
        onToast,
        onDeleteLead,
        onReassign,
        onNavigateToSales,
        refetch,
        formatDate,
        downloadCSV,
        formatLeadForExport,
        DashboardAnalytics,
        UploadLeadSheet,
        InterestBadge,
    } = props;

    /* ── Bolna calling availability ──
       One request for the whole table, on mount. The per-row phone icon reads
       the result through `ctx`; it must never fetch for itself. */
    const [bolnaReady, setBolnaReady] = useState(false);

    useEffect(() => {
        let cancelled = false;
        fetch("/api/bolna/status", { cache: "no-store" })
            .then((r) => (r.ok ? (r.json() as Promise<BolnaStatusResponse>) : null))
            .then((s) => {
                if (!cancelled) setBolnaReady(Boolean(s?.configured && s?.enabled));
            })
            .catch(() => {
                /* Leaves bolnaReady false, which hides the icon. Failing closed is
                   right here: the alternative is a call button on a table that
                   could not confirm calling works. */
            });
        return () => {
            cancelled = true;
        };
    }, []);

    /* ── column preferences (order, visibility, drag-and-drop) ── */
    const tableColDefs: TableColumnDef[] = useMemo(() =>
        COLUMNS.map(c => ({ key: c.key, label: c.label, mandatory: c.locked })),
        []
    );
    const {
        orderedVisibleCols: _tpVisibleCols, allOrderedCols: _tpAllCols,
        hiddenCols, mandatoryKeys: _tpMandatory, colOrder,
        isCustomizing, setIsCustomizing,
        draggedCol, dragOverCol,
        getThDragProps,
        toggleColumnVisibility: _tpToggleVis,
        moveColumn: _tpMoveCol,
        resetToDefaults: _tpReset,
        getSrNo,
    } = useTablePreferences({ tableId: "enquiry_overview", columns: tableColDefs });
    const [eoAdjustOpen, setEoAdjustOpen] = useState(false);
    const eoAdjustRef = useRef<HTMLButtonElement>(null);

    // Map hook output back to full Column objects for rendering
    const visibleColumns = useMemo(() => {
        const keySet = new Set(_tpVisibleCols.filter(c => c.key !== SR_NO_KEY).map(c => c.key));
        return colOrder
            .filter(k => keySet.has(k))
            .map(k => COLUMNS.find(c => c.key === k))
            .filter(Boolean) as Column[];
    }, [_tpVisibleCols, colOrder]);

    /* ── internal filter persistence across lead-detail navigation ── */
    const _eoInt = useMemo(() => {
        try { return JSON.parse(sessionStorage.getItem("bhoomi_eo_internal") ?? "{}"); }
        catch { return {}; }
    }, []);
    const _saveEOInt = useCallback((patch: Record<string, unknown>) => {
        try {
            const cur = JSON.parse(sessionStorage.getItem("bhoomi_eo_internal") ?? "{}");
            sessionStorage.setItem("bhoomi_eo_internal", JSON.stringify({ ...cur, ...patch }));
        } catch {}
    }, []);

    /* ── sorting ── */
    const [sortKey, _setSortKey] = useState<string | null>(() => _eoInt.sortKey !== undefined ? _eoInt.sortKey : "lead_no");
    const [sortDir, _setSortDir] = useState<"asc" | "desc">(() => _eoInt.sortDir ?? "desc");
    const setSortKey = useCallback((v: string | null) => { _saveEOInt({ sortKey: v }); _setSortKey(v); }, [_saveEOInt]);
    const setSortDir = useCallback((v: "asc" | "desc") => { _saveEOInt({ sortDir: v }); _setSortDir(v); }, [_saveEOInt]);

    const applySort = (key: string, dir: "asc" | "desc" | null) => {
        if (dir === null) {
            // Clicking the active direction again → clear sort
            if (sortKey === key) { setSortKey(null); }
        } else {
            setSortKey(key);
            setSortDir(dir);
        }
    };

    const toggleSort = (key: string) => {
        const col = COLUMNS.find((c) => c.key === key);
        if (!col?.sortValue) return;
        if (sortKey !== key) {
            setSortKey(key);
            const numericFirst = ["lead_no", "budget", "created_at", "backdated", "site_visit"];
            setSortDir(numericFirst.includes(key) ? "desc" : "asc");
        } else {
            setSortDir(sortDir === "asc" ? "desc" : "asc");
        }
    };

    /* ── column value filters ── */
    const [columnFilters, _setColumnFilters] = useState<Map<string, Set<string>>>(() => {
        try {
            const saved: Record<string, string[]> = JSON.parse(sessionStorage.getItem("bhoomi_eo_internal") ?? "{}").columnFilters ?? {};
            const m = new Map<string, Set<string>>();
            for (const [k, v] of Object.entries(saved)) m.set(k, new Set(v));
            return m;
        } catch { return new Map(); }
    });
    const setColumnFilters = useCallback((v: Map<string, Set<string>> | ((prev: Map<string, Set<string>>) => Map<string, Set<string>>)) => {
        _setColumnFilters((prev) => {
            const next = typeof v === "function" ? v(prev) : v;
            try {
                const cur = JSON.parse(sessionStorage.getItem("bhoomi_eo_internal") ?? "{}");
                const obj: Record<string, string[]> = {};
                for (const [k, s] of next.entries()) obj[k] = [...s];
                sessionStorage.setItem("bhoomi_eo_internal", JSON.stringify({ ...cur, columnFilters: obj }));
            } catch {}
            return next;
        });
    }, []);

    /* Which column's dropdown is open + the anchor button element */
    const [openFilter, setOpenFilter] = useState<{
        colKey: string;
        anchor: HTMLElement;
    } | null>(null);

    /* Distinct option values per column — built from filteredOverviewLeads
       so the selector shows values that are actually reachable after upstream
       filters (global search, lost/active, duplicates). Rebuilt only when
       filteredOverviewLeads changes, not on every keystroke. */
    const BLANK = "(Blanks)";
    const columnOptions = useMemo(() => {
        const map = new Map<string, string[]>();
        for (const col of COLUMNS) {
            if (!col.sortValue && !col.filterValue) continue; // Actions-only columns
            const seen = new Set<string>();
            const vals: string[] = [];
            for (const lead of filteredOverviewLeads as Lead[]) {
                const raw = col.filterValue
                    ? col.filterValue(lead)
                    : col.sortValue
                        ? String(col.sortValue(lead))
                        : null;
                const v = (raw == null || String(raw).trim() === "") ? BLANK : String(raw).trim();
                if (!seen.has(v)) {
                    seen.add(v);
                    vals.push(v);
                }
            }
            // Sort: blanks last, then alphabetical
            vals.sort((a, b) => {
                if (a === BLANK) return 1;
                if (b === BLANK) return -1;
                return a.localeCompare(b);
            });
            map.set(col.key, vals);
        }
        return map;
    }, [filteredOverviewLeads]);

    /* Apply column filters in the pipeline between upstream filters and sort */
    const columnFilteredLeads = useMemo(() => {
        if (columnFilters.size === 0) return filteredOverviewLeads as Lead[];
        return (filteredOverviewLeads as Lead[]).filter((lead) => {
            for (const [colKey, selected] of columnFilters) {
                if (selected.size === 0) continue; // empty set = no restriction
                const col = COLUMNS.find((c) => c.key === colKey);
                if (!col) continue;
                const raw = col.filterValue
                    ? col.filterValue(lead)
                    : col.sortValue
                        ? String(col.sortValue(lead))
                        : null;
                const v = (raw == null || String(raw).trim() === "") ? BLANK : String(raw).trim();
                if (!selected.has(v)) return false;
            }
            return true;
        });
    }, [filteredOverviewLeads, columnFilters]);

    const sortedLeads = useMemo(() => {
        if (!sortKey) return columnFilteredLeads;
        const col = COLUMNS.find((c) => c.key === sortKey);
        if (!col?.sortValue) return columnFilteredLeads;
        const dir = sortDir === "asc" ? 1 : -1;
        return [...columnFilteredLeads].sort((a, b) => {
            const va = col.sortValue!(a);
            const vb = col.sortValue!(b);
            if (typeof va === "number" && typeof vb === "number") return (va - vb) * dir;
            return String(va).localeCompare(String(vb)) * dir;
        });
    }, [columnFilteredLeads, sortKey, sortDir]);

    /* ── pagination ── */
    const [page, _setPage] = useState<number>(() => {
        try { return JSON.parse(sessionStorage.getItem("bhoomi_eo_internal") ?? "{}").page ?? 1; }
        catch { return 1; }
    });
    const setPage = useCallback((v: number | ((p: number) => number)) => {
        _setPage((prev) => {
            const next = typeof v === "function" ? v(prev) : v;
            try {
                const cur = JSON.parse(sessionStorage.getItem("bhoomi_eo_internal") ?? "{}");
                sessionStorage.setItem("bhoomi_eo_internal", JSON.stringify({ ...cur, page: next }));
            } catch {}
            return next;
        });
    }, []);
    const [rowsPerPage, _setRowsPerPage] = useState<number>(() => {
        try { return JSON.parse(sessionStorage.getItem("bhoomi_eo_internal") ?? "{}").rowsPerPage ?? 25; }
        catch { return 25; }
    });
    const setRowsPerPage = useCallback((v: number) => { _saveEOInt({ rowsPerPage: v }); _setRowsPerPage(v); }, [_saveEOInt]);

    useEffect(() => {
        setPage(1);
    }, [overviewSearch, overviewSearchColumn, lostLeadFilter, showLostLeads, showDuplicatesOnly, rowsPerPage, columnFilters]);

    const pageCount = Math.max(1, Math.ceil(sortedLeads.length / rowsPerPage));
    useEffect(() => {
        if (page > pageCount) setPage(pageCount);
    }, [page, pageCount]);

    const pageRows = useMemo(
        () => sortedLeads.slice((page - 1) * rowsPerPage, page * rowsPerPage),
        [sortedLeads, page, rowsPerPage]
    );

    /* id → sr_no, for the "duplicate phone — also on Lead #N" tooltip.
       Built once per allLeads change instead of scanning allLeads inside the row
       loop for every duplicate on the page. */
    const srNoById = useMemo(() => {
        const m = new Map<number, number | string>();
        for (const l of allLeads as Lead[]) m.set(Number(l.id), l.sr_no);
        return m;
    }, [allLeads]);

    /* ── selection helpers (page-scoped select-all) ── */
    const pageIds = pageRows.map((l) => Number(l.id));
    const allPageSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.has(id));
    const somePageSelected = pageIds.some((id) => selectedIds.has(id));

    const toggleSelectPage = (checked: boolean) =>
        setSelectedIds((prev) => {
            const next = new Set(prev);
            pageIds.forEach((id) => (checked ? next.add(id) : next.delete(id)));
            return next;
        });

    const hasFilters =
        !!overviewSearch ||
        lostLeadFilter !== "all" ||
        showDuplicatesOnly ||
        !showLostLeads ||
        columnFilters.size > 0;

    const clearFilters = () => {
        try {
            sessionStorage.removeItem("bhoomi_eo_filters");
            sessionStorage.removeItem("bhoomi_eo_internal");
        } catch {}
        setOverviewSearch("");
        setOverviewSearchColumn("all");
        setLostLeadFilter("all");
        setShowLostLeads(true);
        setShowDuplicatesOnly(false);
        setColumnFilters(new Map());
    };

    /* Memoised because this object is handed to every cell renderer. Rebuilt
       fresh on each render it changes identity every time, which defeats
       memoisation in anything downstream that receives it — including on every
       keystroke in the search box, since overviewSearch lives in the parent.
       `theme` is already useMemo'd by the caller (dashboard/page.tsx:578), so
       this genuinely stays stable rather than only appearing to. */
    const ctx: Ctx = useMemo(
        () => ({
            theme,
            isDark,
            isAdmin,
            siteHeads,
            formatDate,
            onReassign,
            onDeleteLead,
            onNavigateToSales,
            InterestBadge,
            bolnaReady,
        }),
        [
            theme,
            isDark,
            isAdmin,
            siteHeads,
            formatDate,
            onReassign,
            onDeleteLead,
            onNavigateToSales,
            InterestBadge,
            bolnaReady,
        ]
    );

    const colSpan = visibleColumns.length + 1 + (selectMode ? 1 : 0); // +1 for Sr. No.

    /* ══════════════════════════ render ══════════════════════════ */
    return (
        <div className="animate-fadeIn space-y-4">
            {/* ── Analytics ── */}
            {allLeads.length > 0 && (
                <div>
                    <div className="flex items-center gap-3 mb-4">
                        <FaChartPie className="text-[#00AEEF]" />
                        <h3 className={`font-bold text-[13px] sm:text-sm uppercase tracking-wider ${theme.text}`}>
                            Overall Lead Analytics
                        </h3>
                        <span
                            className={`text-[9px] sm:text-[10px] font-bold px-2 py-0.5 rounded-md border ${theme.settingsBg} ${theme.textMuted}`}
                        >
                            {allLeads.length.toLocaleString("en-IN")} leads
                        </span>
                    </div>
                    <DashboardAnalytics leads={allLeads} theme={theme} isDark={isDark} />
                </div>
            )}

            {/* ── Keyframe styles (stable — never inside a conditional) ── */}
            <style>{`@keyframes barIn{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:none}}`}</style>

            {/* ── Table card ── */}
            <div className={`rounded-2xl overflow-hidden border shadow-sm ${isDark ? "bg-[#1C1C1E] border-white/5" : "bg-white border-gray-200"}`}>
                {/* ═══ Toolbar row 1: title + search + actions ═══ */}
                <div
                    className={`px-3 sm:px-4 pt-3 sm:pt-3.5 pb-2 sm:pb-2.5 flex flex-wrap items-center justify-between sm:justify-start gap-2 sm:gap-3`}
                >
                    {/* left */}
                    <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
                        <FaTable className="text-[#00AEEF] text-[11px] sm:text-sm" />
                        <h3 className={`font-bold text-[13px] sm:text-[15px] tracking-tight ${theme.text}`}>
                            Enquiry Overview
                        </h3>
                        <span
                            className={`text-[9px] sm:text-[10px] font-bold px-1.5 py-0.5 sm:px-2 sm:py-1 rounded-md tabular-nums ${theme.btnClosingBadge}`}
                            title={(() => {
                                const colActive = columnFilters.size > 0;
                                const upstreamActive = (filteredOverviewLeads as Lead[]).length !== allLeads.length;
                                if (colActive && upstreamActive)
                                    return `${sortedLeads.length} of ${(filteredOverviewLeads as Lead[]).length} filtered leads (${allLeads.length} total)`;
                                if (colActive)
                                    return `${sortedLeads.length} of ${(filteredOverviewLeads as Lead[]).length} leads match column filters`;
                                if (upstreamActive)
                                    return `${(filteredOverviewLeads as Lead[]).length} of ${allLeads.length} leads match the current filters`;
                                return undefined;
                            })()}
                        >
                            {sortedLeads.length.toLocaleString("en-IN")}
                            {(() => {
                                const colActive = columnFilters.size > 0;
                                const upstreamFiltered = (filteredOverviewLeads as Lead[]).length;
                                const total = allLeads.length;
                                // Column filters active: show "X / upstream-count"
                                if (colActive && sortedLeads.length !== upstreamFiltered) {
                                    return (
                                        <>
                                            <span className="opacity-50"> / {upstreamFiltered.toLocaleString("en-IN")}</span>
                                            {upstreamFiltered !== total && (
                                                <span className="opacity-30"> ({total.toLocaleString("en-IN")})</span>
                                            )}
                                        </>
                                    );
                                }
                                // Only upstream filters: show "upstream-count / total"
                                if (upstreamFiltered !== total) {
                                    return <span className="opacity-50"> / {total.toLocaleString("en-IN")}</span>;
                                }
                                return null;
                            })()}
                        </span>
                    </div>

                    {/* center (drops to new line on mobile to avoid squishing) */}
                    {/* <div className="w-full order-last sm:order-none mt-2 sm:mt-0 sm:w-auto sm:flex-1 mobile-compact-search">
                        <SearchBar value={overviewSearch} onChange={setOverviewSearch} isDark={isDark} />
                    </div> */}

                    {/* right */}
                    <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap sm:ml-auto mobile-compact-toolbar">
                        <button
                            ref={eoAdjustRef}
                            onClick={() => setEoAdjustOpen(!eoAdjustOpen)}
                            className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-[10px] sm:text-[11px] font-bold cursor-pointer transition-colors ${eoAdjustOpen
                                ? isDark ? "bg-[#9E217B]/20 text-[#d946a8]" : "bg-[#9E217B]/10 text-[#9E217B]"
                                : isDark ? "bg-white/5 text-slate-400 hover:bg-white/10" : "bg-black/5 text-slate-500 hover:bg-black/10"
                            }`}
                            title="Adjust columns"
                        >
                            <FaSlidersH className="text-[10px] sm:text-[11px]" />
                            <span className="hidden sm:inline">Adjust</span>
                        </button>
                        <AdjustColumnsPopover
                            open={eoAdjustOpen}
                            onClose={() => setEoAdjustOpen(false)}
                            anchorRef={eoAdjustRef}
                            allOrderedCols={_tpAllCols}
                            hiddenCols={hiddenCols}
                            mandatoryKeys={_tpMandatory}
                            toggleColumnVisibility={_tpToggleVis}
                            moveColumn={_tpMoveCol}
                            resetToDefaults={_tpReset}
                            isDark={isDark}
                            accent="#9E217B"
                        />

                        <UploadLeadSheet mode="assign" isDark={isDark} onImported={refetch} />

                        <ToolbarButton
                            onClick={() =>
                                downloadCSV(sortedLeads.map(formatLeadForExport), "Overall_Enquiries.csv")
                            }
                            icon={<FaDownload className="text-[10px] sm:text-[11px]" />}
                            isDark={isDark}
                            title="Download filtered leads as CSV"
                        >
                            <span className="hidden sm:inline">Export</span>
                        </ToolbarButton>

                        {isAdmin && (
                            <ToolbarButton
                                onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                                icon={<FaCheckCircle className="text-[10px] sm:text-[11px]" />}
                                isDark={isDark}
                                active={selectMode}
                                title="Select multiple leads"
                            >
                                <span className="hidden sm:inline">{selectMode ? "Cancel" : "Select"}</span>
                            </ToolbarButton>
                        )}

                        <ToolbarButton
                            onClick={refetch}
                            icon={<FaSyncAlt className="text-[10px] sm:text-[11px]" />}
                            isDark={isDark}
                            title="Refresh leads"
                        />
                    </div>
                </div>

                {/* ═══ Toolbar row 2: filters ═══ */}
                <div
                    className={`px-3 sm:px-4 pb-2 sm:pb-2.5 pt-2 sm:pt-2.5 flex flex-wrap items-center gap-x-2.5 sm:gap-x-4 gap-y-2 border-b mobile-compact-filters ${isDark ? "border-white/[0.06]" : "border-gray-200"
                        }`}
                >
                    <span className="hidden sm:inline crm-eyebrow opacity-40">
                        Filters
                    </span>

                    <select
                        value={lostLeadFilter}
                        onChange={(e) => setLostLeadFilter(e.target.value as any)}
                        className={`h-7 sm:h-8 px-1.5 sm:px-2.5 rounded-md sm:rounded-lg text-[10px] sm:text-xs font-bold outline-none border cursor-pointer transition-colors ${theme.select}`}
                    >
                        <option value="all">All leads</option>
                        <option value="active">Active only</option>
                        <option value="lost">Lost only</option>
                    </select>

                    <div className={`w-px h-4 sm:h-5 ${isDark ? "bg-white/10" : "bg-gray-200"}`} />

                    <ToggleSwitch
                        checked={showLostLeads}
                        onChange={setShowLostLeads}
                        label="Show lost"
                        disabled={lostLeadFilter !== "all"}
                        title={
                            lostLeadFilter !== "all"
                                ? "Controlled by the All leads filter"
                                : "Include lost leads in the table"
                        }
                        isDark={isDark}
                    />

                    <ToggleSwitch
                        checked={showDuplicatesOnly}
                        onChange={setShowDuplicatesOnly}
                        label="Duplicates only"
                        count={duplicateIds.size}
                        accent="#f59e0b"
                        disabled={duplicateIds.size === 0}
                        title={
                            duplicateIds.size > 0
                                ? `${duplicateIds.size} leads share a phone number with another lead`
                                : "No duplicate phone numbers found"
                        }
                        isDark={isDark}
                    />

                    {hasFilters && (
                        <button
                            onClick={clearFilters}
                            className="ml-auto text-[10px] sm:text-[11px] font-bold text-[#00AEEF] hover:underline"
                        >
                            Clear filters
                        </button>
                    )}
                </div>

                {/* ═══ Bulk action bar ═══ */}
                {selectMode && selectedIds.size > 0 && (
                    <div
                        className={`flex flex-wrap items-center justify-between gap-2 sm:gap-3 px-3 sm:px-4 py-2 sm:py-2 border-b animate-[barIn_180ms_ease-out] ${isDark ? "bg-red-950/20 border-red-900/30" : "bg-red-50/80 border-red-100"
                            }`}
                    >
                        <div className="flex items-center gap-2 sm:gap-3">
                            <span
                                className={`text-[11px] sm:text-xs font-black tabular-nums ${isDark ? "text-red-200" : "text-red-700"
                                    }`}
                            >
                                {selectedIds.size} selected
                            </span>
                            {selectedIds.size > 100 && (
                                <span className="text-[10px] sm:text-[11px] font-semibold text-red-400">
                                    Maximum 100 per delete
                                </span>
                            )}
                            <button
                                onClick={() => setSelectedIds(new Set())}
                                className={`text-[10px] sm:text-[11px] font-bold hover:underline ${isDark ? "text-red-300/70" : "text-red-600/70"
                                    }`}
                            >
                                Clear selection
                            </button>
                        </div>
                        <ToolbarButton
                            onClick={() => {
                                if (selectedIds.size > 100) {
                                    onToast("Maximum 100 leads per bulk delete");
                                    setTimeout(() => onToast(null), 3000);
                                    return;
                                }
                                onOpenBulkDelete();
                            }}
                            icon={<FaTrashAlt className="text-[10px] sm:text-[11px]" />}
                            isDark={isDark}
                            tone="danger"
                        >
                            Delete selected
                        </ToolbarButton>
                    </div>
                )}

                {/* ═══ Table ═══ */}
                <DraggableTableContainer isDark={isDark}>
                    <table className="w-full text-left text-[12px] sm:text-[13px] border-collapse">
                        {/* No backdrop-filter here, deliberately.
                            theme.tableHead is bg-[#1A1A28] / bg-[#F1F5F9] — fully
                            opaque, no alpha. A blur behind an opaque layer is
                            invisible, but the compositor still has to snapshot and
                            gaussian-blur the region behind this sticky header on
                            every scroll frame before painting the solid box over
                            it. That was the source of the scroll frame drops.
                            If tableHead is ever made translucent, reinstate it. */}
                        <thead
                            className={`sticky top-0 z-20 ${isDark ? "bg-[#1C1C1E]" : "bg-gray-50/80"} text-[10px] font-semibold uppercase tracking-wider ${isDark ? "text-gray-500" : "text-gray-500"}`}
                        >
                            <tr>
                                {selectMode && (
                                    <th
                                        className={`w-[36px] sm:w-[46px] px-2 py-2 sm:px-4 sm:py-2.5 border-b ${isDark ? "border-white/[0.06]" : "border-gray-200"
                                            }`}
                                    >
                                        <Checkbox
                                            checked={allPageSelected}
                                            indeterminate={somePageSelected && !allPageSelected}
                                            onChange={toggleSelectPage}
                                            title="Select every lead on this page"
                                        />
                                    </th>
                                )}
                                {/* Sr. No. header */}
                                <th className={`px-3 py-2 sm:px-4 sm:py-2.5 whitespace-nowrap border-b text-[9px] sm:text-[10px] font-semibold uppercase tracking-wider min-w-[48px] ${isDark ? "border-white/[0.06]" : "border-gray-200"}`}>
                                    Sr. No.
                                </th>
                                {visibleColumns.map((col) => {
                                    const sortable = !!col.sortValue;
                                    const filterable = !!(col.sortValue || col.filterValue);
                                    const dir = sortKey === col.key ? sortDir : null;
                                    const hasColFilter =
                                        columnFilters.has(col.key) &&
                                        (columnFilters.get(col.key)?.size ?? 0) > 0;
                                    const isOpen = openFilter?.colKey === col.key;
                                    const dragProps = getThDragProps(col.key);

                                    return (
                                        <th
                                            key={col.key}
                                            data-colkey={dragProps["data-colkey"]}
                                            draggable={dragProps.draggable}
                                            onDragStart={dragProps.onDragStart}
                                            onDragOver={dragProps.onDragOver}
                                            onDrop={dragProps.onDrop}
                                            onDragEnd={dragProps.onDragEnd}
                                            onTouchStart={dragProps.onTouchStart}
                                            onTouchMove={dragProps.onTouchMove}
                                            onTouchEnd={dragProps.onTouchEnd}
                                            onMouseDown={(e) => {
                                                if (isCustomizing) e.stopPropagation();
                                            }}
                                            className={`
                        group px-3 py-2 sm:px-4 sm:py-2.5 whitespace-nowrap border-b
                        text-[9px] sm:text-[10px] font-semibold uppercase tracking-wider
                        ${col.minWidth}
                        ${isDark ? "border-white/[0.06]" : "border-gray-200"}
                        ${col.align === "right" ? "text-right" : col.align === "center" ? "text-center" : "text-left"}
                        ${dragProps.className}
                      `}
                                        >
                                            <span
                                                className={`inline-flex items-center gap-1 sm:gap-1.5 ${isCustomizing ? "pointer-events-none" : ""
                                                    } ${col.align === "right"
                                                        ? "flex-row-reverse"
                                                        : col.align === "center"
                                                            ? "justify-center w-full"
                                                            : ""
                                                    }`}
                                            >
                                                {/* Drag Handle Indicator */}
                                                {isCustomizing && (
                                                    <span className="mr-1 opacity-50 hover:opacity-100 transition-opacity">
                                                        <FaGripVertical />
                                                    </span>
                                                )}

                                                {/* Label */}
                                                <span>{col.label}</span>

                                                {/* Sort indicator */}
                                                {!isCustomizing && sortable && dir && <SortIcon dir={dir} />}

                                                {/* Filter/sort icon button */}
                                                {!isCustomizing && filterable && (
                                                    <button
                                                        type="button"
                                                        aria-label={`Filter ${col.label}`}
                                                        aria-haspopup="dialog"
                                                        aria-expanded={isOpen}
                                                        title={`Filter / sort ${col.label}`}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            if (isOpen) {
                                                                setOpenFilter(null);
                                                            } else {
                                                                setOpenFilter({
                                                                    colKey: col.key,
                                                                    anchor: e.currentTarget,
                                                                });
                                                            }
                                                        }}
                                                        className={`
                              relative inline-flex items-center justify-center
                              w-[18px] h-[18px] rounded-[5px]
                              transition-all duration-150
                              cursor-pointer
                              focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#d946a8]
                              ${isOpen
                                                                ? isDark
                                                                    ? "bg-[#9E217B]/30 text-[#e879c4]"
                                                                    : "bg-[#9E217B]/20 text-[#7A1A5F]"
                                                                : hasColFilter
                                                                    ? isDark
                                                                        ? "bg-[#9E217B]/20 text-[#d946a8]"
                                                                        : "bg-[#9E217B]/15 text-[#7A1A5F]"
                                                                    : isDark
                                                                        ? "text-gray-400 hover:bg-white/[0.08] hover:text-gray-200"
                                                                        : "text-gray-700 hover:bg-gray-200/70 hover:text-gray-900"
                                                            }
                            `}
                                                    >
                                                        <FaFilter className="text-[7px] cursor-pointer" />

                                                        {/* Active filter dot */}
                                                        {hasColFilter && (
                                                            <span
                                                                className="absolute -top-[3px] -right-[3px] w-[6px] h-[6px] rounded-full bg-[#9E217B]"
                                                                aria-label="Filter active"
                                                            />
                                                        )}
                                                    </button>
                                                )}
                                            </span>
                                        </th>
                                    );
                                })}
                            </tr>
                        </thead>

                        <tbody>
                            {isLoading ? (
                                <SkeletonRows rows={8} cols={colSpan} isDark={isDark} />
                            ) : pageRows.length === 0 ? (
                                <tr>
                                    <td colSpan={colSpan}>
                                        <EmptyState onReset={clearFilters} hasFilters={hasFilters} isDark={isDark} />
                                    </td>
                                </tr>
                            ) : (
                                pageRows.map((lead, rowIdx) => {
                                    const id = Number(lead.id);
                                    const isDuplicate = duplicateIds.has(id);
                                    const isSelected = selectedIds.has(id);

                                    // srNoById, not allLeads.find(). The find was a
                                    // linear scan of every lead, run once per
                                    // duplicate per rendered row — O(rows × dups ×
                                    // leads). Harmless at 200 leads, quadratic at
                                    // 10,000. The Map is built once per render below.
                                    const dupOthers = isDuplicate
                                        ? (dupGroupByLeadId.get(id) || [])
                                            .filter((x) => x !== id)
                                            .map((x) => `#${srNoById.get(x) || x}`)
                                        : [];

                                    const rowTitle = isDuplicate
                                        ? `Duplicate phone — also on Lead ${dupOthers.join(", ")}`
                                        : undefined;

                                    const isReturned =
                                        String(lead.status || "").toUpperCase() === "RETURNED" ||
                                        lead.lead_classification === "RETURNING_LEAD";

                                    const zebra =
                                        isReturned
                                            ? "" // green tint applied via style below
                                            : rowIdx % 2 === 1
                                                ? isDark
                                                    ? "bg-white/[0.015]"
                                                    : "bg-gray-50/50"
                                                : "";

                                    return (
                                        <EnquiryTableRow
                                            key={lead.id}
                                            lead={lead}
                                            rowTitle={rowTitle}
                                            isReturned={isReturned}
                                            isSelected={isSelected}
                                            isDuplicate={isDuplicate}
                                            isDark={isDark}
                                            zebraClass={zebra}
                                            selectMode={selectMode}
                                            toggleSelectOne={toggleSelectOne}
                                            onNavigateToSales={onNavigateToSales}
                                            colSpan={colSpan}
                                        >
                                            {/* Sr. No. cell */}
                                            <td className={`px-3 py-2 sm:px-4 sm:py-2.5 whitespace-nowrap border-b text-[11px] sm:text-xs font-semibold ${isDark ? "border-white/[0.04] text-slate-500" : "border-gray-100 text-slate-400"} ${isDuplicate ? "relative before:absolute before:left-0 before:top-0 before:bottom-0 before:w-[3px] before:bg-amber-500" : ""}`}>
                                                {(page - 1) * rowsPerPage + rowIdx + 1}
                                            </td>
                                            {visibleColumns.map((col) => (
                                                <td
                                                    key={col.key}
                                                    className={`
                            px-3 py-2 sm:px-4 sm:py-2.5 whitespace-nowrap border-b text-[12px] sm:text-[13px]
                            ${isDark ? "border-white/[0.04]" : "border-gray-100"}
                            ${col.align === "right" ? "text-right" : col.align === "center" ? "text-center" : "text-left"}
                          `}
                                                >
                                                    {col.render(lead, ctx)}
                                                </td>
                                            ))}
                                        </EnquiryTableRow>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </DraggableTableContainer>

                {/* ═══ Pagination ═══ */}
                {!isLoading && sortedLeads.length > 0 && (
                    <Pagination
                        page={page}
                        rowsPerPage={rowsPerPage}
                        total={sortedLeads.length}
                        onPageChange={setPage}
                        onRowsPerPageChange={setRowsPerPage}
                        isDark={isDark}
                    />
                )}
            </div>

            {/* ═══ Column filter dropdown portal ═══
                Rendered outside the table card so it is never clipped by
                overflow:hidden on the DraggableTableContainer. */}
            {openFilter && (
                <ColumnFilterDropdown
                    columnLabel={
                        COLUMNS.find((c) => c.key === openFilter.colKey)?.label ?? openFilter.colKey
                    }
                    options={columnOptions.get(openFilter.colKey) ?? []}
                    applied={columnFilters.get(openFilter.colKey) ?? new Set()}
                    sortDir={sortKey === openFilter.colKey ? sortDir : null}
                    onApply={(next) => {
                        setColumnFilters((prev) => {
                            const m = new Map(prev);
                            if (next.size === 0) m.delete(openFilter.colKey);
                            else m.set(openFilter.colKey, next);
                            return m;
                        });
                    }}
                    onSort={(dir) => {
                        const col = COLUMNS.find((c) => c.key === openFilter.colKey);
                        if (!col?.sortValue) return;
                        applySort(openFilter.colKey, dir);
                    }}
                    onClose={() => setOpenFilter(null)}
                    isDark={isDark}
                    anchorEl={openFilter.anchor}
                />
            )}
        </div>
    );
}