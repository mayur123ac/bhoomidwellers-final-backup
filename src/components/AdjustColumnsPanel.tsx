"use client";

// AdjustColumnsPanel.tsx — Popover for adjusting table column order & visibility.
//
// Pairs with useTablePreferences. Renders as a portal-based popover anchored to
// the trigger button.

import React, { useRef, useEffect, useLayoutEffect, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { FaSlidersH, FaGripVertical, FaUndo, FaLock, FaEye, FaEyeSlash } from "react-icons/fa";
import type { TableColumnDef } from "@/hooks/useTablePreferences";

// ── Types ──────────────────────────────────────────────────────────────────

interface AdjustColumnsPanelProps {
  /** All columns in current order (including hidden). From useTablePreferences. */
  allOrderedCols: TableColumnDef[];
  /** Set of hidden column keys. From useTablePreferences. */
  hiddenCols: Set<string>;
  /** Set of mandatory column keys. From useTablePreferences. */
  mandatoryKeys: Set<string>;
  /** Toggle a column's visibility. From useTablePreferences. */
  toggleColumnVisibility: (key: string) => void;
  /** Move a column from one index to another. From useTablePreferences. */
  moveColumn: (fromIndex: number, toIndex: number) => void;
  /** Reset everything to defaults. From useTablePreferences. */
  resetToDefaults: () => void;
  isDark: boolean;
  /** Accent color. Defaults to "#007AFF". */
  accent?: string;
}

// ── Standalone trigger button ────────────────────────────────────────────

export function AdjustColumnsButton({
  onClick,
  active,
  isDark,
  className = "",
}: {
  onClick: () => void;
  active: boolean;
  isDark: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-bold cursor-pointer transition-colors ${
        active
          ? isDark
            ? "bg-white/15 text-white"
            : "bg-black/10 text-black"
          : isDark
            ? "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-white"
            : "bg-black/5 text-slate-500 hover:bg-black/10 hover:text-black"
      } ${className}`}
      title="Adjust columns"
    >
      <FaSlidersH className="text-[10px]" />
      <span className="hidden sm:inline">Adjust</span>
    </button>
  );
}

// ── Main Panel ───────────────────────────────────────────────────────────

const PANEL_W = 280;

export default function AdjustColumnsPanel({
  allOrderedCols,
  hiddenCols,
  mandatoryKeys,
  toggleColumnVisibility,
  moveColumn,
  resetToDefaults,
  isDark,
  accent = "#007AFF",
}: AdjustColumnsPanelProps) {

  const panelRef = useRef<HTMLDivElement>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  // ── Drag and drop within the panel list ──────────────────────────────

  const onDragStart = useCallback((e: React.DragEvent, idx: number) => {
    setDragIdx(idx);
    e.dataTransfer.effectAllowed = "move";
  }, []);

  const onDragOver = useCallback((e: React.DragEvent, idx: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragOverIdx(prev => prev === idx ? prev : idx);
  }, []);

  const onDrop = useCallback((e: React.DragEvent, idx: number) => {
    e.preventDefault();
    if (dragIdx !== null && dragIdx !== idx) {
      moveColumn(dragIdx, idx);
    }
    setDragIdx(null);
    setDragOverIdx(null);
  }, [dragIdx, moveColumn]);

  const onDragEnd = useCallback(() => {
    setDragIdx(null);
    setDragOverIdx(null);
  }, []);

  // ── Styles ──────────────────────────────────────────────────────────

  const baseBg = isDark ? "bg-[#1C1C1E] border-white/10" : "bg-white border-gray-200";
  const baseText = isDark ? "text-gray-200" : "text-gray-700";
  const hoverBg = isDark ? "hover:bg-white/5" : "hover:bg-gray-50";
  const hasHidden = hiddenCols.size > 0;
  const hasCustomOrder = allOrderedCols.length > 0;

  return (
    <div
      ref={panelRef}
      className={`shadow-2xl rounded-xl border overflow-hidden flex flex-col text-sm font-normal normal-case ${baseBg}`}
      style={{ width: PANEL_W }}
      onClick={e => e.stopPropagation()}
    >
      {/* Header */}
      <div className={`px-4 py-3 border-b flex items-center justify-between ${isDark ? "border-white/[0.08]" : "border-gray-100"}`}>
        <span className={`text-xs font-bold uppercase tracking-wider ${baseText}`}>
          Adjust Columns
        </span>
        {(hasHidden || hasCustomOrder) && (
          <button
            type="button"
            onClick={resetToDefaults}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold cursor-pointer transition-colors ${
              isDark ? "text-gray-400 hover:text-white hover:bg-white/10" : "text-gray-500 hover:text-black hover:bg-black/5"
            }`}
            title="Reset to default column order and visibility"
          >
            <FaUndo className="text-[8px]" />
            Reset
          </button>
        )}
      </div>

      {/* Column list */}
      <div className={`max-h-80 overflow-y-auto py-1 ${baseText}`}>
        {allOrderedCols.map((col, idx) => {
          const isMandatory = mandatoryKeys.has(col.key);
          const isHidden = hiddenCols.has(col.key);
          const isDragging = dragIdx === idx;
          const isOver = dragOverIdx === idx && dragIdx !== idx;

          return (
            <div
              key={col.key}
              draggable
              onDragStart={e => onDragStart(e, idx)}
              onDragOver={e => onDragOver(e, idx)}
              onDrop={e => onDrop(e, idx)}
              onDragEnd={onDragEnd}
              className={`flex items-center gap-2 px-3 py-2 mx-1 rounded-lg cursor-grab active:cursor-grabbing select-none transition-all duration-100 ${hoverBg} ${
                isDragging ? "opacity-30 scale-95" : ""
              } ${isOver ? (dragIdx !== null && dragIdx < idx ? "border-b-2" : "border-t-2") : "border-b-0 border-t-0"}`}
              style={isOver ? { borderColor: accent } : undefined}
            >
              {/* Drag handle */}
              <FaGripVertical className={`flex-shrink-0 text-[10px] ${isDark ? "text-gray-600" : "text-gray-300"}`} />

              {/* Column label */}
              <span className={`flex-1 text-xs truncate ${isHidden ? (isDark ? "text-gray-500" : "text-gray-400") : ""}`}>
                {typeof col.label === "string" ? col.label : col.key}
              </span>

              {/* Visibility toggle */}
              {isMandatory ? (
                <span className={`flex-shrink-0 text-[10px] ${isDark ? "text-gray-600" : "text-gray-300"}`} title="Required column">
                  <FaLock />
                </span>
              ) : (
                <button
                  type="button"
                  onClick={e => { e.stopPropagation(); toggleColumnVisibility(col.key); }}
                  className={`flex-shrink-0 p-1 rounded transition-colors cursor-pointer ${
                    isHidden
                      ? isDark ? "text-gray-600 hover:text-gray-400" : "text-gray-300 hover:text-gray-500"
                      : isDark ? "text-gray-300 hover:text-white" : "text-gray-500 hover:text-black"
                  }`}
                  title={isHidden ? "Show column" : "Hide column"}
                >
                  {isHidden ? <FaEyeSlash className="text-[11px]" /> : <FaEye className="text-[11px]" />}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* Footer hint */}
      <div className={`px-4 py-2.5 border-t text-[10px] ${isDark ? "border-white/[0.06] text-gray-500" : "border-gray-100 text-gray-400"}`}>
        Drag to reorder. Click the eye icon to show/hide.
      </div>
    </div>
  );
}

// ── Popover wrapper — positions the panel relative to an anchor ──────────

interface AdjustColumnsPopoverProps extends AdjustColumnsPanelProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
}

export function AdjustColumnsPopover({
  open,
  onClose,
  anchorRef,
  ...panelProps
}: AdjustColumnsPopoverProps) {
  const popRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Position
  useLayoutEffect(() => {
    if (!open || !anchorRef.current) { setCoords(null); return; }
    const reposition = () => {
      const rect = anchorRef.current!.getBoundingClientRect();
      let top = rect.bottom + 6;
      let left = rect.right - PANEL_W;
      // Flip up if no room below
      const panelH = popRef.current?.offsetHeight || 400;
      if (top + panelH > window.innerHeight - 8) {
        top = rect.top - panelH - 6;
      }
      if (top < 8) top = 8;
      if (left < 8) left = 8;
      if (left + PANEL_W > window.innerWidth - 8) left = window.innerWidth - PANEL_W - 8;
      setCoords(prev => {
        if (prev && Math.abs(prev.top - top) < 0.5 && Math.abs(prev.left - left) < 0.5) return prev;
        return { top, left };
      });
    };
    reposition();
    const raf = requestAnimationFrame(reposition);
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [open, anchorRef]);

  // Click outside
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    document.addEventListener("mousedown", handler);
    document.addEventListener("touchstart", handler);
    return () => {
      document.removeEventListener("mousedown", handler);
      document.removeEventListener("touchstart", handler);
    };
  }, [open, anchorRef]);

  // Escape
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCloseRef.current(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open || !coords) return null;

  return typeof document !== "undefined"
    ? createPortal(
        <div ref={popRef} style={{ position: "fixed", top: coords.top, left: coords.left, zIndex: 9999 }}>
          <AdjustColumnsPanel {...panelProps} />
        </div>,
        document.body,
      )
    : null;
}
