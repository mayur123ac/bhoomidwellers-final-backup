"use client";
// Inline notice shown in the walk-in enquiry form when the POST does not
// succeed. Driven by interpretEnquirySubmitError (lib/enquirySubmitOutcome.ts).
//   duplicate → what already exists + "Open existing lead" (only when allowed)
//   retry     → nothing was saved; "Try again" after the suggested wait
//   error     → plain message
import { useEffect, useState } from "react";
import type { EnquirySubmitOutcome } from "@/lib/enquirySubmitOutcome";

export function formatLeadCreatedAt(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
}

type Props = {
  outcome: EnquirySubmitOutcome;
  isDark?: boolean;
  onOpenLead?: (leadId: number) => void;
  onRetry?: () => void;
  onDismiss?: () => void;
};

export default function EnquirySubmitNotice({ outcome, isDark = false, onOpenLead, onRetry, onDismiss }: Props) {
  const initialWait = outcome.kind === "retry" ? Math.max(0, Math.ceil(outcome.retryAfterSeconds)) : 0;
  const [wait, setWait] = useState(initialWait);
  useEffect(() => { setWait(initialWait); }, [outcome, initialWait]);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const tone =
    outcome.kind === "duplicate"
      ? isDark ? "border-amber-500/40 bg-amber-500/10 text-amber-100" : "border-amber-300 bg-amber-50 text-amber-900"
      : outcome.kind === "retry"
        ? isDark ? "border-sky-500/40 bg-sky-500/10 text-sky-100" : "border-sky-300 bg-sky-50 text-sky-900"
        : isDark ? "border-red-500/40 bg-red-500/10 text-red-100" : "border-red-300 bg-red-50 text-red-900";

  const btn = `px-4 py-2 rounded-lg text-[12px] font-bold uppercase tracking-wider transition-colors disabled:opacity-50 disabled:cursor-not-allowed`;

  return (
    <div role="alert" data-testid="enquiry-submit-notice" data-kind={outcome.kind}
      className={`w-full rounded-xl border px-4 py-3 text-[13px] flex flex-col sm:flex-row sm:items-center gap-3 ${tone}`}>
      <div className="flex-1 min-w-0">
        <p className="font-semibold">{outcome.message}</p>
        {outcome.kind === "duplicate" && outcome.lead && (
          <p className="mt-0.5 opacity-80" data-testid="duplicate-lead-details">
            {`Lead #${outcome.lead.leadNumber ?? outcome.lead.leadId}`}
            {formatLeadCreatedAt(outcome.lead.createdAt) && ` · created ${formatLeadCreatedAt(outcome.lead.createdAt)}`}
            {outcome.lead.assignedTo && ` · assigned to ${outcome.lead.assignedTo}`}
          </p>
        )}
        {outcome.kind === "retry" && (
          <p className="mt-0.5 opacity-80">Your enquiry was not saved.{wait > 0 ? ` You can retry in ${wait}s.` : ""}</p>
        )}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        {outcome.kind === "duplicate" && outcome.canOpen && outcome.lead && onOpenLead && (
          <button type="button" className={`${btn} bg-[#18392B] text-white hover:bg-[#204a37]`}
            onClick={() => onOpenLead(outcome.lead!.leadId)}>
            Open existing lead
          </button>
        )}
        {outcome.kind === "retry" && onRetry && (
          <button type="button" disabled={wait > 0} className={`${btn} bg-[#18392B] text-white hover:bg-[#204a37]`}
            onClick={onRetry}>
            Try again
          </button>
        )}
        {onDismiss && (
          <button type="button" aria-label="Dismiss" className={`${btn} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}
            onClick={onDismiss}>
            Dismiss
          </button>
        )}
      </div>
    </div>
  );
}
