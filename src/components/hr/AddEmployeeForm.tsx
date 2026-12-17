"use client";

import { useState, useMemo } from "react";
import { FaCheckCircle, FaTimesCircle, FaTimes, FaPlus } from "react-icons/fa";

interface Organization {
  id: string;
  name: string;
}

interface Props {
  isDark: boolean;
  organizations: Organization[];
  onCreated: () => void;
}

const ALLOWED_ROLES = [
  "Admin",
  "Sales Manager",
  "Site Head",
  "Receptionist",
  "Sourcing Manager",
  "Human Resources",
];

const ROLE_DISPLAY: Record<string, string> = {
  Receptionist: "FrontDesk",
};

function displayRole(r: string) {
  return ROLE_DISPLAY[r] ?? r;
}

export default function AddEmployeeForm({ isDark, organizations, onCreated }: Props) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState("");
  const [orgId, setOrgId] = useState(organizations[0]?.id ?? "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justCreated, setJustCreated] = useState<{
    name: string; email: string; role: string; organization_id: string;
  } | null>(null);

  const pw = useMemo(() => ({
    length: password.length >= 8,
    upper: /[A-Z]/.test(password),
    lower: /[a-z]/.test(password),
    number: /\d/.test(password),
    special: /[^A-Za-z0-9]/.test(password),
  }), [password]);

  const isPasswordValid = pw.length && pw.upper && pw.lower && pw.number && pw.special;

  const inputCls = `w-full px-4 py-2.5 rounded-[12px] text-[14px] font-medium tracking-tight outline-none transition-all focus:ring-2 focus:ring-[#007AFF]/50 ${
    isDark
      ? "bg-[#2C2C2E] border border-[#38383A] text-white placeholder-[#8E8E93]"
      : "bg-[#F2F2F7] border border-[#E5E5EA] text-black placeholder-[#8E8E93]"
  }`;

  const labelCls = `block text-[11px] font-semibold uppercase tracking-wider mb-2 text-[#8E8E93]`;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!isPasswordValid) {
      setError("Password does not meet security requirements.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/hr/employees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          email,
          password,
          role,
          organization_id: orgId,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success !== false) {
        setJustCreated(data.employee);
        setName("");
        setEmail("");
        setPassword("");
        setRole("");
        onCreated();
      } else {
        setError(data.message || "Failed to create employee.");
      }
    } catch (err: any) {
      setError(err.message || "Network error.");
    } finally {
      setLoading(false);
    }
  }

  const checkIcon = (pass: boolean) =>
    pass
      ? <FaCheckCircle className={isDark ? "text-[#32D74B]" : "text-[#34C759]"} />
      : <FaTimesCircle className={isDark ? "text-[#FF453A]" : "text-[#FF3B30]"} />;

  const checkText = (pass: boolean) =>
    pass
      ? (isDark ? "text-[#32D74B]" : "text-[#34C759]")
      : (isDark ? "text-[#FF453A]" : "text-[#FF3B30]");

  return (
    <div className={`rounded-[24px] p-6 sm:p-8 mb-6 transition-all ${
      isDark
        ? "bg-[#1C1C1E] border border-white/5 shadow-sm"
        : "bg-white border border-black/5 shadow-[0_4px_24px_rgba(0,0,0,0.04)]"
    }`}>
      <h2 className={`text-[15px] font-semibold tracking-tight mb-6 flex items-center gap-2 ${
        isDark ? "text-white" : "text-black"
      }`}>
        <FaPlus className="text-[12px] text-[#9E217B]" />
        Add Employee
      </h2>

      {justCreated && (
        <div className={`mb-6 rounded-[16px] p-5 flex items-start justify-between gap-4 ${
          isDark
            ? "bg-[rgba(50,215,75,0.15)] border border-[rgba(50,215,75,0.2)]"
            : "bg-[#EBF9EE] border border-[#C6F0D4]"
        }`}>
          <div className="space-y-1.5">
            <p className={`text-[15px] font-semibold tracking-tight flex items-center gap-2 ${
              isDark ? "text-[#32D74B]" : "text-[#34C759]"
            }`}>
              <FaCheckCircle /> Employee created successfully
            </p>
            <p className={`text-[13px] font-medium ${isDark ? "text-white" : "text-black"}`}>
              {justCreated.name} &middot; {justCreated.email} &middot; {displayRole(justCreated.role)}
            </p>
            <p className={`text-[11px] leading-relaxed mt-2 ${isDark ? "text-[#EBEBF5]/60" : "text-[#8E8E93]"}`}>
              Share the credentials with the employee now. The password cannot be retrieved again from here.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setJustCreated(null)}
            className={`p-1.5 rounded-full transition-colors shrink-0 ${
              isDark ? "bg-white/10 text-white hover:bg-white/20" : "bg-black/5 text-black hover:bg-black/10"
            }`}
          >
            <FaTimes className="text-[12px]" />
          </button>
        </div>
      )}

      {error && (
        <div className={`mb-5 rounded-[12px] px-4 py-3 text-[13px] font-medium ${
          isDark ? "bg-[#FF453A]/15 text-[#FF453A] border border-[#FF453A]/20" : "bg-red-50 text-red-600 border border-red-200"
        }`}>
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 items-start">
        {/* Organization */}
        <div>
          <label className={labelCls}>Organization</label>
          <div className="relative">
            <select
              value={orgId}
              onChange={e => setOrgId(e.target.value)}
              required
              className={`appearance-none ${inputCls} cursor-pointer`}
            >
              {organizations.map(o => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
            <div className="absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none text-[#8E8E93]">&#9660;</div>
          </div>
        </div>

        {/* Full Name */}
        <div>
          <label className={labelCls}>Full Name</label>
          <input
            type="text"
            value={name}
            onChange={e => setName(e.target.value)}
            required
            placeholder="e.g. John Doe"
            className={inputCls}
          />
        </div>

        {/* Email */}
        <div>
          <label className={labelCls}>Email</label>
          <input
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            required
            placeholder="email@company.com"
            className={inputCls}
          />
        </div>

        {/* Password */}
        <div>
          <label className={labelCls}>Password</label>
          <input
            type="text"
            value={password}
            onChange={e => setPassword(e.target.value)}
            required
            placeholder="Set password"
            className={inputCls}
          />
          <div className={`mt-2 rounded-[12px] p-3 space-y-1.5 ${isDark ? "bg-[#2C2C2E]/50" : "bg-[#F2F2F7]/50"}`}>
            {([
              [pw.length, "Minimum 8 characters"],
              [pw.upper, "1 uppercase letter"],
              [pw.lower, "1 lowercase letter"],
              [pw.number, "1 number"],
              [pw.special, "1 special character"],
            ] as [boolean, string][]).map(([pass, label]) => (
              <p key={label} className={`text-[11px] font-medium flex items-center gap-1.5 tracking-tight ${checkText(pass)}`}>
                {checkIcon(pass)} {label}
              </p>
            ))}
          </div>
        </div>

        {/* Role */}
        <div>
          <label className={labelCls}>Assign Role</label>
          <div className="relative">
            <select
              value={role}
              onChange={e => setRole(e.target.value)}
              required
              className={`appearance-none ${inputCls} cursor-pointer`}
            >
              <option value="" disabled>-- Choose Role --</option>
              {ALLOWED_ROLES.map(r => (
                <option key={r} value={r}>{displayRole(r)}</option>
              ))}
            </select>
            <div className="absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none text-[#8E8E93]">&#9660;</div>
          </div>
        </div>

        {/* Submit */}
        <div className="flex items-end">
          <button
            type="submit"
            disabled={loading}
            className={`w-full py-2.5 px-6 rounded-full text-[14px] font-semibold tracking-wide transition-all shadow-[0_2px_8px_rgba(158,33,123,0.24)] hover:shadow-[0_4px_12px_rgba(158,33,123,0.36)] active:scale-95 flex items-center justify-center gap-2 ${
              loading ? "opacity-60 cursor-not-allowed" : "cursor-pointer"
            } bg-[#9E217B] text-white`}
          >
            {loading ? (
              <span className="inline-block w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : (
              <><FaPlus className="text-[12px]" /> Add Employee</>
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
