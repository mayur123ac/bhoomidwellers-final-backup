"use client";

// The lead's "CP Feedback" panel: feedback about the Channel Partner who
// brought this lead, and the Sourcing Manager's replies. Replaces the earlier
// mock (SourcingManagerChat) that showed hard-coded sample messages.

import { FaChevronLeft, FaUserTie } from "react-icons/fa";
import CpFeedbackThread from "@/components/cpFeedback/CpFeedbackThread";
import { canCreateCpFeedbackClient } from "@/components/cpFeedback/useCpFeedback";
import type { LeadUser } from "./types";

interface Props {
  lead: { id?: number | string; name?: string; sr_no?: number | string; cp_name?: string; cpName?: string; channel_partner_name?: string };
  currentUser: LeadUser;
  isDark: boolean;
  theme: { text?: string; textFaint?: string };
  onBack: () => void;
}

export default function LeadCpFeedbackPanel({ lead, currentUser, isDark, theme, onBack }: Props) {
  const leadId = Number(lead?.id) || null;
  const leadLabel = `${lead?.name || "Lead"} #${lead?.sr_no || lead?.id}`;
  const cpName = lead?.cp_name || lead?.cpName || lead?.channel_partner_name || null;

  return (
    <div className={`flex flex-col h-full min-h-[500px] rounded-xl border overflow-hidden ${isDark ? "border-white/[0.06] bg-[#121215]" : "border-gray-200/60 bg-[#FAFAFD]"}`}>
      <div className={`flex items-center gap-3 px-4 py-3 border-b flex-shrink-0 ${isDark ? "bg-[#1A1A1E] border-white/[0.06]" : "bg-white border-black/[0.06]"}`}>
        <button
          type="button"
          onClick={onBack}
          className={`w-7 h-7 flex-shrink-0 flex items-center justify-center rounded-full border transition-all cursor-pointer active:scale-95 ${isDark ? "border-white/10 text-gray-400 hover:bg-white/5" : "border-gray-200 text-gray-500 hover:bg-gray-50"}`}
          title="Back to Deal Stage"
          aria-label="Back to Deal Stage"
        >
          <FaChevronLeft className="text-[10px] -ml-px" />
        </button>
        <span className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 ${isDark ? "bg-amber-500/15 text-amber-400" : "bg-amber-50 text-amber-600"}`}>
          <FaUserTie className="text-[11px]" />
        </span>
        <div className="min-w-0">
          <h3 className={`text-[13px] font-bold tracking-tight truncate ${theme.text}`}>CP Feedback</h3>
          <p className={`text-[10px] font-medium truncate ${theme.textFaint}`}>
            {leadLabel}{cpName ? ` · CP: ${cpName}` : ""}
          </p>
        </div>
      </div>
      <div className="flex-1 min-h-0 flex flex-col">
        <CpFeedbackThread
          scope={leadId ? { leadId } : null}
          isDark={isDark}
          createLeadId={leadId && canCreateCpFeedbackClient(currentUser?.role) ? leadId : null}
        />
      </div>
    </div>
  );
}
