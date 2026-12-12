"use client";

// A CP Feedback message that carries a Site Visit Report: tag, lead, a short
// summary, and the full report on demand.

import { useState } from "react";
import ReportSections from "@/components/siteVisitInsights/ReportSections";
import { formatReportDateTime } from "@/lib/siteVisitReportView";
import type { FeedbackEntryDto } from "./useCpFeedback";

export default function ReportMessage({ entry, isDark }: { entry: FeedbackEntryDto; isDark: boolean }) {
  const [open, setOpen] = useState(false);
  const report = entry.report!;
  const primary = isDark ? "text-white" : "text-[#1D1D1F]";
  const secondary = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const accent = isDark ? "text-[#FF3797]" : "text-[#9E217B]";

  return (
    <div className="mt-1.5" data-testid="report-message">
      <span className={`inline-block text-[10px] font-bold uppercase tracking-wide rounded-full px-2 py-0.5 ${isDark ? "bg-[#FF3797]/15" : "bg-[#9E217B]/10"} ${accent}`}>
        Site Visit Report
      </span>
      <p className={`mt-1.5 text-[14px] font-semibold break-words ${primary}`}>
        {[entry.lead.leadNo, entry.lead.name].filter(Boolean).join(" ")}
      </p>
      <p className={`text-[11px] ${secondary}`}>
        Submitted by {report.submittedBy}
        {report.submittedAt ? ` · ${formatReportDateTime(report.submittedAt)}` : ""}
        {report.updatedAt ? ` · Updated ${formatReportDateTime(report.updatedAt)}` : ""}
      </p>
      {!open && (
        <dl className="mt-1.5 flex flex-col gap-0.5">
          {report.summary.map((r) => (
            <div key={r.label} className="flex items-baseline gap-2 text-[12px]">
              <dt className={`w-[42%] flex-shrink-0 ${secondary}`}>{r.label}</dt>
              <dd className={`min-w-0 flex-1 break-words ${primary}`}>{r.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {open && (
        <div className="mt-2">
          <ReportSections sections={report.sections} labelClass={secondary} valueClass={primary} />
        </div>
      )}
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className={`mt-1.5 text-[12px] font-semibold underline cursor-pointer ${accent}`}>
        {open ? "Show less" : "View full report"}
      </button>
    </div>
  );
}
