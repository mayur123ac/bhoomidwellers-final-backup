"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import {
  FaChevronLeft, FaPaperPlane, FaUserTie, FaUser,
} from "react-icons/fa";
import type { LeadUser } from "./types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ChatMessage {
  id: string;
  text: string;
  senderName: string;
  senderRole: string;
  direction: "outgoing" | "incoming";
  timestamp: Date;
}

interface Props {
  lead: any;
  currentUser: LeadUser;
  isDark: boolean;
  theme: Record<string, any>;
  onBack: () => void;
}

// ---------------------------------------------------------------------------
// Mock messages for visual development
// ---------------------------------------------------------------------------

function buildMockMessages(currentUser: LeadUser, lead: any): ChatMessage[] {
  const smName = lead.assignedTo || lead.assigned_to || "Sourcing Manager";
  const now = Date.now();
  return [
    {
      id: "mock-1",
      text: `Hi, I have a new lead — ${lead.name || "Client"} (${lead.configuration || "2 BHK"}, Budget: ${lead.salesBudget || lead.budget || "Not Disclosed"}). Please share feedback on the CP referral quality.`,
      senderName: currentUser.name || "You",
      senderRole: currentUser.role,
      direction: "outgoing",
      timestamp: new Date(now - 3600_000),
    },
    {
      id: "mock-2",
      text: "Thanks for the update. The CP has been active this quarter — their referrals have a good conversion rate. I'll follow up with them on this lead's specifics.",
      senderName: smName,
      senderRole: "Sourcing Manager",
      direction: "incoming",
      timestamp: new Date(now - 3000_000),
    },
    {
      id: "mock-3",
      text: "Great. The client mentioned they visited the site last month through a different CP. Could you verify the attribution?",
      senderName: currentUser.name || "You",
      senderRole: currentUser.role,
      direction: "outgoing",
      timestamp: new Date(now - 2400_000),
    },
  ];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTime(date: Date): string {
  return date.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true });
}

function formatRoleLabel(role: string): string {
  return role
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function SourcingManagerChat({ lead, currentUser, isDark, theme, onBack }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>(() => buildMockMessages(currentUser, lead));
  const [draft, setDraft] = useState("");
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-scroll on new messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }, [draft]);

  const canSend = draft.trim().length > 0;

  const handleSend = useCallback(() => {
    const text = draft.trim();
    if (!text) return;
    setMessages((prev) => [
      ...prev,
      {
        id: `local-${Date.now()}`,
        text,
        senderName: currentUser.name || "You",
        senderRole: currentUser.role,
        direction: "outgoing",
        timestamp: new Date(),
      },
    ]);
    setDraft("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [draft, currentUser]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const smName = lead.assignedTo || lead.assigned_to || "Sourcing Manager";
  const leadLabel = `${lead.name || "Lead"} #${lead.sr_no || lead.id}`;

  // Colors
  const headerBg = isDark ? "bg-[#1A1A1E]" : "bg-white";
  const headerBorder = isDark ? "border-white/[0.06]" : "border-black/[0.06]";
  const bubbleOut = isDark ? "bg-[#9E217B]/20 border-[#9E217B]/30" : "bg-[#9E217B]/8 border-[#9E217B]/15";
  const bubbleIn = isDark ? "bg-white/[0.06] border-white/[0.08]" : "bg-gray-50 border-gray-200/60";
  const composerBg = isDark ? "bg-[#1A1A1E]" : "bg-white";
  const inputBg = isDark ? "bg-white/[0.06] border-white/[0.08] text-gray-100 placeholder:text-gray-500" : "bg-gray-50 border-gray-200 text-gray-900 placeholder:text-gray-400";

  return (
    <div className={`flex flex-col h-full rounded-xl border overflow-hidden ${isDark ? "border-white/[0.06] bg-[#121215]" : "border-gray-200/60 bg-[#FAFAFD]"}`}>
      {/* ── Chat Header ── */}
      <div className={`flex items-center gap-3 px-4 py-3 border-b flex-shrink-0 ${headerBg} ${headerBorder}`}>
        <button
          type="button"
          onClick={onBack}
          className={`w-7 h-7 flex-shrink-0 flex items-center justify-center rounded-full border transition-all cursor-pointer active:scale-95 ${isDark ? "border-white/10 text-gray-400 hover:bg-white/5" : "border-gray-200 text-gray-500 hover:bg-gray-50"}`}
          title="Back to Deal Stage"
        >
          <FaChevronLeft className="text-[10px] -ml-px" />
        </button>

        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2">
            <span className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 ${isDark ? "bg-amber-500/15 text-amber-400" : "bg-amber-50 text-amber-600"}`}>
              <FaUserTie className="text-[11px]" />
            </span>
            <div className="min-w-0">
              <h3 className={`text-[13px] font-bold tracking-tight truncate ${theme.text}`}>
                Sourcing Manager Feedback
              </h3>
              <p className={`text-[10px] font-medium truncate ${theme.textFaint}`}>
                {leadLabel} &middot; CP: {lead.cp_name || lead.cpName || "—"}
              </p>
            </div>
          </div>
        </div>

        {/* Mock badge */}
        <span className={`text-[8px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border flex-shrink-0 ${isDark ? "text-amber-400/70 border-amber-500/20 bg-amber-500/5" : "text-amber-600/70 border-amber-200 bg-amber-50"}`}>
          Preview
        </span>
      </div>

      {/* ── Messages Area ── */}
      <div className="flex-1 overflow-y-auto custom-scrollbar px-4 py-4 space-y-4 min-h-0">
        {messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full gap-3 py-12">
            <span className={`w-12 h-12 rounded-full flex items-center justify-center ${isDark ? "bg-white/[0.04]" : "bg-gray-100"}`}>
              <FaUserTie className={`text-lg ${isDark ? "text-gray-600" : "text-gray-300"}`} />
            </span>
            <p className={`text-[13px] font-medium ${theme.textFaint}`}>No messages yet</p>
            <p className={`text-[11px] ${theme.textFaint} opacity-60`}>Start a conversation about this lead</p>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex ${msg.direction === "outgoing" ? "justify-end" : "justify-start"}`}
            >
              <div className={`max-w-[80%] sm:max-w-[72%]`}>
                {/* Sender info */}
                <div className={`flex items-center gap-1.5 mb-1 ${msg.direction === "outgoing" ? "justify-end" : "justify-start"}`}>
                  <span className={`w-4 h-4 rounded-full flex items-center justify-center ${
                    msg.direction === "outgoing"
                      ? (isDark ? "bg-[#9E217B]/20 text-[#d946a8]" : "bg-[#9E217B]/10 text-[#9E217B]")
                      : (isDark ? "bg-amber-500/15 text-amber-400" : "bg-amber-50 text-amber-600")
                  }`}>
                    {msg.direction === "outgoing" ? <FaUser className="text-[7px]" /> : <FaUserTie className="text-[7px]" />}
                  </span>
                  <span className={`text-[10px] font-semibold ${theme.textMuted}`}>{msg.senderName}</span>
                  <span className={`text-[9px] font-medium px-1.5 py-px rounded-full ${isDark ? "bg-white/[0.04] text-gray-500" : "bg-gray-100 text-gray-400"}`}>
                    {formatRoleLabel(msg.senderRole)}
                  </span>
                </div>

                {/* Bubble */}
                <div className={`rounded-2xl px-3.5 py-2.5 border ${msg.direction === "outgoing" ? bubbleOut : bubbleIn}`}>
                  <p className={`text-[13px] leading-relaxed whitespace-pre-wrap break-words ${theme.text}`}>
                    {msg.text}
                  </p>
                </div>

                {/* Timestamp */}
                <p className={`text-[9px] font-medium mt-1 ${theme.textFaint} ${msg.direction === "outgoing" ? "text-right" : "text-left"}`}>
                  {formatTime(msg.timestamp)}
                </p>
              </div>
            </div>
          ))
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* ── Message Composer ── */}
      <div className={`flex items-end gap-2 px-3 py-3 border-t flex-shrink-0 ${composerBg} ${headerBorder}`}>
        <textarea
          ref={textareaRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Type a message..."
          rows={1}
          className={`flex-1 resize-none rounded-xl px-3.5 py-2.5 text-[13px] outline-none border transition-colors ${inputBg} focus:ring-1 focus:ring-[#9E217B]/30`}
          style={{ maxHeight: 120, minHeight: 38 }}
        />
        <button
          type="button"
          onClick={handleSend}
          disabled={!canSend}
          className={`flex-shrink-0 w-9 h-9 rounded-xl flex items-center justify-center transition-all duration-200 active:scale-95 ${
            canSend
              ? "bg-[#9E217B] hover:bg-[#b8268f] text-white shadow-sm cursor-pointer"
              : `cursor-not-allowed ${isDark ? "bg-white/[0.04] text-gray-600" : "bg-gray-100 text-gray-300"}`
          }`}
          title="Send message"
        >
          <FaPaperPlane className="text-[12px]" />
        </button>
      </div>
    </div>
  );
}
