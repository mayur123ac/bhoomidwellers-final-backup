
"use client";

/**
 * HREmployeeDirectory — Cross-organization employee directory.
 * Shows employees from every organization the HR user is authorized to access.
 * Supports org, role, status, and free-text search filters.
 */

import { useEffect, useState, useCallback } from "react";
import HREmployeeDetail from "./HREmployeeDetail";
import AddEmployeeForm from "@/components/hr/AddEmployeeForm";

interface Employee {
  id: number;
  name: string;
  email: string;
  role: string;
  designation: string | null;
  department: string | null;
  employeeCode: string | null;
  joiningDate: string | null;
  employmentStatus: string | null;
  isActive: boolean;
  organizationId: string;
  organizationName: string;
  reportingManager: string | null;
  profileComplete: boolean;
  docsTotal: number;
  docsFulfilled: number;
}

interface Organization {
  id: string;
  name: string;
}

export default function HREmployeeDirectory({ isDark }: { isDark: boolean }) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [orgFilter, setOrgFilter] = useState("");
  const [roleFilter, setRoleFilter] = useState("");
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  // Drill-down
  const [selectedEmp, setSelectedEmp] = useState<{ id: number; name: string } | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [deleting, setDeleting] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Employee | null>(null);
  const [editEmp, setEditEmp] = useState<Employee | null>(null);
  const [editForm, setEditForm] = useState({ name: "", email: "", role: "" });
  const [editSaving, setEditSaving] = useState(false);

  const textSec = isDark ? "text-[#98989D]" : "text-[#86868B]";
  const textPri = isDark ? "text-white" : "text-[#1D1D1F]";
  const card = isDark ? "bg-[#1C1C1E] border border-[#38383A]" : "bg-white border border-[#E5E5EA] shadow-sm";
  const inputCls = `rounded-xl px-3 py-2 text-xs font-medium border outline-none ${isDark
      ? "bg-[#2C2C2E] border-[#38383A] text-white placeholder:text-[#58585A]"
      : "bg-white border-[#D1D1D6] text-[#1D1D1F] placeholder:text-[#C7C7CC]"
    }`;

  // Fetch org list once on mount for the filter dropdown
  useEffect(() => {
    fetch("/api/hr/organizations")
      .then((r) => r.json())
      .then((j) => { if (j.success) setOrgs(j.data.organizations); })
      .catch(() => {/* non-fatal */ });
  }, []);

  const fetchEmployees = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({ page: String(page), limit: "50" });
      if (search.trim()) params.set("search", search.trim());
      if (statusFilter) params.set("status", statusFilter);
      if (orgFilter) params.set("organization_id", orgFilter);
      if (roleFilter) params.set("role", roleFilter);

      const res = await fetch(`/api/hr/employees?${params}`);
      const j = await res.json();
      if (!res.ok) throw new Error(j.message ?? "Failed to load employees.");
      setEmployees(j.data.employees);
      setTotal(j.data.pagination.total);
      setTotalPages(j.data.pagination.totalPages);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [page, search, statusFilter, orgFilter, roleFilter]);

  useEffect(() => { fetchEmployees(); }, [fetchEmployees]);

  const resetPage = () => setPage(1);

  const openEdit = (emp: Employee) => {
    setEditEmp(emp);
    setEditForm({ name: emp.name, email: emp.email, role: emp.role });
  };

  const handleEdit = useCallback(async () => {
    if (!editEmp) return;
    setEditSaving(true);
    try {
      const res = await fetch("/api/hr/employees", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: editEmp.id,
          organization_id: editEmp.organizationId,
          editData: { name: editForm.name, email: editForm.email, role: editForm.role },
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setEditEmp(null);
        fetchEmployees();
      } else {
        alert(data.message || "Failed to update employee.");
      }
    } catch (err: any) {
      alert(err.message || "Network error.");
    } finally {
      setEditSaving(false);
    }
  }, [editEmp, editForm, fetchEmployees]);

  const handleToggleStatus = useCallback(async (emp: Employee) => {
    try {
      const res = await fetch("/api/hr/employees", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: emp.id,
          organization_id: emp.organizationId,
          isActive: !emp.isActive,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        fetchEmployees();
      } else {
        alert(data.message || "Failed to update status.");
      }
    } catch (err: any) {
      alert(err.message || "Network error.");
    }
  }, [fetchEmployees]);

  const handleDelete = useCallback(async (emp: Employee) => {
    setDeleting(emp.id);
    try {
      const res = await fetch("/api/hr/employees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: emp.id, organization_id: emp.organizationId }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setConfirmDelete(null);
        fetchEmployees();
      } else {
        alert(data.message || "Failed to delete employee.");
      }
    } catch (err: any) {
      alert(err.message || "Network error.");
    } finally {
      setDeleting(null);
    }
  }, [fetchEmployees]);

  const isFiltered = !!(search || statusFilter || orgFilter || roleFilter);

  if (selectedEmp) {
    return (
      <HREmployeeDetail
        employeeId={selectedEmp.id}
        employeeName={selectedEmp.name}
        isDark={isDark}
        onBack={() => setSelectedEmp(null)}
      />
    );
  }

  const capitalize = (s: string | null) =>
    s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, " ") : "—";

  const orgColor = (name: string) => {
    const colors = [
      "bg-blue-500/15 text-blue-400",
      "bg-purple-500/15 text-purple-400",
      "bg-orange-500/15 text-orange-400",
      "bg-pink-500/15 text-pink-400",
      "bg-cyan-500/15 text-cyan-400",
      "bg-indigo-500/15 text-indigo-400",
    ];
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
    return colors[Math.abs(hash) % colors.length];
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className={`text-[10px] font-bold uppercase tracking-[0.2em] mb-1 ${isDark ? "text-emerald-400" : "text-emerald-600"}`}>
            HR Panel
          </p>
          <h2 className={`text-xl font-black ${textPri}`}>Employee Directory</h2>
          <p className={`text-sm mt-0.5 ${textSec}`}>
            {loading ? "Loading…" : `${total.toLocaleString()} employee${total !== 1 ? "s" : ""} across ${orgs.length} organization${orgs.length !== 1 ? "s" : ""}`}
            {isFiltered && <span className="ml-1 text-emerald-400 font-semibold">· filtered</span>}
          </p>
        </div>
        <button
          onClick={() => setShowAddForm(f => !f)}
          className={`shrink-0 px-4 py-2 rounded-full text-[13px] font-semibold tracking-wide transition-all cursor-pointer flex items-center gap-2 ${showAddForm
              ? isDark ? "bg-[#2C2C2E] text-[#98989D] border border-[#38383A]" : "bg-gray-100 text-gray-500 border border-gray-200"
              : "bg-[#9E217B] text-white shadow-[0_2px_8px_rgba(158,33,123,0.24)] hover:shadow-[0_4px_12px_rgba(158,33,123,0.36)]"
            }`}
        >
          {showAddForm ? "Cancel" : "+ Add Employee"}
        </button>
      </div>

      {showAddForm && (
        <AddEmployeeForm
          isDark={isDark}
          organizations={orgs}
          onCreated={() => { fetchEmployees(); }}
        />
      )}

      {error && (
        <div className="rounded-xl p-3 text-sm font-medium bg-red-500/10 border border-red-500/30 text-red-400">
          {error}
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Search */}
        <input
          className={`${inputCls} w-64`}
          placeholder="Search name, email, or ID…"
          value={search}
          onChange={(e) => { setSearch(e.target.value); resetPage(); }}
        />

        {/* Organization filter */}
        <select
          className={inputCls}
          value={orgFilter}
          onChange={(e) => { setOrgFilter(e.target.value); resetPage(); }}
        >
          <option value="">All Organizations</option>
          {orgs.map((o) => (
            <option key={o.id} value={o.id}>{o.name}</option>
          ))}
        </select>

        {/* Status filter */}
        <select
          className={inputCls}
          value={statusFilter}
          onChange={(e) => { setStatusFilter(e.target.value); resetPage(); }}
        >
          <option value="">All Status</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
        </select>

        {/* Role filter */}
        <select
          className={inputCls}
          value={roleFilter}
          onChange={(e) => { setRoleFilter(e.target.value); resetPage(); }}
        >
          <option value="">All Roles</option>
          <option value="admin">Admin</option>
          <option value="hr">HR</option>
          <option value="sales manager">Sales Manager</option>
          <option value="site head">Site Head</option>
          <option value="receptionist">Receptionist</option>
          <option value="sourcing manager">Sourcing Manager</option>
        </select>

        {/* Clear filters */}
        {isFiltered && (
          <button
            onClick={() => { setSearch(""); setStatusFilter(""); setOrgFilter(""); setRoleFilter(""); resetPage(); }}
            className={`px-3 py-2 rounded-xl text-xs font-semibold border cursor-pointer transition-colors ${isDark
                ? "border-[#38383A] text-[#98989D] hover:border-red-500/50 hover:text-red-400"
                : "border-[#D1D1D6] text-[#86868B] hover:border-red-300 hover:text-red-500"
              }`}
          >
            Clear filters
          </button>
        )}
      </div>

      {/* Table */}
      {loading ? (
        <div className={`rounded-2xl animate-pulse h-64 ${isDark ? "bg-[#1C1C1E]" : "bg-gray-100"}`} />
      ) : employees.length === 0 ? (
        <div className={`rounded-2xl p-10 text-center border border-dashed ${isDark ? "border-[#38383A] bg-[#1C1C1E]" : "border-[#D1D1D6] bg-white"}`}>
          <p className={`text-sm ${textSec}`}>
            {isFiltered ? "No employees match the current filters." : "No employees found."}
          </p>
        </div>
      ) : (
        <div className={`rounded-2xl overflow-hidden border ${isDark ? "border-[#38383A]" : "border-[#E5E5EA]"}`}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className={isDark ? "bg-[#1C1C1E] text-[#98989D]" : "bg-[#F5F5F7] text-[#86868B]"}>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Employee</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Organization</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">ID</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Role</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Designation</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Joining Date</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Status</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Docs</th>
                  <th className="text-left text-[10px] font-bold uppercase tracking-wider px-4 py-3 whitespace-nowrap">Actions</th>
                </tr>
              </thead>
              <tbody>
                {employees.map((emp, i) => (
                  <tr
                    key={emp.id}
                    onClick={() => setSelectedEmp({ id: emp.id, name: emp.name })}
                    className={`border-t cursor-pointer transition-colors ${isDark ? "border-[#2C2C2E] hover:bg-[#1C1C1E]" : "border-[#F5F5F7] hover:bg-gray-50"
                      } ${i % 2 === 0
                        ? isDark ? "bg-[#0A0A0A]" : "bg-white"
                        : isDark ? "bg-[#111]" : "bg-[#FAFAFA]"
                      }`}
                  >
                    {/* Employee name + email */}
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2">
                        <div className="w-7 h-7 rounded-full flex items-center justify-center text-[11px] font-bold text-white flex-shrink-0 bg-emerald-600">
                          {emp.name.charAt(0).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <p className={`text-xs font-semibold truncate max-w-[140px] ${textPri}`}>{emp.name}</p>
                          <p className={`text-[10px] truncate max-w-[140px] ${textSec}`}>{emp.email}</p>
                        </div>
                      </div>
                    </td>

                    {/* Organization badge */}
                    <td className="px-4 py-3">
                      <span className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold whitespace-nowrap ${orgColor(emp.organizationName || "")}`}>
                        {emp.organizationName || "—"}
                      </span>
                    </td>

                    <td className={`px-4 py-3 text-xs font-mono ${textSec}`}>{emp.id}</td>
                    <td className={`px-4 py-3 text-xs ${textSec}`}>{capitalize(emp.role)}</td>
                    <td className={`px-4 py-3 text-xs ${textSec}`}>{emp.designation || "—"}</td>

                    <td className={`px-4 py-3 text-xs font-mono ${textSec}`}>
                      {emp.joiningDate
                        ? new Date(emp.joiningDate + "T00:00:00").toLocaleDateString("en-IN", {
                          day: "2-digit", month: "short", year: "numeric",
                        })
                        : "—"}
                    </td>

                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${emp.isActive
                          ? "bg-emerald-500/15 text-emerald-400"
                          : "bg-gray-500/15 text-gray-400"
                        }`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${emp.isActive ? "bg-emerald-400" : "bg-gray-400"}`} />
                        {emp.isActive ? "Active" : "Inactive"}
                      </span>
                    </td>

                    <td className="px-4 py-3">
                      <span className={`text-[10px] font-bold ${emp.profileComplete ? "text-emerald-400" : "text-amber-400"}`}>
                        {emp.docsFulfilled}/{emp.docsTotal}
                      </span>
                    </td>

                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <button
                          onClick={(e) => { e.stopPropagation(); openEdit(emp); }}
                          className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-colors cursor-pointer ${
                            isDark
                              ? "text-blue-400 hover:bg-blue-500/15 border border-transparent hover:border-blue-500/30"
                              : "text-blue-500 hover:bg-blue-50 border border-transparent hover:border-blue-200"
                          }`}
                        >
                          Edit
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); handleToggleStatus(emp); }}
                          className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-colors cursor-pointer ${
                            emp.isActive
                              ? isDark ? "text-amber-400 hover:bg-amber-500/15 border border-transparent hover:border-amber-500/30" : "text-amber-600 hover:bg-amber-50 border border-transparent hover:border-amber-200"
                              : isDark ? "text-emerald-400 hover:bg-emerald-500/15 border border-transparent hover:border-emerald-500/30" : "text-emerald-600 hover:bg-emerald-50 border border-transparent hover:border-emerald-200"
                          }`}
                        >
                          {emp.isActive ? "Deactivate" : "Activate"}
                        </button>
                        <button
                          onClick={(e) => { e.stopPropagation(); setConfirmDelete(emp); }}
                          className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-colors cursor-pointer ${
                            isDark
                              ? "text-red-400 hover:bg-red-500/15 border border-transparent hover:border-red-500/30"
                              : "text-red-500 hover:bg-red-50 border border-transparent hover:border-red-200"
                          }`}
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Delete confirmation modal */}
      {confirmDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
          <div className={`rounded-[20px] p-6 w-full max-w-md mx-4 shadow-2xl ${
            isDark ? "bg-[#1C1C1E] border border-[#38383A]" : "bg-white border border-[#E5E5EA]"
          }`}>
            <h3 className={`text-[16px] font-bold tracking-tight mb-2 ${isDark ? "text-white" : "text-black"}`}>
              Delete Employee
            </h3>
            <p className={`text-[13px] mb-1 ${textSec}`}>
              Are you sure you want to delete <span className={`font-semibold ${isDark ? "text-white" : "text-black"}`}>{confirmDelete.name}</span>?
            </p>
            <p className={`text-[12px] mb-5 ${textSec}`}>
              {confirmDelete.email} · {confirmDelete.organizationName}
            </p>
            <p className={`text-[11px] mb-5 ${isDark ? "text-[#FF453A]/80" : "text-red-500/80"}`}>
              This action cannot be undone. If the employee has associated records, the deletion will be blocked.
            </p>
            <div className="flex items-center justify-end gap-3">
              <button
                onClick={() => setConfirmDelete(null)}
                disabled={deleting !== null}
                className={`px-4 py-2 rounded-xl text-[13px] font-semibold cursor-pointer transition-colors ${
                  isDark ? "bg-[#2C2C2E] text-white hover:bg-[#3A3A3C]" : "bg-gray-100 text-black hover:bg-gray-200"
                }`}
              >
                Cancel
              </button>
              <button
                onClick={() => handleDelete(confirmDelete)}
                disabled={deleting !== null}
                className={`px-4 py-2 rounded-xl text-[13px] font-semibold cursor-pointer transition-all flex items-center gap-2 ${
                  deleting ? "opacity-60 cursor-not-allowed" : ""
                } bg-red-500 text-white hover:bg-red-600`}
              >
                {deleting === confirmDelete.id ? (
                  <span className="inline-block w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : null}
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit employee modal */}
      {editEmp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
          <div className={`rounded-[20px] p-6 w-full max-w-lg mx-4 shadow-2xl ${
            isDark ? "bg-[#1C1C1E] border border-[#38383A]" : "bg-white border border-[#E5E5EA]"
          }`}>
            <h3 className={`text-[16px] font-bold tracking-tight mb-1 ${isDark ? "text-white" : "text-black"}`}>
              Edit Employee
            </h3>
            <p className={`text-[12px] mb-5 ${textSec}`}>
              {editEmp.organizationName} · ID {editEmp.id}
            </p>

            <div className="space-y-4">
              <div>
                <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-1.5 text-[#8E8E93]`}>Name</label>
                <input
                  type="text"
                  value={editForm.name}
                  onChange={(e) => setEditForm(f => ({ ...f, name: e.target.value }))}
                  className={`w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 ${
                    isDark ? "bg-[#2C2C2E] border border-[#38383A] text-white" : "bg-[#F2F2F7] border border-[#E5E5EA] text-black"
                  }`}
                />
              </div>
              <div>
                <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-1.5 text-[#8E8E93]`}>Email</label>
                <input
                  type="email"
                  value={editForm.email}
                  onChange={(e) => setEditForm(f => ({ ...f, email: e.target.value }))}
                  className={`w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 ${
                    isDark ? "bg-[#2C2C2E] border border-[#38383A] text-white" : "bg-[#F2F2F7] border border-[#E5E5EA] text-black"
                  }`}
                />
              </div>
              <div>
                <label className={`block text-[11px] font-semibold uppercase tracking-wider mb-1.5 text-[#8E8E93]`}>Role</label>
                <div className="relative">
                  <select
                    value={editForm.role}
                    onChange={(e) => setEditForm(f => ({ ...f, role: e.target.value }))}
                    className={`appearance-none w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 cursor-pointer ${
                      isDark ? "bg-[#2C2C2E] border border-[#38383A] text-white" : "bg-[#F2F2F7] border border-[#E5E5EA] text-black"
                    }`}
                  >
                    <option value="Admin">Admin</option>
                    <option value="Sales Manager">Sales Manager</option>
                    <option value="Site Head">Site Head</option>
                    <option value="Receptionist">FrontDesk</option>
                    <option value="Sourcing Manager">Sourcing Manager</option>
                    <option value="Human Resources">Human Resources</option>
                  </select>
                  <div className="absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none text-[#8E8E93]">&#9660;</div>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 mt-6">
              <button
                onClick={() => setEditEmp(null)}
                disabled={editSaving}
                className={`px-4 py-2 rounded-xl text-[13px] font-semibold cursor-pointer transition-colors ${
                  isDark ? "bg-[#2C2C2E] text-white hover:bg-[#3A3A3C]" : "bg-gray-100 text-black hover:bg-gray-200"
                }`}
              >
                Cancel
              </button>
              <button
                onClick={handleEdit}
                disabled={editSaving || !editForm.name.trim() || !editForm.email.trim()}
                className={`px-5 py-2 rounded-xl text-[13px] font-semibold cursor-pointer transition-all flex items-center gap-2 ${
                  editSaving ? "opacity-60 cursor-not-allowed" : ""
                } bg-[#9E217B] text-white hover:bg-[#b82790]`}
              >
                {editSaving && (
                  <span className="inline-block w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                )}
                Save Changes
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-2">
          <button
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page === 1}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold border cursor-pointer disabled:opacity-30 ${isDark ? "border-[#38383A] text-[#98989D]" : "border-[#D1D1D6] text-[#86868B]"
              }`}
          >
            Prev
          </button>
          <span className={`text-xs ${textSec}`}>
            Page {page} of {totalPages}
            {total > 0 && <span className="ml-1 opacity-60">({total.toLocaleString()} total)</span>}
          </span>
          <button
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={page === totalPages}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold border cursor-pointer disabled:opacity-30 ${isDark ? "border-[#38383A] text-[#98989D]" : "border-[#D1D1D6] text-[#86868B]"
              }`}
          >
            Next
          </button>
        </div>
      )}
    </div>
  );
}
