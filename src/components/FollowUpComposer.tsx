"use client";

import { useRef, useState, useCallback, useEffect } from "react";
import { FaPaperPlane, FaPaperclip, FaClock, FaTimes, FaImage, FaFilePdf, FaFileAlt, FaMicrophone, FaTrash, FaCheck } from "react-icons/fa";
import type { PendingFile } from "@/components/FollowUpAttachmentPicker";
import { useVoiceRecorder } from "@/lib/hooks/useVoiceRecorder";
import VoiceNotePlayer, { Waveform, formatDuration, parseVoiceNoteDuration } from "@/components/VoiceNote";

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_FILES = 5;
const ACCEPT = [
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain", "text/csv",
].join(",");

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function iconForType(type: string) {
  if (type.startsWith("image/")) return <FaImage className="text-blue-400 text-[10px]" />;
  if (type === "application/pdf") return <FaFilePdf className="text-red-400 text-[10px]" />;
  return <FaFileAlt className="text-gray-400 text-[10px]" />;
}

interface FollowUpComposerProps {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (e: React.FormEvent<any>) => void;
  pendingFiles: PendingFile[];
  fileError: string | null;
  onAddFiles: (files: File[]) => void;
  onRemoveFile: (id: string) => void;
  onReminderClick: () => void;
  isDark?: boolean;
  theme: any;
  placeholder?: string;
  /** Variant to match existing size classes */
  size?: "compact" | "normal";
  /** Use headerGlass style */
  headerGlass?: React.CSSProperties;
}

export default function FollowUpComposer({
  value,
  onChange,
  onSubmit,
  pendingFiles,
  fileError,
  onAddFiles,
  onRemoveFile,
  onReminderClick,
  isDark = false,
  theme,
  placeholder = "Add a note...",
  size = "normal",
  headerGlass,
}: FollowUpComposerProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const recorder = useVoiceRecorder();

  // Auto-resize textarea
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 120) + "px";
  }, [value]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onSubmit(e as any);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files || []);
    if (selected.length > 0) onAddFiles(selected);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) onAddFiles(files);
  }, [onAddFiles]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setDragOver(false);
  }, []);

  const isCompact = size === "compact";
  const hasFiles = pendingFiles.length > 0;
  const imageFiles = pendingFiles.filter(f => f.file.type.startsWith("image/"));
  const audioFiles = pendingFiles.filter(f => f.file.type.startsWith("audio/"));
  const docFiles = pendingFiles.filter(
    f => !f.file.type.startsWith("image/") && !f.file.type.startsWith("audio/")
  );

  const handleStopRecording = async () => {
    const file = await recorder.stop();
    if (file) onAddFiles([file]);
  };

  // A recording that hit the length cap stops itself, so the clip arrives
  // here rather than through handleStopRecording.
  useEffect(() => {
    if (!recorder.clip) return;
    onAddFiles([recorder.clip]);
    recorder.clearClip();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recorder.clip]);

  return (
    <div
      className={`border-t flex-shrink-0 ${isDark ? "border-white/10" : "border-gray-200"}`}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      {/* Drop overlay */}
      {dragOver && (
        <div className={`px-4 py-3 text-center text-xs font-medium ${
          isDark ? "bg-blue-500/10 text-blue-400" : "bg-blue-50 text-blue-600"
        }`}>
          Drop files here
        </div>
      )}

      {/* Pending files area */}
      {hasFiles && (
        <div className={`px-3 pt-2.5 pb-1 space-y-2 ${
          isDark ? "bg-gray-900/30" : "bg-gray-50/50"
        }`}>
          {/* Image thumbnails */}
          {imageFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {imageFiles.map(pf => (
                <ImageThumb key={pf.id} file={pf} onRemove={onRemoveFile} isDark={isDark} />
              ))}
            </div>
          )}
          {/* Recorded voice notes */}
          {audioFiles.map(pf => (
            <PendingVoiceNote key={pf.id} file={pf} onRemove={onRemoveFile} isDark={isDark} />
          ))}
          {/* Document file cards */}
          {docFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {docFiles.map(pf => (
                <DocCard key={pf.id} file={pf} onRemove={onRemoveFile} isDark={isDark} />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Error message */}
      {fileError && (
        <div className="px-3 py-1">
          <p className="text-[10px] text-red-500">{fileError}</p>
        </div>
      )}

      {/* Microphone error */}
      {recorder.error && (
        <div className="px-3 py-1 flex items-center gap-2">
          <p className="text-[10px] text-red-500 flex-1">{recorder.error}</p>
          <button
            type="button"
            onClick={recorder.dismissError}
            className="text-[10px] text-gray-400 hover:text-gray-600 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Input row */}
      <form
        onSubmit={onSubmit}
        className={`flex gap-2 items-end ${isCompact ? "p-3" : "p-3 sm:p-4"}`}
        style={headerGlass}
      >
        {recorder.recording || recorder.requesting ? (
          /* ── Recording bar — replaces the input row, WhatsApp-style ── */
          <div
            className={`flex flex-1 items-center gap-3 rounded-xl px-3 ${
              isCompact ? "h-9" : "h-10 sm:h-11"
            } ${isDark ? "bg-white/[0.06]" : "bg-black/[0.04]"}`}
          >
            <span className="relative flex h-2.5 w-2.5 shrink-0">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-500 opacity-70" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500" />
            </span>
            <span className={`shrink-0 text-xs tabular-nums font-medium ${theme.text || ""}`}>
              {formatDuration(recorder.elapsed)}
            </span>
            {recorder.recording ? (
              <Waveform
                values={
                  recorder.levels.length
                    ? recorder.levels
                    : Array.from({ length: 38 }, () => 0.16)
                }
                activeColor="#EF4444"
                idleColor={isDark ? "rgba(235,235,245,0.3)" : "rgba(60,60,67,0.28)"}
                height={isCompact ? 18 : 22}
              />
            ) : (
              <span className={`flex-1 text-xs ${isDark ? "text-gray-400" : "text-gray-500"}`}>
                Waiting for the microphone…
              </span>
            )}
          </div>
        ) : (
          <textarea
            ref={inputRef}
            value={value}
            onChange={e => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            rows={1}
            className={`flex-1 resize-none rounded-xl outline-none transition-colors border ${
              isCompact ? "px-3 py-2 text-sm" : "px-3 py-2.5 sm:px-4 sm:py-3 text-xs sm:text-sm"
            } ${theme.inputInner || theme.inputBg || ""} ${theme.text} ${theme.inputFocus}`}
            style={{ maxHeight: 120, minHeight: isCompact ? 36 : 40 }}
          />
        )}

        {/* The picker input stays mounted so its ref survives the swap above */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ACCEPT}
          onChange={handleFileSelect}
          className="hidden"
        />

        {recorder.recording || recorder.requesting ? (
          <>
            {/* Discard */}
            <button
              type="button"
              onClick={recorder.cancel}
              title="Discard recording"
              aria-label="Discard recording"
              className={`flex-shrink-0 rounded-xl flex items-center justify-center cursor-pointer transition-colors ${
                isCompact ? "w-9 h-9" : "w-10 h-10 sm:w-11 sm:h-11"
              } ${isDark
                ? "text-gray-400 hover:text-red-400 hover:bg-white/5"
                : "text-gray-400 hover:text-red-600 hover:bg-red-50"
              }`}
            >
              <FaTrash className={isCompact ? "text-xs" : "text-xs sm:text-sm"} />
            </button>
            {/* Stop and keep */}
            <button
              type="button"
              onClick={handleStopRecording}
              disabled={recorder.requesting}
              title="Stop recording"
              aria-label="Stop recording"
              className={`flex-shrink-0 text-white rounded-xl flex items-center justify-center cursor-pointer transition-colors shadow-lg disabled:opacity-50 ${
                isCompact ? "w-9 h-9" : "w-10 h-10 sm:w-11 sm:h-11"
              } ${isDark ? "bg-[#9E217B] hover:bg-[#b8268f]" : "bg-[#9E217B] hover:bg-[#8a1d6b]"}`}
            >
              <FaCheck className={isCompact ? "text-xs" : "text-xs sm:text-sm"} />
            </button>
          </>
        ) : (
          <>
            {/* Attach button */}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`flex-shrink-0 rounded-xl flex items-center justify-center cursor-pointer transition-colors relative ${
                isCompact ? "w-9 h-9" : "w-10 h-10 sm:w-11 sm:h-11"
              } ${isDark
                ? "text-gray-400 hover:text-blue-400 hover:bg-white/5"
                : "text-gray-400 hover:text-blue-600 hover:bg-blue-50"
              }`}
              title="Attach files"
            >
              <FaPaperclip className={isCompact ? "text-xs" : "text-xs sm:text-sm"} />
              {hasFiles && (
                <span className="absolute -top-0.5 -right-0.5 w-4 h-4 bg-blue-500 text-white text-[8px] font-bold rounded-full flex items-center justify-center">
                  {pendingFiles.length}
                </span>
              )}
            </button>
            {/* Voice note button */}
            {recorder.supported && (
              <button
                type="button"
                onClick={recorder.start}
                title="Record a voice note"
                aria-label="Record a voice note"
                className={`flex-shrink-0 rounded-xl flex items-center justify-center cursor-pointer transition-colors ${
                  isCompact ? "w-9 h-9" : "w-10 h-10 sm:w-11 sm:h-11"
                } ${isDark
                  ? "text-gray-400 hover:text-emerald-400 hover:bg-white/5"
                  : "text-gray-400 hover:text-emerald-600 hover:bg-emerald-50"
                }`}
              >
                <FaMicrophone className={isCompact ? "text-xs" : "text-xs sm:text-sm"} />
              </button>
            )}
            {/* Reminder button */}
            <button
              type="button"
              title="Set follow-up reminder"
              onClick={onReminderClick}
              className={`flex-shrink-0 rounded-xl flex items-center justify-center cursor-pointer transition-colors ${
                isCompact ? "w-9 h-9" : "w-10 h-10 sm:w-11 sm:h-11"
              } ${isDark
                ? "text-gray-400 hover:text-purple-400 hover:bg-white/5"
                : "text-gray-400 hover:text-purple-600 hover:bg-purple-50"
              }`}
            >
              <FaClock className={isCompact ? "text-xs" : "text-xs sm:text-sm"} />
            </button>
            {/* Send button */}
            <button
              type="submit"
              className={`flex-shrink-0 text-white rounded-xl flex items-center justify-center cursor-pointer transition-colors shadow-lg ${
                isCompact ? "w-9 h-9" : "w-10 h-10 sm:w-11 sm:h-11"
              } ${isDark ? "bg-[#9E217B] hover:bg-[#b8268f]" : "bg-[#9E217B] hover:bg-[#8a1d6b]"}`}
            >
              <FaPaperPlane className={`ml-[-1px] ${isCompact ? "text-xs" : "text-xs sm:text-sm"}`} />
            </button>
          </>
        )}
      </form>
    </div>
  );
}

/* ── Pending Voice Note ─────────────────────────────────────────────────── */
function PendingVoiceNote({
  file,
  onRemove,
  isDark,
}: {
  file: PendingFile;
  onRemove: (id: string) => void;
  isDark: boolean;
}) {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    const u = URL.createObjectURL(file.file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file.file]);

  const resolveSrc = useCallback(async () => url, [url]);

  return (
    <VoiceNotePlayer
      compact
      seed={file.id}
      durationSec={parseVoiceNoteDuration(file.file.name)}
      resolveSrc={resolveSrc}
      isDark={isDark}
      trailing={
        <button
          type="button"
          onClick={() => onRemove(file.id)}
          title="Remove voice note"
          aria-label="Remove voice note"
          className="shrink-0 text-gray-400 hover:text-red-500 transition-colors cursor-pointer"
        >
          <FaTimes className="text-[10px]" />
        </button>
      }
    />
  );
}

/* ── Image Thumbnail ────────────────────────────────────────────────────── */
function ImageThumb({
  file,
  onRemove,
  isDark,
}: {
  file: PendingFile;
  onRemove: (id: string) => void;
  isDark: boolean;
}) {
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file.file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file.file]);

  return (
    <div className={`relative group w-16 h-16 rounded-lg overflow-hidden border ${
      isDark ? "border-gray-700 bg-gray-800" : "border-gray-200 bg-gray-100"
    }`}>
      {src && (
        <img src={src} alt={file.file.name} className="w-full h-full object-cover" />
      )}
      <button
        type="button"
        onClick={() => onRemove(file.id)}
        className="absolute top-0.5 right-0.5 w-4 h-4 bg-black/60 rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
      >
        <FaTimes className="text-white text-[7px]" />
      </button>
      <div className="absolute bottom-0 left-0 right-0 bg-black/50 px-1 py-0.5">
        <p className="text-[7px] text-white truncate">{file.file.name}</p>
      </div>
    </div>
  );
}

/* ── Document Card ──────────────────────────────────────────────────────── */
function DocCard({
  file,
  onRemove,
  isDark,
}: {
  file: PendingFile;
  onRemove: (id: string) => void;
  isDark: boolean;
}) {
  return (
    <div className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 group ${
      isDark ? "bg-gray-800 border border-gray-700" : "bg-white border border-gray-200"
    }`}>
      {iconForType(file.file.type)}
      <div className="min-w-0">
        <p className={`text-[10px] font-medium truncate max-w-[120px] ${isDark ? "text-gray-200" : "text-gray-700"}`}>
          {file.file.name}
        </p>
        <p className={`text-[8px] ${isDark ? "text-gray-500" : "text-gray-400"}`}>
          {formatSize(file.file.size)}
        </p>
      </div>
      <button
        type="button"
        onClick={() => onRemove(file.id)}
        className="text-gray-400 hover:text-red-500 ml-1 opacity-0 group-hover:opacity-100 transition-opacity"
      >
        <FaTimes className="text-[8px]" />
      </button>
    </div>
  );
}
