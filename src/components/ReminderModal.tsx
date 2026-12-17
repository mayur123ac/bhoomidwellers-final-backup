"use client";

import { useState, useEffect, useCallback, type FormEvent } from "react";
import { FaTimes, FaClock, FaCalendarAlt, FaCheck, FaTrash, FaChevronDown } from "react-icons/fa";

// ── Types (public) ──────────────────────────────────────────────────────────

type ReminderLead = {
  id: string | number;
  name?: string;
  sr_no?: number;
};

type ReminderTheme = {
  modalCard: string;
  modalGlass: React.CSSProperties;
  textMuted: string;
  textFaint: string;
  settingsBg: string;
  text: string;
};

type ReminderModalProps = {
  lead: ReminderLead;
  isDark: boolean;
  theme: ReminderTheme;
  onClose: () => void;
  onSubmit: (remindAt: string, note: string) => Promise<void>;
};

// ── Types (internal) ────────────────────────────────────────────────────────

type UpcomingReminder = {
  id: number;
  leadId: number;
  leadName: string;
  leadPhone: string;
  leadSrNo?: number;
  assignedUserId: string | number;
  assignedUserName: string;
  reminderType: string;
  note: string | null;
  remindAt: string;
  status: string;
  createdAt: string;
};

type QuickOption = { label: string; days: number };

// ── Constants ───────────────────────────────────────────────────────────────

const QUICK_OPTIONS: QuickOption[] = [
  { label: "Tomorrow", days: 1 },
  { label: "Day after tomorrow", days: 2 },
  { label: "In 3 days", days: 3 },
  { label: "In 1 week", days: 7 },
];

const PAGE_SIZE = 10;

// ── Design tokens ───────────────────────────────────────────────────────────
// iOS semantic colours. Type scale follows SF Pro: 17 body, 15 callout,
// 13 footnote, 11 caption — never smaller. Controls are 44pt minimum.

function useTokens(isDark: boolean) {
  return {
    tint: isDark ? "#D946A8" : "#9E217B",
    label: isDark ? "text-white" : "text-black",
    labelSecondary: isDark ? "text-[#EBEBF5]/60" : "text-[#3C3C43]/60",
    labelTertiary: isDark ? "text-[#EBEBF5]/30" : "text-[#3C3C43]/30",
    sheet: isDark
      ? "bg-[#1C1C1E] border-white/10"
      : "bg-white border-black/[0.08]",
    groupedBg: isDark ? "bg-[#000000]" : "bg-[#F2F2F7]",
    card: isDark
      ? "bg-[#1C1C1E] border-white/[0.07]"
      : "bg-white border-black/[0.05]",
    fill: isDark ? "bg-[#767680]/24" : "bg-[#767680]/12",
    fillStrong: isDark ? "bg-[#767680]/36" : "bg-[#767680]/20",
    separator: isDark ? "border-white/10" : "border-black/[0.08]",
    field: isDark
      ? "bg-[#2C2C2E] border-white/[0.06] text-white placeholder:text-[#EBEBF5]/30"
      : "bg-white border-black/[0.08] text-black placeholder:text-[#3C3C43]/30",
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function getQuickDate(days: number): Date {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(10, 0, 0, 0);
  return d;
}

function toLocalDatetimeString(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

function getMinDatetime(): string {
  const now = new Date();
  now.setMinutes(now.getMinutes() + 5);
  return toLocalDatetimeString(now);
}

function formatIST(iso: string): string {
  try {
    return new Date(iso).toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return iso;
  }
}

function getStatusInfo(status: string, remindAt: string): { label: string; color: string } {
  const now = Date.now();
  const due = new Date(remindAt).getTime();
  if (status === "notified" || (status === "pending" && due <= now)) {
    return { label: "Overdue", color: "text-[#FF453A] bg-[#FF453A]/12" };
  }
  if (status === "pending" && due <= now + 60 * 60 * 1000) {
    return { label: "Due Soon", color: "text-[#FF9F0A] bg-[#FF9F0A]/12" };
  }
  return { label: "Scheduled", color: "text-[#30D158] bg-[#30D158]/12" };
}

// ═══════════════════════════════════════════════════════════════════════════
// Main Component
// ═══════════════════════════════════════════════════════════════════════════

/** `theme` stays in the props contract for callers; the sheet now uses iOS
 *  semantic colours directly so it reads the same against any host surface. */
export default function ReminderModal({
  lead,
  isDark,
  onClose,
  onSubmit,
}: ReminderModalProps) {
  const [activeTab, setActiveTab] = useState<"new" | "upcoming">("new");
  const [refreshKey, setRefreshKey] = useState(0);

  const triggerRefresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  const k = useTokens(isDark);

  return (
    <div className="fixed inset-0 z-[200] flex items-end justify-center sm:items-center sm:p-6">
      {/* Scrim — translucent material, not a flat black wash */}
      <div
        className="absolute inset-0 animate-fadeIn"
        style={{
          background: isDark ? "rgba(0,0,0,0.5)" : "rgba(0,0,0,0.28)",
          backdropFilter: "blur(20px) saturate(140%)",
          WebkitBackdropFilter: "blur(20px) saturate(140%)",
        }}
      />

      {/* Sheet: edge-to-edge bottom sheet on phones, centred dialog from sm up */}
      <div
        className={`
          relative flex w-full flex-col overflow-hidden border
          max-h-[92dvh] rounded-t-[22px]
          sm:max-h-[84vh] sm:w-[440px] sm:rounded-[20px]
          ${k.sheet}
        `}
        style={{
          boxShadow: isDark
            ? "0 -8px 48px rgba(0,0,0,0.6)"
            : "0 12px 48px rgba(0,0,0,0.16), 0 2px 8px rgba(0,0,0,0.06)",
        }}
      >
        {/* Grabber — phones only, the iOS affordance for a draggable sheet */}
        <div className="flex justify-center pt-2.5 pb-1 sm:hidden">
          <div className={`h-[5px] w-9 rounded-full ${k.fillStrong}`} />
        </div>

        {/* ── Header ───────────────────────────────────────────────────── */}
        <div className="flex items-start justify-between gap-3 px-5 pt-3 pb-4 sm:pt-5">
          <div className="min-w-0 flex-1">
            <h2
              className={`text-[20px] font-semibold leading-tight tracking-[-0.02em] sm:text-[17px] ${k.label}`}
            >
              Follow-up Reminders
            </h2>
            <p className={`mt-1 truncate text-[13px] leading-snug ${k.labelSecondary}`}>
              #{lead.sr_no || lead.id} &middot; {lead.name || "Lead"}
            </p>
          </div>

          {/* 44pt tap target, iOS circular glyph button */}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className={`
              -mr-1 -mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-full
              transition-all active:scale-90 cursor-pointer ${k.fill} ${k.labelSecondary}
              hover:opacity-70
            `}
          >
            <FaTimes className="h-3 w-3" />
          </button>
        </div>

        {/* ── Segmented control (iOS, with sliding pill) ───────────────── */}
        <div className="px-5 pb-4">
          <div className={`relative grid grid-cols-2 rounded-[9px] p-[2px] ${k.fill}`}>
            {/* Sliding selection pill */}
            <div
              className={`
                absolute inset-y-[2px] left-[2px] w-[calc(50%-2px)] rounded-[7px]
                transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]
                ${isDark ? "bg-[#636366]" : "bg-white"}
              `}
              style={{
                transform: activeTab === "upcoming" ? "translateX(100%)" : "translateX(0)",
                boxShadow: isDark
                  ? "0 1px 3px rgba(0,0,0,0.4)"
                  : "0 1px 3px rgba(0,0,0,0.12), 0 0 1px rgba(0,0,0,0.08)",
              }}
            />
            {(["new", "upcoming"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setActiveTab(tab)}
                className={`
                  relative z-10 min-h-[34px] rounded-[7px] text-[13px] transition-colors cursor-pointer
                  ${activeTab === tab ? `font-semibold ${k.label}` : `font-medium ${k.labelSecondary}`}
                `}
              >
                {tab === "new" ? "New Reminder" : "Upcoming"}
              </button>
            ))}
          </div>
        </div>

        {/* ── Tab Content ──────────────────────────────────────────────── */}
        <div
          className={`flex-1 overflow-y-auto overscroll-contain ${k.groupedBg}`}
          style={{ WebkitOverflowScrolling: "touch" }}
        >
          {activeTab === "new" ? (
            <CreateTab
              lead={lead}
              isDark={isDark}
              onClose={onClose}
              onSubmit={onSubmit}
              onCreated={triggerRefresh}
            />
          ) : (
            <UpcomingTab
              lead={lead}
              isDark={isDark}
              refreshKey={refreshKey}
            />
          )}
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// Create Tab (preserves exact existing form)
// ═══════════════════════════════════════════════════════════════════════════

function CreateTab({
  lead,
  isDark,
  onClose,
  onSubmit,
  onCreated,
}: {
  lead: ReminderLead;
  isDark: boolean;
  onClose: () => void;
  onSubmit: (remindAt: string, note: string) => Promise<void>;
  onCreated: () => void;
}) {
  const [mode, setMode] = useState<"quick" | "custom">("quick");
  const [selectedQuick, setSelectedQuick] = useState<number | null>(null);
  const [customDatetime, setCustomDatetime] = useState("");
  const [note, setNote] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState("");

  const handleQuickSelect = (days: number) => {
    setSelectedQuick(days);
    setMode("quick");
    setCustomDatetime("");
    setError("");
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError("");

    let remindAt: string;
    if (mode === "quick" && selectedQuick !== null) {
      remindAt = getQuickDate(selectedQuick).toISOString();
    } else if (mode === "custom" && customDatetime) {
      const [datePart, timePart] = customDatetime.split("T");
      if (!datePart || !timePart) {
        setError("Invalid date/time.");
        return;
      }
      const [yr, mo, dy] = datePart.split("-").map(Number);
      const [hr, mn] = timePart.split(":").map(Number);
      const d = new Date(yr, mo - 1, dy, hr, mn, 0, 0);
      if (isNaN(d.getTime())) {
        setError("Invalid date/time.");
        return;
      }
      if (d.getTime() <= Date.now()) {
        setError("Must be in the future.");
        return;
      }
      remindAt = d.toISOString();
    } else {
      setError("Select a date or pick a quick option.");
      return;
    }

    setIsSaving(true);
    try {
      await onSubmit(remindAt, note.trim());
      onCreated();
      onClose();
    } catch (err: any) {
      setError(err?.message || "Failed to create reminder.");
      setIsSaving(false);
    }
  };

  const canSubmit =
    !isSaving &&
    ((mode === "quick" && selectedQuick !== null) ||
      (mode === "custom" && customDatetime));

  const k = useTokens(isDark);

  return (
    <form
      onSubmit={handleSubmit}
      className="flex flex-col gap-6 px-5 pt-5"
      style={{ paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))" }}
    >
      {/* ── Quick options ───────────────────────────────────────────── */}
      <section className="flex flex-col gap-2.5">
        <h3
          className={`px-0.5 text-[13px] font-semibold tracking-[-0.01em] ${k.labelSecondary}`}
        >
          Remind me
        </h3>
        <div className="grid grid-cols-2 gap-2.5">
          {QUICK_OPTIONS.map((opt) => {
            const isSelected = mode === "quick" && selectedQuick === opt.days;
            return (
              <button
                key={opt.days}
                type="button"
                onClick={() => handleQuickSelect(opt.days)}
                aria-pressed={isSelected}
                className={`
                  flex min-h-[56px] items-center justify-center rounded-[14px] border px-3
                  text-[15px] font-medium leading-tight tracking-[-0.01em]
                  transition-all duration-200 active:scale-[0.97] cursor-pointer
                  ${isSelected
                    ? "border-transparent text-white"
                    : `${k.card} ${k.label} hover:opacity-80`
                  }
                `}
                style={
                  isSelected
                    ? {
                        background: k.tint,
                        boxShadow: `0 2px 12px ${k.tint}40`,
                      }
                    : undefined
                }
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* ── Custom date & time ──────────────────────────────────────── */}
      <section className="flex flex-col gap-2.5">
        <button
          type="button"
          onClick={() => {
            setMode("custom");
            setSelectedQuick(null);
            setError("");
          }}
          className={`
            flex min-h-[32px] items-center gap-2 self-start px-0.5
            text-[13px] font-semibold tracking-[-0.01em] transition-colors cursor-pointer
            ${mode === "custom" ? "" : k.labelSecondary}
          `}
          style={mode === "custom" ? { color: k.tint } : undefined}
        >
          <FaCalendarAlt className="h-3 w-3" />
          Custom date &amp; time
        </button>

        {mode === "custom" && (
          <input
            type="datetime-local"
            value={customDatetime}
            min={getMinDatetime()}
            onChange={(e) => {
              setCustomDatetime(e.target.value);
              setSelectedQuick(null);
              setError("");
            }}
            /* 16px on phones keeps iOS Safari from zooming the viewport on focus */
            className={`
              w-full min-h-[48px] rounded-[14px] border px-4
              text-[16px] sm:text-[15px] tracking-[-0.01em] outline-none
              transition-[border-color,box-shadow] focus:ring-[3px] cursor-pointer
              ${k.field}
            `}
            style={
              {
                borderColor: k.tint,
                ["--tw-ring-color" as string]: `${k.tint}26`,
              } as React.CSSProperties
            }
          />
        )}
      </section>

      {/* ── Note ────────────────────────────────────────────────────── */}
      <section className="flex flex-col gap-2.5">
        <label
          htmlFor="reminder-note"
          className={`px-0.5 text-[13px] font-semibold tracking-[-0.01em] ${k.labelSecondary}`}
        >
          Note <span className="font-normal">(optional)</span>
        </label>
        <input
          id="reminder-note"
          type="text"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="e.g. Call about site visit confirmation"
          maxLength={500}
          className={`
            w-full min-h-[48px] rounded-[14px] border px-4
            text-[16px] sm:text-[15px] tracking-[-0.01em] outline-none
            transition-[border-color,box-shadow] focus:ring-[3px]
            ${k.field}
          `}
          style={{ ["--tw-ring-color" as string]: `${k.tint}26` } as React.CSSProperties}
          onFocus={(e) => (e.currentTarget.style.borderColor = k.tint)}
          onBlur={(e) => (e.currentTarget.style.borderColor = "")}
        />
      </section>

      {/* ── Error ───────────────────────────────────────────────────── */}
      {error && (
        <p
          role="alert"
          className="flex items-start gap-2 rounded-[12px] bg-[#FF453A]/10 px-3.5 py-2.5 text-[13px] font-medium leading-snug text-[#FF453A]"
        >
          {error}
        </p>
      )}

      {/* ── Actions ─────────────────────────────────────────────────── */}
      <div className="flex flex-col-reverse gap-2.5 pt-1 sm:flex-row sm:gap-3">
        <button
          type="button"
          onClick={onClose}
          className={`
            min-h-[50px] flex-1 rounded-[14px] text-[16px] font-medium tracking-[-0.01em]
            transition-all active:scale-[0.98] cursor-pointer ${k.fill} ${k.label}
            hover:opacity-80
          `}
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!canSubmit}
          className={`
            flex min-h-[50px] flex-1 items-center justify-center gap-2 rounded-[14px]
            text-[16px] font-semibold tracking-[-0.01em] text-white transition-all
            ${canSubmit ? "active:scale-[0.98] cursor-pointer" : "cursor-not-allowed opacity-40"}
          `}
          style={{
            background: k.tint,
            boxShadow: canSubmit ? `0 4px 16px ${k.tint}40` : "none",
          }}
        >
          <FaClock className="h-3.5 w-3.5" />
          {isSaving ? "Setting…" : "Set Reminder"}
        </button>
      </div>
    </form>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// Upcoming Tab
// ═══════════════════════════════════════════════════════════════════════════

function UpcomingTab({
  lead,
  isDark,
  refreshKey,
}: {
  lead: ReminderLead;
  isDark: boolean;
  refreshKey: number;
}) {
  const [reminders, setReminders] = useState<UpcomingReminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [actionLoading, setActionLoading] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const fetchReminders = useCallback(
    async (pageNum: number, append = false) => {
      try {
        if (!append) setLoading(true);
        else setLoadingMore(true);

        const url = `/api/reminders?lead_id=${lead.id}&status=pending,notified&page=${pageNum}&limit=${PAGE_SIZE}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error("Failed to fetch reminders");
        const json = await res.json();

        if (!json.success || !Array.isArray(json.data)) {
          throw new Error(json.message || "Invalid response");
        }

        const items: UpcomingReminder[] = json.data;
        setReminders((prev) => (append ? [...prev, ...items] : items));
        setHasMore(json.hasMore ?? false);
        setPage(pageNum);
        setError("");
      } catch (err: any) {
        setError(err?.message || "Failed to load reminders");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [lead.id],
  );

  useEffect(() => {
    fetchReminders(1);
  }, [fetchReminders, refreshKey]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2500);
  };

  const handleComplete = async (id: number) => {
    setActionLoading(id);
    try {
      const res = await fetch(`/api/reminders/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "complete" }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.message || "Failed to complete");
      }
      setReminders((prev) => prev.filter((r) => r.id !== id));
      showToast("Reminder completed");
    } catch (err: any) {
      showToast(err?.message || "Error completing reminder");
    } finally {
      setActionLoading(null);
    }
  };

  const handleDelete = async (id: number) => {
    setActionLoading(id);
    try {
      const res = await fetch(`/api/reminders/${id}`, { method: "DELETE" });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.message || "Failed to delete");
      }
      setReminders((prev) => prev.filter((r) => r.id !== id));
      setConfirmDeleteId(null);
      showToast("Reminder deleted");
    } catch (err: any) {
      showToast(err?.message || "Error deleting reminder");
    } finally {
      setActionLoading(null);
    }
  };

  const k = useTokens(isDark);
  const padBottom = { paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))" };

  // ── Loading state ───────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="flex items-center justify-center px-5 py-16" style={padBottom}>
        <div className="flex flex-col items-center gap-3">
          <div
            className="h-7 w-7 animate-spin rounded-full border-[2.5px] border-t-transparent"
            style={{ borderColor: `${k.tint}33`, borderTopColor: "transparent" }}
          />
          <p className={`text-[13px] ${k.labelSecondary}`}>Loading reminders…</p>
        </div>
      </div>
    );
  }

  // ── Error state ─────────────────────────────────────────────────────
  if (error && reminders.length === 0) {
    return (
      <div className="flex flex-col items-center px-5 py-14 text-center" style={padBottom}>
        <p className="text-[15px] font-medium leading-snug text-[#FF453A]">{error}</p>
        <button
          type="button"
          onClick={() => fetchReminders(1)}
          className="mt-4 min-h-[44px] px-5 text-[15px] font-semibold tracking-[-0.01em] transition-opacity active:opacity-60 cursor-pointer"
          style={{ color: k.tint }}
        >
          Try Again
        </button>
      </div>
    );
  }

  // ── Empty state ─────────────────────────────────────────────────────
  if (reminders.length === 0) {
    return (
      <div className="flex flex-col items-center px-8 py-16 text-center" style={padBottom}>
        <div
          className={`mb-4 flex h-14 w-14 items-center justify-center rounded-full ${k.fill}`}
        >
          <FaClock className={`h-6 w-6 ${k.labelTertiary}`} />
        </div>
        <p className={`text-[17px] font-semibold tracking-[-0.01em] ${k.label}`}>
          No upcoming reminders
        </p>
        <p className={`mt-1.5 text-[14px] leading-snug ${k.labelSecondary}`}>
          Create one from the New Reminder tab.
        </p>
      </div>
    );
  }

  // ── Reminder list ───────────────────────────────────────────────────
  return (
    <div className="flex flex-col gap-3 px-4 pt-4" style={padBottom}>
      {/* Toast — iOS capsule, floats above the sheet */}
      {toast && (
        <div
          className="fixed left-1/2 top-[max(1.5rem,env(safe-area-inset-top))] z-[300] -translate-x-1/2 animate-fadeIn rounded-full px-4 py-2.5 text-[14px] font-medium tracking-[-0.01em] text-white"
          style={{
            background: isDark ? "rgba(44,44,46,0.92)" : "rgba(28,28,30,0.92)",
            backdropFilter: "blur(20px) saturate(140%)",
            WebkitBackdropFilter: "blur(20px) saturate(140%)",
            boxShadow: "0 8px 28px rgba(0,0,0,0.28)",
          }}
        >
          {toast}
        </div>
      )}

      {reminders.map((r) => {
        const statusInfo = getStatusInfo(r.status, r.remindAt);
        const isDeleting = confirmDeleteId === r.id;
        const isActing = actionLoading === r.id;

        return (
          <article
            key={r.id}
            className={`
              rounded-[16px] border p-4 transition-opacity ${k.card}
              ${isActing ? "pointer-events-none opacity-50" : ""}
            `}
          >
            {/* Lead identity + status */}
            <header className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h4
                  className={`truncate text-[16px] font-semibold leading-snug tracking-[-0.01em] ${k.label}`}
                >
                  {r.leadName || "Lead"}
                </h4>
                <p className={`mt-0.5 text-[13px] ${k.labelTertiary}`}>
                  #{r.leadSrNo || r.leadId}
                </p>
              </div>
              <span
                className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-semibold tracking-[0.01em] ${statusInfo.color}`}
              >
                {statusInfo.label}
              </span>
            </header>

            {/* When */}
            <div className={`mt-3 flex items-center gap-2 text-[14px] ${k.labelSecondary}`}>
              <FaCalendarAlt className="h-3 w-3 shrink-0" />
              <span className="tracking-[-0.01em]">{formatIST(r.remindAt)}</span>
            </div>

            {/* Note */}
            {r.note && (
              <p className={`mt-2 text-[14px] leading-relaxed ${k.labelSecondary}`}>
                {r.note}
              </p>
            )}

            {/* Meta */}
            <div
              className={`mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] ${k.labelTertiary}`}
            >
              <span className="capitalize">{r.reminderType?.replace(/_/g, " ")}</span>
              <span aria-hidden>&middot;</span>
              <span>Created {formatIST(r.createdAt)}</span>
            </div>

            {/* Actions — 44pt targets */}
            <div className="mt-4 flex gap-2.5">
              {isDeleting ? (
                <>
                  <button
                    type="button"
                    onClick={() => handleDelete(r.id)}
                    disabled={isActing}
                    className="min-h-[44px] flex-1 rounded-[12px] bg-[#FF453A] text-[14px] font-semibold tracking-[-0.01em] text-white transition-all active:scale-[0.97] cursor-pointer"
                  >
                    {isActing ? "Deleting…" : "Confirm Delete"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(null)}
                    className={`min-h-[44px] flex-1 rounded-[12px] text-[14px] font-medium tracking-[-0.01em] transition-all active:scale-[0.97] cursor-pointer ${k.fill} ${k.label}`}
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => handleComplete(r.id)}
                    disabled={isActing}
                    className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-[12px] bg-[#30D158]/12 text-[14px] font-semibold tracking-[-0.01em] text-[#30D158] transition-all active:scale-[0.97] cursor-pointer"
                  >
                    <FaCheck className="h-2.5 w-2.5" />
                    {isActing ? "…" : "Complete"}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(r.id)}
                    className="flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-[12px] bg-[#FF453A]/10 text-[14px] font-semibold tracking-[-0.01em] text-[#FF453A] transition-all active:scale-[0.97] cursor-pointer"
                  >
                    <FaTrash className="h-2.5 w-2.5" />
                    Delete
                  </button>
                </>
              )}
            </div>
          </article>
        );
      })}

      {/* Load more */}
      {hasMore && (
        <button
          type="button"
          onClick={() => fetchReminders(page + 1, true)}
          disabled={loadingMore}
          className={`
            flex min-h-[48px] w-full items-center justify-center gap-2 rounded-[14px]
            text-[15px] font-semibold tracking-[-0.01em] transition-all
            active:scale-[0.98] cursor-pointer ${k.fill}
          `}
          style={{ color: k.tint }}
        >
          <FaChevronDown className="h-2.5 w-2.5" />
          {loadingMore ? "Loading…" : "Load more"}
        </button>
      )}
    </div>
  );
}
