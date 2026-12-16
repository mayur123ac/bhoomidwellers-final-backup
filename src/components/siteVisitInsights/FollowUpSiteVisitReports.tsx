"use client";

// Submitted Site Visit Reports inside Follow-ups: latest by default, earlier
// ones selectable. Read-only. The API does the access control, including which
// financial and internal fields this viewer receives; drafts are dropped here.

import { useCallback, useEffect, useState } from "react";
import ReportSections from "./ReportSections";
import { buildReportSections, formatReportDate } from "@/lib/siteVisitReportView";
import type { ReportDto } from "@/lib/siteVisitInsightsDb";
import * as SV from "@/lib/siteVisitInsights";

interface Props {
  leadId: number;
  /** Changes when the timeline changes; submitting a report adds a timeline note. */
  refreshKey: number;
  theme: { text?: string; textMuted?: string; textFaint?: string; accentText?: string; fupSalesform?: string };
  formatDate: (d: string) => string;
  /** When true, renders without the chat-bubble wrapper (for use in panel tabs). */
  noBubble?: boolean;
}

export default function FollowUpSiteVisitReports({ leadId, refreshKey, theme, formatDate, noBubble }: Props) {
  const [data, setData] = useState<{ leadId: number; reports: ReportDto[] } | null>(null);
  const [projects, setProjects] = useState<{ id: number; name: string }[]>([]);
  const [failed, setFailed] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(true);

  // Returns the display-ready project name for a report:
  //   • Use the stored name if it is set and not the "Manual" placeholder
  //   • Otherwise look up by projectId in the fetched org projects
  //   • Fall back to the first org project if still unresolved
  const resolveProjectName = useCallback((report: ReportDto["report"]): string => {
    const stored = (report.projectName ?? "").trim();
    if (stored && stored.toLowerCase() !== "manual") return stored;
    const byId = report.projectId != null
      ? projects.find((p) => p.id === report.projectId)?.name
      : undefined;
    return byId ?? projects[0]?.name ?? stored;
  }, [projects]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const [res, optRes] = await Promise.all([
        fetch(`/api/leads/${leadId}/site-visit-reports`, { cache: "no-store", signal }),
        fetch(`/api/site-visit-reports/options`, { cache: "no-store", signal }),
      ]);
      // Roles without access to visit reports simply see nothing here.
      if (res.status === 401 || res.status === 403 || res.status === 404) { setData(null); setFailed(false); return; }
      const body = await res.json();
      if (!res.ok || !body?.success) throw new Error("load failed");
      const reports: ReportDto[] = (body.data?.reports ?? []).filter((r: ReportDto) => r.status === "submitted");
      setData({ leadId, reports });
      setFailed(false);
      // Silently update projects list; ignore options failure (not critical)
      if (optRes.ok) {
        const optBody = await optRes.json().catch(() => null);
        if (optBody?.success && Array.isArray(optBody.data?.projects)) {
          setProjects(optBody.data.projects);
        }
      }
    } catch {
      if (!signal?.aborted) setFailed(true);
    }
  }, [leadId]);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load, refreshKey]);

  if (failed) {
    return (
      <p role="alert" className={`text-[11px] ${theme.textFaint}`}>
        Couldn&apos;t load site visit reports.{" "}
        <button type="button" className="underline font-semibold" onClick={() => void load()}>Retry</button>
      </p>
    );
  }
  // Never show one lead's reports under another while the next lead loads.
  if (!data || data.leadId !== leadId) return null;
  if (data.reports.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center text-center py-10 px-4 min-h-[180px] w-full">
        <div
          className={`w-10 h-10 rounded-[12px] border flex items-center justify-center mb-3  border-black/5 dark:border-white/10"}`}
        >
          <svg
            className={`w-4 h-4 ${theme.textMuted || theme.textFaint}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="9" y1="13" x2="15" y2="13" />
            <line x1="9" y1="17" x2="13" y2="17" />
          </svg>
        </div>
        <p className={`text-[13px] font-semibold tracking-tight ${theme.text || ""}`}>
          No SM Feedback Available
        </p>
        <p className={`text-[11px] font-medium mt-1 max-w-[260px] leading-relaxed ${theme.textMuted || theme.textFaint}`}>
          Sales manager feedback and visit notes will appear here once submitted.
        </p>
      </div>
    );
  }

  const { reports } = data;
  const current = reports.find((r) => r.id === selectedId) ?? reports[0];
  // Normalise the project name before building sections: replace the "Manual"
  // placeholder (stored before the form was locked to the org's inventory project)
  // with the actual project name fetched from the options API.
  const reportWithProject = { ...current.report, projectName: resolveProjectName(current.report) };
  const sections = buildReportSections(reportWithProject, { audience: "staff", supervisorName: current.supervisorName });

  const inner = (
    <>
      <div className="flex justify-between items-center mb-1 gap-3">
        <p className={`text-[10px] ${theme.textFaint}`}>
          Submitted by {current.createdBy.name}
          {current.submittedAt ? ` · ${formatDate(String(current.submittedAt))}` : ""}
        </p>
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className={`text-[10px] font-semibold cursor-pointer underline ${theme.textMuted}`}>
          {expanded ? "Collapse" : "Expand"}
        </button>
      </div>
      {reports.length > 0 && (
        <div role="tablist" aria-label="Visit reports" className="flex gap-2 overflow-x-auto pb-2 mb-2 custom-scrollbar">
          {reports.map((r, i) => {
            const active = r.id === current.id;
            const pName = resolveProjectName(r.report);
            return (
              <button
                key={r.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={[pName, r.createdBy.name].filter(Boolean).join(" · ")}
                onClick={() => { setSelectedId(r.id); setExpanded(true); }}
                className={`shrink-0 rounded-xl border px-3 py-1.5 text-left cursor-pointer transition-colors ${active
                  ? "border-[#9E217B] bg-[#9E217B]/10"
                  : "border-current/15 hover:bg-current/5"}`}
              >
                <span className={`block text-[11px] font-semibold ${theme.text ?? ""}`}>
                  {formatReportDate(r.report.visitDate)}
                  {i === 0 && <span className="ml-1.5 rounded-full bg-[#9E217B] px-1.5 py-px text-[9px] text-white">Latest</span>}
                </span>
                <span className={`block text-[10px] ${theme.textMuted ?? ""}`}>{r.createdBy.name.split(" ")[0]}</span>
              </button>
            );
          })}
        </div>
      )}

      {expanded && current.internalVisible !== false && (
        <div className="mb-2 rounded-xl border border-[#9E217B]/30 bg-[#9E217B]/5 p-3">
          <h5 className={`text-[11px] font-semibold uppercase tracking-wide mb-2 ${theme.textMuted ?? ""}`}>SM Feedback</h5>
          <dl className="flex flex-col gap-1.5 text-[12px]">
            {[
              ["How did it go?", current.report.smAssessment ? SV.labelOf(SV.ASSESSMENTS, current.report.smAssessment) : ""],
              ["Objections", (current.report.objections ?? []).map((o) => o === "other" && current.report.objectionOther ? current.report.objectionOther : SV.labelOf(SV.OBJECTIONS, o)).join(", ")],
              ["Comments", current.report.smComments],
            ].map(([label, value]) => (
              <div key={label} className="flex gap-2">
                <dt className={`w-24 shrink-0 ${theme.textMuted ?? ""}`}>{label}</dt>
                <dd className={`min-w-0 flex-1 whitespace-pre-wrap break-words ${theme.text ?? ""}`}>{value || "—"}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {expanded && <ReportSections sections={sections} labelClass={theme.textFaint ?? ""} valueClass={theme.text ?? ""} />}
    </>
  );

  if (noBubble) {
    return <div data-testid="followup-site-visit-report">{inner}</div>;
  }

  return (
    <div className="flex justify-start" data-testid="followup-site-visit-report">
      <div className={`rounded-xl rounded-tl-none p-3 w-full max-w-[95%] shadow-md ${theme.fupSalesform}`}>
        {inner}
      </div>
    </div>
  );
}
