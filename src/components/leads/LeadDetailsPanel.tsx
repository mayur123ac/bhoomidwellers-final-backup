"use client";

import { useState, useCallback, useRef, useEffect } from "react";
import {
  FaUser, FaCoins,
  FaDesktop, FaWhatsapp,
  FaChartBar, FaComments,
  FaBolt, FaPhone, FaComment, FaEnvelope, FaFolder, FaRobot,
  FaCheckCircle,
} from "react-icons/fa";
import dynamic from "next/dynamic";
import LeadDetailsHeader from "./LeadDetailsHeader";
import type { DealScoreData } from "./LeadDetailsHeader";
import LeadPersonalInfo from "./LeadPersonalInfo";
import LeadDealStagePanel from "./LeadDealStagePanel";
import LeadFollowUpPanel from "./LeadFollowUpPanel";
import LeadCpFeedbackPanel from "./LeadCpFeedbackPanel";
import LeadInteractionTimeline from "@/components/interactions/LeadInteractionTimeline";
import SiteVisitInsightsForm from "@/components/siteVisitInsights/SiteVisitInsightsForm";
import FollowUpSiteVisitReports from "@/components/siteVisitInsights/FollowUpSiteVisitReports";
import { useCpFeedbackUnread, canUseCpFeedbackClient } from "@/components/cpFeedback/useCpFeedback";
import type { LeadPermissions, LeadUser, LeadDetailsTheme } from "./types";

const LoanDealView = dynamic(() => import("@/components/LoanDealView"), { ssr: false });
const LoanDealForm = dynamic(() => import("@/components/LoanDealForm"), { ssr: false });
const CallingButtons = dynamic(() => import("@/components/CallingButtons"), { ssr: false });
const BolnaCallWidget = dynamic(() => import("@/components/BolnaCallWidget"), { ssr: false });
const ManualCallBubble = dynamic(() => import("@/components/ManualCallBubble"), { ssr: false });
const EmailTabContent = dynamic(() => import("@/components/leads/EmailTabContent"), { ssr: false });
const AiAgentTabContent = dynamic(() => import("@/components/leads/AiAgentTabContent"), { ssr: false });
const UpdatesFeed = dynamic(() => import("@/components/leads/UpdatesFeed"), { ssr: false });

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface LeadDetailsPanelProps extends LeadDetailsTheme {
  // Core
  lead: any;
  onLeadUpdate: (updater: (prev: any) => any) => void;
  currentUser: LeadUser;
  permissions: LeadPermissions;

  // Navigation
  onBack: () => void;

  // Data
  followUps: any[];
  bookingData: any;
  loanDealBooking: any;
  loanDealLatest: any;
  attView: any;

  // Callbacks
  onRefetch: () => void;
  onShowToast: (msg: string) => void;
  fetchLoanDealData: (leadId: number | string) => void;
  onSendFollowUp: (e: React.FormEvent<HTMLFormElement>) => void;
  onDeleteFollowUp: (id: string) => void;
  onRetryFollowUp: (msg: any) => void;
  canDeleteFollowUps: boolean;
  deletingFollowUpId: string | null;
  customNote: string;
  setCustomNote: (v: string) => void;

  // Actions
  onOpenBookingView: () => void;
  onOpenBookingForm: () => void;
  onOpenLostModal: () => void;
  onOpenReminderModal: () => void;
  onOpenWhatsApp: () => void;
  onRestore: () => void;
  onReopen: () => void;
  onDeleteLead?: () => void;

  // Site Visit & Customer Insights (formerly the Sales Form). The form loads and
  // saves its own reports; the panel only toggles it. (Prop names are unchanged.)
  showSalesForm: boolean;
  setShowSalesForm: (v: boolean) => void;

  // Loan form
  showLoanForm: boolean;
  setShowLoanForm: (v: boolean) => void;

  // Optional features
  showBolnaCall?: boolean;
  showCallingButtons?: boolean;
  showExtendedFields?: boolean;

  // Revisit data
  isReturningLead?: boolean;
  showPrevLead?: boolean;
  onTogglePrevLead?: () => void;
  isLoadingRevisit?: boolean;
  revisitHistory?: any;
  renderRevisitPanel?: () => React.ReactNode;

  // Render props
  renderBookingView?: () => React.ReactNode;
  renderAfterPersonalInfo?: () => React.ReactNode;

  formatDate: (d: string) => string;
}
// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Unread follow-up tracking — WhatsApp style
// ---------------------------------------------------------------------------

const FU_SEEN_KEY = (leadId: number | string) => `fu_seen_${leadId}`;

function getFuSeenTs(leadId: number | string): number {
  try { return parseInt(localStorage.getItem(FU_SEEN_KEY(leadId)) || "0", 10); }
  catch { return 0; }
}
function markFuSeen(leadId: number | string) {
  try { localStorage.setItem(FU_SEEN_KEY(leadId), String(Date.now())); }
  catch { /* storage unavailable */ }
}

// ---------------------------------------------------------------------------
// Follow-up Done! achievement popup
// ---------------------------------------------------------------------------

function FollowUpAchievement({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <div className="fixed inset-0 pointer-events-none z-[9999] flex items-end justify-center pb-28 sm:pb-20">
      <style>{`
        @keyframes fu-achievement-rise {
          0%   { opacity: 0; transform: translateY(32px) scale(0.82); }
          18%  { opacity: 1; transform: translateY(-6px) scale(1.06); }
          30%  { transform: translateY(0) scale(1); }
          72%  { opacity: 1; transform: translateY(0) scale(1); }
          100% { opacity: 0; transform: translateY(-18px) scale(0.95); }
        }
        @keyframes fu-confetti-1 { 0%{transform:translate(0,0) rotate(0deg);opacity:1} 100%{transform:translate(-28px,-54px) rotate(200deg);opacity:0} }
        @keyframes fu-confetti-2 { 0%{transform:translate(0,0) rotate(0deg);opacity:1} 100%{transform:translate(18px,-64px) rotate(-160deg);opacity:0} }
        @keyframes fu-confetti-3 { 0%{transform:translate(0,0) rotate(0deg);opacity:1} 100%{transform:translate(38px,-48px) rotate(120deg);opacity:0} }
        @keyframes fu-confetti-4 { 0%{transform:translate(0,0) rotate(0deg);opacity:1} 100%{transform:translate(-16px,-70px) rotate(-220deg);opacity:0} }
        @keyframes fu-confetti-5 { 0%{transform:translate(0,0) rotate(0deg);opacity:1} 100%{transform:translate(50px,-56px) rotate(180deg);opacity:0} }
        .fu-achievement { animation: fu-achievement-rise 2.4s cubic-bezier(.22,1,.36,1) forwards; }
        .fu-c1 { animation: fu-confetti-1 2s ease-out 0.1s forwards; }
        .fu-c2 { animation: fu-confetti-2 2s ease-out 0.2s forwards; }
        .fu-c3 { animation: fu-confetti-3 2s ease-out 0.05s forwards; }
        .fu-c4 { animation: fu-confetti-4 2s ease-out 0.15s forwards; }
        .fu-c5 { animation: fu-confetti-5 2s ease-out 0.25s forwards; }
      `}</style>
      <div className="relative">
        {/* Confetti particles */}
        <span className="fu-c1 absolute top-1 left-4 w-2.5 h-2.5 rounded-sm bg-yellow-400 opacity-0" />
        <span className="fu-c2 absolute top-0 right-6 w-2 h-2 rounded-full bg-green-400 opacity-0" />
        <span className="fu-c3 absolute top-2 right-2 w-3 h-1.5 rounded-sm bg-pink-400 opacity-0" />
        <span className="fu-c4 absolute top-1 left-10 w-2 h-2.5 rounded-sm bg-blue-400 opacity-0" />
        <span className="fu-c5 absolute top-0 left-1/2 w-2 h-2 rounded-full bg-orange-400 opacity-0" />
        {/* Badge */}
        <div className="fu-achievement flex items-center gap-3 pl-4 pr-5 py-3.5 rounded-2xl shadow-2xl border border-white/10"
          style={{ background: "linear-gradient(135deg, #1a7f4f 0%, #25D366 100%)" }}>
          <span className="w-10 h-10 rounded-full bg-white/20 flex items-center justify-center flex-shrink-0">
            <FaCheckCircle className="text-white text-xl" />
          </span>
          <div>
            <p className="font-bold text-white text-[15px] leading-tight">Follow-up Done!</p>
            <p className="text-green-100 text-[12px] mt-0.5">Great work! 🎉 Keep the momentum going.</p>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Calls tab: renders call-type follow-ups using the existing ManualCallBubble
// ---------------------------------------------------------------------------

function CallsContent({ followUps, isDark, theme, onRefetch, formatDate }: {
  followUps: any[]; isDark: boolean; theme: any; onRefetch: () => void; formatDate: (d: string) => string;
}) {
  const calls = (followUps ?? []).filter((f: any) => f.followUpType === "call");
  if (!calls.length) {
    return (
      <div className="flex flex-col items-center justify-center py-6 gap-1.5">
        <FaPhone className={`text-xl ${isDark ? "text-gray-600" : "text-gray-300"}`} />
        <p className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}>No calls logged yet</p>
        <p className={`text-[10px] ${isDark ? "text-gray-600" : "text-gray-300"}`}>Use Manual Call or Browser Call to initiate</p>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      {calls.map((call: any, i: number) => (
        <div key={call._id || i} className={`rounded-xl p-3 border ${isDark ? "bg-white/[0.03] border-white/10" : "bg-gray-50 border-gray-100"}`}>
          <div className="flex items-center justify-between mb-1.5 gap-2">
            <span className={`text-[11px] font-semibold ${isDark ? "text-gray-300" : "text-gray-700"}`}>
              {call.salesManagerName || "Staff"}
            </span>
            <span className={`text-[10px] flex-shrink-0 ${isDark ? "text-gray-500" : "text-gray-400"}`}>
              {formatDate(call.createdAt)}
            </span>
          </div>
          <ManualCallBubble
            message={call.message}
            createdAt={call.createdAt}
            textClass={theme.textMuted ?? ""}
            onRecordingDeleted={onRefetch}
          />
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Activity tabs (below Deal Stage panel)
// ---------------------------------------------------------------------------

const ACTIVITY_TABS = [
  { id: "updates", label: "Updates", icon: FaBolt, badge: 0, color: "text-amber-500" },
  { id: "calls", label: "Calls", icon: FaPhone, badge: 0, color: "text-gray-500" },
  { id: "sms", label: "SMS", icon: FaComment, badge: 0, color: "text-green-500" },
  { id: "email", label: "Email", icon: FaEnvelope, badge: 0, color: "text-blue-500" },
  { id: "files", label: "Files", icon: FaFolder, badge: 0, color: "text-orange-400" },
  { id: "whatsapp", label: "WhatsApp", icon: FaWhatsapp, badge: 0, color: "text-green-500" },
  { id: "aiagent", label: "AI Agent", icon: FaRobot, badge: 0, color: "text-purple-500" },
] as const;
type ActivityTab = typeof ACTIVITY_TABS[number]["id"];

export default function LeadDetailsPanel(props: LeadDetailsPanelProps) {
  const {
    lead, onLeadUpdate, currentUser, permissions,
    isDark, theme, onBack,
    followUps, bookingData, loanDealBooking, loanDealLatest, attView,
    onRefetch, onShowToast, fetchLoanDealData,
    onSendFollowUp, onDeleteFollowUp, onRetryFollowUp,
    canDeleteFollowUps, deletingFollowUpId,
    customNote, setCustomNote,
    onOpenBookingView, onOpenBookingForm,
    onOpenLostModal, onOpenReminderModal, onOpenWhatsApp,
    onRestore, onReopen, onDeleteLead,
    showSalesForm, setShowSalesForm,
    showLoanForm, setShowLoanForm,
    showBolnaCall, showCallingButtons, showExtendedFields,
    isReturningLead, showPrevLead, onTogglePrevLead, isLoadingRevisit, revisitHistory,
    renderRevisitPanel, renderBookingView, renderAfterPersonalInfo,
    formatDate,
  } = props;

  const [detailTab, setDetailTab] = useState<"personal" | "loan" | "smfeedback">("personal");
  const [rightPanel, setRightPanel] = useState<"dealstage" | "followups" | "smchat">("dealstage");
  const [activityTab, setActivityTab] = useState<ActivityTab>("updates");

  // ── Unread follow-up count (WhatsApp-style) ──────────────────────────────
  const [unreadFollowUps, setUnreadFollowUps] = useState(0);

  // Recompute unread whenever followUps list changes or the panel opens/closes
  useEffect(() => {
    if (rightPanel === "followups") {
      markFuSeen(lead.id);
      setUnreadFollowUps(0);
      return;
    }
    const seenTs = getFuSeenTs(lead.id);
    const count = followUps.filter((f: any) => {
      const ts = new Date(f.createdAt || f.created_at || 0).getTime();
      return ts > seenTs;
    }).length;
    setUnreadFollowUps(count);
  }, [followUps, lead.id, rightPanel]);

  // ── Achievement animation ─────────────────────────────────────────────────
  const [showAchievement, setShowAchievement] = useState(false);

  const triggerAchievement = useCallback(() => {
    setShowAchievement(true);
    setTimeout(() => setShowAchievement(false), 2500);
  }, []);

  // Wrapped onSendFollowUp — fires achievement after the form is submitted
  const handleSendFollowUp = useCallback((e: React.FormEvent<HTMLFormElement>) => {
    onSendFollowUp(e);
    triggerAchievement();
  }, [onSendFollowUp, triggerAchievement]);

  // Open follow-ups panel and mark as read
  const handleFollowUpsToggle = useCallback(() => {
    const nextPanel = rightPanel === "followups" ? "dealstage" : "followups";
    setRightPanel(nextPanel);
    if (nextPanel === "followups") {
      markFuSeen(lead.id);
      setUnreadFollowUps(0);
    }
  }, [rightPanel, lead.id]);
  // CP Feedback: only roles in the feature see the button (the API enforces it too).
  const canUseCpFeedback = canUseCpFeedbackClient(currentUser?.role) && lead?.source === "Channel Partner";
  const cpFeedbackUnread = useCpFeedbackUnread(canUseCpFeedback);

  // Derive a refresh signal for DealStageTimeline — increments when follow-ups
  // change (sales form submit, site visit schedule, etc.) so the pipeline re-fetches.
  const dealStageRefreshKey = followUps.length;

  // Deal stage score for the header ring — populated by DealStageTimeline's
  // onDataLoaded callback, eliminating the previous duplicate API fetch.
  const [dealStageData, setDealStageData] = useState<DealScoreData | null>(null);
  const handleDealStageLoaded = useCallback((data: { tracked: boolean; currentOrdinal: number }) => {
    setDealStageData({ tracked: data.tracked, currentOrdinal: data.currentOrdinal });
  }, []);

  // Refs for auto-scroll when switching to follow-ups / SM chat
  const rightColScrollRef = useRef<HTMLDivElement>(null); // the overflow-y-auto content div
  const rightColWrapRef = useRef<HTMLDivElement>(null);   // the full right column wrapper

  // When switching away from deal-stage: scroll to bottom on desktop (shows latest
  // messages + composer), or bring the right column into view on mobile.
  useEffect(() => {
    if (rightPanel === "dealstage") return;
    const t = setTimeout(() => {
      const isDesktop = typeof window !== "undefined" && window.innerWidth >= 1024;
      if (isDesktop) {
        if (rightColScrollRef.current) {
          rightColScrollRef.current.scrollTop = rightColScrollRef.current.scrollHeight;
        }
      } else {
        if (rightColWrapRef.current) {
          rightColWrapRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    }, 200);
    return () => clearTimeout(t);
  }, [rightPanel]);

  return (
    <div className="flex flex-col gap-2 animate-fadeIn">
      <style>{`
        @keyframes lp-left{from{opacity:0;transform:translateX(-16px)}to{opacity:1;transform:none}}
        @keyframes lp-right{from{opacity:0;transform:translateX(16px)}to{opacity:1;transform:none}}
        @keyframes lp-fade{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
        @keyframes lp-pop{from{opacity:0;transform:scale(.85)}to{opacity:1;transform:none}}
        .lp-left{animation:lp-left 450ms cubic-bezier(.22,1,.36,1) 80ms backwards}
        .lp-right{animation:lp-right 450ms cubic-bezier(.22,1,.36,1) 160ms backwards}
        .lp-fade{animation:lp-fade 300ms cubic-bezier(.22,1,.36,1) backwards}
        .lp-actions>button{transition:transform .2s,box-shadow .2s,background-color .2s,color .2s,border-color .2s;animation:lp-pop 350ms cubic-bezier(.34,1.56,.64,1) backwards}
        .lp-actions>button:nth-child(1){animation-delay:250ms}
        .lp-actions>button:nth-child(2){animation-delay:320ms}
        .lp-actions>button:nth-child(3){animation-delay:390ms}
        .lp-actions>button:hover{transform:translateY(-2px);box-shadow:0 4px 10px rgba(0,0,0,.12)}
        .lp-actions>button:active{transform:scale(.95)}
        @media (prefers-reduced-motion:reduce){.lp-left,.lp-right,.lp-fade,.lp-actions>button{animation:none}}
      `}</style>
      {/* ── Unified Header (identity + contact + metadata + actions) ── */}
      <LeadDetailsHeader
        lead={lead}
        permissions={permissions}
        bookingData={bookingData}
        dealStageData={dealStageData}
        isDark={isDark}
        theme={theme}
        onBack={onBack}
        onFillSalesform={() => { setShowSalesForm(true); setShowLoanForm(false); }}
        onTrackLoan={() => { setShowLoanForm(true); setShowSalesForm(false); }}
        onMarkClosing={onOpenBookingForm}
        onOpenLostModal={onOpenLostModal}
        onRestore={onRestore}
        onReopen={onReopen}
        onOpenBookingView={onOpenBookingView}
        onDeleteLead={onDeleteLead}
        onFollowUps={handleFollowUpsToggle}
        onFeedbackToSM={canUseCpFeedback ? () => setRightPanel(rightPanel === "smchat" ? "dealstage" : "smchat") : undefined}
        cpFeedbackUnread={cpFeedbackUnread.byLead[String(lead?.id)] ?? 0}
        followUpCount={followUps.length}
        followUpUnread={unreadFollowUps}
        formatDate={formatDate}
        isReturningLead={isReturningLead}
        showPrevLead={showPrevLead}
        onTogglePrevLead={onTogglePrevLead}
        isLoadingRevisit={isLoadingRevisit}
        revisitHistory={revisitHistory}
      />

      {/* Bolna call widget */}
      {showBolnaCall && (
        <BolnaCallWidget
          leadId={Number(lead.id)}
          leadName={lead.name}
          phone={lead.phone}
          userData={{ project: lead.propType || lead.configuration }}
          compact
        />
      )}

      {/* Mobile revisit toggle */}
      {isReturningLead && onTogglePrevLead && (
        <button
          type="button"
          onClick={onTogglePrevLead}
          disabled={isLoadingRevisit && !revisitHistory}
          className={`sm:hidden flex items-center justify-center gap-1.5 text-[11px] font-semibold px-3 py-2 rounded-lg border transition-colors cursor-pointer w-full disabled:opacity-50 disabled:cursor-wait ${showPrevLead ? "border-[rgba(5,150,105,0.5)] text-[#059669] bg-[rgba(5,150,105,0.10)]" : `${theme.tableBorder} ${theme.textMuted}`
            }`}
        >
          {isLoadingRevisit && !revisitHistory ? "Loading history\u2026" : showPrevLead ? "Hide Previous Lead Data" : "Show Previous Lead Data"}
        </button>
      )}

      {/* Revisit panel */}
      {isReturningLead && showPrevLead && renderRevisitPanel && renderRevisitPanel()}

      {/* ── Two-column layout ───────────────────────────────────── */}
      <div className="flex flex-col lg:flex-row gap-2 lg:h-[calc(100vh-180px)]">

        {/* ── LEFT COLUMN ──────────────────────────────────────── */}
        <div className="lp-left w-full lg:w-[44%] xl:w-[42%] flex flex-col gap-2 lg:h-full lg:min-h-0">

          {showSalesForm ? (
            /* Site Visit & Customer Insights (replaces the Sales Form) */
            <SiteVisitInsightsForm
              key={lead.id}
              leadId={Number(lead.id)}
              currentUserId={currentUser?.id ?? null}
              isDark={isDark}
              theme={theme}
              onClose={() => setShowSalesForm(false)}
              onSubmitted={(msg) => { onShowToast(msg); onRefetch(); }}
            />
          ) : showLoanForm ? (
            /* Loan Form */
            <LoanDealForm
              lead={lead}
              booking={loanDealBooking}
              loanUpdate={loanDealLatest}
              user={currentUser}
              isDark={isDark}
              t={theme}
              onCancel={() => setShowLoanForm(false)}
              onSuccess={() => {
                setShowLoanForm(false);
                onShowToast(`Loan & deal data saved for ${lead.name}`);
                fetchLoanDealData(lead.id);
                onRefetch();
              }}
            />
          ) : (
            /* Normal view: tabs + content + calling buttons */
            <div className="flex flex-col animate-fadeIn gap-2 lg:flex-1 lg:min-h-0">
              {/* Left column tabs */}
              <div className={`flex items-center gap-1 border p-0.5 rounded-lg flex-shrink-0 ${theme.tableWrap}`}>
                <button
                  onClick={() => setDetailTab("personal")}
                  className={`flex-1 py-1.5 text-[11px] sm:text-xs font-bold rounded-md transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${detailTab === "personal" ? theme.btnPrimary : `${theme.textMuted} hover:opacity-80`
                    }`}
                >
                  <FaUser className="text-[9px]" /> Personal Info
                </button>
                <button
                  onClick={() => setDetailTab("smfeedback")}
                  className={`flex-1 py-1.5 text-[11px] sm:text-xs font-bold rounded-md transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${detailTab === "smfeedback" ? theme.btnWarning : `${theme.textMuted} hover:opacity-80`
                    }`}
                >
                  <FaChartBar className="text-[9px]" /> SM Feedback
                </button>
                <button
                  onClick={() => setDetailTab("loan")}
                  className={`flex-1 py-1.5 text-[11px] sm:text-xs font-bold rounded-md transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${detailTab === "loan" ? theme.btnSecondary : `${theme.textMuted} hover:opacity-80`
                    }`}
                >
                  <FaCoins className="text-[9px]" /> Loan Tracking
                </button>


              </div>

              {/* Tab content */}
              {/* Tab content */}
              <div key={detailTab} className={`lp-fade flex-1 min-h-[300px] lg:min-h-0 overflow-y-auto custom-scrollbar rounded-xl p-3 shadow-lg border ${theme.chatPanel}`} style={theme.chatPanelGl}>
                {detailTab === "personal" ? (
                  <LeadPersonalInfo
                    lead={lead}
                    permissions={permissions}
                    loanDealLatest={loanDealLatest}
                    currentUser={currentUser}
                    isDark={isDark}
                    theme={theme}
                    onLeadUpdate={onLeadUpdate}
                    onShowToast={onShowToast}
                    showExtendedFields={showExtendedFields}
                    renderAfterPersonalInfo={renderAfterPersonalInfo}
                  />
                ) : detailTab === "smfeedback" ? (
                  <FollowUpSiteVisitReports
                    leadId={Number(lead.id)}
                    refreshKey={dealStageRefreshKey}
                    theme={theme}
                    formatDate={formatDate}
                    noBubble
                  />
                ) : (
                  <LoanDealView lead={lead} booking={loanDealBooking} loanUpdate={loanDealLatest} isDark={isDark} t={theme} />
                )}
              </div>

              {/* Calling action buttons — compact row */}
              <div className="lp-actions grid grid-cols-4 gap-1.5 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => { if (lead.phone) window.open(`tel:${lead.phone}`); setRightPanel("dealstage"); setActivityTab("calls"); }}
                  title="Browser Call"
                  aria-label="Browser Call"
                  className={`flex flex-col items-center justify-center rounded-lg border py-2 gap-0.5 transition-colors cursor-pointer text-[10px] ${isDark
                    ? "bg-purple-600/10 border-purple-500/30 hover:bg-purple-600 text-purple-400 hover:text-white"
                    : "bg-purple-600/10 border-purple-500/30 hover:bg-purple-600 text-purple-700 hover:text-white"
                    }`}
                >
                  <FaDesktop className="text-sm" />
                  <span className="font-bold">Browser</span>
                </button>
                {permissions.canWhatsApp && (
                  <button
                    type="button"
                    onClick={onOpenWhatsApp}
                    title="WhatsApp"
                    aria-label="WhatsApp"
                    className={`flex flex-col items-center justify-center rounded-lg border py-2 gap-0.5 transition-colors cursor-pointer text-[10px] ${isDark
                      ? "bg-green-600/10 border-green-500/30 hover:bg-green-600 text-green-400 hover:text-white"
                      : "bg-green-600/10 border-green-500/30 hover:bg-green-600 text-green-700 hover:text-white"
                      }`}
                  >
                    <FaWhatsapp className="text-sm" />
                    <span className="font-bold">WhatsApp</span>
                  </button>
                )}
                {showCallingButtons && (
                  <CallingButtons leadId={lead.id} phone={lead.phone} leadName={lead.name} isDark={isDark}
                    onCallInitiated={() => { setRightPanel("dealstage"); setActivityTab("calls"); }} />
                )}
              </div>
            </div>
          )}
        </div>

        {/* ── RIGHT COLUMN ─────────────────────────────────────── */}
        <div ref={rightColWrapRef} className="lp-right w-full lg:w-[56%] xl:w-[58%] flex flex-col gap-2 lg:h-full lg:min-h-0">
          {/* Right column tabs */}
          {/* <div className={`flex items-center gap-1 border p-0.5 rounded-lg flex-shrink-0 ${theme.tableWrap}`}>
            <button
              onClick={() => setRightPanel("dealstage")}
              className={`flex-1 py-1.5 text-[11px] sm:text-xs font-bold rounded-md transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${rightPanel === "dealstage" ? theme.btnPrimary : `${theme.textMuted} hover:opacity-80`
                }`}
            >
              <FaChartBar className="text-[9px]" /> Deal Stage
            </button>
            <button
              onClick={() => setRightPanel("followups")}
              className={`flex-1 py-1.5 text-[11px] sm:text-xs font-bold rounded-md transition-colors cursor-pointer flex items-center justify-center gap-1.5 ${rightPanel === "followups" ? theme.btnSecondary : `${theme.textMuted} hover:opacity-80`
                }`}
            >
              <FaComments className="text-[9px]" /> Follow-ups
              {followUps.length > 0 && (
                <span className={`text-[8px] px-1.5 py-0.5 rounded-full font-bold ${isDark ? "bg-[#9E217B]/30 text-[#d946a8]" : "bg-[#9E217B]/10 text-[#9E217B]"
                  }`}>
                  {followUps.length}
                </span>
              )}
            </button>
          </div> */}

          {/* Right column content */}
          <div ref={rightColScrollRef} key={rightPanel} className="lp-fade flex-1 min-h-[500px] lg:min-h-full overflow-y-auto custom-scrollbar">
            {rightPanel === "smchat" || rightPanel === "followups" ? (
              // One lead-scoped timeline for follow-ups, CP Feedback, reports and reminders.
              // Whether it is on is decided by the server (INTERACTIONS_API_ENABLED): while it is
              // off, `legacy` below renders exactly as before, and the two never show together.
              <LeadInteractionTimeline
                leadId={Number(lead.id) || null}
                currentUser={currentUser}
                isDark={isDark}
                composer="staff"
                // Below the lg breakpoint the right column stacks under the details and has no fixed
                // height, so the timeline needs its own: it then scrolls inside itself and keeps the
                // composer on screen. From lg up the column is the full-height pane it always was.
                heightClass="h-[75vh] lg:h-full"
                refreshSignal={followUps.length}
                frame={{
                  title: "Activity",
                  subtitle: `${lead?.name || "Lead"} #${lead?.sr_no || lead?.id}`,
                  onBack: () => setRightPanel("dealstage"),
                  backLabel: "Back to Deal Stage",
                }}
                legacy={rightPanel === "smchat" ? (
                  <LeadCpFeedbackPanel
                    lead={lead}
                    currentUser={currentUser}
                    isDark={isDark}
                    theme={theme}
                    onBack={() => setRightPanel("dealstage")}
                  />
                ) : (
                  <LeadFollowUpPanel
                    lead={lead}
                    followUps={followUps}
                    customNote={customNote}
                    setCustomNote={setCustomNote}
                    onSendNote={handleSendFollowUp}
                    onDeleteFollowUp={onDeleteFollowUp}
                    onRetryFollowUp={onRetryFollowUp}
                    canDeleteFollowUps={canDeleteFollowUps}
                    deletingFollowUpId={deletingFollowUpId}
                    attView={attView}
                    onRefetch={onRefetch}
                    onReminderClick={onOpenReminderModal}
                    isDark={isDark}
                    theme={theme}
                    formatDate={formatDate}
                    onClose={() => setRightPanel("dealstage")}
                  />
                )}
              />
            ) : (
              <div className="flex flex-col gap-2">
                <LeadDealStagePanel
                  leadId={Number(lead.id)}
                  isDark={isDark}
                  theme={theme}
                  userRole={currentUser.role}
                  refreshKey={dealStageRefreshKey}
                  onDataLoaded={handleDealStageLoaded}
                />

                {/* ── Activity tabs ─────────────────────────────── */}
                <div className={`rounded-xl border flex flex-col ${isDark ? "bg-[#141424] border-[#2a2a3a]" : "bg-white border-[#D1D5DB]"}`}>
                  {/* Tab bar */}


                  <div className="flex gap-0.5 overflow-x-auto px-2 pt-2 pb-1 custom-scrollbar flex-shrink-0">
                    {ACTIVITY_TABS.map((tab) => {
                      const Icon = tab.icon;
                      const active = activityTab === tab.id;
                      const disabled = ["sms", "files", "whatsapp"].includes(
                        String(tab.id).toLowerCase()
                      );

                      return (
                        <button
                          key={tab.id}
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            if (disabled) return;
                            setActivityTab(tab.id);
                          }}
                          title={disabled ? `${tab.label} is currently unavailable` : tab.label}
                          className={`relative flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold whitespace-nowrap transition-colors flex-shrink-0 ${disabled
                            ? "opacity-40 grayscale cursor-not-allowed pointer-events-auto"
                            : active
                              ? isDark
                                ? "bg-[#9E217B]/25 text-[#d946a8] cursor-pointer"
                                : "bg-[#9E217B]/10 text-[#9E217B] cursor-pointer"
                              : isDark
                                ? "text-gray-400 hover:text-gray-200 hover:bg-white/5 cursor-pointer"
                                : "text-gray-500 hover:text-gray-700 hover:bg-gray-100 cursor-pointer"
                            }`}
                        >
                          <Icon
                            className={`text-[11px] flex-shrink-0 ${disabled
                              ? "text-gray-400"
                              : active
                                ? ""
                                : tab.color
                              }`}
                          />

                          <span>{tab.label}</span>

                          {tab.badge > 0 && (
                            <span
                              className={`text-[9px] min-w-[14px] h-[14px] flex items-center justify-center rounded-full font-bold px-0.5 ${disabled
                                ? "bg-gray-400/10 text-gray-400"
                                : isDark
                                  ? "bg-[#9E217B]/30 text-[#d946a8]"
                                  : "bg-[#9E217B]/10 text-[#9E217B]"
                                }`}
                            >
                              {tab.badge}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Tab content */}
                  <div className="p-3">
                    {activityTab === "calls" ? (
                      <CallsContent
                        followUps={followUps}
                        isDark={isDark}
                        theme={theme}
                        onRefetch={onRefetch}
                        formatDate={formatDate}
                      />
                    ) : activityTab === "email" ? (
                      <EmailTabContent
                        leadId={Number(lead.id)}
                        leadEmail={lead.email ?? null}
                        leadName={lead.name ?? null}
                        followUps={followUps}
                        isDark={isDark}
                        theme={theme}
                        onRefetch={onRefetch}
                      />
                    ) : activityTab === "aiagent" ? (
                      <AiAgentTabContent
                        leadId={Number(lead.id)}
                        leadName={lead.name ?? null}
                        isDark={isDark}
                        onLeadNavigate={(id) => {
                          // Build the lead URL and open it; parent apps may handle this differently
                          const url = new URL(window.location.href);
                          url.searchParams.set("lead", String(id));
                          window.location.href = url.toString();
                        }}
                      />
                    ) : activityTab === "updates" ? (
                      <UpdatesFeed
                        leadId={Number(lead.id)}
                        followUps={followUps}
                        isDark={isDark}
                        theme={theme}
                        formatDate={formatDate}
                        refreshKey={followUps.length}
                      />
                    ) : (
                      <div className="flex items-center justify-center py-5 min-h-[80px]">
                        <p className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}>
                          No {ACTIVITY_TABS.find((t) => t.id === activityTab)?.label.toLowerCase()} yet
                        </p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Achievement popup — fires when a follow-up is successfully submitted */}
      <FollowUpAchievement show={showAchievement} />
    </div>
  );
}
