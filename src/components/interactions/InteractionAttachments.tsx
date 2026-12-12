"use client";

// Attachments of one follow-up item. Staff get the existing attachment list (download,
// image preview, admin delete) built from the metadata the API sent. A Sourcing Manager
// receives a count only: no file names, no keys, no URLs, no download.

import { FaPaperclip } from "react-icons/fa";
import FollowUpAttachments from "@/components/FollowUpAttachments";
import type { InteractionItem } from "@/lib/interactions/types";

interface Meta { id: number | string; fileName: string; mimeType: string; fileSize: number }

export default function InteractionAttachments({ item, isDark, onChanged }: { item: InteractionItem; isDark: boolean; onChanged?: () => void }) {
  const list = Array.isArray(item.meta?.attachments) ? (item.meta.attachments as Meta[]) : [];
  const count = typeof item.meta?.attachmentCount === "number" ? (item.meta.attachmentCount as number) : 0;
  const muted = isDark ? "text-[#98989D]" : "text-[#86868B]";

  if (list.length > 0) {
    return (
      <div className="mt-1.5" data-testid="interaction-attachments">
        <FollowUpAttachments
          followUpId={Number(item.sourceId)}
          attachments={list.map((a) => ({
            id: Number(a.id), follow_up_id: Number(item.sourceId), file_name: a.fileName, mime_type: a.mimeType || "application/octet-stream", file_size: Number(a.fileSize) || 0,
          }))}
          textClass={isDark ? "text-white" : "text-[#1D1D1F]"}
          onDeleted={onChanged}
        />
      </div>
    );
  }
  if (count > 0) {
    return (
      <p className={`mt-1.5 inline-flex items-center gap-1.5 text-[11px] font-medium ${muted}`} data-testid="interaction-attachment-count">
        <FaPaperclip className="text-[10px]" aria-hidden />
        {count === 1 ? "1 attachment" : `${count} attachments`}
      </p>
    );
  }
  return null;
}
