"use client";

// hooks/useTablePreferences.ts — Reusable hook for table column customization.
//
// Provides:
//   - Column ordering via drag-and-drop
//   - Column visibility toggling
//   - localStorage persistence (user-scoped, table-scoped)
//   - Sr. No. virtual column (always first, mandatory)
//   - Reset to defaults
//
// Persistence key: `crm_tp:{orgId}:{userId}:{tableId}`
// Stored shape: `{ order: string[], hidden: string[] }`

import { useState, useMemo, useEffect, useCallback } from "react";
import type { FilterableColumn } from "@/components/ColumnFilterDropdown";

// ── Types ──────────────────────────────────────────────────────────────────

export interface TableColumnDef extends FilterableColumn {
  /** If true, column cannot be hidden by the user. Defaults to false. */
  mandatory?: boolean;
  /** Skeleton width for loading state. */
  width?: number;
}

export interface TablePrefs {
  order: string[];
  hidden: string[];
}

export interface UseTablePreferencesOptions {
  /** Unique identifier for this table, e.g. "cp_assigned", "admin_leads" */
  tableId: string;
  /** Full list of available columns (excluding Sr. No. which is auto-added). */
  columns: TableColumnDef[];
  /** Column keys that must always be visible. Overrides saved hidden state. */
  mandatoryKeys?: string[];
  /** Page offset for Sr. No. numbering across paginated tables. 0-based. e.g. (page-1)*pageSize */
  pageOffset?: number;
}

// ── Persistence helpers ──────────────────────────────────────────────────

function buildPersistKey(tableId: string): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = localStorage.getItem("crm_user");
    if (!raw) return undefined;
    const u = JSON.parse(raw);
    return `crm_tp:${u.org || "0"}:${u._id || "0"}:${tableId}`;
  } catch {
    return undefined;
  }
}

function readPrefs(key: string): TablePrefs | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as TablePrefs;
  } catch {
    return null;
  }
}

function writePrefs(key: string, prefs: TablePrefs) {
  try {
    localStorage.setItem(key, JSON.stringify(prefs));
  } catch { /* quota exceeded — silently skip */ }
}

// ── The Sr. No. virtual column ───────────────────────────────────────────

export const SR_NO_KEY = "__sr_no";
export const SR_NO_COL: TableColumnDef = {
  key: SR_NO_KEY,
  label: "Sr. No.",
  type: "text",
  mandatory: true,
  width: 48,
};

// ── Hook ─────────────────────────────────────────────────────────────────

export function useTablePreferences({
  tableId,
  columns,
  mandatoryKeys: mandatoryKeysProp,
  pageOffset = 0,
}: UseTablePreferencesOptions) {

  const defaultOrder = useMemo(() => columns.map(c => c.key), [columns]);
  const mandatoryKeys = useMemo(() => {
    const s = new Set(mandatoryKeysProp ?? []);
    columns.forEach(c => { if (c.mandatory) s.add(c.key); });
    return s;
  }, [columns, mandatoryKeysProp]);

  const persistKey = useMemo(() => buildPersistKey(tableId), [tableId]);

  // ── State ──────────────────────────────────────────────────────────

  // Start from defaults so server and first client render match; the saved
  // layout is applied after mount (see the load effect below).
  const [colOrder, setColOrder] = useState<string[]>(defaultOrder);
  const [hiddenCols, setHiddenCols] = useState<Set<string>>(() => new Set());
  const [hydrated, setHydrated] = useState(false);

  const [isCustomizing, setIsCustomizing] = useState(false);
  const [draggedCol, setDraggedCol] = useState<string | null>(null);
  const [dragOverCol, setDragOverCol] = useState<string | null>(null);

  // ── Persist on change ──────────────────────────────────────────────
  // Load saved layout once, after mount.
  useEffect(() => {
    if (persistKey) {
      const saved = readPrefs(persistKey);
      if (saved?.order?.length) {
        const validSaved = saved.order.filter(k => columns.some(c => c.key === k));
        // Columns added since the layout was saved go next to their default
        // neighbour (e.g. right after "CP Phone"), not at the far end.
        const merged = [...validSaved];
        defaultOrder.forEach((k, i) => {
          if (merged.includes(k)) return;
          const prev = defaultOrder.slice(0, i).reverse().find(p => merged.includes(p));
          merged.splice(prev ? merged.indexOf(prev) + 1 : 0, 0, k);
        });
        setColOrder(merged);
      }
      if (saved?.hidden?.length) {
        setHiddenCols(new Set(saved.hidden.filter(k => !mandatoryKeys.has(k) && columns.some(c => c.key === k))));
      }
    }
    setHydrated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persistKey]);

  // Persist only after the load above, so defaults never overwrite a saved layout.
  useEffect(() => {
    if (!persistKey || !hydrated) return;
    writePrefs(persistKey, { order: colOrder, hidden: Array.from(hiddenCols) });
  }, [persistKey, hydrated, colOrder, hiddenCols]);

  // ── Derived: ordered + visible columns (Sr. No. prepended) ─────────

  const orderedVisibleCols = useMemo(() => {
    const ordered = colOrder
      .filter(key => !hiddenCols.has(key))
      .map(key => columns.find(c => c.key === key))
      .filter(Boolean) as TableColumnDef[];
    return [SR_NO_COL, ...ordered];
  }, [colOrder, hiddenCols, columns]);

  /** All columns in current order (including hidden) for the Adjust panel. */
  const allOrderedCols = useMemo(() => {
    return colOrder
      .map(key => columns.find(c => c.key === key))
      .filter(Boolean) as TableColumnDef[];
  }, [colOrder, columns]);

  // ── Drag handlers ──────────────────────────────────────────────────

  const handleDragStart = useCallback((_e: any, colKey: string) => {
    setDraggedCol(colKey);
  }, []);

  const handleDragOver = useCallback((e: any, colKey: string) => {
    e.preventDefault();
    setDragOverCol((prev: string | null) => prev === colKey ? prev : colKey);
  }, []);

  const handleDrop = useCallback((e: any, targetKey: string) => {
    e.preventDefault();
    setDraggedCol(prev => {
      if (prev && prev !== targetKey) {
        setColOrder(order => {
          const oldIdx = order.indexOf(prev);
          const newIdx = order.indexOf(targetKey);
          if (oldIdx === -1 || newIdx === -1) return order;
          const next = [...order];
          next.splice(oldIdx, 1);
          next.splice(newIdx, 0, prev);
          return next;
        });
      }
      return null;
    });
    setDragOverCol(null);
  }, []);

  const handleDragEnd = useCallback(() => {
    setDraggedCol(null);
    setDragOverCol(null);
  }, []);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!isCustomizing) return;
    const touch = e.touches[0];
    const target = document.elementFromPoint(touch.clientX, touch.clientY);
    const targetTh = target?.closest("th[data-colkey]");
    if (targetTh) {
      const targetKey = targetTh.getAttribute("data-colkey");
      if (targetKey) setDragOverCol(prev => prev === targetKey ? prev : targetKey);
    }
  }, [isCustomizing]);

  const handleTouchEnd = useCallback(() => {
    if (!isCustomizing) return;
    setDraggedCol(prev => {
      setDragOverCol(overCol => {
        if (prev && overCol && prev !== overCol) {
          setColOrder(order => {
            const oldIdx = order.indexOf(prev);
            const newIdx = order.indexOf(overCol);
            if (oldIdx === -1 || newIdx === -1) return order;
            const next = [...order];
            next.splice(oldIdx, 1);
            next.splice(newIdx, 0, prev);
            return next;
          });
        }
        return null;
      });
      return null;
    });
  }, [isCustomizing]);

  // ── Column visibility ──────────────────────────────────────────────

  const toggleColumnVisibility = useCallback((key: string) => {
    if (mandatoryKeys.has(key)) return;
    setHiddenCols(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, [mandatoryKeys]);

  // ── Reorder from Adjust panel (move item from one index to another) ─

  const moveColumn = useCallback((fromIndex: number, toIndex: number) => {
    setColOrder(order => {
      if (fromIndex === toIndex) return order;
      const next = [...order];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);

  // ── Reset ──────────────────────────────────────────────────────────

  const resetToDefaults = useCallback(() => {
    setColOrder(defaultOrder);
    setHiddenCols(new Set());
    setIsCustomizing(false);
    if (persistKey) {
      try { localStorage.removeItem(persistKey); } catch { /* ignore */ }
    }
  }, [defaultOrder, persistKey]);

  // ── Drag class helpers for <th> styling ────────────────────────────

  const getThDragProps = useCallback((colKey: string) => {
    if (colKey === SR_NO_KEY) return { className: "", draggable: false } as const;
    const isBeingDragged = draggedCol === colKey;
    const isDropTarget = dragOverCol === colKey && draggedCol !== colKey;
    const draggedIdx = draggedCol ? colOrder.indexOf(draggedCol) : -1;
    const dropIdx = colOrder.indexOf(colKey);

    const dropIndicatorClass = isDropTarget
      ? draggedIdx < dropIdx
        ? "shadow-[-2px_0_0_currentColor_inset] bg-current/10"
        : "shadow-[2px_0_0_currentColor_inset] bg-current/10"
      : "";

    const dragClass = [
      "relative transition-all duration-150",
      isCustomizing ? "cursor-grab active:cursor-grabbing touch-none select-none hover:bg-black/5 dark:hover:bg-white/5" : "",
      isBeingDragged ? "opacity-30 bg-black/10 dark:bg-white/10" : "",
      dropIndicatorClass,
    ].filter(Boolean).join(" ");

    return {
      className: dragClass,
      draggable: isCustomizing,
      "data-colkey": colKey,
      onDragStart: isCustomizing ? (e: any) => handleDragStart(e, colKey) : undefined,
      onDragOver: isCustomizing ? (e: any) => handleDragOver(e, colKey) : undefined,
      onDrop: isCustomizing ? (e: any) => handleDrop(e, colKey) : undefined,
      onDragEnd: isCustomizing ? handleDragEnd : undefined,
      onTouchStart: isCustomizing ? (e: any) => handleDragStart(e, colKey) : undefined,
      onTouchMove: isCustomizing ? handleTouchMove : undefined,
      onTouchEnd: isCustomizing ? handleTouchEnd : undefined,
    };
  }, [draggedCol, dragOverCol, colOrder, isCustomizing, handleDragStart, handleDragOver, handleDrop, handleDragEnd, handleTouchMove, handleTouchEnd]);

  // ── Sr. No. value helper ───────────────────────────────────────────

  const getSrNo = useCallback((rowIndex: number) => pageOffset + rowIndex + 1, [pageOffset]);

  return {
    // Columns
    orderedVisibleCols,
    allOrderedCols,
    hiddenCols,
    colOrder,
    mandatoryKeys,

    // Customizing state
    isCustomizing,
    setIsCustomizing,

    // Drag state (exposed for custom styling)
    draggedCol,
    dragOverCol,

    // Drag helpers — apply to <th> or FilterableColumnHeader
    getThDragProps,

    // Visibility
    toggleColumnVisibility,

    // Reorder
    moveColumn,

    // Reset
    resetToDefaults,

    // Sr. No.
    getSrNo,
  };
}
