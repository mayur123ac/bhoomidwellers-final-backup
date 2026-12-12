"use client";

// CP Feedback thread, shared by CP Chat's Feedback tab (scoped to a CP) and the
// lead's CP Feedback panel (scoped to a lead).
//
// Interactions (D3, D5):
//   - Swipe a message right (or pick Reply from its menu) to tag it; the
//     composer then replies to that message, WhatsApp-style.
//   - Long-press a message (or right-click) for: Reply, Edit, Delete, 👍, 👎.
//
// Data comes only from /api/cp-feedback. Follow-ups, visit notes, reminders and
// CP chat messages are never shown here.

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FaPaperPlane, FaReply, FaTimes, FaPen, FaTrashAlt, FaThumbsUp, FaThumbsDown } from "react-icons/fa";
import { IoChatboxOutline } from "react-icons/io5";
import {
  useCpFeedback,
  type FeedbackEntryDto,
  type FeedbackReplyDto,
  type FeedbackScope,
  type PendingSend,
} from "./useCpFeedback";
import ReportMessage from "./ReportMessage";

const MAX_LEN = 2000;
const SWIPE_TRIGGER_PX = 60;
const LONG_PRESS_MS = 450;

type Props = {
  scope: FeedbackScope | null;
  isDark: boolean;
  /** Lead panel only: the viewer may start a new feedback thread on this lead. */
  createLeadId?: number | null;
  /** Show the customer name / lead number on each card (CP-wide view). */
  showCustomer?: boolean;
  className?: string;
};

type Target =
  | { kind: "feedback"; entry: FeedbackEntryDto }
  | { kind: "reply"; entry: FeedbackEntryDto; reply: FeedbackReplyDto };

type Tag = { feedbackId: string; replyId: string | null; label: string; excerpt: string };
type Editing = { feedbackId: string; replyId: string | null };
type Menu = { target: Target; x: number; y: number };

// ── Helpers ─────────────────────────────────────────────────────────────────

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true })
    : d.toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: true });
};

const excerptOf = (s: string | null, n = 90) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function leadMeta(e: FeedbackEntryDto, showCustomer: boolean): string[] {
  const l = e.lead;
  return [
    showCustomer ? [l.leadNo ? `${l.leadNo}` : null, l.name].filter(Boolean).join(" ") : null,
    l.configuration, l.budget, l.timeline, l.use, l.interest,
    l.status ? `Status: ${l.status}` : null,
    l.owner ? `SM: ${l.owner}` : null,
  ].filter((x): x is string => !!x && x.trim() !== "");
}

// ── Gestures: swipe right to tag, long-press for the menu ───────────────────

function useMessageGestures(enabled: boolean, onSwipe: () => void, onMenu: (x: number, y: number) => void) {
  const start = useRef<{ x: number; y: number; id: number } | null>(null);
  const timer = useRef<number | null>(null);
  const fired = useRef(false);
  const [dx, setDx] = useState(0);

  const clear = () => { if (timer.current) { window.clearTimeout(timer.current); timer.current = null; } };
  const reset = () => { clear(); start.current = null; setDx(0); };
  useEffect(() => clear, []);

  if (!enabled) return { dx: 0, handlers: {} };

  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      start.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
      fired.current = false;
      const { clientX, clientY } = e;
      clear();
      timer.current = window.setTimeout(() => {
        fired.current = true;
        start.current = null;
        setDx(0);
        onMenu(clientX, clientY);
      }, LONG_PRESS_MS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      const s = start.current;
      if (!s || s.id !== e.pointerId) return;
      const mx = e.clientX - s.x;
      const my = e.clientY - s.y;
      if (Math.abs(mx) > 8 || Math.abs(my) > 8) clear(); // moving: not a long-press
      if (Math.abs(my) > Math.abs(mx) && Math.abs(my) > 10) { reset(); return; } // vertical scroll
      setDx(Math.max(0, Math.min(mx, 90)));
    },
    onPointerUp: () => {
      if (!fired.current && dx >= SWIPE_TRIGGER_PX) onSwipe();
      reset();
    },
    onPointerCancel: reset,
    onPointerLeave: () => { if (dx < SWIPE_TRIGGER_PX) reset(); },
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      reset();
      onMenu(e.clientX, e.clientY);
    },
  };
  return { dx, handlers };
}

function Swipeable({
  enabled, onSwipe, onMenu, isDark, children,
}: { enabled: boolean; onSwipe: () => void; onMenu: (x: number, y: number) => void; isDark: boolean; children: React.ReactNode }) {
  const { dx, handlers } = useMessageGestures(enabled, onSwipe, onMenu);
  return (
    <div className="relative select-none" style={{ touchAction: "pan-y" }} {...handlers}>
      {dx > 0 && (
        <span
          className={`absolute left-0 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full flex items-center justify-center ${isDark ? "bg-white/10 text-white" : "bg-black/5 text-[#1D1D1F]"}`}
          style={{ opacity: Math.min(1, dx / SWIPE_TRIGGER_PX) }}
          aria-hidden
        >
          <FaReply className="text-[11px]" />
        </span>
      )}
      <div style={{ transform: `translateX(${dx}px)`, transition: dx === 0 ? "transform 150ms ease-out" : "none" }}>
        {children}
      </div>
    </div>
  );
}

// ── Reactions + footer ──────────────────────────────────────────────────────

function ReactionPills({ r, isDark }: { r: { up: number; down: number; mine: "up" | "down" | null }; isDark: boolean }) {
  if (!r.up && !r.down) return null;
  const pill = (active: boolean) =>
    `inline-flex items-center gap-1 text-[11px] font-medium rounded-full px-2 py-0.5 border ${active
      ? (isDark ? "border-[#FF3797]/50 bg-[#FF3797]/15 text-white" : "border-[#9E217B]/40 bg-[#9E217B]/10 text-[#1D1D1F]")
      : (isDark ? "border-[#38383A] text-[#98989D]" : "border-[#E5E5EA] text-[#86868B]")
    }`;
  return (
    <div className="flex items-center gap-1.5 mt-1.5">
      {r.up > 0 && <span className={pill(r.mine === "up")}><span aria-hidden>👍</span>{r.up}</span>}
      {r.down > 0 && <span className={pill(r.mine === "down")}><span aria-hidden>👎</span>{r.down}</span>}
    </div>
  );
}

// ── Component ───────────────────────────────────────────────────────────────

/** Keyed by scope so switching CP / lead starts from a clean thread and composer. */
export default function CpFeedbackThread(props: Props) {
  const scopeKey = props.scope ? JSON.stringify(props.scope) : "none";
  return <Thread key={scopeKey} {...props} />;
}

function Thread({ scope, isDark, createLeadId = null, showCustomer = false, className = "" }: Props) {
  const { entries, pending, loading, error, setupPending, hasOlder, loadingOlder, loadOlder, actions } = useCpFeedback(scope);
  const [draft, setDraft] = useState("");
  const [tag, setTag] = useState<Tag | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stickToBottom = useRef(true);
  const lastCount = useRef(0);

  const textPrimary = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSecondary = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const bgPanel = isDark ? "bg-[#1C1C1E]" : "bg-[#FFFFFF]";
  const bgSubtle = isDark ? "bg-[#2C2C2E]" : "bg-[#F2F2F7]";
  const borderSubtle = isDark ? "border-[#38383A]" : "border-[#E5E5EA]";
  const accentBg = isDark ? "bg-[#FF3797]" : "bg-[#9E217B]";
  const accentBorder = isDark ? "border-[#FF3797]" : "border-[#9E217B]";

  // Oldest at the top, like a chat.
  const ordered = [...entries].reverse();
  const messageCount = entries.reduce((n, e) => n + 1 + e.replies.length, 0) + pending.length;
  const pendingFor = (feedbackId: string | null) => pending.filter((p) => p.feedbackId === feedbackId);

  // Keep the view pinned to the newest message unless the user scrolled up.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (messageCount !== lastCount.current && stickToBottom.current) el.scrollTop = el.scrollHeight;
    lastCount.current = messageCount;
  }, [messageCount]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      setMenu(null);
    };
    window.addEventListener("keydown", close);
    window.addEventListener("scroll", close, true);
    return () => { window.removeEventListener("keydown", close); window.removeEventListener("scroll", close, true); };
  }, [menu]);

  const startReply = useCallback((t: Target) => {
    const isReply = t.kind === "reply";
    const author = isReply ? t.reply.author : t.entry.author;
    const text = isReply ? t.reply.comment : t.entry.comment;
    setEditing(null);
    setTag({
      feedbackId: t.entry.id,
      replyId: isReply ? t.reply.id : null,
      label: author.label || author.name || "Message",
      excerpt: excerptOf(text),
    });
    setMenu(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const startEdit = (t: Target) => {
    setTag(null);
    setEditing({ feedbackId: t.entry.id, replyId: t.kind === "reply" ? t.reply.id : null });
    setDraft((t.kind === "reply" ? t.reply.comment : t.entry.comment) ?? "");
    setMenu(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const run = async (p: Promise<string | null>) => {
    const err = await p;
    setNotice(err);
    return err;
  };

  const doDelete = async (t: Target) => {
    setMenu(null);
    if (!window.confirm("Delete this message? Everyone in the thread will see that it was deleted.")) return;
    await run(t.kind === "reply" ? actions.deleteReply(t.entry.id, t.reply.id) : actions.deleteFeedback(t.entry.id));
  };

  const doReact = async (t: Target, reaction: "up" | "down") => {
    setMenu(null);
    const mine = t.kind === "reply" ? t.reply.reactions.mine : t.entry.reactions.mine;
    const next = mine === reaction ? null : reaction;
    await run(actions.react(t.entry.id, next, t.kind === "reply" ? t.reply.id : undefined));
  };

  const canStartNew = !!createLeadId;
  const composerEnabled = !!editing || !!tag || canStartNew;
  const placeholder = editing
    ? "Edit your message…"
    : tag
      ? "Write a reply…"
      : canStartNew
        ? "Share feedback about this Channel Partner…"
        : "Swipe right on a message to reply";

  const send = async () => {
    const text = draft.trim();
    if (!text || sending || !composerEnabled) return;
    if (text.length > MAX_LEN) { setNotice(`Keep it under ${MAX_LEN} characters.`); return; }
    stickToBottom.current = true;
    if (editing) {
      setSending(true);
      const err = await run(editing.replyId
        ? actions.editReply(editing.feedbackId, editing.replyId, text)
        : actions.editFeedback(editing.feedbackId, text));
      setSending(false);
      if (!err) { setDraft(""); setEditing(null); }
      return;
    }
    // Optimistic: the message appears immediately as "Sending…"; a failure stays
    // on screen with Retry, so the composer can be cleared right away.
    const t = tag;
    setDraft(""); setTag(null); setNotice(null);
    if (t) await actions.reply(t.feedbackId, text, t.replyId);
    else await actions.create(createLeadId as number, text);
  };

  const renderPending = (p: PendingSend) => (
    <div key={p.tempId} className="flex justify-end" data-testid="pending-send">
      <div className={`max-w-[85%] rounded-2xl px-3.5 py-2 border ${isDark ? "bg-[#FF3797]/10 border-[#FF3797]/25" : "bg-[#9E217B]/[0.06] border-[#9E217B]/20"}`}
        style={{ opacity: p.status === "sending" ? 0.6 : 1 }}>
        <p className={`text-[14px] leading-relaxed whitespace-pre-wrap break-words ${textPrimary}`}>{p.comment}</p>
        {p.status === "sending" ? (
          <p className={`mt-1 text-[10px] ${textSecondary}`}>Sending…</p>
        ) : (
          <p className="mt-1 text-[10px] text-red-500">
            Not sent{p.error ? ` · ${p.error}` : ""} ·{" "}
            <button type="button" className="underline font-semibold" onClick={() => void actions.retry(p.tempId)}>Retry</button>
            {" · "}
            <button type="button" className="underline" onClick={() => actions.discard(p.tempId)}>Discard</button>
          </p>
        )}
      </div>
    </div>
  );

  // ── Rendering ─────────────────────────────────────────────────────────────

  const menuFor = (t: Target) => (x: number, y: number) => setMenu({ target: t, x, y });

  const renderFeedback = (e: FeedbackEntryDto) => {
    const meta = leadMeta(e, showCustomer);
    const target: Target = { kind: "feedback", entry: e };
    const highlighted = tag?.feedbackId === e.id && !tag.replyId;
    return (
      <Swipeable key={e.id} enabled={!e.deleted} isDark={isDark} onSwipe={() => startReply(target)} onMenu={menuFor(target)}>
        <div className={`rounded-2xl border px-4 py-3 ${bgPanel} ${highlighted ? accentBorder : borderSubtle}`}>
          {meta.length > 0 && (
            <p className={`text-[11px] leading-snug ${textSecondary} truncate`} title={meta.join(" · ")}>
              {meta.join(" · ")}
            </p>
          )}
          {e.deleted ? (
            <p className={`mt-1.5 text-[14px] italic ${textSecondary}`}>This feedback was deleted.</p>
          ) : e.report ? (
            <ReportMessage entry={e} isDark={isDark} />
          ) : (
            <p className={`mt-1.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words ${textPrimary}`}>{e.comment}</p>
          )}
          <ReactionPills r={e.reactions} isDark={isDark} />
          <p className={`mt-2 text-[11px] ${textSecondary}`}>
            {e.author.label || e.author.name}
            {" · "}{fmtTime(e.createdAt)}
            {e.edited && !e.deleted ? " · Edited" : ""}
          </p>
        </div>
      </Swipeable>
    );
  };

  const renderReply = (e: FeedbackEntryDto, r: FeedbackReplyDto) => {
    const target: Target = { kind: "reply", entry: e, reply: r };
    const highlighted = tag?.replyId === r.id;
    return (
      <Swipeable key={r.id} enabled={!r.deleted && !e.deleted} isDark={isDark} onSwipe={() => startReply(target)} onMenu={menuFor(target)}>
        <div className={`flex ${r.mine ? "justify-end" : "justify-start"}`}>
          <div className={`max-w-[85%] rounded-2xl px-3.5 py-2 border ${r.mine
            ? (isDark ? "bg-[#FF3797]/10 border-[#FF3797]/25" : "bg-[#9E217B]/[0.06] border-[#9E217B]/20")
            : `${bgSubtle} ${borderSubtle}`
            } ${highlighted ? accentBorder : ""}`}>
            {r.quoted && (
              <div className={`mb-1.5 border-l-2 ${accentBorder} pl-2 py-0.5 rounded-sm ${isDark ? "bg-black/20" : "bg-white/60"}`}>
                <p className={`text-[10px] font-semibold ${textPrimary}`}>{r.quoted.authorLabel}</p>
                <p className={`text-[11px] ${textSecondary} line-clamp-2`}>{r.quoted.excerpt ?? "Deleted message"}</p>
              </div>
            )}
            {r.deleted ? (
              <p className={`text-[13px] italic ${textSecondary}`}>This message was deleted.</p>
            ) : (
              <p className={`text-[14px] leading-relaxed whitespace-pre-wrap break-words ${textPrimary}`}>{r.comment}</p>
            )}
            <ReactionPills r={r.reactions} isDark={isDark} />
            <p className={`mt-1 text-[10px] ${textSecondary}`}>
              {r.author.label || r.author.name}{" · "}{fmtTime(r.createdAt)}{r.edited && !r.deleted ? " · Edited" : ""}
            </p>
          </div>
        </div>
      </Swipeable>
    );
  };

  const menuTarget = menu?.target;
  const menuItem = menuTarget?.kind === "reply" ? menuTarget.reply : menuTarget?.entry;
  const canReplyTo = menuTarget ? menuTarget.entry.canReply && !menuTarget.entry.deleted : false;

  return (
    <div className={`flex flex-col h-full min-h-0 ${className}`}>
      <div
        ref={listRef}
        className="flex-1 min-h-0 overflow-y-auto px-3 md:px-5 py-4 space-y-5"
        onScroll={(ev) => {
          const el = ev.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {hasOlder && (
          <div className="flex justify-center">
            <button
              type="button"
              onClick={() => { stickToBottom.current = false; void loadOlder(); }}
              disabled={loadingOlder}
              className={`text-[12px] font-medium px-3 py-1 rounded-full border ${borderSubtle} ${textSecondary} disabled:opacity-50`}
            >
              {loadingOlder ? "Loading…" : "Load older feedback"}
            </button>
          </div>
        )}

        {loading && entries.length === 0 ? (
          <p className={`text-center text-[13px] py-10 ${textSecondary}`}>Loading feedback…</p>
        ) : error && entries.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-10" role="alert">
            <p className={`text-center text-[13px] ${textSecondary}`}>{error}</p>
            <button type="button" onClick={() => void actions.reload()}
              className={`text-[13px] font-medium px-4 py-1.5 rounded-full text-white ${accentBg}`}>
              Try Again
            </button>
          </div>
        ) : entries.length === 0 && pending.length === 0 ? (
          <div className="flex flex-col items-center justify-center text-center py-14 gap-2">
            <span className={`w-12 h-12 rounded-full flex items-center justify-center ${bgSubtle} ${textSecondary}`}>
              <IoChatboxOutline className="text-[22px]" />
            </span>
            <p className={`text-[15px] font-semibold ${textPrimary}`}>No Feedback Yet</p>
            <p className={`text-[13px] max-w-[280px] ${textSecondary}`}>
              {setupPending
                ? "CP Feedback is not set up on this server yet."
                : canStartNew
                  ? "Share how this Channel Partner's lead is going. The Sourcing Manager will be notified."
                  : "Feedback shared by the team will appear here."}
            </p>
          </div>
        ) : (
          <>
            {ordered.map((e) => {
              const waiting = pendingFor(e.id);
              return (
                <div key={e.id} className="space-y-2">
                  {renderFeedback(e)}
                  {(e.replies.length > 0 || waiting.length > 0) && (
                    <div className={`ml-3 md:ml-6 pl-3 border-l ${borderSubtle} space-y-2`}>
                      {e.replies.map((r) => renderReply(e, r))}
                      {waiting.map(renderPending)}
                    </div>
                  )}
                </div>
              );
            })}
            {pendingFor(null).map(renderPending)}
          </>
        )}
      </div>

      {/* ── Composer ── */}
      <div className={`flex-shrink-0 border-t ${borderSubtle} ${bgPanel} px-3 md:px-4 pt-2 pb-3`}>
        {notice && (
          <p role="alert" className="text-[12px] text-red-500 mb-1.5">{notice}</p>
        )}
        {(tag || editing) && (
          <div className={`flex items-start gap-2 mb-2 rounded-xl px-3 py-2 ${bgSubtle} border-l-4 ${accentBorder}`}>
            <div className="flex-1 min-w-0">
              <p className={`text-[11px] font-semibold ${textPrimary}`}>
                {editing ? "Editing message" : `Replying to ${tag!.label}`}
              </p>
              {tag && <p className={`text-[12px] truncate ${textSecondary}`}>{tag.excerpt || "Message"}</p>}
            </div>
            <button
              type="button"
              aria-label="Cancel"
              onClick={() => { setTag(null); if (editing) setDraft(""); setEditing(null); }}
              className={`p-1 rounded-full ${textSecondary} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}
            >
              <FaTimes className="text-[11px]" />
            </button>
          </div>
        )}
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(ev) => setDraft(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); void send(); }
              if (ev.key === "Escape") { setTag(null); setEditing(null); }
            }}
            disabled={!composerEnabled || sending || setupPending}
            placeholder={placeholder}
            rows={1}
            maxLength={MAX_LEN}
            className={`flex-1 resize-none rounded-2xl px-3.5 py-2.5 text-[14px] outline-none border ${borderSubtle} ${bgSubtle} ${textPrimary} disabled:opacity-60`}
            style={{ maxHeight: 120, minHeight: 40 }}
          />
          <button
            type="button"
            onClick={() => void send()}
            disabled={!composerEnabled || sending || !draft.trim()}
            aria-label={editing ? "Save" : "Send"}
            className={`flex-shrink-0 w-10 h-10 rounded-full flex items-center justify-center text-white ${accentBg} disabled:opacity-40`}
          >
            <FaPaperPlane className="text-[13px]" />
          </button>
        </div>
      </div>

      {/* ── Long-press menu ── */}
      {menu && menuItem && (
        <>
          <div className="fixed inset-0 z-[90]" onClick={() => setMenu(null)} onContextMenu={(ev) => { ev.preventDefault(); setMenu(null); }} />
          <div
            role="menu"
            className={`fixed z-[91] w-48 rounded-xl border shadow-xl py-1 ${bgPanel} ${borderSubtle}`}
            style={{
              left: Math.min(menu.x, (typeof window !== "undefined" ? window.innerWidth : 400) - 200),
              top: Math.min(menu.y, (typeof window !== "undefined" ? window.innerHeight : 600) - 230),
            }}
          >
            <div className={`flex items-center justify-around px-2 py-1.5 border-b ${borderSubtle}`}>
              {(["up", "down"] as const).map((rx) => (
                <button
                  key={rx}
                  type="button"
                  role="menuitem"
                  aria-label={rx === "up" ? "Thumbs up" : "Thumbs down"}
                  onClick={() => void doReact(menu.target, rx)}
                  className={`w-10 h-9 rounded-full flex items-center justify-center ${menuItem.reactions.mine === rx ? (isDark ? "bg-[#FF3797]/20" : "bg-[#9E217B]/10") : (isDark ? "hover:bg-white/10" : "hover:bg-black/5")
                    } ${textPrimary}`}
                >
                  {rx === "up" ? <FaThumbsUp /> : <FaThumbsDown />}
                </button>
              ))}
            </div>
            {canReplyTo && (
              <MenuButton icon={<FaReply />} label="Reply" isDark={isDark} onClick={() => startReply(menu.target)} />
            )}
            {menuItem.canEdit && (
              <MenuButton icon={<FaPen />} label="Edit" isDark={isDark} onClick={() => startEdit(menu.target)} />
            )}
            {menuItem.canDelete && (
              <MenuButton icon={<FaTrashAlt />} label="Delete" danger isDark={isDark} onClick={() => void doDelete(menu.target)} />
            )}
          </div>
        </>
      )}
    </div>
  );
}

function MenuButton({ icon, label, onClick, danger, isDark }: {
  icon: React.ReactNode; label: string; onClick: () => void; danger?: boolean; isDark: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`w-full flex items-center gap-3 px-3.5 py-2 text-[13px] text-left ${danger ? "text-red-500" : isDark ? "text-white" : "text-[#1D1D1F]"
        } ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"}`}
    >
      <span className="text-[12px] opacity-80">{icon}</span>
      {label}
    </button>
  );
}
