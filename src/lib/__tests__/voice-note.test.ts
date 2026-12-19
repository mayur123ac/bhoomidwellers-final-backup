import { describe, it, expect } from "vitest";
import {
  VOICE_NOTE_PREFIX,
  extForAudioMime,
  voiceNoteFileName,
  parseVoiceNoteDuration,
  isAudioMime,
  formatDuration,
  waveformFor,
} from "@/components/VoiceNote";
import { validateFile } from "@/lib/followUpAttachments";

describe("extForAudioMime", () => {
  it("maps the containers MediaRecorder actually produces", () => {
    expect(extForAudioMime("audio/webm")).toBe(".webm");
    expect(extForAudioMime("audio/ogg")).toBe(".ogg");
    expect(extForAudioMime("audio/mp4")).toBe(".m4a");
    expect(extForAudioMime("audio/mpeg")).toBe(".mp3");
    expect(extForAudioMime("audio/wav")).toBe(".wav");
  });

  it("ignores a codecs parameter", () => {
    expect(extForAudioMime("audio/webm;codecs=opus")).toBe(".webm");
    expect(extForAudioMime("audio/ogg; codecs=opus")).toBe(".ogg");
  });

  it("falls back to webm for anything unrecognised", () => {
    expect(extForAudioMime("")).toBe(".webm");
    expect(extForAudioMime("audio/flac")).toBe(".webm");
  });
});

describe("voiceNoteFileName / parseVoiceNoteDuration", () => {
  it("round-trips the duration through the file name", () => {
    const name = voiceNoteFileName(42.4, "audio/webm");
    expect(parseVoiceNoteDuration(name)).toBe(42);
  });

  it("rounds to the nearest second", () => {
    expect(parseVoiceNoteDuration(voiceNoteFileName(7.6, "audio/webm"))).toBe(8);
  });

  it("never emits a zero-second clip", () => {
    expect(parseVoiceNoteDuration(voiceNoteFileName(0.2, "audio/webm"))).toBe(1);
    expect(parseVoiceNoteDuration(voiceNoteFileName(0, "audio/webm"))).toBe(1);
  });

  it("is prefixed so the timeline can recognise it", () => {
    expect(voiceNoteFileName(5, "audio/mp4").startsWith(VOICE_NOTE_PREFIX)).toBe(true);
  });

  it("carries the container extension", () => {
    expect(voiceNoteFileName(5, "audio/mp4").endsWith(".m4a")).toBe(true);
    expect(voiceNoteFileName(5, "audio/webm;codecs=opus").endsWith(".webm")).toBe(true);
  });

  it("returns null for names that carry no duration", () => {
    expect(parseVoiceNoteDuration("recording.webm")).toBeNull();
    expect(parseVoiceNoteDuration("voice-note.webm")).toBeNull();
    expect(parseVoiceNoteDuration("")).toBeNull();
  });

  it("does not mistake a bare number for a duration", () => {
    expect(parseVoiceNoteDuration("quarterly-2024.pdf")).toBeNull();
  });
});

describe("generated names pass attachment validation", () => {
  // The upload route re-validates, so a name/MIME the recorder produces must
  // survive the same allow-list the picker uses.
  for (const mime of ["audio/webm", "audio/ogg", "audio/mp4"]) {
    it(`accepts ${mime}`, () => {
      expect(validateFile(voiceNoteFileName(12, mime), mime, 48_000)).toBeNull();
    });
  }

  it("accepts a codecs-qualified MIME by its base type", () => {
    expect(
      validateFile("voice-note-1-12s.webm", "audio/webm;codecs=opus", 1000)
    ).toBeNull();
  });

  it("still rejects an audio type that is not allow-listed", () => {
    expect(validateFile("clip.webm", "audio/flac", 1000)).toMatch(/not supported/);
  });
});

describe("isAudioMime", () => {
  it("is true for audio types and false otherwise", () => {
    expect(isAudioMime("audio/webm")).toBe(true);
    expect(isAudioMime("audio/mp4")).toBe(true);
    expect(isAudioMime("image/png")).toBe(false);
    expect(isAudioMime("")).toBe(false);
    expect(isAudioMime(undefined)).toBe(false);
  });
});

describe("formatDuration", () => {
  it("renders m:ss", () => {
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(5)).toBe("0:05");
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(600)).toBe("10:00");
  });

  it("clamps nonsense instead of printing NaN", () => {
    expect(formatDuration(-3)).toBe("0:00");
    expect(formatDuration(Number.NaN)).toBe("0:00");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0:00");
  });
});

describe("waveformFor", () => {
  it("is deterministic for a given seed", () => {
    expect(waveformFor("voice-note-1-12s.webm")).toEqual(waveformFor("voice-note-1-12s.webm"));
  });

  it("differs between seeds", () => {
    expect(waveformFor("a.webm")).not.toEqual(waveformFor("b.webm"));
  });

  it("returns the requested number of bars, all drawable", () => {
    const bars = waveformFor("seed", 20);
    expect(bars).toHaveLength(20);
    for (const v of bars) {
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });
});
