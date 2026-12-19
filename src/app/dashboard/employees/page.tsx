//dashboard/employee/page.tsx
"use client";

import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import Head from "next/head";
import { Inter } from "next/font/google";
import InlineContactField from "@/components/InlineContactField";
import { contactFieldSave } from "@/lib/contactFieldSave";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActivityTracker } from "@/hooks/useActivityTracker";
import BhoomiAiPanel from "@/components/bhoomi-ai/BhoomiAiPanel";
import CreativeStudioPanel from "@/components/creative-studio/CreativeStudioPanel";
import dynamic from "next/dynamic";
import { BhoomiAiGlyph } from "@/components/bhoomi-ai/BhoomiAiIcon";
import { getAdminNavItems, getAdminNavGroups, filterNavByRole, type AdminNavEntry } from "@/lib/adminNavConfig";
// The canvas colour, imported rather than retyped, so the header and the
// workspace below it cannot drift to two slightly different darks.
// FiChevronDown and FiCheck removed (P0-4: transfer modal removed)
import { FiUser, FiHelpCircle, FiLogOut, FiChevronRight } from "react-icons/fi";
import { clearCrmSession, getStoredCrmUser, installLoggedOutBackGuard } from "@/lib/authSession";
import { cleanupPushOnLogout } from "@/lib/pushNotifications";
import { useOrgName } from "@/lib/hooks/useOrgName";
import { motion, AnimatePresence } from "framer-motion";
import LogoutConfirmDialog from "@/components/LogoutConfirmDialog";
import PushNotificationInit from "@/components/PushNotificationInit";
import {
    FaUserTie, FaListUl, FaPlus, FaThLarge, FaCog, FaBell, FaLock, FaIdCard,
    FaClipboardList, FaUsers, FaEyeSlash, FaTrash, FaUserEdit,
    FaSearch, FaChevronLeft, FaCheckCircle, FaTimes, FaPaperPlane,
    FaCalendarAlt, FaHeart, FaTimesCircle, FaAngleLeft, FaCommentAlt,
    FaMoneyBillWave, FaMapMarkerAlt, FaBullseye, FaSave, FaUniversity, FaBriefcase, FaChartPie,
    FaEye, FaSignal, FaUserClock, FaWhatsapp,
    FaFileInvoiceDollar, FaBoxes, FaHandshake,
    FaFilter, FaSortAlphaDown, FaSortAlphaUp
} from "react-icons/fa";
import SharedColumnFilterDropdown, { useColumnFilters, type FilterableColumn } from "@/components/ColumnFilterDropdown";
import NotificationsPanel from "@/components/NotificationsPanel";
import { isBusyTrackingBypassedForRole } from "@/lib/salesManagerAvailability";
import CrmUpdatesNotification from "@/components/CrmUpdatesNotification";
import { label } from "framer-motion/client";
import HeaderClock from "@/components/HeaderClock";
import AttendanceTimerWidget from "@/components/AttendanceTimerWidget";
import LoginTimerWidget from "@/components/LoginTimerWidget";
import AttendanceBadge from "@/components/AttendanceBadge";
import { useAttendance } from "@/components/AttendanceContext";
import AdminAssistantDock from "@/components/AdminAssistantDock";
import AdminSidebar from "@/components/admin/AdminSidebar";
import AdminMobileDrawer from "@/components/admin/AdminMobileDrawer";
import AppHeader from "@/components/AppHeader";
import { Menu } from "lucide-react";

const EmployeeHRConnect = dynamic(() => import("@/components/hr/EmployeeHRConnect"), { ssr: false });

type RoleType = { _id: string; name: string };
type EmployeeType = {
    _id: string; name: string; username: string;
    email: string; role: string; isActive: boolean; password?: string;
    organization_id?: string; sales_form_exception?: boolean;
};

/**
 * An employee HR removed through the hand-over flow (`users.deleted_at` set).
 * Read-only: GET /api/employees?view=past. `reason` and `deletedBy` come from
 * the `employee.removed` audit row and are null for rows removed another way.
 */
type PastEmployeeType = {
    _id: string; name: string; username?: string | null;
    email: string | null; role: string | null;
    deletedAt: string; reason: string | null; deletedBy: string | null;
};

/**
 * The one-time credential handed back by POST /api/employees.
 *
 * Held in component state only, for as long as the confirmation is on screen.
 * Never written to localStorage, sessionStorage, a cookie or a log — see the
 * note on the API route for why the plaintext exists at all and when it goes.
 */
type CreatedEmployee = {
    _id: string; name: string; email: string; role: string;
    organization_id?: string; password?: string;
};

// ─── Sun / Moon Icons ─────────────────────────────────────────────────────────
const SunIcon = () => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="5" />
        <line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" />
        <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
        <line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" />
        <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" /><line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
    </svg>
);
const MoonIcon = () => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
);

// ─── Theme Builder ─────────────────────────────────────────────────────────────
function buildTheme(isDark: boolean) {
    return {
        // ── page shell ──
        pageWrap: isDark ? "bg-[#0a0a0a] text-gray-200" : "text-[#1A1A1A]",
        pageStyle: isDark ? {} : { background: "linear-gradient(135deg,#fdf0f8 0%,#f8fafc 30%,#faf0fb 62%,#f8fafc 78%,#fce8f6 100%)" },
        mainBg: isDark ? "bg-[#0a0a0a]" : "bg-transparent",
        // ── header ──
        header: isDark ? "bg-[#111111]/80 backdrop-blur-md border-[#222]" : "bg-white border-[#9CA3AF]",
        headerTitle: isDark ? "text-white" : "text-[#1A1A1A]",
        headerBadge: isDark ? "bg-[#9E217B]/10 border-[#9E217B]/30 text-[#d946a8]" : "bg-[#9E217B]/10 border-[#9E217B]/30 text-[#9E217B]",
        // ── panels / sections ──
        panel: isDark
            ? "border"
            : "bg-white border",
        panelHead: isDark
            ? "border-b bg-[#0f0f0f]"
            : "border-b bg-[#F8FAFC]",
        inner: isDark ? "bg-[#1a1a1a]" : "bg-[#F8FAFC]",
        innerBorder: isDark ? "border-[#222]" : "border-indigo-200",
        innerBorderSt: isDark ? "border-[#333]" : "border-indigo-300",
        // ── text ──
        text: isDark ? "text-white" : "text-[#1A1A1A]",
        textMuted: isDark ? "text-gray-400" : "text-[#6B7280]",
        textFaint: isDark ? "text-gray-500" : "text-[#9CA3AF]",
        textLight: isDark ? "text-gray-300" : "text-[#374151]",
        textLight2: isDark ? "text-gray-600" : "text-[#9CA3AF]",
        accentText: isDark ? "text-[#d946a8]" : "text-[#9E217B]",
        // ── inputs & selects ──
        inp: isDark
            ? "w-full bg-[#1a1a1a] border border-[#333] rounded-lg px-4 py-2.5 text-sm text-white focus:border-[#9E217B] outline-none transition-colors placeholder:text-gray-600"
            : "w-full bg-white border border-indigo-300 rounded-lg px-4 py-2.5 text-sm text-[#1A1A1A] focus:border-[#9E217B] outline-none transition-colors placeholder:text-[#9CA3AF]",
        sel: isDark
            ? "w-full bg-[#1a1a1a] border border-[#333] rounded-lg px-4 py-2.5 text-sm text-gray-300 focus:border-[#9E217B] outline-none cursor-pointer transition-colors"
            : "w-full bg-white border border-indigo-300 rounded-lg px-4 py-2.5 text-sm text-[#374151] focus:border-[#9E217B] outline-none cursor-pointer transition-colors",
        smallSel: isDark
            ? "w-full bg-[#1a1a1a] border border-[#333] rounded-lg px-3 py-2 text-xs text-white outline-none focus:border-[#9E217B] cursor-pointer"
            : "w-full bg-white border border-indigo-300 rounded-lg px-3 py-2 text-xs text-[#1A1A1A] outline-none focus:border-[#9E217B] cursor-pointer",
        searchInp: isDark
            ? "w-full bg-[#1a1a1a] border border-[#333] rounded-lg pl-9 pr-4 py-2 text-sm text-white focus:border-[#9E217B] outline-none transition-colors"
            : "w-full bg-white border border-indigo-300 rounded-lg pl-9 pr-4 py-2 text-sm text-[#1A1A1A] focus:border-[#9E217B] outline-none transition-colors",
        // ── table ──
        tableHead: isDark ? "bg-[#1a1a1a]" : "bg-[#F1F5F9]",
        tableHeadText: isDark ? "text-gray-500" : "text-[#6B7280]",
        tableRow: isDark ? "hover:bg-[#151515]" : "hover:bg-[#F8FAFC]",
        tableDivide: isDark ? "divide-[#1a1a1a]" : "divide-[#E5E7EB]",
        tableBorderB: isDark ? "border-b border-[#222]" : "border-b border-indigo-200",
        tableHeadBdr: isDark ? "border-b border-[#222]" : "border-b border-indigo-200",
        // ── table inline edit ──
        editRow: isDark ? "bg-[#1a1a2e]" : "bg-indigo-50",
        editInp: isDark
            ? "w-full bg-[#0f0f0f] border border-[#9E217B]/50 rounded-lg px-2.5 py-1.5 text-sm text-white outline-none"
            : "w-full bg-white border border-[#9E217B]/50 rounded-lg px-2.5 py-1.5 text-sm text-[#1A1A1A] outline-none",
        editSel: isDark
            ? "w-full bg-[#0f0f0f] border border-[#9E217B]/50 rounded-lg px-2.5 py-1.5 text-sm text-[#d946a8] outline-none cursor-pointer"
            : "w-full bg-white border border-[#9E217B]/50 rounded-lg px-2.5 py-1.5 text-sm text-[#9E217B] outline-none cursor-pointer",
        adminRow: isDark ? "bg-[#9E217B]/5" : "bg-pink-50/30",
        // ── profile dropdown ──
        dropdown: isDark ? "bg-[#1a1a1a] border-[#2a2a2a]" : "bg-white border-indigo-200",
        dropdownInner: isDark ? "bg-[#121212] border-[#2a2a2a]" : "bg-white border-indigo-200",
        profileRole: isDark ? "text-[#d946a8] bg-[#9E217B]/10 border-[#9E217B]/30" : "text-[#9E217B] bg-[#9E217B]/10 border-[#9E217B]/30",
        profileLogout: isDark ? "bg-[#3B1F1F] text-[#F28B82] hover:bg-red-900/40 border border-red-900/30" : "bg-[#9E217B]/10 text-[#9E217B] hover:bg-[#9E217B] hover:text-white border border-[#9E217B]/30",
        // ── toggle button ──
        toggleBtn: isDark ? "bg-[#1C1C2A] border-[#2A2A38] text-yellow-300" : "bg-white border-indigo-200 text-[#9E217B]",
        // ── misc ──
        dividerBar: "bg-[#9E217B]",
        scroll: isDark ? "custom-scrollbar" : "custom-scrollbar-light",
        pillBorder: isDark ? "border-[#333]" : "border-indigo-200",
        pillBg: isDark ? "bg-[#222]" : "bg-[#F1F5F9]",
    };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
const formatDate = (ds?: string) => {
    if (!ds) return "—";
    try { return new Date(ds).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); }
    catch { return ds; }
};
const maskPhone = (p?: string) => {
    if (!p) return "N/A";
    const c = String(p).replace(/\D/g, "");
    return c.length <= 5 ? c : `${c.slice(0, 2)}*****${c.slice(-3)}`;
};

// ─── ADMIN EMAIL CONSTANT ─────────────────────────────────────────────────────
const ADMIN_EMAIL = "admin@bhoomi.com";

// ============================================================================
// MAIN PAGE
// ============================================================================
// ============================================================================
// MAIN PAGE
// ============================================================================
// ============================================================================
// MAIN PAGE
// ============================================================================
export default function EmployeesPage() {
    const router = useRouter();
    const { isMarkedPresent, timeIn } = useAttendance();
    useActivityTracker();

    const [isDark, setIsDark] = useState(() => {
        try {
            return localStorage.getItem("crm_theme") === "dark";
        } catch {
            return false;
        }
    });
    const t = useMemo(() => buildTheme(isDark), [isDark]);

    const [activeSection, setActiveSection] = useState<"employees" | "ai" | "notifications" | "creative_studio" | "hr_connect">("employees");
    const [isSidebarHovered, setIsSidebarHovered] = useState(false);
    const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
    // Org name for the sidebar header — fetched once, null while loading.
    const { name: empPageOrgName, loading: empPageOrgLoading } = useOrgName();
    const sidebarOrgName = empPageOrgLoading ? null : empPageOrgName;
    const [user, setUser] = useState<any>(null);
    const [isProfileOpen, setIsProfileOpen] = useState(false);
    const [showPassword, setShowPassword] = useState(false);
    const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);

    // ── Employee state ──
    const [empName, setEmpName] = useState("");
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [role, setRole] = useState("");
    const [dbRoles, setDbRoles] = useState<RoleType[]>([]);
    const [employees, setEmployees] = useState<EmployeeType[]>([]);
    // null = not loaded / not permitted (the section is then hidden entirely).
    const [pastEmployees, setPastEmployees] = useState<PastEmployeeType[] | null>(null);
    const [showPastEmployees, setShowPastEmployees] = useState(false);
    const [newRoleInput, setNewRoleInput] = useState("");
    // In-memory only, and only until the Admin dismisses the confirmation.
    const [justCreated, setJustCreated] = useState<CreatedEmployee | null>(null);
    const [revealedPasswords, setRevealedPasswords] = useState<Record<string, boolean>>({});
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editForm, setEditForm] = useState<Partial<EmployeeType>>({});
    const [editSaving, setEditSaving] = useState(false);
    const [editError, setEditError] = useState("");

    // ── Change Password (OTP-gated) ──
    const [changePwEmp, setChangePwEmp] = useState<EmployeeType | null>(null);
    const [cpStep, setCpStep] = useState<"request" | "confirm">("request");
    const [cpOtp, setCpOtp] = useState("");
    const [cpNewPwd, setCpNewPwd] = useState("");
    const [cpConfPwd, setCpConfPwd] = useState("");
    const [cpError, setCpError] = useState("");
    const [cpLoading, setCpLoading] = useState(false);
    const [selectedManageUserId, setSelectedManageUserId] = useState("");

    // Delete-employee confirmation modal state
    const [deleteConfirm, setDeleteConfirm] = useState<{ userId: string; userName: string } | null>(null);
    const [deleteLoading, setDeleteLoading] = useState(false);
    const topbarRef = useRef<HTMLDivElement>(null);
    // 👇 1. CLEAN NOTIFICATION STATES 👇
    const [isNotifOpen, setIsNotifOpen] = useState(false);
    type CrmNotif = { id: string; line1: string; line2: string; type: "lead" | "visit" };
    const [notifQueue, setNotifQueue] = useState<CrmNotif[]>([]);
    const [activeNotif, setActiveNotif] = useState<CrmNotif | null>(null);
    const [notifCount, setNotifCount] = useState(0);
    const [notificationHistory, setNotificationHistory] = useState<(CrmNotif & { rawDate: number })[]>([]);
    const [dismissedNotifIds, setDismissedNotifIds] = useState<Set<string>>(new Set());

    // ── Password Validation Helpers ──
    const validatePassword = (pwd: string) => {
        return {
            length: pwd.length >= 8,
            upper: /[A-Z]/.test(pwd),
            lower: /[a-z]/.test(pwd),
            number: /\d/.test(pwd),
            special: /[@$!%*?&]/.test(pwd),
        };
    };

    const passwordRules = validatePassword(password);
    const isPasswordValid =
        passwordRules.length &&
        passwordRules.upper &&
        passwordRules.lower &&
        passwordRules.number &&
        passwordRules.special;


    const [salesManagers, setSalesManagers] = useState<any[]>([]);
    const [siteHeads, setSiteHeads] = useState<any[]>([]);

    // navSearch removed — now handled internally by AdminSidebar
    const [isFetchingManagers, setIsFetchingManagers] = useState(true);
    const [toastMsg, setToastMsg] = useState<string | null>(null);

    // ── Column filter / sort — Employees table ──
    const {
        colFilters: empColFilters, colSort: empColSort, openFilterCol: empOpenFilterCol,
        setOpenFilterCol: setEmpOpenFilterCol, applyFilter: empApplyFilter, applySort: empApplySort,
        filterRows: empFilterRows, sortRows: empSortRows,
    } = useColumnFilters();

    const empColumns: FilterableColumn[] = [
        { key: "name", label: "Name" },
        { key: "email", label: "Email" },
        { key: "role", label: "Assigned Role" },
        { key: "status", label: "Status" },
    ];

    const getEmpDisplayValue = (row: EmployeeType, colKey: string): string => {
        switch (colKey) {
            case "name": return row.name ?? "";
            case "email": return row.email ?? "";
            case "role": return getRoleDisplayName(row.role?.replace("_", " ") ?? "");
            case "status": return row.isActive ? "Active" : "Inactive";
            default: return "";
        }
    };

    const allowedRoles = [
        "Admin",
        "Sales Manager",
        "Site Head",
        "Receptionist",
        "Sourcing Manager",
        "Human Resources"
    ];

    /** Display-name overrides: DB role name → what the user sees in dropdowns */
    const roleDisplayNames: Record<string, string> = {
        "Receptionist": "FrontDesk",
    };
    const getRoleDisplayName = (dbName: string) => roleDisplayNames[dbName] ?? dbName;

    // Transfer Leads state removed (P0-4: bulk transfer endpoint retired).
    const combinedAssignees = useMemo(() => {
        return [...salesManagers, ...siteHeads];
    }, [salesManagers, siteHeads]);

    const showToast = (msg: string) => { setToastMsg(msg); setTimeout(() => setToastMsg(null), 4000); };

    // ── Auth ──
    useEffect(() => {
        const cleanupBackGuard = installLoggedOutBackGuard(() => router.replace("/"));
        const parsed = getStoredCrmUser();
        if (!parsed) {
            router.replace("/");
            return cleanupBackGuard;
        }
        setUser(parsed);

        // Every section this page can be linked into must be listed here. The
        // "notifications" branch was missing, so the Settings rail's existing
        // "/dashboard/employees?tab=notifications" link — and now the Admin
        // dashboard's — silently landed on the default Add Employee section.
        const params = new URLSearchParams(window.location.search);
        const tab = params.get("tab");
        if (tab === "ai") setActiveSection("ai");
        else if (tab === "notifications") setActiveSection("notifications");
        else if (tab === "creative_studio") setActiveSection("creative_studio");
        else if (tab === "hr_connect") setActiveSection("hr_connect");

        const userRole = parsed.role?.toLowerCase() || "";
        if (userRole === "admin" || userRole === "site head" || userRole === "site_head") {
            setIsAuthorized(true);
            fetchRoles();
            fetchEmployees();
        } else {
            setIsAuthorized(false);
        }
        return cleanupBackGuard;
    }, [router]);

    useEffect(() => {
        setIsFetchingManagers(true);
        Promise.all([
            fetch("/api/users/sales-manager"),
            fetch("/api/users/site-head")
        ]).then(async ([resSM, resSH]) => {
            if (resSM.ok) {
                const j = await resSM.json();
                setSalesManagers(j.data || j || []);
            }
            if (resSH.ok) {
                const j = await resSH.json();
                setSiteHeads(j.data || j || []);
            }
        }).catch(() => { })
            .finally(() => setIsFetchingManagers(false));
    }, []);

    // 👇 2. UPDATED QUEUE & HISTORY POPULATOR (Safe SSR + Formatted Names + Follow-ups attached) 👇
    useEffect(() => {
        const checkNotifs = async () => {
            try {
                let storedIds: string[] = [];
                try {
                    const item = localStorage.getItem("crm_shown_notif_ids");
                    storedIds = item ? JSON.parse(item) : [];
                    if (!Array.isArray(storedIds)) storedIds = [];
                } catch (e) {
                    storedIds = [];
                }
                const seenSet = new Set(storedIds);

                // Fetch BOTH leads and followups so we know the exact site visit dates
                const [leadsRes, fupsRes] = await Promise.all([
                    fetch("/api/walkin_enquiries"),
                    fetch("/api/followups")
                ]);
                if (!leadsRes.ok || !fupsRes.ok) return;

                const leadsJson = await leadsRes.json();
                const fupsJson = await fupsRes.json();
                const leads: any[] = Array.isArray(leadsJson.data) ? leadsJson.data : [];
                const fups: any[] = Array.isArray(fupsJson.data) ? fupsJson.data : [];

                const fresh: CrmNotif[] = [];
                const history: (CrmNotif & { rawDate: number })[] = [];
                const today = new Date();
                today.setHours(0, 0, 0, 0);

                /* Index the site-visit follow-ups by lead once, before the loop below.
                   The loop used to run `fups.filter(...)` per lead, which is
                   O(leads × follow-ups) on the main thread every 10 seconds. Filtering
                   for the site-visit rows first shrinks the set considerably, since only
                   a small minority of follow-ups carry a visit date. Same output, one
                   pass instead of one pass per lead. */
                const visitFupsByLead = new Map<string, any[]>();
                for (const f of fups) {
                    if (!f.siteVisitDate?.trim()) continue;
                    const key = String(f.leadId);
                    let bucket = visitFupsByLead.get(key);
                    if (!bucket) { bucket = []; visitFupsByLead.set(key, bucket); }
                    bucket.push(f);
                }

                // Helper to get exact Name and Role
                const getCreatorInfo = (lead: any) => {
                    const assigneeName = lead.assigned_to || lead.assigned_receptionist || "Unassigned";
                    let role = "Sales Manager";
                    if (siteHeads.some((sh: any) => sh.name === assigneeName)) {
                        role = "Site Head";
                    } else if (lead.assigned_receptionist && (!lead.assigned_to || lead.assigned_to === "Unassigned" || lead.assigned_to === "unknown")) {
                        role = "Receptionist";
                    }
                    return { name: assigneeName, role };
                };

                leads.forEach((lead: any) => {
                    const creatorInfo = getCreatorInfo(lead);
                    const formattedId = String(lead.id).padStart(3, '0');

                    // 1. Leads (1 Day Expiry)
                    const createdDate = new Date(lead.created_at || 0);
                    createdDate.setHours(0, 0, 0, 0);
                    const createdDiffDays = (today.getTime() - createdDate.getTime()) / (1000 * 60 * 60 * 24);

                    if (createdDiffDays <= 1) { // Today or Yesterday
                        const leadNotif = {
                            id: `lead_${lead.id}`,
                            line1: `New Lead · ${formattedId} - ${lead.name}`,
                            line2: `${creatorInfo.name} (${creatorInfo.role})`,
                            type: "lead" as const
                        };

                        history.push({ ...leadNotif, id: `hist_lead_${lead.id}`, rawDate: new Date(lead.created_at || 0).getTime() });

                        if (!seenSet.has(leadNotif.id)) {
                            fresh.push(leadNotif);
                            seenSet.add(leadNotif.id);
                        }
                    }

                    // 2. Site Visits (Visible up to 3 days before, expires 2 days after)
                    // Find the latest site visit date from follow-ups OR fallback to column
                    const leadFups = visitFupsByLead.get(String(lead.id));
                    const vDate = leadFups && leadFups.length > 0 ? leadFups[leadFups.length - 1].siteVisitDate : lead.site_visit_date;

                    if (vDate) {
                        const visitDateObj = new Date(vDate);
                        visitDateObj.setHours(0, 0, 0, 0);
                        const diffDays = (visitDateObj.getTime() - today.getTime()) / (1000 * 60 * 60 * 24);

                        if (diffDays >= -3 && diffDays <= 2) {
                            const visitDate = new Date(vDate).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });

                            const visitNotif = {
                                id: `visit_${lead.id}_${vDate}`,
                                line1: `Site Visit · ${visitDate}`,
                                line2: `${creatorInfo.name} (${creatorInfo.role}) - ${lead.name}`,
                                type: "visit" as const
                            };

                            history.push({ ...visitNotif, id: `hist_visit_${lead.id}_${vDate}`, rawDate: new Date(vDate).getTime() });

                            if (!seenSet.has(visitNotif.id)) {
                                fresh.push(visitNotif);
                                seenSet.add(visitNotif.id);
                            }
                        }
                    }
                });

                setNotificationHistory(history.sort((a, b) => b.rawDate - a.rawDate).slice(0, 20));

                if (fresh.length > 0) {
                    setNotifQueue(prev => [...prev, ...fresh]);
                    setNotifCount(c => c + fresh.length);
                    try {
                        localStorage.setItem("crm_shown_notif_ids", JSON.stringify(Array.from(seenSet)));
                    } catch (e) { }
                }
            } catch { }
        };

        checkNotifs();
        /* Was every 10 seconds with no guards: it pulls every lead AND every
           follow-up in the organization to work out which site visits are due, and
           did so six times a minute in a background tab nobody was looking at.
           Visit dates change on the order of days, not seconds, so a minute is
           ample; returning to the tab refreshes immediately. */
        const interval = setInterval(() => {
            if (typeof document !== "undefined" && document.hidden) return;
            checkNotifs();
        }, 60000);
        const onVisible = () => { if (!document.hidden) checkNotifs(); };
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            clearInterval(interval);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [siteHeads]);

    // 👇 3. TRIGGER POPUP LOGIC (Exactly 2 Seconds, Duplicates Removed) 👇
    useEffect(() => {
        if (activeNotif || notifQueue.length === 0) return;
        const nextNotif = notifQueue[0];
        setActiveNotif(nextNotif);
        setNotifQueue(prev => prev.slice(1));
    }, [notifQueue, activeNotif]);

    useEffect(() => {
        if (!activeNotif) return;
        const t = setTimeout(() => setActiveNotif(null), 2000);
        return () => clearTimeout(t);
    }, [activeNotif]);

    const handleLogout = () => { cleanupPushOnLogout().catch(() => { }); clearCrmSession(); router.replace("/"); };
    const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
    // ── Employee API ──
    // ✅ Add error feedback to fetchRoles
    const fetchRoles = async () => {
        try {
            const r = await fetch("/api/roles");
            if (r.ok) setDbRoles(await r.json());
            else console.error("Failed to fetch roles:", r.status);
        } catch (err) {
            console.error("fetchRoles network error:", err);
        }
    };
    const fetchPastEmployees = async () => {
        try {
            const r = await fetch("/api/employees?view=past");
            if (!r.ok) return;
            const data = await r.json();
            if (Array.isArray(data)) setPastEmployees(data);
        } catch { }
    };
    const fetchEmployees = async () => {
        // The current list and the past list are refreshed together so the
        // "Past employees" count never lags behind a change to the main table.
        fetchPastEmployees();
        try { const r = await fetch("/api/employees"); if (r.ok) setEmployees(await r.json()); } catch { }
    };

    const handleAddNewRole = async () => {
        if (!newRoleInput.trim()) return;
        const r = await fetch("/api/roles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: newRoleInput }) });
        if (r.ok) { setNewRoleInput(""); fetchRoles(); }
        else { const d = await r.json(); alert(`Error: ${d.message}`); }
    };

    // ✅ Fixed — with try-catch + detailed error feedback
    const handleAddEmployee = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!isPasswordValid) {
            alert("Password does not meet security requirements");
            return;
        }
        try {
            const r = await fetch("/api/employees", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name: empName,
                    username: empName.toLowerCase().replace(/\s+/g, "."),
                    email,
                    password,
                    role,
                }),
            });
            const d = await r.json();
            if (r.ok) {
                // Shown once, in memory, so the Admin can pass the credential on. Cleared
                // by dismissing the notice; nothing persists it.
                setJustCreated(d?.employee ?? null);
                setEmpName(""); setEmail(""); setPassword(""); setRole("");
                fetchEmployees();
            } else {
                alert(`Error: ${d.message || "Unknown error from server"}`);
            }
        } catch (err: any) {
            alert(`Network/Server Error: ${err.message}`);
            console.error("Add employee error:", err);
        }
    };

    const handleToggleStatus = async (userId: string, currentStatus: boolean) => {
        const r = await fetch("/api/employees", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId, isActive: !currentStatus }) });
        if (r.ok) fetchEmployees();
    };

    const handleDeleteEmployee = (userId: string, userName: string) => {
        setDeleteConfirm({ userId, userName });
    };
    const confirmDeleteEmployee = async () => {
        if (!deleteConfirm) return;
        setDeleteLoading(true);
        try {
            const r = await fetch("/api/employees", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: deleteConfirm.userId }) });
            if (r.ok) { if (selectedManageUserId === deleteConfirm.userId) setSelectedManageUserId(""); fetchEmployees(); setDeleteConfirm(null); }
            else { const d = await r.json(); alert(`Error: ${d.message}`); }
        } finally { setDeleteLoading(false); }
    };

    const handleEditStart = (emp: EmployeeType) => { setEditingId(emp._id); setEditError(""); setEditForm({ name: emp.name, email: emp.email, role: emp.role }); };
    const handleEditCancel = () => { setEditingId(null); setEditForm({}); setEditError(""); };
    const handleEditSave = async (userId: string) => {
        setEditSaving(true); setEditError("");
        try {
            const r = await fetch("/api/employees", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId, editData: editForm }) });
            const d = await r.json();
            if (r.ok) { setEditingId(null); setEditForm({}); fetchEmployees(); }
            else setEditError(d.message || "Failed.");
        } catch { setEditError("Something went wrong."); }
        finally { setEditSaving(false); }
    };

    // ── Change Password handlers ──
    const openChangePwModal = (emp: EmployeeType) => {
        setChangePwEmp(emp);
        setCpStep("request"); setCpOtp(""); setCpNewPwd(""); setCpConfPwd(""); setCpError("");
    };
    const closeChangePwModal = () => {
        setChangePwEmp(null);
        setCpStep("request"); setCpOtp(""); setCpNewPwd(""); setCpConfPwd(""); setCpError("");
    };
    const handleCpRequestOtp = async () => {
        if (!changePwEmp) return;
        setCpLoading(true); setCpError("");
        try {
            const r = await fetch("/api/admin/password-change/request-otp", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ targetUserId: Number(changePwEmp._id) }),
            });
            const d = await r.json();
            if (r.ok) setCpStep("confirm");
            else setCpError(d.message || "Failed to send verification code.");
        } catch { setCpError("Network error. Please try again."); }
        finally { setCpLoading(false); }
    };
    const handleCpConfirm = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!changePwEmp) return;
        const rules = validatePassword(cpNewPwd);
        if (!(rules.length && rules.upper && rules.lower && rules.number && rules.special)) {
            setCpError("Password does not meet requirements."); return;
        }
        if (cpNewPwd !== cpConfPwd) { setCpError("Passwords do not match."); return; }
        setCpLoading(true); setCpError("");
        try {
            const r = await fetch("/api/admin/password-change/confirm", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ targetUserId: Number(changePwEmp._id), otp: cpOtp, newPassword: cpNewPwd }),
            });
            const d = await r.json();
            if (r.ok) {
                showToast(`Password changed for ${changePwEmp.name}`);
                closeChangePwModal();
            } else {
                setCpError(d.message || "Failed to change password.");
            }
        } catch { setCpError("Network error. Please try again."); }
        finally { setCpLoading(false); }
    };

    // handleTransferLeads removed (P0-4: bulk transfer endpoint retired).


    /* ── Bhoomi AI header state ─────────────────────────────────────────────
       True only while the AI tab is open. It darkens the header so the bar meets
       the AI canvas instead of ending in a white edge above it, and hides the
       theme toggle. Nothing else in this file reads it, and it is false for
       Add Employee and WhatsApp Alerts — those keep the white CRM
       header unchanged. The rail is deliberately not included: it is already the
       CRM's dark navy in both states. */

    // ── Unified sidebar: shared config consumed by both admin pages ──
    const empUserRole = (user?.role || "").toLowerCase();
    const empIsAdmin = empUserRole === "admin";
    const empIsSiteHead = empUserRole === "site_head" || empUserRole === "site head";
    const menuItems = filterNavByRole(getAdminNavItems(), {
        isAdmin: empIsAdmin, isSiteHead: empIsSiteHead, userRole: empUserRole,
    });
    const menuGroups = getAdminNavGroups();

    if (isAuthorized === null) return <div className="min-h-screen bg-[#0a0a0a]" />;
    const selectedManageUser = employees.find(e => e._id === selectedManageUserId);

    return (
        <div
            className={`flex h-screen font-sans overflow-hidden relative transition-colors duration-300 ${t.pageWrap}`}
            style={t.pageStyle}
        >
            {/* Desktop rail only — mobile drawer is handled by AdminMobileDrawer */}
            <AdminSidebar
                items={menuItems}
                activeId={activeSection}
                groups={menuGroups}
                isHovered={isSidebarHovered}
                onHoverChange={setIsSidebarHovered}
                onSelect={(item: any) => {
                    const nav = item as AdminNavEntry;
                    if (nav.owner === "employees" || nav.owner === "local") {
                        setActiveSection((nav.section || nav.id) as typeof activeSection);
                    } else if (nav.owner === "settings") {
                        router.push(nav.href || "/dashboard/settings");
                    } else {
                        localStorage.setItem("return_tab", nav.id);
                        router.push("/dashboard");
                    }
                }}
                orgName={sidebarOrgName}
            />

            {/* Mobile drawer — slides from right, matches Sales Manager MobileNavDrawer */}
            <AdminMobileDrawer
                open={isMobileSidebarOpen}
                onClose={() => setIsMobileSidebarOpen(false)}
                activeId={activeSection}
                onSelect={(item: any) => {
                    const nav = item as AdminNavEntry;
                    if (nav.owner === "employees" || nav.owner === "local") {
                        setActiveSection((nav.section || nav.id) as typeof activeSection);
                    } else if (nav.owner === "settings") {
                        router.push(nav.href || "/dashboard/settings");
                    } else {
                        localStorage.setItem("return_tab", nav.id);
                        router.push("/dashboard");
                    }
                    setIsMobileSidebarOpen(false);
                }}
                isDark={isDark}
                orgName={sidebarOrgName}
                userName={user?.name}
                userRole={user?.role}
                onToggleTheme={() => {
                    const next = !isDark;
                    setIsDark(next);
                    try { localStorage.setItem("crm_theme", next ? "dark" : "light"); } catch { }
                }}
                isMarkedPresent={isMarkedPresent}
                timeIn={timeIn}
                onLogout={handleLogout}
                menuItems={menuItems}
                groups={menuGroups}
            />


            {/* ── MAIN ── */}
            <div className={`flex-1 flex flex-col pl-0 md:pl-[72px] h-screen overflow-hidden transition-colors duration-300 ${t.mainBg}`}>

                <AppHeader
                    isDark={isDark}
                    context={activeSection === "ai" ? "Bhoomi AI"
                        : activeSection === "notifications" ? "WhatsApp Alerts"
                            : activeSection === "creative_studio" ? "AI Creative Studio"
                                : activeSection === "hr_connect" ? "HR Connect"
                                    : "Add Employee"}
                    role="Admin Root"
                    orgName={sidebarOrgName}
                >
                    <div className="flex items-center gap-4 flex-shrink-0 relative z-[50]" ref={topbarRef}>
                        {/* Desktop-only controls: hidden on mobile */}
                        <div className="hidden md:flex items-center gap-4">
                            <HeaderClock isDark={isDark} />
                            <div
                                className={`w-5 h-5 flex items-center justify-center cursor-pointer ${isDark ? "text-gray-400" : "text-[#6B7280]"} hover:text-[#9E217B] transition-colors`}
                                onClick={() => {
                                    const next = !isDark;
                                    setIsDark(next);
                                    try { localStorage.setItem("crm_theme", next ? "dark" : "light"); } catch { }
                                }} role="button" aria-label="Toggle theme">
                                {isDark ? <SunIcon /> : <MoonIcon />}
                            </div>
                        </div>

                        {/* Attendance: visible on all screen sizes */}
                        <AttendanceBadge
                            timeIn={timeIn}
                            isMarkedPresent={isMarkedPresent}
                            onLogout={handleLogout} />

                        {/* CRM System Updates */}
                        <CrmUpdatesNotification user={user} theme={t} isDark={isDark} />

                        <div className="relative">
                            <div className="relative cursor-pointer" onClick={() => { setIsNotifOpen(!isNotifOpen); setIsProfileOpen(false); setNotifCount(0); }}>
                                <FaBell
                                    className={`${t.textMuted} hover:text-[#9E217B] transition-colors w-5 h-5`}
                                />
                                {notifCount > 0 && (
                                    <span className="absolute -top-1.5 -right-1.5 w-4 h-4 bg-[#9E217B] rounded-full text-[9px] font-black text-white flex items-center justify-center">
                                        {notifCount > 9 ? "9+" : notifCount}
                                    </span>
                                )}
                            </div>

                            {isNotifOpen && (
                                <div className={`fixed right-4 top-14 md:absolute md:top-12 md:right-0 w-[320px] max-w-[calc(100vw-2rem)] border rounded-xl shadow-2xl flex flex-col z-50 animate-fadeIn ${t.dropdown}`}>
                                    <div className={`p-4 border-b flex justify-between items-center ${t.innerBorder}`}>
                                        <h3 className={`font-bold text-sm flex items-center gap-2 ${t.text}`}>
                                            <FaBell className="text-[#9E217B]" /> Recent Notifications
                                        </h3>
                                        <button onClick={() => setIsNotifOpen(false)} className={`${t.textMuted} hover:text-red-500`}><FaTimes className="text-xs" /></button>
                                    </div>
                                    <div className={`max-h-[360px] overflow-y-auto ${t.scroll}`}>
                                        {notificationHistory.filter(n => !dismissedNotifIds.has(n.id)).length === 0 ? (
                                            <p className={`p-6 text-center text-xs ${t.textMuted}`}>No notifications yet.</p>
                                        ) : (
                                            notificationHistory.filter(n => !dismissedNotifIds.has(n.id)).map((n) => (
                                                <div key={n.id} className={`p-4 border-b last:border-b-0 transition-colors flex items-start gap-3 relative group ${isDark ? "hover:bg-white/5 border-[#333]" : "hover:bg-black/5 border-[#E5E7EB]"}`}>
                                                    <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 text-white ${n.type === "visit" ? "bg-orange-500" : "bg-[#25D366]"}`}>
                                                        {n.type === "visit" ? <FaCalendarAlt className="text-[12px]" /> : <FaBriefcase className="text-[12px]" />}
                                                    </div>
                                                    <div>
                                                        <p className={`text-xs font-bold ${t.text}`}>{n.line1}</p>
                                                        <p className={`text-[10px] mt-1 ${t.textMuted}`}>{n.line2}</p>
                                                    </div>
                                                    <button
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setDismissedNotifIds(prev => new Set([...prev, n.id]));
                                                        }}
                                                        className={`absolute right-3 top-3 p-1.5 rounded-md opacity-0 group-hover:opacity-100 transition-all ${t.textMuted} hover:bg-red-500/10 hover:text-red-500 cursor-pointer`}
                                                        title="Delete Notification"
                                                    >
                                                        <FaTimes className="text-[10px]" />
                                                    </button>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>

                        <div className="relative hidden md:block">
                            <div
                                onClick={() => { setIsProfileOpen(!isProfileOpen); setIsNotifOpen(false); }}
                                className={`w-9 h-9 rounded-full flex items-center justify-center font-bold text-sm cursor-pointer shadow-sm hover:opacity-80 transition-opacity border ${isDark ? "border-[#9E217B]/40 text-[#d946a8] bg-[#9E217B]/15" : "border-[#9E217B]/40 text-[#9E217B] bg-[#9E217B]/10"
                                    }`}
                            >
                                {String(user?.name || "A").charAt(0).toUpperCase()}
                            </div>

                            <AnimatePresence>
                                {isProfileOpen && (
                                    <motion.div
                                        initial={{ opacity: 0, y: 8, scale: 0.98 }}
                                        animate={{ opacity: 1, y: 0, scale: 1 }}
                                        exit={{ opacity: 0, y: 8, scale: 0.98 }}
                                        transition={{ duration: 0.18, ease: "easeOut" }}
                                        className={`absolute top-12 right-0 w-[250px] rounded-[20px] p-4 z-[200] border shadow-2xl ${isDark ? "bg-[#1C1C1E]/95 border-white/10" : "bg-white/95 border-black/5"
                                            }`}
                                        style={{ backdropFilter: "blur(24px) saturate(180%)" }}
                                    >
                                        {/* ── HEADER: Avatar & Info ── */}
                                        <div className="flex items-center gap-3 mb-3">
                                            {/* Scaled-down 40px Apple-style Circular Avatar */}
                                            <div
                                                className={`w-10 h-10 rounded-full flex items-center justify-center text-[17px] font-semibold flex-shrink-0 ${isDark ? "bg-[#9E217B]/20 text-[#d946a8]" : "bg-purple-100 text-purple-900"
                                                    }`}
                                            >
                                                {(user?.name || "Admin").charAt(0).toUpperCase()}
                                            </div>

                                            <div className="flex flex-col overflow-hidden">
                                                {/* 14px is the Apple standard for Callout/Menu Primary text */}
                                                <p className={`font-semibold text-[14px] tracking-tight truncate leading-tight ${t.text}`}>
                                                    {user?.name || "Admin"}
                                                </p>
                                                {/* 12px for Subhead/Caption text */}
                                                <p className={`text-[12px] truncate mt-[1px] ${t.textMuted}`}>
                                                    {user?.email || "admin@bhoomi.com"}
                                                </p>
                                            </div>
                                        </div>

                                        {/* ── STATUS ROW ── */}
                                        <div className="flex items-center gap-3 mb-4">
                                            <span
                                                className={`px-2 py-0.5 rounded text-[11px] font-medium border ${isDark
                                                    ? "bg-[#9E217B]/10 text-[#d946a8] border-[#9E217B]/30"
                                                    : "bg-purple-50 text-purple-800 border-purple-200"
                                                    }`}
                                            >
                                                {user?.role || "Admin"}
                                            </span>
                                            <div className="flex items-center gap-1.5">
                                                <span className="w-1.5 h-1.5 rounded-full bg-green-500 shadow-[0_0_8px_rgba(34,197,94,0.6)]"></span>
                                                <span className={`text-[12px] font-medium ${t.textMuted}`}>
                                                    Active
                                                </span>
                                            </div>
                                        </div>

                                        {/* Negative margins align the divider to the container edges exactly */}
                                        <hr className={`-mx-4 border-0 border-t ${isDark ? "border-white/10" : "border-black/5"}`} />

                                        {/* ── MENU ITEMS ── */}
                                        <div className="flex flex-col py-1.5">
                                            <button
                                                onClick={() => {
                                                    setIsProfileOpen(false);
                                                    // Ensure router is available in the scope
                                                    router.push("/dashboard/settings/profile");
                                                }}
                                                className={`w-full flex items-center justify-between py-2.5 px-2 -mx-2 rounded-xl transition-colors cursor-pointer group ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"
                                                    }`}
                                            >
                                                <div className={`flex items-center gap-2.5 ${t.text}`}>
                                                    {/* Icons reduced to 16px (w-4 h-4) */}
                                                    <FiUser className={`w-4 h-4 ${t.textMuted} group-hover:${t.text}`} />
                                                    {/* 13px is the strict macOS context menu font size */}
                                                    <span className="text-[13px] font-medium">Account Settings</span>
                                                </div>
                                                <FiChevronRight className={`w-3.5 h-3.5 ${t.textMuted}`} />
                                            </button>

                                            <hr className={`border-0 border-t my-0.5 ${isDark ? "border-white/10" : "border-black/5"}`} />

                                            <button
                                                onClick={() => {
                                                    setIsProfileOpen(false);
                                                    // Help & Support routing
                                                }}
                                                className={`w-full flex items-center justify-between py-2.5 px-2 -mx-2 rounded-xl transition-colors cursor-pointer group ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.04]"
                                                    }`}
                                            >
                                                <div className={`flex items-center gap-2.5 ${t.text}`}>
                                                    <FiHelpCircle className={`w-4 h-4 ${t.textMuted} group-hover:${t.text}`} />
                                                    <span className="text-[13px] font-medium">Help & Support</span>
                                                </div>
                                                {/* <FiChevronRight className={`w-3.5 h-3.5 ${theme.textMuted}`} /> */}<span className={`px-2 py-0.5 rounded-md text-[8px] font-small border ${isDark
                                                    ? "bg-white/10 text-white/60 border-white/10"
                                                    : "bg-gray-100 text-gray-600 border-gray-200"
                                                    }`}>Coming Soon</span>
                                            </button>
                                        </div>

                                        <hr className={`-mx-4 border-0 border-t mb-2.5 mt-1 ${isDark ? "border-white/10" : "border-black/5"}`} />

                                        {/* ── FOOTER: LOG OUT ── */}
                                        <button
                                            onClick={handleLogout}
                                            className={`w-full flex items-center gap-2.5 py-2.5 px-3 rounded-[12px] font-semibold text-[13px] transition-colors cursor-pointer ${isDark
                                                ? "text-red-400 bg-red-500/10 hover:bg-red-500/20"
                                                : "text-red-600 bg-red-50 hover:bg-red-100"
                                                }`}
                                        >
                                            <FiLogOut className="w-4 h-4" />
                                            Log Out
                                        </button>
                                    </motion.div>
                                )}
                            </AnimatePresence>
                        </div>

                        {/* Hamburger — mobile only, last item to match Sales Manager layout */}
                        <button
                            type="button"
                            onClick={() => setIsMobileSidebarOpen(true)}
                            className={`md:hidden h-8 w-8 sm:h-9 sm:w-9 flex-shrink-0 rounded-full sm:rounded-lg border border-transparent sm:border flex items-center justify-center transition-colors duration-150 cursor-pointer ${isDark ? "bg-white/10 text-[#EBEBF5] sm:bg-[#1C1C2A] sm:border-[#2A2A38] sm:text-yellow-300 hover:bg-white/20" : "bg-black/5 text-[#3C3C43] sm:bg-[#F1F5F9] sm:border-[#9CA3AF] sm:text-[#1A1A1A] hover:bg-black/10"} sm:hover:bg-[inherit]`}
                            aria-label="Open navigation menu"
                        >
                            <Menu className="w-4 h-4 sm:w-5 sm:h-5" />
                        </button>

                        {/* 👇 NOTIFICATION POPUP 👇 */}
                        {activeNotif && (
                            <div className="absolute top-[68px] right-4 z-[999] animate-fadeIn">
                                <div className={`relative overflow-hidden flex items-start gap-3 px-4 py-3 rounded-2xl shadow-2xl border min-w-[280px] max-w-[360px]
                  ${isDark ? "bg-[#1a1a1a] border-[#333]" : "bg-white border-[#E5E7EB]"}`}
                                    style={{ boxShadow: "0 8px 32px rgba(0,0,0,0.18)" }}>

                                    <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 mt-0.5 ${activeNotif.type === "visit" ? "bg-orange-500" : "bg-[#25D366]"}`}>
                                        {activeNotif.type === "visit" ? (
                                            <FaCalendarAlt className="text-white text-lg" />
                                        ) : (
                                            <FaBriefcase className="text-white text-lg" />
                                        )}
                                    </div>

                                    <div className="flex-1 min-w-0">
                                        <p className={`text-xs font-bold truncate ${isDark ? "text-white" : "text-[#1A1A1A]"}`}>{activeNotif.line1}</p>
                                        <p className={`text-[11px] mt-0.5 truncate ${isDark ? "text-gray-400" : "text-[#6B7280]"}`}>{activeNotif.line2}</p>
                                    </div>
                                    <button onClick={() => setActiveNotif(null)}
                                        className={`flex-shrink-0 mt-0.5 p-0.5 rounded cursor-pointer transition-colors ${isDark ? "text-gray-500 hover:text-gray-300" : "text-gray-400 hover:text-gray-600"}`}>
                                        <FaTimes className="text-[10px]" />
                                    </button>

                                    <div
                                        className="animate-notif-progress absolute bottom-0 left-0 h-[3px]"
                                        style={{ background: activeNotif.type === "visit" ? "#f97316" : "#25D366" }}
                                    />
                                </div>
                            </div>
                        )}
                    </div>

                </AppHeader>

                {/* ── CONTENT ── */}
                {!isAuthorized ? (
                    <main className="flex-1 flex flex-col items-center justify-center text-center p-8">
                        <div className="w-20 h-20 bg-red-900/20 text-red-500 rounded-full flex items-center justify-center text-4xl mb-6"><FaLock /></div>
                        <h1 className={`text-3xl font-bold mb-2 ${t.text}`}>Access Denied</h1>
                        <Link href="/dashboard" className="bg-[#9E217B] hover:bg-[#b8268f] text-white font-bold py-3 px-8 rounded-lg transition-colors">Return to Dashboard</Link>
                    </main>

                ) : activeSection === "employees" ? (

                    /* ════════════ EMPLOYEE SECTION ════════════ */
                    <main className={`flex-1 overflow-y-auto px-4 sm:px-8 py-8 transition-colors duration-300 ${isDark ? "bg-[#000000]" : "bg-[#F2F2F7]"} custom-scrollbar font-sans antialiased`}>
                        <div className="max-w-[1400px] mx-auto">
                            <h1 className={`text-2xl sm:text-2xl font-bold tracking-tight mb-6 ${t.accentText}`}>
                                Master Configurations
                            </h1>

                            {/* Tab pills */}
                            <div className="flex flex-wrap gap-3 mb-8">
                                <button className={`flex items-center gap-2 px-5 py-2 rounded-full text-[13px] font-semibold tracking-wide transition-all shadow-[0_2px_8px_rgba(0,122,255,0.24)] hover:shadow-[0_4px_12px_rgba(0,122,255,0.36)] active:scale-95 ${isDark ? "bg-[#9E217B] text-white" : "bg-[#9E217B] text-white"
                                    }`}>
                                    <FaUserTie className="text-[14px]" /> Employees
                                </button>
                            </div>



                            {/* ── Create Employee Form ── */}
                            <div className={`rounded-[24px] p-6 sm:p-8 mb-6 transition-all ${isDark ? "bg-[#1C1C1E] border border-white/5 shadow-sm" : "bg-white border border-black/5 shadow-[0_4px_24px_rgba(0,0,0,0.04)]"
                                }`}>
                                <h2 className={`text-[15px] font-semibold tracking-tight mb-6 flex items-center gap-2 ${isDark ? "text-white" : "text-black"}`}>
                                    Create & Assign Role to Employee
                                </h2>

                                {justCreated && (
                                    <div className={`mb-6 rounded-[16px] p-5 flex items-start justify-between gap-4 ${isDark ? "bg-[rgba(50,215,75,0.15)] border border-[rgba(50,215,75,0.2)]" : "bg-[#EBF9EE] border border-[#C6F0D4]"
                                        }`}>
                                        <div className="space-y-1.5">
                                            <p className={`text-[15px] font-semibold tracking-tight flex items-center gap-2 ${isDark ? "text-[#32D74B]" : "text-[#34C759]"}`}>
                                                <FaCheckCircle /> Employee created successfully
                                            </p>
                                            <p className={`text-[13px] font-medium ${isDark ? "text-white" : "text-black"}`}>
                                                {justCreated.name} &middot; {justCreated.email} &middot; {getRoleDisplayName(justCreated.role)}
                                            </p>
                                            <p className={`font-mono text-[12px] ${isDark ? "text-[#EBEBF5]/60" : "text-[#8E8E93]"}`}>
                                                Organization: {justCreated.organization_id ?? "—"}
                                            </p>
                                            {justCreated.password && (
                                                <p className={`font-mono text-[12px] mt-2 ${isDark ? "text-[#EBEBF5]/80" : "text-[#333333]"}`}>
                                                    Password: <span className={`font-bold ${isDark ? "text-white" : "text-black"}`}>{justCreated.password}</span>
                                                </p>
                                            )}
                                            <p className={`text-[11px] leading-relaxed mt-2 ${isDark ? "text-[#EBEBF5]/60" : "text-[#8E8E93]"}`}>
                                                Shown once. Share it with the employee now — it is not stored in this screen and cannot be retrieved again from here.
                                            </p>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => setJustCreated(null)}
                                            className={`p-1.5 rounded-full transition-colors shrink-0 ${isDark ? "bg-white/10 text-white hover:bg-white/20" : "bg-black/5 text-black hover:bg-black/10"}`}
                                        >
                                            <FaTimes className="text-[12px]" />
                                        </button>
                                    </div>
                                )}

                                <form onSubmit={handleAddEmployee} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 items-start">
                                    <div>
                                        <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-2 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>Full Name</label>
                                        <input type="text" value={empName} onChange={e => setEmpName(e.target.value)} required placeholder="e.g. John Doe"
                                            className={`w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 ${isDark ? "bg-[#2C2C2E] border border-[#38383A] text-white placeholder-[#8E8E93]" : "bg-[#F2F2F7] border border-[#E5E5EA] text-black placeholder-[#8E8E93]"
                                                }`}
                                        />
                                    </div>
                                    <div>
                                        <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-2 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>Email</label>
                                        <input type="email" value={email} onChange={e => setEmail(e.target.value)} required placeholder="email@company.com"
                                            className={`w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 ${isDark ? "bg-[#2C2C2E] border border-[#38383A] text-white placeholder-[#8E8E93]" : "bg-[#F2F2F7] border border-[#E5E5EA] text-black placeholder-[#8E8E93]"
                                                }`}
                                        />
                                    </div>
                                    <div>
                                        <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-2 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>Password</label>
                                        <input type="text" value={password} onChange={e => setPassword(e.target.value)} required placeholder="Set password"
                                            className={`w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 ${isDark ? "bg-[#2C2C2E] border border-[#38383A] text-white placeholder-[#8E8E93]" : "bg-[#F2F2F7] border border-[#E5E5EA] text-black placeholder-[#8E8E93]"
                                                }`}
                                        />

                                        {/* Password Policy Real-time UI Check (Apple Hint Style) */}
                                        <div className={`mt-2 rounded-[12px] p-3 space-y-1.5 ${isDark ? "bg-[#2C2C2E]/50" : "bg-[#F2F2F7]/50"}`}>
                                            <p className={`text-[11px] font-medium flex items-center gap-1.5 tracking-tight ${passwordRules.length ? (isDark ? "text-[#32D74B]" : "text-[#34C759]") : (isDark ? "text-[#FF453A]" : "text-[#FF3B30]")}`}>
                                                {passwordRules.length ? <FaCheckCircle /> : <FaTimesCircle />} Minimum 8 characters
                                            </p>
                                            <p className={`text-[11px] font-medium flex items-center gap-1.5 tracking-tight ${passwordRules.upper ? (isDark ? "text-[#32D74B]" : "text-[#34C759]") : (isDark ? "text-[#FF453A]" : "text-[#FF3B30]")}`}>
                                                {passwordRules.upper ? <FaCheckCircle /> : <FaTimesCircle />} 1 uppercase letter
                                            </p>
                                            <p className={`text-[11px] font-medium flex items-center gap-1.5 tracking-tight ${passwordRules.lower ? (isDark ? "text-[#32D74B]" : "text-[#34C759]") : (isDark ? "text-[#FF453A]" : "text-[#FF3B30]")}`}>
                                                {passwordRules.lower ? <FaCheckCircle /> : <FaTimesCircle />} 1 lowercase letter
                                            </p>
                                            <p className={`text-[11px] font-medium flex items-center gap-1.5 tracking-tight ${passwordRules.number ? (isDark ? "text-[#32D74B]" : "text-[#34C759]") : (isDark ? "text-[#FF453A]" : "text-[#FF3B30]")}`}>
                                                {passwordRules.number ? <FaCheckCircle /> : <FaTimesCircle />} 1 number
                                            </p>
                                            <p className={`text-[11px] font-medium flex items-center gap-1.5 tracking-tight ${passwordRules.special ? (isDark ? "text-[#32D74B]" : "text-[#34C759]") : (isDark ? "text-[#FF453A]" : "text-[#FF3B30]")}`}>
                                                {passwordRules.special ? <FaCheckCircle /> : <FaTimesCircle />} 1 special character
                                            </p>
                                        </div>
                                    </div>
                                    <div>
                                        <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-2 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>Assign Role</label>
                                        <div className="relative">
                                            <select
                                                value={role}
                                                onChange={e => setRole(e.target.value)}
                                                required
                                                className={`appearance-none w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 cursor-pointer ${isDark
                                                    ? "bg-[#2C2C2E] border border-[#38383A] text-white"
                                                    : "bg-[#F2F2F7] border border-[#E5E5EA] text-black"
                                                    }`}
                                            >
                                                <option value="" disabled>-- Choose Role --</option>

                                                {dbRoles
                                                    .filter(r =>
                                                        allowedRoles.some(
                                                            allowed => allowed.toLowerCase() === r.name.trim().toLowerCase()
                                                        )
                                                    )
                                                    .sort((a, b) =>
                                                        allowedRoles.indexOf(
                                                            allowedRoles.find(
                                                                allowed => allowed.toLowerCase() === a.name.trim().toLowerCase()
                                                            )!
                                                        ) -
                                                        allowedRoles.indexOf(
                                                            allowedRoles.find(
                                                                allowed => allowed.toLowerCase() === b.name.trim().toLowerCase()
                                                            )!
                                                        )
                                                    )
                                                    .map(r => (
                                                        <option key={r._id} value={r.name}>
                                                            {getRoleDisplayName(r.name)}
                                                        </option>
                                                    ))}
                                            </select>

                                            <div className="absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none text-[#8E8E93]">
                                                ▼
                                            </div>
                                        </div>
                                    </div>

                                    <div className="sm:col-span-2 lg:col-span-4 flex justify-end mt-4">
                                        <button type="submit"
                                            className={`py-2.5 px-8 cursor-pointer rounded-full text-[14px] font-semibold tracking-wide transition-all shadow-[0_2px_8px_rgba(0,122,255,0.24)] hover:shadow-[0_4px_12px_rgba(0,122,255,0.36)] active:scale-95 flex items-center gap-2 ${isDark ? "bg-[#9E217B] text-white" : "bg-[#9E217B] text-white"
                                                }`}
                                        >
                                            <FaPlus className="text-[12px]" /> Add Employee
                                        </button>
                                    </div>
                                </form>
                            </div>

                            {/* ── Account Activation Management ── */}
                            <div className={`rounded-[24px] p-6 sm:p-8 mb-6 transition-all ${isDark ? "bg-[#1C1C1E] border border-white/5 shadow-sm" : "bg-white border border-black/5 shadow-[0_4px_24px_rgba(0,0,0,0.04)]"
                                }`}>
                                <h2 className={`text-[15px] font-semibold tracking-tight mb-5 flex items-center gap-2 ${isDark ? "text-white" : "text-black"}`}>
                                    Account Activation Management
                                </h2>
                                <div className="flex flex-col md:flex-row items-end gap-4">
                                    <div className="flex-1 w-full max-w-md">
                                        <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-2 ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>Select Employee</label>
                                        <div className="relative">
                                            <select value={selectedManageUserId} onChange={e => setSelectedManageUserId(e.target.value)}
                                                className={`appearance-none w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 cursor-pointer ${isDark ? "bg-[#2C2C2E] border border-[#38383A] text-white" : "bg-[#F2F2F7] border border-[#E5E5EA] text-black"
                                                    }`}
                                            >
                                                <option value="" disabled>-- Select user to manage --</option>
                                                {employees.map(emp => (
                                                    <option key={emp._id} value={emp._id}>{emp.email} ({emp.role})</option>
                                                ))}
                                            </select>
                                            <div className={`absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>▼</div>
                                        </div>
                                    </div>

                                    {selectedManageUser ? (
                                        <button
                                            onClick={() => handleToggleStatus(selectedManageUser._id, selectedManageUser.isActive)}
                                            disabled={selectedManageUser.email === ADMIN_EMAIL}
                                            className={`py-2.5 px-6 rounded-full font-semibold text-[13px] tracking-wide transition-all active:scale-95 w-full sm:w-auto ${selectedManageUser.email === ADMIN_EMAIL
                                                ? isDark ? "bg-[#2C2C2E] text-[#8E8E93] cursor-not-allowed" : "bg-[#F2F2F7] text-[#8E8E93] cursor-not-allowed"
                                                : selectedManageUser.isActive
                                                    ? isDark ? "bg-[#FF453A] text-white hover:bg-[#FF3B30] shadow-[0_2px_8px_rgba(255,69,58,0.24)]" : "bg-[#FF3B30] text-white hover:bg-[#D70015] shadow-[0_2px_8px_rgba(255,59,48,0.24)]"
                                                    : isDark ? "bg-[#32D74B] text-white hover:bg-[#34C759] shadow-[0_2px_8px_rgba(50,215,75,0.24)]" : "bg-[#34C759] text-white hover:bg-[#248A3D] shadow-[0_2px_8px_rgba(52,199,89,0.24)]"
                                                }`}
                                        >
                                            {selectedManageUser.email === ADMIN_EMAIL
                                                ? "Protected Account"
                                                : selectedManageUser.isActive ? "Deactivate Account" : "Activate Account"}
                                        </button>
                                    ) : (
                                        <button disabled className={`py-2.5 px-6 rounded-full font-semibold text-[13px] tracking-wide cursor-not-allowed w-full sm:w-auto ${isDark ? "bg-[#2C2C2E] text-[#8E8E93]" : "bg-[#F2F2F7] text-[#8E8E93]"
                                            }`}>
                                            Select User
                                        </button>
                                    )}
                                </div>
                            </div>

                            {/* ── Employee Table ── */}
                            <div className={`rounded-[24px] overflow-hidden border transition-all ${isDark ? "bg-[#1C1C1E] border-white/10 shadow-sm" : "bg-white border-black/5 shadow-[0_4px_24px_rgba(0,0,0,0.04)]"
                                }`}>
                                <div className={`p-5 flex items-center justify-between border-b ${isDark ? "bg-[#2C2C2E]/30 border-[#38383A]" : "bg-[#F9F9F9] border-[#E5E5EA]"}`}>
                                    <h2 className={`text-[15px] font-semibold tracking-tight flex items-center gap-2 ${isDark ? "text-white" : "text-black"}`}>
                                        <FaUsers className={isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"} /> Registered Employees
                                    </h2>
                                    <span className={`text-[11px] font-bold uppercase tracking-wider px-3 py-1 rounded-full ${isDark ? "bg-[#2C2C2E] text-[#8E8E93]" : "bg-[#F2F2F7] text-[#8E8E93]"
                                        }`}>
                                        {employees.length} employees
                                    </span>
                                </div>

                                <div className="overflow-x-auto custom-scrollbar">
                                    <table className="w-full text-left whitespace-nowrap">
                                        <thead className={`text-[11px] font-semibold uppercase tracking-wider border-b ${isDark ? "bg-[#1C1C1E] text-[#8E8E93] border-[#38383A]" : "bg-white text-[#8E8E93] border-[#E5E5EA]"
                                            }`}>
                                            <tr>
                                                {([
                                                    { key: "name", label: "Name", center: false },
                                                    { key: "email", label: "Email", center: false },
                                                    { key: "_changePwd", label: "Change Pwd", center: true },
                                                    { key: "role", label: "Assigned Role", center: false },
                                                    { key: "status", label: "Status", center: true },
                                                    { key: "_exception", label: "Exception", center: true },
                                                    { key: "_actions", label: "Actions", center: true },
                                                ] as const).map(col => {
                                                    const filterCol = empColumns.find(c => c.key === col.key);
                                                    if (!filterCol) {
                                                        return (
                                                            <th key={col.key} className={`px-5 py-3.5 ${col.center ? "text-center" : ""}`}>
                                                                {col.label}
                                                            </th>
                                                        );
                                                    }
                                                    const isFiltered = !!(empColFilters[col.key]);
                                                    const isSorted = empColSort?.key === col.key;
                                                    const isActive = isFiltered || isSorted;
                                                    return (
                                                        <th key={col.key} className={`px-5 py-3.5 relative ${col.center ? "text-center" : ""}`}>
                                                            <button
                                                                type="button"
                                                                onClick={e => { e.stopPropagation(); setEmpOpenFilterCol(prev => prev === col.key ? null : col.key); }}
                                                                className={`group flex items-center gap-1.5 whitespace-nowrap transition-colors ${isActive ? "" : isDark ? "text-[#8E8E93] hover:text-gray-200" : "text-[#8E8E93] hover:text-gray-700"
                                                                    }`}
                                                                style={isActive ? { color: "#007AFF" } : undefined}
                                                                title={`Filter / Sort by ${col.label}`}
                                                            >
                                                                {col.label}
                                                                <span
                                                                    className={`inline-flex items-center justify-center w-4 h-4 rounded transition-colors ${isActive ? "" : isDark ? "text-[#48484A] group-hover:text-gray-400" : "text-gray-300 group-hover:text-gray-500"
                                                                        }`}
                                                                    style={isActive ? { backgroundColor: "#007AFF22", color: "#007AFF" } : undefined}
                                                                >
                                                                    {isSorted
                                                                        ? empColSort?.direction === "asc" ? <FaSortAlphaDown className="w-2.5 h-2.5" /> : <FaSortAlphaUp className="w-2.5 h-2.5" />
                                                                        : <FaFilter className="w-2 h-2 cursor-pointer" />}
                                                                </span>
                                                                {isFiltered && <span className="w-1.5 h-1.5 rounded-full bg-[#007AFF] inline-block" />}
                                                            </button>
                                                            {empOpenFilterCol === col.key && (
                                                                <SharedColumnFilterDropdown
                                                                    column={filterCol}
                                                                    data={employees.map(r => ({ [col.key]: getEmpDisplayValue(r, col.key) }))}
                                                                    activeFilter={empColFilters[col.key] ?? null}
                                                                    activeSort={empColSort?.key === col.key ? empColSort : null}
                                                                    onApply={vals => empApplyFilter(col.key, vals)}
                                                                    onSort={dir => empApplySort(col.key, dir)}
                                                                    onClose={() => setEmpOpenFilterCol(null)}
                                                                    isDark={isDark}
                                                                />
                                                            )}
                                                        </th>
                                                    );
                                                })}
                                            </tr>
                                        </thead>
                                        <tbody className={`divide-y ${isDark ? "divide-[#38383A]" : "divide-[#E5E5EA]"}`}>
                                            {empSortRows(empFilterRows(employees, getEmpDisplayValue), getEmpDisplayValue).map(emp => {
                                                const isRevealed = revealedPasswords[emp._id] || false;
                                                const isEditing = editingId === emp._id;
                                                const isAdminUser = emp.email === ADMIN_EMAIL;
                                                return (
                                                    <tr key={emp._id} className={`transition-colors group ${isEditing
                                                        ? (isDark ? "bg-[#2C2C2E]/40" : "bg-[#F2F2F7]/50")
                                                        : isAdminUser
                                                            ? (isDark ? "bg-[#0A84FF]/5" : "bg-[#E5F1FF]/50")
                                                            : (isDark ? "hover:bg-white/[0.02]" : "hover:bg-black/[0.02]")
                                                        }`}>
                                                        {/* Name */}
                                                        <td className={`px-5 py-3.5 font-medium tracking-tight text-[13px] ${isDark ? "text-white" : "text-black"}`}>
                                                            {isEditing ? (
                                                                <input
                                                                    value={editForm.name || ""}
                                                                    onChange={e => setEditForm(p => ({ ...p, name: e.target.value }))}
                                                                    className={`w-full px-3 py-1.5 rounded-lg text-[13px] outline-none border focus:ring-2 focus:ring-[#007AFF]/50 ${isDark ? "bg-[#1C1C1E] border-[#38383A] text-white" : "bg-white border-[#E5E5EA] text-black"
                                                                        }`}
                                                                />
                                                            ) : (
                                                                <div className="flex items-center gap-2">
                                                                    {emp.name}
                                                                    {isAdminUser && (
                                                                        <span className={`text-[9px] font-bold px-2 py-0.5 rounded-md uppercase tracking-wider ${isDark ? "text-[#0A84FF] bg-[#0A84FF]/15" : "text-[#007AFF] bg-[#E5F1FF]"
                                                                            }`}>
                                                                            Protected
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            )}
                                                        </td>
                                                        {/* Email */}
                                                        <td className={`px-5 py-3.5 text-[13px] tracking-tight ${isDark ? "text-[#EBEBF5]/80" : "text-[#333333]"}`}>
                                                            {isEditing ? (
                                                                <input
                                                                    type="email"
                                                                    value={editForm.email || ""}
                                                                    onChange={e => setEditForm(p => ({ ...p, email: e.target.value }))}
                                                                    className={`w-full px-3 py-1.5 rounded-lg text-[13px] outline-none border focus:ring-2 focus:ring-[#007AFF]/50 ${isDark ? "bg-[#1C1C1E] border-[#38383A] text-white" : "bg-white border-[#E5E5EA] text-black"
                                                                        }`}
                                                                />
                                                            ) : (
                                                                emp.email
                                                            )}
                                                        </td>
                                                        {/* Change Password */}
                                                        <td className="px-5 py-3.5 text-center">
                                                            {!isEditing && !isAdminUser && (
                                                                <button
                                                                    onClick={() => openChangePwModal(emp)}
                                                                    title="Change password"
                                                                    className={`inline-flex items-center justify-center gap-1.5 text-[11px] font-semibold px-3 py-1.5 rounded-full transition-colors cursor-pointer ${isDark
                                                                        ? "bg-[#2C2C2E] text-[#9E217B] hover:bg-[#3A3A3C] hover:text-white"
                                                                        : "bg-[#F2F2F7] text-[#9E217B] hover:bg-[#E5E5EA] hover:text-black"
                                                                        }`}
                                                                >
                                                                    <FaLock className="text-[10px]" /> Change
                                                                </button>
                                                            )}
                                                        </td>
                                                        {/* Role */}
                                                        <td className="px-5 py-3.5">
                                                            {isEditing ? (
                                                                <select
                                                                    value={editForm.role || ""}
                                                                    onChange={e => setEditForm(p => ({ ...p, role: e.target.value }))}
                                                                    className={`w-full px-3 py-1.5 rounded-lg text-[13px] outline-none border focus:ring-2 focus:ring-[#007AFF]/50 ${isDark ? "bg-[#1C1C1E] border-[#38383A] text-white" : "bg-white border-[#E5E5EA] text-black"
                                                                        }`}
                                                                >
                                                                    {dbRoles
                                                                        .filter(r =>
                                                                            allowedRoles.some(
                                                                                allowed => allowed.toLowerCase() === r.name.trim().toLowerCase()
                                                                            )
                                                                        )
                                                                        .sort((a, b) =>
                                                                            allowedRoles.findIndex(
                                                                                allowed => allowed.toLowerCase() === a.name.trim().toLowerCase()
                                                                            ) -
                                                                            allowedRoles.findIndex(
                                                                                allowed => allowed.toLowerCase() === b.name.trim().toLowerCase()
                                                                            )
                                                                        )
                                                                        .map(r => <option key={r._id} value={r.name}>{getRoleDisplayName(r.name)}</option>)}
                                                                </select>
                                                            ) : (
                                                                <span className={`font-semibold tracking-tight text-[13px] capitalize ${isDark ? "text-white" : "text-black"}`}>
                                                                    {getRoleDisplayName(emp.role.replace("_", " "))}
                                                                </span>
                                                            )}
                                                        </td>
                                                        {/* Status */}
                                                        <td className="px-5 py-3.5 text-center">
                                                            <span className={`px-2.5 py-1 rounded-[6px] text-[10px] font-bold uppercase tracking-wider inline-block w-[80px] ${emp.isActive
                                                                ? (isDark ? "text-[#32D74B] bg-[#32D74B]/15" : "text-[#34C759] bg-[#EBF9EE]")
                                                                : (isDark ? "text-[#FF453A] bg-[#FF453A]/15" : "text-[#FF3B30] bg-[#FFECEB]")
                                                                }`}>
                                                                {emp.isActive ? "Active" : "Inactive"}
                                                            </span>
                                                        </td>
                                                        {/* Exception Toggle */}
                                                        <td className="px-5 py-3.5 text-center">
                                                            {(() => {
                                                                const normalizedRole = emp.role?.toLowerCase().replace(/[\s_]+/g, " ") ?? "";
                                                                const isSalesRole = normalizedRole.includes("sales manager") || normalizedRole.includes("senior sales manager") || normalizedRole.includes("site head");
                                                                if (!isSalesRole) return <span className={`text-[11px] font-medium ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>—</span>;
                                                                // SM/SSM: busy tracking is temporarily off, so the exception does nothing.
                                                                // Marked N/A; the stored value is left untouched. Site Heads keep the toggle.
                                                                if (isBusyTrackingBypassedForRole(normalizedRole)) {
                                                                    return (
                                                                        <span
                                                                            className="text-[11px] font-medium text-[#8E8E93]"
                                                                            title="Not applicable — Sales Manager availability tracking is paused; every active Sales Manager can already receive leads."
                                                                        >
                                                                            N/A
                                                                        </span>
                                                                    );
                                                                }
                                                                const isOn = emp.sales_form_exception ?? false;
                                                                return (
                                                                    <button
                                                                        type="button"
                                                                        onClick={async () => {
                                                                            try {
                                                                                const r = await fetch("/api/employees", {
                                                                                    method: "PUT",
                                                                                    headers: { "Content-Type": "application/json" },
                                                                                    body: JSON.stringify({ userId: emp._id, salesFormException: !isOn }),
                                                                                });
                                                                                if (r.ok) {
                                                                                    setEmployees(prev => prev.map(e => e._id === emp._id ? { ...e, sales_form_exception: !isOn } : e));
                                                                                }
                                                                            } catch { }
                                                                        }}
                                                                        className={`relative inline-flex h-[22px] w-[40px] items-center rounded-full transition-colors cursor-pointer ${isOn
                                                                            ? "bg-[#34C759]"
                                                                            : isDark ? "bg-[#48484A]" : "bg-[#D1D1D6]"
                                                                            }`}
                                                                        title={isOn ? "Exception enabled — can receive leads without submitting a site visit report" : "Exception disabled — must submit a site visit report before next lead"}
                                                                    >
                                                                        <span className={`inline-block h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-transform ${isOn ? "translate-x-[20px]" : "translate-x-[2px]"}`} />
                                                                    </button>
                                                                );
                                                            })()}
                                                        </td>
                                                        {/* Actions */}
                                                        <td className="px-5 py-3.5">
                                                            {isEditing ? (
                                                                <div className="flex flex-col items-center gap-2">
                                                                    <div className="flex gap-2">
                                                                        <button
                                                                            onClick={() => handleEditSave(emp._id)}
                                                                            disabled={editSaving}
                                                                            className={`text-[11px] font-bold px-3 py-1.5 rounded-md cursor-pointer transition-colors ${isDark ? "bg-[#0A84FF] hover:bg-[#007AFF] text-white" : "bg-[#007AFF] hover:bg-[#005bb5] text-white"
                                                                                } disabled:opacity-50`}
                                                                        >
                                                                            {editSaving ? "Saving..." : "Save"}
                                                                        </button>
                                                                        <button
                                                                            onClick={handleEditCancel}
                                                                            className={`text-[11px] font-bold px-3 py-1.5 rounded-md cursor-pointer transition-colors ${isDark ? "bg-[#2C2C2E] hover:bg-[#3A3A3C] text-white" : "bg-[#F2F2F7] hover:bg-[#E5E5EA] text-black"
                                                                                }`}
                                                                        >
                                                                            Cancel
                                                                        </button>
                                                                    </div>
                                                                    {editError && <span className="text-[#FF453A] text-[10px] font-medium text-center max-w-[140px]">{editError}</span>}
                                                                </div>
                                                            ) : isAdminUser ? (
                                                                <div className="flex items-center justify-center">
                                                                    <span className={`text-[11px] font-medium ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>—</span>
                                                                </div>
                                                            ) : (
                                                                <div className="flex items-center justify-center gap-1.5">
                                                                    <button
                                                                        onClick={() => handleEditStart(emp)}
                                                                        className={`p-2 rounded-full transition-colors cursor-pointer ${isDark ? "text-[#8E8E93] hover:text-white hover:bg-white/10" : "text-[#8E8E93] hover:text-black hover:bg-black/5"
                                                                            }`}
                                                                    >
                                                                        <FaUserEdit className="text-[14px]" />
                                                                    </button>
                                                                    <button
                                                                        onClick={() => handleDeleteEmployee(emp._id, emp.name)}
                                                                        className={`p-2 rounded-full transition-colors cursor-pointer ${isDark ? "text-[#8E8E93] hover:text-[#FF453A] hover:bg-[#FF453A]/15" : "text-[#8E8E93] hover:text-[#FF3B30] hover:bg-[#FFECEB]"
                                                                            }`}
                                                                    >
                                                                        <FaTrash className="text-[13px]" />
                                                                    </button>
                                                                </div>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                            {employees.length === 0 && (
                                                <tr>
                                                    <td colSpan={7} className={`px-6 py-12 text-center text-[13px] font-medium ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>
                                                        No employees found.
                                                    </td>
                                                </tr>
                                            )}
                                        </tbody>
                                    </table>
                                </div>

                                {/* ── Past employees (removed by HR, kept only as history) ── */}
                                {pastEmployees !== null && (
                                    <div className={`border-t ${isDark ? "border-[#38383A]" : "border-[#E5E5EA]"}`}>
                                        <button
                                            type="button"
                                            onClick={() => setShowPastEmployees(v => !v)}
                                            aria-expanded={showPastEmployees}
                                            className={`w-full flex items-center justify-between px-5 py-3.5 cursor-pointer transition-colors ${isDark ? "hover:bg-white/5" : "hover:bg-black/[0.03]"}`}
                                        >
                                            <span className={`flex items-center gap-2 text-[13px] font-semibold ${isDark ? "text-[#AEAEB2]" : "text-[#636366]"}`}>
                                                <FaUserClock className="text-[#8E8E93]" />
                                                Past employees
                                                <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${isDark ? "bg-[#2C2C2E] text-[#8E8E93]" : "bg-[#F2F2F7] text-[#8E8E93]"}`}>
                                                    {pastEmployees.length}
                                                </span>
                                            </span>
                                            <FiChevronRight className={`text-[#8E8E93] transition-transform ${showPastEmployees ? "rotate-90" : ""}`} />
                                        </button>

                                        {showPastEmployees && (
                                            pastEmployees.length === 0 ? (
                                                <div className="px-6 py-8 text-center text-[13px] font-medium text-[#8E8E93]">
                                                    No past employees.
                                                </div>
                                            ) : (
                                                <div className="overflow-x-auto custom-scrollbar">
                                                    <table className="w-full text-left whitespace-nowrap">
                                                        <thead className={`text-[11px] font-semibold uppercase tracking-wider border-y ${isDark ? "bg-[#1C1C1E] text-[#636366] border-[#38383A]" : "bg-[#FAFAFA] text-[#AEAEB2] border-[#E5E5EA]"}`}>
                                                            <tr>
                                                                <th className="px-5 py-3">Name</th>
                                                                <th className="px-5 py-3">Email</th>
                                                                <th className="px-5 py-3">Role</th>
                                                                <th className="px-5 py-3">Deleted on</th>
                                                                <th className="px-5 py-3">Reason</th>
                                                                <th className="px-5 py-3">Deleted by</th>
                                                            </tr>
                                                        </thead>
                                                        <tbody className={`divide-y opacity-70 ${isDark ? "divide-[#38383A]" : "divide-[#F2F2F7]"}`}>
                                                            {pastEmployees.map(p => (
                                                                <tr key={p._id} className={`text-[13px] ${isDark ? "text-[#8E8E93]" : "text-[#8E8E93]"}`}>
                                                                    <td className="px-5 py-3">
                                                                        <div className="flex items-center gap-2">
                                                                            <span className="font-medium">{p.name || "—"}</span>
                                                                            <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${isDark ? "bg-[#2C2C2E] text-[#8E8E93]" : "bg-[#F2F2F7] text-[#8E8E93]"}`}>
                                                                                Deleted
                                                                            </span>
                                                                        </div>
                                                                    </td>
                                                                    <td className="px-5 py-3">{p.email || "—"}</td>
                                                                    <td className="px-5 py-3">{p.role || "—"}</td>
                                                                    <td className="px-5 py-3">
                                                                        {p.deletedAt
                                                                            ? new Date(p.deletedAt).toLocaleString("en-IN", {
                                                                                day: "2-digit", month: "short", year: "numeric",
                                                                                hour: "2-digit", minute: "2-digit", hour12: true,
                                                                                timeZone: "Asia/Kolkata",
                                                                            })
                                                                            : "—"}
                                                                    </td>
                                                                    <td className="px-5 py-3 whitespace-normal min-w-[200px] max-w-[360px] break-words">{p.reason || "—"}</td>
                                                                    <td className="px-5 py-3">{p.deletedBy || "—"}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            )
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    </main>

                ) : activeSection === "notifications" ? (

                    <NotificationsPanel isDark={isDark} t={t} />

                ) : activeSection === "ai" ? (

                    /* The real assistant, not the old inline mock. That mock had a dead
                       <input> (no value, no onChange), a dead button and a hardcoded
                       "System Ready…" line, while this fully wired panel sat unused in
                       components/bhoomi-ai/. It owns the /api/admin/ai/chat calls,
                       history, abort, retry and error handling. */
                    <div className="flex-1 min-h-0 bg-[#131314] text-[#E3E3E3]">
                        <BhoomiAiPanel
                            isDark={false}
                            t={t}
                            user={user}
                        />
                    </div>

                ) : activeSection === "creative_studio" ? (

                    /* ════════════ CREATIVE STUDIO ════════════ */
                    <main className={`flex-1 overflow-y-auto px-4 sm:px-8 py-8 transition-colors duration-300 ${isDark ? "bg-[#000000]" : "bg-[#F2F2F7]"} custom-scrollbar font-sans antialiased`}>
                        <div className="max-w-[1400px] mx-auto">
                            <CreativeStudioPanel />
                        </div>
                    </main>

                ) : activeSection === "hr_connect" ? (

                    /* ════════════ HR CONNECT ════════════ */
                    <main className={`flex-1 overflow-y-auto px-4 sm:px-8 py-8 transition-colors duration-300 ${isDark ? "bg-[#000000]" : "bg-[#F2F2F7]"} custom-scrollbar font-sans antialiased`}>
                        <div className="max-w-[900px] mx-auto">
                            <EmployeeHRConnect isDark={isDark} />
                        </div>
                    </main>

                ) : null}
            </div>

            {/* Transfer Leads modal removed (P0-4) */}

            {/* ── TOAST NOTIFICATION ── */}
            <AnimatePresence>
                {toastMsg && (
                    <motion.div
                        initial={{ opacity: 0, y: 30 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 30 }}
                        className={`fixed bottom-6 right-6 z-[9999] px-5 py-3 rounded-xl shadow-2xl border text-sm font-semibold flex items-center gap-2 max-w-md
              ${toastMsg.startsWith("✅") ? isDark ? "bg-green-500/10 border-green-500/30 text-green-400" : "bg-green-50 border-green-200 text-green-700"
                                : toastMsg.startsWith("ℹ️") ? isDark ? "bg-blue-500/10 border-blue-500/30 text-blue-400" : "bg-blue-50 border-blue-200 text-blue-700"
                                    : isDark ? "bg-red-500/10 border-red-500/30 text-red-400" : "bg-red-50 border-red-200 text-red-700"}`}
                    >
                        {toastMsg}
                        <button onClick={() => setToastMsg(null)} className="ml-2 opacity-60 hover:opacity-100 cursor-pointer"><FaTimes className="text-xs" /></button>
                    </motion.div>
                )}
            </AnimatePresence>

            <style dangerouslySetInnerHTML={{
                __html: `
        .custom-scrollbar::-webkit-scrollbar{width:5px;height:5px}
        .custom-scrollbar::-webkit-scrollbar-track{background:transparent}
        .custom-scrollbar::-webkit-scrollbar-thumb{background:rgba(158,33,123,0.3);border-radius:10px}
        .custom-scrollbar::-webkit-scrollbar-thumb:hover{background:rgba(158,33,123,0.55)}
        .custom-scrollbar-light::-webkit-scrollbar{width:5px;height:5px}
        .custom-scrollbar-light::-webkit-scrollbar-track{background:transparent}
        .custom-scrollbar-light::-webkit-scrollbar-thumb{background:rgba(0,0,0,0.1);border-radius:10px}
        .custom-scrollbar-light::-webkit-scrollbar-thumb:hover{background:rgba(0,0,0,0.2)}
        .sidebar-scroll::-webkit-scrollbar{width:4px}
        .sidebar-scroll::-webkit-scrollbar-track{background:transparent}
        .sidebar-scroll::-webkit-scrollbar-thumb{background:rgba(217,70,168,0.25);border-radius:10px}
        .sidebar-scroll::-webkit-scrollbar-thumb:hover{background:rgba(217,70,168,0.5)}
        @keyframes fadeIn{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}
        .animate-fadeIn{animation:fadeIn 0.25s cubic-bezier(0.4,0,0.2,1)}
        @keyframes slideUp{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:translateY(0)}}
        .animate-slideUp{animation:slideUp 0.3s cubic-bezier(0.4,0,0.2,1)}
        @keyframes notifProgress{from{width:100%}to{width:0%}}
        .animate-notif-progress{animation:notifProgress 2s linear forwards}
        @keyframes sm-glow-pulse {
          0%, 100% { opacity: 1; }
          50% { opacity: 0.55; }
        }
      `}} />
            <AdminAssistantDock theme={t} isDark={isDark} />

            {/* ── Change Password Modal (OTP-gated) ─────────────────────────────── */}
            {changePwEmp && (
                <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm">
                    <div className={`w-full max-w-sm mx-4 rounded-2xl shadow-2xl p-6 relative ${isDark ? "bg-[#1a1a1a] border border-[#333] text-gray-100" : "bg-white border border-gray-200 text-gray-800"}`}>
                        <button onClick={closeChangePwModal} className={`absolute top-4 right-4 transition-colors cursor-pointer ${isDark ? "text-gray-500 hover:text-gray-300" : "text-gray-400 hover:text-gray-600"}`}>
                            <FaTimes />
                        </button>
                        <div className="flex items-center gap-2 mb-1">
                            <FaLock className={`text-sm ${isDark ? "text-[#d946a8]" : "text-[#9E217B]"}`} />
                            <h3 className="text-base font-bold">Change Password</h3>
                        </div>
                        <p className={`text-sm mb-4 ${isDark ? "text-gray-400" : "text-gray-500"}`}>
                            Employee: <strong className={isDark ? "text-gray-200" : "text-gray-700"}>{changePwEmp.name}</strong>
                        </p>

                        {cpStep === "request" ? (
                            <div className="space-y-4">
                                <p className={`text-sm leading-relaxed ${isDark ? "text-gray-300" : "text-gray-600"}`}>
                                    A 6-digit verification code will be sent to your admin email to confirm this action.
                                </p>
                                {cpError && <p className="text-red-500 text-xs font-medium">{cpError}</p>}
                                <button
                                    onClick={handleCpRequestOtp}
                                    disabled={cpLoading}
                                    className="w-full bg-[#9E217B] hover:bg-[#b8268f] disabled:opacity-50 text-white text-sm font-bold py-2.5 rounded-xl transition-colors cursor-pointer">
                                    {cpLoading ? "Sending..." : "Send Verification Code"}
                                </button>
                            </div>
                        ) : (
                            <form onSubmit={handleCpConfirm} className="space-y-3">
                                <div>
                                    <label className={`block text-xs mb-1 font-medium ${isDark ? "text-gray-400" : "text-gray-500"}`}>Verification Code</label>
                                    <input
                                        type="text"
                                        value={cpOtp}
                                        onChange={e => setCpOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
                                        placeholder="6-digit code"
                                        maxLength={6}
                                        className={`w-full px-3 py-2 rounded-lg border text-sm font-mono tracking-widest text-center outline-none focus:ring-2 focus:ring-[#9E217B]/40 ${isDark ? "bg-[#111] border-[#333] text-white" : "bg-gray-50 border-gray-200 text-gray-800"}`}
                                        required
                                    />
                                </div>
                                <div>
                                    <label className={`block text-xs mb-1 font-medium ${isDark ? "text-gray-400" : "text-gray-500"}`}>New Password</label>
                                    <input
                                        type="password"
                                        value={cpNewPwd}
                                        onChange={e => setCpNewPwd(e.target.value)}
                                        placeholder="New password"
                                        className={`w-full px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2 focus:ring-[#9E217B]/40 ${isDark ? "bg-[#111] border-[#333] text-white" : "bg-gray-50 border-gray-200 text-gray-800"}`}
                                        required
                                    />
                                </div>
                                <div>
                                    <label className={`block text-xs mb-1 font-medium ${isDark ? "text-gray-400" : "text-gray-500"}`}>Confirm Password</label>
                                    <input
                                        type="password"
                                        value={cpConfPwd}
                                        onChange={e => setCpConfPwd(e.target.value)}
                                        placeholder="Confirm password"
                                        className={`w-full px-3 py-2 rounded-lg border text-sm outline-none focus:ring-2 focus:ring-[#9E217B]/40 ${isDark ? "bg-[#111] border-[#333] text-white" : "bg-gray-50 border-gray-200 text-gray-800"}`}
                                        required
                                    />
                                </div>
                                {cpNewPwd.length > 0 && (() => {
                                    const r = validatePassword(cpNewPwd);
                                    return (
                                        <div className={`text-[10px] space-y-0.5 p-2 rounded-lg border ${isDark ? "bg-white/5 border-gray-800" : "bg-black/5 border-gray-200"}`}>
                                            {(["length", "upper", "lower", "number", "special"] as const).map(k => ({
                                                length: "Min 8 chars", upper: "1 uppercase",
                                                lower: "1 lowercase", number: "1 number", special: "1 symbol"
                                            })[k] && (
                                                    <p key={k} className={r[k] ? "text-green-500 font-semibold" : "text-red-500"}>
                                                        {r[k] ? "✅" : "❌"} {({ length: "Min 8 chars", upper: "1 uppercase", lower: "1 lowercase", number: "1 number", special: "1 symbol" })[k]}
                                                    </p>
                                                ))}
                                        </div>
                                    );
                                })()}
                                {cpError && <p className="text-red-500 text-xs font-medium">{cpError}</p>}
                                <div className="flex gap-2 pt-1">
                                    <button
                                        type="button"
                                        onClick={() => { setCpStep("request"); setCpOtp(""); setCpError(""); }}
                                        className={`flex-1 text-xs font-semibold py-2 rounded-xl border transition-colors cursor-pointer ${isDark ? "bg-[#222] border-[#333] text-gray-300 hover:bg-[#2a2a2a]" : "bg-gray-100 border-gray-200 text-gray-600 hover:bg-gray-200"}`}>
                                        Resend Code
                                    </button>
                                    <button
                                        type="submit"
                                        disabled={cpLoading}
                                        className="flex-1 bg-[#9E217B] hover:bg-[#b8268f] disabled:opacity-50 text-white text-xs font-bold py-2 rounded-xl transition-colors cursor-pointer">
                                        {cpLoading ? "Saving..." : "Change Password"}
                                    </button>
                                </div>
                            </form>
                        )}
                    </div>
                </div>
            )}

            {/* ── Delete Employee Confirmation Modal ── */}
            <AnimatePresence>
                {deleteConfirm && (
                    <motion.div
                        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                        transition={{ duration: 0.18 }}
                        style={{ position: "fixed", inset: 0, zIndex: 9999, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.55)", backdropFilter: "blur(4px)" }}
                        onKeyDown={(e) => { if (e.key === "Escape") setDeleteConfirm(null); }}
                    >
                        <motion.div
                            initial={{ scale: 0.92, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.92, opacity: 0 }}
                            transition={{ duration: 0.18 }}
                            tabIndex={-1}
                            ref={(el) => el?.focus()}
                            onKeyDown={(e) => { if (e.key === "Escape") setDeleteConfirm(null); }}
                            style={{
                                background: isDark ? "#1e1e2e" : "#fff",
                                border: isDark ? "1px solid #333" : "1px solid #e0e0e0",
                                borderRadius: 16, padding: "32px 28px 24px", width: "100%", maxWidth: 420,
                                boxShadow: "0 20px 60px rgba(0,0,0,0.3)", outline: "none",
                                display: "flex", flexDirection: "column", alignItems: "center", gap: 8,
                            }}
                        >
                            <div style={{
                                width: 52, height: 52, borderRadius: "50%",
                                background: "rgba(249,18,154,0.12)", display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 4,
                            }}>
                                <FaTrash style={{ fontSize: 22, color: "#F9129A" }} />
                            </div>
                            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: isDark ? "#fff" : "#1a1a2e", textAlign: "center" }}>
                                Delete Employee?
                            </h3>
                            <p style={{ margin: "8px 0 16px", fontSize: 14, color: isDark ? "#aaa" : "#666", textAlign: "center", lineHeight: 1.5 }}>
                                Are you sure you want to delete <strong style={{ color: isDark ? "#fff" : "#1a1a2e" }}>{deleteConfirm.userName}</strong>? This action cannot be undone.
                            </p>
                            <div style={{ display: "flex", gap: 12, width: "100%", marginTop: 4 }}>
                                <button
                                    onClick={() => setDeleteConfirm(null)}
                                    disabled={deleteLoading}
                                    style={{
                                        flex: 1, padding: "10px 0", borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: "pointer",
                                        background: isDark ? "#2a2a3e" : "#f3f3f3", color: isDark ? "#ccc" : "#555",
                                        border: isDark ? "1px solid #444" : "1px solid #ddd", transition: "background 0.15s",
                                    }}
                                >
                                    Cancel
                                </button>
                                <button
                                    onClick={confirmDeleteEmployee}
                                    disabled={deleteLoading}
                                    style={{
                                        flex: 1, padding: "10px 0", borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: deleteLoading ? "not-allowed" : "pointer",
                                        background: "#F9129A", color: "#fff", border: "none", transition: "opacity 0.15s",
                                        opacity: deleteLoading ? 0.7 : 1,
                                    }}
                                >
                                    {deleteLoading ? "Deleting…" : "Delete Employee"}
                                </button>
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            <LogoutConfirmDialog
                open={showLogoutConfirm}
                isDark={isDark}
                onClose={() => setShowLogoutConfirm(false)}
                onConfirm={handleLogout}
            />
            <PushNotificationInit user={user} />
        </div>
    );
}

