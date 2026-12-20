import { useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogOut,
  Phone,
  ShieldCheck,
} from "lucide-react";
import type { AdminConfig } from "../types/app";
import { AdminPanel } from "./AdminPanel";

interface AdminPortalGateProps {
  adminConfig: AdminConfig;
  adminToken: string | null;
  onAdminTokenChange: (token: string | null) => void;
  onSaveConfig: (next: AdminConfig) => Promise<void>;
  onShareApp: () => void;
}

export function AdminPortalGate({
  adminConfig,
  adminToken,
  onAdminTokenChange,
  onSaveConfig,
  onShareApp,
}: AdminPortalGateProps) {
  const [ownerNumber, setOwnerNumber] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    const num = ownerNumber.trim();
    const pwd = password.trim();
    if (!num || !pwd) {
      setErrorMsg("Please enter both your Owner Number and Password.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/admin/auth/portal-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ number: num, password: pwd }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        token?: string;
        error?: string;
      };
      if (!res.ok || !json.ok || !json.token) {
        setErrorMsg(json.error || "Invalid Owner Number or Password.");
        return;
      }
      setPassword("");
      onAdminTokenChange(json.token);
    } catch {
      setErrorMsg("Connection error while verifying credentials. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  if (!adminToken) {
    return (
      <div className="min-h-screen bg-[#07090E] text-slate-100 flex items-center justify-center p-4">
        <div className="w-full max-w-md rounded-3xl bg-[#11151E] border border-white/10 shadow-[0_24px_80px_rgba(0,0,0,0.65)] p-6 sm:p-8 space-y-6">
          <div className="flex flex-col items-center text-center space-y-3">
            <div className="w-14 h-14 rounded-2xl bg-[#00D26A]/15 border border-[#00D26A]/35 flex items-center justify-center text-[#00D26A]">
              <ShieldCheck className="w-7 h-7" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-white tracking-tight">
                Dubox Owner Admin Portal
              </h1>
              <p className="text-xs text-slate-400 mt-1">
                Protected Owner Console — enter your registered Number & Password
              </p>
            </div>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="admin-owner-number"
                className="block text-xs font-medium text-slate-300"
              >
                Admin Number
              </label>
              <div className="relative">
                <Phone className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="admin-owner-number"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="username"
                  value={ownerNumber}
                  onChange={(e) => setOwnerNumber(e.target.value)}
                  placeholder="Enter Owner Number"
                  className="w-full rounded-xl bg-[#0B0E15] border border-white/10 focus:border-[#00D26A] focus:outline-none pl-10 pr-4 py-3 text-sm text-white placeholder:text-slate-500"
                  required
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="admin-owner-password"
                className="block text-xs font-medium text-slate-300"
              >
                Admin Password
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="admin-owner-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter Owner Password"
                  className="w-full rounded-xl bg-[#0B0E15] border border-white/10 focus:border-[#00D26A] focus:outline-none pl-10 pr-11 py-3 text-sm text-white placeholder:text-slate-500"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white p-1 cursor-pointer"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            {errorMsg && (
              <div className="rounded-xl bg-red-500/10 border border-red-500/35 px-3.5 py-2.5 flex items-center gap-2 text-xs text-red-200">
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                <span>{errorMsg}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-3 rounded-xl bg-[#00D26A] hover:bg-[#00E676] disabled:opacity-60 text-[#04140D] font-bold text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <Lock className="w-4 h-4" />
              <span>{submitting ? "Verifying..." : "Unlock Admin Panel"}</span>
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#07090E] text-slate-100 flex flex-col">
      <header className="sticky top-0 z-30 bg-[#07090E]/90 backdrop-blur-xl border-b border-white/[0.08]">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <span className="w-9 h-9 rounded-xl bg-[#00D26A]/15 border border-[#00D26A]/35 text-[#00D26A] flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </span>
            <div>
              <p className="text-sm sm:text-base font-bold text-white leading-tight">
                Dubox Owner Admin
              </p>
              <p className="text-[11px] text-slate-400 leading-tight">
                Main Admin Panel
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onAdminTokenChange(null)}
            className="px-3.5 py-2 rounded-xl bg-[#141821] hover:bg-[#1B202C] border border-white/10 text-xs font-semibold text-slate-200 flex items-center gap-1.5 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5 text-amber-400" />
            <span>Lock & Sign Out</span>
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6">
        <AdminPanel
          adminConfig={adminConfig}
          adminToken={adminToken}
          onAdminTokenChange={onAdminTokenChange}
          onSaveConfig={onSaveConfig}
          onShareApp={onShareApp}
        />
      </main>
    </div>
  );
}
