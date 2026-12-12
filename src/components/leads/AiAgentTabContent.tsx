"use client";

// AiAgentTabContent.tsx — Lead-scoped AI assistant chat.
//
// Provides a full chat interface scoped to the current lead. The AI:
//   • Knows all CRM data for this lead (notes, calls, emails, SM feedback)
//   • Can search the web for external context (company, news, area prices)
//   • Detects cross-lead queries and returns a [LEAD:id:name] link token
//     which the UI renders as a clickable redirect button
//   • If a referenced lead isn't accessible to the current user, says "No lead found"

import { useCallback, useEffect, useRef, useState } from "react";
import {
  FaRobot, FaSpinner, FaPaperPlane, FaUser, FaExternalLinkAlt, FaTimes,
  FaGlobe, FaDatabase,
} from "react-icons/fa";

// ─── Types ───────────────────────────────────────────────────────────────────

type Role = "user" | "assistant";

interface ChatMessage {
  id: string;
  role: Role;
  content: string;
  ts: Date;
}

// ─── Suggested prompts ───────────────────────────────────────────────────────

const QUICK_PROMPTS = [
  "Summarize this lead's status and history",
  "What was discussed in the last site visit?",
  "What is the customer's budget and configuration preference?",
  "Look up the customer's company online",
  "What follow-up action would you suggest?",
  "Has the customer raised any objections?",
];

// ─── Link token parser ────────────────────────────────────────────────────────
// Parses [LEAD:id:name] tokens from AI response into clickable chips.

interface ParsedSegment {
  type: "text" | "link";
  content: string;
  leadId?: number;
  leadName?: string;
}

function parseLeadLinks(text: string): ParsedSegment[] {
  const regex = /\[LEAD:(\d+):([^\]]+)\]/g;
  const segments: ParsedSegment[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    if (m.index > last) {
      segments.push({ type: "text", content: text.slice(last, m.index) });
    }
    segments.push({ type: "link", content: m[0], leadId: Number(m[1]), leadName: m[2] });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    segments.push({ type: "text", content: text.slice(last) });
  }
  return segments;
}

// ─── Message bubble ───────────────────────────────────────────────────────────

function MessageBubble({
  msg, isDark, onLeadNavigate,
}: {
  msg: ChatMessage;
  isDark: boolean;
  onLeadNavigate?: (leadId: number) => void;
}) {
  const isAi = msg.role === "assistant";
  const segments = isAi ? parseLeadLinks(msg.content) : null;

  const timeStr = msg.ts.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true });

  return (
    <div className={`flex gap-2 ${isAi ? "items-start" : "items-end flex-row-reverse"}`}>
      {/* Avatar */}
      <div className={`w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 ${isAi
        ? isDark ? "bg-purple-600/30 text-purple-400" : "bg-purple-100 text-purple-600"
        : isDark ? "bg-blue-600/30 text-blue-400" : "bg-blue-100 text-blue-600"
        }`}>
        {isAi ? <FaRobot className="text-[9px]" /> : <FaUser className="text-[9px]" />}
      </div>

      {/* Bubble */}
      <div className={`max-w-[85%] rounded-xl px-3 py-2 text-[12px] leading-relaxed ${isAi
        ? isDark
          ? "bg-[#1e1e30] border border-purple-500/20 text-gray-200"
          : "bg-purple-50 border border-purple-100 text-gray-800"
        : isDark
          ? "bg-blue-600/20 border border-blue-500/20 text-blue-100"
          : "bg-blue-600 text-white"
        }`}>
        {isAi && segments ? (
          <span>
            {segments.map((seg, i) =>
              seg.type === "link" ? (
                <button
                  key={i}
                  type="button"
                  onClick={() => onLeadNavigate?.(seg.leadId!)}
                  className={`inline-flex items-center gap-1 mx-0.5 px-1.5 py-0.5 rounded-md text-[11px] font-semibold cursor-pointer transition-colors ${isDark
                    ? "bg-purple-600/30 text-purple-300 hover:bg-purple-600/50"
                    : "bg-purple-100 text-purple-700 hover:bg-purple-200"
                    }`}
                >
                  <FaExternalLinkAlt className="text-[8px]" />
                  {seg.leadName}
                </button>
              ) : (
                <span key={i} className="whitespace-pre-wrap">{seg.content}</span>
              )
            )}
          </span>
        ) : (
          <span className="whitespace-pre-wrap">{msg.content}</span>
        )}
        <span className={`block mt-1 text-[9px] opacity-50 text-right`}>{timeStr}</span>
      </div>
    </div>
  );
}

// ─── Typing indicator ─────────────────────────────────────────────────────────

function TypingIndicator({ isDark }: { isDark: boolean }) {
  return (
    <div className="flex gap-2 items-start">
      <div className={`w-6 h-6 rounded-full flex items-center justify-center flex-shrink-0 ${isDark ? "bg-purple-600/30 text-purple-400" : "bg-purple-100 text-purple-600"
        }`}>
        <FaRobot className="text-[9px]" />
      </div>
      <div className={`rounded-xl px-3 py-2 ${isDark ? "bg-[#1e1e30] border border-purple-500/20" : "bg-purple-50 border border-purple-100"
        }`}>
        <span className="flex gap-1 items-center">
          <span className={`w-1.5 h-1.5 rounded-full animate-bounce [animation-delay:0ms] ${isDark ? "bg-purple-400" : "bg-purple-500"}`} />
          <span className={`w-1.5 h-1.5 rounded-full animate-bounce [animation-delay:150ms] ${isDark ? "bg-purple-400" : "bg-purple-500"}`} />
          <span className={`w-1.5 h-1.5 rounded-full animate-bounce [animation-delay:300ms] ${isDark ? "bg-purple-400" : "bg-purple-500"}`} />
        </span>
      </div>
    </div>
  );
}

// ─── Session-scoped chat cache (sessionStorage-backed) ───────────────────────
// Keyed by leadId. Survives tab switches AND full page reloads (sessionStorage).
// Capped at MAX_CACHED_LEADS entries (oldest evicted) × MAX_CACHED_MSGS per lead.

const SS_KEY = "bhoomi_ai_chat";
const MAX_CACHED_LEADS = 20;
const MAX_CACHED_MSGS = 50;

function ssLoad(): Map<number, ChatMessage[]> {
  if (typeof window === "undefined") return new Map();
  try {
    const raw = sessionStorage.getItem(SS_KEY);
    if (!raw) return new Map();
    const obj: Record<string, any[]> = JSON.parse(raw);
    const map = new Map<number, ChatMessage[]>();
    for (const [k, arr] of Object.entries(obj)) {
      // ts was serialised as an ISO string; reconstruct as Date
      map.set(Number(k), arr.map((m) => ({ ...m, ts: new Date(m.ts) })));
    }
    return map;
  } catch {
    return new Map();
  }
}

function ssSave(map: Map<number, ChatMessage[]>): void {
  try {
    const obj: Record<string, ChatMessage[]> = {};
    for (const [k, arr] of map.entries()) obj[String(k)] = arr;
    sessionStorage.setItem(SS_KEY, JSON.stringify(obj));
  } catch {
    // sessionStorage full or unavailable — in-memory cache still works
  }
}

const chatCache: Map<number, ChatMessage[]> = ssLoad();

function cacheGet(leadId: number): ChatMessage[] {
  return chatCache.get(leadId) ?? [];
}

function cacheSet(leadId: number, msgs: ChatMessage[]): void {
  if (msgs.length === 0) { cacheDelete(leadId); return; }
  if (!chatCache.has(leadId) && chatCache.size >= MAX_CACHED_LEADS) {
    chatCache.delete(chatCache.keys().next().value!);
  }
  chatCache.set(leadId, msgs.slice(-MAX_CACHED_MSGS));
  ssSave(chatCache);
}

function cacheDelete(leadId: number): void {
  chatCache.delete(leadId);
  ssSave(chatCache);
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  leadId: number;
  leadName?: string | null;
  isDark: boolean;
  /** Called when a cross-lead link chip is clicked; parent decides how to navigate. */
  onLeadNavigate?: (leadId: number) => void;
}

export default function AiAgentTabContent({ leadId, leadName, isDark, onLeadNavigate }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>(() => cacheGet(leadId));
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showQuick, setShowQuick] = useState(() => cacheGet(leadId).length === 0);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);

  const scrollToBottom = useCallback(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, loading, scrollToBottom]);

  // Restore from cache (or reset) when the viewed lead changes
  useEffect(() => {
    const cached = cacheGet(leadId);
    setMessages(cached);
    setError(null);
    setShowQuick(cached.length === 0);
  }, [leadId]);

  // Write-through: keep cache in sync whenever messages change
  useEffect(() => {
    cacheSet(leadId, messages);
  }, [leadId, messages]);

  const send = useCallback(async (question: string) => {
    const q = question.trim();
    if (!q || loading) return;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: q,
      ts: new Date(),
    };

    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setLoading(true);
    setError(null);
    setShowQuick(false);

    // Build history for the API (last 10 turns)
    const historyToSend = messages
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content }));

    try {
      const res = await fetch(`/api/leads/${leadId}/ai-agent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: q, history: historyToSend }),
      });
      const json = await res.json().catch(() => null);

      if (!res.ok || !json?.success) {
        setError(json?.message ?? "Failed to get a response.");
        return;
      }

      const aiMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: "assistant",
        content: json.answer,
        ts: new Date(),
      };
      setMessages((prev) => [...prev, aiMsg]);
    } catch {
      setError("Could not reach the server.");
    } finally {
      setLoading(false);
    }
  }, [leadId, loading, messages]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send(input);
    }
  };

  const clearChat = () => {
    cacheDelete(leadId);
    setMessages([]);
    setError(null);
    setShowQuick(true);
  };

  const inputCls = `flex-1 resize-none rounded-xl border px-3 py-2 text-[12px] leading-relaxed outline-none transition-colors max-h-28 min-h-[38px] ${isDark
    ? "bg-white/[0.05] border-white/10 text-gray-200 placeholder-gray-500 focus:border-purple-500/50"
    : "bg-white border-gray-200 text-gray-800 placeholder-gray-400 focus:border-purple-400"
    }`;

  return (
    <div className="w-full flex flex-col gap-3 min-h-[520px] sm:min-h-[560px] font-sans antialiased">
      {/* ── Header ─────────────────────────────────────────────── */}
      <div
        className={`flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-[14px] border shrink-0 ${isDark
          ? "bg-[#1C1C1E] border-white/10"
          : "bg-white border-black/5 shadow-[0_1px_4px_rgba(0,0,0,0.03)]"
          }`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`w-8 h-8 rounded-[10px] flex items-center justify-center flex-shrink-0 ${isDark
              ? "bg-[#0A84FF]/15 text-[#0A84FF]"
              : "bg-[#E5F1FF] text-[#007AFF]"
              }`}
          >
            <FaRobot className="text-[14px]" />
          </div>
          <div className="min-w-0">
            <p
              className={`text-[13px] font-semibold tracking-tight leading-tight truncate ${isDark ? "text-white" : "text-black"
                }`}
            >
              AI Assistant
            </p>
            <p className="text-[11px] font-medium tracking-tight text-[#8E8E93] flex items-center gap-1.5 mt-0.5 truncate">
              <span className="inline-flex items-center gap-1">
                <FaDatabase className="text-[8px] opacity-80" /> CRM data
              </span>
              <span className="opacity-40">·</span>
              <span className="inline-flex items-center gap-1">
                <FaGlobe className="text-[8px] opacity-80" /> Web search
              </span>
            </p>
          </div>
        </div>

        {messages.length > 0 && (
          <button
            type="button"
            onClick={clearChat}
            className={`px-2.5 py-1 rounded-full text-[11px] font-semibold tracking-tight inline-flex items-center gap-1 cursor-pointer transition-all active:scale-95 flex-shrink-0 ${isDark
              ? "bg-[#2C2C2E] text-[#8E8E93] hover:bg-[#3A3A3C] hover:text-white"
              : "bg-[#F2F2F7] text-[#8E8E93] hover:bg-[#E5E5EA] hover:text-black"
              }`}
          >
            <FaTimes className="text-[9px]" /> Clear
          </button>
        )}
      </div>

      {/* ── Main Chat & Composer Card (Matched to Email Panel Height & Width) ── */}
      <div
        className={`flex-1 w-full rounded-[16px] border p-3.5 flex flex-col justify-between gap-3 ${isDark
          ? "bg-[#1C1C1E] border-white/10"
          : "bg-white border-black/5 shadow-[0_2px_10px_rgba(0,0,0,0.03)]"
          }`}
      >
        {/* Quick prompts / Empty state */}
        {showQuick && messages.length === 0 && (
          <div className="flex-1 flex flex-col justify-center py-4 px-1">
            <p className="text-[10px] font-bold uppercase tracking-wider text-[#8E8E93] mb-2.5">
              Suggested
            </p>
            <div className="flex flex-wrap gap-2">
              {QUICK_PROMPTS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => void send(p)}
                  disabled={loading}
                  className={`text-left text-[12px] font-medium tracking-tight px-3 py-1.5 rounded-full border cursor-pointer transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed ${isDark
                    ? "bg-[#2C2C2E] border-[#38383A] text-[#EBEBF5] hover:bg-[#3A3A3C]"
                    : "bg-[#F2F2F7] border-transparent text-[#1C1C1E] hover:bg-[#E5E5EA]"
                    }`}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Chat history */}
        {messages.length > 0 && (
          <div className="flex-1 flex flex-col gap-3 overflow-y-auto min-h-[300px] max-h-[420px] pr-1 custom-scrollbar">
            {messages.map((msg) => (
              <MessageBubble
                key={msg.id}
                msg={msg}
                isDark={isDark}
                onLeadNavigate={onLeadNavigate}
              />
            ))}
            {loading && <TypingIndicator isDark={isDark} />}
            <div ref={bottomRef} />
          </div>
        )}

        {/* Composer */}
        <div className="flex flex-col gap-1.5 shrink-0 mt-auto">
          {error && (
            <p
              className={`text-[11px] font-medium flex items-center gap-1.5 px-2.5 py-1.5 rounded-[10px] ${isDark
                ? "bg-[#FF453A]/15 text-[#FF453A]"
                : "bg-[#FFECEB] text-[#FF3B30]"
                }`}
            >
              <FaTimes className="text-[9px] shrink-0" /> {error}
            </p>
          )}

          <div
            className={`flex items-end gap-2 rounded-[14px] border transition-all ${isDark
              ? "bg-[#2C2C2E] border-[#38383A] focus-within:border-[#0A84FF] focus-within:ring-2 focus-within:ring-[#0A84FF]/20"
              : "bg-[#F2F2F7] border-transparent focus-within:bg-white focus-within:border-[#007AFF] focus-within:ring-2 focus-within:ring-[#007AFF]/15"
              }`}
          >
            <textarea
              ref={textRef}
              rows={2}
              placeholder={`Ask anything about ${leadName ?? "this lead"}…`}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={loading}
              className={`${inputCls} text-[13px] leading-relaxed`}
            />
            <button
              type="button"
              onClick={() => void send(input)}
              disabled={!input.trim() || loading}
              aria-label="Send message"
              className={`flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center cursor-pointer transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed ${isDark
                ? "bg-[#0A84FF] text-white hover:bg-[#0071E3]"
                : "bg-[#007AFF] text-white hover:bg-[#0066CC]"
                }`}
            >
              {loading ? (
                <FaSpinner className="text-[11px] animate-spin" />
              ) : (
                <FaPaperPlane className="text-[11px]" />
              )}
            </button>
          </div>

          {/* <p className="text-[10px] font-medium text-center text-[#8E8E93]">
            Enter to send · Shift+Enter for new line
          </p> */}
        </div>
      </div>
    </div>
  );
}
