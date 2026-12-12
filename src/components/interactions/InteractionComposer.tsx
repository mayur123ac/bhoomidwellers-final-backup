"use client";

// The timeline's composers. Both call EXISTING write APIs only (see interactionWrites.ts):
//
//   InteractionComposer  ONE message box with ONE destination per message:
//                          • generic lead, or toggle OFF  → a Follow-up        (POST /api/followups)
//                          • CP-originated lead, toggle ON → a CP Feedback      (POST /api/cp-feedback)
//                                                           thread to the lead's effective Sourcing Manager
//                        The toggle exists only when the SERVER says the lead came through a Channel
//                        Partner (`destination.origin === "cp"`, derived in lib/leadOrigin.ts), only for
//                        the roles that may start a thread (Admin, Site Head), and only while there is an
//                        active Sourcing Manager to send to. It starts OFF for every lead, resets after every
//                        successful send, and drops back to OFF if the lead's owner changes underneath it.
//                        A Sourcing Manager, HR and any other role get no composer at all.
//   Reply (tagged)       swipe a message, or press its Reply button, and it is TAGGED here: the same box then
//                        sends a CP Feedback reply to that message (POST /api/cp-feedback/:id/replies, with the
//                        tagged reply as the quote). Staff and Sourcing Managers alike; a Sourcing Manager sees
//                        the box only while a message is tagged — there is no generic composer for them.
//
// It keeps what the user typed when a send fails, refuse a second submit while one is in flight,
// and leave permission — and the final check of origin and recipient — to the server.

import { useEffect, useRef, useState } from "react";
import { FaPaperclip, FaPaperPlane, FaTimes, FaUserTie } from "react-icons/fa";
import { useFollowUpAttachments } from "@/lib/hooks/useFollowUpAttachments";
import { announceChange, postFollowUp, postReply, postThread } from "./interactionWrites";
import { formatBytes } from "./interactionFormatters";

const THREAD_MAX = 2000;
const ACCEPT = "image/jpeg,image/png,image/gif,image/webp,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv";

const norm = (r: string | null | undefined) => String(r ?? "").trim().toLowerCase().replace(/_/g, " ");
/** Roles that may start a CP Feedback thread from the lead (mirrors canCreateCpFeedbackClient; the server decides). */
export const canStartThreadRole = (role: string | null | undefined) => ["admin", "site head"].includes(norm(role));
/** Roles that get a composer at all. A Sourcing Manager only replies; HR and anything else cannot write here. */
const COMPOSE_ROLES = ["admin", "site head", "sales manager", "receptionist"];
export const canComposeRole = (role: string | null | undefined) => COMPOSE_ROLES.includes(norm(role));

/** What the server said about the selected lead: where a message may go. */
export interface ComposerDestination {
  origin?: "cp" | "generic";
  sourcingManager?: { id: number; name: string } | null;
  noManagerReason?: "unassigned" | "inactive" | null;
}

/** The message a reply is aimed at. */
export interface ReplyTag { feedbackId: string; replyId: string | null; label: string; excerpt: string }

interface ComposerProps {
  leadId: number | string;
  currentUser: { name?: string | null; role?: string | null };
  isDark: boolean;
  onSent?: () => void;
  /** From the authorised lead header. Absent (not yet loaded) ⇒ generic follow-up only. */
  destination?: ComposerDestination | null;
  /** Called when a send shows the destination is out of date, so the host can refresh it. */
  onDestinationStale?: () => void;
  /** A tagged message: the box turns into a CP Feedback reply to it. */
  tag?: ReplyTag | null;
  onClearTag?: () => void;
  /** false for a Sourcing Manager: the box exists only while a message is tagged. */
  allowGeneric?: boolean;
}

export function InteractionComposer({ leadId, currentUser, isDark, onSent, destination, onDestinationStale, tag = null, onClearTag, allowGeneric = true }: ComposerProps) {
  const [text, setText] = useState("");
  const [sendToSm, setSendToSm] = useState(false);
  const [armedFor, setArmedFor] = useState<number | null>(null); // the manager the toggle was switched on for
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryUploadFor, setRetryUploadFor] = useState<string | number | null>(null);
  const att = useFollowUpAttachments();
  const lock = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const role = norm(currentUser.role);
  const manager = destination?.sourcingManager ?? null;
  const isCp = destination?.origin === "cp";
  const showToggle = isCp && canStartThreadRole(role);
  // The toggle only counts while the recipient it was switched on for is still the lead's manager.
  const threadMode = showToggle && sendToSm && manager !== null && armedFor === manager.id;

  // The owner changed (or left) while the toggle was ON: the old recipient no longer applies.
  useEffect(() => {
    if (sendToSm && (!showToggle || manager === null || armedFor !== manager.id)) {
      setSendToSm(false); setArmedFor(null);
      setNotice("The Sourcing Manager for this lead changed, so the message will go out as a follow-up unless you switch it on again.");
    }
  }, [sendToSm, showToggle, manager, armedFor]);

  const replyMode = tag !== null;
  // HR and unsupported roles never get a box; a Sourcing Manager only while replying to a tagged message.
  if (replyMode ? !(canComposeRole(role) || role === "sourcing manager") : !(allowGeneric && canComposeRole(role))) return null;

  const muted = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const hasText = text.trim().length > 0;
  const hasFiles = att.pendingFiles.length > 0;
  const canSend = !sending && (replyMode ? hasText : retryUploadFor !== null ? hasFiles : threadMode ? hasText : hasText || hasFiles);
  const sendLabel = replyMode ? "Send reply" : retryUploadFor !== null ? "Retry upload" : threadMode ? "Send to Sourcing Manager" : "Add Follow-up";
  const accent = isDark ? "bg-[#FF3797]" : "bg-[#9E217B]";

  const done = () => { announceChange(leadId); onSent?.(); };

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (lock.current || !canSend) return; // one submit at a time
    lock.current = true; setSending(true); setError(null); setNotice(null);
    try {
      // A tagged message: this is a CP Feedback reply to it — one destination, no follow-up created.
      if (tag) {
        const r = await postReply(tag.feedbackId, text.trim(), tag.replyId);
        if (!r.ok) { setError(r.message); return; } // the text and the tag stay
        setText(""); onClearTag?.();
        done();
        return;
      }
      // The earlier message was saved; only its attachments are still to upload.
      if (retryUploadFor !== null) {
        att.snapshotAndClear();
        if (await att.uploadSnapshot(retryUploadFor)) { setRetryUploadFor(null); done(); }
        else { att.restoreSnapshot(); setError("Attachments could not be uploaded. Try again."); }
        return;
      }

      if (threadMode && manager) {
        // Exactly one destination: this message becomes a CP Feedback thread and NOT a follow-up.
        const r = await postThread(leadId, text.trim(), manager.id);
        if (!r.ok) {
          setError(r.message); // content stays
          if (r.status === 409 || r.status === 422) { setSendToSm(false); setArmedFor(null); onDestinationStale?.(); }
          return;
        }
        setText(""); setSendToSm(false); setArmedFor(null); // the toggle never stays on after a send
        done();
        return;
      }

      const files = att.pendingFiles.length > 0;
      const r = await postFollowUp({
        leadId, message: text.trim(), authorName: currentUser.name || "", authorRole: role, hasAttachments: files,
      });
      if (!r.ok) { setError(r.message); return; } // text and files stay
      setText(""); setSendToSm(false); setArmedFor(null);
      const id = (r.data as { _id?: string | number } | undefined)?._id;
      if (files) {
        att.snapshotAndClear();
        if (id === undefined || !(await att.uploadSnapshot(id))) {
          att.restoreSnapshot();
          if (id !== undefined) setRetryUploadFor(id);
          setError("Your message was saved, but its attachments could not be uploaded. Try again.");
        }
      }
      done();
    } finally {
      lock.current = false; setSending(false);
    }
  }

  return (
    <form onSubmit={submit} data-testid="interaction-composer" data-destination={replyMode ? "reply" : threadMode ? "sourcing-manager" : "follow-up"}
      className={`flex-shrink-0 border-t px-3 py-2.5 ${isDark ? "border-white/[0.06] bg-[#1A1A1E]" : "border-black/[0.06] bg-white"}`}>
      {replyMode && tag && (
        <div data-testid="reply-tag" className={`mb-2 flex items-start gap-2 rounded-xl border-l-4 px-3 py-1.5 ${isDark ? "border-sky-400 bg-sky-500/10" : "border-sky-500 bg-sky-50"}`}>
          <div className="min-w-0 flex-1">
            <p className={`text-[11px] font-semibold ${isDark ? "text-sky-200" : "text-sky-700"}`}>Replying in CP Feedback to {tag.label}</p>
            <p className={`truncate text-[11px] ${muted}`}>{tag.excerpt}</p>
          </div>
          <button type="button" aria-label="Cancel reply" onClick={() => onClearTag?.()} className={`flex-shrink-0 rounded-full p-1 cursor-pointer ${muted} hover:text-red-500`}><FaTimes className="text-[10px]" /></button>
        </div>
      )}
      {!replyMode && isCp && canStartThreadRole(role) && (
        <div className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
          <label className={`inline-flex items-center gap-2 text-[11px] font-semibold select-none ${manager ? "cursor-pointer" : "opacity-60"} ${muted}`}>
            <input type="checkbox" role="switch" data-testid="thread-toggle" checked={threadMode} disabled={sending || retryUploadFor !== null || manager === null}
              onChange={(e) => { setNotice(null); setSendToSm(e.target.checked); setArmedFor(e.target.checked && manager ? manager.id : null); }} />
            Send to Sourcing Manager
          </label>
          <span data-testid="destination-label" className={`inline-flex items-center gap-1.5 text-[11px] font-semibold ${threadMode ? (isDark ? "text-sky-300" : "text-sky-700") : muted}`}>
            {threadMode && <FaUserTie aria-hidden className="text-[10px]" />}
            {threadMode ? `Sending to Sourcing Manager: ${manager?.name}` : "Generic Follow-up"}
          </span>
        </div>
      )}
      {!replyMode && isCp && canStartThreadRole(role) && manager === null && (
        <p data-testid="no-manager" className={`mb-1.5 text-[10px] ${muted}`}>
          {destination?.noManagerReason === "inactive"
            ? "The Sourcing Manager assigned to this lead is no longer active, so this can only be added as a follow-up."
            : "No Sourcing Manager is assigned to this lead, so this can only be added as a follow-up."}
        </p>
      )}
      {notice && <p role="status" className={`mb-1.5 text-[10px] ${muted}`}>{notice}</p>}
      {!replyMode && threadMode && hasFiles && (
        <p className={`mb-1 text-[10px] ${muted}`}>Attachments are sent with follow-ups only; they stay here.</p>
      )}
      {hasFiles && (
        <ul className="mb-1.5 flex flex-wrap gap-1.5" aria-label="Attachments to send">
          {att.pendingFiles.map((pf) => (
            <li key={pf.id} className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] max-w-full ${isDark ? "bg-white/10 text-white" : "bg-black/5 text-[#1D1D1F]"}`}>
              <span className="truncate max-w-[140px]">{pf.file.name}</span>
              <span className={muted}>{formatBytes(pf.file.size)}</span>
              <button type="button" aria-label={`Remove ${pf.file.name}`} onClick={() => att.removeFile(pf.id)} disabled={sending} className="cursor-pointer"><FaTimes className="text-[9px]" /></button>
            </li>
          ))}
        </ul>
      )}
      <div className={`rounded-2xl border px-2 py-1.5 ${replyMode || threadMode ? (isDark ? "border-sky-400/50 bg-sky-500/[0.06]" : "border-sky-400 bg-sky-50/60") : isDark ? "border-white/10" : "border-black/10"}`}>
        <textarea
          value={text} rows={2} maxLength={threadMode ? THREAD_MAX : undefined} disabled={!replyMode && retryUploadFor !== null}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submit(); } else if (e.key === "Escape" && replyMode) { onClearTag?.(); } }}
          placeholder={replyMode ? `Reply to ${tag?.label}…` : threadMode ? `Message for ${manager?.name}…` : "Write a follow-up…"}
          aria-label={replyMode ? "Reply" : threadMode ? "Message to Sourcing Manager" : "Follow-up"}
          autoFocus={replyMode}
          className={`w-full min-w-0 resize-none bg-transparent px-1 py-1 text-[13px] outline-none max-h-32 ${isDark ? "text-white placeholder:text-gray-500" : "text-[#1D1D1F] placeholder:text-gray-400"}`}
        />
        <div className="flex items-center justify-between gap-2">
          {!replyMode && !threadMode && retryUploadFor === null ? (
            <>
              <input ref={fileInput} type="file" multiple accept={ACCEPT} className="hidden" data-testid="file-input"
                onChange={(e) => { att.addFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
              <button type="button" onClick={() => fileInput.current?.click()} disabled={sending}
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-1 text-[11px] cursor-pointer ${isDark ? "text-gray-400 hover:bg-white/10" : "text-gray-500 hover:bg-black/5"}`}>
                <FaPaperclip className="text-[11px]" aria-hidden /> Attach
              </button>
            </>
          ) : <span />}
          <button type="submit" disabled={!canSend}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-semibold text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${replyMode || threadMode ? "bg-sky-600" : accent}`}>
            <FaPaperPlane className="text-[10px]" aria-hidden /> {sendLabel}
          </button>
        </div>
      </div>
      {(error || att.fileError) && <p role="alert" className="mt-1.5 text-[11px] text-red-500">{error || att.fileError}</p>}
    </form>
  );
}
