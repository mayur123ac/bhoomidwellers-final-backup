"use client";

// EmailTabContent.tsx — Email composer + history for the activity tab.
//
// Shows sent-email history (follow_up_type === 'customer_email') as chat
// bubbles, and a composer at the bottom with AI-draft support.

import { useState, useRef, useEffect } from "react";
import { FaEnvelope, FaRobot, FaPaperPlane, FaSpinner, FaCheck, FaTimes, FaChevronDown } from "react-icons/fa";

// ─── Types ───────────────────────────────────────────────────────────────────

interface EmailFollowUp {
  _id: string;
  createdAt: string;
  salesManagerName: string;
  message: string; // JSON string
  followUpType: string;
}

interface ParsedEmail {
  to: string;
  subject: string;
  body: string;
  delivered: boolean;
  provider: string;
  error?: string | null;
}

function parseEmailMessage(raw: string): ParsedEmail | null {
  try {
    const p = JSON.parse(raw);
    if (p && typeof p.to === "string" && typeof p.subject === "string") return p as ParsedEmail;
  } catch {}
  return null;
}

// ─── Email type selector options ─────────────────────────────────────────────

const EMAIL_TYPES = [
  { id: "introduction", label: "Introduction" },
  { id: "followup",     label: "Follow-up" },
  { id: "sitevisit",    label: "Site Visit Invite" },
  { id: "negotiation",  label: "Negotiation" },
  { id: "closing",      label: "Closing" },
  { id: "custom",       label: "Custom" },
] as const;
type EmailTypeId = typeof EMAIL_TYPES[number]["id"];

// ─── Helper: format date for history bubble ───────────────────────────────────

function fmtDateTime(iso: string | Date): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleString("en-IN", {
    day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: true,
  });
}

// ─── Email history bubble ─────────────────────────────────────────────────────

function EmailBubble({
  fu, isDark,
}: { fu: EmailFollowUp; isDark: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const parsed = parseEmailMessage(fu.message);
  if (!parsed) return null;

  return (
    <div className={`rounded-xl border p-3 ${isDark ? "bg-white/[0.03] border-white/10" : "bg-blue-50/60 border-blue-100"}`}>
      {/* Header row */}
      <div className="flex items-start justify-between gap-2 mb-1.5">
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <FaEnvelope className={`text-[10px] flex-shrink-0 ${isDark ? "text-blue-400" : "text-blue-500"}`} />
            <span className={`text-[11px] font-semibold truncate ${isDark ? "text-gray-200" : "text-gray-800"}`}>
              To: {parsed.to}
            </span>
            {parsed.delivered ? (
              <span className="flex items-center gap-0.5 text-[9px] font-bold text-green-500">
                <FaCheck className="text-[8px]" /> Delivered
              </span>
            ) : (
              <span className="flex items-center gap-0.5 text-[9px] font-bold text-red-400">
                <FaTimes className="text-[8px]" /> {parsed.error ?? "Not delivered"}
              </span>
            )}
          </div>
          <span className={`text-[10px] font-medium truncate ${isDark ? "text-gray-400" : "text-gray-500"}`}>
            Subject: {parsed.subject}
          </span>
        </div>
        <div className="flex flex-col items-end gap-0.5 flex-shrink-0">
          <span className={`text-[9px] ${isDark ? "text-gray-500" : "text-gray-400"}`}>
            {fmtDateTime(fu.createdAt)}
          </span>
          <span className={`text-[9px] ${isDark ? "text-gray-600" : "text-gray-400"}`}>
            {fu.salesManagerName}
          </span>
        </div>
      </div>
      {/* Body preview / expand */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className={`w-full text-left flex items-center justify-between gap-1 mt-1 ${isDark ? "text-gray-400 hover:text-gray-200" : "text-gray-500 hover:text-gray-700"}`}
      >
        <p className={`text-[11px] leading-relaxed whitespace-pre-wrap ${expanded ? "" : "line-clamp-2"}`}>
          {parsed.body}
        </p>
        <FaChevronDown className={`text-[9px] flex-shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} />
      </button>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  leadId: number;
  leadEmail?: string | null;
  leadName?: string | null;
  followUps: any[];
  isDark: boolean;
  theme: any;
  onRefetch: () => void;
}

export default function EmailTabContent({
  leadId, leadEmail, leadName, followUps, isDark, theme, onRefetch,
}: Props) {
  const emails = (followUps ?? []).filter(
    (f: any) => f.followUpType === "customer_email"
  ) as EmailFollowUp[];

  // Composer state
  const [toEmail, setToEmail] = useState(leadEmail ?? "");
  const [emailType, setEmailType] = useState<EmailTypeId>("followup");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [notes, setNotes] = useState("");
  const [showNotes, setShowNotes] = useState(false);

  // Async states
  const [drafting, setDrafting] = useState(false);
  const [sending, setSending] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [sendResult, setSendResult] = useState<{ ok: boolean; msg: string } | null>(null);

  const historyEndRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to bottom when new emails appear
  useEffect(() => {
    historyEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [emails.length]);

  // Sync toEmail when lead email prop changes
  useEffect(() => {
    if (leadEmail) setToEmail(leadEmail);
  }, [leadEmail]);

  const handleAiDraft = async () => {
    setDrafting(true);
    setDraftError(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/ai-draft-email`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emailType, notes }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        setDraftError(json?.message ?? "AI draft failed.");
        return;
      }
      setSubject(json.subject ?? "");
      setBody(json.body ?? "");
    } catch {
      setDraftError("Could not reach the server.");
    } finally {
      setDrafting(false);
    }
  };

  const handleSend = async () => {
    if (!toEmail.trim() || !subject.trim() || !body.trim()) return;
    setSending(true);
    setSendResult(null);
    try {
      const res = await fetch(`/api/leads/${leadId}/send-email`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to: toEmail.trim(), subject: subject.trim(), body: body.trim() }),
      });
      const json = await res.json().catch(() => null);
      const ok = res.ok && json?.success;
      setSendResult({ ok: !!ok, msg: json?.message ?? (ok ? "Sent." : "Failed to send.") });
      if (ok) {
        setSubject("");
        setBody("");
        setNotes("");
        setShowNotes(false);
        onRefetch();
      }
    } catch {
      setSendResult({ ok: false, msg: "Could not reach the server." });
    } finally {
      setSending(false);
    }
  };

  const inputCls = `w-full rounded-lg border px-2.5 py-1.5 text-[12px] outline-none transition-colors ${
    isDark
      ? "bg-white/[0.05] border-white/10 text-gray-200 placeholder-gray-500 focus:border-blue-500/50"
      : "bg-white border-gray-200 text-gray-800 placeholder-gray-400 focus:border-blue-400"
  }`;

  const labelCls = `text-[10px] font-semibold uppercase tracking-wide mb-0.5 ${isDark ? "text-gray-500" : "text-gray-400"}`;

  const canSend = !!toEmail.trim() && !!subject.trim() && !!body.trim() && !sending;

  return (
    <div className="flex flex-col gap-3">
      {/* ── History ─────────────────────────────────────────────── */}
      {emails.length > 0 ? (
        <div className="flex flex-col gap-2">
          {emails.map((fu) => (
            <EmailBubble key={fu._id} fu={fu} isDark={isDark} />
          ))}
          <div ref={historyEndRef} />
        </div>
      ) : (
        <div className={`flex flex-col items-center justify-center py-5 gap-1.5 rounded-xl border ${isDark ? "border-white/[0.06] bg-white/[0.02]" : "border-gray-100 bg-gray-50"}`}>
          <FaEnvelope className={`text-xl ${isDark ? "text-gray-600" : "text-gray-300"}`} />
          <p className={`text-xs ${isDark ? "text-gray-500" : "text-gray-400"}`}>No emails sent yet</p>
        </div>
      )}

      {/* ── Composer ────────────────────────────────────────────── */}
      <div className={`rounded-xl border p-3 flex flex-col gap-2.5 ${isDark ? "bg-white/[0.03] border-white/10" : "bg-white border-gray-200"}`}>
        <p className={`text-[11px] font-bold ${isDark ? "text-gray-300" : "text-gray-700"}`}>
          Compose Email
        </p>

        {/* To field — always shown; pre-filled or manual */}
        <div>
          <p className={labelCls}>To</p>
          <input
            type="email"
            placeholder={leadEmail ? leadEmail : "Enter email address"}
            value={toEmail}
            onChange={(e) => setToEmail(e.target.value)}
            className={inputCls}
          />
          {!leadEmail && (
            <p className={`mt-0.5 text-[10px] ${isDark ? "text-amber-400/70" : "text-amber-600"}`}>
              No email on record — enter manually
            </p>
          )}
        </div>

        {/* Email type + AI draft row */}
        <div className="flex items-end gap-2">
          <div className="flex-1 min-w-0">
            <p className={labelCls}>Email type</p>
            <select
              value={emailType}
              onChange={(e) => setEmailType(e.target.value as EmailTypeId)}
              className={`${inputCls} cursor-pointer`}
            >
              {EMAIL_TYPES.map((t) => (
                <option key={t.id} value={t.id} className="text-black">
                  {t.label}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            onClick={handleAiDraft}
            disabled={drafting}
            title="Generate AI draft"
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[11px] font-semibold transition-colors flex-shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
              isDark
                ? "bg-purple-600/15 border-purple-500/30 text-purple-400 hover:bg-purple-600/30"
                : "bg-purple-50 border-purple-200 text-purple-700 hover:bg-purple-100"
            }`}
          >
            {drafting ? <FaSpinner className="animate-spin text-[11px]" /> : <FaRobot className="text-[11px]" />}
            AI Draft
          </button>
        </div>

        {/* Notes for AI — collapsible */}
        <div>
          <button
            type="button"
            onClick={() => setShowNotes((v) => !v)}
            className={`text-[10px] underline ${isDark ? "text-gray-500 hover:text-gray-300" : "text-gray-400 hover:text-gray-600"} cursor-pointer`}
          >
            {showNotes ? "Hide notes for AI" : "+ Add context for AI draft (optional)"}
          </button>
          {showNotes && (
            <textarea
              rows={2}
              placeholder="e.g. Lead visited last week, interested in 3BHK, budget tight"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={300}
              className={`${inputCls} mt-1 resize-none`}
            />
          )}
        </div>

        {draftError && (
          <p className="text-[11px] text-red-400">{draftError}</p>
        )}

        {/* Subject */}
        <div>
          <p className={labelCls}>Subject</p>
          <input
            type="text"
            placeholder="Email subject"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className={inputCls}
          />
        </div>

        {/* Body */}
        <div>
          <p className={labelCls}>Message</p>
          <textarea
            rows={6}
            placeholder="Write your message here, or use AI Draft above…"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className={`${inputCls} resize-none leading-relaxed`}
          />
        </div>

        {/* Send result */}
        {sendResult && (
          <p className={`text-[11px] font-semibold flex items-center gap-1.5 ${sendResult.ok ? "text-green-500" : "text-red-400"}`}>
            {sendResult.ok ? <FaCheck className="text-[10px]" /> : <FaTimes className="text-[10px]" />}
            {sendResult.msg}
          </p>
        )}

        {/* Send button */}
        <button
          type="button"
          onClick={handleSend}
          disabled={!canSend}
          className={`flex items-center justify-center gap-2 py-2 rounded-lg text-[12px] font-bold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
            isDark
              ? "bg-blue-600/20 border border-blue-500/30 text-blue-300 hover:bg-blue-600 hover:text-white"
              : "bg-blue-600 text-white hover:bg-blue-700"
          }`}
        >
          {sending ? (
            <FaSpinner className="animate-spin" />
          ) : (
            <FaPaperPlane className="text-[11px]" />
          )}
          {sending ? "Sending…" : "Send Email"}
        </button>
      </div>
    </div>
  );
}
