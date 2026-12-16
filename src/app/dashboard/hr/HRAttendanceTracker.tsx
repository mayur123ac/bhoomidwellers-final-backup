"use client";

import { useState, useEffect, useCallback } from "react";
import { IoRefreshOutline, IoCalendarOutline, IoSearchOutline } from "react-icons/io5";
import { FaCircle, FaUserCheck, FaUserTimes, FaClock, FaUsers } from "react-icons/fa";

const IST = "Asia/Kolkata";
const fmtTime = new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", timeZone: IST, hour12: true });

function formatDuration(seconds: number): string {
  if (!seconds || seconds < 0) return "—";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h === 0) return `${m}m`;
  return `${h}h ${m}m`;
}

function StatusPill({ status, isDark }: { status: string; isDark: boolean }) {
  const s = status.toLowerCase();
  let cls = "";
  let dot = "";
  if (s.includes("present")) {
    cls = isDark ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30" : "bg-emerald-100 text-emerald-700 border-emerald-200";
    dot = "bg-emerald-400";
  } else if (s === "absent") {
    cls = isDark ? "bg-red-500/15 text-red-400 border-red-500/30" : "bg-red-100 text-red-700 border-red-200";
    dot = "bg-red-400";
  } else if (s === "pending") {
    cls = isDark ? "bg-amber-500/15 text-amber-400 border-amber-500/30" : "bg-amber-100 text-amber-700 border-amber-200";
    dot = "bg-amber-400";
  } else {
    cls = isDark ? "bg-gray-500/15 text-gray-400 border-gray-500/30" : "bg-gray-100 text-gray-500 border-gray-200";
    dot = "bg-gray-400";
  }
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold border ${cls}`}>
      <FaCircle className={`text-[6px] ${dot}`} />
      {status}
    </span>
  );
}

interface LiveWorkforce {
  active: number;
  idle: number;
  offline: number;
  logged_out: number;
}

export default function HRAttendanceTracker({ isDark, liveWorkforce }: { isDark: boolean; liveWorkforce?: LiveWorkforce }) {
  const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: IST }).format(new Date());
  const [date, setDate] = useState(todayIst);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [orgFilter, setOrgFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (d: string, silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);
    try {
      const res = await fetch(`/api/hr/attendance?date=${d}`);
      const json = await res.json();
      if (json.success) setData(json.data);
    } catch {}
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => { load(date); }, [date, load]);

  // 15s auto-refresh when viewing today
  useEffect(() => {
    if (date !== todayIst) return;
    const id = setInterval(() => load(date, true), 15000);
    return () => clearInterval(id);
  }, [date, todayIst, load]);

  const rows: any[] = data?.rows ?? [];
  const summary: any[] = data?.summary ?? [];

  // Distinct orgs for filter
  const orgs = Array.from(new Set(rows.map((r: any) => r.orgId))).map((id: any) => ({
    id,
    name: rows.find((r: any) => r.orgId === id)?.orgName ?? id,
  }));

  // Filter + search
  const filtered = rows.filter((r: any) => {
    if (orgFilter !== "all" && r.orgId !== orgFilter) return false;
    if (statusFilter !== "all") {
      const st = r.attendanceStatus.toLowerCase();
      if (statusFilter === "present" && !st.includes("present")) return false;
      if (statusFilter === "absent" && st !== "absent") return false;
      if (statusFilter === "pending" && st !== "pending") return false;
    }
    if (search) {
      const q = search.toLowerCase();
      return r.employeeName.toLowerCase().includes(q) || r.role.toLowerCase().includes(q) || r.orgName.toLowerCase().includes(q);
    }
    return true;
  });

  // Totals across filtered
  const totalPresent = filtered.filter((r: any) => r.attendanceStatus.toLowerCase().includes("present")).length;
  const totalAbsent = filtered.filter((r: any) => r.attendanceStatus.toLowerCase() === "absent").length;
  const totalPending = filtered.filter((r: any) => r.attendanceStatus.toLowerCase() === "pending").length;

  const card = isDark ? "bg-[#1C1C1E] border border-[#38383A]" : "bg-white border border-[#E5E5EA] shadow-sm";
  const surface = isDark ? "bg-[#2C2C2E]" : "bg-[#F2F2F7]";
  const textPrimary = isDark ? "text-white" : "text-[#1D1D1F]";
  const textMuted = isDark ? "text-[#98989D]" : "text-[#6E6E73]";
  const divider = isDark ? "border-[#38383A]" : "border-[#E5E5EA]";
  const inputCls = isDark
    ? "bg-[#2C2C2E] border-[#48484A] text-white placeholder-[#636366]"
    : "bg-white border-[#D1D1D6] text-[#1D1D1F] placeholder-[#AEAEB2]";

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <p className={`text-[10px] font-bold uppercase tracking-[0.2em] mb-1 ${isDark ? "text-emerald-400" : "text-emerald-600"}`}>HR Dashboard</p>
          <h2 className={`text-xl font-black ${textPrimary}`}>Attendance Tracker</h2>
          <p className={`text-sm mt-0.5 ${textMuted}`}>
            {data?.isToday ? "Today's attendance" : `Attendance for ${date}`} — all organizations
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {/* Date picker */}
          <div className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-sm ${inputCls}`}>
            <IoCalendarOutline className="shrink-0" />
            <input
              type="date"
              value={date}
              max={todayIst}
              onChange={(e) => setDate(e.target.value)}
              className={`bg-transparent border-none outline-none text-sm ${textPrimary}`}
            />
          </div>
          <button
            onClick={() => load(date, true)}
            disabled={refreshing}
            className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-sm font-medium transition ${
              isDark
                ? "bg-[#2C2C2E] border-[#48484A] text-white hover:bg-[#38383A]"
                : "bg-white border-[#D1D1D6] text-[#1D1D1F] hover:bg-[#F2F2F7]"
            }`}
          >
            <IoRefreshOutline className={refreshing ? "animate-spin" : ""} />
            Refresh
          </button>
        </div>
      </div>

      {/* Live session KPIs — today only */}
      {data?.isToday && liveWorkforce && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: "Active", value: liveWorkforce.active, color: isDark ? "text-emerald-400" : "text-emerald-600", sub: "In session now" },
            { label: "Idle", value: liveWorkforce.idle, color: isDark ? "text-amber-400" : "text-amber-600", sub: "No activity >5m" },
            { label: "Logged Out", value: liveWorkforce.logged_out, color: isDark ? "text-blue-400" : "text-blue-600", sub: "Ended session" },
            { label: "Offline", value: liveWorkforce.offline, color: isDark ? "text-gray-400" : "text-gray-500", sub: "No session today" },
          ].map((k) => (
            <div key={k.label} className={`rounded-2xl p-4 flex flex-col gap-0.5 ${card}`}>
              <span className={`text-[9px] font-bold uppercase tracking-widest ${textMuted}`}>{k.label}</span>
              <span className={`text-2xl font-black ${k.color}`}>{k.value}</span>
              <span className={`text-[10px] ${textMuted}`}>{k.sub}</span>
            </div>
          ))}
        </div>
      )}

      {/* KPI bar */}
      {!loading && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: "Total", value: filtered.length, icon: FaUsers, color: isDark ? "text-blue-400" : "text-blue-600" },
            { label: "Present", value: totalPresent, icon: FaUserCheck, color: isDark ? "text-emerald-400" : "text-emerald-600" },
            { label: "Absent", value: totalAbsent, icon: FaUserTimes, color: isDark ? "text-red-400" : "text-red-600" },
            { label: "Pending", value: totalPending, icon: FaClock, color: isDark ? "text-amber-400" : "text-amber-600" },
          ].map((k) => (
            <div key={k.label} className={`rounded-2xl p-4 flex flex-col gap-1 ${card}`}>
              <span className={`text-[10px] font-bold uppercase tracking-widest ${textMuted}`}>{k.label}</span>
              <span className={`text-2xl font-black ${k.color}`}>{k.value}</span>
            </div>
          ))}
        </div>
      )}

      {/* Per-org summary chips */}
      {!loading && summary.length > 1 && (
        <div className={`rounded-2xl p-4 ${card}`}>
          <p className={`text-xs font-bold uppercase tracking-widest mb-3 ${textMuted}`}>By Organization</p>
          <div className="flex flex-wrap gap-2">
            {summary.map((s: any) => (
              <div key={s.orgId} className={`rounded-xl px-3 py-2 text-xs flex gap-3 items-center ${surface}`}>
                <span className={`font-semibold ${textPrimary}`}>{s.orgName}</span>
                <span className={`${isDark ? "text-emerald-400" : "text-emerald-600"} font-bold`}>{s.present} P</span>
                <span className={`${isDark ? "text-red-400" : "text-red-600"} font-bold`}>{s.absent} A</span>
                {s.pending > 0 && (
                  <span className={`${isDark ? "text-amber-400" : "text-amber-600"} font-bold`}>{s.pending} ?</span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-2">
        <div className={`flex items-center gap-2 px-3 py-2 rounded-xl border flex-1 ${inputCls}`}>
          <IoSearchOutline className={textMuted} />
          <input
            type="text"
            placeholder="Search employees…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className={`bg-transparent border-none outline-none text-sm w-full ${textPrimary} placeholder-[#AEAEB2]`}
          />
        </div>
        {orgs.length > 1 && (
          <select
            value={orgFilter}
            onChange={(e) => setOrgFilter(e.target.value)}
            className={`px-3 py-2 rounded-xl border text-sm outline-none ${inputCls}`}
          >
            <option value="all">All Organizations</option>
            {orgs.map((o: any) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>
        )}
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className={`px-3 py-2 rounded-xl border text-sm outline-none ${inputCls}`}
        >
          <option value="all">All Statuses</option>
          <option value="present">Present</option>
          <option value="absent">Absent</option>
          <option value="pending">Pending</option>
        </select>
      </div>

      {/* Table */}
      <div className={`rounded-2xl overflow-hidden ${card}`}>
        {loading ? (
          <div className="p-10 flex justify-center">
            <div className={`w-6 h-6 rounded-full border-2 border-t-transparent animate-spin ${isDark ? "border-emerald-400" : "border-emerald-600"}`} />
          </div>
        ) : filtered.length === 0 ? (
          <div className={`p-10 text-center text-sm ${textMuted}`}>No employees match the selected filters.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className={`border-b text-[10px] font-bold uppercase tracking-widest ${divider} ${textMuted}`}>
                  <th className="px-4 py-3 text-left w-8">#</th>
                  {orgs.length > 1 && <th className="px-4 py-3 text-left">Organization</th>}
                  <th className="px-4 py-3 text-left">Employee</th>
                  <th className="px-4 py-3 text-left">Role</th>
                  <th className="px-4 py-3 text-left">Status</th>
                  <th className="px-4 py-3 text-left">Login</th>
                  <th className="px-4 py-3 text-left">Logout</th>
                  <th className="px-4 py-3 text-left">Working Hours</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((r: any, i: number) => (
                  <tr key={r.employeeId} className={`border-b transition-colors ${divider} ${isDark ? "hover:bg-[#2C2C2E]" : "hover:bg-[#F9F9FB]"}`}>
                    <td className={`px-4 py-3 ${textMuted}`}>{i + 1}</td>
                    {orgs.length > 1 && (
                      <td className={`px-4 py-3 text-xs font-medium ${textMuted}`}>{r.orgName}</td>
                    )}
                    <td className={`px-4 py-3 font-semibold ${textPrimary}`}>{r.employeeName}</td>
                    <td className={`px-4 py-3 ${textMuted}`}>{r.role}</td>
                    <td className="px-4 py-3">
                      <StatusPill status={r.attendanceStatus} isDark={isDark} />
                      {r.stillActive && (
                        <span className={`ml-1.5 text-[9px] font-bold uppercase tracking-wide ${isDark ? "text-emerald-400" : "text-emerald-600"}`}>Live</span>
                      )}
                    </td>
                    <td className={`px-4 py-3 ${textMuted}`}>
                      {r.loginTime ? fmtTime.format(new Date(r.loginTime)) : "—"}
                    </td>
                    <td className={`px-4 py-3 ${textMuted}`}>
                      {r.logoutTime ? fmtTime.format(new Date(r.logoutTime)) : (r.stillActive ? <span className={isDark ? "text-emerald-400" : "text-emerald-600"}>Active</span> : "—")}
                    </td>
                    <td className={`px-4 py-3 font-mono text-xs ${textMuted}`}>
                      {formatDuration(r.workedSeconds)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
