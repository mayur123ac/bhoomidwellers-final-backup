"use client";

import { useState, useEffect } from "react";
import { FaClock, FaTimes, FaCheckCircle, FaPhoneAlt, FaUser, FaRupeeSign, FaBuilding } from "react-icons/fa";

export type OverdueReminder = {
  id: number;
  leadId: number;
  leadName?: string;
  leadPhone?: string;
  leadSrNo?: number;
  leadBudget?: string;
  leadConfiguration?: string;
  leadPropertyType?: string;
  assignedUserId: number;
  assignedUserName?: string;
  createdByName: string;
  reminderType: string;
  note: string | null;
  remindAt: string;
  status: string;
  createdAt: string;
};

type Props = {
  reminders: OverdueReminder[];
  isDark: boolean;
  onMarkComplete: (id: number) => void;
  onDismiss: () => void;
  onOpenLead?: (leadId: number) => void;
};

function formatDateTime(iso: string) {
  try {
    return new Date(iso).toLocaleString("en-IN", {
      day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: true,
    });
  } catch { return iso; }
}

function timeAgoLabel(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return "upcoming";
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m overdue`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h overdue`;
  const days = Math.floor(hrs / 24);
  return `${days}d overdue`;
}

// ── Design tokens ───────────────────────────────────────────────────────────
// iOS semantic colours; 44pt minimum targets; SF Pro type scale.
function useTokens(isDark: boolean) {
  return {
    tint: isDark ? "#D946A8" : "#9E217B",
    label: isDark ? "text-white" : "text-black",
    labelSecondary: isDark ? "text-[#EBEBF5]/60" : "text-[#3C3C43]/60",
    labelTertiary: isDark ? "text-[#EBEBF5]/30" : "text-[#3C3C43]/30",
    sheet: isDark ? "bg-[#1C1C1E] border-white/10" : "bg-white border-black/[0.08]",
    groupedBg: isDark ? "bg-black" : "bg-[#F2F2F7]",
    tile: isDark ? "bg-[#2C2C2E] border-white/[0.06]" : "bg-white border-black/[0.05]",
    fill: isDark ? "bg-[#767680]/24" : "bg-[#767680]/12",
    fillStrong: isDark ? "bg-[#767680]/36" : "bg-[#767680]/20",
    separator: isDark ? "border-white/10" : "border-black/[0.08]",
  };
}

/** One labelled fact about the lead. Stacks to a single column on narrow phones. */
function DetailTile({
  icon, label, value, iconColor, k,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  iconColor: string;
  k: ReturnType<typeof useTokens>;
}) {
  return (
    <div className={`flex items-center gap-3 rounded-[14px] border px-3.5 py-3 ${k.tile}`}>
      <span className="flex h-7 w-7 shrink-0 items-center justify-center" style={{ color: iconColor }}>
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <p className={`text-[12px] leading-tight ${k.labelTertiary}`}>{label}</p>
        <p className={`mt-0.5 truncate text-[15px] font-semibold tracking-[-0.01em] ${k.label}`}>
          {value}
        </p>
      </div>
    </div>
  );
}

export default function ReminderDuePopup({ reminders, isDark, onMarkComplete, onDismiss, onOpenLead }: Props) {
  const [currentIdx, setCurrentIdx] = useState(0);

  // Clamp index when parent removes a completed reminder from the array
  useEffect(() => {
    if (reminders.length > 0 && currentIdx >= reminders.length) {
      setCurrentIdx(reminders.length - 1);
    }
  }, [reminders.length, currentIdx]);

  if (reminders.length === 0) return null;

  const safeIdx = Math.min(currentIdx, reminders.length - 1);
  const r = reminders[safeIdx];
  const total = reminders.length;
  const overdue = timeAgoLabel(r.remindAt);

  const handleComplete = () => {
    onMarkComplete(r.id);
    // Parent removes this reminder from the array; useEffect clamps the index
  };

  const handleNext = () => {
    if (currentIdx < total - 1) setCurrentIdx(prev => prev + 1);
  };
  const handlePrev = () => {
    if (currentIdx > 0) setCurrentIdx(prev => prev - 1);
  };

  const k = useTokens(isDark);
  const isOverdue = overdue.includes("overdue");

  return (
    <div className="fixed inset-0 z-[999] flex items-end justify-center sm:items-center sm:p-6">
      {/* Scrim */}
      <div
        className="absolute inset-0 animate-fadeIn"
        style={{
          background: isDark ? "rgba(0,0,0,0.58)" : "rgba(0,0,0,0.32)",
          backdropFilter: "blur(20px) saturate(140%)",
          WebkitBackdropFilter: "blur(20px) saturate(140%)",
        }}
      />

      {/* Sheet: bottom sheet on phones, centred dialog from sm up.
          The whole thing scrolls so nothing is unreachable on short screens. */}
      <div
        className={`
          relative flex w-full flex-col overflow-hidden border
          max-h-[92dvh] rounded-t-[22px]
          sm:max-h-[88vh] sm:w-[520px] sm:rounded-[20px]
          ${k.sheet}
        `}
        style={{
          boxShadow: isDark
            ? "0 -8px 48px rgba(0,0,0,0.65)"
            : "0 12px 56px rgba(0,0,0,0.2), 0 2px 8px rgba(0,0,0,0.06)",
        }}
      >
        {/* Grabber — phones only */}
        <div className="flex justify-center pt-2.5 pb-1 sm:hidden">
          <div className={`h-[5px] w-9 rounded-full ${k.fillStrong}`} />
        </div>

        {/* Scrollable body */}
        <div
          className="flex-1 overflow-y-auto overscroll-contain"
          style={{ WebkitOverflowScrolling: "touch" }}
        >
          {/* ── Alert header ───────────────────────────────────────── */}
          <div className="flex flex-col items-center px-6 pt-5 pb-6 text-center sm:pt-8">
            {/* Icon: one calm ring, not a strobing ping */}
            <div className="relative mb-4">
              <div
                className="flex h-16 w-16 items-center justify-center rounded-full"
                style={{
                  background: k.tint,
                  boxShadow: `0 8px 28px ${k.tint}59`,
                }}
              >
                <FaClock className="h-7 w-7 text-white" />
              </div>
              <div
                className="absolute inset-0 animate-ping rounded-full border-2 opacity-40"
                style={{ borderColor: k.tint, animationDuration: "2.5s" }}
              />
            </div>

            <h1
              className={`text-[24px] font-bold leading-tight tracking-[-0.02em] sm:text-[26px] ${k.label}`}
            >
              Follow-up Reminder
            </h1>

            {/* Status capsule — colour carries the urgency, weight stays calm */}
            <span
              className={`
                mt-2.5 rounded-full px-3 py-1 text-[13px] font-semibold tracking-[-0.01em]
                ${isOverdue ? "bg-[#FF453A]/12 text-[#FF453A]" : "bg-[#FF9F0A]/12 text-[#FF9F0A]"}
              `}
            >
              {overdue}
            </span>

            {/* Close — 44pt target, pinned top-right of the sheet */}
            <button
              onClick={onDismiss}
              aria-label="Dismiss"
              className={`
                absolute right-4 top-4 flex h-9 w-9 items-center justify-center rounded-full
                transition-all active:scale-90 cursor-pointer hover:opacity-70
                ${k.fill} ${k.labelSecondary} sm:right-5 sm:top-5
              `}
            >
              <FaTimes className="h-3 w-3" />
            </button>
          </div>

          {/* ── Lead card ──────────────────────────────────────────── */}
          <div className={`border-t px-5 py-5 ${k.separator} ${k.groupedBg}`}>
            {/* Identity */}
            <div className="mb-4">
              <p className={`text-[12px] font-semibold tracking-[0.02em] ${k.labelTertiary}`}>
                LEAD #{r.leadSrNo || r.leadId}
              </p>
              <h2
                className={`mt-1 text-[22px] font-bold leading-tight tracking-[-0.02em] ${k.label}`}
              >
                {r.leadName || "Unknown Lead"}
              </h2>
            </div>

            {/* Facts: 1 column on small phones so nothing truncates to nonsense */}
            <div className="grid grid-cols-1 gap-2.5 min-[380px]:grid-cols-2">
              <DetailTile
                k={k}
                iconColor="#30D158"
                icon={<FaPhoneAlt className="h-3.5 w-3.5" />}
                label="Phone"
                /* Realtime events carry no phone (0a-1A); the number comes from the policy-masked list read, or from the lead. */
                value={r.leadPhone || "Open the lead"}
              />
              <DetailTile
                k={k}
                iconColor="#FF9F0A"
                icon={<FaRupeeSign className="h-3.5 w-3.5" />}
                label="Budget"
                value={r.leadBudget || "N/A"}
              />
              <DetailTile
                k={k}
                iconColor="#0A84FF"
                icon={<FaBuilding className="h-3.5 w-3.5" />}
                label="Configuration"
                value={r.leadConfiguration || r.leadPropertyType || "N/A"}
              />
              <DetailTile
                k={k}
                iconColor={k.tint}
                icon={<FaUser className="h-3.5 w-3.5" />}
                label="Set by"
                value={r.createdByName}
              />
            </div>

            {/* Note */}
            {r.note && (
              <div className={`mt-2.5 rounded-[14px] border px-3.5 py-3 ${k.tile}`}>
                <p className={`text-[12px] leading-tight ${k.labelTertiary}`}>Reason / Note</p>
                <p className={`mt-1 text-[15px] leading-relaxed ${k.label}`}>{r.note}</p>
              </div>
            )}

            {/* Scheduled time */}
            <div
              className="mt-2.5 flex items-center gap-2.5 rounded-[14px] px-3.5 py-3"
              style={{ background: `${k.tint}14` }}
            >
              <FaClock className="h-3.5 w-3.5 shrink-0" style={{ color: k.tint }} />
              <p className="text-[14px] font-medium tracking-[-0.01em]" style={{ color: k.tint }}>
                Scheduled {formatDateTime(r.remindAt)}
              </p>
            </div>
          </div>

          {/* ── Pagination ─────────────────────────────────────────── */}
          {total > 1 && (
            <div
              className={`flex items-center justify-between border-t px-5 py-3 ${k.separator} ${k.groupedBg}`}
            >
              <button
                onClick={handlePrev}
                disabled={currentIdx === 0}
                className={`
                  min-h-[44px] px-2 text-[15px] font-medium tracking-[-0.01em] transition-opacity
                  ${currentIdx === 0 ? `cursor-not-allowed ${k.labelTertiary}` : "cursor-pointer active:opacity-60"}
                `}
                style={currentIdx === 0 ? undefined : { color: k.tint }}
              >
                &larr; Previous
              </button>
              <p className={`text-[13px] font-medium tabular-nums ${k.labelSecondary}`}>
                {currentIdx + 1} of {total}
              </p>
              <button
                onClick={handleNext}
                disabled={currentIdx >= total - 1}
                className={`
                  min-h-[44px] px-2 text-[15px] font-medium tracking-[-0.01em] transition-opacity
                  ${currentIdx >= total - 1 ? `cursor-not-allowed ${k.labelTertiary}` : "cursor-pointer active:opacity-60"}
                `}
                style={currentIdx >= total - 1 ? undefined : { color: k.tint }}
              >
                Next &rarr;
              </button>
            </div>
          )}
        </div>

        {/* ── Actions — pinned, never scrolls out of reach ─────────── */}
        <div
          className={`flex flex-col gap-2.5 border-t px-5 pt-4 sm:flex-row sm:items-center ${k.separator} ${k.sheet}`}
          style={{ paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}
        >
          <button
            onClick={handleComplete}
            className="flex min-h-[50px] flex-1 items-center justify-center gap-2 rounded-[14px] bg-[#30D158] text-[16px] font-semibold tracking-[-0.01em] text-white transition-all active:scale-[0.98] cursor-pointer"
            style={{ boxShadow: "0 4px 16px rgba(48,209,88,0.3)" }}
          >
            <FaCheckCircle className="h-4 w-4" />
            Mark Complete
          </button>

          {onOpenLead && (
            <button
              onClick={() => onOpenLead(r.leadId)}
              className={`min-h-[50px] flex-1 rounded-[14px] text-[16px] font-semibold tracking-[-0.01em] transition-all active:scale-[0.98] cursor-pointer ${k.fill}`}
              style={{ color: k.tint }}
            >
              Open Lead
            </button>
          )}

          <button
            onClick={onDismiss}
            className={`
              min-h-[50px] rounded-[14px] px-5 text-[16px] font-medium tracking-[-0.01em]
              transition-all active:scale-[0.98] cursor-pointer sm:min-h-[50px]
              ${k.labelSecondary} hover:opacity-70
            `}
          >
            Later
          </button>
        </div>
      </div>
    </div>
  );
}
