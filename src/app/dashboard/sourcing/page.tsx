"use client";

import { useEffect, useState, useRef, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";
import { clearCrmSession, getStoredCrmUser, installLoggedOutBackGuard } from "@/lib/authSession";
import { cleanupPushOnLogout } from "@/lib/pushNotifications";
import { useCrmTheme } from "@/lib/hooks/useCrmTheme";
import { useOrgName } from "@/lib/hooks/useOrgName";
import { buildTheme } from "@/lib/crmTheme";
import { motion, AnimatePresence } from "framer-motion";
import { useRealtimeOrg } from "@/lib/supabase/useRealtimeOrg";
import CpReassignmentToast, { type CpReassignmentNotification } from "@/components/CpReassignmentToast";

// Using Io5 for a consistent, recognizable, system-style icon family
import {
  IoGridOutline, IoGrid,
  IoPeopleOutline, IoPeople,
  IoDocumentTextOutline, IoDocumentText,
  IoChatbubbleEllipsesOutline, IoChatbubbleEllipses,
  IoSettingsOutline, IoSettings,
  IoAddOutline, IoRefreshOutline,
  IoMoonOutline, IoSunnyOutline,
  IoChevronForward,
  IoWalletOutline, IoWallet,
  IoFingerPrintOutline, IoFingerPrint,
} from "react-icons/io5";

import ChannelPartnerEnquiriesTable from "@/components/ChannelPartnerEnquiriesTable";
import CpChatPanel from "@/components/CpChatPanel";
import AssignedChannelPartnersView from "@/components/AssignedChannelPartnersView";
import ChannelPartnerFormModal from "@/components/ChannelPartnerFormModal";
import WhatsAppSettingsCard from "@/components/WhatsAppSettingsCard";
import NewSettingDesign from "@/components/newSettingdesign";
import UserAvatar from "@/components/UserAvatar";
import HeaderClock from "@/components/HeaderClock";
import AppHeader, { HeaderControl, AppLogo } from "@/components/AppHeader";
import { APP_HEADER_HEIGHT, APP_HEADER_PADDING } from "@/components/AppHeader";
import LogoutConfirmDialog from "@/components/LogoutConfirmDialog";
import dynamic from "next/dynamic";
const SalaryTab = dynamic(() => import("@/components/hr/SalaryTab"), { ssr: false });
const MyAttendanceNewUi = dynamic(() => import("@/components/MyAttendance NewUi"), { ssr: false });
import PushNotificationInit from "@/components/PushNotificationInit";
/**
 * The theme object two panels on this page are given.
 *
 * They read tokens off it and fall through to their own local styling when a
 * token is missing, which is what an empty object gets them. It is hoisted to
 * module scope purely for identity: written inline as `t={{}}` it was a fresh
 * object on every render of this page, so a memoised child would have seen a
 * changed prop every time and re-rendered anyway.
 */
const NO_THEME_TOKENS = Object.freeze({});

const NAV_ITEMS = [
  { id: "overview", icon: IoGridOutline, activeIcon: IoGrid, title: "Dashboard" },
  { id: "my-cps", icon: IoPeopleOutline, activeIcon: IoPeople, title: "Channel Partners" },
  { id: "assigned-cps", icon: IoDocumentTextOutline, activeIcon: IoDocumentText, title: "CP Linked with Leads" },
  { id: "cp-chat", icon: IoChatbubbleEllipsesOutline, activeIcon: IoChatbubbleEllipses, title: "CP Chat" },
  { id: "my-salary", icon: IoWalletOutline, activeIcon: IoWallet, title: "My Salary" },
  { id: "my-attendance", icon: IoFingerPrintOutline, activeIcon: IoFingerPrint, title: "My Attendance" },
];

export default function SourcingManagerDashboard() {
  const router = useRouter();
  const { isDark, toggleTheme } = useCrmTheme();
  // Memoised on isDark: buildTheme returns a fresh ~60-key object, and it is
  // handed straight to CP Enquiries and CP Chat. Rebuilt every render it made
  // those two memo-proof.
  const t = useMemo(() => buildTheme(isDark), [isDark]);

  const [user, setUser] = useState<any>({ name: "Loading...", role: "Sourcing Manager", email: "", password: "" });
  const [activeTab, setActiveTab] = useState("overview");
  const [sidebarExpanded, setSidebarExpanded] = useState(false);
  // Org name for the sidebar header — fetched once; null while loading.
  const { name: sourcingOrgName, loading: sourcingOrgLoading } = useOrgName();
  const sidebarOrgName = sourcingOrgLoading ? null : sourcingOrgName;
  const [activePopup, setActivePopup] = useState<"profile" | null>(null);
  const topbarRef = useRef<HTMLDivElement>(null);

  const [partners, setPartners] = useState<any[]>([]);
  const [loadingStats, setLoadingStats] = useState(true);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [partnersVersion, setPartnersVersion] = useState(0);
  // The org's configured CP expiry window (organization_settings.cp_expiry_days),
  // default 60 while this loads.
  const [cpExpiryDays, setCpExpiryDays] = useState(60);

  const fetchPartners = useCallback(async () => {
    setLoadingStats(true);
    try {
      const res = await fetch("/api/channel-partners");
      const json = await res.json();
      if (json.success) setPartners(json.data || []);
    } catch {
      // Non-blocking stats
    } finally {
      setLoadingStats(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/settings/cp-expiry-period");
        const json = await res.json();
        if (!cancelled && json.success && typeof json.data?.days === "number") setCpExpiryDays(json.data.days);
      } catch {
        // Non-blocking — the banner just falls back to the 60-day default.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // ── CP reassignment live toasts (realtime + polling fallback) ──
  const [cpToasts, setCpToasts] = useState<CpReassignmentNotification[]>([]);
  const dismissToast = useCallback((id: string) => {
    setCpToasts(prev => prev.filter(n => n.id !== id));
  }, []);
  const seenCpToastIds = useRef<Set<string>>(new Set());

  const addCpToast = useCallback((key: string, toast: CpReassignmentNotification) => {
    if (seenCpToastIds.current.has(key)) return;
    seenCpToastIds.current.add(key);
    setCpToasts(prev => [...prev, toast]);
  }, []);

  // Realtime: instant delivery when Supabase channel is connected
  const realtimeEvents = useMemo(() => ({
    "cp.reassigned": (payload: Record<string, unknown>) => {
      const myId = user?._id ?? user?.id;
      const newSmId = payload.newSmId as number | null;
      if (!myId || !newSmId || String(newSmId) !== String(myId)) return;
      const key = `rt-${payload.cpId}-${payload.oldSmId}`;
      addCpToast(key, {
        id: `cp-reassign-${payload.cpId}-${Date.now()}`,
        cpName: (payload.cpName as string) || "Unknown CP",
        oldSmName: (payload.oldSmName as string) || null,
        newSmName: (payload.newSmName as string) || user?.name || "You",
        timestamp: Date.now(),
      });
      fetchPartners();
      setPartnersVersion(v => v + 1);
    },
  }), [user, fetchPartners, addCpToast]);

  useRealtimeOrg({
    organizationId: user?.org || null,
    events: realtimeEvents,
    enabled: !!user?.org,
  });

  // Polling fallback: picks up reassignments even if realtime misses them
  useEffect(() => {
    if (!user?.org) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch("/api/channel-partners/recent-reassignments");
        if (!res.ok || cancelled) return;
        const json = await res.json();
        if (!json.success || !Array.isArray(json.data)) return;
        for (const r of json.data) {
          const key = `poll-${r.cp_id}`;
          addCpToast(key, {
            id: `cp-reassign-poll-${r.cp_id}-${Date.now()}`,
            cpName: r.cp_name || "Unknown CP",
            oldSmName: r.assigned_by ? `Assigned by ${r.assigned_by}` : null,
            newSmName: r.new_sm_name || user?.name || "You",
            timestamp: new Date(r.assigned_sourcing_manager_at).getTime(),
          });
        }
        if (json.data.length > 0 && !cancelled) {
          fetchPartners();
          setPartnersVersion(v => v + 1);
        }
      } catch { /* non-blocking */ }
    };
    const timer = setInterval(poll, 8000);
    const initialDelay = setTimeout(poll, 3000);
    return () => { cancelled = true; clearInterval(timer); clearTimeout(initialDelay); };
  }, [user?.org, user?.name, fetchPartners, addCpToast]);

  /* PERF: a `currentTime` state was ticked here once a second and never read by
     anything — the header's live clock is HeaderClock, which owns its own tick.
     It re-rendered this whole page every second, and with it CP Enquiries and
     CP Chat, whose tables and threads are the most expensive trees on the
     route. Removed, matching /dashboard/receptionist. */

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (topbarRef.current && !topbarRef.current.contains(event.target as Node)) setActivePopup(null);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    const cleanupBackGuard = installLoggedOutBackGuard(() => router.replace("/"));
    const p = getStoredCrmUser();
    if (!p) { router.replace("/"); return cleanupBackGuard; }
    try {
      setUser({ ...p, name: p.name || "User", password: p.password || "********" });
      fetch(`/api/users/update-whatsapp?name=${encodeURIComponent(p.name)}`)
        .then(r => r.json())
        .then(data => { if (data.success) setUser((prev: any) => ({ ...prev, whatsapp_number: data.whatsapp_number || "" })); })
        .catch(() => { });
      const role = (p.role || "").toLowerCase().replace(/_/g, " ");
      if (role === "sourcing manager" || role === "admin") {
        fetchPartners();
      } else {
        router.replace("/dashboard");
      }
    } catch { router.replace("/"); }
    return cleanupBackGuard;
  }, [router, fetchPartners]);

  const handleLogout = () => { cleanupPushOnLogout().catch(() => {}); clearCrmSession(); router.replace("/"); };
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);

  // ── Stats ──
  const now = new Date();
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const parsed = partners.map(p => ({ ...p, _created: p.created_at ? new Date(p.created_at) : null }));
  const myPartners = parsed.length;
  const activeCps = parsed.filter(p => p.status === "active").length;
  const profileComplete = parsed.filter(p => p.office_address && p.gst_number && p.rera_registration_no && p.owner_contact_person).length;
  const myPartnersNeedingProfile = myPartners - profileComplete;
  const myLeads = parsed.reduce((n, p) => n + Number(p.lead_count || 0), 0);
  const myBookings = parsed.reduce((n, p) => n + Number(p.booking_count || 0), 0);
  const myTopPartners = [...parsed]
    .filter(p => Number(p.lead_count || 0) > 0)
    .sort((a, b) => Number(b.lead_count || 0) - Number(a.lead_count || 0))
    .slice(0, 5);
  const expiringCps = parsed.filter(p => {
    if (p.status !== "active") return false;
    const baseline = p.last_lead_at || p.assigned_sourcing_manager_at || p.created_at;
    if (!baseline) return false;
    const daysSince = Math.floor((Date.now() - new Date(baseline).getTime()) / 86_400_000);
    return daysSince >= cpExpiryDays - 10 && daysSince < cpExpiryDays;
  });

  // ── Theme Design Tokens ──
  const bgApp = isDark ? "bg-[#000000]" : "bg-[#F5F5F7]";
  const bgSidebar = isDark ? "bg-[#1C1C1E]/90 border-r border-[#38383A]" : "bg-[#F5F5F7]/90 border-r border-[#E5E5EA]";
  const bgCard = isDark ? "bg-[#1C1C1E] border border-[#38383A]" : "bg-white border border-[#E5E5EA] shadow-sm";
  const bgSubtle = isDark ? "bg-[#2C2C2E]" : "bg-[#F2F2F7]";
  const textPrimary = isDark ? "text-white" : "text-[#1D1D1F]";
  const textSecondary = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const textAccent = isDark ? "text-[#FF3797]" : "text-[#9E217B]";
  const bgAccent = isDark ? "bg-[#FF3797]" : "bg-[#9E217B]";

  const isChat = activeTab === "cp-chat";

  return (
    <div className={`flex flex-col md:flex-row h-[100dvh] font-sans overflow-hidden transition-colors duration-300 ${bgApp} ${textPrimary}`}>

      {/* ════════════════════════════════════════════════════
          SIDEBAR (DESKTOP)
      ════════════════════════════════════════════════════ */}
      <aside
        onMouseEnter={() => setSidebarExpanded(true)}
        onMouseLeave={() => setSidebarExpanded(false)}
        className={`hidden md:flex flex-col py-6 px-3 z-50 fixed left-0 top-0 h-full backdrop-blur-xl transition-all duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] ${bgSidebar}`}
        style={{ width: sidebarExpanded ? "260px" : "76px" }}
      >
        <div className="flex items-center px-2 mb-8 overflow-hidden h-10">
          <div className="flex-shrink-0 w-9 h-9 flex items-center justify-center">
            <img src="/assets/logobrowser_trans.png" alt="Logo" className="w-9 h-9 min-w-[36px] rounded-xl object-cover flex-shrink-0" />
          </div>
          <div className={`ml-3 flex flex-col whitespace-nowrap transition-opacity duration-300 ${sidebarExpanded ? 'opacity-100' : 'opacity-0'}`}>
            <span className="font-semibold text-[13px] tracking-tight leading-tight">Bhoomi CRM</span>
            <span className={`text-[10px] ${textSecondary}`}>Sourcing Manager</span>
            {sidebarOrgName && (
              <span
                className="text-[9.5px] font-semibold mt-0.5"
                style={{
                  color: "rgba(255,255,255,0.45)",
                  maxWidth: "130px",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  letterSpacing: "0.02em",
                }}
                title={sidebarOrgName}
              >
                {sidebarOrgName}
              </span>
            )}
          </div>
        </div>

        <nav className="flex flex-col gap-1.5 w-full flex-1">
          {NAV_ITEMS.map(({ id, icon: Icon, activeIcon: ActiveIcon, title }) => {
            const isActive = activeTab === id;
            return (
              <button
                key={id}
                onClick={() => setActiveTab(id)}
                className={`flex items-center gap-3 px-2.5 py-2.5 rounded-xl transition-colors duration-200 border border-transparent ${isActive
                  ? isDark ? "bg-[#2C2C2E] border-[#38383A]" : "bg-white border-[#E5E5EA] shadow-sm"
                  : `hover:${bgSubtle}`
                  }`}
                title={!sidebarExpanded ? title : undefined}
              >
                <div className={`flex-shrink-0 flex items-center justify-center w-6 h-6 ${isActive ? textAccent : textSecondary}`}>
                  {isActive ? <ActiveIcon size={18} /> : <Icon size={18} />}
                </div>
                <span className={`text-xs font-medium whitespace-nowrap transition-all duration-300 ${isActive ? textPrimary : textSecondary} ${sidebarExpanded ? 'opacity-100' : 'opacity-0'}`}>
                  {title}
                </span>
              </button>
            );
          })}
        </nav>

        {/* Settings pinned to bottom */}
        <div className="mt-auto">
          <button
            onClick={() => setActiveTab("settings")}
            className={`w-full flex items-center gap-3 px-2.5 py-2.5 rounded-xl transition-colors duration-200 border border-transparent ${activeTab === "settings"
              ? isDark ? "bg-[#2C2C2E] border-[#38383A]" : "bg-white border-[#E5E5EA] shadow-sm"
              : `hover:${bgSubtle}`
              }`}
            title={!sidebarExpanded ? "Settings" : undefined}
          >
            <div className={`flex-shrink-0 flex items-center justify-center w-6 h-6 ${activeTab === "settings" ? textAccent : textSecondary}`}>
              {activeTab === "settings" ? <IoSettings size={18} /> : <IoSettingsOutline size={18} />}
            </div>
            <span className={`text-xs font-medium whitespace-nowrap transition-all duration-300 ${activeTab === "settings" ? textPrimary : textSecondary} ${sidebarExpanded ? 'opacity-100' : 'opacity-0'}`}>
              Settings
            </span>
          </button>
        </div>
      </aside>

      {/* ── MOBILE NAV ── */}
      <div className={`md:hidden fixed bottom-0 left-0 right-0 z-[100] backdrop-blur-xl border-t flex items-start pt-2 pb-[calc(env(safe-area-inset-bottom)+8px)] justify-around ${bgSidebar}`}>
        {[...NAV_ITEMS, { id: "settings", icon: IoSettingsOutline, activeIcon: IoSettings, title: "Settings" }].map(({ id, icon: Icon, activeIcon: ActiveIcon, title }) => {
          const isActive = activeTab === id;
          return (
            <button key={id} onClick={() => setActiveTab(id)} className="flex-1 flex flex-col items-center justify-center gap-1 relative">
              <div className={`w-8 h-8 rounded-full flex items-center justify-center ${isActive ? (isDark ? "bg-[#2C2C2E]" : "bg-[#E5E5EA]") : "bg-transparent"}`}>
                {isActive ? <ActiveIcon size={18} className={textAccent} /> : <Icon size={18} className={textSecondary} />}
              </div>
              <span className={`text-[9px] font-medium ${isActive ? textAccent : textSecondary}`}>{title.replace("Channel ", "")}</span>
            </button>
          )
        })}
      </div>

      {/* ════════════════════════════════════════════════════
          MAIN CONTENT
      ════════════════════════════════════════════════════ */}
      <div className={`flex-1 flex flex-col overflow-hidden relative md:ml-[76px]`}>

        {/* ── HEADER BLOCK (Cleaned) ── */}
        <div className="fixed top-0 left-0 right-0 z-[110] md:relative md:z-40 w-full md:w-auto">
          <AppHeader
            isDark={isDark}
            context={NAV_ITEMS.find(n => n.id === activeTab)?.title || "Settings"}
            role={user?.role || "Sourcing Manager"}
            orgName={sidebarOrgName}
          >
            {/* Removed the redundant extra logo and fixed the duplicated wrapper div */}
            <div className="flex items-center gap-1.5 md:gap-2 relative" ref={topbarRef}>
              <HeaderClock isDark={isDark} />

              <HeaderControl
                isDark={isDark}
                onClick={toggleTheme}
                label={isDark ? "Switch to light mode" : "Switch to dark mode"}
              >
                {isDark ? <IoSunnyOutline size={16} /> : <IoMoonOutline size={16} />}
              </HeaderControl>

              <HeaderControl
                isDark={isDark}
                onClick={() => setActivePopup(activePopup === "profile" ? null : "profile")}
                label="Profile"
                className="overflow-hidden p-0"
              >
                <UserAvatar name={user?.name} fallback="U" alt="" />
              </HeaderControl>

              <AnimatePresence>
                {activePopup === "profile" && (
                  <motion.div
                    initial={{ opacity: 0, y: 10, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 10, scale: 0.98 }}
                    transition={{ duration: 0.2 }}
                    className={`absolute top-12 right-0 w-52 rounded-[1.25rem] shadow-2xl p-4 z-50 border ${isDark ? "bg-[#1C1C1E] border-white/10" : "bg-white border-black/10"}`}
                  >
                    <div className="mb-3">
                      <h3 className="font-semibold text-[13px] tracking-tight leading-tight">{user?.name || "User"}</h3>
                      <p className={`text-[10px] truncate mt-0.5 ${textSecondary}`}>{user?.email || "No email"}</p>
                    </div>

                    <hr className={`mb-3 border-0 border-t ${isDark ? "border-white/10" : "border-black/5"}`} />

                    <div className="space-y-3 mb-4 text-[11px]">
                      <div className="flex justify-between items-center">
                        <span className={textSecondary}>Role</span>
                        <span className={`font-medium px-2 py-0.5 rounded-md text-[9px] uppercase tracking-wider ${bgSubtle}`}>{user?.role}</span>
                      </div>
                    </div>

                    <button onClick={() => setShowLogoutConfirm(true)} className="w-full py-2 rounded-xl font-medium text-[11px] text-red-500 bg-red-50 dark:bg-red-500/10 transition-colors active:scale-95">
                      Log Out
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </AppHeader>
        </div>
        {/* ── END HEADER BLOCK ── */}

        <main className="flex-1 flex flex-col overflow-y-auto pt-[calc(56px+env(safe-area-inset-top))] md:pt-0 p-0 pb-[calc(env(safe-area-inset-bottom)+84px)] md:pb-0 custom-scrollbar relative w-full">

          {/* ════════════════════════════════════════════════════
              DASHBOARD
          ════════════════════════════════════════════════════ */}
          {activeTab === "overview" && (
            <div className="animate-fadeIn max-w-7xl mx-auto px-4 md:px-6 z-0">
              <div className="flex flex-col md:flex-row md:justify-between md:items-end gap-3 mb-6 mt-6">
                <div>
                  <h1 className="text-xl md:text-2xl font-semibold tracking-tight mb-1">
                    Good morning, {String(user?.name || "User").split(" ")[0]}
                  </h1>
                  <p className={`text-xs md:text-sm ${textSecondary}`}>Your Channel Partner activity overview.</p>
                </div>
                <div className="flex items-center gap-2">
                  {/* TODO: remove test button */}
                  <button
                    onClick={() => {
                      const id = `test-${Date.now()}`;
                      setCpToasts(prev => [...prev, {
                        id,
                        cpName: "Sagar (Happy Hector)",
                        oldSmName: "Rahul Sharma",
                        newSmName: user?.name || "You",
                        timestamp: Date.now(),
                      }]);
                    }}
                    className={`w-8 h-8 md:w-9 md:h-9 flex items-center justify-center rounded-full transition-colors text-[10px] font-bold ${bgSubtle}`}
                    title="Test notification"
                  >
                    🔔
                  </button>
                  <button onClick={fetchPartners} className={`w-8 h-8 md:w-9 md:h-9 flex items-center justify-center rounded-full transition-colors ${bgSubtle}`}>
                    <IoRefreshOutline size={16} />
                  </button>
                  <button
                    onClick={() => setQuickAddOpen(true)}
                    className={`text-xs md:text-sm font-medium flex items-center gap-1.5 px-3 py-1.5 md:px-4 md:py-2 rounded-full transition-all text-white ${bgAccent} hover:opacity-90`}
                  >
                    <IoAddOutline size={16} />
                    New CP Entry
                  </button>
                </div>
              </div>

              {/* Metric Cards */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 md:gap-4 mb-6">
                {[
                  { label: "Partners", value: myPartners, icon: IoPeopleOutline },
                  { label: "Leads", value: myLeads, icon: IoDocumentTextOutline },
                  { label: "Bookings", value: myBookings, icon: IoGridOutline },
                  { label: "Pending Setup", value: myPartnersNeedingProfile, icon: IoSettingsOutline },
                ].map((c) => (
                  <div key={c.label} onClick={() => setActiveTab("my-cps")} className={`rounded-2xl p-4 md:p-5 cursor-pointer hover:scale-[1.02] transition-transform ${bgCard}`}>
                    <div className={`flex items-center justify-between mb-3`}>
                      <c.icon size={18} className={textAccent} />
                    </div>
                    <p className={`text-xl md:text-2xl font-semibold tracking-tight ${textPrimary}`}>
                      {loadingStats ? "—" : c.value}
                    </p>
                    <p className={`text-[10px] md:text-xs font-medium mt-1 ${textSecondary}`}>{c.label}</p>
                  </div>
                ))}
              </div>

              {/* Expiring CPs danger banner */}
              {expiringCps.length > 0 && (
                <button
                  onClick={() => setActiveTab("my-cps")}
                  className="w-full mb-4 rounded-2xl px-5 py-3 text-left cursor-pointer transition-colors bg-red-500/10 border border-red-500/30 hover:bg-red-500/15"
                >
                  <p className="text-sm font-bold text-red-500">
                    {"\u26A0\uFE0F"} {expiringCps.length} CP{expiringCps.length > 1 ? "s" : ""} expiring soon
                  </p>
                  <p className={`text-xs mt-0.5 ${textSecondary}`}>
                    {expiringCps.map(c => c.name).join(", ")} — no leads generated. Tap to view.
                  </p>
                </button>
              )}

              {/* Detail Panels */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 md:gap-6">

                {/* Registry Health */}
                <div className={`rounded-2xl p-5 ${bgCard}`}>
                  <h3 className="text-xs md:text-sm font-semibold tracking-tight mb-3">Registry Health</h3>
                  <div className="space-y-0">
                    {[
                      { k: "Active partners", v: `${activeCps} / ${myPartners}` },
                      { k: "Full profile completed", v: `${profileComplete} / ${myPartners}` },
                      { k: "Added this month", v: parsed.filter(p => p._created && p._created >= monthStart).length },
                    ].map((r, idx, arr) => (
                      <div key={r.k} className={`flex items-center justify-between py-2.5 ${idx !== arr.length - 1 ? `border-b ${isDark ? 'border-[#38383A]' : 'border-[#E5E5EA]'}` : ''}`}>
                        <p className={`text-xs md:text-sm ${textSecondary}`}>{r.k}</p>
                        <p className={`text-xs md:text-sm font-medium ${textPrimary}`}>{loadingStats ? "—" : r.v}</p>
                      </div>
                    ))}
                  </div>

                  {!loadingStats && myPartnersNeedingProfile > 0 && (
                    <div className={`mt-5 rounded-xl p-3.5 text-[11px] md:text-xs leading-relaxed ${isDark ? "bg-[#2C2C2E]" : "bg-[#F5F5F7]"}`}>
                      <p className={textSecondary}>
                        <strong className={`font-medium ${textPrimary}`}>{myPartnersNeedingProfile} partners</strong> have incomplete profiles. Start a New Entry with their phone number to securely update their information.
                      </p>
                    </div>
                  )}
                </div>

                {/* Top Performers */}
                <div className={`rounded-2xl p-5 ${bgCard}`}>
                  <h3 className="text-xs md:text-sm font-semibold tracking-tight mb-3">Top Performing Partners</h3>
                  {loadingStats ? (
                    <p className={`text-xs ${textSecondary}`}>Loading...</p>
                  ) : myTopPartners.length === 0 ? (
                    <p className={`text-xs ${textSecondary}`}>No lead activity recorded yet.</p>
                  ) : (
                    <div className="space-y-0">
                      {myTopPartners.map((p, i, arr) => {
                        const share = myLeads > 0 ? (Number(p.lead_count || 0) / myLeads) * 100 : 0;
                        return (
                          <div key={p.id} onClick={() => setActiveTab("my-cps")} className={`group cursor-pointer py-2.5 ${i !== arr.length - 1 ? `border-b ${isDark ? 'border-[#38383A]' : 'border-[#E5E5EA]'}` : ''}`}>
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span className={`text-[10px] font-semibold w-2.5 ${textSecondary}`}>{i + 1}</span>
                                <div className="min-w-0">
                                  <p className="text-xs md:text-sm font-medium truncate">{p.name}</p>
                                  <p className={`text-[10px] md:text-xs truncate mt-0.5 ${textSecondary}`}>{p.company_name || "Independent"}</p>
                                </div>
                              </div>
                              <div className="flex items-center gap-2">
                                <span className="text-xs md:text-sm font-semibold">{p.lead_count} <span className={`text-[9px] md:text-[10px] font-normal ${textSecondary}`}>leads</span></span>
                                <IoChevronForward size={12} className={textSecondary} />
                              </div>
                            </div>
                            <div className={`h-1 rounded-full overflow-hidden mt-2.5 ${isDark ? "bg-[#38383A]" : "bg-[#E5E5EA]"}`}>
                              <div className={`h-full rounded-full transition-all ${bgAccent}`} style={{ width: `${share}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

              </div>
            </div>
          )}

          {/* ════════════════════════════════════════════════════
              MY CHANNEL PARTNERS
          ════════════════════════════════════════════════════ */}
          {activeTab === "my-cps" && (
            <div className="animate-fadeIn h-full flex flex-col">
              <AssignedChannelPartnersView
                isDark={isDark}
                t={NO_THEME_TOKENS}
                title="Channel Partners"
                subtitle="Your active network of channel partners"
                onNewEntry={() => setQuickAddOpen(true)}
                refreshKey={partnersVersion}
              />
            </div>
          )}

          {/* ════════════════════════════════════════════════════
              CP ENQUIRIES
          ════════════════════════════════════════════════════ */}
          {activeTab === "assigned-cps" && (
            <div className="animate-fadeIn h-full flex flex-col">
              <ChannelPartnerEnquiriesTable
                user={user}
                isDark={isDark}
                t={t}
                title="CP Linked with Leads"
                subtitle="Walk-in leads associated with your partners"
                showSerial
              />
            </div>
          )}

          {/* ════════════════════════════════════════════════════
              CP CHAT
          ════════════════════════════════════════════════════ */}
          {activeTab === "cp-chat" && (
            <div className="animate-fadeIn h-full flex flex-col">
              <CpChatPanel user={user} isDark={isDark} t={t} isAdmin={false} />
            </div>
          )}

          {activeTab === "my-salary" && (
            <SalaryTab isDark={isDark} />
          )}

          {activeTab === "my-attendance" && (
            <MyAttendanceNewUi isDark={isDark} />
          )}

          {/* ════════════════════════════════════════════════════
              SETTINGS
          ════════════════════════════════════════════════════ */}
          {activeTab === "settings" && (
            <NewSettingDesign user={user} setUser={setUser} isDark={isDark} />
          )}
        </main>
      </div>


      <ChannelPartnerFormModal
        isOpen={quickAddOpen}
        onClose={() => setQuickAddOpen(false)}
        onSaved={info => {
          fetchPartners();
          setPartnersVersion(v => v + 1);
        }}
        partner={null}
        user={user}
        isDark={isDark}
        t={NO_THEME_TOKENS}
        variant="office_visit"
      />

      <LogoutConfirmDialog
        open={showLogoutConfirm}
        isDark={isDark}
        onClose={() => setShowLogoutConfirm(false)}
        onConfirm={handleLogout}
      />
      <PushNotificationInit user={user} />
      <CpReassignmentToast notifications={cpToasts} onDismiss={dismissToast} isDark={isDark} />
    </div>
  );
}