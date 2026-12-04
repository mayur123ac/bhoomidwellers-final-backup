"use client";

/**
 * Lead & Revenue Intelligence — Admin Dashboard Analytics
 *
 * Redesigned to match the FORGE CRM reference:
 *   - 4 KPI cards (Total Leads, Total Budget, CP Leads, Top Configuration)
 *   - Lead Trend (area chart), Leads by Configuration (donut), Leads by Source (donut)
 *   - Budget Intelligence (horizontal bar), CP Performance (table), Config Analytics (table)
 *   - Recent Leads (searchable table)
 *   - Date filtering: This Week / This Month / Custom Range
 *   - Interactive drill-down: clicking charts/KPIs/rows filters the recent leads table
 */

import { useMemo, useState, useCallback, useEffect, useRef } from "react";
import { downloadCSV } from "@/lib/downloadCsv";
import {
  FaChartLine, FaDownload, FaCalendarAlt, FaRupeeSign,
  FaUsers, FaSearch, FaTimes, FaArrowUp, FaArrowDown,
  FaFileExport, FaChartPie,
} from "react-icons/fa";
import {
  AreaChart, Area, LineChart, Line, BarChart, Bar, XAxis, YAxis, Tooltip as RechartsTooltip, ResponsiveContainer, Cell,
  CartesianGrid, PieChart, Pie,
} from "recharts";

// ── Helpers ──────────────────────────────────────────────────────────────────

function parseBudgetToLakhs(budget: string | null | undefined): number {
  if (!budget) return 0;
  // Strip ₹ prefix — formatBudget() prepends it, but the regex expects digits first
  const b = String(budget).trim().replace(/^₹\s*/, "").toUpperCase();
  if (b === "NOT DISCLOSED" || b === "NOT DISCLOSE" || b === "PENDING" || b === "N/A" || !b) return 0;
  // Handle ranges: "40 LAKH - 60 LAKH", "35-40 LAKH", "35 TO 40 LAKH"
  const rangeMatch = b.match(/^([\d.,]+)\s*(?:-|\s+TO\s+)\s*([\d.,]+)\s*(LAKH|LAKHS|LAC|LACS|CRORE|CRORES|CR)?/);
  if (rangeMatch) {
    const lo = parseFloat(rangeMatch[1].replace(/,/g, ""));
    const hi = parseFloat(rangeMatch[2].replace(/,/g, ""));
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      const unit = rangeMatch[3];
      const mult = unit && (unit === "CRORE" || unit === "CRORES" || unit === "CR") ? 100 : 1;
      const mid = ((lo + hi) / 2) * mult;
      return mid > 50000 ? 0 : mid;
    }
  }
  // Also handle " - " with units on each side: "₹35 Lakh - ₹40 Lakh"
  if (b.includes(" - ")) {
    const parts = b.split(" - ").map(s => parseBudgetToLakhs(s));
    const valid = parts.filter(v => v > 0);
    return valid.length > 0 ? valid.reduce((a, c) => a + c, 0) / valid.length : 0;
  }
  // Match: "50 LAKH", "2 CRORE", "30LAKH", "55LAC", "50LACS"
  const match = b.match(/^([\d.,\s]+)\s*(LAKH|LAKHS|LAC|LACS|CRORE|CRORES|CR)\b/);
  if (match) {
    let num = parseFloat(match[1].replace(/[,\s]/g, ""));
    if (!Number.isFinite(num)) return 0;
    // Cap clearly erroneous values: a residential unit above ₹500 Cr is data entry error
    if (num > 500 && match[2].startsWith("CR")) return 0;
    if (num > 50000) return 0;
    const isCrore = match[2] === "CRORE" || match[2] === "CRORES" || match[2] === "CR";
    return isCrore ? num * 100 : num;
  }
  // Bare number without unit — if it looks like a reasonable lakh value (1-500), treat as lakhs
  const bare = parseFloat(b.replace(/[,\s]/g, ""));
  if (Number.isFinite(bare) && bare >= 1 && bare <= 500) return bare;
  return 0;
}

function formatBudgetCompact(lakhs: number): string {
  if (lakhs >= 100) {
    const cr = lakhs / 100;
    return cr % 1 === 0 ? `₹${cr} Cr` : `₹${cr.toFixed(2)} Cr`;
  }
  return lakhs % 1 === 0 ? `₹${lakhs} L` : `₹${lakhs.toFixed(1)} L`;
}

function formatBudgetFull(lakhs: number): string {
  if (lakhs >= 100) {
    const cr = lakhs / 100;
    return cr % 1 === 0 ? `₹${cr} Crore` : `₹${cr.toFixed(2)} Crore`;
  }
  return lakhs % 1 === 0 ? `₹${lakhs} Lakh` : `₹${lakhs.toFixed(1)} Lakh`;
}

function istNow(): Date {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
}

function getWeekBounds(): [Date, Date] {
  const now = istNow();
  const day = now.getDay();
  const start = new Date(now);
  start.setDate(now.getDate() - day);
  start.setHours(0, 0, 0, 0);
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  return [start, end];
}

function getMonthBounds(): [Date, Date] {
  const now = istNow();
  const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const end = new Date(now);
  end.setHours(23, 59, 59, 999);
  return [start, end];
}

function getPrevPeriodBounds(mode: string, start: Date, end: Date): [Date, Date] {
  const durationMs = end.getTime() - start.getTime();
  return [new Date(start.getTime() - durationMs - 1), new Date(start.getTime() - 1)];
}

function formatDateShort(d: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

function getConfig(lead: any): string {
  const raw = lead.propType || lead.configuration;
  if (!raw || raw === "Pending" || raw === "N/A") return "Other";
  const c = raw.trim();
  // Normalize common BHK variants from DB: "1BHK" → "1 BHK", "2BHK" → "2 BHK"
  const bhkMatch = c.match(/^(\d)\s*BHK$/i);
  if (bhkMatch) return `${bhkMatch[1]} BHK`;
  // Multi-config like "1/2 BHK", "1/2BHK", "1&2 BHK", "1-2 BHK", "1 and 2 BHK", "2/3BHK", "2+1BHK"
  if (/^[12][/&+-]|and/i.test(c) && /BHK/i.test(c)) return "Other";
  return c;
}

function getSource(lead: any): string {
  const s = lead.source;
  if (!s || s === "Unknown" || s === "N/A") return "Other";
  if (s === "Channel Partner") return "CP";
  const trimmed = s.trim();
  // Normalize walk-in variants to a single label
  if (trimmed === "Walk In" || trimmed === "Direct Walk-in" || trimmed === "Direct Walk In") return "Walk-in";
  // Normalize "Others" → "Other" (DB stores plural, color map uses singular)
  if (trimmed === "Others") return "Other";
  return trimmed;
}

function getCpName(lead: any): string {
  const n = lead.cpName || lead.cp_name;
  if (!n || n === "N/A" || n === "—") return "";
  return n.trim();
}

function getLeadBudget(lead: any): string {
  return lead.salesBudget || lead.budget || "N/A";
}
function getCpCompany(lead: any): string {
  const c = lead.cpCompany || lead.cp_company || lead.cpCompanyName || lead.cp_company_name;
  if (!c || c === "N/A" || c === "—") return "";
  return String(c).trim();
}

function getBudgetSegment(lakhs: number): string {
  if (lakhs <= 0) return "Not Disclosed";
  if (lakhs < 25) return "Below ₹25L";
  if (lakhs < 50) return "₹25L - ₹50L";
  if (lakhs < 75) return "₹50L - ₹75L";
  if (lakhs < 100) return "₹75L - ₹1 Cr";
  return "Above ₹1 Cr";
}

function getLeadStatus(lead: any): string {
  if (lead.is_lost_lead) return "Lost";
  const s = lead.status;
  if (s === "Closing" || s === "Closed" || s === "Booked") return "Closing";
  if (lead.mongoVisitDate || s === "Visit Scheduled" || s === "Site Visit Done") return "Site Visit";
  if (s === "Follow-up" || s === "Contacted" || s === "Interested") return "Follow-up";
  if (s === "ASSIGNED" || s === "Assigned" || s === "Pending Assignment") return "New";
  return s || "New";
}

/** Whether a lead counts as a booking/closing for conversion metrics.
 *  Must exclude lost leads — a lead that was Closing but then marked Lost
 *  is not a successful conversion. */
function isBooking(lead: any): boolean {
  if (lead.is_lost_lead) return false;
  return lead.status === "Closing" || lead.status === "Closed" || lead.status === "Booked";
}

// ── Colors ───────────────────────────────────────────────────────────────────

const CONFIG_COLORS: Record<string, string> = {
  "2 BHK": "#7C3AED", "1 BHK": "#60A5FA", "3 BHK": "#F59E0B", "4 BHK": "#10B981",
  "Shop": "#F97316", "Office": "#EC4899", "Plot": "#14B8A6", "Other": "#94A3B8",
};

const SOURCE_COLORS: Record<string, string> = {
  CP: "#7C3AED", Website: "#60A5FA", "Digital Ads": "#F59E0B",
  "Walk-in": "#10B981", Referral: "#F97316", Other: "#94A3B8",
};

const BUDGET_COLORS = ["#7C3AED", "#60A5FA", "#F59E0B", "#10B981", "#F97316", "#94A3B8"];

const STATUS_COLORS: Record<string, string> = {
  New: "#60A5FA", "Follow-up": "#F59E0B", "Site Visit": "#10B981",
  Closing: "#7C3AED", Lost: "#EF4444", Booked: "#14B8A6",
};

// ── Main Component ───────────────────────────────────────────────────────────

export function DashboardAnalytics({ leads, theme, isDark, onViewAll }: { leads: any[]; theme: any; isDark: boolean; onViewAll?: () => void }) {
  // ── Date filter state ────────────────────────────────────────────────────
  const [dateMode, setDateMode] = useState<"week" | "month" | "custom">("month");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");

  // ── Drill-down state ─────────────────────────────────────────────────────
  const [drillFilter, setDrillFilter] = useState<{ key: string; value: string } | null>(null);
  const [recentSearch, setRecentSearch] = useState("");

  // ── Server-side analytics (primary data source) ─────────────────────────
  // Fetches pre-computed aggregations from /api/dashboard/lead-analytics.
  // Falls back to client-side computation from `leads` prop if unavailable.
  const [serverData, setServerData] = useState<any>(null);
  const [serverLoading, setServerLoading] = useState(false);
  const fetchRef = useRef(0);
  useEffect(() => {
    // Don't fetch if custom mode with incomplete dates — wait until both are set
    if (dateMode === "custom" && (!customStart || !customEnd)) {
      setServerData(null);
      setServerLoading(false);
      return;
    }
    // Validate custom range: start must not be after end
    if (dateMode === "custom" && customStart > customEnd) {
      setServerData(null);
      setServerLoading(false);
      return;
    }
    // Clear stale server data immediately so client-side fallback renders
    // correct values while the new fetch is in flight.
    setServerData(null);
    setServerLoading(true);
    const id = ++fetchRef.current;
    const qs = new URLSearchParams({ dateMode });
    if (dateMode === "custom") {
      qs.set("customStart", customStart);
      qs.set("customEnd", customEnd);
    }
    fetch(`/api/dashboard/lead-analytics?${qs}`)
      .then(r => r.ok ? r.json() : null)
      .then(j => { if (id === fetchRef.current && j?.success) setServerData(j.data); })
      .catch(() => { /* fall back to client-side */ })
      .finally(() => { if (id === fetchRef.current) setServerLoading(false); });
  }, [dateMode, customStart, customEnd]);

  // ── Date bounds (IST-aware) ─────────────────────────────────────────────
  const { start, end, label } = useMemo(() => {
    if (dateMode === "week") {
      const [s, e] = getWeekBounds();
      return { start: s, end: e, label: `${formatDateShort(s)} - ${formatDateShort(e)}` };
    }
    if (dateMode === "custom" && customStart && customEnd) {
      // Use +05:30 offset so comparison against UTC timestamps stored in DB
      // correctly resolves to IST day boundaries.
      const s = new Date(customStart + "T00:00:00+05:30");
      const e = new Date(customEnd + "T23:59:59.999+05:30");
      return { start: s, end: e, label: `${formatDateShort(s)} - ${formatDateShort(e)}` };
    }
    const [s, e] = getMonthBounds();
    return { start: s, end: e, label: `${formatDateShort(s)} - ${formatDateShort(e)}` };
  }, [dateMode, customStart, customEnd]);

  // ── Filtered leads for the selected period ───────────────────────────────
  const filtered = useMemo(() => {
    return leads.filter(l => {
      if (!l.created_at) return false;
      const d = new Date(l.created_at);
      return d >= start && d <= end;
    });
  }, [leads, start, end]);

  // ── Previous period leads for comparison ─────────────────────────────────
  const prevFiltered = useMemo(() => {
    const [ps, pe] = getPrevPeriodBounds(dateMode, start, end);
    return leads.filter(l => {
      if (!l.created_at) return false;
      const d = new Date(l.created_at);
      return d >= ps && d <= pe;
    });
  }, [leads, dateMode, start, end]);

  // ── KPI computations (server-preferred, client-fallback) ────────────────
  const _clientTotalLeads = filtered.length;
  const _clientPrevTotal = prevFiltered.length;
  const _clientBudgetLakhs = useMemo(() =>
    filtered.reduce((sum, l) => sum + parseBudgetToLakhs(getLeadBudget(l)), 0),
    [filtered]);
  const _clientPrevBudget = useMemo(() =>
    prevFiltered.reduce((sum, l) => sum + parseBudgetToLakhs(getLeadBudget(l)), 0),
    [prevFiltered]);
  const _clientCpLeads = useMemo(() => filtered.filter(l => getSource(l) === "CP").length, [filtered]);
  const _clientPrevCp = useMemo(() => prevFiltered.filter(l => getSource(l) === "CP").length, [prevFiltered]);
  const _clientTopConfig = useMemo(() => {
    const c: Record<string, number> = {};
    filtered.forEach(l => { const cfg = getConfig(l); c[cfg] = (c[cfg] || 0) + 1; });
    const entries = Object.entries(c).sort((a, b) => b[1] - a[1]);
    return entries.length > 0 ? { name: entries[0][0], count: entries[0][1], pct: Math.round((entries[0][1] / _clientTotalLeads) * 100) } : { name: "N/A", count: 0, pct: 0 };
  }, [filtered, _clientTotalLeads]);

  // Server data takes precedence — it uses SQL aggregation with proper normalization
  const sk = serverData?.kpis;
  const totalLeads = sk ? sk.totalLeads : _clientTotalLeads;
  const pctChange = sk ? sk.pctChange : (_clientPrevTotal > 0 ? Math.round(((_clientTotalLeads - _clientPrevTotal) / _clientPrevTotal) * 100) : 0);
  const totalBudgetLakhs = sk ? sk.totalBudgetLakhs : _clientBudgetLakhs;
  const budgetPctChange = sk ? sk.budgetPctChange : (_clientPrevBudget > 0 ? Math.round(((_clientBudgetLakhs - _clientPrevBudget) / _clientPrevBudget) * 100) : 0);
  const cpLeads = sk ? sk.cpLeads : _clientCpLeads;
  const cpPctChange = sk ? sk.cpPctChange : (_clientPrevCp > 0 ? Math.round(((_clientCpLeads - _clientPrevCp) / _clientPrevCp) * 100) : 0);
  const topConfig = sk ? sk.topConfig : _clientTopConfig;

  // ── Lead Trend (area chart) ──────────────────────────────────────────────
  const _clientTrend = useMemo(() => {
    const dayMs = 86400000;
    const days: { date: string; label: string; leads: number }[] = [];
    const t = new Date(start);
    while (t <= end) {
      const dayStart = new Date(t);
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(t);
      dayEnd.setHours(23, 59, 59, 999);
      const count = filtered.filter(l => {
        const d = new Date(l.created_at);
        return d >= dayStart && d <= dayEnd;
      }).length;
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      days.push({
        date: t.toISOString().slice(0, 10),
        label: `${months[t.getMonth()]} ${t.getDate()}`,
        leads: count,
      });
      t.setTime(t.getTime() + dayMs);
    }
    return days;
  }, [filtered, start, end]);
  const trendData = serverData?.trend ?? _clientTrend;

  // ── Config donut ─────────────────────────────────────────────────────────
  const _clientConfigData = useMemo(() => {
    const c: Record<string, number> = {};
    filtered.forEach(l => { const cfg = getConfig(l); c[cfg] = (c[cfg] || 0) + 1; });
    return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value }));
  }, [filtered]);
  const configData: { name: string; value: number }[] = serverData?.configDonut ?? _clientConfigData;

  // ── Source donut ─────────────────────────────────────────────────────────
  const _clientSourceData = useMemo(() => {
    const c: Record<string, number> = {};
    filtered.forEach(l => { const src = getSource(l); c[src] = (c[src] || 0) + 1; });
    return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([name, value]) => ({ name, value }));
  }, [filtered]);
  const sourceData: { name: string; value: number }[] = serverData?.sourceDonut ?? _clientSourceData;

  // ── Budget intelligence ──────────────────────────────────────────────────
  const _clientBudgetData = useMemo(() => {
    const segments = ["Above ₹1 Cr", "₹75L - ₹1 Cr", "₹50L - ₹75L", "₹25L - ₹50L", "Below ₹25L", "Not Disclosed"];
    const c: Record<string, number> = {};
    segments.forEach(s => c[s] = 0);
    filtered.forEach(l => {
      const lakhs = parseBudgetToLakhs(getLeadBudget(l));
      const seg = getBudgetSegment(lakhs);
      c[seg] = (c[seg] || 0) + 1;
    });
    return segments.map(segment => ({ segment, count: c[segment] || 0 }));
  }, [filtered]);
  const budgetData: { segment: string; count: number }[] = serverData?.budgetBars ?? _clientBudgetData;
  const budgetMax = Math.max(...budgetData.map(d => d.count), 1);

  // ── CP performance table ─────────────────────────────────────────────────
  const _clientCpPerf = useMemo(() => {
    const map: Record<string, { leads: number; budgetLakhs: number; bookings: number }> = {};
    filtered.forEach(l => {
      const cp = getCpName(l);
      if (!cp) return;
      if (!map[cp]) map[cp] = { leads: 0, budgetLakhs: 0, bookings: 0 };
      map[cp].leads++;
      map[cp].budgetLakhs += parseBudgetToLakhs(getLeadBudget(l));
      if (isBooking(l)) map[cp].bookings++;
    });
    return Object.entries(map)
      .map(([name, d]) => ({
        name,
        leads: d.leads,
        budget: formatBudgetFull(d.budgetLakhs),
        bookings: d.bookings,
        convRate: d.leads > 0 ? ((d.bookings / d.leads) * 100).toFixed(1) + "%" : "0%",
      }))
      .sort((a, b) => b.leads - a.leads)
      .slice(0, 5);
  }, [filtered]);
  const cpPerformance: { name: string; leads: number; budget: string; bookings: number; convRate: string }[] = serverData?.cpPerformance ?? _clientCpPerf;

  // ── Configuration analytics table ────────────────────────────────────────
  const _clientConfigAnalytics = useMemo(() => {
    const map: Record<string, { leads: number; budgetLakhs: number; visits: number; bookings: number }> = {};
    filtered.forEach(l => {
      const cfg = getConfig(l);
      if (!map[cfg]) map[cfg] = { leads: 0, budgetLakhs: 0, visits: 0, bookings: 0 };
      map[cfg].leads++;
      map[cfg].budgetLakhs += parseBudgetToLakhs(getLeadBudget(l));
      if (l.mongoVisitDate) map[cfg].visits++;
      if (isBooking(l)) map[cfg].bookings++;
    });
    return Object.entries(map)
      .map(([name, d]) => ({
        name,
        leads: d.leads,
        budget: formatBudgetFull(d.budgetLakhs),
        visits: d.visits,
        bookings: d.bookings,
        convRate: d.leads > 0 ? ((d.bookings / d.leads) * 100).toFixed(1) + "%" : "0%",
      }))
      .sort((a, b) => b.leads - a.leads);
  }, [filtered]);
  const configAnalytics: { name: string; leads: number; budget: string; visits?: number; bookings: number; convRate: string }[] = serverData?.configAnalytics ?? _clientConfigAnalytics;

  // ── Recent leads (drill-down aware) ──────────────────────────────────────
  const recentLeads = useMemo(() => {
    let list = [...filtered].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    if (drillFilter) {
      list = list.filter(l => {
        switch (drillFilter.key) {
          case "config": return getConfig(l) === drillFilter.value;
          case "source": return getSource(l) === drillFilter.value;
          case "budget": return getBudgetSegment(parseBudgetToLakhs(getLeadBudget(l))) === drillFilter.value;
          case "cp": return getCpName(l) === drillFilter.value;
          case "cpLeads": return getSource(l) === "CP";
          case "all": return true;
          default: return true;
        }
      });
    }
    if (recentSearch.trim()) {
      const q = recentSearch.toLowerCase();
      list = list.filter(l =>
        (l.name || "").toLowerCase().includes(q) ||
        (l.phone || "").includes(q) ||
        String(l.sr_no || "").includes(q)
      );
    }
    return list.slice(0, 50);
  }, [filtered, drillFilter, recentSearch]);

  // ── Drill handler ────────────────────────────────────────────────────────
  const drill = useCallback((key: string, value: string) => {
    setDrillFilter(prev =>
      prev?.key === key && prev?.value === value ? null : { key, value }
    );
  }, []);

  // ── Export report ────────────────────────────────────────────────────────


  // ── Style helpers ────────────────────────────────────────────────────────
  // ── Style helpers ────────────────────────────────────────────────────────
  const card = `rounded-xl border ${isDark ? "bg-[#1C1C1E] border-white/5" : "bg-white border-black/5"}`;
  const textPrimary = isDark ? "text-white" : "text-gray-900";
  const textSecondary = isDark ? "text-gray-400" : "text-gray-500";
  const textFaint = isDark ? "text-gray-500" : "text-gray-400";
  const track = isDark ? "bg-[#2C2C2E]" : "bg-gray-100";
  const ring = (on: boolean) => (on ? "ring-2 ring-purple-500" : "");

  const scopeChip = (t: string) => (
    <span className={`text-[9px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded ${isDark ? "bg-white/5 text-gray-400" : "bg-gray-100 text-gray-500"}`}>{t}</span>
  );

  const PctBadge = ({ value }: { value: number }) => (
    <span className={`inline-flex items-center gap-0.5 text-[11px] font-bold ${value >= 0 ? "text-emerald-500" : "text-red-400"}`}>
      {value >= 0 ? <FaArrowUp className="text-[8px]" /> : <FaArrowDown className="text-[8px]" />}
      {value >= 0 ? "+" : ""}{value}%
    </span>
  );

  const TrendTip = ({ active, payload, label: lbl }: any) =>
    active && payload?.length ? (
      <div className={`rounded-lg px-3 py-2 text-xs shadow-xl border ${isDark ? "bg-[#1C1C1E] border-white/10 text-white" : "bg-white border-gray-200 text-gray-900"}`}>
        <p className="font-medium text-[11px] opacity-60 mb-0.5">{lbl}</p>
        <p className="font-bold text-sm">{payload[0].value} Leads</p>
      </div>
    ) : null;

  const handleExport = useCallback(() => {
    const rows = filtered.map(l => ({
      "Lead No.": l.sr_no || l.id,
      Name: l.name || "",
      Phone: l.phone || "",
      Budget: getLeadBudget(l),
      Configuration: getConfig(l),
      Source: getSource(l),
      "Assigned To": l.assigned_to || "",
      "CP Name": getCpName(l) || "—",
      "Created Date": l.created_at ? new Date(l.created_at).toLocaleDateString("en-IN") : "",
      Status: getLeadStatus(l),
    }));
    downloadCSV(rows, `Lead_Report_${label.replace(/[^a-zA-Z0-9]/g, "_")}.csv`);
  }, [filtered, label]);

  // KPI card (button when drillable)
  const kpi = (lbl: string, value: React.ReactNode, footer: React.ReactNode, onClick?: () => void, active = false) => {
    const inner = (
      <>
        <div className="flex items-center justify-between mb-1.5">
          <span className={`text-[11px] font-semibold uppercase tracking-wider ${textSecondary}`}>{lbl}</span>
          {scopeChip("This period")}
        </div>
        <p className={`text-[26px] font-bold tracking-tight tabular-nums ${textPrimary}`}>{value}</p>
        <div className="flex items-center gap-1.5 mt-0.5 min-h-[16px]">{footer}</div>
      </>
    );
    return onClick ? (
      <button onClick={onClick} className={`${card} p-4 text-left transition-transform active:scale-[0.99] ${ring(active)}`}>{inner}</button>
    ) : (
      <div className={`${card} p-4`}>{inner}</div>
    );
  };

  // Stacked 100% bar + legend rows (replaces the two donuts)
  const renderMix = (title: string, rows: { name: string; value: number }[], colors: Record<string, string>, key: string) => (
    <div>
      <p className={`text-[10px] font-semibold uppercase tracking-wider mb-2 ${textFaint}`}>{title}</p>
      <div className={`flex h-2.5 rounded-full overflow-hidden ${track}`}>
        {rows.map(r => (
          <div key={r.name} style={{ width: `${totalLeads > 0 ? (r.value / totalLeads) * 100 : 0}%`, backgroundColor: colors[r.name] ?? "#94A3B8" }} />
        ))}
      </div>
      <div className="mt-2 space-y-0.5">
        {rows.slice(0, 5).map(r => (
          <button key={r.name} onClick={() => drill(key, r.name)}
            className={`flex items-center justify-between w-full text-left px-1 py-1 rounded hover:bg-purple-500/5 ${drillFilter?.key === key && drillFilter?.value === r.name ? "bg-purple-500/10" : ""}`}>
            <span className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full" style={{ backgroundColor: colors[r.name] ?? "#94A3B8" }} />
              <span className={`text-[12px] ${textSecondary}`}>{r.name}</span>
            </span>
            <span className={`text-[12px] font-semibold tabular-nums ${textPrimary}`}>
              {r.value} <span className={`font-normal ${textFaint}`}>· {totalLeads > 0 ? Math.round((r.value / totalLeads) * 100) : 0}%</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );

  // Data-quality counts, derived from the already-filtered leads
  // CP name → company, built from leads (server cpPerformance has no company)
  const cpCompanyByName = useMemo(() => {
    const m = new Map<string, string>();
    for (const l of leads) {
      const n = getCpName(l);
      const c = getCpCompany(l);
      if (n && c && !m.has(n)) m.set(n, c);
    }
    return m;
  }, [leads]);
  // Distinct CP companies across all leads (case-insensitive), A–Z
  const cpCompanyList = useMemo(() => {
    const seen = new Map<string, string>();
    for (const l of leads) {
      const c = getCpCompany(l);
      if (c && !seen.has(c.toLowerCase())) seen.set(c.toLowerCase(), c);
    }
    return Array.from(seen.values()).sort((a, b) => a.localeCompare(b));
  }, [leads]);
  const budgetMissing = filtered.filter(l => parseBudgetToLakhs(getLeadBudget(l)) <= 0).length;
  const configOther = filtered.filter(l => getConfig(l) === "Other").length;
  const previewLeads = recentLeads.slice(0, 10);

  const modes = [{ id: "week", label: "This Week" }, { id: "month", label: "This Month" }, { id: "custom", label: "Custom" }] as const;
  const inputCls = `text-xs px-3 py-1.5 rounded-lg border outline-none ${isDark ? "bg-[#2C2C2E] border-white/10 text-white" : "bg-white border-gray-200 text-gray-700"}`;

  return (
    <div className="space-y-3">
      {/* ── Header ─────────────────────────────────────────────────────── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className={`text-base font-bold tracking-tight ${textPrimary}`}>Lead &amp; Revenue Intelligence</h2>
          <p className={`text-[11px] mt-0.5 ${textSecondary}`}>Leads created {label}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className={`flex p-0.5 rounded-lg ${isDark ? "bg-[#2C2C2E]" : "bg-gray-100"}`}>
            {modes.map(m => (
              <button key={m.id} onClick={() => setDateMode(m.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all ${dateMode === m.id
                  ? (isDark ? "bg-[#3A3A3C] text-white shadow-sm" : "bg-white text-black shadow-sm")
                  : (isDark ? "text-gray-400 hover:text-white" : "text-gray-500 hover:text-black")}`}>
                {m.label}
              </button>
            ))}
          </div>
          {dateMode === "custom" && (
            <>
              <input type="date" value={customStart} onChange={e => setCustomStart(e.target.value)} className={inputCls} />
              <span className={`text-xs ${textSecondary}`}>to</span>
              <input type="date" value={customEnd} onChange={e => setCustomEnd(e.target.value)} className={inputCls} />
            </>
          )}
          <button onClick={handleExport} className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border hover:opacity-80 ${isDark ? "bg-[#2C2C2E] border-white/5 text-white" : "bg-white border-gray-200 text-gray-700"}`}>
            <FaFileExport className="text-[10px]" /> Export
          </button>
        </div>
      </div>

      {/* ── KPI strip ──────────────────────────────────────────────────── */}
      <div className={`grid grid-cols-2 lg:grid-cols-4 gap-3 transition-opacity ${serverLoading ? "opacity-60" : ""}`}>
        {kpi("Total Leads", totalLeads.toLocaleString("en-IN"),
          <><PctBadge value={pctChange} /><span className={`text-[10px] ${textFaint}`}>vs previous</span></>,
          () => drill("all", "all"), drillFilter?.key === "all")}
        {kpi("Lead Budget", formatBudgetFull(totalBudgetLakhs),
          <><PctBadge value={budgetPctChange} /><span className={`text-[10px] ${textFaint}`}>vs previous</span></>)}
        {kpi("CP Leads", cpLeads.toLocaleString("en-IN"),
          <><PctBadge value={cpPctChange} /><span className={`text-[10px] ${textFaint}`}>vs previous</span></>,
          () => drill("cpLeads", "CP"), drillFilter?.key === "cpLeads")}
        {kpi("Top Configuration", topConfig.name,
          <span className={`text-[11px] ${textFaint}`}>{topConfig.count} leads · {topConfig.pct}%</span>,
          () => drill("config", topConfig.name), drillFilter?.key === "config" && drillFilter?.value === topConfig.name)}
      </div>

      {/* ── Trend (8) + Source/Config mix (4) ──────────────────────────── */}
      <div className={`grid grid-cols-1 lg:grid-cols-12 gap-3 transition-opacity ${serverLoading ? "opacity-60" : ""}`}>
        <div className={`${card} p-4 lg:col-span-8`}>
          <h3 className={`text-sm font-bold ${textPrimary}`}>Lead acquisition trend</h3>
          <p className={`text-[10px] mb-3 ${textFaint}`}>New leads per day · selected period</p>
          <ResponsiveContainer width="100%" height={220}>
            <LineChart data={trendData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={isDark ? "#2a2a2a" : "#F0F0F0"} vertical={false} />
              <XAxis dataKey="label" tick={{ fill: isDark ? "#888" : "#999", fontSize: 10 }} axisLine={false} tickLine={false} interval="preserveStartEnd" minTickGap={24} />
              <YAxis width={28} tick={{ fill: isDark ? "#888" : "#999", fontSize: 10 }} axisLine={false} tickLine={false} allowDecimals={false}
                domain={[0, (max: number) => Math.max(max, 1) + 1]} />
              <RechartsTooltip content={<TrendTip />} cursor={{ stroke: "#7C3AED", strokeWidth: 1, strokeDasharray: "4 4" }} />
              <Line type="monotone" dataKey="leads" stroke="#7C3AED" strokeWidth={2}
                dot={{ r: 2.5, fill: "#7C3AED", strokeWidth: 0 }} activeDot={{ r: 5, fill: "#7C3AED", stroke: "#fff", strokeWidth: 2 }} />
            </LineChart>
          </ResponsiveContainer>
        </div>

        <div className={`${card} p-4 lg:col-span-4 space-y-4`}>
          <div>
            <h3 className={`text-sm font-bold ${textPrimary}`}>Source &amp; configuration mix</h3>
            <p className={`text-[10px] ${textFaint}`}>{totalLeads} leads this period</p>
          </div>
          {renderMix("Source", sourceData, SOURCE_COLORS, "source")}
          {renderMix("Configuration", configData, CONFIG_COLORS, "config")}
        </div>
      </div>

      {/* ── Budget / CP / Configuration ────────────────────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
        <div className={`${card} p-4 lg:col-span-4`}>
          <h3 className={`text-sm font-bold ${textPrimary}`}>Budget intelligence</h3>
          <p className={`text-[10px] mb-3 ${textFaint}`}>Leads by budget range</p>
          <div className="space-y-2.5">
            {budgetData.map(d => {
              const on = drillFilter?.key === "budget" && drillFilter?.value === d.segment;
              return (
                <button key={d.segment} onClick={() => drill("budget", d.segment)} className="flex items-center gap-3 w-full text-left group">
                  <span className={`text-[11px] w-24 flex-shrink-0 ${on ? textPrimary : textSecondary}`}>{d.segment}</span>
                  <div className={`flex-1 h-2 rounded-full overflow-hidden ${track}`}>
                    <div className="h-full rounded-full bg-[#7C3AED] group-hover:opacity-80 transition-all"
                      style={{ width: d.count > 0 ? `${Math.max((d.count / budgetMax) * 100, 3)}%` : "0%" }} />
                  </div>
                  <span className={`text-[11px] font-semibold w-16 text-right tabular-nums ${textPrimary}`}>
                    {d.count} <span className={`font-normal ${textFaint}`}>({totalLeads > 0 ? Math.round((d.count / totalLeads) * 100) : 0}%)</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className={`${card} p-4 lg:col-span-4`}>
          <h3 className={`text-sm font-bold ${textPrimary}`}>Channel partner performance</h3>
          <p className={`text-[10px] mb-3 ${textFaint}`}>Contribution and conversion by CP</p>
          {cpPerformance.length === 0 ? (
            <p className={`text-xs py-6 text-center ${textFaint}`}>No CP leads in this period</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className={`text-[10px] font-semibold uppercase tracking-wider border-b ${textFaint} ${isDark ? "border-white/5" : "border-gray-100"}`}>
                    <th className="pb-2">CP Name</th><th className="pb-2">CP Company</th><th className="pb-2 text-right">Leads</th>
                    <th className="pb-2 text-right">Book.</th><th className="pb-2 text-right">Conv.</th>
                  </tr>
                </thead>
                <tbody>
                  {cpPerformance.map(cp => (
                    <tr key={cp.name} onClick={() => drill("cp", cp.name)}
                      className={`cursor-pointer hover:bg-purple-500/5 ${drillFilter?.key === "cp" && drillFilter?.value === cp.name ? "bg-purple-500/10" : ""}`}>
                      <td className={`py-2 text-[12px] font-medium truncate max-w-[110px] ${textPrimary}`}>{cp.name}</td>
                      <td className={`py-2 text-[12px] truncate max-w-[120px] ${textSecondary}`}>{cpCompanyByName.get(cp.name) || "—"}</td>
                      <td className={`py-2 text-[12px] text-right tabular-nums ${textPrimary}`}>{cp.leads}</td>
                      <td className={`py-2 text-[12px] text-right tabular-nums ${textSecondary}`}>{cp.budget}</td>
                      <td className={`py-2 text-[12px] text-right tabular-nums ${textPrimary}`}>{cp.bookings}</td>
                      <td className={`py-2 text-[12px] text-right tabular-nums ${textSecondary}`}>{cp.convRate}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className={`${card} p-4 lg:col-span-4`}>
          <h3 className={`text-sm font-bold ${textPrimary}`}>Configuration analytics</h3>
          <p className={`text-[10px] mb-3 ${textFaint}`}>Demand and conversion by configuration</p>
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className={`text-[10px] font-semibold uppercase tracking-wider border-b ${textFaint} ${isDark ? "border-white/5" : "border-gray-100"}`}>
                  <th className="pb-2">Config</th><th className="pb-2 text-right">Leads</th><th className="pb-2 text-right">Budget</th>
                  <th className="pb-2 text-right">Visits</th><th className="pb-2 text-right">Book.</th><th className="pb-2 text-right">Conv.</th>
                </tr>
              </thead>
              <tbody>
                {configAnalytics.slice(0, 6).map(c => (
                  <tr key={c.name} onClick={() => drill("config", c.name)}
                    className={`cursor-pointer hover:bg-purple-500/5 ${drillFilter?.key === "config" && drillFilter?.value === c.name ? "bg-purple-500/10" : ""}`}>
                    <td className={`py-2 text-[12px] font-medium ${textPrimary}`}>{c.name}</td>
                    <td className={`py-2 text-[12px] text-right tabular-nums ${textPrimary}`}>{c.leads}</td>
                    <td className={`py-2 text-[12px] text-right tabular-nums ${textSecondary}`}>{c.budget}</td>
                    <td className={`py-2 text-[12px] text-right tabular-nums ${textPrimary}`}>{c.visits ?? 0}</td>
                    <td className={`py-2 text-[12px] text-right tabular-nums ${textPrimary}`}>{c.bookings}</td>
                    <td className={`py-2 text-[12px] text-right tabular-nums ${textSecondary}`}>{c.convRate}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* ── Recent leads preview (8) + Data quality (4) ────────────────── */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
        <div className={`${card} overflow-hidden lg:col-span-8 lg:row-span-2`}>
          <div className={`px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b ${isDark ? "border-white/5" : "border-gray-100"}`}>
            <div>
              <h3 className={`text-sm font-bold ${textPrimary}`}>Recent leads</h3>
              <p className={`text-[10px] ${textFaint}`}>Showing {previewLeads.length} of {recentLeads.length}{recentLeads.length >= 50 ? "+" : ""}</p>
            </div>
            <div className="flex items-center gap-2">
              {drillFilter && (
                <button onClick={() => setDrillFilter(null)}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-purple-500/10 text-purple-500 hover:bg-purple-500/20">
                  <FaTimes className="text-[8px]" />
                  {drillFilter.key === "all" ? "All Leads" : `${drillFilter.key}: ${drillFilter.value}`}
                </button>
              )}
              <div className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border ${isDark ? "bg-[#2C2C2E] border-white/5" : "bg-gray-50 border-gray-200"}`}>
                <FaSearch className={`text-[10px] ${textFaint}`} />
                <input type="text" value={recentSearch} onChange={e => setRecentSearch(e.target.value)}
                  placeholder="Search name, phone or lead no."
                  className={`bg-transparent outline-none text-xs w-44 ${textPrimary}`} />
              </div>
              {onViewAll && (
                <button onClick={onViewAll} className="text-[11px] font-semibold text-purple-500 hover:underline whitespace-nowrap">View all →</button>
              )}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left min-w-[760px]">
              <thead>
                <tr className={`text-[10px] font-semibold uppercase tracking-wider border-b ${isDark ? "border-white/5 text-gray-500" : "border-gray-100 text-gray-400"}`}>
                  <th className="px-4 py-2.5">No.</th><th className="px-4 py-2.5">Lead</th><th className="px-4 py-2.5">Budget</th>
                  <th className="px-4 py-2.5">Config</th><th className="px-4 py-2.5">Source</th><th className="px-4 py-2.5">Assigned</th>
                  <th className="px-4 py-2.5">CP</th><th className="px-4 py-2.5">Created</th><th className="px-4 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody>
                {previewLeads.length === 0 ? (
                  <tr><td colSpan={9} className={`px-4 py-8 text-center text-xs ${textFaint}`}>No leads found for this filter</td></tr>
                ) : previewLeads.map(lead => {
                  const status = getLeadStatus(lead);
                  const statusColor = STATUS_COLORS[status] ?? "#94A3B8";
                  return (
                    <tr key={lead.id} className={`border-b hover:bg-purple-500/5 ${isDark ? "border-white/5" : "border-gray-50"}`}>
                      <td className={`px-4 py-2.5 text-[11px] font-mono tabular-nums ${textSecondary}`}>BD-{lead.sr_no || lead.id}</td>
                      <td className={`px-4 py-2.5 text-[12px] font-medium ${textPrimary}`}>{lead.name || "—"}</td>
                      <td className={`px-4 py-2.5 text-[11px] font-semibold tabular-nums ${textPrimary}`}>{getLeadBudget(lead)}</td>
                      <td className={`px-4 py-2.5 text-[11px] ${textPrimary}`}>{getConfig(lead)}</td>
                      <td className="px-4 py-2.5">
                        <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-md ${getSource(lead) === "CP" ? "bg-purple-500/10 text-purple-500" : isDark ? "bg-white/5 text-gray-300" : "bg-gray-100 text-gray-600"}`}>{getSource(lead)}</span>
                      </td>
                      <td className={`px-4 py-2.5 text-[11px] ${textSecondary}`}>{lead.assigned_to || "—"}</td>
                      <td className={`px-4 py-2.5 text-[11px] ${textSecondary}`}>{getCpName(lead) || "—"}</td>
                      <td className={`px-4 py-2.5 text-[11px] tabular-nums ${textSecondary}`}>
                        {lead.created_at ? new Date(lead.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "—"}
                      </td>
                      <td className="px-4 py-2.5">
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-md" style={{ backgroundColor: statusColor + "18", color: statusColor }}>{status}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className={`${card} p-4 lg:col-span-4`}>
          <div className="flex items-center justify-between mb-1.5">
            <span className={`text-[11px] font-semibold uppercase tracking-wider ${textSecondary}`}>CP companies registered</span>
            {scopeChip("All time")}
          </div>
          <p className={`text-[26px] font-bold tracking-tight tabular-nums ${textPrimary}`}>{cpCompanyList.length}</p>
          <div className={`mt-3 pt-2 border-t max-h-[170px] overflow-y-auto ${isDark ? "border-white/5" : "border-gray-100"}`}>
            {cpCompanyList.length === 0 ? (
              <p className={`text-xs py-4 text-center ${textFaint}`}>No CP companies on record</p>
            ) : cpCompanyList.map(name => (
              <div key={name} className={`py-1.5 text-[12px] truncate ${textPrimary}`} title={name}>{name}</div>
            ))}
          </div>
        </div>

        <div className={`${card} p-4 lg:col-span-4`}>
          <h3 className={`text-sm font-bold ${textPrimary}`}>Data quality</h3>
          <p className={`text-[10px] mb-2 ${textFaint}`}>Leads in this period needing cleanup</p>
          {[
            { label: "Budget missing or unreadable", n: budgetMissing, key: "budget", value: "Not Disclosed" },
            { label: "Configuration “Other”", n: configOther, key: "config", value: "Other" },
          ].map(it => (
            <button key={it.label} onClick={() => drill(it.key, it.value)}
              className={`flex items-center justify-between w-full py-2.5 border-b last:border-0 text-left hover:bg-purple-500/5 ${isDark ? "border-white/5" : "border-gray-100"}`}>
              <span className="flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${it.n > 0 ? "bg-amber-500" : "bg-emerald-500"}`} />
                <span className={`text-[12px] ${textSecondary}`}>{it.label}</span>
              </span>
              <span className={`text-[13px] font-bold tabular-nums ${textPrimary}`}>{it.n}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** "Manager Workload" — active leads per sales manager. */
export function ManagerWorkloadChart({ managerStats, theme, isDark }: { managerStats: any[]; theme: any; isDark: boolean }) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <BarChart data={managerStats} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke={isDark ? "#2a2a2a" : "#E5E7EB"} vertical={false} />
        <XAxis dataKey="name" stroke={theme.legendColor} fontSize={11} tickLine={false} axisLine={false} />
        <YAxis stroke={theme.legendColor} fontSize={11} tickLine={false} axisLine={false} allowDecimals={false} />
        <RechartsTooltip
          cursor={{ fill: "transparent" }}
          contentStyle={{ backgroundColor: theme.tooltipBg, border: theme.tooltipBorder, borderRadius: "8px", color: theme.tooltipColor, boxShadow: theme.tooltipShadow }}
          itemStyle={{ color: theme.tooltipColor }}
        />
        <Bar dataKey="activeLeads" radius={[4, 4, 0, 0]} barSize={45}>
          {managerStats.map((_: any, i: number) => <Cell key={i} fill={theme.chartColors[i % theme.chartColors.length]} />)}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/** "Site Visits" — upcoming visits by manager, pie plus its own legend list. */
export function SiteVisitsChart({ pieData, theme, visitColors }: { pieData: any[]; theme: any; visitColors: string[] }) {
  return (
    <div className="flex flex-col h-full">
      <ResponsiveContainer width="100%" height={180}>
        <PieChart>
          <Pie data={pieData} dataKey="siteVisits" nameKey="name" cx="50%" cy="50%" outerRadius={80} paddingAngle={3}>
            {pieData.map((_: any, i: number) => <Cell key={i} fill={visitColors[i % visitColors.length]} />)}
          </Pie>
          <RechartsTooltip cursor={{ fill: "transparent" }} contentStyle={{ backgroundColor: theme.tooltipBg, border: theme.tooltipBorder, borderRadius: "8px", color: theme.tooltipColor }} />
        </PieChart>
      </ResponsiveContainer>
      <div className="flex flex-col gap-1.5 mt-2 overflow-y-auto max-h-[100px]">
        {pieData.map((entry: any, i: number) => (
          <div key={entry.name} className="flex items-center justify-between text-xs">
            <div className="flex items-center gap-2">
              <div className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ backgroundColor: visitColors[i % visitColors.length] }} />
              <span className={`truncate max-w-[100px] ${theme.textMuted}`}>{entry.name}</span>
            </div>
            <span className={`font-bold ${theme.text}`}>{entry.siteVisits}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
