"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { voiceNoteFileName } from "@/components/VoiceNote";

/** Hard stop so a forgotten open mic can't produce an unsendable file. */
const MAX_SECONDS = 300;
const LEVEL_BARS = 38;

/** First container the browser will actually record. Safari only does mp4. */
function pickMimeType(): string {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/ogg;codecs=opus",
    "audio/mp4",
  ];
  if (typeof MediaRecorder === "undefined") return "";
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c)) return c;
    } catch { /* older browsers throw instead of returning false */ }
  }
  return "";
}

export type RecorderState = "idle" | "requesting" | "recording" | "error";

export function useVoiceRecorder() {
  const [state, setState] = useState<RecorderState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** Set when a clip finishes with nothing awaiting it — i.e. the length cap. */
  const [clip, setClip] = useState<File | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  /** Set when the user discards, so the stop handler throws the clip away. */
  const cancelledRef = useRef(false);
  /** stop()'s resolver, picked up by the single onstop handler below. */
  const pendingResolveRef = useRef<((f: File | null) => void) | null>(null);

  const supported =
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia;

  const teardown = useCallback(() => {
    if (rafRef.current != null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
    if (timerRef.current != null) { clearInterval(timerRef.current); timerRef.current = null; }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    recorderRef.current = null;
  }, []);

  // Release the mic if the composer unmounts mid-recording.
  useEffect(() => teardown, [teardown]);

  const start = useCallback(async () => {
    if (!supported) {
      setError("Recording is not supported in this browser.");
      setState("error");
      return;
    }
    setError(null);
    setState("requesting");
    cancelledRef.current = false;
    pendingResolveRef.current = null;
    chunksRef.current = [];
    setLevels([]);
    setElapsed(0);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (e: any) {
      setError(
        e?.name === "NotAllowedError"
          ? "Microphone permission denied."
          : "Could not start the microphone.",
      );
      setState("error");
      return;
    }

    streamRef.current = stream;

    const mimeType = pickMimeType();
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch {
      teardown();
      setError("Could not start the recorder.");
      setState("error");
      return;
    }
    recorderRef.current = rec;
    rec.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };

    // Assigned once, here — discard, the length cap and stop() all route
    // through it, so the mic is always released exactly once.
    rec.onstop = () => {
      const resolve = pendingResolveRef.current;
      pendingResolveRef.current = null;
      const wasCancelled = cancelledRef.current;
      const seconds = (Date.now() - startedAtRef.current) / 1000;
      const type = (rec.mimeType || "audio/webm").split(";")[0].trim();
      const parts = chunksRef.current;
      chunksRef.current = [];

      teardown();
      setState("idle");
      setLevels([]);
      setElapsed(0);

      if (wasCancelled || parts.length === 0) { resolve?.(null); return; }
      const blob = new Blob(parts, { type });
      if (blob.size === 0) { resolve?.(null); return; }

      // The File carries the base MIME — a `;codecs=` parameter would fail
      // the server's exact-match allow-list.
      const file = new File([blob], voiceNoteFileName(seconds, type), { type });
      // No resolver means the length cap stopped us, not the user; hand the
      // clip over through state so it still reaches the composer.
      if (resolve) resolve(file);
      else setClip(file);
    };

    rec.start();

    startedAtRef.current = Date.now();
    timerRef.current = setInterval(() => {
      const secs = (Date.now() - startedAtRef.current) / 1000;
      setElapsed(secs);
      if (secs >= MAX_SECONDS) recorderRef.current?.stop();
    }, 200);

    // Live level meter.
    try {
      const Ctx = window.AudioContext || (window as any).webkitAudioContext;
      const ctx: AudioContext = new Ctx();
      audioCtxRef.current = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);

      let last = 0;
      const tick = () => {
        rafRef.current = requestAnimationFrame(tick);
        const now = performance.now();
        if (now - last < 60) return; // ~16 bars/sec is plenty
        last = now;
        analyser.getByteTimeDomainData(buf);
        let peak = 0;
        for (let i = 0; i < buf.length; i++) {
          peak = Math.max(peak, Math.abs(buf[i] - 128) / 128);
        }
        const v = Math.max(0.16, Math.min(1, peak * 2.6));
        setLevels((prev) => [...prev, v].slice(-LEVEL_BARS));
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch {
      // The meter is decoration — recording continues without it.
    }

    setState("recording");
  }, [supported, teardown]);

  /** Stops and resolves the clip, or null if it was discarded or empty. */
  const stop = useCallback((): Promise<File | null> => {
    return new Promise<File | null>((resolve) => {
      const rec = recorderRef.current;
      if (!rec || rec.state === "inactive") {
        teardown();
        setState("idle");
        resolve(null);
        return;
      }
      pendingResolveRef.current = resolve;
      try {
        rec.stop();
      } catch {
        pendingResolveRef.current = null;
        teardown();
        setState("idle");
        resolve(null);
      }
    });
  }, [teardown]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop(); // onstop tears down and discards
        return;
      } catch { /* fall through */ }
    }
    chunksRef.current = [];
    teardown();
    setState("idle");
    setLevels([]);
    setElapsed(0);
  }, [teardown]);

  const clearClip = useCallback(() => setClip(null), []);

  const dismissError = useCallback(() => {
    setError(null);
    setState("idle");
  }, []);

  return {
    supported,
    state,
    recording: state === "recording",
    requesting: state === "requesting",
    elapsed,
    levels,
    error,
    clip,
    start,
    stop,
    cancel,
    clearClip,
    dismissError,
    maxSeconds: MAX_SECONDS,
  };
}
