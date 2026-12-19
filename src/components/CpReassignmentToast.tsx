"use client";

import { useEffect, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { IoClose } from "react-icons/io5";

export interface CpReassignmentNotification {
  id: string;
  cpName: string;
  customerName?: string;
  oldSmName: string | null;
  newSmName: string;
  timestamp: number;
}

interface CpReassignmentToastProps {
  notifications: CpReassignmentNotification[];
  onDismiss: (id: string) => void;
  isDark?: boolean;
}

function SingleToast({
  n,
  onDismiss,
  isDark,
}: {
  n: CpReassignmentNotification;
  onDismiss: (id: string) => void;
  isDark?: boolean;
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    timerRef.current = setTimeout(() => onDismiss(n.id), 8000);
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, [n.id, onDismiss]);

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -60, scale: 0.92 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: -40, scale: 0.92 }}
      transition={{ type: "spring", damping: 22, stiffness: 300 }}
      className="pointer-events-auto w-[380px] max-w-[92vw] relative shadow-xl"
      style={{ backdropFilter: "blur(100px)", WebkitBackdropFilter: "blur(100px)", borderRadius: "25px" }}
    >
      <div
        className="rounded-[20px] overflow-hidden"
        style={{
          // background: isDark ? "rgba(255,255,255,0.6)" : "rgba(255,255,255,0.6)",
          backdropFilter: "blur(100px)",
          WebkitBackdropFilter: "blur(100px)",
          boxShadow: "none",
        }}
      >
        {/* Close button */}
        <button
          onClick={() => onDismiss(n.id)}
          className={`absolute top-3 right-3 w-6 h-6 rounded-full flex items-center justify-center transition-colors z-10 ${isDark ? "hover:bg-white/10 text-white/50" : "hover:bg-black/5 text-black/30"
            }`}
        >
          <IoClose size={14} />
        </button>

        {/* Content */}
        <div className="px-5 pt-5 pb-4">
          <p
            className="text-[15px] font-bold leading-snug mb-2"
            style={{ color: isDark ? "#FFFFFF" : "#1A1A1A" }}
          >
            Congratulations! You got a new CP
          </p>
          <p
            className="text-[13px] leading-relaxed"
            style={{ color: isDark ? "#A0A0A0" : "#555555" }}
          >
            {n.customerName ? (
              <>
                <span className="font-medium" style={{ color: isDark ? "#E0E0E0" : "#333" }}>{n.customerName}</span>
                {" "}walkin enquiry through{" "}
              </>
            ) : (
              <>Assigned through </>
            )}
            <span className="font-semibold" style={{ color: isDark ? "#E0E0E0" : "#333" }}>{n.cpName}</span>
            {n.oldSmName && (
              <>
                {", "}
                <span style={{ color: isDark ? "#FF6B6B" : "#DC2626" }}>{n.oldSmName}</span>
              </>
            )}
            {" → "}
            <span style={{ color: isDark ? "#25D366" : "#16A34A" }}>{n.newSmName}</span>
          </p>
        </div>

        {/* Bottom pill shadow accent (like the reference image) */}
        <div className="flex justify-center pb-3">
          <div
            className="h-[4px] rounded-full"
            style={{
              width: "40%",
              background: isDark
                ? "linear-gradient(90deg, transparent, rgba(255,255,255,0.08), transparent)"
                : "linear-gradient(90deg, transparent, rgba(0,0,0,0.06), transparent)",
            }}
          />
        </div>
      </div>
    </motion.div>
  );
}

export default function CpReassignmentToast({
  notifications,
  onDismiss,
  isDark,
}: CpReassignmentToastProps) {
  return (
    <div className="fixed inset-x-0 top-0 z-[9999] flex flex-col items-center pt-6 gap-3 pointer-events-none">
      <AnimatePresence mode="popLayout">
        {notifications.slice(0, 3).map((n) => (
          <SingleToast key={n.id} n={n} onDismiss={onDismiss} isDark={isDark} />
        ))}
      </AnimatePresence>
    </div>
  );
}
