"use client";

// Labelled rows of a Site Visit Report, shared by the Follow-ups and CP Feedback cards.

import type { ReportSection } from "@/lib/siteVisitReportView";

export default function ReportSections({ sections, labelClass, valueClass }: {
  sections: ReportSection[]; labelClass: string; valueClass: string;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      {sections.map((s) => (
        <section key={s.title} aria-label={s.title}>
          <h4 className={`text-[10px] font-bold uppercase tracking-wide mb-1 ${valueClass}`}>{s.title}</h4>
          <dl className="flex flex-col gap-0.5">
            {s.rows.map((r) => (
              <div key={r.label} className="flex items-baseline gap-2 text-[11px]">
                <dt className={`font-semibold flex-shrink-0 w-[42%] ${labelClass}`}>{r.label}</dt>
                <dd className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${valueClass}`}>{r.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  );
}
