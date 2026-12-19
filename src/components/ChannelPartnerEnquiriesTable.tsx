"use client";
// ChannelPartnerEnquiriesTable.tsx — the single CP-enquiry table for all three panels.
//
//   Receptionist  "Channel Partner Enquiries"    — all rows, view only
//   Sourcing Mgr  "Assigned Channel Partners"    — own rows only (forced server-side)
//   Admin         "Channel Partner Management"   — all rows, filter + reassign
//
// Deliberately one component rather than three copies: the column set is 20 wide and
// would drift immediately. Panels differ only by the `canReassign` / `showFilter`
// props and the heading — the row scoping is NOT done here, it is forced in
// /api/cp-enquiries, so a Sourcing Manager never receives another manager's rows in
// the first place.
//
// Column naming note: the spec's flat list mixed partner-owned and client-owned
// fields under bare labels ("Phone Number", "City", "Email"). Since both
// walkin_enquiries and channel_partners now carry city/pin_code/phone/email, every
// header here is prefixed CP / Client so a row can never be misread.
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { FaSearch, FaTimes, FaUserTie, FaExchangeAlt, FaHandshake, FaEllipsisV, FaTrash, FaPen, FaSlidersH, FaUndo } from "react-icons/fa";
import SearchableSelect, { SelectOption } from "./SearchableSelect";
import ColumnFilterDropdown, { FilterableColumnHeader, useColumnFilters, type FilterableColumn } from "@/components/ColumnFilterDropdown";
import { useTablePreferences, SR_NO_KEY, type TableColumnDef } from "@/hooks/useTablePreferences";
import { AdjustColumnsPopover } from "@/components/AdjustColumnsPanel";
import { normalizeRole } from "@/lib/cpRbac";
import { useCpResource, invalidateCpCache } from "@/lib/hooks/useCpResource";
import { CpTableSkeletonRows, CpHeaderSkeleton } from "./cp/CpSkeletons";
import LeadInteractionTimeline from "./interactions/LeadInteractionTimeline";
import { usePresenceRefresh } from "@/hooks/usePresenceRefresh";
import ChannelPartnerFormModal, { ChannelPartner } from "./ChannelPartnerFormModal";

interface Props {
  user: { name: string; role: string; _id?: string };
  isDark: boolean;
  t: any;
  title?: string;
  subtitle?: string;
  /**
   * Prepend a positional "Sr. No." column (1, 2, 3 …).
   *
   * Distinct from "Lead No.", which is the lead's own permanent number: this one
   * counts the rows currently on screen, so it renumbers from 1 when the list is
   * searched or filtered. Off by default — the Receptionist and Admin panels
   * already carry twenty columns and scroll horizontally.
   */
  showSerial?: boolean;
  /** When set, appended as `?view=…` to the /api/cp-enquiries request.
   *  Use `"cp_standalone"` for pure CP records (no lead join). */
  apiView?: string;
  /** When true, hide lead-specific columns (Lead No., Client Name, etc.)
   *  and show only Channel Partner record fields. */
  standalone?: boolean;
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



/** Partner-master value first, falling back to what reception typed on the enquiry.
 *  A CP enquiry whose cp_name never resolved to a partner row still shows a name. */
const cpField = (row: any, masterKey: string, enquiryKey?: string) =>
  row[masterKey] || (enquiryKey ? row[enquiryKey] : null) || null;

const employeeCode = (id: any, username?: any) =>
  username || (id ? `#${id}` : null);

/**
 * An enquiry row as /api/cp-enquiries returns it, and the host page's theme
 * token bag. Both are untyped bags in this file already — the aliases exist so
 * the new prop signatures below name what they take instead of repeating `any`
 * eight more times.
 */
/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
type EnquiryRowData = Record<string, any>;
type ThemeTokens = Props["t"];

/** Stable empty arrays — a `[]` literal would be a new identity every render. */
const NO_ROWS: EnquiryRowData[] = [];

/**
 * Roughly how wide each column's content usually is, in px, used only to size
 * the loading bars. Keeping them near the real values is what stops the columns
 * resizing under the operator when the rows arrive.
 */
const COLUMN_BAR_WIDTHS: Record<string, number> = {
  "Lead No.": 28, "Sr. No.": 44, Created: 78, "CP Name": 104, "CP Company": 112,
  "CP Phone": 84, "Office Address": 150, "Primary Contact": 96, GST: 108, RERA: 96,
  "CP City": 62, "CP Pin": 48, "Client Name": 104, "Client Phone": 84, "Alt Phone": 84,
  "Client Email": 128, "Preferred Location": 108, Budget: 70, Requirement: 96,
  "Registered By": 96, "Sourcing Manager": 96, "Sales Manager": 96, "Expiry Timeline": 80, Status: 62,
  "Deal Stage": 78,
};

const requirementOf = (r: EnquiryRowData) => {
  const parts = [r.configuration, r.purpose]
    .map(v => (v && v !== "N/A" && v !== "Pending" ? String(v) : null))
    .filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
};

// ── Column filter schema ─────────────────────────────────────────────────────
// Maps each visible column label to a stable key and optional type hint used by
// the shared ColumnFilterDropdown. "Sr. No." and the blank reassign column are
// excluded — they are positional / action columns with no meaningful filter.

const FILTERABLE_COLS_FULL: TableColumnDef[] = [
  { key: "lead_no", label: "Lead No.", mandatory: true },
  { key: "created_at", label: "Created", type: "date" },
  { key: "cp_name", label: "CP Name", mandatory: true },
  { key: "cp_company", label: "CP Company" },
  { key: "cp_phone", label: "CP Phone" },
  { key: "office_address", label: "Office Address" },
  { key: "primary_contact", label: "Primary Contact" },
  { key: "gst", label: "GST" },
  { key: "rera", label: "RERA" },
  { key: "cp_city", label: "CP City" },
  { key: "cp_pin", label: "CP Pin" },
  { key: "client_name", label: "Client Name" },
  { key: "client_phone", label: "Client Phone" },
  { key: "alt_phone", label: "Alt Phone" },
  { key: "client_email", label: "Client Email" },
  { key: "preferred_location", label: "Preferred Location" },
  { key: "budget", label: "Budget" },
  { key: "requirement", label: "Requirement" },
  { key: "registered_by", label: "Registered By" },
  { key: "sourcing_manager", label: "Sourcing Manager" },
  { key: "sales_manager", label: "Sales Manager" },
  // "status" here is the lead's deal stage (Fresh → … → Booked), not the CP's
  // own active/inactive state — see getDisplayValue's standalone branch.
  { key: "status", label: "Status" },
];

const FILTERABLE_COLS_STANDALONE: TableColumnDef[] = [
  { key: "created_at", label: "Created", type: "date" },
  { key: "cp_name", label: "CP Name", mandatory: true },
  { key: "cp_company", label: "CP Company" },
  { key: "cp_phone", label: "CP Phone" },
  { key: "office_address", label: "Office Address" },
  { key: "primary_contact", label: "Primary Contact" },
  { key: "gst", label: "GST" },
  { key: "rera", label: "RERA" },
  { key: "cp_city", label: "CP City" },
  { key: "cp_pin", label: "CP Pin" },
  { key: "expiry_timeline", label: "Expiry Timeline" },
  { key: "registered_by", label: "Registered By" },
  { key: "sourcing_manager", label: "Sourcing Manager" },
  { key: "sales_manager", label: "Sales Manager" },
  { key: "status", label: "Status" },
];

/** `periodDays` is the org's configured expiry window, default 60 while it loads. */
function getCpExpiryInfo(r: EnquiryRowData, periodDays = 60) {
  const baseline = r.last_lead_at || r.assigned_sourcing_manager_at || r.created_at;
  if (!baseline) return { daysLeft: periodDays, color: "green" as const, label: `${periodDays}d left` };
  const ms = Date.now() - new Date(baseline).getTime();
  const daysSince = Math.floor(ms / 86_400_000);
  const daysLeft = Math.max(0, periodDays - daysSince);
  const status = r.cp_status || r.status;
  if (status === "expired") return { daysLeft: 0, color: "gray" as const, label: "Expired" };
  if (daysLeft > 30) return { daysLeft, color: "green" as const, label: `${daysLeft}d left` };
  if (daysLeft > 10) return { daysLeft, color: "orange" as const, label: `${daysLeft}d left` };
  return { daysLeft, color: "red" as const, label: `${daysLeft}d left` };
}

// 6 stages: Fresh → Contacted → Site Visit → Negotiation → Sales → Booked.
// Mirrors STAGE_STYLES in Enquiryoverviewsection.tsx so a lead's stage reads
// the same color here as it does on the main leads table.
const DEAL_STAGE_STYLES: Record<string, { dark: string; light: string }> = {
  Fresh: { dark: "bg-white/[0.05] text-gray-400 border-white/15", light: "bg-gray-50 text-gray-500 border-gray-200" },
  Contacted: { dark: "bg-blue-500/10 text-blue-300 border-blue-500/30", light: "bg-blue-50 text-blue-700 border-blue-200" },
  "Site Visit": { dark: "bg-orange-500/10 text-orange-300 border-orange-500/30", light: "bg-orange-50 text-orange-700 border-orange-200" },
  Negotiation: { dark: "bg-amber-500/10 text-amber-300 border-amber-500/30", light: "bg-amber-50 text-amber-700 border-amber-200" },
  Sales: { dark: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30", light: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  Booked: { dark: "bg-violet-500/10 text-violet-300 border-violet-500/30", light: "bg-violet-50 text-violet-700 border-violet-200" },
};

/** Map a row + column key to the display string shown in the filter dropdown.
 *  `standalone` distinguishes the pure-CP-registry table (where "status" means
 *  the partner's own active/inactive/expired state) from the lead-linked table
 *  (where "status" means the lead's current deal stage). */
const getDisplayValue = (row: EnquiryRowData, colKey: string, standalone = false, cpExpiryDays = 60): string => {
  switch (colKey) {
    case "lead_no": return row.sr_no || row.id ? `#${String(row.sr_no || row.id).padStart(3, "0")}` : "";
    case "created_at": return fmtDate(row.created_at) || "";
    case "cp_name": return cpField(row, "partner_name", "cp_name") || "";
    case "cp_company": return cpField(row, "partner_company", "cp_company") || "";
    case "cp_phone": return cpField(row, "partner_phone", "cp_phone") || "";
    case "office_address": return row.office_address || "";
    case "primary_contact": return row.owner_contact_person || "";
    case "gst": return row.gst_number || "";
    case "rera": return row.rera_registration_no || "";
    case "cp_city": return row.partner_city || "";
    case "cp_pin": return row.partner_pin_code || "";
    case "client_name": return row.client_name || "";
    case "client_phone": return row.client_phone || "";
    case "alt_phone": return row.alt_phone || "";
    case "client_email": return row.email && row.email !== "N/A" ? row.email : "";
    case "preferred_location": return row.preferred_location || "";
    case "budget": return row.budget && row.budget !== "Pending" ? row.budget : "";
    case "requirement": return requirementOf(row) || "";
    case "registered_by": return row.registered_by_name || "";
    case "sourcing_manager": return row.sourcing_manager_name || "";
    case "sales_manager": return row.sales_manager_name || "";
    case "expiry_timeline": return getCpExpiryInfo(row, cpExpiryDays).label;
    case "status": {
      if (!standalone) {
        // Lead-linked table: this is the lead's deal stage, not the CP's own
        // status. A CP row with no matching enquiry (w.id null) has no stage.
        return row.id ? (row.current_deal_stage || "Fresh") : "";
      }
      const rawSt = (row.cp_status || row.status || "active").toLowerCase();
      if (rawSt !== "active") return "Inactive";
      const ei = getCpExpiryInfo(row, cpExpiryDays);
      return ei.daysLeft <= 0 ? "Inactive" : "Active";
    }
    default: return "";
  }
};

/**
 * One enquiry row.
 *
 * Split out and memoised because the panel's own state changes constantly for
 * reasons that have nothing to do with any row: the search box, the "saved"
 * notice, the detail drawer, the reassign dialog. Each of those used to
 * re-render all 210 rows and their ~4,400 cells. `row` identities come straight
 * from the fetched array, so they only change when the data actually does.
 */
const EnquiryRow = React.memo(function EnquiryRow({
  row: r, rowIdx, isDark, t, canReassign, standalone, onOpen, onReassign,
  showActions, isMenuOpen, onMenuToggle, onAction,
  orderedVisibleCols, getSrNo, cpExpiryDays = 60,
}: {
  row: EnquiryRowData;
  /** 0-based index of this row in the visible list. */
  rowIdx: number;
  isDark: boolean;
  t: ThemeTokens;
  canReassign: boolean;
  /** When true, hide lead-specific cells. */
  standalone: boolean;
  onOpen: (row: EnquiryRowData) => void;
  onReassign: (row: EnquiryRowData) => void;
  /** Show kebab action column (Admin + standalone). */
  showActions?: boolean;
  /** Whether this row's kebab menu is currently open. */
  isMenuOpen?: boolean;
  /** Toggle the kebab menu for this row. */
  onMenuToggle?: (row: EnquiryRowData, e: React.MouseEvent) => void;
  /** Fire an action from the kebab menu. */
  onAction?: (row: EnquiryRowData, action: "reassign" | "delete" | "edit" | "reactivate") => void;
  /** Ordered visible columns from useTablePreferences. */
  orderedVisibleCols: TableColumnDef[];
  /** The org's configured CP expiry window (organization_settings.cp_expiry_days). */
  cpExpiryDays?: number;
  /** Sr. No. value helper from useTablePreferences. */
  getSrNo: (rowIndex: number) => number;
}) {
  const cell = `px-3 py-3 whitespace-nowrap ${t.textMuted}`;
  return (
    <tr onClick={() => onOpen(r)}
      className={`text-xs cursor-pointer transition-colors ${t.tableRow} ${isDark ? "border-b border-white/5 hover:bg-white/5" : "border-b border-black/5 hover:bg-black/5"}`}>
      {orderedVisibleCols.map(col => {
        if (col.key === SR_NO_KEY) {
          return <td key={col.key} className={`px-3 py-3 whitespace-nowrap ${t.textMuted}`}>{getSrNo(rowIdx)}</td>;
        }
        switch (col.key) {
          case "lead_no":
            return (
              <td key={col.key} className={`px-3 py-3 font-semibold whitespace-nowrap ${t.text}`}>
                {r.sr_no || r.id ? `#${String(r.sr_no || r.id).padStart(3, "0")}` : dash(t)}
              </td>
            );
          case "created_at":
            return <td key={col.key} className={cell}>{fmtDate(r.created_at) || dash(t)}</td>;
          case "cp_name":
            return (
              <td key={col.key} className={`px-3 py-3 font-medium whitespace-nowrap ${t.text}`}>
                {cpField(r, "partner_name", "cp_name") || dash(t)}
              </td>
            );
          case "cp_company":
            return <td key={col.key} className={cell}>{cpField(r, "partner_company", "cp_company") || dash(t)}</td>;
          case "cp_phone":
            return <td key={col.key} className={cell}>{cpField(r, "partner_phone", "cp_phone") || dash(t)}</td>;
          case "office_address":
            return (
              <td key={col.key} className={`px-3 py-3 ${t.textMuted}`}>
                {r.office_address
                  ? <span className="block max-w-[180px] truncate" title={r.office_address}>{r.office_address}</span>
                  : dash(t)}
              </td>
            );
          case "primary_contact":
            return <td key={col.key} className={cell}>{r.owner_contact_person || dash(t)}</td>;
          case "gst":
            return <td key={col.key} className={cell}>{r.gst_number || dash(t)}</td>;
          case "rera":
            return <td key={col.key} className={cell}>{r.rera_registration_no || dash(t)}</td>;
          case "cp_city":
            return <td key={col.key} className={cell}>{r.partner_city || dash(t)}</td>;
          case "cp_pin":
            return <td key={col.key} className={cell}>{r.partner_pin_code || dash(t)}</td>;
          case "client_name":
            return <td key={col.key} className={`px-3 py-3 font-medium whitespace-nowrap ${t.text}`}>{r.client_name || dash(t)}</td>;
          case "client_phone":
            return <td key={col.key} className={cell}>{r.client_phone || dash(t)}</td>;
          case "alt_phone":
            return <td key={col.key} className={cell}>{r.alt_phone || dash(t)}</td>;
          case "client_email":
            return <td key={col.key} className={cell}>{r.email && r.email !== "N/A" ? r.email : dash(t)}</td>;
          case "preferred_location":
            return <td key={col.key} className={cell}>{r.preferred_location || dash(t)}</td>;
          case "budget":
            return <td key={col.key} className={cell}>{r.budget && r.budget !== "Pending" ? r.budget : dash(t)}</td>;
          case "requirement":
            return <td key={col.key} className={cell}>{requirementOf(r) || dash(t)}</td>;
          case "registered_by":
            return <td key={col.key} className={cell}>{r.registered_by_name || dash(t)}</td>;
          case "sourcing_manager":
            return (
              <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                {r.sourcing_manager_name ? (
                  <span className={`font-medium ${t.text}`}>{r.sourcing_manager_name}</span>
                ) : (
                  <span className="px-2.5 py-1 rounded-full text-[10px] font-semibold bg-amber-500/10 text-amber-500">
                    Unassigned
                  </span>
                )}
              </td>
            );
          case "sales_manager":
            return (
              <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                {r.sales_manager_name ? (
                  <span className={`font-medium ${t.text}`}>{r.sales_manager_name}</span>
                ) : (
                  <span className={`text-[10px] ${t.textFaint}`}>Not Assigned</span>
                )}
              </td>
            );
          case "expiry_timeline": {
            const ei = getCpExpiryInfo(r, cpExpiryDays);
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
          case "status": {
            if (!standalone) {
              // Lead-linked table: show the lead's current deal stage, not the
              // CP's own active/inactive state. A CP-only row (no matching
              // enquiry) has nothing to show here.
              if (!r.id) return <td key={col.key} className={cell}>{dash(t)}</td>;
              const stage = r.current_deal_stage || "Fresh";
              const style = DEAL_STAGE_STYLES[stage] ?? DEAL_STAGE_STYLES.Fresh;
              return (
                <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                  <span className={`px-2.5 py-1 rounded-full text-[10px] font-semibold border ${isDark ? style.dark : style.light}`}>
                    {stage}
                  </span>
                </td>
              );
            }
            const stRaw = (r.cp_status || r.status || "active").toLowerCase();
            const stExpiry = getCpExpiryInfo(r, cpExpiryDays);
            const isActive = stRaw === "active" && stExpiry.daysLeft > 0;
            const stCls = isActive
              ? isDark ? "bg-emerald-500/20 text-emerald-400 border-emerald-500/30" : "bg-emerald-500/10 text-emerald-700 border-emerald-500/20"
              : isDark ? "bg-gray-500/20 text-gray-400 border-gray-500/30" : "bg-gray-500/10 text-gray-600 border-gray-500/20";
            return (
              <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                <span className={`px-2.5 py-1 rounded-full text-[10px] font-semibold border ${stCls}`}>
                  {isActive ? "Active" : "Inactive"}
                </span>
              </td>
            );
          }
          default:
            return <td key={col.key} className={cell}>{dash(t)}</td>;
        }
      })}
      {canReassign && !standalone && (
        <td className="px-3 py-3 text-right whitespace-nowrap">
          {/* CP-only rows (no walkin_enquiry id) have no enquiry to reassign. */}
          {r.id ? (
            <button
              onClick={e => { e.stopPropagation(); onReassign(r); }}
              className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer whitespace-nowrap transition-colors ${r.effective_sourcing_manager_id
                ? isDark ? "text-white hover:bg-white/10" : "text-black hover:bg-black/5"
                : t.btnPrimary
                }`}
            >
              <FaExchangeAlt className="inline text-[9px] mr-1" />
              {r.effective_sourcing_manager_id ? "Reassign" : "Assign"}
            </button>
          ) : (
            <span className={`text-[10px] ${t.textFaint}`}>CP only</span>
          )}
        </td>
      )}
      {showActions && (
        <td className="px-2 py-3 whitespace-nowrap" onClick={e => e.stopPropagation()}>
          <div className="relative inline-block">
            <button
              onClick={e => { e.stopPropagation(); onMenuToggle?.(r, e); }}
              className={`p-1.5 rounded-lg cursor-pointer transition-colors ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} ${t.textMuted}`}
              title="Actions"
            >
              <FaEllipsisV className="text-[11px]" />
            </button>
            {isMenuOpen && (
              <div
                className={`absolute right-0 top-full mt-1 z-50 rounded-xl shadow-xl border py-1 w-[136px] ${isDark ? "bg-[#2C2C2E] border-white/10" : "bg-white border-black/10"}`}
                onClick={e => e.stopPropagation()}
              >
                <button
                  onClick={() => onAction?.(r, "reassign")}
                  className={`block w-full text-left px-3.5 py-2 text-[11px] cursor-pointer transition-colors ${isDark ? "hover:bg-white/10 text-white" : "hover:bg-black/5 text-black"}`}
                >
                  <FaExchangeAlt className="inline text-[9px] mr-2 opacity-60" />Reassign
                </button>
                <button
                  onClick={() => onAction?.(r, "delete")}
                  className="block w-full text-left px-3.5 py-2 text-[11px] cursor-pointer transition-colors text-red-500 hover:bg-red-500/10"
                >
                  <FaTrash className="inline text-[9px] mr-2 opacity-60" />Delete
                </button>
                <button
                  onClick={() => onAction?.(r, "edit")}
                  className={`block w-full text-left px-3.5 py-2 text-[11px] cursor-pointer transition-colors ${isDark ? "hover:bg-white/10 text-white" : "hover:bg-black/5 text-black"}`}
                >
                  <FaPen className="inline text-[9px] mr-2 opacity-60" />Edit
                </button>
                {(r.cp_status === "expired" || r.status === "expired") && (
                  <button
                    onClick={() => onAction?.(r, "reactivate")}
                    className="block w-full text-left px-3.5 py-2 text-[11px] cursor-pointer transition-colors text-emerald-500 hover:bg-emerald-500/10"
                  >
                    <FaUndo className="inline text-[9px] mr-2 opacity-60" />Reactivate
                  </button>
                )}
              </div>
            )}
          </div>
        </td>
      )}
    </tr>
  );
});

function ChannelPartnerEnquiriesTable({
  user, isDark, t, title, subtitle, showSerial = false, apiView, standalone = false,
}: Props) {
  const role = normalizeRole(user?.role);
  const isAdmin = role === "admin";
  // Reassignment is Admin-only: reception assigns once at creation and cannot change
  // it afterwards, and a Sourcing Manager cannot move work off their own desk.
  // Filtering by Sourcing Manager, unlike reassigning, is read-only and safe for
  // Receptionist too — they can already see every row, filtering just narrows it.
  const canReassign = isAdmin;
  const showFilter = isAdmin || role === "receptionist";
  const showActions = standalone && isAdmin;

  const [search, setSearch] = useState("");
  const [smFilter, setSmFilter] = useState("");

  // ── Column-level Excel-style filter / sort ──────────────────────────────
  const {
    colFilters, colSort, openFilterCol, setOpenFilterCol,
    applyFilter, applySort, clearAllFilters, filterRows, sortRows,
  } = useColumnFilters();
  const filterableCols = useMemo(
    () => standalone ? FILTERABLE_COLS_STANDALONE : FILTERABLE_COLS_FULL,
    [standalone],
  );

  /* ── Column preferences (order, visibility, drag-and-drop) ── */
  const {
    orderedVisibleCols, allOrderedCols, hiddenCols, mandatoryKeys,
    isCustomizing, setIsCustomizing,
    getThDragProps, toggleColumnVisibility, moveColumn, resetToDefaults, getSrNo,
  } = useTablePreferences({ tableId: standalone ? "cp_enquiries_standalone" : "cp_enquiries", columns: filterableCols });
  const [adjustOpen, setAdjustOpen] = useState(false);
  const adjustBtnRef = useRef<HTMLButtonElement>(null);
  const visibleCols = useMemo(
    () => showSerial ? orderedVisibleCols : orderedVisibleCols.filter(c => c.key !== SR_NO_KEY),
    [orderedVisibleCols, showSerial],
  );
  // Header drag-and-drop is only live while the Adjust popover is open.
  useEffect(() => { setIsCustomizing(adjustOpen); }, [adjustOpen, setIsCustomizing]);

  /** Total column count including special trailing columns (reassign / action). */
  const totalColSpan = useMemo(() => {
    let n = visibleCols.length;
    if (canReassign && !standalone) n += 1; // reassign column
    if (showActions) n += 1; // kebab action column
    return n;
  }, [visibleCols.length, canReassign, standalone, showActions]);

  const [detail, setDetail] = useState<any>(null);
  const [assignmentHistory, setAssignmentHistory] = useState<any[]>([]);
  const [assignmentHistoryLoading, setAssignmentHistoryLoading] = useState(false);
  const [reassignTarget, setReassignTarget] = useState<any>(null);
  const [reassignTo, setReassignTo] = useState("");
  const [reassignBusy, setReassignBusy] = useState(false);
  const [reassignError, setReassignError] = useState<string | null>(null);
  // "lead" = this enquiry only (walkin_enquiries.sourcing_manager_id);
  // "cp"   = the linked Channel Partner (channel_partners.assigned_sourcing_manager_id),
  //          which moves every lead of that partner that has no enquiry-level override.
  const [reassignScope, setReassignScope] = useState<"lead" | "cp">("lead");
  const [notice, setNotice] = useState<string | null>(null);

  // ── Admin-only kebab actions (standalone "Active CP Info" only) ──

  const [activeMenuId, setActiveMenuId] = useState<number | null>(null);
  // Delete
  const [deleteTarget, setDeleteTarget] = useState<EnquiryRowData | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Edit
  const [editTarget, setEditTarget] = useState<EnquiryRowData | null>(null);
  const [editModalOpen, setEditModalOpen] = useState(false);
  // CP-level reassignment (to Sales Manager / Site Head)
  const [reassignCpTarget, setReassignCpTarget] = useState<EnquiryRowData | null>(null);
  const [reassignCpTo, setReassignCpTo] = useState("");
  const [reassignCpBusy, setReassignCpBusy] = useState(false);
  const [reassignCpError, setReassignCpError] = useState<string | null>(null);

  // Fetch assignable users for CP reassignment (Sales Managers + Site Heads)
  const { data: salesMgrList } = useCpResource<EnquiryRowData[]>(
    showActions ? "/api/users/sales-manager" : null,
    { initial: NO_ROWS }
  );
  const { data: siteHeadList } = useCpResource<EnquiryRowData[]>(
    showActions ? "/api/users/site-head" : null,
    { initial: NO_ROWS }
  );

  // Close kebab menu on outside click
  useEffect(() => {
    if (activeMenuId === null) return;
    const close = () => setActiveMenuId(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [activeMenuId]);

  // The same URL the panel has always requested — the query string is built
  // identically, so the server sees no change. What is different is that the
  // answer is remembered: leaving CP Management and coming back now paints the
  // previous rows on the first frame and revalidates behind them, instead of
  // dropping to a "Loading" row for another full round trip.
  const rowsUrl = useMemo(() => {
    const p = new URLSearchParams();
    if (apiView) p.set("view", apiView);
    if (showFilter && smFilter) p.set("sourcing_manager_id", smFilter);
    return `/api/cp-enquiries?${p.toString()}`;
  }, [showFilter, smFilter, apiView]);

  const {
    data: rows, loading, error: rowsError, refetch: refetchRows,
  } = useCpResource<EnquiryRowData[]>(rowsUrl, { initial: NO_ROWS });

  // Only the roles that can filter or reassign need the manager list.
  const { data: managers, refetch: refetchManagers } = useCpResource<EnquiryRowData[]>(
    showFilter || canReassign ? "/api/users/sourcing-manager" : null,
    { initial: NO_ROWS }
  );

  // The org's configured expiry window (default 60 while this loads).
  const { data: expirySettings } = useCpResource<{ days: number }>("/api/settings/cp-expiry-period", {
    initial: { days: 60 },
  });
  const cpExpiryDays = expirySettings.days;

  // Re-fetch the manager list when employee session state changes so the
  // ONLINE / OFFLINE badge in the reassignment dropdown stays current.
  const onPresenceChange = useCallback(() => {
    invalidateCpCache("/api/users/sourcing-manager");
    refetchManagers();
  }, [refetchManagers]);
  usePresenceRefresh(onPresenceChange, showFilter || canReassign);

  // Reassigning changes who owns a row, so every cached CP list is stale after
  // one — including the other filters' lists and the partner registry, which
  // shows the same ownership.
  const fetchRows = useCallback(() => {
    invalidateCpCache("/api/cp-enquiries");
    invalidateCpCache("/api/channel-partners");
    refetchRows();
  }, [refetchRows]);

  const cpAssignOptions: SelectOption[] = useMemo(
    () => [
      ...managers.map((m: any) => ({
        value: String(m.id),
        label: m.name,
        sublabel: `Sourcing Manager · ID ${m.id}${m.username ? ` · ${m.username}` : ""}`,
        keywords: `sourcing manager ${m.username || ""} ${m.phone || ""} ${m.email || ""}`,
        status: ((m as any).presence === "ONLINE" ? "online" : "offline") as "online" | "offline",
      })),
      ...salesMgrList.map((m: any) => ({
        value: String(m.id),
        label: m.name,
        sublabel: `Sales Manager · ID ${m.id}${m.username ? ` · ${m.username}` : ""}`,
        keywords: `sales manager ${m.username || ""} ${m.phone || ""} ${m.email || ""}`,
        status: ((m as any).presence === "ONLINE" ? "online" : "offline") as "online" | "offline",
      })),
      ...siteHeadList.map((m: any) => ({
        value: String(m.id),
        label: m.name,
        sublabel: `Site Head · ID ${m.id}${m.username ? ` · ${m.username}` : ""}`,
        keywords: `site head ${m.username || ""} ${m.phone || ""} ${m.email || ""}`,
        status: ((m as any).presence === "ONLINE" ? "online" : "offline") as "online" | "offline",
      })),
    ],
    [managers, salesMgrList, siteHeadList]
  );

  const managerOptions: SelectOption[] = useMemo(
    () => managers.map(m => ({
      value: String(m.id),
      label: m.name,
      sublabel: `ID ${m.id}${m.username ? ` · ${m.username}` : ""}${m.phone ? ` · ${m.phone}` : ""}`,
      keywords: `${m.username || ""} ${m.phone || ""} ${m.email || ""}`,
      status: ((m as any).presence === "ONLINE" ? "online" : "offline") as "online" | "offline",
    })),
    [managers]
  );
  const counts = useMemo(() => {
    let closing = 0;
    let active = 0;
    let lost = 0;
    for (const r of rows) {
      const isClosing = r.status === "Closing" || r.status === "Closed" || !!r.closingDate;
      const isLost = !!r.is_lost_lead;
      if (isLost) lost++;
      else if (isClosing) closing++;
      else active++;
    }
    return { closing, active, lost, total: rows.length };
  }, [rows]);
  // Client-side search: the CP subset is a small slice of total leads, so filtering
  // in place beats a round trip per keystroke.
  //
  // Deferred, though: at 210 rows × 21 columns a keystroke re-filtered the list
  // and re-rendered ~4,400 cells synchronously before the character appeared in
  // the box. React now paints the input immediately and re-filters at a lower
  // priority, so typing stays responsive and the caret never lags.
  const deferredSearch = useDeferredValue(search);
  const visible = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    if (!q) return rows;
    const digits = q.replace(/\D/g, "");
    return rows.filter(r =>
      [
        r.id, r.sr_no, r.client_name, r.partner_name, r.cp_name,
        r.partner_company, r.cp_company, r.owner_contact_person,
        r.gst_number, r.rera_registration_no, r.preferred_location,
        r.registered_by_name, r.sourcing_manager_name, r.sales_manager_name,
        r.status, r.current_deal_stage, r.budget, r.configuration,
      ].some(v => String(v ?? "").toLowerCase().includes(q)) ||
      (digits.length >= 3 && [r.client_phone, r.alt_phone, r.partner_phone, r.cp_phone]
        .some(v => String(v ?? "").replace(/\D/g, "").includes(digits)))
    );
  }, [rows, deferredSearch]);

  // Bound to this table's mode so every caller below agrees on what "status"
  // means — the CP's own state (standalone) or the lead's deal stage (not).
  const getDisplayValueBound = useCallback(
    (row: EnquiryRowData, colKey: string) => getDisplayValue(row, colKey, standalone, cpExpiryDays),
    [standalone, cpExpiryDays]
  );

  // Apply column filters, then column sort, after the existing search filter.
  const finalVisible = useMemo(() => {
    let result = filterRows(visible, getDisplayValueBound);
    result = sortRows(result, getDisplayValueBound);
    return result;
  }, [visible, filterRows, sortRows, getDisplayValueBound]);

  // Pre-compute display-value rows for the dropdown's unique-value extraction.
  // The dropdown expects `Record<string, unknown>[]` keyed by `column.key`.
  const displayRows = useMemo(() => {
    return visible.map(row => {
      const out: Record<string, unknown> = {};
      for (const col of filterableCols) {
        const v = getDisplayValueBound(row, col.key);
        out[col.key] = v === "" ? null : v;
      }
      return out;
    });
  }, [visible, filterableCols, getDisplayValueBound]);

  const hasAnyColFilter = useMemo(
    () => Object.values(colFilters).some(v => v !== null && v !== undefined),
    [colFilters],
  );

  const flash = (msg: string) => { setNotice(msg); setTimeout(() => setNotice(null), 5000); };

  const submitReassign = async () => {
    if (!reassignTarget) return;
    setReassignBusy(true);
    setReassignError(null);
    try {
      const target = reassignTo === "" ? null : Number(reassignTo);
      const res = reassignScope === "cp"
        ? await fetch(`/api/channel-partners/${reassignTarget.channel_partner_id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ assigned_sourcing_manager_id: target }),
        })
        : await fetch(`/api/cp-enquiries/${reassignTarget.id}/assign`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourcing_manager_id: target }),
        });
      const json = await res.json();
      if (!res.ok || !json.success) { setReassignError(json.message || "Reassign failed."); return; }
      setReassignTarget(null);
      flash(json.message || (reassignScope === "cp" ? "Channel partner reassigned." : "Enquiry reassigned."));
      fetchRows();
    } catch (e: any) {
      setReassignError(e.message || "Network error.");
    } finally {
      setReassignBusy(false);
    }
  };

  // ── Kebab action handlers (Admin + standalone only) ──────────────────────
  const onMenuToggle = useCallback((row: EnquiryRowData, e: React.MouseEvent) => {
    e.stopPropagation();
    setActiveMenuId(prev => prev === row.channel_partner_id ? null : row.channel_partner_id);
  }, []);

  const onKebabAction = useCallback(async (row: EnquiryRowData, action: "reassign" | "delete" | "edit" | "reactivate") => {
    setActiveMenuId(null);
    if (action === "reassign") {
      setReassignCpError(null);
      setReassignCpTo(row.assigned_sourcing_manager_id ? String(row.assigned_sourcing_manager_id) : "");
      setReassignCpTarget(row);
    } else if (action === "delete") {
      setDeleteError(null);
      setDeleteTarget(row);
    } else if (action === "edit") {
      setEditTarget(row);
      setEditModalOpen(true);
    } else if (action === "reactivate") {
      try {
        const cpId = row.channel_partner_id || row.id;
        const res = await fetch(`/api/channel-partners/${cpId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "active" }),
        });
        const json = await res.json();
        if (res.ok && json.success) {
          setNotice(`${row.partner_name || row.name || "CP"} reactivated.`);
          setTimeout(() => setNotice(null), 5000);
          invalidateCpCache("/api/cp-enquiries");
          refetchRows();
        } else {
          setNotice(`Reactivation failed: ${json.message || "Unknown error"}`);
          setTimeout(() => setNotice(null), 5000);
        }
      } catch (err: any) {
        setNotice(`Reactivation failed: ${err?.message || "Network error"}`);
        setTimeout(() => setNotice(null), 5000);
      }
    }
  }, [refetchRows]);

  /** Map the standalone API row shape to ChannelPartner for the edit modal. */
  const rowToCp = useCallback((row: EnquiryRowData): ChannelPartner => ({
    id: row.channel_partner_id,
    name: row.partner_name || "",
    company_name: row.partner_company || null,
    rera_registration_no: row.rera_registration_no || null,
    pan_number: row.pan_number || null,
    phone: row.partner_phone || null,
    email: row.partner_email || null,
    office_address: row.office_address || null,
    pin_code: row.partner_pin_code || null,
    city: row.partner_city || null,
    owner_contact_person: row.owner_contact_person || null,
    gst_number: row.gst_number || null,
    bank_account_details: row.bank_account_details || null,
    default_commission_rate: row.default_commission_rate ?? null,
    status: row.cp_status || "active",
    assigned_sourcing_manager_id: row.assigned_sourcing_manager_id || null,
    created_at: row.created_at || null,
    created_by: row.created_by || null,
  }), []);

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/channel-partners/${deleteTarget.channel_partner_id}`, { method: "DELETE" });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setDeleteError(json.message || "Delete failed.");
        return;
      }
      setDeleteTarget(null);
      flash(json.message || "Channel partner deleted.");
      fetchRows();
    } catch (e: any) {
      setDeleteError(e.message || "Network error.");
    } finally {
      setDeleteBusy(false);
    }
  };

  const handleReassignCp = async () => {
    if (!reassignCpTarget) return;
    setReassignCpBusy(true);
    setReassignCpError(null);
    try {
      const res = await fetch(`/api/channel-partners/${reassignCpTarget.channel_partner_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          assigned_sourcing_manager_id: reassignCpTo === "" ? null : Number(reassignCpTo),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setReassignCpError(json.message || "Reassignment failed.");
        return;
      }
      setReassignCpTarget(null);
      flash(json.message || "Channel partner reassigned.");
      fetchRows();
    } catch (e: any) {
      setReassignCpError(e.message || "Network error.");
    } finally {
      setReassignCpBusy(false);
    }
  };

  const skeletonWidths = useMemo(
    () => visibleCols.map(c => COLUMN_BAR_WIDTHS[typeof c.label === "string" ? c.label : c.key] ?? 64),
    [visibleCols]
  );

  // APPLE UI: Softer rounded inputs with translucent fills
  const inputCls = `rounded-xl px-3 py-2 text-xs outline-none transition-all ${isDark
    ? "bg-[#1C1C1E] text-white placeholder-gray-500 focus:bg-[#2C2C2E] border border-white/5"
    : "bg-black/5 text-black placeholder-gray-500 focus:bg-black/10 border border-black/5"
    }`;

  // Stable identities, so EnquiryRow's memo actually holds. Passed down instead
  // of an inline arrow per row, which would be a new function on every render
  // and defeat the memo for all 210 rows at once.
  const openDetail = useCallback((r: EnquiryRowData) => setDetail(r), []);

  // What a "Whole Channel Partner" reassignment will actually do to this
  // partner's leads, from the rows already loaded: leads without a manager of
  // their own follow the partner; leads with one keep it.
  const cpImpact = useMemo(() => {
    const cpId = reassignTarget?.channel_partner_id;
    if (!cpId) return null;
    const mine = rows.filter((r: any) => r.channel_partner_id === cpId);
    const keep = mine.filter((r: any) => r.sourcing_manager_id != null).length;
    return { total: mine.length, follow: mine.length - keep, keep };
  }, [rows, reassignTarget]);
  const openReassign = useCallback((r: EnquiryRowData) => {
    setReassignError(null);
    // Pre-filled with the effective owner, so reassigning a lead that inherited
    // its manager starts from who actually holds it.
    setReassignTo(r.effective_sourcing_manager_id ? String(r.effective_sourcing_manager_id) : "");
    setReassignScope("lead");
    setReassignTarget(r);
  }, []);
  const [detailTab, setDetailTab] = useState("details");
  const showActivity = !standalone && Number(detail?.id) > 0;
  const activeTab = showActivity ? detailTab : "details";

  // Every newly opened enquiry starts on Details
  useEffect(() => { setDetailTab("details"); }, [detail?.id]);
  return (
    <div className="flex flex-col h-full overflow-hidden p-3 sm:p-4 gap-4 p-0 sm:p-0 font-sans antialiased">
      {/* ── Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 mb-3 px-2 pt-2">
        <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
          <FaHandshake className="h-4 w-4 sm:h-5 sm:w-5" />
          <div>
            <h2 className="text-base font-geist sm:text-sm font-bold">
              {title || "Channel Partner Enquiries"}
            </h2>
            {subtitle && <p className={`text-[10px] sm:text-[11px] ${t.textFaint}`}>{subtitle}</p>}
          </div>
          {/* Counts are meaningless until the rows are in. Showing "(0) · 0
            Closing · 0 Active" and then correcting it a third of a second
            later reads as data changing, so the chips hold their size and
            wait instead. */}
          {loading ? (
            <CpHeaderSkeleton isDark={isDark} chips={3} />
          ) : (
            <>
              <span className={`text-[10px] sm:text-xs ${t.textFaint}`}>({rows.length})</span>

              <span className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-full text-[9px] sm:text-[10px] font-semibold tracking-wide ${isDark ? "bg-amber-500/20 text-amber-400" : "bg-amber-500/10 text-amber-700"}`}>
                {counts.closing} Closing
              </span>

              <span className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-full text-[9px] sm:text-[10px] font-semibold tracking-wide ${isDark ? "bg-emerald-500/20 text-emerald-400" : "bg-emerald-500/10 text-emerald-700"}`}>
                {counts.active} Active
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 w-full sm:w-auto">
          {showFilter && (
            <select value={smFilter} onChange={e => setSmFilter(e.target.value)}
              className={`${inputCls} cursor-pointer flex-1 sm:flex-none text-[10px] sm:text-xs py-1.5 sm:py-2`}>
              <option value="">All Sourcing Managers</option>
              <option value="unassigned">Unassigned</option>
              {managers.map(m => <option key={m.id} value={String(m.id)}>{m.name}</option>)}
            </select>
          )}
          <div className="relative flex-1 sm:flex-none">
            <FaSearch className={`absolute left-2.5 top-1/2 -translate-y-1/2 text-[10px] ${t.textFaint}`} />
            <input type="text" value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search CP, client, phone…" className={`${inputCls} pl-8 w-full sm:w-56 text-[10px] sm:text-xs py-1.5 sm:py-2`} />
          </div>
          <button
            ref={adjustBtnRef}
            onClick={() => setAdjustOpen(!adjustOpen)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer transition-colors ${adjustOpen
              ? isDark ? "bg-white/15 text-white" : "bg-black/10 text-black"
              : isDark
                ? "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-white"
                : "bg-black/5 text-slate-500 hover:bg-black/10 hover:text-black"
              }`}
            title="Adjust columns"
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
          />
        </div>
      </div>

      {notice && (
        <div className={`mx-2 mb-3 rounded-2xl px-4 py-3 text-[11px] transition-all ${isDark ? "bg-emerald-500/10 border border-emerald-500/25 text-emerald-400"
          : "bg-emerald-50 border border-emerald-200/50 text-emerald-700"}`}>
          {notice}
        </div>
      )}

      {/* Read-only roles are told so explicitly, rather than just finding no buttons. */}
      {!canReassign && (
        <div className={`mx-2 mb-3 rounded-2xl px-4 py-3 text-[11px] transition-all ${isDark ? "bg-white/5 border border-white/5 text-[#888899]"
          : "bg-black/5 border border-transparent text-slate-600"}`}>
          {role === "sourcing manager"
            ? "Showing only the channel partners assigned to you. View only — contact an Admin to change an assignment."
            : role === "sales manager"
              ? "Showing Channel Partners assigned to you, along with any client leads they have brought in."
              : "View only. The assigned Sourcing Manager is set at enquiry creation and can only be changed by an Admin."}
        </div>
      )}

      {/* ── Table ── */}
      <div className={`flex-1 overflow-auto mx-2 rounded-3xl ${t.card}`}>
        <table className="w-full text-left border-collapse">
          {/* APPLE UI: Frosted glass sticky header — with Excel-style column filters */}
          <thead className={`sticky top-0 z-10 backdrop-blur-xl ${isDark ? "bg-[#000000]/70 border-b border-white/10" : "bg-white/70 border-b border-black/5"}`}>
            <tr className={`text-[10px] uppercase tracking-wider ${t.textMuted}`}>
              {orderedVisibleCols.map(col => {
                const thCls = `px-3 py-3 whitespace-nowrap font-semibold shadow-sm ${isDark
                  ? "bg-[#1C1C1E] text-white border-b border-white/10"
                  : "bg-[#F8F9FA] text-gray-900 border-b border-black/5"
                  }`;

                // Sr. No. — plain header, no filter, no drag
                if (col.key === SR_NO_KEY) {
                  return <th key={col.key} className={thCls}>{col.label}</th>;
                }

                const dragProps = getThDragProps(col.key);

                // Filterable column — use the shared FilterableColumnHeader
                return (
                  <FilterableColumnHeader
                    key={col.key}
                    column={col}
                    isFiltered={!!colFilters[col.key]}
                    colSort={colSort}
                    isOpen={openFilterCol === col.key}
                    onToggle={() => setOpenFilterCol(prev => prev === col.key ? null : col.key)}
                    isDark={isDark}
                    className={`whitespace-nowrap font-semibold shadow-sm ${dragProps.className} ${isDark
                      ? "bg-[#1C1C1E] border-white/10"
                      : "bg-[#F8F9FA] border-black/5"
                      }`}
                    {...(dragProps.draggable ? {
                      draggable: dragProps.draggable,
                      "data-colkey": dragProps["data-colkey"],
                      onDragStart: dragProps.onDragStart,
                      onDragOver: dragProps.onDragOver,
                      onDrop: dragProps.onDrop,
                      onDragEnd: dragProps.onDragEnd,
                      onTouchStart: dragProps.onTouchStart,
                      onTouchMove: dragProps.onTouchMove,
                      onTouchEnd: dragProps.onTouchEnd,
                    } : {})}
                  >
                    {openFilterCol === col.key && (
                      <ColumnFilterDropdown
                        column={col}
                        data={displayRows}
                        activeFilter={colFilters[col.key] ?? null}
                        activeSort={colSort?.key === col.key ? colSort : null}
                        onApply={vals => applyFilter(col.key, vals)}
                        onSort={dir => applySort(col.key, dir)}
                        onClose={() => setOpenFilterCol(null)}
                        isDark={isDark}
                      />
                    )}
                  </FilterableColumnHeader>
                );
              })}
              {/* Special trailing columns outside the customization system */}
              {canReassign && !standalone && (
                <th className={`px-3 py-3 whitespace-nowrap font-semibold shadow-sm ${isDark
                  ? "bg-[#1C1C1E] text-white border-b border-white/10"
                  : "bg-[#F8F9FA] text-gray-900 border-b border-black/5"
                  }`}></th>
              )}
              {showActions && (
                <th className={`px-3 py-3 whitespace-nowrap font-semibold shadow-sm ${isDark
                  ? "bg-[#1C1C1E] text-white border-b border-white/10"
                  : "bg-[#F8F9FA] text-gray-900 border-b border-black/5"
                  }`}>Action</th>
              )}
            </tr>
            {/* Clear-all pill: only visible when at least one column filter is active */}
            {(hasAnyColFilter || colSort) && (
              <tr>
                <td
                  colSpan={totalColSpan}
                  className={`px-3 py-1.5 text-[10px] ${isDark ? "bg-[#1C1C1E] border-b border-white/10" : "bg-[#F8F9FA] border-b border-black/5"}`}
                >
                  <button
                    onClick={clearAllFilters}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold transition-colors ${isDark ? "bg-white/10 text-white hover:bg-white/20" : "bg-black/5 text-black hover:bg-black/10"
                      }`}
                  >
                    <FaTimes className="w-2 h-2" /> Clear all column filters
                  </button>
                  <span className={`ml-2 ${isDark ? "text-gray-500" : "text-gray-400"}`}>
                    {finalVisible.length} of {visible.length} rows
                  </span>
                </td>
              </tr>
            )}
          </thead>
          <tbody>
            {/* Loading, empty and failed are three different answers and each
                gets its own. The skeleton is only for the first — and only when
                there is nothing cached to show, which is what `loading` means
                here (see useCpResource). */}
            {loading && (
              <CpTableSkeletonRows
                isDark={isDark}
                columns={totalColSpan}
                rows={10}
                widths={skeletonWidths}
              />
            )}

            {!loading && rows.length === 0 && rowsError && (
              <tr>
                <td colSpan={totalColSpan} className="px-4 py-16 text-center">
                  <FaTimes className="mx-auto mb-3 text-2xl text-red-500" />
                  <p className={`text-sm font-semibold tracking-tight mb-1 ${t.text}`}>
                    Could not load Channel Partner enquiries
                  </p>
                  <p className={`text-xs mb-4 ${t.textMuted}`}>{rowsError}</p>
                  <button
                    onClick={fetchRows}
                    className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer ${t.btnPrimary}`}
                  >
                    Try again
                  </button>
                </td>
              </tr>
            )}

            {!loading && !(rows.length === 0 && rowsError) && finalVisible.length === 0 && (
              <tr>
                <td colSpan={totalColSpan} className="px-4 py-16 text-center">
                  <FaUserTie className={`mx-auto mb-3 text-2xl ${t.textFaint}`} />
                  <p className={`text-sm font-semibold tracking-tight mb-1 ${t.text}`}>
                    {hasAnyColFilter ? 'No rows match the active column filters'
                      : search ? 'No enquiries match your search'
                        : role === 'sourcing manager' ? 'Nothing assigned to you yet'
                          : role === 'sales manager' ? 'No Channel Partners assigned to you yet'
                            : smFilter ? 'No enquiries for this filter'
                              : 'No Channel Partner enquiries yet'}
                  </p>
                  <p className={`text-xs ${t.textMuted}`}>
                    {hasAnyColFilter ? 'Try loosening a column filter, or click "Clear all column filters" above.'
                      : search ? 'Try a different name, phone or GST.'
                        : role === 'sourcing manager'
                          ? 'An enquiry appears here when it is routed to you, or when it comes from a Channel Partner assigned to you. If a partner of yours has brought leads but nothing shows, ask an Admin to confirm the partner is assigned to you.'
                          : role === 'sales manager'
                            ? 'Channel Partners assigned to you will appear here, along with any client leads they bring in. Ask an Admin to assign a CP to you.'
                            : smFilter && smFilter !== 'unassigned'
                              ? 'This manager has no enquiries — neither routed to them directly, nor from a Channel Partner assigned to them. An Admin assigns partners in Channel Partner Management.'
                              : 'They appear here when a Receptionist logs an enquiry with source “Channel Partner”.'}
                  </p>
                </td>
              </tr>
            )}

            {!loading && finalVisible.map((r, i) => (
              <EnquiryRow
                key={standalone ? `cp-${r.channel_partner_id}` : (r.id ?? `cp-${r.channel_partner_id}-${i}`)}
                row={r}
                rowIdx={i}
                isDark={isDark}
                t={t}
                canReassign={canReassign}
                standalone={standalone}
                onOpen={openDetail}
                onReassign={openReassign}
                showActions={showActions}
                isMenuOpen={activeMenuId === r.channel_partner_id}
                onMenuToggle={onMenuToggle}
                onAction={onKebabAction}
                orderedVisibleCols={orderedVisibleCols}
                getSrNo={getSrNo}
                cpExpiryDays={cpExpiryDays}
              />
            ))}
          </tbody>
        </table>
      </div>

      {/* ── Detail drawer: full context incl. Assignment Details (Part 6) ── */}
      <AnimatePresence>
        {detail && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[120] flex items-center justify-center bg-black/40 backdrop-blur-md p-4"
            onClick={() => setDetail(null)}
          >
            <motion.div
              initial={{ scale: 0.96, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: 12 }}
              onClick={e => e.stopPropagation()}
              className={`w-full max-w-3xl max-h-[88vh] overflow-y-auto custom-scrollbar rounded-[2rem] p-6 shadow-2xl ${isDark ? "bg-[#1C1C1E]/85 border-white/10 backdrop-blur-3xl" : "bg-white/85 border-black/5 backdrop-blur-3xl"
                }`}
            >
              <div className="flex items-start justify-between mb-5">
                <div>
                  <h2 className={`text-lg font-bold tracking-tight ${t.text}`}>
                    {standalone
                      ? cpField(detail, "partner_name", "cp_name") || "Channel Partner"
                      : detail.sr_no || detail.id
                        ? `Enquiry #${String(detail.sr_no || detail.id).padStart(3, "0")} — ${detail.client_name || "No client yet"}`
                        : cpField(detail, "partner_name", "cp_name") || "Channel Partner"}
                  </h2>
                  <p className={`text-[11px] mt-0.5 ${t.textMuted}`}>
                    {standalone
                      ? `CP registered · ${fmtDate(detail.created_at, true) || "—"}`
                      : detail.sr_no || detail.id
                        ? `Channel Partner enquiry · created ${fmtDate(detail.created_at, true) || "—"}`
                        : `CP registered · ${fmtDate(detail.created_at, true) || "—"} · no client lead yet`}
                  </p>
                </div>
                <button onClick={() => setDetail(null)} className={`p-1.5 rounded-full cursor-pointer transition-colors ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} ${t.textMuted}`}>
                  <FaTimes />
                </button>
              </div>

              {showActivity && (
                <div className={`flex gap-1 p-1 mb-5 rounded-full w-fit ${isDark ? "bg-white/5" : "bg-black/5"}`}>
                  {[
                    ["details", "Details"],
                    ["activity", "Enquiry Activity"],
                  ].map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setDetailTab(key)}
                      className={`px-4 py-1.5 rounded-full text-xs font-semibold cursor-pointer transition-colors ${activeTab === key
                        ? "bg-[#9E217B] text-white"
                        : `${t.textMuted} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`
                        }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}

              {activeTab === "details" && [
                {
                  heading: "Assignment Details",
                  highlight: true,
                  fields: [
                    ["Assigned Sourcing Manager", detail.sourcing_manager_name],
                    ["Employee ID", detail.effective_sourcing_manager_id ? `#${detail.effective_sourcing_manager_id}` : null],
                    ["Username", detail.sourcing_manager_username],
                    ["Phone Number", detail.sourcing_manager_phone],
                    ["Email", detail.sourcing_manager_email],
                    // An inherited assignment has no enquiry-level date or actor —
                    // the partner's are the ones that apply, and saying which is
                    // which explains why reassigning the partner moves this lead.
                    [
                      "Assigned Via",
                      detail.sourcing_manager_name
                        ? (detail.sourcing_manager_inherited
                          ? "Channel Partner ownership"
                          : "Set on this enquiry")
                        : null,
                    ],
                    [
                      "Assigned Date",
                      fmtDate(detail.sourcing_manager_inherited
                        ? detail.partner_assigned_at
                        : detail.sourcing_manager_assigned_at, true),
                    ],
                    [
                      "Assigned By",
                      detail.sourcing_manager_inherited
                        ? detail.partner_assigned_by
                        : detail.sourcing_manager_assigned_by,
                    ],
                  ],
                },
                {
                  heading: "Sales Manager",
                  highlight: true,
                  fields: [
                    ["Assigned Sales Manager", detail.sales_manager_name],
                    ["Employee ID", detail.assigned_sales_manager_id ? `#${detail.assigned_sales_manager_id}` : null],
                    ["Username", detail.sales_manager_username],
                    ["Phone Number", detail.sales_manager_phone],
                    ["Email", detail.sales_manager_email],
                    ["Assigned Date", fmtDate(detail.assigned_sales_manager_at, true)],
                    ["Assigned By", detail.assigned_sales_manager_by],
                  ],
                },
                {
                  heading: "Channel Partner Information",
                  fields: [
                    ["CP Name", cpField(detail, "partner_name", "cp_name")],
                    ["Company Name", cpField(detail, "partner_company", "cp_company")],
                    ["Phone Number", cpField(detail, "partner_phone", "cp_phone")],
                    ["Primary Contact", detail.owner_contact_person],
                    ["GST Number", detail.gst_number],
                    ["RERA Number", detail.rera_registration_no],
                    ["Office Address", detail.office_address],
                    ["CP City", detail.partner_city],
                    ["CP Pin Code", detail.partner_pin_code],
                    ["Registered By", detail.registered_by_name],
                    ...(standalone ? (() => {
                      const ei = getCpExpiryInfo(detail, cpExpiryDays);
                      const isAct = (detail.cp_status || "active").toLowerCase() === "active" && ei.daysLeft > 0;
                      const baseline = detail.last_lead_at || detail.assigned_sourcing_manager_at || detail.created_at;
                      const expiredAt = baseline ? new Date(new Date(baseline).getTime() + cpExpiryDays * 86_400_000) : null;
                      return [
                        ["Status", isAct ? "Active" : "Inactive"],
                        ["Expiry Timeline", ei.label],
                        ...(detail.last_lead_at ? [["Last Lead At", fmtDate(detail.last_lead_at, true)]] : []),
                        ...(!isAct && expiredAt ? [["Inactive Since", fmtDate(expiredAt.toISOString(), true)]] : []),
                        ...(isAct ? [["Active Since", fmtDate(detail.assigned_sourcing_manager_at || detail.created_at, true)]] : []),
                      ];
                    })() : []),
                  ],
                },
                {
                  heading: "Client Information",
                  fields: [
                    ["Client Name", detail.client_name],
                    ["Client Phone", detail.client_phone],
                    ["Alternate Phone", detail.alt_phone],
                    ["Email", detail.email !== "N/A" ? detail.email : null],
                    ["Residential Address", detail.address !== "N/A" ? detail.address : null],
                    ["Client City", detail.client_city],
                    ["Client Pin Code", detail.client_pin_code],
                    ["Occupation", detail.occupation !== "N/A" ? detail.occupation : null],
                    ["Organization", detail.organization !== "N/A" ? detail.organization : null],
                  ],
                },
                {
                  heading: "Property Requirement",
                  fields: [
                    ["Preferred Location", detail.preferred_location],
                    ["Budget", detail.budget !== "Pending" ? detail.budget : null],
                    ["Configuration", detail.configuration !== "N/A" ? detail.configuration : null],
                    ["Purpose", detail.purpose !== "N/A" ? detail.purpose : null],
                    ["Loan Planned", detail.loan_planned !== "Pending" ? detail.loan_planned : null],
                    ["Current Status", detail.status],
                    ["Deal Stage", detail.current_deal_stage || "Fresh"],
                    ["Assigned To (Sales)", detail.assigned_to],
                    ["Logged By", detail.assigned_receptionist],
                  ],
                },
              ].filter(section => !standalone || !["Client Information", "Property Requirement"].includes(section.heading)).map(section => (
                <div
                  key={section.heading}
                  className={`mb-5 rounded-2xl p-4 transition-colors ${section.highlight
                    ? isDark ? "bg-[#9E217B]/20 border border-[#9E217B]/30" : "bg-[#9E217B]/10 border border-[#9E217B]/20"
                    : isDark ? "bg-white/5 border border-white/5" : "bg-black/5 border border-transparent"
                    }`}
                >
                  <p className={`crm-eyebrow mb-3 ${section.highlight ? t.accentText : t.textMuted}`}>
                    {section.heading}
                  </p>
                  {/* Read-only throughout — no role edits an enquiry from this drawer. */}
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
                    {section.fields.map(([label, value]) => (
                      <div key={String(label)}>
                        <p className={`text-[10px] font-medium mb-0.5 ${t.textFaint}`}>{label}</p>
                        <p className={`text-xs font-semibold break-words ${t.text}`}>
                          {value ? String(value) : <span className={t.textFaint}>N/A</span>}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {/* This enquiry's own history: follow-ups, CP Feedback, reports. Scoped to the one
                  lead; read and reply only (no composer here). Renders nothing while the
                  unified timeline is switched off, so the drawer is unchanged in that case. */}
              {/* Follow-ups, CP Feedback and reports for this lead. Read and reply only. */}
              {activeTab === "activity" && (
                <LeadInteractionTimeline
                  key={String(detail.id)}
                  leadId={Number(detail.id)}
                  currentUser={user}
                  isDark={isDark}
                  composer="none"
                  heightClass="h-[60vh]"
                  frame={{ title: "Follow-ups & Feedback" }}
                />
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Reassign (Admin only) ── */}
      <AnimatePresence>
        {reassignTarget && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[130] flex items-center justify-center bg-black/40 backdrop-blur-md p-4"
            onClick={() => !reassignBusy && setReassignTarget(null)}
          >
            <motion.div
              initial={{ scale: 0.96, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: 12 }}
              onClick={e => e.stopPropagation()}
              className={`w-full max-w-md rounded-[2rem] p-6 shadow-2xl ${isDark ? "bg-[#1C1C1E]/85 border-white/10 backdrop-blur-3xl" : "bg-white/85 border-black/5 backdrop-blur-3xl"
                }`}
            >
              <div className="flex items-start justify-between mb-4">
                <h3 className={`text-base font-bold tracking-tight ${t.text}`}>Assign Sourcing Manager</h3>
                <button onClick={() => !reassignBusy && setReassignTarget(null)} className={`p-1.5 rounded-full cursor-pointer transition-colors ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} ${t.textMuted}`}>
                  <FaTimes />
                </button>
              </div>

              <p className={`text-xs mb-4 leading-relaxed ${t.textMuted}`}>
                Enquiry #{String(reassignTarget.sr_no || reassignTarget.id).padStart(3, "0")} ·{" "}
                <span className={`font-semibold ${t.text}`}>
                  {cpField(reassignTarget, "partner_name", "cp_name") || "Unnamed partner"}
                </span>
                {reassignTarget.sourcing_manager_name && ` · currently ${reassignTarget.sourcing_manager_name}`}
              </p>

              <div className={`mb-4 grid grid-cols-2 gap-1 p-1 rounded-xl ${isDark ? "bg-white/5" : "bg-black/5"}`} role="tablist" aria-label="Reassign scope">
                {([
                  ["lead", "This lead only"],
                  ["cp", "Whole Channel Partner"],
                ] as const).map(([scope, label]) => {
                  const disabled = scope === "cp" && !reassignTarget.channel_partner_id;
                  const on = reassignScope === scope;
                  return (
                    <button key={scope} role="tab" aria-selected={on} disabled={disabled}
                      title={disabled ? "This enquiry is not linked to a Channel Partner record" : undefined}
                      onClick={() => {
                        setReassignScope(scope);
                        setReassignError(null);
                        const pre = scope === "cp"
                          ? reassignTarget.partner_sourcing_manager_id
                          : reassignTarget.effective_sourcing_manager_id;
                        setReassignTo(pre ? String(pre) : "");
                      }}
                      className={`px-3 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${disabled ? "opacity-40 cursor-not-allowed" : "cursor-pointer"} ${on
                        ? isDark ? "bg-[#2C2C2E] text-white shadow-sm" : "bg-white text-black shadow-sm"
                        : t.textMuted}`}>
                      {label}
                    </button>
                  );
                })}
              </div>

              <label className={`block text-[11px] uppercase tracking-wider mb-1.5 font-bold ${t.textMuted}`}>Sourcing Manager</label>
              <SearchableSelect
                value={reassignTo}
                onChange={setReassignTo}
                options={managerOptions}
                isDark={isDark}
                t={t}
                placeholder="Select a Sourcing Manager…"
                emptyMessage="No active Sourcing Managers — create one in Add Employee"
                ariaLabel="Sourcing Manager"
              />
              <button onClick={() => setReassignTo("")}
                className={`mt-2 text-[10px] underline cursor-pointer transition-opacity hover:opacity-70 ${t.textFaint}`}>
                Clear assignment instead
              </button>

              {/* Assigning an inherited lead pins it, which is a one-way change worth
                  stating: it stops following the partner from here on. */}
              {reassignScope === "cp" && (
                <div className={`mt-3 p-3 rounded-xl text-[10px] leading-relaxed ${isDark ? "bg-sky-500/10 text-sky-300" : "bg-sky-50 text-sky-700"}`}>
                  Changes the owner of{" "}
                  <span className="font-semibold">{cpField(reassignTarget, "partner_name", "cp_name") || "this partner"}</span>.
                  {cpImpact && (
                    <>
                      {" "}Of its {cpImpact.total} lead{cpImpact.total === 1 ? "" : "s"}{smFilter ? " in this view" : ""},{" "}
                      <span className="font-semibold">{cpImpact.follow} will move</span> to the new manager and{" "}
                      <span className="font-semibold">{cpImpact.keep} keep</span> the manager set on the lead itself.
                    </>
                  )}
                </div>
              )}

              {reassignScope === "lead" && reassignTarget.sourcing_manager_inherited && (
                <div className={`mt-3 p-3 rounded-xl text-[10px] leading-relaxed ${isDark ? "bg-amber-500/10 text-amber-400" : "bg-amber-50 text-amber-700"}`}>
                  This enquiry currently follows its Channel Partner&apos;s owner. Setting a
                  manager here pins it to this enquiry only — it will no longer move when the
                  partner is reassigned.
                </div>
              )}

              {reassignError && (
                <div className="mt-4 rounded-xl px-4 py-3 text-xs bg-red-500/10 border border-red-500/25 text-red-500">
                  {reassignError}
                </div>
              )}

              <div className="mt-6 flex items-center justify-end gap-3">
                <button onClick={() => setReassignTarget(null)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer transition-colors ${isDark ? "hover:bg-white/5 text-white" : "hover:bg-black/5 text-black"}`}>
                  Cancel
                </button>
                <button onClick={submitReassign} disabled={reassignBusy}
                  className={`px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer transition-opacity ${t.btnPrimary} ${reassignBusy ? "opacity-50 cursor-not-allowed" : "hover:opacity-90"}`}>
                  {reassignBusy ? "Saving…" : reassignTo === "" ? "Clear Assignment" : "Save Assignment"}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Admin kebab: Delete confirmation ── */}
      <AnimatePresence>
        {deleteTarget && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[140] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onClick={() => !deleteBusy && setDeleteTarget(null)}
          >
            <motion.div
              initial={{ scale: 0.96, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: 12 }}
              onClick={e => e.stopPropagation()}
              className={`w-full max-w-md rounded-2xl p-6 shadow-2xl ${isDark ? "bg-[#1C1C1E] border border-white/10" : "bg-white border border-black/5"}`}
            >
              <div className="flex items-start justify-between mb-4">
                <h3 className={`text-base font-bold ${t.text}`}>Delete channel partner?</h3>
                <button onClick={() => !deleteBusy && setDeleteTarget(null)} className={`p-1.5 rounded-lg cursor-pointer ${t.textMuted}`}>
                  <FaTimes />
                </button>
              </div>

              <p className={`text-xs mb-2 ${t.textMuted}`}>
                <span className={`font-bold ${t.text}`}>{cpField(deleteTarget, "partner_name", "cp_name")}</span>
                {cpField(deleteTarget, "partner_company", "cp_company") ? ` · ${cpField(deleteTarget, "partner_company", "cp_company")}` : ""}
              </p>
              <p className={`text-xs mb-4 ${t.textMuted}`}>
                This permanently removes the partner record. It is refused if any lead,
                booking or commission still references them.
              </p>

              {deleteError && (
                <div className="mb-4 rounded-lg px-3 py-2 text-xs bg-red-500/10 border border-red-500/30 text-red-500">
                  {deleteError}
                </div>
              )}

              <div className="flex items-center justify-end gap-3">
                <button
                  onClick={() => setDeleteTarget(null)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer ${t.textMuted}`}
                >
                  Cancel
                </button>
                {!deleteError && (
                  <button
                    onClick={handleDelete}
                    disabled={deleteBusy}
                    className={`px-5 py-2 rounded-xl text-xs font-bold cursor-pointer bg-red-600 hover:bg-red-700 text-white ${deleteBusy ? "opacity-50 cursor-not-allowed" : ""}`}
                  >
                    {deleteBusy ? "Deleting..." : "Delete"}
                  </button>
                )}
                {deleteError && (
                  <button
                    onClick={() => {
                      const row = deleteTarget;
                      setDeleteTarget(null);
                      setEditTarget(row);
                      setEditModalOpen(true);
                    }}
                    className={`px-5 py-2 rounded-xl text-xs font-bold cursor-pointer ${t.btnPrimary}`}
                  >
                    Mark Inactive Instead
                  </button>
                )}
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Admin kebab: CP Reassignment (Sales Manager / Site Head) ── */}
      <AnimatePresence>
        {reassignCpTarget && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[140] flex items-center justify-center bg-black/40 backdrop-blur-md p-4"
            onClick={() => !reassignCpBusy && setReassignCpTarget(null)}
          >
            <motion.div
              initial={{ scale: 0.96, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: 12 }}
              onClick={e => e.stopPropagation()}
              className={`w-full max-w-md rounded-[2rem] p-6 shadow-2xl ${isDark ? "bg-[#1C1C1E]/85 border-white/10 backdrop-blur-3xl" : "bg-white/85 border-black/5 backdrop-blur-3xl"}`}
            >
              <div className="flex items-start justify-between mb-4">
                <h3 className={`text-base font-bold tracking-tight ${t.text}`}>Reassign Channel Partner</h3>
                <button onClick={() => !reassignCpBusy && setReassignCpTarget(null)} className={`p-1.5 rounded-full cursor-pointer transition-colors ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} ${t.textMuted}`}>
                  <FaTimes />
                </button>
              </div>

              <p className={`text-xs mb-4 leading-relaxed ${t.textMuted}`}>
                <span className={`font-semibold ${t.text}`}>
                  {cpField(reassignCpTarget, "partner_name", "cp_name") || "Unnamed partner"}
                </span>
                {reassignCpTarget.sourcing_manager_name && ` · currently ${reassignCpTarget.sourcing_manager_name}`}
              </p>

              <label className={`block text-[11px] uppercase tracking-wider mb-1.5 font-bold ${t.textMuted}`}>
                Sales Manager / Site Head
              </label>
              <SearchableSelect
                value={reassignCpTo}
                onChange={setReassignCpTo}
                options={cpAssignOptions}
                isDark={isDark}
                t={t}
                placeholder="Select a Sales Manager or Site Head…"
                emptyMessage="No active Sales Managers or Site Heads found"
                ariaLabel="Reassign target"
              />
              <button onClick={() => setReassignCpTo("")}
                className={`mt-2 text-[10px] underline cursor-pointer transition-opacity hover:opacity-70 ${t.textFaint}`}>
                Clear assignment instead
              </button>

              {reassignCpError && (
                <div className="mt-4 rounded-xl px-4 py-3 text-xs bg-red-500/10 border border-red-500/25 text-red-500">
                  {reassignCpError}
                </div>
              )}

              <div className="mt-6 flex items-center justify-end gap-3">
                <button onClick={() => setReassignCpTarget(null)}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer transition-colors ${isDark ? "hover:bg-white/5 text-white" : "hover:bg-black/5 text-black"}`}>
                  Cancel
                </button>
                <button onClick={handleReassignCp} disabled={reassignCpBusy}
                  className={`px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer transition-opacity ${t.btnPrimary} ${reassignCpBusy ? "opacity-50 cursor-not-allowed" : "hover:opacity-90"}`}>
                  {reassignCpBusy ? "Saving…" : reassignCpTo === "" ? "Clear Assignment" : "Save Assignment"}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Admin kebab: Edit (reuses ChannelPartnerFormModal) ── */}
      {showActions && (
        <ChannelPartnerFormModal
          isOpen={editModalOpen}
          onClose={() => { setEditModalOpen(false); setEditTarget(null); }}
          onSaved={() => {
            setEditModalOpen(false);
            setEditTarget(null);
            flash("Channel partner updated.");
            fetchRows();
          }}
          partner={editTarget ? rowToCp(editTarget) : null}
          user={user}
          isDark={isDark}
          t={t}
          variant="full"
        />
      )}
    </div>
  );
}
/**
 * Memoised at the boundary.
 *
 * Both hosts re-render for reasons this table has no stake in — the admin
 * dashboard re-polls all leads every 30 s and re-renders on sidebar hover, and
 * the sourcing dashboard re-renders on every header interaction. With the
 * theme object now memoised in both, the props here are stable across those,
 * so the table sits still instead of rebuilding its whole body.
 */
export default React.memo(ChannelPartnerEnquiriesTable);
