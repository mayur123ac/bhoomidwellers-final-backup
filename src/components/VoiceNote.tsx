"use client";

// WhatsApp-style voice note bubble: play/pause circle, waveform bars that
// fill as the clip plays, and a duration readout. Used in two places —
// the composer (previewing a clip you just recorded) and the follow-up
// timeline (playing one back).

import { useCallback, useEffect, useRef, useState } from "react";
import { FaPlay, FaPause } from "react-icons/fa";

export const VOICE_NOTE_PREFIX = "voice-note";

/** Extension for a recorder MIME type. MediaRecorder picks the container. */
export function extForAudioMime(mime: string): string {
  const base = mime.split(";")[0].trim().toLowerCase();
  if (base === "audio/webm") return ".webm";
  if (base === "audio/ogg") return ".ogg";
  if (base === "audio/mp4" || base === "audio/aac") return ".m4a";
  if (base === "audio/mpeg") return ".mp3";
  if (base === "audio/wav" || base === "audio/wave") return ".wav";
  return ".webm";
}

/**
 * Duration rides along in the file name so the timeline can show "0:12"
 * without downloading and decoding the clip first. `file_name` is ours to
 * choose, and there is no column to put it in.
 */
export function voiceNoteFileName(durationSec: number, mime: string): string {
  return `${VOICE_NOTE_PREFIX}-${Date.now()}-${Math.max(1, Math.round(durationSec))}s${extForAudioMime(mime)}`;
}

export function parseVoiceNoteDuration(fileName: string): number | null {
  const m = /-(\d+)s\.[a-z0-9]+$/i.exec(fileName);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Tolerates a null mime_type so one bad row can't blank the timeline. */
export function isAudioMime(mime: string | null | undefined): boolean {
  return !!mime && mime.toLowerCase().startsWith("audio/");
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/**
 * Bar heights for the resting waveform, derived from a stable seed so a
 * given clip always draws the same shape.
 *
 * Real peaks would mean fetching and decoding every clip in the timeline
 * just to paint it, so only the live waveform while recording is measured
 * from the microphone; playback draws this instead.
 */
export function waveformFor(seed: string, bars = 38): number[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const out: number[] = [];
  for (let i = 0; i < bars; i++) {
    h ^= h << 13; h >>>= 0;
    h ^= h >> 17;
    h ^= h << 5; h >>>= 0;
    const r = (h >>> 0) / 4294967295;
    // Taper the ends so it reads as speech rather than noise.
    const edge = Math.sin((Math.PI * (i + 0.5)) / bars) ** 0.6;
    out.push(Math.max(0.16, Math.min(1, (0.25 + r * 0.75) * edge)));
  }
  return out;
}

/** The bars themselves. Shared by the player and the live recording meter. */
export function Waveform({
  values,
  progress = 0,
  activeColor,
  idleColor,
  height = 26,
}: {
  values: number[];
  /** 0–1. Bars left of this point take `activeColor`. */
  progress?: number;
  activeColor: string;
  idleColor: string;
  height?: number;
}) {
  return (
    <div
      className="flex flex-1 items-center gap-[2px] min-w-0"
      style={{ height }}
      aria-hidden="true"
    >
      {values.map((v, i) => {
        const played = values.length > 0 && i / values.length < progress;
        return (
          <span
            key={i}
            className="flex-1 rounded-full transition-colors duration-100"
            style={{
              height: `${Math.round(v * height)}px`,
              minWidth: 2,
              background: played ? activeColor : idleColor,
            }}
          />
        );
      })}
    </div>
  );
}

type VoiceNotePlayerProps = {
  /** Called on first play. Return a playable URL, or null if it failed. */
  resolveSrc: () => Promise<string | null>;
  /** Stable seed for the waveform — attachment id, or the pending file id. */
  seed: string;
  /** Known up front (from the file name) so we can label before loading. */
  durationSec?: number | null;
  isDark?: boolean;
  accent?: string;
  /** Slimmer variant for the composer preview row. */
  compact?: boolean;
  /** Rendered at the right edge — the remove/delete control. */
  trailing?: React.ReactNode;
  className?: string;
};

export default function VoiceNotePlayer({
  resolveSrc,
  seed,
  durationSec,
  isDark = false,
  accent = "#9E217B",
  compact = false,
  trailing,
  className = "",
}: VoiceNotePlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const srcRef = useRef<string | null>(null);

  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [current, setCurrent] = useState(0);
  const [total, setTotal] = useState<number>(durationSec ?? 0);

  const bars = waveformFor(seed, compact ? 30 : 38);
  const progress = total > 0 ? Math.min(1, current / total) : 0;

  // Pause and release the element when the bubble unmounts.
  useEffect(() => {
    return () => {
      const el = audioRef.current;
      if (el) { el.pause(); el.src = ""; }
    };
  }, []);

  const ensureSrc = useCallback(async (): Promise<HTMLAudioElement | null> => {
    const el = audioRef.current;
    if (!el) return null;
    if (srcRef.current) return el;

    setLoading(true);
    setFailed(false);
    try {
      const url = await resolveSrc();
      if (!url) { setFailed(true); return null; }
      srcRef.current = url;
      el.src = url;
      return el;
    } catch {
      setFailed(true);
      return null;
    } finally {
      setLoading(false);
    }
  }, [resolveSrc]);

  const toggle = useCallback(async () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) { el.pause(); return; }
    const ready = await ensureSrc();
    if (!ready) return;
    try {
      await ready.play();
    } catch {
      setFailed(true);
    }
  }, [playing, ensureSrc]);

  const seekTo = useCallback((ratio: number) => {
    const el = audioRef.current;
    if (!el || !srcRef.current || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const t = Math.max(0, Math.min(1, ratio)) * el.duration;
    el.currentTime = t;
    setCurrent(t);
  }, []);

  const onBarsClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    seekTo((e.clientX - rect.left) / rect.width);
  };

  const onBarsKeyDown = (e: React.KeyboardEvent) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return;
    if (e.key === "ArrowRight") { e.preventDefault(); seekTo((el.currentTime + 5) / el.duration); }
    if (e.key === "ArrowLeft") { e.preventDefault(); seekTo((el.currentTime - 5) / el.duration); }
  };

  const label = failed
    ? "Unavailable"
    : formatDuration(playing || current > 0 ? Math.max(0, total - current) : total);

  const idleBar = isDark ? "rgba(235,235,245,0.28)" : "rgba(60,60,67,0.26)";
  const h = compact ? 22 : 26;

  return (
    <div
      className={`flex items-center gap-3 rounded-2xl ${compact ? "px-3 py-2" : "px-3 py-2.5"} ${
        isDark ? "bg-white/[0.06]" : "bg-black/[0.04]"
      } ${className}`}
    >
      <audio
        ref={audioRef}
        preload="none"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setCurrent(0); }}
        onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          // Chrome reports Infinity for MediaRecorder webm until it is seeked.
          if (Number.isFinite(d) && d > 0) setTotal(d);
        }}
        onError={() => { setFailed(true); setPlaying(false); }}
      />

      <button
        type="button"
        onClick={toggle}
        disabled={loading}
        aria-label={playing ? "Pause voice note" : "Play voice note"}
        className={`flex shrink-0 items-center justify-center rounded-full text-white transition-transform active:scale-95 cursor-pointer disabled:opacity-60 ${
          compact ? "h-8 w-8" : "h-9 w-9"
        }`}
        style={{ background: accent }}
      >
        {loading ? (
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />
        ) : playing ? (
          <FaPause className={compact ? "text-[10px]" : "text-[11px]"} />
        ) : (
          <FaPlay className={`ml-[1px] ${compact ? "text-[10px]" : "text-[11px]"}`} />
        )}
      </button>

      <div
        role="slider"
        tabIndex={0}
        aria-label="Seek in voice note"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        onClick={onBarsClick}
        onKeyDown={onBarsKeyDown}
        className="flex min-w-0 flex-1 cursor-pointer items-center outline-none"
      >
        <Waveform
          values={bars}
          progress={progress}
          activeColor={accent}
          idleColor={idleBar}
          height={h}
        />
      </div>

      <span
        className={`shrink-0 tabular-nums ${compact ? "text-[11px]" : "text-[12px]"} ${
          failed ? "text-red-500" : isDark ? "text-[#EBEBF5]/60" : "text-[#3C3C43]/60"
        }`}
      >
        {label}
      </span>

      {trailing}
    </div>
  );
}
