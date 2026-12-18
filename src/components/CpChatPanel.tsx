"use client";

import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  IoChatbubbleEllipsesOutline,
  IoSend,
  IoLocationOutline,
  IoCameraOutline,
  IoSearchOutline,
  IoCloseOutline,
  IoWarningOutline,
  IoCalendarOutline,
  IoPersonOutline,
  IoChevronBackOutline,
  IoStarOutline,
  IoStar,
  IoEllipsisHorizontalOutline,
  IoHappyOutline,
  IoAttachOutline,
  IoDocumentTextOutline,
  IoCheckmarkDoneOutline,
  IoCreateOutline,
  IoBusinessOutline,
  IoCheckmarkCircleOutline,
  IoListOutline,
  IoChevronForwardOutline,
  IoImageOutline,
  IoDownloadOutline,
  IoCloudUploadOutline,
  IoTrashOutline,
} from "react-icons/io5";
import CpFeedbackThread from "./cpFeedback/CpFeedbackThread";
import { useCpFeedbackUnread, canUseCpFeedbackClient } from "./cpFeedback/useCpFeedback";
import {
  isImageMime, formatFileSize, fileExtLabel,
  ALLOWED_MIME_TYPES, MAX_FILE_SIZE, MAX_FILES_PER_SEND,
} from "@/lib/cpChatAttachments";
import dynamic from "next/dynamic";
import BookingApplicationView from "./BookingApplicationView";
import LeadInteractionTimeline from "./interactions/LeadInteractionTimeline";
import { useInteractionsEnabled } from "./interactions/useLeadInteractions";
import { useCpResource } from "@/lib/hooks/useCpResource";
import { useDeltaPolling, DeltaHttpError } from "@/lib/hooks/useDeltaPolling";
import { useGeolocation, type GeoPosition } from "@/lib/hooks/useGeolocation";
import {
  CpChatRailSkeleton,
  CpChatThreadSkeleton,
  CpChatDetailsSkeleton,
  CpChatCardListSkeleton,
} from "./cp/CpSkeletons";

const CpCameraCapture = dynamic(() => import("./cp/CpCameraCapture"), { ssr: false });

/** Who generated a message, resolved server-side from the persisted creator. */
type Sender = {
  role: string;
  name: string;
  /** "Sales Manager · Mayur Acharya" — what is printed above the message. */
  label: string;
  /** neutral | blue | orange | magenta | system */
  tone: string;
  system: boolean;
};

/**
 * One item in the thread. `kind` mirrors cp_chat_messages.message_type; the CRM
 * event kinds are projected by the API from the authoritative tables and carry
 * only the fields a Channel Partner is allowed to see.
 */
/** Attachment metadata returned by the API. */
type ChatAttachment = {
  key: string;
  name: string;
  type: string;
  size: number;
  url: string;
};

/** Location metadata from camera capture. */
type CaptureLocation = {
  latitude: number;
  longitude: number;
  accuracy: number | null;
  captureTimestamp: string | null;
};

type ChatItem = {
  id: string;
  ts: number;
  kind: "text" | "visit" | "customer_update" | "booking_update" | "attachment";
  sender?: Sender;
  mine?: boolean;
  text?: string;
  pending?: boolean;
  source?: string;
  title?: string;
  // customer_update
  customer?: string;
  leadRef?: string;
  status?: string;
  feedback?: string;
  // booking_update
  bookingNo?: string;
  unitConfig?: string;
  building?: string;
  tower?: string;
  wing?: string;
  floor?: string;
  onDate?: string | null;
  // visit
  personMet?: string;
  location?: string;
  gps?: string;
  notes?: string;
  hasPhoto?: boolean;
  // attachment
  attachment?: ChatAttachment | null;
  /** Grouped attachments (assembled client-side from consecutive attachment rows). */
  _groupedAttachments?: ChatAttachment[];
  /** Upload progress (0-100) for pending messages */
  uploadProgress?: number;
  /** Location metadata from camera capture */
  captureLocation?: CaptureLocation | null;
};

const ts = (v: any) => (v ? new Date(v).getTime() : 0);
const fmtClock = (n: number) =>
  new Date(n).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
const fmtDay = (n: number) => {
  const d = new Date(n), today = new Date();
  const same = d.toDateString() === today.toDateString();
  const yest = new Date(today.getTime() - 864e5).toDateString() === d.toDateString();
  return same ? "Today" : yest ? "Yesterday"
    : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
};
const fmtStamp = (v: any) => (v ? `${fmtDay(ts(v))}, ${fmtClock(ts(v))}` : "—");
const initials = (s: string) =>
  (s || "?").trim().split(/\s+/).slice(0, 2).map(w => w[0]).join("").toUpperCase();
const fmtDate = (v: any) =>
  v ? new Date(v).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—";

/**
 * Accent per source, so a Receptionist update and a Sales Manager update are
 * distinguishable at a glance without a badge on every row. The tone arrives
 * from the API alongside the sender, never inferred from the viewer's own role.
 */
const TONES: Record<string, { text: string; dot: string }> = {
  blue: { text: "text-[#0A84FF]", dot: "bg-[#0A84FF]" },
  orange: { text: "text-[#FF9500]", dot: "bg-[#FF9500]" },
  magenta: { text: "text-[#FF3797]", dot: "bg-[#FF3797]" },
  neutral: { text: "text-[#86868B]", dot: "bg-[#86868B]" },
  system: { text: "text-[#86868B]", dot: "bg-[#86868B]" },
};
const toneOf = (s?: Sender) => TONES[s?.tone || "neutral"] || TONES.neutral;

/** One label/value line inside a CRM event card. */
function Row({ label, value, labelCls, valueCls }: {
  label: string; value?: string | null; labelCls: string; valueCls: string;
}) {
  return (
    <div className="flex justify-between items-start gap-3">
      <span className={`text-[12px] flex-shrink-0 ${labelCls}`}>{label}</span>
      <span className={`text-[12px] font-medium text-right break-words ${valueCls}`}>{value || "—"}</span>
    </div>
  );
}

/** The fields of a channel partner the conversation rail actually reads. */
type PartnerRailRow = {
  id: number;
  name?: string;
  company_name?: string;
  phone?: string;
  assigned_sourcing_manager_name?: string;
  updated_at?: string;
  created_at?: string;
};

/** Stable empty list — a `[]` literal would be a new identity every render. */
const NO_PARTNERS: PartnerRailRow[] = [];

/**
 * One item in the thread: a message bubble, or a CRM event card.
 *
 * Split out and memoised. The panel re-renders for plenty of reasons the thread
 * has no stake in — typing in the rail's search box, switching a filter chip,
 * starring a partner, opening the mobile drawer — and each of those was
 * rebuilding all 200 items. Now a render that leaves the messages alone leaves
 * their DOM alone, and an arriving message renders only itself.
 *
 * The disclosure rules are unchanged: every field below still comes from the
 * API's allow-list, and there is still no drill-through to the booking form or
 * the lead record.
 */
/** Inline image preview with lightbox click. */
function AttachmentImage({ att, isDark, onLightbox }: {
  att: ChatAttachment; isDark: boolean; onLightbox: (url: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onLightbox(att.url)}
      className="block rounded-xl overflow-hidden max-w-[280px] hover:opacity-90 transition-opacity cursor-pointer"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={att.url}
        alt={att.name}
        loading="lazy"
        className="w-full h-auto max-h-[300px] object-cover rounded-xl"
      />
    </button>
  );
}

/** Document attachment card. */
function AttachmentDoc({ att, isDark, cpId }: {
  att: ChatAttachment; isDark: boolean; cpId?: number;
}) {
  const bgSubtle = isDark ? "bg-[#2C2C2E]" : "bg-[#F2F2F7]";
  const textPrimary = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSecondary = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const ext = fileExtLabel(att.name);
  const extColor = ext === "PDF" ? "text-red-500" : ext === "DOC" || ext === "DOCX" ? "text-blue-500" : "text-green-600";

  return (
    <div className={`flex items-center gap-3 rounded-xl p-3 min-w-[200px] max-w-[300px] ${bgSubtle}`}>
      <div className={`w-10 h-10 rounded-lg flex items-center justify-center flex-shrink-0 ${isDark ? "bg-[#38383A]" : "bg-[#E5E5EA]"}`}>
        <span className={`text-[11px] font-bold ${extColor}`}>{ext}</span>
      </div>
      <div className="min-w-0 flex-1">
        <p className={`text-[13px] font-medium truncate ${textPrimary}`}>{att.name}</p>
        <p className={`text-[11px] ${textSecondary}`}>{ext} &middot; {formatFileSize(att.size)}</p>
      </div>
      <a
        href={att.url}
        target="_blank"
        rel="noopener noreferrer"
        download={att.name}
        className={`flex-shrink-0 p-1.5 rounded-full transition-colors ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} ${textSecondary}`}
        onClick={e => e.stopPropagation()}
      >
        <IoDownloadOutline size={16} />
      </a>
    </div>
  );
}

const ChatMessage = React.memo(function ChatMessage({
  m, newDay, isDark, onLightbox, cpId, isAdmin, onDelete,
}: { m: ChatItem; newDay: boolean; isDark: boolean; onLightbox: (url: string) => void; cpId?: number; isAdmin?: boolean; onDelete?: (messageId: string) => Promise<void> }) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const canDeleteMsg = isAdmin && onDelete && m.source === "cp_chat_messages" && !m.pending;

  const handleDelete = async () => {
    if (!onDelete) return;
    setDeleting(true);
    try {
      await onDelete(m.id);
    } catch {
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  const bgPanel = isDark ? "bg-[#1C1C1E]" : "bg-[#FFFFFF]";
  const bgSubtle = isDark ? "bg-[#2C2C2E]" : "bg-[#F2F2F7]";
  const borderSubtle = isDark ? "border-[#38383A]" : "border-[#E5E5EA]";
  const textPrimary = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSecondary = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const accentBg = isDark ? "bg-[#FF3797]" : "bg-[#9E217B]";
  const rowStyles = { labelCls: textSecondary, valueCls: textPrimary };

  // Collect all attachments (single or grouped)
  const attachments: ChatAttachment[] = m._groupedAttachments
    || (m.attachment ? [m.attachment] : []);
  const images = attachments.filter(a => isImageMime(a.type));
  const docs = attachments.filter(a => !isImageMime(a.type));
  const hasAttachments = attachments.length > 0;

  return (
    <div className="w-full">
      {newDay && (
        <div className="flex justify-center my-6">
          <span className={`text-[11px] font-medium ${textSecondary}`}>
            {fmtDay(m.ts)}
          </span>
        </div>
      )}

      {m.kind === "text" || m.kind === "attachment" ? (
        <div className={`flex w-full ${m.mine ? "justify-end" : "justify-start"} group`}>
          <div className={`max-w-[75%] flex flex-col ${m.mine ? "items-end" : "items-start"}`}>
            {!m.mine && m.sender?.label && (
              <span className={`text-[11px] font-medium mb-1 px-1 ${toneOf(m.sender).text}`}>
                {m.sender.label}
              </span>
            )}

            {/* Upload progress */}
            {m.pending && m.uploadProgress != null && m.uploadProgress < 100 && (
              <div className={`w-full mb-1 rounded-full h-1 overflow-hidden ${isDark ? "bg-[#38383A]" : "bg-[#E5E5EA]"}`}>
                <div
                  className={`h-full rounded-full transition-all ${isDark ? "bg-[#FF3797]" : "bg-[#9E217B]"}`}
                  style={{ width: `${m.uploadProgress}%` }}
                />
              </div>
            )}

            <div className={`flex flex-col relative overflow-hidden ${m.mine
              ? `rounded-2xl rounded-tr-sm ${hasAttachments && images.length > 0 ? '' : accentBg} text-white`
              : `rounded-2xl rounded-tl-sm ${isDark ? 'bg-[#2C2C2E] text-white' : 'bg-[#E5E5EA] text-[#1D1D1F]'}`
              }`} style={{ opacity: m.pending ? 0.6 : 1 }}>

              {/* Image attachments */}
              {images.length > 0 && (
                <div className={`${images.length === 1 ? '' : 'grid gap-1'} ${images.length === 2 ? 'grid-cols-2' :
                  images.length >= 3 ? 'grid-cols-2' : ''
                  } ${m.mine ? accentBg : ''}`}
                  style={{ padding: images.length > 0 ? '3px' : undefined }}
                >
                  {images.map((img, i) => (
                    <AttachmentImage key={img.key || i} att={img} isDark={isDark} onLightbox={onLightbox} />
                  ))}
                </div>
              )}

              {/* Document attachments */}
              {docs.length > 0 && (
                <div className={`flex flex-col gap-1.5 ${images.length > 0 ? 'px-3 pt-2' : 'px-3 pt-2.5'} ${!m.text ? 'pb-1' : ''}`}>
                  {docs.map((doc, i) => (
                    <AttachmentDoc key={doc.key || i} att={doc} isDark={isDark} cpId={cpId} />
                  ))}
                </div>
              )}

              {/* Text content */}
              {m.text ? (
                <div className={`${hasAttachments ? 'px-4 pt-2 pb-2.5' : 'px-4 py-2.5'} ${!hasAttachments && m.mine ? accentBg : ''
                  }`}>
                  <p className="text-[15px] leading-snug whitespace-pre-wrap break-words">
                    {m.text}
                  </p>
                </div>
              ) : null}

              {/* Location metadata */}
              {m.captureLocation && (
                <div className={`px-4 pt-1.5 flex items-center gap-1.5 text-[10px] ${m.mine ? 'text-white/60' : textSecondary}`}>
                  <IoLocationOutline size={10} />
                  <a
                    href={`https://maps.google.com/?q=${m.captureLocation.latitude},${m.captureLocation.longitude}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline"
                    onClick={e => e.stopPropagation()}
                  >
                    {m.captureLocation.latitude.toFixed(5)}, {m.captureLocation.longitude.toFixed(5)}
                    {m.captureLocation.accuracy != null && m.captureLocation.accuracy < 100 && ` (~${Math.round(m.captureLocation.accuracy)}m)`}
                  </a>
                </div>
              )}

              {/* Timestamp footer */}
              <div className={`px-4 pb-2 ${!m.text && !hasAttachments && !m.captureLocation ? 'pt-2' : ''} self-end flex items-center gap-1 text-[10px] ${m.mine ? 'text-white/70' : textSecondary}`}>
                <span>{m.pending ? "Sending..." : fmtClock(m.ts)}</span>
                {m.mine && !m.pending && <IoCheckmarkDoneOutline size={12} />}
              </div>
            </div>
            {canDeleteMsg && (
              <div className={`opacity-0 group-hover:opacity-100 transition-opacity mt-1 ${m.mine ? 'self-end' : 'self-start'}`}>
                {confirmDelete ? (
                  <div className={`inline-flex items-center gap-2 text-[11px] font-medium rounded-lg px-2.5 py-1 ${isDark ? 'bg-[#2C2C2E]' : 'bg-[#F2F2F7]'}`}>
                    <button onClick={handleDelete} disabled={deleting}
                      className="text-red-500 hover:text-red-400 disabled:opacity-50 cursor-pointer">
                      {deleting ? "Deleting\u2026" : "Delete"}
                    </button>
                    <span className={textSecondary}>&middot;</span>
                    <button onClick={() => setConfirmDelete(false)} disabled={deleting}
                      className={`${textSecondary} hover:opacity-70 cursor-pointer`}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmDelete(true)}
                    className={`flex items-center p-1 rounded-full transition-colors cursor-pointer ${isDark ? 'hover:bg-white/10' : 'hover:bg-black/5'} ${textSecondary} hover:text-red-500`}
                    title="Delete message"
                  >
                    <IoTrashOutline size={13} />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* CRM event card — unchanged */
        <div className="flex justify-center my-4 w-full">
          <div className={`w-full max-w-sm rounded-2xl p-4 flex flex-col gap-3 shadow-sm border ${bgPanel} ${borderSubtle}`}>
            <div className="flex items-center gap-3">
              <div className={`w-10 h-10 rounded-full flex items-center justify-center ${bgSubtle} ${toneOf(m.sender).text}`}>
                {m.kind === "visit" ? <IoLocationOutline size={20} /> :
                  m.kind === "booking_update" ? <IoBusinessOutline size={20} /> :
                    <IoDocumentTextOutline size={20} />}
              </div>
              <div className="min-w-0">
                <p className={`text-[14px] font-semibold tracking-tight uppercase ${textPrimary}`}>
                  {m.title || (m.kind === "booking_update" ? "Booking Update" : "Customer Update")}
                </p>
                {m.sender?.label && (
                  <p className={`text-[12px] font-medium truncate ${toneOf(m.sender).text}`}>
                    {m.sender.label}
                  </p>
                )}
                <p className={`text-[11px] ${textSecondary}`}>{fmtStamp(m.ts)}</p>
              </div>
            </div>
            <div className={`p-3 rounded-xl flex flex-col gap-2 ${bgSubtle}`}>
              {m.kind === "visit" && (
                <>
                  <Row label="Met with" value={m.personMet} {...rowStyles} />
                  {m.gps ? (
                    <div className="flex justify-between items-start gap-2">
                      <span className={`text-[12px] ${textSecondary}`}>Location</span>
                      <a href={`https://maps.google.com/?q=${encodeURIComponent(m.gps)}`}
                        target="_blank" rel="noopener noreferrer"
                        className="text-[12px] font-medium text-right text-blue-500 hover:underline">
                        {m.location || "View on map"}
                      </a>
                    </div>
                  ) : (
                    <Row label="Location" value={m.location} {...rowStyles} />
                  )}
                  {m.notes && <Row label="Notes" value={m.notes} {...rowStyles} />}
                </>
              )}
              {m.kind === "customer_update" && (
                <>
                  <Row label="Customer" value={m.customer} {...rowStyles} />
                  <Row label="Lead" value={m.leadRef} {...rowStyles} />
                  <Row label="Status" value={m.status} {...rowStyles} />
                  <Row label="Feedback" value={m.feedback} {...rowStyles} />
                </>
              )}
              {m.kind === "booking_update" && (
                <>
                  <Row label="Booking ID" value={m.bookingNo} {...rowStyles} />
                  <Row label="Customer" value={m.customer} {...rowStyles} />
                  {m.unitConfig && <Row label="Unit" value={m.unitConfig} {...rowStyles} />}
                  {m.building && <Row label="Building" value={m.building} {...rowStyles} />}
                  {m.tower && <Row label="Tower" value={m.tower} {...rowStyles} />}
                  {m.wing && <Row label="Wing" value={m.wing} {...rowStyles} />}
                  {m.floor && <Row label="Floor" value={m.floor} {...rowStyles} />}
                  {m.status && <Row label="Status" value={m.status} {...rowStyles} />}
                  {m.onDate && <Row label="Date" value={fmtDate(m.onDate)} {...rowStyles} />}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

/**
 * The message composer, with its own draft state.
 *
 * It used to be inline, reading a `draft` held on the panel. Every keystroke
 * therefore re-rendered the panel, and with it the whole thread — up to 200
 * messages and event cards — plus the partner rail and the details column,
 * before the character appeared. Owning the draft here confines a keystroke to
 * this one textarea.
 *
 * `onSend` rejects when the message did not go: the draft is put back so
 * nothing typed is lost, which is what the panel used to do.
 */
/** Staged file for attachment preview. */
type StagedFile = {
  file: File;
  id: string;
  previewUrl?: string;
};

const Composer = React.memo(function Composer({
  isDark, onSend, onSendWithFiles, onOpenCamera, geoPosition,
}: {
  isDark: boolean;
  onSend: (text: string, geo?: GeoPosition | null) => Promise<void>;
  onSendWithFiles: (text: string, files: File[], geo?: GeoPosition | null) => Promise<void>;
  onOpenCamera: () => void;
  geoPosition?: GeoPosition | null;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [staged, setStaged] = useState<StagedFile[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  const bgApp = isDark ? "bg-[#000000]" : "bg-[#F5F5F7]";
  const bgPanel = isDark ? "bg-[#1C1C1E]" : "bg-[#FFFFFF]";
  const bgSubtle = isDark ? "bg-[#2C2C2E]" : "bg-[#F2F2F7]";
  const borderSubtle = isDark ? "border-[#38383A]" : "border-[#E5E5EA]";
  const textPrimary = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSecondary = isDark ? "text-[#98989D]" : "text-[#86868B]";

  const addFiles = useCallback((fileList: FileList | null) => {
    if (!fileList) return;
    const incoming = Array.from(fileList);
    const errors: string[] = [];

    setStaged(prev => {
      const total = prev.length + incoming.length;
      if (total > MAX_FILES_PER_SEND) {
        errors.push(`Maximum ${MAX_FILES_PER_SEND} files at a time.`);
        return prev;
      }
      const added: StagedFile[] = [];
      for (const file of incoming) {
        if (file.size > MAX_FILE_SIZE) {
          errors.push(`"${file.name}" exceeds 10 MB.`);
          continue;
        }
        if (!ALLOWED_MIME_TYPES.has(file.type)) {
          errors.push(`"${file.name}" is not a supported file type.`);
          continue;
        }
        const previewUrl = isImageMime(file.type) ? URL.createObjectURL(file) : undefined;
        added.push({ file, id: `${Date.now()}_${Math.random().toString(36).slice(2)}`, previewUrl });
      }
      if (errors.length > 0) setSendError(errors.join(" "));
      return [...prev, ...added];
    });
  }, []);

  const removeStaged = useCallback((id: string) => {
    setStaged(prev => {
      const item = prev.find(s => s.id === id);
      if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
      return prev.filter(s => s.id !== id);
    });
  }, []);

  // Cleanup blob URLs on unmount
  useEffect(() => {
    return () => {
      staged.forEach(s => { if (s.previewUrl) URL.revokeObjectURL(s.previewUrl); });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canSend = (draft.trim() || staged.length > 0) && !sending;

  const submit = async () => {
    if (!canSend) return;
    const text = draft.trim();
    const files = staged.map(s => s.file);
    setDraft(""); setSending(true); setSendError("");

    // Clear staged files (revoke URLs)
    staged.forEach(s => { if (s.previewUrl) URL.revokeObjectURL(s.previewUrl); });
    setStaged([]);

    try {
      if (files.length > 0) {
        await onSendWithFiles(text, files, geoPosition);
      } else {
        await onSend(text, geoPosition);
      }
    } catch (e: any) {
      setDraft(text);
      setSendError(e?.message || "Message could not be sent.");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={`flex-shrink-0 px-4 py-3 md:px-6 md:py-4 z-20 ${bgApp}`}>
      {sendError && (
        <p className="text-[11px] mb-2 text-red-500 font-medium ml-2">{sendError}</p>
      )}

      {/* Staged files preview strip */}
      {staged.length > 0 && (
        <div className={`flex gap-2 mb-2 overflow-x-auto pb-1 custom-scrollbar`}>
          {staged.map(s => (
            <div
              key={s.id}
              className={`relative flex-shrink-0 rounded-xl overflow-hidden border ${borderSubtle} ${bgSubtle}`}
            >
              {s.previewUrl ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img src={s.previewUrl} alt={s.file.name}
                  className="w-20 h-20 object-cover" />
              ) : (
                <div className="w-20 h-20 flex flex-col items-center justify-center px-1">
                  <span className="text-[10px] font-bold text-blue-500">{fileExtLabel(s.file.name)}</span>
                  <span className={`text-[9px] mt-0.5 truncate max-w-full ${textSecondary}`}>{s.file.name}</span>
                </div>
              )}
              <button
                onClick={() => removeStaged(s.id)}
                className="absolute top-0.5 right-0.5 w-5 h-5 rounded-full bg-black/60 text-white flex items-center justify-center hover:bg-black/80"
              >
                <IoCloseOutline size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Composer pill */}
      <div className={`flex items-end gap-2 rounded-3xl px-3 py-1.5 transition-all border ${bgPanel} ${borderSubtle}`}>
        {/* Attachment button */}
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={sending}
          className={`flex items-center justify-center w-8 h-8 self-center rounded-full transition-colors ${textSecondary} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} disabled:opacity-40`}
          title="Attach files"
        >
          <IoAttachOutline size={18} />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".jpg,.jpeg,.png,.webp,.gif,.pdf,.doc,.docx,.xls,.xlsx,.csv,.txt"
          className="hidden"
          onChange={e => { addFiles(e.target.files); e.target.value = ""; }}
        />

        {/* Photo button */}
        <button
          type="button"
          onClick={() => imageInputRef.current?.click()}
          disabled={sending}
          className={`flex items-center justify-center w-8 h-8 self-center rounded-full transition-colors ${textSecondary} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} disabled:opacity-40`}
          title="Send photos"
        >
          <IoImageOutline size={18} />
        </button>
        <input
          ref={imageInputRef}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/gif"
          className="hidden"
          onChange={e => { addFiles(e.target.files); e.target.value = ""; }}
        />

        {/* Camera button */}
        <button
          type="button"
          onClick={onOpenCamera}
          disabled={sending}
          className={`flex items-center justify-center w-8 h-8 self-center rounded-full transition-colors ${textSecondary} ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} disabled:opacity-40`}
          title="Take photo"
        >
          <IoCameraOutline size={18} />
        </button>

        {/* GPS status indicator */}
        {geoPosition && (
          <div className={`flex items-center gap-0.5 self-center text-[9px] font-medium text-green-500 select-none`} title={`GPS: ${geoPosition.latitude.toFixed(5)}, ${geoPosition.longitude.toFixed(5)}`}>
            <IoLocationOutline size={11} />
            <span className="hidden sm:inline">GPS</span>
          </div>
        )}

        <textarea
          rows={1} value={draft}
          disabled={sending}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); } }}
          placeholder="iMessage"
          className={`flex-1 bg-transparent outline-none resize-none text-[15px] max-h-24 py-2 disabled:cursor-not-allowed leading-snug ${textPrimary} placeholder:text-[#86868B]`}
        />

        <button onClick={submit} disabled={!canSend}
          className={`flex items-center justify-center w-8 h-8 self-center rounded-full text-white transition-all ${!canSend
            ? "bg-[#D1D1D6] dark:bg-[#38383A]"
            : "bg-[#007AFF] hover:scale-105"
            }`}>
          <IoSend size={14} className="ml-0.5" />
        </button>
      </div>
    </div>
  );
});

// ── Feedback tab ────────────────────────────────────────────────────────────
//
// Rendered by components/cpFeedback/CpFeedbackThread, from /api/cp-feedback only.
// Follow-ups, site-visit notes, reminders and CP chat messages are a separate
// feature and are never shown or classified as feedback.

function CpChatPanel({
  user, isDark, t, isAdmin = false, partnerListUrl, onBack, headerLabel,
}: {
  user: any; isDark: boolean; t: any; isAdmin?: boolean;
  /** Override the partner-list URL. Defaults to "/api/channel-partners". */
  partnerListUrl?: string;
  /** When set, a Back button is shown in the rail header. */
  onBack?: () => void;
  /** Persistent label shown above "Messages" (e.g. manager context). */
  headerLabel?: string;
}) {
  const [cpId, setCpId] = useState<number | null>(null);
  const [data, setData] = useState<any>(null);
  /** Thread + About, from /chat. Kept separate from `data` so the Enquiries and
   *  Bookings tabs keep reading the overview payload exactly as before. */
  const [chat, setChat] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [listFilter, setListFilter] = useState<"All" | "Unread" | "Favourites">("All");
  const [favourites, setFavourites] = useState<Record<string, boolean>>({});

  const [activeTab, setActiveTab] = useState<"chat" | "feedback" | "leadActivity" | "visits" | "enquiries" | "bookings">("chat");
  const feedbackUnread = useCpFeedbackUnread(canUseCpFeedbackClient(user?.role));
  // "Lead activity": the unified, LEAD-scoped timeline. The partner-level Chat and the
  // CP-wide Feedback tab stay exactly as they were; this tab exists only while the server
  // says the unified timeline is on, and shows one selected lead at a time.
  const timelineOn = useInteractionsEnabled(true);
  const [leadActivityId, setLeadActivityId] = useState<number | null>(null);
  const [rightTab, setRightTab] = useState<"details" | "about">("details");
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  const [pending, setPending] = useState<ChatItem[]>([]);
  const [seen, setSeen] = useState<Record<string, number>>({});
  // viewBooking / viewEnquiry back the Bookings and Enquiries tabs, which are
  // internal CRM views for the signed-in employee. Chat cards no longer open
  // them — an event card carries its approved fields and nothing more.
  const [viewBooking, setViewBooking] = useState<any>(null);
  const [viewEnquiry, setViewEnquiry] = useState<any>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  // Auto-capture GPS for geolocation tagging on all messages
  const geo = useGeolocation();
  useEffect(() => { geo.capture(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  // --- Style Tokens (Apple-inspired) ---
  const bgApp = isDark ? "bg-[#000000]" : "bg-[#F5F5F7]";
  const bgPanel = isDark ? "bg-[#1C1C1E]" : "bg-[#FFFFFF]";
  const bgSubtle = isDark ? "bg-[#2C2C2E]" : "bg-[#F2F2F7]";
  const borderSubtle = isDark ? "border-[#38383A]" : "border-[#E5E5EA]";
  const textPrimary = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSecondary = isDark ? "text-[#98989D]" : "text-[#86868B]";
  // accentBg / rowStyles moved into <ChatMessage>, the only thing that read
  // them, when the thread was split out and memoised.

  // The conversation rail. Cached across mounts, so leaving CP Chat for another
  // view and coming back paints the same list immediately instead of showing
  // "Loading..." for another ~155 ms round trip; it revalidates behind the list
  // and only re-renders if the rows actually changed.
  const {
    data: partners, loading: loadingList, error: listErrorValue,
  } = useCpResource<PartnerRailRow[]>(partnerListUrl || "/api/channel-partners", { initial: NO_PARTNERS });
  const listError = listErrorValue && partners.length === 0 ? listErrorValue : "";

  useEffect(() => {
    try { setSeen(JSON.parse(localStorage.getItem("cpChatSeen") || "{}")); } catch { }
    try { setFavourites(JSON.parse(localStorage.getItem("cpChatFavourites") || "{}")); } catch { }
  }, []);

  // ── Rail summary: unread count + last message time per partner ──
  // Polled on the shared delta engine (5 s base, idle back-off, paused while the
  // tab is hidden). "Seen" stays the browser marker above; partners never opened
  // count from a one-time baseline so the first visit is not all unread.
  const [summary, setSummary] = useState<Record<string, { lastAt: number; unread: number }>>({});
  const seenRef = useRef(seen);
  const lastSummaryRef = useRef("");
  const activeCpRef = useRef<number | null>(null);
  useEffect(() => { seenRef.current = seen; activeCpRef.current = cpId; });

  const markSeen = useCallback((id: number) => {
    setSeen(prev => {
      const next = { ...prev, [String(id)]: Date.now() };
      try { localStorage.setItem("cpChatSeen", JSON.stringify(next)); } catch { }
      return next;
    });
    setSummary(prev => (prev[String(id)]?.unread ? { ...prev, [String(id)]: { ...prev[String(id)], unread: 0 } } : prev));
  }, []);

  const fetchSummary = useCallback(async (signal?: AbortSignal): Promise<"changes" | "idle"> => {
    let baseline = 0;
    try {
      baseline = Number(localStorage.getItem("cpChatSeenBaseline")) || 0;
      if (!baseline) { baseline = Date.now(); localStorage.setItem("cpChatSeenBaseline", String(baseline)); }
    } catch { baseline = Date.now(); }
    const res = await fetch("/api/channel-partners/chat-summary", {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", signal,
      body: JSON.stringify({ seen: seenRef.current, baseline }),
    });
    if (!res.ok) throw new DeltaHttpError(res.status);
    const json = await res.json();
    if (!json?.success) throw new Error(json?.message || "Summary failed");
    const next: Record<string, { lastAt: number; unread: number }> = {};
    for (const it of json.data.items as { cpId: number; lastMessageAt: string; unread: number }[]) {
      next[String(it.cpId)] = { lastAt: Date.parse(it.lastMessageAt) || 0, unread: it.unread };
    }
    // The open conversation is being read: keep its marker current instead of counting it.
    const active = activeCpRef.current;
    if (active != null && next[String(active)]?.unread) {
      next[String(active)] = { ...next[String(active)], unread: 0 };
      markSeen(active);
    }
    // Compare against the last applied payload (a ref: a setState updater may run later).
    const json2 = JSON.stringify(next);
    if (json2 === lastSummaryRef.current) return "idle";
    lastSummaryRef.current = json2;
    setSummary(next);
    return "changes";
  }, [markSeen]);

  useDeltaPolling({
    key: "cp-rail-summary",
    activeMs: 5000,
    initialDelayMs: 0,
    getCursor: () => "summary",
    fullRefresh: async () => { await fetchSummary(); },
    poll: (_cursor, signal) => fetchSummary(signal),
  });

  // When the partner list URL changes (e.g. switching sourcing managers),
  // clear the selected conversation so stale data from the previous context
  // cannot remain on screen.
  const prevUrlRef = useRef(partnerListUrl);
  useEffect(() => {
    if (prevUrlRef.current !== partnerListUrl) {
      setCpId(null);
      setData(null);
      setChat(null);
      setPending([]);
      prevUrlRef.current = partnerListUrl;
    }
  }, [partnerListUrl]);

  // Delta sync refs — cursor is the server clock, fingerprint detects CRM event changes
  const cursorRef = useRef<string | null>(null);
  const fingerprintRef = useRef<string | null>(null);

  const fetchChat = useCallback(async (id: number) => {
    setLoading(true); setError("");
    try {
      const [overviewRes, chatRes] = await Promise.all([
        fetch(`/api/channel-partners/${id}/overview`),
        fetch(`/api/channel-partners/${id}/chat`),
      ]);
      const [overview, thread] = await Promise.all([overviewRes.json(), chatRes.json()]);
      if (!overview.success) throw new Error(overview.message || "Could not load this conversation.");
      if (!thread.success) throw new Error(thread.message || "Could not load this conversation.");
      setData(overview.data);
      setChat(thread.data);
      cursorRef.current = thread.data?.cursor ?? null;
      fingerprintRef.current = thread.data?.fingerprint ?? null;
      setPending([]);
    } catch (e: any) {
      setData(null); setChat(null);
      setError(e?.message || "Could not load this conversation.");
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    if (cpId == null) return;
    cursorRef.current = null;
    fingerprintRef.current = null;
    fetchChat(cpId);
    markSeen(cpId);
  }, [cpId, fetchChat, markSeen]);

  // ── Delta polling — delivers other users' messages without refresh ──
  // The loop (2s active, adaptive idle back-off, exponential error back-off,
  // pause while hidden, 5-minute full refresh) lives in useDeltaPolling and is
  // shared with CP Feedback. This callback is only the chat-specific part.
  useDeltaPolling({
    key: cpId,
    getCursor: () => cursorRef.current,
    fullRefresh: () => (cpId == null ? Promise.resolve() : fetchChat(cpId)),
    poll: async (cursor, signal) => {
      const res = await fetch(
        `/api/channel-partners/${cpId}/chat?since=${encodeURIComponent(cursor)}`,
        { cache: "no-store", signal }
      );
      if (!res.ok) throw new DeltaHttpError(res.status);
      const json = await res.json();
      if (!json?.success) throw new Error(json?.message || "Poll failed");
      const d = json.data;
      if (d.fingerprint !== fingerprintRef.current) return "full";
      cursorRef.current = d.cursor;
      if (!(d.messages?.length > 0)) return "idle";
      setChat((prev: any) => {
        if (!prev) return prev;
        const map = new Map((prev.messages || []).map((m: any) => [m.id, m]));
        for (const m of d.messages) map.set(m.id, m);
        return { ...prev, messages: [...map.values()].sort((a: any, b: any) => a.ts - b.ts) };
      });
      fingerprintRef.current = d.fingerprint;
      return "changes";
    },
  });

  const partner = data?.partner;
  const railRow = partners.find(p => p.id === cpId);

  // Memoised: this walks every partner and builds a concatenated lowercase
  // string per row. Unmemoised it re-ran on every render of the panel —
  // including every keystroke in the composer, which has nothing to do with the
  // partner rail.
  const deferredSearch = useDeferredValue(search);
  const filtered = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return partners.filter(p => {
      const matchSearch = !q || `${p.name || ""} ${p.company_name || ""} ${p.phone || ""} ${p.assigned_sourcing_manager_name || ""}`
        .toLowerCase().includes(q);

      const unread = (summary[String(p.id)]?.unread ?? 0) > 0 || (feedbackUnread.byCp[String(p.id)] ?? 0) > 0;

      if (listFilter === "Unread") return matchSearch && unread;
      if (listFilter === "Favourites") return matchSearch && !!favourites[String(p.id)];
      return matchSearch;
    })
      // Newest conversation on top, like a messaging app: anything unread first,
      // then by last message time; partners with no messages keep list order.
      .map((p, i) => ({ p, i }))
      .sort((a, b) => {
        const ua = ((summary[String(a.p.id)]?.unread ?? 0) + (feedbackUnread.byCp[String(a.p.id)] ?? 0)) > 0 ? 1 : 0;
        const ub = ((summary[String(b.p.id)]?.unread ?? 0) + (feedbackUnread.byCp[String(b.p.id)] ?? 0)) > 0 ? 1 : 0;
        if (ua !== ub) return ub - ua;
        const la = summary[String(a.p.id)]?.lastAt ?? 0;
        const lb = summary[String(b.p.id)]?.lastAt ?? 0;
        if (la !== lb) return lb - la;
        return a.i - b.i;
      })
      .map(x => x.p);
  }, [partners, deferredSearch, listFilter, favourites, summary, feedbackUnread]);

  const toggleFavourite = () => {
    if (cpId == null) return;
    setFavourites(prev => {
      const next = { ...prev, [String(cpId)]: !prev[String(cpId)] };
      try { localStorage.setItem("cpChatFavourites", JSON.stringify(next)); } catch { }
      return next;
    });
  };

  /**
   * The thread is assembled server-side now.
   *
   * It used to be built here by walking the overview payload — every enquiry
   * became a "customer" card and every booking a "booking" card, regardless of
   * whether the CRM event had actually happened. The API now projects only
   * events whose event → lead → partner → organization chain it can prove, and
   * strips them to the fields a Channel Partner may see, so the panel renders
   * what it is given rather than deciding for itself.
   */
  // Memoised: copying and re-sorting the whole thread on every render made every
  // composer keystroke O(n log n), and produced a new array identity each time,
  // which is what the scroll-to-bottom effect below keys off.
  const thread: ChatItem[] = useMemo(() => {
    const sorted = [...(chat?.messages || []), ...pending].sort(
      (a: ChatItem, b: ChatItem) => a.ts - b.ts
    );

    // Group consecutive attachment messages from the same sender (within 2s)
    // into one visual item with _groupedAttachments.
    const grouped: ChatItem[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const m = sorted[i];
      if (m.kind === "attachment" && m.attachment && !m.pending) {
        // Check if previous grouped item can absorb this one
        const prev = grouped.length > 0 ? grouped[grouped.length - 1] : null;
        if (
          prev &&
          prev.kind === "attachment" &&
          prev.mine === m.mine &&
          (prev as any).senderUserId != null &&
          (prev as any).senderUserId === (m as any).senderUserId &&
          Math.abs(prev.ts - m.ts) < 2000
        ) {
          // Merge into previous group
          if (!prev._groupedAttachments) {
            prev._groupedAttachments = prev.attachment ? [prev.attachment] : [];
          }
          prev._groupedAttachments.push(m.attachment);
          // Append text if this row carries text too
          if (m.text && !prev.text) prev.text = m.text;
          continue;
        }
      }
      grouped.push({ ...m });
    }
    return grouped;
  }, [chat?.messages, pending]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [thread.length, cpId, activeTab]);

  /**
   * Posts to cp_chat_messages via the CP chat route.
   *
   * Previously this wrote a follow_up against the partner's newest enquiry,
   * which is why the composer was disabled for any partner without a lead. CP
   * messages are partner-scoped now, so every partner can be messaged.
   */
  // Called by <Composer>, which owns the draft. Throws on failure so the
  // composer can put the text back — the same recovery as before, just on the
  // side of the boundary that holds the text.
  /** Merge POST-confirmed items into chat state and retire the matching pending item. */
  const confirmSend = useCallback((confirmed: any[], pendingId: string) => {
    if (confirmed?.length) {
      setChat((prev: any) => {
        if (!prev) return prev;
        const map = new Map((prev.messages || []).map((m: any) => [m.id, m]));
        for (const m of confirmed) map.set(m.id, m);
        return { ...prev, messages: [...map.values()].sort((a: any, b: any) => a.ts - b.ts) };
      });
    }
    setPending(p => p.filter(m => m.id !== pendingId));
    const active = activeCpRef.current;
    if (active != null && confirmed?.length) {
      setSummary(prev => ({ ...prev, [String(active)]: { lastAt: Date.now(), unread: 0 } }));
    }
  }, []);

  const send = useCallback(async (text: string, geoPos?: GeoPosition | null) => {
    if (cpId == null) return;
    const loc = geoPos || geo.position;
    const optimistic: ChatItem = {
      id: `p${Date.now()}`, ts: Date.now(), kind: "text",
      sender: { role: "", name: user?.name || "You", label: user?.name || "You", tone: "magenta", system: false },
      mine: true, text, pending: true,
      captureLocation: loc ? { latitude: loc.latitude, longitude: loc.longitude, accuracy: loc.accuracy, captureTimestamp: null } : null,
    };
    setPending(p => [...p, optimistic]);
    try {
      const payload: any = { text };
      if (loc) {
        payload.latitude = loc.latitude;
        payload.longitude = loc.longitude;
        payload.accuracy = loc.accuracy;
      }
      const res = await fetch(`/api/channel-partners/${cpId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.message || "Send failed.");
      confirmSend(json.data, optimistic.id);
    } catch (e: any) {
      setPending(p => p.filter(m => m.id !== optimistic.id));
      throw new Error(e?.message || "Message could not be sent.");
    }
  }, [cpId, user?.name, confirmSend, geo.position]);

  /** Send a message with file attachments via multipart/form-data. */
  const sendWithFiles = useCallback(async (text: string, files: File[], geoPos?: GeoPosition | null) => {
    if (cpId == null) return;
    const loc = geoPos || geo.position;
    const optimisticId = `p${Date.now()}`;
    const optimistic: ChatItem = {
      id: optimisticId, ts: Date.now(), kind: "attachment",
      sender: { role: "", name: user?.name || "You", label: user?.name || "You", tone: "magenta", system: false },
      mine: true, text: text || `Sending ${files.length} file${files.length > 1 ? "s" : ""}...`,
      pending: true, uploadProgress: 0,
      captureLocation: loc ? { latitude: loc.latitude, longitude: loc.longitude, accuracy: loc.accuracy, captureTimestamp: null } : null,
    };
    setPending(p => [...p, optimistic]);

    try {
      const formData = new FormData();
      if (text) formData.append("text", text);
      for (const file of files) formData.append("files", file);
      if (loc) {
        formData.append("latitude", String(loc.latitude));
        formData.append("longitude", String(loc.longitude));
        formData.append("accuracy", String(loc.accuracy));
      }

      const res = await fetch(`/api/channel-partners/${cpId}/chat`, {
        method: "POST",
        body: formData,
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.message || "Upload failed.");
      confirmSend(json.data, optimisticId);
    } catch (e: any) {
      setPending(p => p.filter(m => m.id !== optimisticId));
      throw new Error(e?.message || "Files could not be sent.");
    }
  }, [cpId, user?.name, confirmSend, geo.position]);

  /** Send a camera-captured photo with GPS metadata via the dedicated attachments API. */
  const sendWithCamera = useCallback(async (result: {
    originalFile: File; watermarkedFile: File; previewUrl: string;
    location: { latitude: number; longitude: number; accuracy: number; timestamp: number; address: string | null } | null;
    captureTimestampISO: string; employeeName: string;
  }) => {
    if (cpId == null) return;
    setCameraOpen(false);

    const optimisticId = `p${Date.now()}`;
    const optimistic: ChatItem = {
      id: optimisticId, ts: Date.now(), kind: "attachment",
      sender: { role: "", name: user?.name || "You", label: user?.name || "You", tone: "magenta", system: false },
      mine: true, text: "", pending: true, uploadProgress: 0,
      captureLocation: result.location ? {
        latitude: result.location.latitude, longitude: result.location.longitude,
        accuracy: result.location.accuracy, captureTimestamp: result.captureTimestampISO,
      } : null,
    };
    setPending(p => [...p, optimistic]);

    try {
      const formData = new FormData();
      // Send both original and watermarked files
      formData.append("files", result.watermarkedFile);
      formData.append("originalFile", result.originalFile);
      formData.append("captureTimestamp", result.captureTimestampISO);
      if (result.location) {
        formData.append("latitude", String(result.location.latitude));
        formData.append("longitude", String(result.location.longitude));
        formData.append("accuracy", String(result.location.accuracy));
      }

      const res = await fetch(`/api/channel-partners/${cpId}/chat/attachments`, {
        method: "POST",
        body: formData,
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.message || "Upload failed.");
      // Revoke the preview blob URL
      if (result.previewUrl) URL.revokeObjectURL(result.previewUrl);
      confirmSend(json.data, optimisticId);
    } catch (e: any) {
      setPending(p => p.filter(m => m.id !== optimisticId));
      console.error("[sendWithCamera]", e?.message);
    }
  }, [cpId, user?.name, confirmSend]);

  // Derive admin status from the actual user role, not the isAdmin prop which
  // is set for all roles in AdminCpChatWrapper. This gates the delete button.
  const userIsAdmin = useMemo(() => {
    const r = (user?.role ?? "").toString().trim().toLowerCase().replace(/_/g, " ");
    return r === "admin" || r === "super admin";
  }, [user?.role]);

  const deleteMessage = useCallback(async (messageId: string) => {
    if (cpId == null) return;
    const dbId = messageId.startsWith("m") ? messageId.slice(1) : messageId;
    const res = await fetch(`/api/channel-partners/${cpId}/chat`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: dbId }),
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.message || "Delete failed.");
    setChat((prev: any) => {
      if (!prev?.messages) return prev;
      return { ...prev, messages: prev.messages.filter((m: any) => m.id !== messageId) };
    });
  }, [cpId]);

  // Restrained, subtle colors for avatars
  const getInitialsBg = (name: string) => {
    return isDark ? "bg-[#2C2C2E] text-white" : "bg-[#E5E5EA] text-[#1D1D1F]";
  };

  // Counted in SQL by the chat route, so a partner busier than the thread cap
  // still reports real totals rather than the length of a truncated array.
  const about = chat?.about;
  const totalEnquiries = about?.business?.totalLeads ?? data?.enquiries?.length ?? 0;
  const totalBookings = about?.business?.totalBookings ?? 0;
  const totalVisits = about?.relationship?.totalCpVisits ?? 0;
  const lastActiveStr = about?.business?.lastActivity
    ? fmtStamp(about.business.lastActivity)
    : partner ? fmtStamp(partner.updated_at || partner.created_at) : "—";


  // PERF: this whole tree — two tab buttons, up to eleven profile rows, four
  // stat tiles and three About sections — was built on EVERY render of the
  // panel, including when no partner was selected and the desktop column was
  // not even mounted. Memoised on what it actually reads, so a render that
  // changes none of it reuses the previous elements.
  const rightPanelJSX = useMemo(() => (
    <>
      <div className={`p-4 border-b ${borderSubtle}`}>
        <div className={`flex p-1 rounded-xl w-full ${bgSubtle}`}>
          {[
            { id: "details", label: "Details" },
            { id: "about", label: "About" },
          ].map(tab => (
            <button key={tab.id} onClick={() => setRightTab(tab.id as any)}
              className={`flex-1 py-1.5 text-[13px] font-medium rounded-lg transition-all ${rightTab === tab.id ? `${bgPanel} shadow-sm ${textPrimary}` : `${textSecondary} hover:text-current`}`}>
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* While the conversation is loading, every field here would read "—" and
          every tile "0", then correct itself — which looks like real values
          changing. The skeleton says "not yet" instead, at the same size. */}
      {loading && !partner ? (
        <CpChatDetailsSkeleton isDark={isDark} />
      ) : rightTab === "details" ? (
        <div className="p-5 space-y-8">
          {/* Partner Profile */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <h4 className={`text-sm font-semibold tracking-tight ${textPrimary}`}>Partner Profile</h4>
            </div>
            <div className="space-y-3">
              {[
                { label: "Name", val: partner?.name || "—" },
                { label: "Company", val: partner?.company_name || "—" },
                { label: "Phone", val: partner?.phone || "—" },
                { label: "Email", val: partner?.email || "—" },
                { label: "Manager", val: partner?.assigned_sourcing_manager_name || "—" },
              ].map(item => (
                <div key={item.label} className="flex justify-between items-start gap-4">
                  <span className={`text-[13px] ${textSecondary}`}>{item.label}</span>
                  <span className={`text-[13px] font-medium text-right flex-shrink break-all ${textPrimary}`}>{item.val}</span>
                </div>
              ))}
            </div>
          </div>

          <hr className={borderSubtle} />

          {/* Summary */}
          <div className="space-y-4">
            <h4 className={`text-sm font-semibold tracking-tight ${textPrimary}`}>Activity Summary</h4>
            <div className="grid grid-cols-2 gap-3">
              <div className={`p-3 rounded-xl ${bgSubtle}`}>
                <IoListOutline className={`text-lg mb-2 ${textSecondary}`} />
                <p className={`text-[11px] font-medium uppercase tracking-wider mb-1 ${textSecondary}`}>Enquiries</p>
                <p className={`text-xl font-semibold ${textPrimary}`}>{totalEnquiries}</p>
              </div>
              <div className={`p-3 rounded-xl ${bgSubtle}`}>
                <IoBusinessOutline className={`text-lg mb-2 ${textSecondary}`} />
                <p className={`text-[11px] font-medium uppercase tracking-wider mb-1 ${textSecondary}`}>Bookings</p>
                <p className={`text-xl font-semibold ${textPrimary}`}>{totalBookings}</p>
              </div>
              <div className={`p-3 rounded-xl ${bgSubtle}`}>
                <IoLocationOutline className={`text-lg mb-2 ${textSecondary}`} />
                <p className={`text-[11px] font-medium uppercase tracking-wider mb-1 ${textSecondary}`}>Visits</p>
                <p className={`text-xl font-semibold ${textPrimary}`}>{totalVisits}</p>
              </div>
              <div className={`p-3 rounded-xl ${bgSubtle}`}>
                <IoCheckmarkCircleOutline className={`text-lg mb-2 ${textSecondary}`} />
                <p className={`text-[11px] font-medium uppercase tracking-wider mb-1 ${textSecondary}`}>Last Active</p>
                <p className={`text-[13px] font-medium leading-tight ${textPrimary}`}>{lastActiveStr.split(',')[0]}</p>
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* ABOUT — the partner's own profile and their business record with us.
           Deliberately carries nothing about individual customers: no client
           names, no lead details, no booking values. Only the partner's own
           contact record and counts of their activity. */
        <div className="p-5 space-y-8">
          {!about ? (
            // Reached when the thread loaded but carried no About block —
            // distinct from the panel-wide loading case handled above.
            <p className={`text-[13px] ${textSecondary}`}>Partner details are not available.</p>
          ) : (
            <>
              <section className="space-y-4">
                <h4 className={`text-sm font-semibold tracking-tight ${textPrimary}`}>Partner Profile</h4>
                <div className="space-y-3">
                  {[
                    { label: "Partner Name", val: about.profile.name },
                    { label: "Company", val: about.profile.company },
                    { label: "Contact Person", val: about.profile.contactPerson },
                    { label: "Phone", val: about.profile.phone },
                    { label: "Email", val: about.profile.email },
                    { label: "Address", val: about.profile.address },
                    { label: "City", val: about.profile.city },
                    { label: "PIN", val: about.profile.pin },
                    { label: "Sourcing Manager", val: about.profile.sourcingManager },
                    { label: "Status", val: about.profile.status },
                    { label: "Created On", val: fmtDate(about.profile.createdOn) },
                  ].map(item => (
                    <div key={item.label} className="flex justify-between items-start gap-4">
                      <span className={`text-[13px] flex-shrink-0 ${textSecondary}`}>{item.label}</span>
                      <span className={`text-[13px] font-medium text-right break-words ${textPrimary}`}>
                        {item.val || "—"}
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              <hr className={borderSubtle} />

              <section className="space-y-4">
                <h4 className={`text-sm font-semibold tracking-tight ${textPrimary}`}>Business Summary</h4>
                <div className="space-y-3">
                  {[
                    { label: "Total Leads", val: String(about.business.totalLeads) },
                    { label: "Total Site Visits", val: String(about.business.totalSiteVisits) },
                    { label: "Total Bookings", val: String(about.business.totalBookings) },
                    { label: "Last Activity", val: about.business.lastActivity ? fmtStamp(about.business.lastActivity) : "—" },
                    { label: "Last CP Visit", val: about.business.lastCpVisit ? fmtStamp(about.business.lastCpVisit) : "No visit recorded" },
                  ].map(item => (
                    <div key={item.label} className="flex justify-between items-start gap-4">
                      <span className={`text-[13px] flex-shrink-0 ${textSecondary}`}>{item.label}</span>
                      <span className={`text-[13px] font-medium text-right ${textPrimary}`}>{item.val}</span>
                    </div>
                  ))}
                </div>
              </section>

              <hr className={borderSubtle} />

              <section className="space-y-4">
                <h4 className={`text-sm font-semibold tracking-tight ${textPrimary}`}>Relationship</h4>
                <div className="space-y-3">
                  {[
                    { label: "Current Sourcing Manager", val: about.relationship.sourcingManager || "Unassigned" },
                    { label: "Manager Since", val: about.relationship.managerSince ? fmtDate(about.relationship.managerSince) : "—" },
                    { label: "Last Interaction", val: about.relationship.lastInteraction ? fmtStamp(about.relationship.lastInteraction) : "—" },
                    { label: "Next Follow-up", val: about.relationship.nextFollowUp ? fmtDate(about.relationship.nextFollowUp) : "None scheduled" },
                    { label: "Total CP Visits", val: String(about.relationship.totalCpVisits) },
                  ].map(item => (
                    <div key={item.label} className="flex justify-between items-start gap-4">
                      <span className={`text-[13px] flex-shrink-0 ${textSecondary}`}>{item.label}</span>
                      <span className={`text-[13px] font-medium text-right ${textPrimary}`}>{item.val}</span>
                    </div>
                  ))}
                </div>
              </section>
            </>
          )}
        </div>
      )}
    </>
  ), [
    isDark, rightTab, loading, partner, about,
    totalEnquiries, totalBookings, totalVisits, lastActiveStr,
    // The style tokens below are all derived from isDark, which is already a
    // dependency; listed so the rule can see they are covered.
    borderSubtle, bgSubtle, bgPanel, textPrimary, textSecondary,
  ]);

  return (
    <div className={`h-full flex overflow-hidden font-sans bg-transparent`}>

      {/* ── 1. Partner Rail (Left Sidebar) ── */}
      <div className={`flex-col w-full lg:w-[320px] flex-shrink-0 border-r ${borderSubtle} ${bgApp} ${cpId ? 'hidden lg:flex' : 'flex'}`}>
        <div className="px-5 pt-6 pb-4">
          {headerLabel && (
            <div className="flex items-center gap-2 mb-2">
              {onBack && (
                <button onClick={onBack} className={`p-1 -ml-1 rounded-lg transition-colors ${isDark ? "hover:bg-white/10" : "hover:bg-black/5"} ${textSecondary}`}>
                  <IoChevronBackOutline size={18} />
                </button>
              )}
              <span className={`text-[11px] font-semibold uppercase tracking-wider ${isDark ? "text-[#9E217B]" : "text-[#9E217B]"}`}>
                {headerLabel}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between mb-4">
            <h2 className={`text-xl font-semibold tracking-tight ${textPrimary}`}>
              Messages
            </h2>
          </div>
          <label className="relative mb-3 block">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <IoSearchOutline className={textSecondary} size={16} />
            </div>
            <input value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search conversations"
              className={`w-full pl-9 pr-3 py-2 rounded-xl text-[15px] focus:outline-none transition-colors ${bgSubtle} ${textPrimary} placeholder:text-[#86868B]`} />
          </label>
          <div className="flex gap-2 overflow-x-auto custom-scrollbar pb-1 -mx-2 px-2">
            {["All", "Unread", "Favourites"].map(f => (
              <button key={f} onClick={() => setListFilter(f as any)}
                className={`px-3 py-1.5 rounded-full text-[13px] font-medium whitespace-nowrap transition-colors ${listFilter === f ? (isDark ? "bg-[#38383A] text-white" : "bg-[#E5E5EA] text-[#1D1D1F]") : (isDark ? "text-[#98989D] hover:bg-[#2C2C2E]" : "text-[#86868B] hover:bg-[#F2F2F7]")}`}>
                {f}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto custom-scrollbar">
          {/* Loading / failed / empty, kept apart. The skeleton draws the same
              48px avatar + two text lines the real rows do, so the rail does
              not resize when the partners arrive. */}
          {loadingList ? (
            <CpChatRailSkeleton isDark={isDark} rows={7} />
          ) : listError ? (
            <p className="p-4 text-[13px] text-center text-red-500">{listError}</p>
          ) : filtered.length === 0 ? (
            <p className={`p-4 text-[13px] text-center ${textSecondary}`}>No matches found.</p>
          ) : filtered.map(p => {
            const active = cpId === p.id;
            const chatUnread = active ? 0 : (summary[String(p.id)]?.unread ?? 0);
            const lastAt = summary[String(p.id)]?.lastAt || ts(p.updated_at || p.created_at);
            const unread = chatUnread > 0;

            return (
              <div key={p.id} onClick={() => setCpId(p.id)}
                className={`flex items-center gap-3 px-5 py-3 cursor-pointer transition-colors ${active ? (isDark ? "bg-[#1C1C1E]" : "bg-white") : `hover:${bgSubtle}`}`}>
                <div className={`w-12 h-12 rounded-full flex-shrink-0 flex items-center justify-center text-[15px] font-medium ${getInitialsBg(p.name || "")}`}>
                  {initials(p.name || "")}
                </div>
                <div className="min-w-0 flex-1 border-b pb-3 pt-1 border-transparent" style={{ borderBottomColor: active ? 'transparent' : isDark ? '#38383A' : '#E5E5EA' }}>
                  <div className="flex justify-between items-baseline mb-0.5">
                    <p className={`text-[15px] font-medium truncate ${textPrimary}`}>{p.name}</p>
                    <p className={`text-[13px] flex-shrink-0 ml-2 ${unread && !active ? 'font-medium text-blue-500' : textSecondary}`}>
                      {fmtDay(lastAt) === "Today" ? fmtClock(lastAt) : fmtDay(lastAt).split(',')[0]}
                    </p>
                  </div>
                  <div className="flex items-center justify-between">
                    <p className={`text-[13px] truncate ${textSecondary}`}>
                      {p.company_name || "Independent"}
                    </p>
                    <span className="flex items-center gap-1.5 flex-shrink-0">
                      {(feedbackUnread.byCp[String(p.id)] ?? 0) > 0 && (
                        <span
                          title="Unread CP feedback"
                          className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#FF3B30] text-white text-[10px] font-semibold"
                        >
                          {feedbackUnread.byCp[String(p.id)]}
                        </span>
                      )}
                      {unread && (
                        <span
                          title={`${chatUnread} unread message${chatUnread === 1 ? "" : "s"}`}
                          aria-label={`${chatUnread} unread messages`}
                          className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-blue-500 text-white text-[11px] font-semibold"
                        >
                          {chatUnread > 99 ? "99+" : chatUnread}
                        </span>
                      )}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ── 2. Thread Area (Center) ── */}
      <div className={`flex-1 flex-col min-w-0 relative ${bgPanel} ${!cpId ? 'hidden lg:flex' : 'flex'}`}>
        {cpId == null ? (
          <div className="flex-1 flex flex-col items-center justify-center text-center px-8">
            <IoChatbubbleEllipsesOutline size={48} className={`mb-4 ${textSecondary}`} />
            <p className={`text-lg font-semibold ${textPrimary}`}>Your Messages</p>
            <p className={`text-[15px] mt-2 max-w-xs ${textSecondary}`}>
              Select a conversation to view messaging and updates.
            </p>
          </div>
        ) : (
          <>
            {/* THREAD HEADER */}
            <div className={`flex-shrink-0 border-b z-10 px-4 py-3 md:px-6 md:py-4 ${bgPanel} ${borderSubtle}`}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3 min-w-0">
                  <button onClick={() => setCpId(null)} className={`lg:hidden p-1.5 -ml-2 rounded-full ${textSecondary} active:opacity-50`}>
                    <IoChevronBackOutline size={24} />
                  </button>
                  <div className={`w-10 h-10 rounded-full flex-shrink-0 flex items-center justify-center text-[13px] font-medium ${getInitialsBg(partner?.name || railRow?.name || "")}`}>
                    {initials(partner?.name || railRow?.name || "")}
                  </div>
                  <div className="min-w-0 flex flex-col justify-center">
                    <h3 className={`text-[15px] font-semibold truncate leading-tight ${textPrimary}`}>
                      {partner?.name || railRow?.name || "Channel Partner"}
                    </h3>
                    <p className={`text-[12px] truncate ${textSecondary}`}>
                      {partner?.company_name || railRow?.company_name || "Independent"}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-4 shrink-0">
                  <button onClick={toggleFavourite} className={`${textPrimary} transition-colors hover:opacity-70`}>
                    {favourites[String(cpId)] ? <IoStar size={20} className="text-yellow-400" /> : <IoStarOutline size={20} />}
                  </button>
                  <button onClick={() => setMobileDrawerOpen(true)} className={`xl:hidden ${textPrimary} transition-colors hover:opacity-70`}>
                    <IoEllipsisHorizontalOutline size={22} />
                  </button>
                </div>
              </div>

              {/* TABS (Segmented Control Style) */}
              <div className={`flex items-center gap-5 md:gap-6 mt-4 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}>
                {[
                  { id: "chat", label: "Chat" },
                  { id: "feedback", label: "Feedback" },
                  ...(timelineOn === true ? [{ id: "leadActivity", label: "Lead activity" }] : []),
                  { id: "visits", label: `Visits` },
                  { id: "enquiries", label: `Enquiries` },
                  { id: "bookings", label: `Bookings` },
                ].map(tab => (
                  <button key={tab.id} onClick={() => setActiveTab(tab.id as any)}
                    className={`pb-2 text-[13px] font-medium whitespace-nowrap flex-shrink-0 transition-colors relative ${activeTab === tab.id ? textPrimary : textSecondary}`}>
                    {tab.label}
                    {tab.id === "feedback" && cpId != null && (feedbackUnread.byCp[String(cpId)] ?? 0) > 0 && (
                      <span className="ml-1.5 inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-[#FF3B30] text-white text-[10px] font-semibold align-middle">
                        {feedbackUnread.byCp[String(cpId)]}
                      </span>
                    )}
                    {activeTab === tab.id && (
                      <div className={`absolute bottom-0 left-0 right-0 h-[2px] rounded-t-full ${isDark ? 'bg-white' : 'bg-black'}`} />
                    )}
                  </button>
                ))}
              </div>
            </div>

            {/* THREAD BODY — Feedback owns its own scroll area and composer. */}
            {activeTab === "feedback" ? (
              <div className={`flex-1 min-h-0 flex flex-col font-semibold ${bgApp}`}>
                <CpFeedbackThread scope={cpId != null ? { cpId } : null} isDark={isDark} showCustomer />
              </div>
            ) : activeTab === "leadActivity" ? (
              // The selected lead decides the timeline — never the partner.
              <div className={`flex-1 min-h-0 flex flex-col ${bgApp}`}>
                {(() => {
                  const leads: { id: number; sr_no?: number | string | null; client_name?: string | null }[] = data?.enquiries ?? [];
                  const selected = leads.find((e) => e.id === leadActivityId) ?? leads[0];
                  if (!selected) return <p className={`m-auto text-[13px] ${textSecondary}`}>No leads assigned to you under this partner.</p>;
                  return (
                    <>
                      <div className={`flex-shrink-0 flex items-center gap-2 px-4 md:px-6 py-2 border-b ${borderSubtle}`}>
                        <label htmlFor="lead-activity-picker" className={`text-[12px] flex-shrink-0 ${textSecondary}`}>Lead</label>
                        <select id="lead-activity-picker" value={selected.id} onChange={(e) => setLeadActivityId(Number(e.target.value))}
                          className={`min-w-0 flex-1 text-[13px] rounded-lg px-2 py-1.5 border ${bgPanel} ${borderSubtle} ${textPrimary}`}>
                          {leads.map((e) => (
                            <option key={e.id} value={e.id}>{e.client_name || "No client yet"} · Lead #{e.sr_no || e.id}</option>
                          ))}
                        </select>
                      </div>
                      <div className="flex-1 min-h-0">
                        <LeadInteractionTimeline key={String(selected.id)} leadId={Number(selected.id)} currentUser={user} isDark={isDark} />
                      </div>
                    </>
                  );
                })()}
              </div>
            ) : (
              <div className={`flex-1 overflow-y-auto custom-scrollbar px-4 md:px-6 py-6 ${bgApp}`}>
                {loading ? (
                  // Shaped like the tab it is standing in for, rather than three
                  // identical bars: a conversation on Chat, cards on the
                  // Enquiries and Bookings tabs.
                  activeTab === "chat" ? (
                    <CpChatThreadSkeleton isDark={isDark} />
                  ) : activeTab === "enquiries" || activeTab === "bookings" ? (
                    <CpChatCardListSkeleton isDark={isDark} rows={4} />
                  ) : (
                    <CpChatThreadSkeleton isDark={isDark} />
                  )
                ) : error ? (
                  <div className={`max-w-sm mx-auto mt-10 rounded-2xl p-5 text-center flex flex-col items-center ${bgPanel}`}>
                    <IoWarningOutline className="text-3xl mb-3 text-red-500" />
                    <p className={`text-[13px] font-medium ${textPrimary}`}>{error}</p>
                    <button onClick={() => fetchChat(cpId)}
                      className="mt-4 text-[13px] font-medium px-4 py-2 rounded-full bg-[#007AFF] text-white hover:opacity-90 transition-opacity">
                      Try Again
                    </button>
                  </div>
                ) : activeTab === "chat" ? (
                  // CHAT VIEW
                  thread.length === 0 ? (
                    <div className="text-center mt-20 flex flex-col items-center gap-2">
                      <p className={`text-[13px] ${textSecondary}`}>This is the beginning of your conversation.</p>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {thread.map((m, i) => {
                        const prev = thread[i - 1];
                        const newDay = !prev || fmtDay(prev.ts) !== fmtDay(m.ts);
                        return <ChatMessage key={m.id} m={m} newDay={newDay} isDark={isDark} onLightbox={setLightboxUrl} cpId={cpId ?? undefined} isAdmin={userIsAdmin} onDelete={deleteMessage} />;
                      })}
                      <div ref={endRef} className="h-4" />
                    </div>
                  )
                ) : activeTab === "visits" ? (
                  <div className="text-center mt-20">
                    <p className={`text-[13px] ${textSecondary}`}>Visit history will appear here.</p>
                  </div>
                ) : activeTab === "enquiries" ? (
                  <div className="space-y-3">
                    {data?.enquiries?.map((e: any) => (
                      <div key={e.id} className={`p-4 rounded-2xl flex items-center justify-between border shadow-sm cursor-pointer hover:opacity-90 ${bgPanel} ${borderSubtle}`} onClick={() => setViewEnquiry(e)}>
                        <div>
                          <p className={`text-[15px] font-semibold ${textPrimary}`}>{e.client_name}</p>
                          <p className={`text-[13px] mt-1 ${textSecondary}`}>Lead #{e.sr_no || e.id} • {e.status}</p>
                        </div>
                        <IoChevronForwardOutline className={textSecondary} size={20} />
                      </div>
                    ))}
                    {(!data?.enquiries || data.enquiries.length === 0) && (
                      <div className={`text-center mt-20 text-[13px] ${textSecondary}`}>No walk-in enquiries recorded yet.</div>
                    )}
                  </div>
                ) : (
                  <div className="space-y-3">
                    {data?.bookings?.map((b: any) => (
                      <div key={b.id} className={`p-4 rounded-2xl flex items-center justify-between border shadow-sm cursor-pointer hover:opacity-90 ${bgPanel} ${borderSubtle}`} onClick={() => setViewBooking(b)}>
                        <div>
                          <p className={`text-[15px] font-semibold ${textPrimary}`}>Booking {b.booking_number || `BK-${b.id}`}</p>
                          <p className={`text-[13px] mt-1 ${textSecondary}`}>{b.booking_status || "Confirmed"} • {fmtDay(ts(b.booking_date || b.created_at))}</p>
                        </div>
                        <IoChevronForwardOutline className={textSecondary} size={20} />
                      </div>
                    ))}
                    {(!data?.bookings || data.bookings.length === 0) && (
                      <div className={`text-center mt-20 text-[13px] ${textSecondary}`}>No bookings recorded yet.</div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* COMPOSER — owns its own draft; see <Composer> above. */}
            {activeTab === "chat" && <Composer isDark={isDark} onSend={send} onSendWithFiles={sendWithFiles} onOpenCamera={() => setCameraOpen(true)} geoPosition={geo.position} />}
          </>
        )}
      </div>

      {/* ── 3. Partner Details (Right Sidebar / Desktop) ── */}
      {cpId && (
        <div className={`hidden xl:flex flex-col w-[300px] flex-shrink-0 border-l overflow-y-auto custom-scrollbar ${bgPanel} ${borderSubtle}`}>
          {rightPanelJSX}
        </div>
      )}

      {/* Mobile Drawer (Bottom Sheet) */}
      <AnimatePresence>
        {mobileDrawerOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
              onClick={() => setMobileDrawerOpen(false)}
              className="fixed inset-0 z-[200] bg-black/40 backdrop-blur-sm xl:hidden"
            />
            <motion.div
              initial={{ y: "100%" }} animate={{ y: 0 }} exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              className={`fixed bottom-0 left-0 right-0 z-[210] h-[85vh] rounded-t-[2.5rem] flex flex-col overflow-hidden shadow-2xl xl:hidden ${bgPanel}`}
            >
              <div className="flex flex-col items-center pt-3 pb-2 px-6">
                <div className="w-12 h-1.5 rounded-full bg-gray-300 dark:bg-gray-600 mb-4" />
                <div className="w-full flex items-center justify-between">
                  <h3 className={`text-lg font-semibold ${textPrimary}`}>Details</h3>
                  <button onClick={() => setMobileDrawerOpen(false)} className={`p-1.5 rounded-full ${bgSubtle} ${textPrimary}`}>
                    <IoCloseOutline size={20} />
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-y-auto custom-scrollbar pb-safe">
                {rightPanelJSX}
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* Modals */}
      <AnimatePresence>
        {viewBooking && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-md p-4"
            onClick={() => setViewBooking(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className={`w-full max-w-5xl max-h-[90vh] overflow-y-auto rounded-3xl shadow-2xl relative ${bgPanel}`}
              onClick={e => e.stopPropagation()}
            >
              <button
                onClick={() => setViewBooking(null)}
                className={`absolute top-4 right-4 z-[60] p-2 rounded-full ${bgSubtle} ${textPrimary}`}
              >
                <IoCloseOutline size={20} />
              </button>
              <BookingApplicationView
                booking={viewBooking}
                lead={data?.enquiries?.find((e: any) => e.id === viewBooking.lead_id) || {}}
                userRole={user?.role || ""}
                currentUser={user}
                isDark={isDark}
              />
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {viewEnquiry && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3, ease: "easeInOut" }}
            className="fixed inset-0 z-[150] flex items-center justify-center p-3 sm:p-6 lg:p-8 bg-black/40 backdrop-blur-sm"
            onClick={() => setViewEnquiry(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 12 }}
              transition={{ type: "spring", damping: 28, stiffness: 320 }}
              className={`relative w-full max-w-full sm:max-w-2xl md:max-w-4xl lg:max-w-5xl xl:max-w-6xl max-h-[92vh] flex flex-col rounded-[24px] shadow-[0_24px_48px_rgba(0,0,0,0.16)] border overflow-hidden ${isDark ? "bg-[#1C1C1E] border-white/10" : "bg-white border-black/5"
                }`}
              onClick={e => e.stopPropagation()}
            >
              {/* ── Header ── */}
              <div className={`flex items-center justify-between px-5 sm:px-7 py-4 sm:py-5 border-b shrink-0 ${isDark ? "border-[#38383A] bg-[#2C2C2E]/40" : "border-[#E5E5EA] bg-[#F9F9F9]"
                }`}>
                <div className="min-w-0 pr-4 flex flex-col sm:flex-row sm:items-baseline sm:gap-3">
                  <h3 className={`text-[18px] sm:text-[21px] font-semibold tracking-tight truncate ${isDark ? "text-white" : "text-black"}`}>
                    {viewEnquiry.client_name}
                  </h3>
                  <p className={`text-[13px] font-medium tracking-tight mt-0.5 sm:mt-0 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>
                    Lead #{viewEnquiry.sr_no || viewEnquiry.id}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setViewEnquiry(null)}
                  className={`p-2 rounded-full transition-colors flex-shrink-0 cursor-pointer active:scale-95 ${isDark ? "bg-[#2C2C2E] hover:bg-[#3A3A3C] text-[#8E8E93] hover:text-white" : "bg-[#F2F2F7] hover:bg-[#E5E5EA] text-[#8E8E93] hover:text-black"
                    }`}
                  aria-label="Close"
                >
                  <IoCloseOutline size={20} />
                </button>
              </div>

              {/* ── Responsive Body: Stacked on Mobile/Tablet, 2-Column Split on Desktop ── */}
              <div className="flex-1 overflow-y-auto custom-scrollbar p-5 sm:p-7">
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-8 items-start">

                  {/* Left Column: Lead Details (iOS Inset Grouped List) */}
                  <div className="lg:col-span-5 space-y-2.5">
                    <p className={`text-[11px] font-semibold uppercase tracking-wider px-1 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>
                      Lead Details
                    </p>
                    <div className={`rounded-[16px] overflow-hidden border ${isDark ? "bg-[#2C2C2E] border-[#38383A]" : "bg-[#F2F2F7] border-[#E5E5EA]"
                      }`}>
                      {[
                        { k: "Phone", v: viewEnquiry.client_phone || "—" },
                        { k: "Email", v: viewEnquiry.client_email || "—" },
                        { k: "Configuration", v: viewEnquiry.configuration || "—" },
                        { k: "Budget", v: viewEnquiry.budget || "—" },
                      ].map((r, i, arr) => (
                        <div key={r.k} className={`flex items-center justify-between gap-4 px-4 py-3.5 ${i !== arr.length - 1 ? (isDark ? "border-b border-[#38383A]" : "border-b border-[#E5E5EA]") : ""
                          }`}>
                          <span className={`text-[13px] font-medium shrink-0 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>
                            {r.k}
                          </span>
                          <span className={`text-[14px] font-semibold tracking-tight text-right truncate ${isDark ? "text-white" : "text-black"}`}>
                            {r.v}
                          </span>
                        </div>
                      ))}

                      {/* Status Row */}
                      <div className={`flex items-center justify-between gap-4 px-4 py-3.5 border-t ${isDark ? "border-[#38383A]" : "border-[#E5E5EA]"}`}>
                        <span className={`text-[13px] font-medium shrink-0 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>
                          Status
                        </span>
                        <span className={`inline-flex items-center px-2.5 py-1 rounded-[6px] text-[11px] font-bold uppercase tracking-wider ${isDark ? "bg-[#0A84FF]/15 text-[#0A84FF]" : "bg-[#E5F1FF] text-[#007AFF]"
                          }`}>
                          {viewEnquiry.status || "New"}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Right Column: Activity History */}
                  <div className="lg:col-span-7 space-y-2.5">
                    <p className={`text-[11px] font-semibold uppercase tracking-wider px-1 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>
                      Activity History
                    </p>
                    <div className={`rounded-[16px] border overflow-hidden shadow-sm ${isDark ? "border-white/10 bg-[#1C1C1E]" : "border-black/5 bg-white"
                      }`}>
                      <LeadInteractionTimeline
                        key={String(viewEnquiry.id)}
                        leadId={Number(viewEnquiry.id)}
                        currentUser={user}
                        isDark={isDark}
                        composer="none"
                        heightClass="h-[340px] sm:h-[420px] lg:h-[520px]"
                        frame={{ title: "" }}
                      />
                    </div>
                  </div>

                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Camera Capture Overlay */}
      {cameraOpen && cpId && (
        <CpCameraCapture
          isDark={isDark}
          employeeName={user?.name || "Employee"}
          onCapture={sendWithCamera}
          onClose={() => setCameraOpen(false)}
        />
      )}

      {/* Image Lightbox */}
      <AnimatePresence>
        {lightboxUrl && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[300] flex items-center justify-center bg-black/80 backdrop-blur-sm cursor-pointer"
            onClick={() => setLightboxUrl(null)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }}
              transition={{ duration: 0.2 }}
              className="relative max-w-[90vw] max-h-[90vh]"
              onClick={e => e.stopPropagation()}
            >
              <button
                onClick={() => setLightboxUrl(null)}
                className="absolute -top-3 -right-3 z-10 w-8 h-8 rounded-full bg-black/60 text-white flex items-center justify-center hover:bg-black/80 transition-colors"
              >
                <IoCloseOutline size={20} />
              </button>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={lightboxUrl}
                alt="Preview"
                className="max-w-[90vw] max-h-[90vh] object-contain rounded-xl"
              />
              <div className="absolute bottom-3 right-3">
                <a
                  href={lightboxUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  download
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/60 text-white text-[12px] font-medium hover:bg-black/80 transition-colors"
                  onClick={e => e.stopPropagation()}
                >
                  <IoDownloadOutline size={14} />
                  Download
                </a>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
/**
 * Memoised at the boundary — see the note on ChannelPartnerEnquiriesTable.
 * The thread is the most expensive tree in the CRM to rebuild (up to 200
 * messages and event cards), and both hosts re-render around it constantly.
 */
export default React.memo(CpChatPanel);
