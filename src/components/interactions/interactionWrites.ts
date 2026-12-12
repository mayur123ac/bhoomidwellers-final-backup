// components/interactions/interactionWrites.ts — the timeline's writes.
//
// Nothing new is stored and no new endpoint is used: every function calls an EXISTING
// write API (POST /api/followups, the /api/cp-feedback family) with the body that API
// already takes. The server stays the permission authority; a refusal is shown, never
// worked around.

import { INTERACTIONS_CHANGED } from "./useLeadInteractions";

export type WriteResult<T = unknown> = { ok: true; data: T } | { ok: false; status: number; message: string };

async function send<T>(url: string, method: string, body?: unknown): Promise<WriteResult<T>> {
  try {
    const res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      return { ok: false, status: res.status, message: typeof json?.message === "string" ? json.message : "Something went wrong. Please try again." };
    }
    return { ok: true, data: (json.data ?? json) as T };
  } catch {
    return { ok: false, status: 0, message: "Network error. Please check your connection." };
  }
}

/** Tell every timeline of this lead (and every CP Feedback badge) that something changed. */
export function announceChange(leadId: number | string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(INTERACTIONS_CHANGED, { detail: { leadId } }));
  window.dispatchEvent(new Event("cp-feedback:changed"));
}

const newClientMessageId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

/** POST /api/followups. An attachment-only send carries an empty message and hasAttachments: true. */
export function postFollowUp(p: { leadId: number | string; message: string; authorName: string; authorRole: string; hasAttachments: boolean }) {
  return send<{ _id?: number | string }>("/api/followups", "POST", {
    leadId: String(p.leadId),
    salesManagerName: p.authorName,
    createdBy: p.authorRole === "admin" ? "admin" : "sales",
    message: p.message,
    siteVisitDate: null,
    clientMessageId: newClientMessageId(),
    hasAttachments: p.hasAttachments,
  });
}

/**
 * Start a CP Feedback thread. `expectSourcingManagerId` is the recipient the sender was shown; the
 * server compares it with the lead's effective Sourcing Manager and refuses (409) if it moved.
 */
export const postThread = (leadId: number | string, comment: string, expectSourcingManagerId?: number | null) =>
  send("/api/cp-feedback", "POST", {
    leadId: Number(leadId), comment,
    ...(expectSourcingManagerId ? { expectSourcingManagerId } : {}),
  });

export const postReply = (feedbackId: string, comment: string, quotedReplyId?: string | null) =>
  send(`/api/cp-feedback/${encodeURIComponent(feedbackId)}/replies`, "POST", { comment, quotedReplyId: quotedReplyId ?? null });

export const putReaction = (feedbackId: string, reaction: "up" | "down" | null, replyId?: string | null) =>
  send(`/api/cp-feedback/${encodeURIComponent(feedbackId)}/reactions`, "PUT", { reaction, replyId: replyId ?? null });

export const patchThread = (feedbackId: string, comment: string) =>
  send(`/api/cp-feedback/${encodeURIComponent(feedbackId)}`, "PATCH", { comment });

export const patchReply = (feedbackId: string, replyId: string, comment: string) =>
  send(`/api/cp-feedback/${encodeURIComponent(feedbackId)}/replies/${encodeURIComponent(replyId)}`, "PATCH", { comment });

export const deleteThread = (feedbackId: string) => send(`/api/cp-feedback/${encodeURIComponent(feedbackId)}`, "DELETE");

export const deleteReply = (feedbackId: string, replyId: string) =>
  send(`/api/cp-feedback/${encodeURIComponent(feedbackId)}/replies/${encodeURIComponent(replyId)}`, "DELETE");

export const markThreadsRead = (feedbackIds: string[]) =>
  send<{ marked: number }>("/api/cp-feedback/read", "POST", { feedbackIds: feedbackIds.slice(0, 100) });
