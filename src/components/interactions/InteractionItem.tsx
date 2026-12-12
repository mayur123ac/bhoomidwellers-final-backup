"use client";

// One message of the lead timeline, drawn as a chat message: an avatar, a bubble, and a quiet row of
// actions. Everything shown was projected by the server for THIS viewer; nothing here widens it.
//
//   follow-up   note, call (staff: the existing call bubble; Sourcing Manager: the projected summary,
//               no playback), voice call, internal message / SM reply, attachments
//   CP thread   the comment, an optional Site Visit Report card, reactions, nested replies, unread
//   report      a submitted Site Visit Report card (authorised projection only)
//
// The BUBBLE (with its avatar and role tag) is coloured by the author's role — Admin, Site Head, Sales
// Manager, Receptionist, Sourcing Manager, any other employee — never the whole panel.
//
// Replying: there is no reply box under a thread. Swipe a message to the right (touch or mouse drag) or
// press its Reply button and that message is TAGGED in the main message box, which then sends a CP
// Feedback reply to it — the same gesture the CP Feedback thread has always had.

import { useRef, useState, type ReactNode } from "react";
import { FaPhone, FaRobot, FaClipboardCheck, FaUserTie, FaStickyNote, FaThumbsUp, FaThumbsDown, FaLock, FaReply } from "react-icons/fa";
import ManualCallBubble from "@/components/ManualCallBubble";
import ReportSections from "@/components/siteVisitInsights/ReportSections";
import { formatReportDateTime, type ReportSection } from "@/lib/siteVisitReportView";
import type { InteractionItem as Item } from "@/lib/interactions/types";
import InteractionAttachments from "./InteractionAttachments";
import type { ReplyTag } from "./InteractionComposer";
import { announceChange, deleteReply, deleteThread, patchReply, patchThread, putReaction } from "./interactionWrites";
import { formatDuration, formatTime, initialsOf, roleTone, type RoleTone } from "./interactionFormatters";

interface Common { isDark: boolean; leadId: number | string; onChanged?: () => void }
interface TagProps { onTag?: (tag: ReplyTag) => void; tag?: ReplyTag | null }
interface Reactions { up: number; down: number; mine: "up" | "down" | null }
interface ReplyDto {
  id: string; feedbackId: string; comment: string | null; deleted: boolean; edited: boolean;
  author: { name?: string; label?: string; role?: string }; createdAt: string;
  quoted: { authorLabel: string; excerpt: string | null } | null;
  mine: boolean; canEdit: boolean; canDelete: boolean; reactions: Reactions;
}
interface ThreadMeta {
  cp?: { name?: string | null };
  deleted?: boolean; edited?: boolean; canReply?: boolean; canEdit?: boolean; canDelete?: boolean;
  unread?: number; replies?: ReplyDto[]; reactions?: Reactions; report?: ReportCard | null;
}
interface ReportCard {
  reportId: number; submittedBy: string; submittedAt: string | null; updatedAt: string | null;
  summary: { label: string; value: string }[]; sections: ReportSection[];
}

const palette = (isDark: boolean) => ({
  primary: isDark ? "text-white" : "text-slate-900",
  secondary: isDark ? "text-slate-400" : "text-slate-500",
  accent: isDark ? "text-[#FF3797]" : "text-[#9E217B]",
  card: isDark ? "bg-[#1C1C21] border-white/10" : "bg-white border-slate-200",
});

const excerptOf = (s: string | null | undefined, n = 90) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// ── swipe right to tag ───────────────────────────────────────────────────────
const SWIPE_TRIGGER_PX = 60;
const INTERACTIVE = "button, a, textarea, input, select, audio, [data-no-swipe]";

function useSwipeToTag(enabled: boolean, onTrigger: () => void) {
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const [dx, setDx] = useState(0);
  const reset = () => { start.current = null; setDx(0); };
  if (!enabled) return { dx: 0, handlers: {} as Record<string, never> };
  return {
    dx,
    handlers: {
      onPointerDown: (e: React.PointerEvent) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        if ((e.target as HTMLElement).closest(INTERACTIVE)) return; // never hijack a button or the call player
        start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
      },
      onPointerMove: (e: React.PointerEvent) => {
        const s = start.current;
        if (!s || s.id !== e.pointerId) return;
        const mx = e.clientX - s.x, my = e.clientY - s.y;
        if (Math.abs(my) > Math.abs(mx) && Math.abs(my) > 10) { reset(); return; } // it is a vertical scroll
        setDx(Math.max(0, Math.min(mx, 90)));
      },
      onPointerUp: () => { if (dx >= SWIPE_TRIGGER_PX) onTrigger(); reset(); },
      onPointerCancel: reset,
      onPointerLeave: () => { if (start.current) reset(); },
    },
  };
}

/** A message that can be tagged: swipe + a visible Reply button, with the swipe affordance drawn behind it. */
function Taggable({ enabled, onTrigger, tagged, children, label, isDark }: {
  enabled: boolean; onTrigger: () => void; tagged: boolean; children: ReactNode; label: string; isDark: boolean;
}) {
  const { dx, handlers } = useSwipeToTag(enabled, onTrigger);
  return (
    <div className="relative" data-tagged={tagged ? "true" : "false"}>
      {enabled && (
        <span aria-hidden className="absolute -left-1 top-1/2 -translate-y-1/2 text-slate-400 transition-opacity" style={{ opacity: Math.min(dx / SWIPE_TRIGGER_PX, 1) }}>
          <FaReply className="text-[13px]" />
        </span>
      )}
      <div {...handlers} style={{ transform: dx ? `translateX(${dx}px)` : undefined, touchAction: "pan-y", transition: dx ? "none" : "transform 160ms ease" }}
        className={`group/msg rounded-2xl ${tagged ? "ring-2 ring-sky-400/70" : ""}`}>
        {children}
        {enabled && (
          <button type="button" onClick={onTrigger} aria-label={`Reply to ${label}`}
            className={`mt-1 inline-flex items-center gap-1 text-[11px] font-medium opacity-70 hover:opacity-100 focus:opacity-100 cursor-pointer ${isDark ? "text-slate-400 hover:text-slate-100" : "text-slate-400 hover:text-slate-700"}`}>
            <FaReply className="text-[9px]" aria-hidden /> Reply
          </button>
        )}
      </div>
    </div>
  );
}

// ── Site Visit Report card ───────────────────────────────────────────────────
export function ReportCardView({ card, isDark }: { card: ReportCard; isDark: boolean }) {
  const [open, setOpen] = useState(false);
  const p = palette(isDark);
  return (
    <div data-testid="report-card">
      <p className={`text-[11px] ${p.secondary}`}>
        Submitted by {card.submittedBy}
        {card.submittedAt ? ` · ${formatReportDateTime(card.submittedAt)}` : ""}
        {card.updatedAt ? ` · Updated ${formatReportDateTime(card.updatedAt)}` : ""}
      </p>
      {!open && (
        <dl className="mt-2 flex flex-col gap-1">
          {card.summary.map((r) => (
            <div key={r.label} className="flex items-baseline gap-2 text-[12px]">
              <dt className={`w-[42%] flex-shrink-0 ${p.secondary}`}>{r.label}</dt>
              <dd className={`min-w-0 flex-1 break-words font-medium ${p.primary}`}>{r.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {open && <div className="mt-2"><ReportSections sections={card.sections} labelClass={p.secondary} valueClass={p.primary} /></div>}
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`mt-2 text-[12px] font-semibold underline cursor-pointer ${p.accent}`}>
        {open ? "Show less" : "View full report"}
      </button>
    </div>
  );
}

// ── Reactions ────────────────────────────────────────────────────────────────
function ReactionBar({ r, feedbackId, replyId, isDark, leadId, onChanged }: Common & { r: Reactions; feedbackId: string; replyId?: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const p = palette(isDark);
  async function toggle(which: "up" | "down") {
    if (busy) return;
    setBusy(true); setErr(null);
    const res = await putReaction(feedbackId, r.mine === which ? null : which, replyId ?? null);
    setBusy(false);
    if (!res.ok) { setErr(res.message); return; }
    announceChange(leadId); onChanged?.();
  }
  const btn = (which: "up" | "down", n: number, Icon: typeof FaThumbsUp, label: string) => (
    <button type="button" aria-label={label} aria-pressed={r.mine === which} disabled={busy} onClick={() => toggle(which)}
      className={`inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-full cursor-pointer ${r.mine === which ? `${p.accent} font-bold` : `${p.secondary} hover:text-slate-700`}`}>
      <Icon className="text-[10px]" />{n > 0 ? n : ""}
    </button>
  );
  return (
    <span className="inline-flex items-center">
      {btn("up", r.up, FaThumbsUp, "Thumbs up")}{btn("down", r.down, FaThumbsDown, "Thumbs down")}
      {err && <span role="alert" className="ml-1 text-[10px] text-red-500">{err}</span>}
    </span>
  );
}

// ── Edit / delete one comment ────────────────────────────────────────────────
function CommentActions({ canEdit, canDelete, comment, onEdit, onDelete, isDark }: {
  canEdit: boolean; canDelete: boolean; comment: string | null; isDark: boolean;
  onEdit: (c: string) => Promise<string | null>; onDelete: () => Promise<string | null>;
}) {
  const [mode, setMode] = useState<"idle" | "edit" | "confirm">("idle");
  const [draft, setDraft] = useState(comment ?? "");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const p = palette(isDark);
  if (!canEdit && !canDelete) return null;
  const run = async (fn: () => Promise<string | null>) => {
    if (busy) return; setBusy(true); setErr(null);
    const m = await fn(); setBusy(false);
    if (m) setErr(m); else setMode("idle");
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 text-[11px]">
      {mode === "idle" && (
        <>
          {canEdit && <button type="button" className={`${p.secondary} hover:underline cursor-pointer`} onClick={() => { setDraft(comment ?? ""); setMode("edit"); }}>Edit</button>}
          {canDelete && <button type="button" className={`${p.secondary} hover:text-red-500 hover:underline cursor-pointer`} onClick={() => setMode("confirm")}>Delete</button>}
        </>
      )}
      {mode === "edit" && (
        <span className="flex w-full flex-col gap-1">
          <textarea aria-label="Edit comment" value={draft} maxLength={2000} onChange={(e) => setDraft(e.target.value)} rows={2}
            className={`w-full rounded-lg border px-2 py-1 text-[12px] ${isDark ? "bg-[#121215] border-white/10 text-white" : "bg-white border-slate-200 text-slate-900"}`} />
          <span>
            <button type="button" disabled={busy || !draft.trim()} className={`mr-3 font-semibold cursor-pointer ${p.accent}`} onClick={() => run(() => onEdit(draft.trim()))}>Save</button>
            <button type="button" className={`cursor-pointer ${p.secondary}`} onClick={() => setMode("idle")}>Cancel</button>
          </span>
        </span>
      )}
      {mode === "confirm" && (
        <span>
          <span className={p.secondary}>Delete this message? </span>
          <button type="button" disabled={busy} className="mr-3 font-semibold text-red-500 cursor-pointer" onClick={() => run(onDelete)}>Delete</button>
          <button type="button" className={`cursor-pointer ${p.secondary}`} onClick={() => setMode("idle")}>Cancel</button>
        </span>
      )}
      {err && <span role="alert" className="basis-full text-red-500">{err}</span>}
    </span>
  );
}

// ── pieces shared by every message ───────────────────────────────────────────
function Avatar({ name, tone, size = 28, fallback }: { name: string | null; tone: RoleTone; size?: number; fallback: ReactNode }) {
  return (
    <span aria-hidden style={{ width: size, height: size }}
      className={`flex-shrink-0 rounded-full flex items-center justify-center text-[10px] font-bold shadow-sm ${tone.avatar}`}>
      {name ? initialsOf(name) : fallback}
    </span>
  );
}

function Byline({ name, roleLabel, tone, time, extra, isDark }: {
  name: string | null; roleLabel: string; tone: RoleTone; time: string; extra?: string; isDark: boolean;
}) {
  const p = palette(isDark);
  return (
    <div className="mb-1 flex min-w-0 items-center gap-1.5 flex-wrap">
      <span className={`text-[12.5px] font-semibold truncate ${p.primary}`}>{name || roleLabel || "Team member"}</span>
      {roleLabel && name && <span data-testid="role-tag" data-role={tone.key} className={`rounded-full px-1.5 py-[1px] text-[9.5px] font-semibold uppercase tracking-wide ${tone.pill}`}>{roleLabel}</span>}
      {extra && <span className={`text-[10.5px] ${p.secondary}`}>· {extra}</span>}
      <time className={`ml-auto flex-shrink-0 text-[10.5px] ${p.secondary}`}>{time}</time>
    </div>
  );
}

// ── CP Feedback thread ───────────────────────────────────────────────────────
function ThreadCard({ item, isDark, leadId, onChanged, onTag, tag }: Common & TagProps & { item: Item }) {
  const p = palette(isDark);
  const m = item.meta as ThreadMeta;
  const replies = (Array.isArray(m.replies) ? m.replies : []) as ReplyDto[];
  const reactions = (m.reactions ?? { up: 0, down: 0, mine: null }) as Reactions;
  const card = m.report as ReportCard | null;
  const unread = Number(m.unread) || 0;
  const changed = () => { announceChange(leadId); onChanged?.(); };
  const tone = roleTone(item.author?.role, isDark);
  const authorName = item.author?.name || null;
  const canReply = !!m.canReply && !m.deleted && !!onTag;
  const tagThread = () => onTag?.({ feedbackId: item.sourceId, replyId: null, label: authorName || "this message", excerpt: excerptOf(item.content) });

  return (
    <div data-testid="thread-card" data-unread={unread > 0 ? "true" : "false"} className="flex gap-2.5">
      <Avatar name={authorName} tone={tone} fallback={<FaUserTie />} />
      <div className="min-w-0 flex-1">
        <Byline name={authorName} roleLabel={tone.label} tone={tone} time={formatTime(item.createdAt)} isDark={isDark} />
        <Taggable enabled={canReply} onTrigger={tagThread} tagged={!!tag && tag.feedbackId === item.sourceId && tag.replyId === null} label={authorName || "this message"} isDark={isDark}>
          <div className={`rounded-2xl rounded-tl-md border px-3.5 py-2.5 ${tone.bubble} ${tone.border}`}>
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              <span className={`inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wide ${tone.accent}`}>
                <FaUserTie className="text-[9px]" aria-hidden /> {card ? "Site Visit Report · CP Feedback" : "CP Feedback"}
              </span>
              {m.cp?.name && <span className={`text-[11px] ${p.secondary}`}>{m.cp.name}</span>}
              {unread > 0 && <span data-testid="unread-badge" className="rounded-full bg-red-500 px-1.5 py-0.5 text-[10px] font-bold text-white">{unread} new</span>}
            </div>
            {m.deleted
              ? <p className={`text-[12px] italic ${p.secondary}`}>This message was deleted.</p>
              : item.content && <p className={`text-[13px] leading-relaxed whitespace-pre-wrap break-words ${p.primary}`}>{item.content}</p>}
            {m.edited && !m.deleted && <span className={`text-[10px] ${p.secondary}`}>edited</span>}
            {card && !m.deleted && <div className={`mt-2.5 rounded-xl p-2.5 ${isDark ? "bg-white/5" : "bg-white/70"}`}><ReportCardView card={card} isDark={isDark} /></div>}
          </div>
        </Taggable>
        {!m.deleted && (
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5">
            <ReactionBar r={reactions} feedbackId={item.sourceId} isDark={isDark} leadId={leadId} onChanged={onChanged} />
            <CommentActions canEdit={!!m.canEdit} canDelete={!!m.canDelete} comment={item.content} isDark={isDark}
              onEdit={async (c) => { const r = await patchThread(item.sourceId, c); if (r.ok) changed(); return r.ok ? null : r.message; }}
              onDelete={async () => { const r = await deleteThread(item.sourceId); if (r.ok) changed(); return r.ok ? null : r.message; }} />
          </div>
        )}

        {replies.length > 0 && (
          <ul className={`mt-2.5 flex flex-col gap-2.5 border-l-2 pl-3 ${isDark ? "border-white/10" : "border-slate-200"}`} aria-label="Replies">
            {replies.map((r) => {
              const rt = roleTone(r.author?.role, isDark);
              const rName = r.author?.name || null;
              const replyTag = () => onTag?.({ feedbackId: item.sourceId, replyId: r.id, label: rName || "this reply", excerpt: excerptOf(r.comment) });
              const rCan = !!m.canReply && !r.deleted && !!onTag;
              return (
                <li key={r.id} data-testid="thread-reply" className="flex gap-2">
                  <Avatar name={rName} tone={rt} size={24} fallback={<FaUserTie />} />
                  <div className="min-w-0 flex-1">
                    <Byline name={rName} roleLabel={rt.label} tone={rt} time={formatTime(r.createdAt)} isDark={isDark} />
                    <Taggable enabled={rCan} onTrigger={replyTag} tagged={!!tag && tag.feedbackId === item.sourceId && tag.replyId === r.id} label={rName || "this reply"} isDark={isDark}>
                      <div className={`rounded-2xl rounded-tl-md border px-3 py-2 ${rt.bubble} ${rt.border}`}>
                        {r.quoted && (
                          <p className={`mb-1 rounded-lg border-l-2 px-2 py-1 text-[11px] ${isDark ? "border-white/30 bg-white/5" : "border-slate-300 bg-black/[0.04]"} ${p.secondary}`}>
                            <span className="font-semibold">{r.quoted.authorLabel}</span>: {r.quoted.excerpt}
                          </p>
                        )}
                        {r.deleted
                          ? <p className={`text-[12px] italic ${p.secondary}`}>This reply was deleted.</p>
                          : <p className={`text-[12.5px] leading-relaxed whitespace-pre-wrap break-words ${p.primary}`}>{r.comment}{r.edited && <span className={`ml-1 text-[10px] ${p.secondary}`}>edited</span>}</p>}
                      </div>
                    </Taggable>
                    {!r.deleted && (
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-3">
                        <ReactionBar r={r.reactions} feedbackId={item.sourceId} replyId={r.id} isDark={isDark} leadId={leadId} onChanged={onChanged} />
                        <CommentActions canEdit={r.canEdit} canDelete={r.canDelete} comment={r.comment} isDark={isDark}
                          onEdit={async (c) => { const x = await patchReply(item.sourceId, r.id, c); if (x.ok) changed(); return x.ok ? null : x.message; }}
                          onDelete={async () => { const x = await deleteReply(item.sourceId, r.id); if (x.ok) changed(); return x.ok ? null : x.message; }} />
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

// ── Follow-up ────────────────────────────────────────────────────────────────
const FOLLOWUP_LABELS: Record<string, string> = {
  note: "Follow-up", call: "Call", voice_call: "Voice call", internal_message: "Internal message", sm_reply: "Sales Manager reply", other: "Follow-up",
};

function FollowUpBody({ item, isDark, onChanged }: Common & { item: Item }) {
  const p = palette(isDark);
  const staffCall = item.type === "call" && item.meta?.followUpType === "call";
  if (staffCall) {
    // Staff only: the existing bubble (duration, recording controls, delete permission).
    return <ManualCallBubble message={item.content ?? ""} createdAt={item.createdAt ?? undefined} textClass={p.primary} onRecordingDeleted={onChanged} />;
  }
  return (
    <>
      {item.content && <p className={`text-[13px] leading-relaxed whitespace-pre-wrap break-words ${p.primary}`}>{item.content}</p>}
      {item.redacted && (
        <p className={`mt-1 inline-flex items-center gap-1 text-[10px] ${p.secondary}`}><FaLock aria-hidden /> Some details are hidden for your role</p>
      )}
    </>
  );
}

function iconFor(item: Item): ReactNode {
  if (item.source === "site_visit_report") return <FaClipboardCheck />;
  if (item.source === "cp_feedback") return <FaUserTie />;
  if (item.type === "voice_call") return <FaRobot />;
  if (item.type === "call") return <FaPhone />;
  return <FaStickyNote />;
}

// ── The entry ────────────────────────────────────────────────────────────────
export default function InteractionItem({ item, isDark, leadId, onChanged, onTag, tag }: Common & TagProps & { item: Item }) {
  const isThread = item.source === "cp_feedback";
  const isReport = item.source === "site_visit_report";
  const authorName = item.author?.name || null;
  const tone = isReport ? roleTone(null, isDark) : roleTone(item.author?.role, isDark);
  const typeLabel = isThread ? "CP Feedback" : isReport ? "Site Visit Report" : FOLLOWUP_LABELS[item.type] ?? "Follow-up";
  const duration = item.type === "call" || item.meta?.kind === "call" ? formatDuration(item.meta?.durationSeconds) : "";

  return (
    <article data-testid="interaction-item" data-source={item.source} data-type={item.type} data-id={item.id} className="min-w-0">
      {isThread && <ThreadCard item={item} isDark={isDark} leadId={leadId} onChanged={onChanged} onTag={onTag} tag={tag} />}
      {!isThread && (
        <div className="flex gap-2.5">
          <Avatar name={isReport ? null : authorName} tone={tone} fallback={iconFor(item)} />
          <div className="min-w-0 flex-1">
            <Byline name={isReport ? null : authorName} roleLabel={isReport ? typeLabel : tone.label} tone={tone}
              time={formatTime(item.createdAt)} extra={isReport ? undefined : [typeLabel, duration].filter(Boolean).join(" · ")} isDark={isDark} />
            <div className={`rounded-2xl rounded-tl-md border px-3.5 py-2.5 ${isReport ? (isDark ? "bg-white/[0.04] border-white/10" : "bg-white border-slate-200 shadow-sm") : `${tone.bubble} ${tone.border}`}`}>
              {isReport
                ? <ReportCardView card={(item.meta as { card: ReportCard }).card} isDark={isDark} />
                : (
                  <>
                    <FollowUpBody item={item} isDark={isDark} leadId={leadId} onChanged={onChanged} />
                    <InteractionAttachments item={item} isDark={isDark} onChanged={onChanged} />
                  </>
                )}
            </div>
          </div>
        </div>
      )}
    </article>
  );
}
