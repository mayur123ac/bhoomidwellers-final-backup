"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { FaBuilding } from "react-icons/fa";
import { MdPerson, MdLock, MdVisibility, MdVisibilityOff, MdLocationOn, MdSearch, MdKeyboardArrowDown, MdCheck } from "react-icons/md";
import { adoptServerTheme } from "@/lib/theme";
import { adoptServerAvatar } from "@/lib/userAvatar";
import OnboardingOverlay from "@/components/onboarding/OnboardingOverlay";
import { Capacitor } from "@capacitor/core";
import { Geolocation } from "@capacitor/geolocation";

/** Minimal shim so the outer timeout can produce the same shape as native errors. */
class GeolocationPositionError_compat {
  readonly code: number;
  readonly message: string;
  readonly PERMISSION_DENIED = 1;
  readonly POSITION_UNAVAILABLE = 2;
  readonly TIMEOUT = 3;
  constructor(code: number, message: string) {
    this.code = code;
    this.message = message;
  }
}

/**
 * Capacitor native geolocation path.
 *
 * Uses @capacitor/geolocation which triggers Android's runtime permission
 * dialog natively. After the user toggles location on, a retry calls
 * requestPermissions() again — no app restart needed.
 */
async function getNativePosition(): Promise<GeolocationPosition> {
  let perm = await Geolocation.checkPermissions();

  // "prompt" = not yet asked (iOS initial state)
  // "denied" on Android = not yet asked OR permanently denied
  // Request in both cases; on iOS after permanent denial this is a no-op
  // (the plugin resolves immediately with "denied" again).
  if (perm.location !== "granted") {
    perm = await Geolocation.requestPermissions({ permissions: ["location"] });
  }

  if (perm.location === "denied") {
    throw new GeolocationPositionError_compat(1, "PERMISSION_DENIED");
  }

  try {
    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 15_000,
      maximumAge: 0,
    });
    return pos as unknown as GeolocationPosition;
  } catch (err: any) {
    const msg = (err?.message ?? "").toLowerCase();
    if (msg.includes("denied") || msg.includes("permission")) {
      throw new GeolocationPositionError_compat(1, "PERMISSION_DENIED");
    }
    if (msg.includes("timeout")) {
      throw new GeolocationPositionError_compat(3, "TIMEOUT");
    }
    throw new GeolocationPositionError_compat(2, "UNAVAILABLE");
  }
}

/**
 * Browser geolocation path (unchanged from the original).
 *
 * Every call creates a completely fresh geolocation request:
 *   - maximumAge: 0 — never reuse a cached (possibly failed) position
 *   - An outer timeout races the native one, so the Promise is guaranteed to
 *     settle even on browsers that silently swallow getCurrentPosition after a
 *     permission state change (e.g. device location toggled between attempts).
 */
function getBrowserPosition(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new GeolocationPositionError_compat(2, "UNAVAILABLE"));
      return;
    }

    let settled = false;
    const settle = <T,>(fn: (v: T) => void, v: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(outerTimer);
      fn(v);
    };

    const outerTimer = setTimeout(() => {
      settle(reject, new GeolocationPositionError_compat(3, "TIMEOUT"));
    }, 20_000);

    navigator.geolocation.getCurrentPosition(
      (pos) => settle(resolve, pos),
      (err) => settle(reject, err),
      {
        enableHighAccuracy: true,
        timeout: 15_000,
        maximumAge: 0,
      }
    );
  });
}

/** Route to native or browser geolocation based on runtime platform. */
function getPosition(): Promise<GeolocationPosition> {
  if (Capacitor.isNativePlatform()) {
    return getNativePosition();
  }
  return getBrowserPosition();
}

/** Organization context from the selection step. Not trusted as authorization. */
interface OrgOption {
  id: string;
  name: string;
  slug: string;
}

export default function Login() {
  const router = useRouter();

  // ── Organization list + selection state ────────────────────────────────
  const [orgList, setOrgList] = useState<OrgOption[]>([]);
  const [orgListLoading, setOrgListLoading] = useState(true);
  const [orgListError, setOrgListError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const [pickedOrg, setPickedOrg] = useState<OrgOption | null>(null);
  const [selectedOrg, setSelectedOrg] = useState<OrgOption | null>(null);
  const [orgError, setOrgError] = useState("");
  const [orgLoading, setOrgLoading] = useState(false);

  // ── Login state ───────────────────────────────────────────────────────
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isDark, setIsDark] = useState(false);
  const [locationStatus, setLocationStatus] = useState<"idle" | "requesting" | "denied" | "error">("idle");

  // Onboarding overlay state
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [onboardingData, setOnboardingData] = useState<{
    userName: string; userRole: string; organizationName?: string;
  } | null>(null);
  const [pendingRoute, setPendingRoute] = useState<string | null>(null);

  // ── Resume onboarding if user refreshed mid-walkthrough ─────────────
  useEffect(() => {
    try {
      const savedStep = localStorage.getItem("crm_onboarding_step");
      const savedUser = localStorage.getItem("crm_user");
      if (savedStep !== null && savedUser) {
        const user = JSON.parse(savedUser);
        const role = (user.role || "").toLowerCase().trim().replace(/_/g, " ");
        if (role !== "super admin") {
          setOnboardingData({
            userName: user.name || "there",
            userRole: user.role || "",
          });
          setPendingRoute(getDashboardRoute(role));
          setShowOnboarding(true);
        }
      }
    } catch {}
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Refs ──────────────────────────────────────────────────────────────
  const dropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listboxRef = useRef<HTMLUListElement>(null);

  // ── Fetch organizations on mount ──────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/auth/organizations");
        const data = await res.json();
        if (cancelled) return;
        if (res.ok && data.success) {
          setOrgList(data.organizations);
          setOrgListError("");
        } else {
          setOrgListError(data.message || "Could not load organizations.");
        }
      } catch {
        if (!cancelled) setOrgListError("Could not load organizations.");
      } finally {
        if (!cancelled) setOrgListLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // ── Close dropdown on outside click ───────────────────────────────────
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  // ── Filtered list ─────────────────────────────────────────────────────
  const filtered = orgList.filter(o =>
    o.name.toLowerCase().includes(searchQuery.toLowerCase())
  );

  // Reset highlight when filter changes
  useEffect(() => {
    setHighlightIndex(filtered.length > 0 ? 0 : -1);
  }, [searchQuery, filtered.length]);

  // Scroll highlighted item into view
  useEffect(() => {
    if (highlightIndex >= 0 && listboxRef.current) {
      const item = listboxRef.current.children[highlightIndex] as HTMLElement | undefined;
      item?.scrollIntoView({ block: "nearest" });
    }
  }, [highlightIndex]);

  // ── Keyboard navigation ───────────────────────────────────────────────
  const handleDropdownKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (!dropdownOpen) {
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setDropdownOpen(true);
        return;
      }
      return;
    }

    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setHighlightIndex(prev => (prev + 1) % (filtered.length || 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setHighlightIndex(prev => (prev - 1 + filtered.length) % (filtered.length || 1));
        break;
      case "Enter":
        e.preventDefault();
        if (highlightIndex >= 0 && highlightIndex < filtered.length) {
          setPickedOrg(filtered[highlightIndex]);
          setSearchQuery("");
          setDropdownOpen(false);
        }
        break;
      case "Escape":
        e.preventDefault();
        setDropdownOpen(false);
        break;
      case "Tab":
        setDropdownOpen(false);
        break;
    }
  }, [dropdownOpen, filtered, highlightIndex]);

  // ── Organization selection handler (server-side revalidation) ─────────
  const handleOrgSelect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pickedOrg) return;

    setOrgError("");
    setOrgLoading(true);

    try {
      const res = await fetch("/api/auth/organization/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: pickedOrg.slug }),
      });

      const data = await res.json();

      if (res.ok && data.success) {
        setSelectedOrg(data.organization);
      } else {
        setOrgError(data.message || "Organization not found.");
      }
    } catch {
      setOrgError("Something went wrong communicating with the server.");
    } finally {
      setOrgLoading(false);
    }
  };

  // ── Change organization (go back) ─────────────────────────────────────
  const handleChangeOrg = () => {
    setSelectedOrg(null);
    setPickedOrg(null);
    setSearchQuery("");
    setIdentifier("");
    setPassword("");
    setError("");
    setLocationStatus("idle");
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();

    setError("");
    setLocationStatus("idle");
    setIsLoading(true);

    await new Promise((r) => setTimeout(r, 0));
    setLocationStatus("requesting");

    // ── Step 1: Obtain location BEFORE authenticating ──────────────────
    let latitude: number;
    let longitude: number;
    let accuracy: number | undefined;

    try {
      const position = await getPosition();
      latitude = position.coords.latitude;
      longitude = position.coords.longitude;
      accuracy = position.coords.accuracy;
      setLocationStatus("idle");
    } catch (geoError: any) {
      setIsLoading(false);

      const code = geoError?.code;
      const isApp = Capacitor.isNativePlatform();
      const isIOS = isApp && Capacitor.getPlatform() === "ios";
      if (code === 1) {
        setLocationStatus("denied");
        setError(
          isIOS
            ? "Location permission denied. Please open Settings \u2192 Privacy & Security \u2192 Location Services \u2192 Bhoomi Dwellers and select \u201cWhile Using the App\u201d, then try again."
            : isApp
              ? "Location permission denied. Please allow location access in App Settings and try again."
              : "Location permission denied. Please allow location access in your browser settings and try again.",
        );
      } else if (code === 2 || geoError?.message === "UNAVAILABLE") {
        setLocationStatus("denied");
        setError(
          isIOS
            ? "Location unavailable. Please open Settings \u2192 Privacy & Security \u2192 Location Services and turn it on, then try again."
            : "Location unavailable. Please turn on your device's location services and try again.",
        );
      } else if (code === 3) {
        setLocationStatus("error");
        setError("Location request timed out. Please ensure location services are enabled and you have a clear GPS signal, then try again.");
      } else {
        setLocationStatus("error");
        setError("Could not determine your location. Please enable location services and try again.");
      }
      return;
    }

    // ── Step 2: Send credentials + location to backend ────────────────
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identifier,
          password,
          latitude,
          longitude,
          accuracy,
          // Pass the slug so Phase 1D can scope the lookup.
          // Until 1D is implemented, the login route ignores this field.
          ...(selectedOrg ? { organizationSlug: selectedOrg.slug } : {}),
        }),
      });

      if (res.ok) {
        const data = await res.json();
        localStorage.setItem("crm_user", JSON.stringify(data.user));

        adoptServerTheme(data.theme);
        adoptServerAvatar(data.avatarUrl);

        const userRole = data.user.role.toLowerCase().trim().replace(/_/g, " ");
        const dest = getDashboardRoute(userRole);

        // Show onboarding for first-time users (not super admins)
        if (!data.onboardingCompleted && userRole !== "super admin") {
          setOnboardingData({
            userName: data.user.name,
            userRole: data.user.role,
            organizationName: data.organizationName ?? undefined,
          });
          setPendingRoute(dest);
          setShowOnboarding(true);
        } else {
          router.replace(dest);
        }
      } else {
        const errorData = await res.json();
        setError(errorData.message || "Invalid credentials.");
      }
    } catch (err) {
      setError("Something went wrong communicating with the server.");
    } finally {
      setIsLoading(false);
    }
  };

  function getDashboardRoute(role: string): string {
    if (role === "super admin") return "/super-admin";
    if (role === "receptionist") return "/dashboard/receptionist";
    if (role === "admin") return "/dashboard";
    if (role === "sales manager") return "/dashboard/sales";
    if (role === "site head") return "/dashboard";
    if (role === "sourcing manager") return "/dashboard/sourcing";
    if (role === "caller") return "/dashboard/caller";
    if (role === "hr") return "/dashboard/hr";
    return "/dashboard";
  }

  function handleOnboardingComplete() {
    setShowOnboarding(false);
    if (pendingRoute) router.replace(pendingRoute);
  }

  // ─── Theme Tokens ─────────────────────────────────────────────────────────
  const theme = {
    pageBg: isDark ? "bg-[#0A0A0F]" : "bg-[#F0F0F7]",
    cardBg: isDark ? "bg-[#121218]" : "bg-white",
    inputBg: isDark ? "bg-[#14141B]" : "bg-[#F5F5FC]",
    cardBorder: isDark ? "border-[#2A2A35]" : "border-[#D8D8E8]",
    inputBorder: isDark ? "border-[#2A2A35]" : "border-[#C8C8DC]",
    heading: isDark ? "text-white" : "text-[#0A0A1A]",
    subtext: isDark ? "text-[#888899]" : "text-[#555568]",
    label: isDark ? "text-[#B0B0C4]" : "text-[#444458]",
    inputText: isDark ? "text-white" : "text-[#0A0A1A]",
    inputPlaceholder: isDark ? "placeholder-[#44445A]" : "placeholder-[#AAAABC]",
    iconColor: isDark ? "text-[#55556A]" : "text-[#9090A8]",
    toggleBg: isDark ? "bg-[#1C1C2A] border-[#2A2A38]" : "bg-[#E8E8F5] border-[#C4C4DC]",
    toggleText: isDark ? "text-yellow-300" : "text-indigo-500",
    divider: isDark ? "border-[#1E1E2A]" : "border-[#E0E0EE]",
    logoBg: isDark ? "bg-[#1A1A28]" : "bg-[#EAEAF8]",
    errorBg: isDark ? "bg-red-950/40 border-red-600/40 text-red-400" : "bg-red-50 border-red-300 text-red-600",
    footerText: isDark ? "text-[#666678]" : "text-[#666678]",
    // Dropdown-specific
    dropdownBg: isDark ? "bg-[#18181F]" : "bg-white",
    dropdownBorder: isDark ? "border-[#2A2A38]" : "border-[#D0D0E0]",
    dropdownHover: isDark ? "bg-[#22222E]" : "bg-[#EDEDFA]",
    dropdownHighlight: isDark ? "bg-[#2A2A3A]" : "bg-[#E0E0F5]",
  };

  // Gradient style reused for both Continue and Log In buttons
  const gradientStyle = {
    background: isDark
      ? "linear-gradient(135deg, #7B2FF7, #9F5CFF)"
      : "linear-gradient(135deg, #12B5CB 0%, #7B2FF7 55%, #C84BFF 100%)",
  };

  return (
    <div
      className="min-h-screen w-full flex flex-col items-center justify-center transition-all duration-300 relative px-4 py-8 pb-20"
      style={
        isDark
          ? {
            backgroundColor: "#0A0A0F",
            backgroundImage:
              "radial-gradient(ellipse 60% 40% at 50% 0%, rgba(123,47,247,0.12) 0%, transparent 70%)",
          }
          : {
            backgroundImage: "url('/assets/bglo.png')",
            backgroundSize: "cover",
            backgroundPosition: "center",
            backgroundRepeat: "no-repeat",
          }
      }
    >
      {/* ── Sun/Moon Toggle ────────────────────────────────────────────────── */}
      <button
        onClick={() => setIsDark(!isDark)}
        aria-label="Toggle theme"
        className={`
          fixed top-4 right-4 z-50 w-9 h-9 sm:w-10 sm:h-10 rounded-xl border
          flex items-center justify-center
          transition-all duration-200 hover:scale-105 active:scale-95
          ${theme.toggleBg} ${theme.toggleText}
          shadow-lg
        `}
      >
        {isDark ? (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="5" />
            <line x1="12" y1="1" x2="12" y2="3" />
            <line x1="12" y1="21" x2="12" y2="23" />
            <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
            <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
            <line x1="1" y1="12" x2="3" y2="12" />
            <line x1="21" y1="12" x2="23" y2="12" />
            <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
            <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
          </svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
          </svg>
        )}
      </button>

      {/* ── Footer ────────────────────────────────────────────────────────── */}
      <div
        className={`
          fixed bottom-0 left-0 right-0
          border-t ${isDark ? "border-[#1E1E2C] bg-[#0A0A0F]/90" : "border-[#DDDDF0] bg-[#F0F0F7]/90"}
          backdrop-blur-sm px-6 py-3
          flex items-center justify-center
          transition-colors duration-300
        `}
      >
        <p
          className={`text-[9px] sm:text-[10px] font-semibold tracking-[0.15em] sm:tracking-[0.18em] uppercase text-center transition-colors duration-300 ${isDark ? "text-[#3A3A55]" : "text-[#9898B8]"
            }`}
          style={{ fontFamily: "'DM Sans', sans-serif", letterSpacing: "0.18em" }}
        >
          &copy; {new Date().getFullYear()} Bhoomi Dwellers.{" "}
          <span className={isDark ? "text-[#4A4A6A]" : "text-[#7878A8]"}>
            Technology powered by FORGE CRM.
          </span>
        </p>
      </div>

      {/* ── Card ──────────────────────────────────────────────────────────── */}
      <div
        className={`
          ${theme.cardBg} w-full max-w-[400px] rounded-2xl
          border ${theme.cardBorder}
          p-4 sm:p-6 shadow-2xl
          transition-colors duration-300
        `}
        style={{
          boxShadow: isDark
            ? "0 0 0 1px #2A2A35, 0 24px 48px rgba(0,0,0,0.6), 0 0 80px rgba(123,47,247,0.06)"
            : "0 0 0 1px rgba(255,255,255,0.35), 0 16px 48px rgba(0,0,0,0.18)",
          backdropFilter: isDark ? "none" : "blur(18px) saturate(1.4)",
          WebkitBackdropFilter: isDark ? "none" : "blur(18px) saturate(1.4)",
          backgroundColor: isDark ? undefined : "rgba(255,255,255,0.55)",
        }}
      >
        {/* Logo */}
        <div className="flex flex-col items-center mb-4 sm:mb-6">
          <div
            className={`w-10 h-10 sm:w-12 sm:h-12 ${theme.logoBg} rounded-xl flex items-center justify-center mb-3 transition-colors duration-300`}
            style={{ boxShadow: "0 0 0 1px rgba(123,47,247,0.2), 0 4px 16px rgba(123,47,247,0.15)" }}
          >
            <img
              style={{ width: "70%", height: "auto", objectFit: "contain" }}
              src="/assets/logobrowser_trans.png"
              alt="Bhoomi Dwellers Logo"
            />
          </div>
          <h1
            className={`${theme.heading} text-[1.1rem] sm:text-[1.35rem] font-bold tracking-tight transition-colors duration-300`}
            style={{ fontFamily: "'DM Sans', sans-serif" }}
          >
            Bhoomi Dwellers
          </h1>
          <p className={`${theme.subtext} text-xs mt-0.5 transition-colors duration-300`}>Real Estate CRM Portal</p>
        </div>

        {/* Divider */}
        <div className={`border-t ${theme.divider} mb-5 transition-colors duration-300`} />

        {/* ══════════════════════════════════════════════════════════════════
            Step 1: Organization Selection (dropdown)
            ══════════════════════════════════════════════════════════════════ */}
        {!selectedOrg ? (
          <>
            <div className="mb-4 sm:mb-5">
              <h2 className={`${theme.heading} text-lg font-semibold transition-colors duration-300`}>Select Organization</h2>
              <p className={`${theme.subtext} text-xs mt-0.5 transition-colors duration-300`}>
                Choose your organization to continue.
              </p>
            </div>

            <form onSubmit={handleOrgSelect} className="space-y-4 mb-7">
              {/* Organization Dropdown */}
              <div>
                <label className={`block ${theme.label} text-xs font-medium mb-1.5 transition-colors duration-300`}>
                  Organization
                </label>

                {orgListLoading ? (
                  /* Loading skeleton */
                  <div
                    className={`
                      w-full ${theme.inputBg} border ${theme.inputBorder}
                      rounded-xl py-2.5 px-3 text-sm flex items-center gap-2
                    `}
                  >
                    <svg className="animate-spin w-4 h-4 flex-shrink-0 opacity-50" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                    </svg>
                    <span className={`${theme.subtext} text-sm`}>Loading organizations…</span>
                  </div>
                ) : orgListError ? (
                  /* Error state */
                  <div className={`${theme.errorBg} border text-xs p-3 rounded-xl`}>
                    <span className="leading-relaxed">{orgListError}</span>
                    <button
                      type="button"
                      className="ml-2 underline underline-offset-2"
                      onClick={() => {
                        setOrgListError("");
                        setOrgListLoading(true);
                        fetch("/api/auth/organizations")
                          .then(r => r.json())
                          .then(d => {
                            if (d.success) { setOrgList(d.organizations); setOrgListError(""); }
                            else setOrgListError(d.message || "Could not load organizations.");
                          })
                          .catch(() => setOrgListError("Could not load organizations."))
                          .finally(() => setOrgListLoading(false));
                      }}
                    >
                      Retry
                    </button>
                  </div>
                ) : orgList.length === 0 ? (
                  /* Empty state */
                  <div className={`${theme.inputBg} border ${theme.inputBorder} rounded-xl py-3 px-3 text-sm ${theme.subtext} text-center`}>
                    No organizations available.
                  </div>
                ) : (
                  /* Searchable dropdown */
                  <div ref={dropdownRef} className="relative" onKeyDown={handleDropdownKeyDown}>
                    {/* Trigger button */}
                    <button
                      type="button"
                      role="combobox"
                      aria-expanded={dropdownOpen}
                      aria-haspopup="listbox"
                      aria-label="Select organization"
                      onClick={() => {
                        setDropdownOpen(prev => !prev);
                        // Focus search input when opening
                        if (!dropdownOpen) {
                          setTimeout(() => searchInputRef.current?.focus(), 0);
                        }
                      }}
                      className={`
                        w-full ${theme.inputBg} ${theme.inputText}
                        border ${dropdownOpen ? (isDark ? "border-[#7B2FF7]" : "border-[#12B5CB]") : theme.inputBorder}
                        rounded-xl py-2 sm:py-2.5 pl-9 pr-9 text-sm text-left
                        focus:outline-none focus:border-[#12B5CB] focus:ring-1 focus:ring-[#12B5CB]/30
                        transition-all duration-200
                      `}
                    >
                      <FaBuilding className={`absolute left-3 top-1/2 -translate-y-1/2 ${theme.iconColor} text-[0.95rem] transition-colors duration-300 pointer-events-none`} />

                      {pickedOrg ? (
                        <span className="truncate block">{pickedOrg.name}</span>
                      ) : (
                        <span className={isDark ? "text-[#44445A]" : "text-[#AAAABC]"}>
                          Select your organization
                        </span>
                      )}

                      <MdKeyboardArrowDown
                        className={`
                          absolute right-3 top-1/2 -translate-y-1/2 text-lg
                          ${theme.iconColor} transition-transform duration-200
                          ${dropdownOpen ? "rotate-180" : ""}
                        `}
                      />
                    </button>

                    {/* Dropdown panel */}
                    {dropdownOpen && (
                      <div
                        className={`
                          absolute z-50 left-0 right-0 mt-1.5
                          ${theme.dropdownBg} border ${theme.dropdownBorder}
                          rounded-xl shadow-2xl overflow-hidden
                          transition-colors duration-300
                        `}
                        style={{
                          boxShadow: isDark
                            ? "0 12px 32px rgba(0,0,0,0.5)"
                            : "0 12px 32px rgba(0,0,0,0.12)",
                          backdropFilter: isDark ? "none" : "blur(16px) saturate(1.3)",
                          WebkitBackdropFilter: isDark ? "none" : "blur(16px) saturate(1.3)",
                          backgroundColor: isDark ? undefined : "rgba(255,255,255,0.92)",
                        }}
                      >
                        {/* Search input */}
                        <div className={`px-2.5 pt-2.5 pb-1.5`}>
                          <div className="relative">
                            <MdSearch className={`absolute left-2.5 top-1/2 -translate-y-1/2 ${theme.iconColor} text-base`} />
                            <input
                              ref={searchInputRef}
                              type="text"
                              className={`
                                w-full ${theme.inputBg} ${theme.inputText} ${theme.inputPlaceholder}
                                border ${theme.inputBorder}
                                rounded-lg py-1.5 pl-8 pr-3 text-sm
                                focus:outline-none focus:border-[#12B5CB] focus:ring-1 focus:ring-[#12B5CB]/30
                                transition-all duration-200
                              `}
                              placeholder="Search organizations…"
                              value={searchQuery}
                              onChange={(e) => setSearchQuery(e.target.value)}
                              onClick={(e) => e.stopPropagation()}
                            />
                          </div>
                        </div>

                        {/* Options list */}
                        <ul
                          ref={listboxRef}
                          role="listbox"
                          className="max-h-48 overflow-y-auto py-1 px-1"
                        >
                          {filtered.length === 0 ? (
                            <li className={`px-3 py-2.5 text-sm ${theme.subtext} text-center`}>
                              No matching organizations
                            </li>
                          ) : (
                            filtered.map((org, idx) => {
                              const isSelected = pickedOrg?.slug === org.slug;
                              const isHighlighted = idx === highlightIndex;
                              return (
                                <li
                                  key={org.id}
                                  role="option"
                                  aria-selected={isSelected}
                                  className={`
                                    flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm cursor-pointer
                                    transition-colors duration-100
                                    ${isHighlighted ? theme.dropdownHighlight : ""}
                                    ${!isHighlighted ? `hover:${theme.dropdownHover.replace("bg-", "bg-")}` : ""}
                                    ${isSelected ? (isDark ? "text-[#9F5CFF]" : "text-[#7B2FF7]") : theme.inputText}
                                  `}
                                  onMouseEnter={() => setHighlightIndex(idx)}
                                  onClick={() => {
                                    setPickedOrg(org);
                                    setSearchQuery("");
                                    setDropdownOpen(false);
                                  }}
                                >
                                  <FaBuilding className={`flex-shrink-0 text-xs ${isSelected ? (isDark ? "text-[#9F5CFF]" : "text-[#7B2FF7]") : theme.iconColor}`} />
                                  <span className="truncate flex-1">{org.name}</span>
                                  {isSelected && (
                                    <MdCheck className={`flex-shrink-0 text-base ${isDark ? "text-[#9F5CFF]" : "text-[#7B2FF7]"}`} />
                                  )}
                                </li>
                              );
                            })
                          )}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Error */}
              {orgError && (
                <div className={`${theme.errorBg} border text-xs p-3 rounded-xl flex items-start animate-fadeIn transition-colors duration-300`}>
                  <span className="leading-relaxed">{orgError}</span>
                </div>
              )}

              {/* Submit */}
              <button
                type="submit"
                disabled={orgLoading || !pickedOrg}
                className="
                  w-full text-white font-semibold py-2.5 sm:py-3 rounded-xl text-sm sm:text-base
                  transition-all duration-200
                  hover:opacity-90 hover:shadow-[0_4px_24px_rgba(18,181,203,0.4)]
                  active:scale-[0.98]
                  disabled:opacity-50 disabled:cursor-not-allowed
                  flex justify-center items-center gap-2
                  mt-1
                "
                style={gradientStyle}
              >
                {orgLoading ? (
                  <span className="flex items-center gap-2">
                    <svg className="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                    </svg>
                    Verifying…
                  </span>
                ) : (
                  <>
                    Continue
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M3 8h10M9 4l4 4-4 4" />
                    </svg>
                  </>
                )}
              </button>
            </form>
          </>
        ) : (
          <>
            {/* ══════════════════════════════════════════════════════════════
                Step 2: Login (with selected org context)
                ══════════════════════════════════════════════════════════════ */}

            {/* Organization badge + change link */}
            <div className={`flex items-center justify-between mb-4 px-3 py-2 rounded-xl border ${isDark ? "border-[#2A2A38] bg-[#14141B]" : "border-[#D8D8E8] bg-[#F5F5FC]"} transition-colors duration-300`}>
              <div className="flex items-center gap-2 min-w-0">
                <FaBuilding className={`flex-shrink-0 text-sm ${isDark ? "text-[#7B6FCC]" : "text-[#7B2FF7]"}`} />
                <span className={`text-sm font-medium truncate ${theme.inputText}`}>{selectedOrg.name}</span>
              </div>
              <button
                type="button"
                onClick={handleChangeOrg}
                className={`flex-shrink-0 text-xs font-medium ml-2 transition-colors duration-150 ${isDark ? "text-[#7B6FCC] hover:text-[#9F5CFF]" : "text-[#7B2FF7] hover:text-[#9F5CFF]"}`}
              >
                Change
              </button>
            </div>

            {/* Heading */}
            <div className="mb-4 sm:mb-5">
              <h2 className={`${theme.heading} text-lg font-semibold transition-colors duration-300`}>Welcome back</h2>
              <p className={`${theme.subtext} text-xs mt-0.5 transition-colors duration-300`}>
                Sign in to manage your leads and properties.
              </p>
            </div>

            {/* Form */}
            <form onSubmit={handleLogin} className="space-y-4 mb-7">
              {/* Identifier */}
              <div>
                <label className={`block ${theme.label} text-xs font-medium mb-1.5 transition-colors duration-300`}>
                  Email
                </label>
                <div className="relative">
                  <MdPerson className={`absolute left-3 top-1/2 -translate-y-1/2 ${theme.iconColor} text-[1.1rem] transition-colors duration-300`} />
                  <input
                    type="text"
                    className={`
                      w-full ${theme.inputBg} ${theme.inputText} ${theme.inputPlaceholder}
                      border ${theme.inputBorder}
                      rounded-xl py-2 sm:py-2.5 pl-9 pr-4 text-sm
                      focus:outline-none focus:border-[#12B5CB] focus:ring-1 focus:ring-[#12B5CB]/30
                      transition-all duration-200
                    `}
                    placeholder="name@gmail.com"
                    value={identifier}
                    onChange={(e) => setIdentifier(e.target.value)}
                    required
                  />
                </div>
              </div>

              {/* Password */}
              <div>
                <div className="mb-1.5">
                  <label className={`${theme.label} text-xs font-medium transition-colors duration-300`}>Password</label>
                </div>
                <div className="relative">
                  <MdLock className={`absolute left-3 top-1/2 -translate-y-1/2 ${theme.iconColor} text-[1.1rem] transition-colors duration-300`} />
                  <input
                    type={showPassword ? "text" : "password"}
                    className={`
                      w-full ${theme.inputBg} ${theme.inputText} ${theme.inputPlaceholder}
                      border ${theme.inputBorder}
                      rounded-xl py-2 sm:py-2.5 pl-9 pr-10 text-sm
                      focus:outline-none focus:border-[#12B5CB] focus:ring-1 focus:ring-[#12B5CB]/30
                      transition-all duration-200
                    `}
                    placeholder="Enter your password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className={`absolute right-3 top-1/2 -translate-y-1/2 ${theme.iconColor} hover:text-[#9F5CFF] transition-colors duration-150 cursor-pointer`}
                  >
                    {showPassword ? <MdVisibilityOff className="text-[1.1rem]" /> : <MdVisibility className="text-[1.1rem]" />}
                  </button>
                </div>
              </div>

              {/* Error */}
              {error && (
                <div className={`${theme.errorBg} border text-xs p-3 rounded-xl flex items-start animate-fadeIn transition-colors duration-300`}>
                  <span className="leading-relaxed">{error}</span>
                </div>
              )}

              {/* Location notice */}
              <div className={`flex items-center gap-1.5 text-xs ${isDark ? "text-[#777790]" : "text-[#8888A0]"} transition-colors duration-300`}>
                <MdLocationOn className="text-sm flex-shrink-0" />
                <span>
                  {locationStatus === "requesting"
                    ? "Obtaining your location…"
                    : "Location access will be requested on login."}
                </span>
              </div>

              {/* Submit */}
              <button
                type="submit"
                disabled={isLoading}
                className="
                  w-full text-white font-semibold py-2.5 sm:py-3 rounded-xl text-sm sm:text-base
                  transition-all duration-200
                  hover:opacity-90 hover:shadow-[0_4px_24px_rgba(18,181,203,0.4)]
                  active:scale-[0.98]
                  disabled:opacity-50 disabled:cursor-not-allowed
                  flex justify-center items-center gap-2
                  mt-1
                "
                style={gradientStyle}
              >
                {isLoading ? (
                  <span className="flex items-center gap-2">
                    <svg className="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                    </svg>
                    {locationStatus === "requesting" ? "Getting location…" : "Authenticating…"}
                  </span>
                ) : (
                  <>
                    Log In
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M3 8h10M9 4l4 4-4 4" />
                    </svg>
                  </>
                )}
              </button>
            </form>
          </>
        )}

        {/* Privacy Policy */}
        <p className={`text-center text-xs ${isDark ? "text-[#555570]" : "text-[#9090A8]"} transition-colors duration-300`}>
          By signing in you agree to our{" "}
          <Link
            href="/privacy-policy"
            className={`underline underline-offset-2 transition-colors duration-150 ${isDark ? "text-[#7B6FCC] hover:text-[#9F5CFF]" : "text-[#7B2FF7] hover:text-[#9F5CFF]"}`}
          >
            Privacy Policy
          </Link>
        </p>
      </div>

      {/* Onboarding overlay — shown after first-time login */}
      {showOnboarding && onboardingData && (
        <OnboardingOverlay
          userName={onboardingData.userName}
          userRole={onboardingData.userRole}
          organizationName={onboardingData.organizationName}
          onComplete={handleOnboardingComplete}
        />
      )}
    </div>
  );
}
