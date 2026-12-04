"use client";

import { useState, useEffect, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { getOnboardingConfig, sharedSteps } from "./onboardingContent";
import type { OnboardingStepContent } from "./onboardingContent";

// ── Icons (inline SVGs to avoid extra deps) ─────────────────────────────────

function SparkleIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path d="M12 2l2.09 6.26L20 10l-5.91 1.74L12 18l-2.09-6.26L4 10l5.91-1.74L12 2z" />
    </svg>
  );
}

function ChevronRight({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
      <path d="M9 18l6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CheckCircle({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
      <path d="M22 11.08V12a10 10 0 11-5.93-9.14" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M22 4L12 14.01l-3-3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ── Types ────────────────────────────────────────────────────────────────────

interface OnboardingOverlayProps {
  userName: string;
  userRole: string;
  organizationName?: string;
  onComplete: () => void;
}

// ── Storage key for resume ───────────────────────────────────────────────────

const STORAGE_KEY = "crm_onboarding_step";

function getSavedStep(): number {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v !== null) {
      const n = parseInt(v, 10);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  } catch {}
  return 0;
}

function saveStep(step: number) {
  try {
    localStorage.setItem(STORAGE_KEY, String(step));
  } catch {}
}

function clearStep() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

// ── Slide variants ───────────────────────────────────────────────────────────

const slideVariants = {
  enter: (dir: number) => ({
    x: dir > 0 ? 300 : -300,
    opacity: 0,
    scale: 0.95,
  }),
  center: {
    x: 0,
    opacity: 1,
    scale: 1,
  },
  exit: (dir: number) => ({
    x: dir > 0 ? -300 : 300,
    opacity: 0,
    scale: 0.95,
  }),
};

// ── Component ────────────────────────────────────────────────────────────────

export default function OnboardingOverlay({
  userName,
  userRole,
  organizationName,
  onComplete,
}: OnboardingOverlayProps) {
  const config = getOnboardingConfig(userRole);
  // Total steps: welcome (0) + role steps (1..N) + ready (N+1)
  const totalSteps = 1 + config.steps.length + 1;

  const [step, setStep] = useState(() => getSavedStep());
  const [direction, setDirection] = useState(1);
  const [isCompleting, setIsCompleting] = useState(false);

  // Clamp saved step to valid range
  useEffect(() => {
    if (step >= totalSteps) setStep(0);
  }, [step, totalSteps]);

  useEffect(() => {
    saveStep(step);
  }, [step]);

  const goNext = useCallback(() => {
    if (step < totalSteps - 1) {
      setDirection(1);
      setStep((s) => s + 1);
    }
  }, [step, totalSteps]);

  const goPrev = useCallback(() => {
    if (step > 0) {
      setDirection(-1);
      setStep((s) => s - 1);
    }
  }, [step]);

  const handleComplete = useCallback(async () => {
    if (isCompleting) return;
    setIsCompleting(true);
    try {
      await fetch("/api/auth/onboarding-complete", { method: "POST" });
    } catch {}
    clearStep();
    onComplete();
  }, [isCompleting, onComplete]);

  const handleSkip = useCallback(async () => {
    if (isCompleting) return;
    setIsCompleting(true);
    try {
      await fetch("/api/auth/onboarding-complete", { method: "POST" });
    } catch {}
    clearStep();
    onComplete();
  }, [isCompleting, onComplete]);

  // Keyboard navigation
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "ArrowRight" || e.key === "Enter") {
        if (step === totalSteps - 1) handleComplete();
        else goNext();
      } else if (e.key === "ArrowLeft") {
        goPrev();
      } else if (e.key === "Escape") {
        handleSkip();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, totalSteps, goNext, goPrev, handleComplete, handleSkip]);

  const firstName = userName.split(" ")[0] || userName;
  const roleLabel = userRole.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

  // ── Render helpers ─────────────────────────────────────────────────────────

  function renderWelcome() {
    return (
      <div className="flex flex-col items-center text-center px-6">
        {/* Animated greeting */}
        <motion.div
          initial={{ scale: 0, rotate: -180 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={{ type: "spring", stiffness: 200, damping: 15, delay: 0.2 }}
          className="w-20 h-20 rounded-2xl bg-gradient-to-br from-purple-500 to-indigo-600 flex items-center justify-center mb-6 shadow-lg shadow-purple-500/25"
        >
          <SparkleIcon className="w-10 h-10 text-white" />
        </motion.div>

        <motion.h1
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4 }}
          className="text-3xl sm:text-4xl font-bold text-white mb-2"
        >
          Welcome, {firstName}!
        </motion.h1>

        <motion.div
          initial={{ opacity: 0, y: 15 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.6 }}
          className="space-y-2"
        >
          {organizationName && (
            <p className="text-purple-300 text-lg font-medium">{organizationName}</p>
          )}
          <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-purple-500/15 border border-purple-500/25">
            <span className="text-purple-300 text-sm font-medium">{roleLabel}</span>
          </div>
        </motion.div>

        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.8 }}
          className="text-[#888899] mt-6 text-base max-w-sm"
        >
          {config.welcomeSubtitle}
        </motion.p>
      </div>
    );
  }

  function renderStep(content: OnboardingStepContent, index: number) {
    return (
      <div className="flex flex-col items-center text-center px-6">
        {/* Step number badge */}
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ type: "spring", stiffness: 300, damping: 20 }}
          className="w-12 h-12 rounded-full bg-gradient-to-br from-purple-500 to-indigo-600 flex items-center justify-center mb-5 text-white font-bold text-lg shadow-lg shadow-purple-500/20"
        >
          {index + 1}
        </motion.div>

        <motion.h2
          initial={{ opacity: 0, y: 15 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          className="text-2xl font-bold text-white mb-1"
        >
          {content.title}
        </motion.h2>
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.25 }}
          className="text-purple-300/80 text-sm mb-6"
        >
          {content.subtitle}
        </motion.p>

        <div className="space-y-3 w-full max-w-sm text-left">
          {content.points.map((point, i) => (
            <motion.div
              key={i}
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.35 + i * 0.1 }}
              className="flex items-start gap-3"
            >
              <div className="mt-0.5 w-6 h-6 rounded-full bg-purple-500/15 flex-shrink-0 flex items-center justify-center">
                <div className="w-2 h-2 rounded-full bg-purple-400" />
              </div>
              <p className="text-[#B0B0C4] text-sm leading-relaxed">{point}</p>
            </motion.div>
          ))}
        </div>
      </div>
    );
  }

  function renderReady() {
    return (
      <div className="flex flex-col items-center text-center px-6">
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ type: "spring", stiffness: 200, damping: 12, delay: 0.1 }}
          className="w-20 h-20 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center mb-6 shadow-lg shadow-emerald-500/25"
        >
          <CheckCircle className="w-10 h-10 text-white" />
        </motion.div>

        <motion.h2
          initial={{ opacity: 0, y: 15 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3 }}
          className="text-3xl font-bold text-white mb-2"
        >
          {sharedSteps.ready.title}
        </motion.h2>
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.4 }}
          className="text-[#888899] mb-6 text-base"
        >
          {sharedSteps.ready.subtitle}
        </motion.p>

        <div className="space-y-3 w-full max-w-sm text-left">
          {sharedSteps.ready.points.map((point, i) => (
            <motion.div
              key={i}
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.5 + i * 0.1 }}
              className="flex items-start gap-3"
            >
              <CheckCircle className="mt-0.5 w-5 h-5 text-emerald-400 flex-shrink-0" />
              <p className="text-[#B0B0C4] text-sm leading-relaxed">{point}</p>
            </motion.div>
          ))}
        </div>
      </div>
    );
  }

  function renderCurrentStep() {
    if (step === 0) return renderWelcome();
    if (step === totalSteps - 1) return renderReady();
    const idx = step - 1;
    return renderStep(config.steps[idx], idx);
  }

  // ── Main render ────────────────────────────────────────────────────────────

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-[9999] flex items-center justify-center"
      style={{
        backgroundColor: "#0A0A0F",
        backgroundImage: "radial-gradient(ellipse 60% 40% at 50% 0%, rgba(123,47,247,0.15) 0%, transparent 70%)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Onboarding walkthrough"
    >
      {/* Skip button */}
      <button
        onClick={handleSkip}
        disabled={isCompleting}
        className="absolute top-5 right-5 text-[#555568] hover:text-white text-sm transition-colors z-10"
      >
        Skip
      </button>

      {/* Content area */}
      <div className="w-full max-w-lg mx-auto flex flex-col items-center">
        {/* Animated step content */}
        <div className="relative w-full min-h-[380px] flex items-center justify-center overflow-hidden">
          <AnimatePresence mode="wait" custom={direction}>
            <motion.div
              key={step}
              custom={direction}
              variants={slideVariants}
              initial="enter"
              animate="center"
              exit="exit"
              transition={{ type: "spring", stiffness: 300, damping: 30 }}
              className="w-full"
            >
              {renderCurrentStep()}
            </motion.div>
          </AnimatePresence>
        </div>

        {/* Step indicator dots */}
        <div className="flex items-center gap-2 mt-8 mb-8" role="tablist" aria-label="Onboarding steps">
          {Array.from({ length: totalSteps }).map((_, i) => (
            <button
              key={i}
              onClick={() => {
                setDirection(i > step ? 1 : -1);
                setStep(i);
              }}
              role="tab"
              aria-selected={i === step}
              aria-label={`Step ${i + 1} of ${totalSteps}`}
              className="p-1 group"
            >
              <motion.div
                animate={{
                  width: i === step ? 24 : 8,
                  backgroundColor: i === step ? "#a855f7" : i < step ? "#7B2FF7" : "#2A2A35",
                }}
                transition={{ type: "spring", stiffness: 400, damping: 30 }}
                className="h-2 rounded-full"
              />
            </button>
          ))}
        </div>

        {/* Navigation buttons */}
        <div className="flex items-center gap-3 w-full max-w-xs">
          {step > 0 && (
            <motion.button
              initial={{ opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              onClick={goPrev}
              className="flex-1 py-3 rounded-xl border border-[#2A2A35] text-[#B0B0C4] text-sm font-medium
                         hover:border-purple-500/40 hover:text-white transition-all"
            >
              Back
            </motion.button>
          )}

          {step < totalSteps - 1 ? (
            <motion.button
              layout
              onClick={goNext}
              className="flex-1 py-3 rounded-xl text-white text-sm font-medium flex items-center justify-center gap-2
                         shadow-lg shadow-purple-500/20 hover:shadow-purple-500/30 transition-shadow"
              style={{ background: "linear-gradient(135deg, #7B2FF7, #9F5CFF)" }}
            >
              {step === 0 ? "Let's Go" : "Next"}
              <ChevronRight className="w-4 h-4" />
            </motion.button>
          ) : (
            <motion.button
              layout
              onClick={handleComplete}
              disabled={isCompleting}
              className="flex-1 py-3 rounded-xl text-white text-sm font-medium flex items-center justify-center gap-2
                         shadow-lg shadow-emerald-500/20 hover:shadow-emerald-500/30 transition-shadow
                         disabled:opacity-50"
              style={{ background: "linear-gradient(135deg, #10b981, #14b8a6)" }}
            >
              {isCompleting ? "Starting..." : "Go to Dashboard"}
            </motion.button>
          )}
        </div>

        {/* Keyboard hint */}
        <p className="text-[#44445A] text-xs mt-4">
          Use arrow keys to navigate, Esc to skip
        </p>
      </div>
    </motion.div>
  );
}
