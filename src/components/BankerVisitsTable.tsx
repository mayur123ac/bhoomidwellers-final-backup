"use client";

import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { FaSearch, FaTimes, FaUniversity, FaEllipsisV, FaTrash, FaSlidersH } from "react-icons/fa";
import { normalizeRole } from "@/lib/cpRbac";
import ColumnFilterDropdown, { useColumnFilters, FilterableColumnHeader, type FilterableColumn } from "@/components/ColumnFilterDropdown";
import { useTablePreferences, SR_NO_KEY, type TableColumnDef } from "@/hooks/useTablePreferences";
import { AdjustColumnsPopover } from "@/components/AdjustColumnsPanel";

interface Props {
  user: { name: string; role: string; _id?: string };
  isDark: boolean;
  t: any;
  title?: string;
  subtitle?: string;
}

type BankerVisitRow = Record<string, any>;

const fmtDate = (raw: any) => {
  if (!raw) return null;
  try {
    return new Date(raw).toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
};

const dash = (t: any) => <span className={t.textFaint}>&mdash;</span>;

const COLUMN_DEFS: TableColumnDef[] = [
  { key: "banker_name", label: "Banker Name", mandatory: true },
  { key: "contact_number", label: "Contact Number" },
  { key: "bank_name", label: "Bank Name" },
  { key: "branch_name", label: "Branch Name" },
  { key: "designation", label: "Designation" },
  { key: "reporting_manager", label: "Reporting Manager" },
  { key: "sales_manager_name", label: "Sales Manager" },
  { key: "attended_by_name", label: "Primary Contact" },
  { key: "created_at", label: "Date", type: "date" },
];

function BankerVisitsTable({ user, isDark, t, title, subtitle }: Props) {
  const role = normalizeRole(user?.role);
  const isAdmin = role === "admin";

  const [rows, setRows] = useState<BankerVisitRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  // ── Admin delete state ──
  const [activeMenuId, setActiveMenuId] = useState<number | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BankerVisitRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // ── Column filter/sort ──
  const {
    colFilters, colSort, openFilterCol, setOpenFilterCol,
    applyFilter, applySort, clearAllFilters, filterRows, sortRows,
  } = useColumnFilters();

  /* ── Column preferences (order, visibility, drag-and-drop) ── */
  const {
    orderedVisibleCols, allOrderedCols, hiddenCols, mandatoryKeys,
    isCustomizing, setIsCustomizing,
    getThDragProps, toggleColumnVisibility, moveColumn, resetToDefaults, getSrNo,
  } = useTablePreferences({ tableId: "banker_visits", columns: COLUMN_DEFS });
  const [adjustOpen, setAdjustOpen] = useState(false);
  const adjustBtnRef = useRef<HTMLButtonElement>(null);
  // Header drag-and-drop is only live while the Adjust popover is open.
  useEffect(() => { setIsCustomizing(adjustOpen); }, [adjustOpen, setIsCustomizing]);

  /** Total column count including the trailing Action column for admins. */
  const totalColSpan = useMemo(() => {
    let n = orderedVisibleCols.length;
    if (isAdmin) n += 1; // action column
    return n;
  }, [orderedVisibleCols.length, isAdmin]);

  const getDisplayValue = useCallback((row: BankerVisitRow, colKey: string): string => {
    if (colKey === "created_at") return fmtDate(row.created_at) || "";
    const v = row[colKey];
    return v == null ? "" : String(v);
  }, []);

  // Close kebab menu on outside click
  useEffect(() => {
    if (activeMenuId === null) return;
    const close = () => setActiveMenuId(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [activeMenuId]);

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 5000);
  };

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/banker-visits");
      const json = await res.json();
      if (!res.ok || !json.success) {
        setError(json.message || "Failed to load banker visits.");
        return;
      }
      setRows(json.data || []);
    } catch (err: any) {
      setError(err.message || "Network error.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/banker-visits/${deleteTarget.id}`, { method: "DELETE" });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setDeleteError(json.message || "Delete failed.");
        return;
      }
      setDeleteTarget(null);
      flash(json.message || "Banker visit deleted successfully.");
      fetchData();
    } catch (e: any) {
      setDeleteError(e.message || "Network error.");
    } finally {
      setDeleteBusy(false);
    }
  };

  const deferredSearch = useDeferredValue(search);
  const visible = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    let result = rows;
    if (q) {
      const digits = q.replace(/\D/g, "");
      result = result.filter(
        (r) =>
          [
            r.banker_name,
            r.bank_name,
            r.branch_name,
            r.designation,
            r.reporting_manager,
            r.sales_manager_name,
            r.attended_by_name,
          ].some((v) => String(v ?? "").toLowerCase().includes(q)) ||
          (digits.length >= 3 &&
            String(r.contact_number ?? "")
              .replace(/\D/g, "")
              .includes(digits))
      );
    }
    // Apply column filters + sort
    result = filterRows(result, getDisplayValue);
    result = sortRows(result, getDisplayValue);
    return result;
  }, [rows, deferredSearch, filterRows, sortRows, getDisplayValue]);

  /** Flat display-value map for the dropdown to extract unique values from */
  const colFilterData = useMemo(
    () => rows.map(r => Object.fromEntries(COLUMN_DEFS.map(c => [c.key, getDisplayValue(r, c.key)]))),
    [rows, getDisplayValue],
  );

  const inputCls = `rounded-xl px-3 py-2 text-xs outline-none transition-all ${isDark
    ? "bg-[#1C1C1E] text-white placeholder-gray-500 focus:bg-[#2C2C2E] border border-white/5"
    : "bg-black/5 text-black placeholder-gray-500 focus:bg-black/10 border border-black/5"
    }`;

  const cell = `px-3 py-3 whitespace-nowrap ${t.textMuted}`;

  return (
    <div className="flex flex-col gap-4 overflow-hidden p-0 sm:p-0 font-sans antialiased ">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 mb-3 px-2 pt-2">
        <div className="flex items-center gap-1.5 sm:gap-3 flex-wrap">
          <FaUniversity className={`hidden h-8 w-8 sm:inline-block ${t.accentText}`} />
          <div>
            <h2
              className={`text-base sm:text-xl font-black tracking-tight ${t.accentText}`}
            >
              {title || "Bankers Info"}
            </h2>
            {subtitle && (
              <p className={`text-[10px] sm:text-[11px] ${t.textFaint}`}>
                {subtitle}
              </p>
            )}
          </div>
          {!loading && (
            <span className={`text-[10px] sm:text-xs ${t.textFaint}`}>
              ({rows.length})
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 w-full sm:w-auto">
          <div className="relative flex-1 sm:flex-none">
            <FaSearch
              className={`absolute left-2.5 top-1/2 -translate-y-1/2 text-[10px] ${t.textFaint}`}
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search banker, bank, branch..."
              className={`${inputCls} pl-8 w-full sm:w-56 text-[10px] sm:text-xs py-1.5 sm:py-2`}
            />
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
        <div className={`mx-2 mb-3 rounded-2xl px-4 py-3 text-[11px] transition-all ${isDark
          ? "bg-emerald-500/10 border border-emerald-500/25 text-emerald-400"
          : "bg-emerald-50 border border-emerald-200/50 text-emerald-700"}`}>
          {notice}
        </div>
      )}

      {/* Table */}
      <div className={`flex-1 overflow-auto mx-2 rounded-3xl ${t.card}`}>
        <table className="w-full text-left border-collapse">
          <thead
            className={`sticky top-0 z-10 backdrop-blur-xl ${isDark
              ? "bg-[#000000]/70 border-b border-white/10"
              : "bg-white/70 border-b border-black/5"
              }`}
          >
            <tr
              className={`text-[10px] uppercase tracking-wider border-b border-gray-400 ${t.textMuted}`}
            >
              {orderedVisibleCols.map((col) => {
                if (col.key === SR_NO_KEY) {
                  return <th key={col.key} className="px-3 py-3 whitespace-nowrap font-semibold">Sr. No.</th>;
                }
                const dragProps = getThDragProps(col.key);
                return (
                  <FilterableColumnHeader
                    key={col.key}
                    column={col}
                    isFiltered={!!colFilters[col.key]}
                    colSort={colSort}
                    isOpen={openFilterCol === col.key}
                    onToggle={() => setOpenFilterCol(prev => prev === col.key ? null : col.key)}
                    isDark={isDark}
                    className={`px-3 py-3 whitespace-nowrap font-semibold ${dragProps.className}`}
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
                        data={colFilterData}
                        activeFilter={colFilters[col.key] ?? null}
                        activeSort={colSort?.key === col.key ? colSort : null}
                        onApply={(vals) => applyFilter(col.key, vals)}
                        onSort={(dir) => applySort(col.key, dir)}
                        onClose={() => setOpenFilterCol(null)}
                        isDark={isDark}
                      />
                    )}
                  </FilterableColumnHeader>
                );
              })}
              {isAdmin && <th className="px-3 py-3 whitespace-nowrap font-semibold">Action</th>}
            </tr>
          </thead>
          <tbody>
            {loading && (
              <>
                {Array.from({ length: 6 }).map((_, i) => (
                  <tr
                    key={`skel-${i}`}
                    className={
                      isDark
                        ? "border-b border-white/5"
                        : "border-b border-black/5"
                    }
                  >
                    {Array.from({ length: totalColSpan }).map((_, ci) => (
                      <td key={ci} className="px-3 py-3">
                        <div
                          className={`h-3 rounded-full animate-pulse ${isDark ? "bg-white/10" : "bg-black/10"
                            }`}
                          style={{ width: `${40 + Math.random() * 60}px` }}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </>
            )}

            {!loading && rows.length === 0 && error && (
              <tr>
                <td
                  colSpan={totalColSpan}
                  className="px-4 py-16 text-center"
                >
                  <FaTimes className="mx-auto mb-3 text-2xl text-red-500" />
                  <p
                    className={`text-sm font-semibold tracking-tight mb-1 ${t.text}`}
                  >
                    Could not load banker visits
                  </p>
                  <p className={`text-xs mb-4 ${t.textMuted}`}>{error}</p>
                  <button
                    onClick={fetchData}
                    className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer ${t.btnPrimary}`}
                  >
                    Try again
                  </button>
                </td>
              </tr>
            )}

            {!loading &&
              !(rows.length === 0 && error) &&
              visible.length === 0 && (
                <tr>
                  <td
                    colSpan={totalColSpan}
                    className="px-4 py-16 text-center"
                  >
                    <FaUniversity
                      className={`mx-auto mb-3 text-2xl ${t.textFaint}`}
                    />
                    <p
                      className={`text-sm font-semibold tracking-tight mb-1 ${t.text}`}
                    >
                      {search
                        ? "No banker visits match your search"
                        : "No banker visits yet"}
                    </p>
                    <p className={`text-xs ${t.textMuted}`}>
                      {search
                        ? "Try a different name, bank, or branch."
                        : "Banker visits will appear here when a receptionist records one and assigns it to you."}
                    </p>
                  </td>
                </tr>
              )}

            {!loading &&
              visible.map((r, i) => (
                <tr
                  key={r.id}
                  className={`text-xs transition-colors ${t.tableRow} ${isDark
                    ? "border-b border-white/5 hover:bg-white/5"
                    : "border-b border-black/5 hover:bg-black/5"
                    }`}
                >
                  {isAdmin && (
                    <td className="px-2 py-3 whitespace-nowrap">
                      <div className="relative inline-block">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            setActiveMenuId((prev) => (prev === r.id ? null : r.id));
                          }}
                          className={`p-1.5 rounded-lg cursor-pointer transition-colors ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} ${t.textMuted}`}
                          title="Actions"
                          aria-label="Banker visit actions"
                        >
                          <FaEllipsisV className="text-[11px]" />
                        </button>
                        {activeMenuId === r.id && (
                          <div
                            className={`absolute right-0 top-full mt-1 z-50 rounded-xl shadow-xl border py-1 w-[136px] ${isDark ? "bg-[#2C2C2E] border-white/10" : "bg-white border-black/10"}`}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              onClick={() => {
                                setActiveMenuId(null);
                                setDeleteError(null);
                                setDeleteTarget(r);
                              }}
                              className="block w-full text-left px-3.5 py-2 text-[11px] cursor-pointer transition-colors text-red-500 hover:bg-red-500/10"
                            >
                              <FaTrash className="inline text-[9px] mr-2 opacity-60" />Delete
                            </button>
                          </div>
                        )}
                      </div>
                    </td>
                  )}
                  {orderedVisibleCols.map((col) => {
                    switch (col.key) {
                      case SR_NO_KEY:
                        return <td key={col.key} className={cell}>{getSrNo(i)}</td>;
                      case "banker_name":
                        return (
                          <td key={col.key} className={`px-3 py-3 font-medium whitespace-nowrap ${t.text}`}>
                            {r.banker_name || dash(t)}
                          </td>
                        );
                      case "sales_manager_name":
                        return (
                          <td key={col.key} className="px-3 py-3 whitespace-nowrap">
                            {r.sales_manager_name ? (
                              <span className={`font-medium ${t.text}`}>{r.sales_manager_name}</span>
                            ) : (
                              <span className={`text-[10px] ${t.textFaint}`}>Not Assigned</span>
                            )}
                          </td>
                        );
                      case "created_at":
                        return <td key={col.key} className={cell}>{fmtDate(r.created_at) || dash(t)}</td>;
                      default:
                        // contact_number, bank_name, branch_name, designation,
                        // reporting_manager, attended_by_name
                        return <td key={col.key} className={cell}>{r[col.key] || dash(t)}</td>;
                    }
                  })}
                </tr>
              ))}
          </tbody>
        </table>
      </div>

      {/* ── Delete confirmation modal ── */}
      <AnimatePresence>
        {deleteTarget && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[140] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
            onClick={() => !deleteBusy && setDeleteTarget(null)}
          >
            <motion.div
              initial={{ scale: 0.96, y: 12 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.96, y: 12 }}
              onClick={(e) => e.stopPropagation()}
              className={`w-full max-w-md rounded-2xl p-6 shadow-2xl ${isDark ? "bg-[#1C1C1E] border border-white/10" : "bg-white border border-black/5"}`}
            >
              <div className="flex items-start justify-between mb-4">
                <h3 className={`text-base font-bold ${t.text}`}>Delete this banker visit?</h3>
                <button
                  onClick={() => !deleteBusy && setDeleteTarget(null)}
                  className={`p-1.5 rounded-lg cursor-pointer ${t.textMuted}`}
                >
                  <FaTimes />
                </button>
              </div>

              <div className={`rounded-xl p-3 mb-4 ${isDark ? "bg-white/5" : "bg-black/5"}`}>
                <p className={`text-xs font-bold mb-1 ${t.text}`}>{deleteTarget.banker_name}</p>
                <p className={`text-[11px] ${t.textMuted}`}>
                  {deleteTarget.bank_name} &middot; {deleteTarget.branch_name}
                </p>
              </div>

              <p className={`text-xs mb-4 ${t.textMuted}`}>
                This permanently removes the banker visit record. This action cannot be undone.
              </p>

              {deleteError && (
                <div className="mb-4 rounded-lg px-3 py-2 text-xs bg-red-500/10 border border-red-500/30 text-red-500">
                  {deleteError}
                </div>
              )}

              <div className="flex items-center justify-end gap-3">
                <button
                  onClick={() => setDeleteTarget(null)}
                  disabled={deleteBusy}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer ${t.textMuted}`}
                >
                  Cancel
                </button>
                <button
                  onClick={handleDelete}
                  disabled={deleteBusy}
                  className={`px-5 py-2 rounded-xl text-xs font-bold cursor-pointer bg-red-600 hover:bg-red-700 text-white ${deleteBusy ? "opacity-50 cursor-not-allowed" : ""}`}
                >
                  {deleteBusy ? "Deleting..." : "Delete"}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default React.memo(BankerVisitsTable);
