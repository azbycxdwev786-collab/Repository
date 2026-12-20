import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
  Building2,
  CheckCircle2,
  Coins,
  Copy,
  CreditCard,
  KeyRound,
  Lock,
  Megaphone,
  MessageSquare,
  RefreshCw,
  Save,
  Search,
  Share2,
  ShieldCheck,
  Smartphone,
  Unlock,
  Webhook,
  Wrench,
  X,
} from "lucide-react";
import { WORLD_LANGUAGES } from "../data/languages";
import { getAndroidBridge } from "../lib/androidBridge";
import type {
  AdminConfig,
  AnalyticsData,
  IssueReport,
  PaymentSubmission,
  VerifiedAccountCredit,
} from "../types/app";

interface AdminPanelProps {
  adminConfig: AdminConfig;
  adminToken: string | null;
  onAdminTokenChange: (token: string | null) => void;
  onSaveConfig: (next: AdminConfig) => Promise<void>;
  onShareApp: () => void;
}

function isPlaceholderAccount(raw: string): boolean {
  const digits = String(raw || "").replace(/[^\d]/g, "");
  if (!digits || digits.length < 8) return true;
  if (digits === "03000000000" || digits === "03450000000") return true;
  return /^(\d)\1+$/.test(digits.slice(-7));
}

export function AdminPanel({
  adminConfig,
  adminToken,
  onAdminTokenChange,
  onSaveConfig,
  onShareApp,
}: AdminPanelProps) {
  const [section, setSection] = useState<
    "overview" | "ads" | "pricing" | "payments" | "playstore"
  >("overview");
  const [draft, setDraft] = useState<AdminConfig>(adminConfig);
  const draftRef = useRef<AdminConfig>(adminConfig);
  const dirtyRef = useRef(false);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSaveAfterUnlockRef = useRef(false);
  const [pinModalOpen, setPinModalOpen] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  const [saveError, setSaveError] = useState("");

  // Owner Admin Auth state (in-memory Bearer token)
  const [authStatus, setAuthStatus] = useState<{
    configured: boolean;
    envManaged: boolean;
    hasWebhookSecret: boolean;
    envWebhookManaged: boolean;
  } | null>(null);
  const [pinInput, setPinInput] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState("");

  const [analytics, setAnalytics] = useState<AnalyticsData | null>(null);
  const [payments, setPayments] = useState<PaymentSubmission[]>([]);
  const [verifiedCredits, setVerifiedCredits] = useState<VerifiedAccountCredit[]>([]);
  const [issues, setIssues] = useState<IssueReport[]>([]);
  const [diagResults, setDiagResults] = useState<
    Array<{ name: string; ok: boolean; detail: string }>
  >([]);
  const [diagnosing, setDiagnosing] = useState(false);
  const [langSearch, setLangSearch] = useState("");

  // Webhook & SMS Auto-Verification state
  const [generatedWebhookSecret, setGeneratedWebhookSecret] = useState("");
  const [copiedWebhook, setCopiedWebhook] = useState<"" | "url" | "sec">("");
  const [smsPasteText, setSmsPasteText] = useState("");
  const [smsMethodHint, setSmsMethodHint] = useState<"jazzcash" | "easypaisa" | "bank">("jazzcash");
  const [smsSubmitting, setSmsSubmitting] = useState(false);
  const [smsFeedback, setSmsFeedback] = useState<{ ok: boolean; msg: string } | null>(null);

  const androidBridge = getAndroidBridge();
  const [nativeNotifAccess, setNativeNotifAccess] = useState<boolean>(() =>
    Boolean(androidBridge?.hasNotificationListenerAccess?.())
  );
  const [nativeSyncOn, setNativeSyncOn] = useState<boolean>(() =>
    Boolean(androidBridge?.getMerchantSyncEnabled?.())
  );

  useEffect(() => {
    if (!dirtyRef.current) {
      draftRef.current = adminConfig;
      setDraft(adminConfig);
    }
  }, [adminConfig]);

  const loadAuthStatus = async () => {
    try {
      const res = await fetch("/api/admin/auth/status");
      if (res.ok) {
        const json = await res.json();
        setAuthStatus({
          configured: Boolean(json.configured),
          envManaged: Boolean(json.envManaged),
          hasWebhookSecret: Boolean(json.hasWebhookSecret),
          envWebhookManaged: Boolean(json.envWebhookManaged),
        });
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void loadAuthStatus();
  }, []);

  const loadAnalytics = async (tokenOverride?: string | null) => {
    const tok = tokenOverride ?? adminToken;
    if (!tok) return;
    try {
      const res = await fetch("/api/admin/analytics", {
        headers: { Authorization: `Bearer ${tok}` },
      });
      if (res.status === 401) {
        onAdminTokenChange(null);
        return;
      }
      const json = await res.json();
      setAnalytics(json.analytics || null);
      setPayments(json.payments || []);
      setVerifiedCredits(json.verifiedCredits || []);
      setIssues(json.issues || []);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (adminToken) {
      void loadAnalytics(adminToken);
    }
  }, [adminToken]);

  const handleSave = (nextConfig: AdminConfig = draftRef.current) => {
    draftRef.current = nextConfig;
    dirtyRef.current = true;
    saveChainRef.current = saveChainRef.current.then(async () => {
      const target = draftRef.current;
      setSaving(true);
      setSaveNote("");
      setSaveError("");
      try {
        await onSaveConfig(target);
        if (draftRef.current === target) {
          dirtyRef.current = false;
        }
        setSaveNote("محفوظ ہو گیا (Saved)");
        setTimeout(() => setSaveNote(""), 2500);
      } catch (err) {
        dirtyRef.current = false;
        const msg = err instanceof Error ? err.message : "Could not save settings.";
        setSaveError(msg);
        if (/unlock|expired|pin/i.test(msg)) {
          pendingSaveAfterUnlockRef.current = true;
          setPinModalOpen(true);
        }
      } finally {
        setSaving(false);
      }
    });
    return saveChainRef.current;
  };

  const commitDraft = (next: AdminConfig, saveNow = true) => {
    draftRef.current = next;
    dirtyRef.current = true;
    setDraft(next);
    setSaveError("");
    if (!saveNow) return;
    if (!adminToken) {
      pendingSaveAfterUnlockRef.current = true;
      setAuthError("");
      setPinModalOpen(true);
      if (!authStatus) void loadAuthStatus();
      return;
    }
    void handleSave(next);
  };

  const handleAdminAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError("");
    setAuthLoading(true);
    try {
      let status = authStatus;
      if (!status) {
        const sr = await fetch("/api/admin/auth/status");
        if (sr.ok) {
          const sj = await sr.json();
          status = {
            configured: Boolean(sj.configured),
            envManaged: Boolean(sj.envManaged),
            hasWebhookSecret: Boolean(sj.hasWebhookSecret),
            envWebhookManaged: Boolean(sj.envWebhookManaged),
          };
          setAuthStatus(status);
        }
      }
      const endpoint = status?.configured
        ? "/api/admin/auth/login"
        : "/api/admin/auth/claim";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: pinInput }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok || !json.token) {
        setAuthError(json.error || "Authentication failed.");
        return;
      }
      const newTok = json.token as string;
      setPinInput("");
      setPinModalOpen(false);
      onAdminTokenChange(newTok);
      await loadAuthStatus();

      if (pendingSaveAfterUnlockRef.current) {
        pendingSaveAfterUnlockRef.current = false;
        await handleSave(draftRef.current);
      }
    } catch {
      setAuthError("Network error while verifying Owner PIN.");
    } finally {
      setAuthLoading(false);
    }
  };

  const handleDiagnose = async () => {
    if (!adminToken) {
      setSaveError("Unlock Owner Admin PIN first to run diagnostics.");
      return;
    }
    setDiagnosing(true);
    try {
      const res = await fetch("/api/admin/diagnose", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const json = await res.json();
      if (json.checks) setDiagResults(json.checks);
      if (json.issues) setIssues(json.issues);
    } finally {
      setDiagnosing(false);
    }
  };

  const handlePaymentStatus = async (
    id: string,
    status: PaymentSubmission["status"]
  ) => {
    if (!adminToken) return;
    const res = await fetch(`/api/admin/payments/${id}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ status }),
    });
    const json = await res.json();
    if (json.ok) {
      setPayments((prev) => prev.map((p) => (p.id === id ? json.payment : p)));
    }
  };

  const handleGenerateWebhookSecret = async () => {
    if (!adminToken) return;
    const res = await fetch("/api/admin/webhook-secret/generate", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const json = await res.json();
    if (res.ok && json.ok && json.webhookSecret) {
      setGeneratedWebhookSecret(json.webhookSecret);
      await loadAuthStatus();
      if (androidBridge?.configureMerchantWebhookSync) {
        const url = `${window.location.origin}/api/payments/merchant-webhook`;
        const ok = androidBridge.configureMerchantWebhookSync(url, json.webhookSecret, true);
        if (ok) setNativeSyncOn(true);
      }
    } else {
      setSmsFeedback({
        ok: false,
        msg: json.error || "Could not generate webhook secret.",
      });
    }
  };

  const handlePasteSmsSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken || !smsPasteText.trim()) return;
    setSmsSubmitting(true);
    setSmsFeedback(null);
    try {
      const res = await fetch("/api/admin/bank-credits/paste", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          smsText: smsPasteText,
          method: smsMethodHint,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        setSmsFeedback({ ok: false, msg: json.error || "Failed to parse SMS receipt." });
        return;
      }
      setSmsPasteText("");
      setSmsFeedback({
        ok: true,
        msg: json.matchedPayment
          ? `Verified PKR ${json.credit.amountPkr} (TID: ${json.credit.trxId}) & unlocked ${json.matchedPayment.languageName} download automatically!`
          : `Saved PKR ${json.credit.amountPkr} (TID: ${json.credit.trxId}) to verified ledger — waiting for user checkout or auto-matches on submit.`,
      });
      await loadAnalytics(adminToken);
    } catch {
      setSmsFeedback({ ok: false, msg: "Network error while verifying SMS receipt." });
    } finally {
      setSmsSubmitting(false);
    }
  };

  const sortedLanguageStats = useMemo(() => {
    if (!analytics) return [];
    return Object.values(analytics.languageStats).sort((a, b) => b.count - a.count);
  }, [analytics]);

  const filteredPricingLanguages = useMemo(() => {
    const q = langSearch.trim().toLowerCase();
    return WORLD_LANGUAGES.filter((l) => {
      if (!q) return true;
      return (
        l.name.toLowerCase().includes(q) ||
        l.nativeName.toLowerCase().includes(q) ||
        l.country.toLowerCase().includes(q) ||
        l.code.toLowerCase().includes(q) ||
        Boolean(l.aliases?.toLowerCase().includes(q))
      );
    }).sort((a, b) => {
      const aPriority = a.countryCode === "PK" ? 3 : a.popular ? 2 : a.countryCode === "IN" ? 1 : 0;
      const bPriority = b.countryCode === "PK" ? 3 : b.popular ? 2 : b.countryCode === "IN" ? 1 : 0;
      return bPriority - aPriority;
    });
  }, [langSearch]);

  return (
    <div className="space-y-6">
      {/* Header Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-white/10">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-white">
            Admin Control Console
          </h1>
          <p className="text-xs sm:text-sm text-slate-400">
            Manage AdMob placements, language pricing, EasyPaisa/JazzCash payouts, and Play Store readiness.
          </p>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          {saveNote && (
            <span className="text-xs text-[#00D26A] font-medium">{saveNote}</span>
          )}
          {saveError && (
            <span className="text-xs text-red-400 font-medium">{saveError}</span>
          )}
          {adminToken && (
            <button
              onClick={() => onAdminTokenChange(null)}
              className="px-3 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-300 flex items-center gap-1.5 cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5 text-amber-400" />
              <span>Lock Admin</span>
            </button>
          )}
          <button
            onClick={onShareApp}
            className="px-3.5 py-2 rounded-xl bg-[#141821] hover:bg-white/5 border border-white/10 text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer"
          >
            <Share2 className="w-3.5 h-3.5 text-[#00D26A]" />
            <span>Share App Link</span>
          </button>
          <button
            onClick={() => handleSave(draft)}
            disabled={saving || !adminToken}
            className="px-4 py-2 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{saving ? "Saving..." : "Save Changes"}</span>
          </button>
        </div>
      </div>

      {/* Inline Owner PIN Claim / Unlock Bar (protects payouts, pricing & payment approvals on server) */}
      {!adminToken && authStatus && (
        <form
          onSubmit={handleAdminAuthSubmit}
          className="rounded-2xl bg-[#141821] border border-amber-500/30 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
        >
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-amber-400" />
              <span>
                {authStatus.configured
                  ? "Owner Admin Verification"
                  : "First-Time Setup: Claim Owner Admin PIN"}
              </span>
            </h2>
            <p className="text-xs text-slate-400 rtl-urdu">
              {authStatus.configured
                ? "اپنے EasyPaisa / JazzCash / بینک اکاؤنٹ اور ادائیگیوں کی تصدیق کھولنے کے لیے اپنا ایڈمن پن درج کریں۔"
                : "اپنا ذاتی ایڈمن پن سیٹ کریں تاکہ کوئی دوسرا آپ کا اکاؤنٹ نمبر نہ بدل سکے اور صرف آپ ادائیگیاں کنفرم کر سکیں۔"}
            </p>
            {authError && <p className="text-xs text-red-400">{authError}</p>}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <input
              type="password"
              required
              minLength={4}
              maxLength={64}
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              placeholder={authStatus.configured ? "Enter Admin PIN" : "Create 4+ char PIN"}
              className="w-44 px-3.5 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
            />
            <button
              type="submit"
              disabled={authLoading}
              className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-[#120E04] font-semibold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Unlock className="w-3.5 h-3.5" />
              <span>
                {authLoading
                  ? "Checking..."
                  : authStatus.configured
                  ? "Unlock"
                  : "Set PIN"}
              </span>
            </button>
          </div>
        </form>
      )}

      {/* Section Tabs */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {(
          [
            { id: "overview", label: "Analytics & Issues", icon: BarChart3 },
            { id: "ads", label: "Ad Placements", icon: Megaphone },
            { id: "pricing", label: "Language Pricing", icon: Coins },
            { id: "payments", label: "EasyPaisa & JazzCash", icon: CreditCard },
            { id: "playstore", label: "Play Store & Earnings", icon: BookOpen },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            onClick={() => setSection(tab.id)}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-2 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              section === tab.id
                ? "bg-[#00D26A] text-[#07140D]"
                : "bg-[#141821] text-slate-300 hover:text-white border border-white/10"
            }`}
          >
            <tab.icon className="w-3.5 h-3.5" />
            <span>{tab.label}</span>
          </button>
        ))}
      </div>

      {/* 1. OVERVIEW & ANALYTICS + ONE-CLICK DIAGNOSTICS */}
      {section === "overview" && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-1">
              <p className="text-xs text-slate-400">App Sessions / Installs</p>
              <p className="font-mono-tabular text-2xl font-bold text-white">
                {analytics?.totalAppSessions ?? 0}
              </p>
              <p className="text-xs text-slate-500">Tracked live from active opens</p>
            </div>
            <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-1">
              <p className="text-xs text-slate-400">Dubbed Video Downloads</p>
              <p className="font-mono-tabular text-2xl font-bold text-[#00D26A]">
                {analytics?.totalDubDownloads ?? 0}
              </p>
              <p className="text-xs text-slate-500">Multi-speaker language packs</p>
            </div>
            <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-1">
              <p className="text-xs text-slate-400">Regional Language Revenue</p>
              <p className="font-mono-tabular text-2xl font-bold text-amber-400">
                PKR {analytics?.totalRevenuePkr ?? 0}
              </p>
              <p className="text-xs text-slate-500">Via EasyPaisa & JazzCash</p>
            </div>
          </div>

          {/* Language Popularity Record */}
          <div className="rounded-2xl bg-[#141821] border border-white/10 overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-white">
                  Most Downloaded Languages Record
                </h2>
                <p className="text-xs text-slate-400">
                  Track which languages users convert most so you can adjust pricing.
                </p>
              </div>
              <button
                onClick={() => void loadAnalytics()}
                className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 cursor-pointer"
                title="Refresh records"
              >
                <RefreshCw className="w-4 h-4" />
              </button>
            </div>

            {sortedLanguageStats.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                No language downloads recorded yet. Download any dubbed video track to see real per-language popularity stats here.
              </div>
            ) : (
              <div className="divide-y divide-white/5">
                {sortedLanguageStats.map((stat) => (
                  <div
                    key={stat.languageCode}
                    className="px-5 py-3 flex items-center justify-between gap-4 text-sm"
                  >
                    <div>
                      <p className="font-medium text-white">{stat.languageName}</p>
                      <p className="text-xs text-slate-400 font-mono-tabular">
                        Code: {stat.languageCode}
                      </p>
                    </div>
                    <div className="flex items-center gap-6 font-mono-tabular text-xs">
                      <span className="text-[#00D26A] font-semibold">
                        {stat.count} downloads
                      </span>
                      <span className="text-amber-400">PKR {stat.revenuePkr}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* One-Click Auto-Fix & Issue Report Queue */}
          <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Wrench className="w-4 h-4 text-[#00D26A]" />
                  <span>App Diagnostics & Issue Resolution</span>
                </h2>
                <p className="text-xs text-slate-400">
                  One-click diagnostic verifies AI engine health, storage vault, and resolves reported user issues.
                </p>
              </div>
              <button
                onClick={handleDiagnose}
                disabled={diagnosing}
                className="px-4 py-2 rounded-xl bg-[#00D26A] text-[#07140D] font-semibold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Activity className="w-3.5 h-3.5" />
                <span>{diagnosing ? "Running..." : "Diagnose & Auto-Fix Issues"}</span>
              </button>
            </div>

            {diagResults.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {diagResults.map((c) => (
                  <div
                    key={c.name}
                    className="rounded-xl bg-[#0B0D12] border border-white/10 p-3 space-y-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-white">{c.name}</span>
                      <span
                        className={`text-[11px] font-semibold ${
                          c.ok ? "text-[#00D26A]" : "text-red-400"
                        }`}
                      >
                        {c.ok ? "Healthy" : "Attention"}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400">{c.detail}</p>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-300">
                User Issue Reports ({issues.length})
              </p>
              {issues.length === 0 ? (
                <p className="text-xs text-slate-500">No user issues reported.</p>
              ) : (
                <div className="divide-y divide-white/5 rounded-xl bg-[#0B0D12] border border-white/10">
                  {issues.map((iss) => (
                    <div key={iss.id} className="p-3 flex items-start justify-between gap-3">
                      <div className="space-y-0.5">
                        <p className="text-xs font-semibold text-white">{iss.title}</p>
                        <p className="text-xs text-slate-400">{iss.description}</p>
                        {iss.resolutionNote && (
                          <p className="text-[11px] text-[#00D26A]">{iss.resolutionNote}</p>
                        )}
                      </div>
                      <span
                        className={`text-[11px] font-semibold shrink-0 ${
                          iss.status === "resolved" ? "text-[#00D26A]" : "text-amber-400"
                        }`}
                      >
                        {iss.status === "resolved" ? "Resolved" : "Open"}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 2. AD PLACEMENTS & ADMOB CONTROL */}
      {section === "ads" && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-white">
                Master Ad Switch
              </h2>
              <p className="text-xs text-slate-400">
                Turn ALL ads OFF initially to build user trust, then toggle ON anytime to earn revenue.
              </p>
            </div>
            <button
              onClick={() => {
                const next = { ...draft, adsEnabled: !draft.adsEnabled };
                setDraft(next);
                handleSave(next);
              }}
              className={`px-4 py-2 rounded-xl text-xs font-bold cursor-pointer transition-colors ${
                draft.adsEnabled
                  ? "bg-[#00D26A] text-[#07140D]"
                  : "bg-slate-700 text-slate-200"
              }`}
            >
              {draft.adsEnabled ? "Ads Enabled (ON)" : "Ads Paused (OFF)"}
            </button>
          </div>

          {/* Individual Trigger Toggles */}
          <div className="rounded-2xl bg-[#141821] border border-white/10 divide-y divide-white/5">
            {(
              Object.keys(draft.adPlacements) as Array<
                keyof AdminConfig["adPlacements"]
              >
            ).map((key) => {
              const item = draft.adPlacements[key];
              return (
                <div
                  key={key}
                  className="p-4 flex items-center justify-between gap-4"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold text-white">{item.label}</p>
                      <span className="text-xs text-slate-500">· {item.frequency}</span>
                    </div>
                    <p className="text-xs text-slate-400">{item.description}</p>
                  </div>
                  <button
                    onClick={() => {
                      const next: AdminConfig = {
                        ...draft,
                        adPlacements: {
                          ...draft.adPlacements,
                          [key]: { ...item, enabled: !item.enabled },
                        },
                      };
                      setDraft(next);
                    }}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold shrink-0 cursor-pointer ${
                      item.enabled
                        ? "bg-[#00D26A]/20 text-[#00D26A] border border-[#00D26A]/40"
                        : "bg-white/5 text-slate-400 border border-white/10"
                    }`}
                  >
                    {item.enabled ? "Active" : "Disabled"}
                  </button>
                </div>
              );
            })}
          </div>

          {/* AdMob Auto-Serve & Offline Cached Ad Config */}
          <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-4">
            <h3 className="text-sm font-semibold text-white">
              Google AdMob Auto-Campaign & Offline Ad Slot
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-slate-400 mb-1.5">
                  Google AdMob App ID
                </label>
                <input
                  type="text"
                  value={draft.adMobAppId}
                  onChange={(e) =>
                    setDraft({ ...draft, adMobAppId: e.target.value })
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#0B0D12] border border-white/10 text-xs font-mono-tabular text-white focus:outline-none focus:border-[#00D26A]"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1.5">
                  Offline Cached Ad Headline
                </label>
                <input
                  type="text"
                  value={draft.offlineAdHeadline}
                  onChange={(e) =>
                    setDraft({ ...draft, offlineAdHeadline: e.target.value })
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#0B0D12] border border-white/10 text-xs text-white focus:outline-none focus:border-[#00D26A]"
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3. LANGUAGE PRICING CONTROL (FREE / WATCH ADS / PAID PKR) */}
      {section === "pricing" && (
        <div className="space-y-4">
          {!adminToken && (
            <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-3 text-xs text-amber-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 rtl-urdu">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                <span>
                  بٹن دبانے پر اگر ایڈمن پن نہ کھلا ہو تو خودکار پن باکس آ جائے گا۔
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setAuthError("");
                  setPinModalOpen(true);
                }}
                className="px-3 py-1.5 rounded-lg bg-amber-500 text-[#120E04] font-bold text-xs shrink-0 cursor-pointer"
              >
                {authStatus?.configured ? "Unlock PIN" : "Set Admin PIN"}
              </button>
            </div>
          )}

          {(saveNote || saveError) && (
            <div
              className={`rounded-xl px-4 py-2.5 text-xs font-medium flex items-center justify-between ${
                saveError
                  ? "bg-red-500/10 border border-red-500/30 text-red-300"
                  : "bg-[#00D26A]/10 border border-[#00D26A]/30 text-[#00D26A]"
              }`}
            >
              <span>{saveError || saveNote}</span>
            </div>
          )}

          {/* Default Regional Mode Control (Punjabi, Saraiki, Pashto, Balochi, Sindhi, Tamil, etc.) */}
          <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-sm font-semibold text-white">
                  Default Setting for Regional Languages (Punjabi, Saraiki, Pashto, Balochi, Sindhi, Tamil...)
                </h2>
                <p className="text-xs text-slate-400 rtl-urdu">
                  تمام علاقائی زبانوں کو ایک کلک میں فری، ایڈ (2 یا 3 اشتہار) یا پیسوں پر سیٹ کریں، یا نیچے ہر زبان الگ سیٹ کریں۔
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {(
                  [
                    { id: "free", label: "Free", activeCls: "bg-[#00D26A] text-[#07140D]" },
                    { id: "ads", label: "Watch Ads", activeCls: "bg-sky-400 text-[#07141D]" },
                    { id: "paid", label: "Paid (PKR)", activeCls: "bg-amber-500 text-[#120E04]" },
                  ] as const
                ).map((m) => {
                  const curDefaultMode =
                    draft.defaultRegionalMode ||
                    ((draft.defaultRegionalPricePkr ?? 10) > 0 ? "paid" : "free");
                  const isActive = curDefaultMode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        const base = draftRef.current;
                        const next: AdminConfig = {
                          ...base,
                          defaultRegionalMode: m.id,
                          defaultRegionalAdsRequired:
                            m.id === "ads"
                              ? Math.max(1, Math.min(10, Number(base.defaultRegionalAdsRequired || 3)))
                              : base.defaultRegionalAdsRequired ?? 3,
                          defaultRegionalPricePkr:
                            m.id === "free"
                              ? 0
                              : m.id === "paid"
                              ? Math.max(1, Number(base.defaultRegionalPricePkr || 10))
                              : base.defaultRegionalPricePkr,
                        };
                        commitDraft(next, true);
                      }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                        isActive
                          ? m.activeCls
                          : "bg-[#0B0D12] text-slate-300 border border-white/10 hover:text-white"
                      }`}
                    >
                      {m.label}
                    </button>
                  );
                })}

                {draft.defaultRegionalMode === "ads" && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        const base = draftRef.current;
                        const val = Math.max(1, Number(base.defaultRegionalAdsRequired || 3) - 1);
                        commitDraft(
                          { ...base, defaultRegionalMode: "ads", defaultRegionalAdsRequired: val },
                          true
                        );
                      }}
                      className="w-7 h-7 rounded-lg bg-[#0B0D12] border border-sky-400/40 text-sky-300 font-bold text-sm cursor-pointer"
                    >
                      -
                    </button>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={draft.defaultRegionalAdsRequired ?? 3}
                      onChange={(e) => {
                        const raw = Number(e.target.value);
                        const val = Number.isFinite(raw) ? Math.max(0, Math.min(10, Math.round(raw))) : 0;
                        commitDraft(
                          { ...draftRef.current, defaultRegionalMode: "ads", defaultRegionalAdsRequired: val },
                          false
                        );
                      }}
                      onBlur={() => {
                        const base = draftRef.current;
                        const clamped = Math.max(1, Math.min(10, Number(base.defaultRegionalAdsRequired || 3)));
                        commitDraft(
                          { ...base, defaultRegionalMode: "ads", defaultRegionalAdsRequired: clamped },
                          true
                        );
                      }}
                      className="w-12 px-1 py-1.5 rounded-lg bg-[#0B0D12] border border-sky-400/40 text-sm font-mono-tabular text-white text-center"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const base = draftRef.current;
                        const val = Math.min(10, Number(base.defaultRegionalAdsRequired || 3) + 1);
                        commitDraft(
                          { ...base, defaultRegionalMode: "ads", defaultRegionalAdsRequired: val },
                          true
                        );
                      }}
                      className="w-7 h-7 rounded-lg bg-[#0B0D12] border border-sky-400/40 text-sky-300 font-bold text-sm cursor-pointer"
                    >
                      +
                    </button>
                    <span className="text-xs text-sky-300">Ads</span>
                  </div>
                )}

                {(!draft.defaultRegionalMode || draft.defaultRegionalMode === "paid") && (
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      min={0}
                      max={5000}
                      value={draft.defaultRegionalPricePkr === 0 ? "" : draft.defaultRegionalPricePkr}
                      placeholder="10"
                      onChange={(e) => {
                        const raw = e.target.value;
                        const val = raw === "" ? 0 : Math.max(0, Number(raw));
                        commitDraft(
                          {
                            ...draftRef.current,
                            defaultRegionalMode: "paid",
                            defaultRegionalPricePkr: val,
                          },
                          false
                        );
                      }}
                      onBlur={() => {
                        const base = draftRef.current;
                        const pkr = Math.max(1, Number(base.defaultRegionalPricePkr || 10));
                        commitDraft(
                          { ...base, defaultRegionalMode: "paid", defaultRegionalPricePkr: pkr },
                          true
                        );
                      }}
                      className="w-20 px-2.5 py-1.5 rounded-xl bg-[#0B0D12] border border-white/10 text-sm font-mono-tabular text-white text-center"
                    />
                    <span className="text-xs text-slate-400">PKR</span>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => {
                    const base = draftRef.current;
                    const curMode =
                      base.defaultRegionalMode ||
                      ((base.defaultRegionalPricePkr ?? 10) > 0 ? "paid" : "free");
                    const adsNum = Math.max(1, Math.min(10, Number(base.defaultRegionalAdsRequired || 3)));
                    const pkrNum = Math.max(1, Number(base.defaultRegionalPricePkr || 10));
                    const nextOverrides = { ...base.languageOverrides };
                    for (const l of WORLD_LANGUAGES) {
                      if (l.tier === "regional") {
                        nextOverrides[l.code] =
                          curMode === "free"
                            ? { mode: "free", isPaid: false, pricePkr: 0, adsRequired: 0 }
                            : curMode === "ads"
                            ? { mode: "ads", isPaid: false, pricePkr: 0, adsRequired: adsNum }
                            : { mode: "paid", isPaid: true, pricePkr: pkrNum, adsRequired: 0 };
                      }
                    }
                    const next: AdminConfig = {
                      ...base,
                      defaultRegionalMode: curMode,
                      defaultRegionalAdsRequired: adsNum,
                      defaultRegionalPricePkr: curMode === "free" ? 0 : pkrNum,
                      languageOverrides: nextOverrides,
                    };
                    commitDraft(next, true);
                  }}
                  className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 border border-white/15 text-xs font-semibold text-white cursor-pointer"
                >
                  Apply to All Regional
                </button>
              </div>
            </div>
          </div>

          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={langSearch}
              onChange={(e) => setLangSearch(e.target.value)}
              placeholder="Search any world or regional language (Urdu, Punjabi, Saraiki, Balochi, Rakhshani, Makrani, Sulaimani, Pashto...)"
              className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[#141821] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
            />
          </div>

          <div className="rounded-2xl bg-[#141821] border border-white/10 divide-y divide-white/5">
            {filteredPricingLanguages.map((lang) => {
              const override = draft.languageOverrides[lang.code];
              const fallbackAds = Math.max(
                1,
                Math.min(10, Math.round(Number(draft.defaultRegionalAdsRequired ?? 3)))
              );
              const fallbackPrice =
                lang.tier === "regional"
                  ? Number(draft.defaultRegionalPricePkr ?? lang.defaultPricePkr ?? 10)
                  : Number(draft.defaultNationalPricePkr ?? 0);

              let effectiveMode: "free" | "ads" | "paid" = "free";
              let effectivePrice = 0;
              let effectiveAds = fallbackAds;

              if (override) {
                if (override.mode === "free") {
                  effectiveMode = "free";
                  effectivePrice = 0;
                  effectiveAds = 0;
                } else if (override.mode === "ads") {
                  effectiveMode = "ads";
                  effectivePrice = 0;
                  effectiveAds = Math.max(
                    0,
                    Math.min(10, Math.round(Number(override.adsRequired ?? fallbackAds)))
                  );
                } else if (override.mode === "paid") {
                  effectiveMode = "paid";
                  effectivePrice = Math.max(0, Number(override.pricePkr ?? 0));
                  effectiveAds = 0;
                } else if (override.isPaid && Number(override.pricePkr || 0) > 0) {
                  effectiveMode = "paid";
                  effectivePrice = Number(override.pricePkr);
                  effectiveAds = 0;
                } else if (!override.isPaid && Number(override.adsRequired || 0) > 0) {
                  effectiveMode = "ads";
                  effectiveAds = Math.max(1, Math.min(10, Math.round(Number(override.adsRequired))));
                }
              } else if (lang.tier === "regional") {
                const regMode = draft.defaultRegionalMode;
                if (regMode === "free") {
                  effectiveMode = "free";
                } else if (regMode === "ads") {
                  effectiveMode = "ads";
                  effectiveAds = fallbackAds;
                } else if (fallbackPrice > 0) {
                  effectiveMode = "paid";
                  effectivePrice = fallbackPrice;
                }
              } else if (fallbackPrice > 0) {
                effectiveMode = "paid";
                effectivePrice = fallbackPrice;
              }

              const applyLangRule = (
                nextRule: { mode: "free" | "ads" | "paid"; isPaid: boolean; pricePkr: number; adsRequired: number },
                saveNow = true
              ) => {
                const base = draftRef.current;
                const next: AdminConfig = {
                  ...base,
                  languageOverrides: {
                    ...base.languageOverrides,
                    [lang.code]: nextRule,
                  },
                };
                commitDraft(next, saveNow);
              };

              return (
                <div
                  key={lang.code}
                  className="px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <p className="text-sm font-medium text-white">
                      {lang.name} <span className="text-slate-400">({lang.nativeName})</span>
                    </p>
                    <p className="text-xs text-slate-500">
                      {lang.country} · {lang.tier === "national" ? "National" : "Regional"}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        applyLangRule({ mode: "free", isPaid: false, pricePkr: 0, adsRequired: 0 })
                      }
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                        effectiveMode === "free"
                          ? "bg-[#00D26A] text-[#07140D]"
                          : "bg-[#0B0D12] text-slate-300 border border-white/10 hover:text-white"
                      }`}
                    >
                      Free
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        applyLangRule({
                          mode: "ads",
                          isPaid: false,
                          pricePkr: 0,
                          adsRequired: effectiveAds > 0 ? effectiveAds : fallbackAds,
                        })
                      }
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                        effectiveMode === "ads"
                          ? "bg-sky-400 text-[#07141D]"
                          : "bg-[#0B0D12] text-slate-300 border border-white/10 hover:text-white"
                      }`}
                    >
                      Ads
                    </button>

                    {effectiveMode === "ads" && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            const nextVal = Math.max(1, (effectiveAds || fallbackAds) - 1);
                            applyLangRule({
                              mode: "ads",
                              isPaid: false,
                              pricePkr: 0,
                              adsRequired: nextVal,
                            });
                          }}
                          className="w-7 h-7 rounded-lg bg-[#0B0D12] border border-sky-400/40 text-sky-300 font-bold text-sm cursor-pointer"
                        >
                          -
                        </button>
                        <input
                          type="number"
                          min={1}
                          max={10}
                          value={effectiveAds === 0 ? "" : effectiveAds}
                          onChange={(e) => {
                            const raw = e.target.value;
                            const val =
                              raw === ""
                                ? 0
                                : Math.max(1, Math.min(10, Math.round(Number(raw))));
                            applyLangRule(
                              { mode: "ads", isPaid: false, pricePkr: 0, adsRequired: val },
                              false
                            );
                          }}
                          onBlur={() => {
                            const clamped = Math.max(1, Math.min(10, effectiveAds || fallbackAds));
                            applyLangRule(
                              { mode: "ads", isPaid: false, pricePkr: 0, adsRequired: clamped },
                              true
                            );
                          }}
                          className="w-11 px-1 py-1.5 rounded-lg bg-[#0B0D12] border border-sky-400/40 text-xs font-mono-tabular text-sky-300 text-center"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const nextVal = Math.min(10, (effectiveAds || 0) + 1);
                            applyLangRule({
                              mode: "ads",
                              isPaid: false,
                              pricePkr: 0,
                              adsRequired: nextVal,
                            });
                          }}
                          className="w-7 h-7 rounded-lg bg-[#0B0D12] border border-sky-400/40 text-sky-300 font-bold text-sm cursor-pointer"
                        >
                          +
                        </button>
                        <span className="text-[11px] text-sky-300">Ads</span>
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={() =>
                        applyLangRule({
                          mode: "paid",
                          isPaid: true,
                          pricePkr:
                            effectivePrice > 0
                              ? effectivePrice
                              : draft.defaultRegionalPricePkr > 0
                              ? draft.defaultRegionalPricePkr
                              : 10,
                          adsRequired: 0,
                        })
                      }
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-colors ${
                        effectiveMode === "paid"
                          ? "bg-amber-500 text-[#120E04]"
                          : "bg-[#0B0D12] text-slate-300 border border-white/10 hover:text-white"
                      }`}
                    >
                      Paid
                    </button>

                    {effectiveMode === "paid" && (
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={1}
                          max={5000}
                          placeholder="10"
                          value={effectivePrice === 0 ? "" : effectivePrice}
                          onChange={(e) => {
                            const raw = e.target.value;
                            const val = raw === "" ? 0 : Math.max(0, Number(raw));
                            applyLangRule(
                              { mode: "paid", isPaid: true, pricePkr: val, adsRequired: 0 },
                              false
                            );
                          }}
                          onBlur={() => {
                            const clamped = Math.max(1, effectivePrice || draft.defaultRegionalPricePkr || 10);
                            applyLangRule(
                              { mode: "paid", isPaid: true, pricePkr: clamped, adsRequired: 0 },
                              true
                            );
                          }}
                          className="w-16 px-2 py-1.5 rounded-lg bg-[#0B0D12] border border-white/10 text-xs font-mono-tabular text-white text-center placeholder:text-slate-600"
                        />
                        <span className="text-xs text-slate-400">PKR</span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 4. EASYPAISA, JAZZCASH & BANK RAAST ACCOUNTS + REAL SMS/WEBHOOK AUTO-VERIFICATION */}
      {section === "payments" && (
        <div className="space-y-5">
          {/* Receiving Account Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* EasyPaisa Card */}
            <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-[#00D26A]">EasyPaisa Account</h3>
                <button
                  onClick={() =>
                    setDraft({
                      ...draft,
                      easypaisa: {
                        ...draft.easypaisa,
                        enabled: !draft.easypaisa.enabled,
                      },
                    })
                  }
                  className={`px-2.5 py-1 rounded text-xs font-semibold cursor-pointer ${
                    draft.easypaisa.enabled
                      ? "bg-[#00D26A]/20 text-[#00D26A]"
                      : "bg-white/5 text-slate-400"
                  }`}
                >
                  {draft.easypaisa.enabled ? "Active" : "Off"}
                </button>
              </div>
              {draft.easypaisa.enabled && isPlaceholderAccount(draft.easypaisa.number) && (
                <p className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Replace placeholder with your real EasyPaisa 03XX number.</span>
                </p>
              )}
              <div>
                <label className="block text-xs text-slate-400 mb-1">Account Number</label>
                <input
                  type="text"
                  value={draft.easypaisa.number}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      easypaisa: { ...draft.easypaisa, number: e.target.value },
                    })
                  }
                  placeholder="0345-1234567"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-sm font-mono-tabular text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Account Title</label>
                <input
                  type="text"
                  value={draft.easypaisa.accountTitle}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      easypaisa: {
                        ...draft.easypaisa,
                        accountTitle: e.target.value,
                      },
                    })
                  }
                  className="w-full px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white"
                />
              </div>
            </div>

            {/* JazzCash Card */}
            <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-red-400">JazzCash Account</h3>
                <button
                  onClick={() =>
                    setDraft({
                      ...draft,
                      jazzcash: {
                        ...draft.jazzcash,
                        enabled: !draft.jazzcash.enabled,
                      },
                    })
                  }
                  className={`px-2.5 py-1 rounded text-xs font-semibold cursor-pointer ${
                    draft.jazzcash.enabled
                      ? "bg-red-500/20 text-red-400"
                      : "bg-white/5 text-slate-400"
                  }`}
                >
                  {draft.jazzcash.enabled ? "Active" : "Off"}
                </button>
              </div>
              {draft.jazzcash.enabled && isPlaceholderAccount(draft.jazzcash.number) && (
                <p className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Replace placeholder with your real JazzCash 03XX number.</span>
                </p>
              )}
              <div>
                <label className="block text-xs text-slate-400 mb-1">Account Number</label>
                <input
                  type="text"
                  value={draft.jazzcash.number}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      jazzcash: { ...draft.jazzcash, number: e.target.value },
                    })
                  }
                  placeholder="0300-1234567"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-sm font-mono-tabular text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Account Title</label>
                <input
                  type="text"
                  value={draft.jazzcash.accountTitle}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      jazzcash: {
                        ...draft.jazzcash,
                        accountTitle: e.target.value,
                      },
                    })
                  }
                  className="w-full px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white"
                />
              </div>
            </div>

            {/* Bank / RAAST IBAN Card */}
            <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-sky-400 flex items-center gap-1.5">
                  <Building2 className="w-4 h-4" />
                  <span>Bank / RAAST IBAN</span>
                </h3>
                <button
                  onClick={() =>
                    setDraft({
                      ...draft,
                      bankAccount: {
                        enabled: !(draft.bankAccount?.enabled ?? false),
                        bankName: draft.bankAccount?.bankName || "",
                        accountNumber: draft.bankAccount?.accountNumber || "",
                        iban: draft.bankAccount?.iban || "",
                        accountTitle: draft.bankAccount?.accountTitle || "",
                        raastId: draft.bankAccount?.raastId || "",
                      },
                    })
                  }
                  className={`px-2.5 py-1 rounded text-xs font-semibold cursor-pointer ${
                    draft.bankAccount?.enabled
                      ? "bg-sky-500/20 text-sky-400"
                      : "bg-white/5 text-slate-400"
                  }`}
                >
                  {draft.bankAccount?.enabled ? "Active" : "Off"}
                </button>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Bank Name</label>
                <input
                  type="text"
                  value={draft.bankAccount?.bankName || ""}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      bankAccount: {
                        enabled: draft.bankAccount?.enabled ?? false,
                        bankName: e.target.value,
                        accountNumber: draft.bankAccount?.accountNumber || "",
                        iban: draft.bankAccount?.iban || "",
                        accountTitle: draft.bankAccount?.accountTitle || "",
                        raastId: draft.bankAccount?.raastId || "",
                      },
                    })
                  }
                  placeholder="Meezan / HBL / SadaPay / NayaPay"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">IBAN or Account No.</label>
                <input
                  type="text"
                  value={draft.bankAccount?.iban || draft.bankAccount?.accountNumber || ""}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      bankAccount: {
                        enabled: draft.bankAccount?.enabled ?? false,
                        bankName: draft.bankAccount?.bankName || "",
                        accountNumber: e.target.value,
                        iban: e.target.value,
                        accountTitle: draft.bankAccount?.accountTitle || "",
                        raastId: draft.bankAccount?.raastId || "",
                      },
                    })
                  }
                  placeholder="PKXXMEZN0000000000000000"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-xs font-mono-tabular text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Account Title</label>
                <input
                  type="text"
                  value={draft.bankAccount?.accountTitle || ""}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      bankAccount: {
                        enabled: draft.bankAccount?.enabled ?? false,
                        bankName: draft.bankAccount?.bankName || "",
                        accountNumber: draft.bankAccount?.accountNumber || "",
                        iban: draft.bankAccount?.iban || "",
                        accountTitle: e.target.value,
                        raastId: draft.bankAccount?.raastId || "",
                      },
                    })
                  }
                  placeholder="Account Holder Name"
                  className="w-full px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-xs text-white"
                />
              </div>
            </div>
          </div>

          {/* Automatic Real-Time Account Link (SMS / Phone Notification Webhook) */}
          <div className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Webhook className="w-4 h-4 text-[#00D26A]" />
                  <span>Automatic Real-Money Sync (Phone SMS / Bank Alert Link)</span>
                </h3>
                <p className="text-xs text-slate-400 rtl-urdu">
                  جب آپ کے فون پر EasyPaisa (3737)، JazzCash (8558) یا بینک سے پیسے آنے کا میسج آئے گا، تو یہ سسٹم خودکار اس TID کو میچ کر کے یوزر کا ڈاؤن لوڈ فوراً چلا دے گا۔
                </p>
              </div>
              {adminToken && !authStatus?.envWebhookManaged && (
                <button
                  type="button"
                  onClick={handleGenerateWebhookSecret}
                  className="px-3.5 py-2 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold text-xs cursor-pointer"
                >
                  {authStatus?.hasWebhookSecret
                    ? "Rotate Webhook Secret"
                    : "Generate Auto-Sync Secret"}
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
              <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-3 space-y-1.5">
                <span className="text-slate-400">Webhook Endpoint URL (POST)</span>
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono-tabular text-[#00D26A] truncate">
                    {typeof window !== "undefined"
                      ? `${window.location.origin}/api/payments/merchant-webhook`
                      : "/api/payments/merchant-webhook"}
                  </code>
                  <button
                    type="button"
                    onClick={() => {
                      const u = `${window.location.origin}/api/payments/merchant-webhook`;
                      navigator.clipboard?.writeText(u).catch(() => undefined);
                      setCopiedWebhook("url");
                      setTimeout(() => setCopiedWebhook(""), 1800);
                    }}
                    className="px-2 py-1 rounded bg-white/10 text-white shrink-0 flex items-center gap-1 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    <span>{copiedWebhook === "url" ? "Copied" : "Copy"}</span>
                  </button>
                </div>
              </div>

              <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-3 space-y-1.5">
                <span className="text-slate-400">Header: x-webhook-secret</span>
                {generatedWebhookSecret ? (
                  <div className="flex items-center justify-between gap-2">
                    <code className="font-mono-tabular text-amber-300 truncate">
                      {generatedWebhookSecret}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(generatedWebhookSecret).catch(() => undefined);
                        setCopiedWebhook("sec");
                        setTimeout(() => setCopiedWebhook(""), 1800);
                      }}
                      className="px-2 py-1 rounded bg-amber-500/20 text-amber-300 shrink-0 flex items-center gap-1 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedWebhook === "sec" ? "Copied" : "Copy"}</span>
                    </button>
                  </div>
                ) : (
                  <p className="text-slate-300">
                    {authStatus?.hasWebhookSecret
                      ? "Active & encrypted on server (click Rotate to issue a new key)."
                      : "Click 'Generate Auto-Sync Secret' to connect your phone."}
                  </p>
                )}
              </div>
            </div>

            {/* Native Android APK One-Tap Auto-Sync */}
            {androidBridge && (
              <div className="rounded-xl bg-[#0B0D12] border border-[#00D26A]/25 p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5 text-xs">
                  <p className="font-semibold text-white flex items-center gap-1.5">
                    <Smartphone className="w-4 h-4 text-[#00D26A]" />
                    <span>Android Phone Auto-Detector ({nativeSyncOn && nativeNotifAccess ? "Active" : "Ready"})</span>
                  </p>
                  <p className="text-slate-400">
                    Automatically detects EasyPaisa / JazzCash / Bank notifications on your owner phone.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {!nativeNotifAccess && (
                    <button
                      type="button"
                      onClick={() => {
                        androidBridge.requestNotificationListenerPermission?.();
                        setTimeout(() => {
                          setNativeNotifAccess(
                            Boolean(androidBridge.hasNotificationListenerAccess?.())
                          );
                        }, 1200);
                      }}
                      className="px-3 py-1.5 rounded-lg bg-amber-500 text-[#120E04] text-xs font-semibold cursor-pointer"
                    >
                      Grant Notification Access
                    </button>
                  )}
                  {generatedWebhookSecret && (
                    <button
                      type="button"
                      onClick={() => {
                        const url = `${window.location.origin}/api/payments/merchant-webhook`;
                        const ok = androidBridge.configureMerchantWebhookSync?.(
                          url,
                          generatedWebhookSecret,
                          !nativeSyncOn
                        );
                        if (ok) setNativeSyncOn(!nativeSyncOn);
                      }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                        nativeSyncOn
                          ? "bg-[#00D26A]/20 text-[#00D26A] border border-[#00D26A]/40"
                          : "bg-[#00D26A] text-[#07140D]"
                      }`}
                    >
                      {nativeSyncOn ? "Auto-Sync ON" : "Enable Auto-Sync"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Instant SMS Receipt Paste Verifier */}
          {adminToken && (
            <form
              onSubmit={handlePasteSmsSubmit}
              className="rounded-2xl bg-[#141821] border border-white/10 p-5 space-y-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <MessageSquare className="w-4 h-4 text-[#00D26A]" />
                  <span>Paste Real EasyPaisa / JazzCash / Bank SMS Receipt</span>
                </h3>
                <select
                  value={smsMethodHint}
                  onChange={(e) =>
                    setSmsMethodHint(e.target.value as "jazzcash" | "easypaisa" | "bank")
                  }
                  className="px-2.5 py-1 rounded-lg bg-[#0B0D12] border border-white/10 text-xs text-white"
                >
                  <option value="jazzcash">JazzCash</option>
                  <option value="easypaisa">EasyPaisa</option>
                  <option value="bank">Bank / RAAST</option>
                </select>
              </div>
              <textarea
                rows={2}
                value={smsPasteText}
                onChange={(e) => setSmsPasteText(e.target.value)}
                placeholder='Paste SMS here, e.g. "You have received Rs. 10.00 from 03012345678. TID: 9876543210"'
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#0B0D12] border border-white/10 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
              />
              {smsFeedback && (
                <p
                  className={`text-xs rounded-lg px-3 py-2 border ${
                    smsFeedback.ok
                      ? "bg-[#00D26A]/10 border-[#00D26A]/30 text-[#00D26A]"
                      : "bg-red-500/10 border-red-500/30 text-red-400"
                  }`}
                >
                  {smsFeedback.msg}
                </p>
              )}
              <button
                type="submit"
                disabled={smsSubmitting || !smsPasteText.trim()}
                className="px-4 py-2 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold text-xs cursor-pointer disabled:opacity-50"
              >
                {smsSubmitting ? "Matching Receipt..." : "Verify SMS & Auto-Unlock User"}
              </button>
            </form>
          )}

          {/* Submitted Transactions + Verified Credits */}
          <div className="rounded-2xl bg-[#141821] border border-white/10 overflow-hidden">
            <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                Submitted Transactions ({payments.length}) · Verified Credits ({verifiedCredits.length})
              </h3>
              {adminToken && (
                <button
                  type="button"
                  onClick={() => void loadAnalytics()}
                  className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-slate-300 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            {!adminToken ? (
              <div className="p-6 text-center text-xs text-slate-400">
                Unlock Owner Admin PIN above to inspect customer transactions and approve or reject payments.
              </div>
            ) : payments.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                No EasyPaisa, JazzCash, or Bank transactions submitted yet.
              </div>
            ) : (
              <div className="divide-y divide-white/5">
                {payments.map((p) => (
                  <div
                    key={p.id}
                    className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                  >
                    <div>
                      <p className="text-sm font-medium text-white flex items-center gap-2">
                        <span>
                          {p.languageName} · {p.videoTitle}
                        </span>
                        {p.verifiedVia && (
                          <span className="px-1.5 py-0.5 rounded bg-[#00D26A]/15 text-[#00D26A] text-[10px] uppercase font-semibold">
                            {p.verifiedVia}
                          </span>
                        )}
                      </p>
                      <p className="text-slate-400 font-mono-tabular">
                        {p.method.toUpperCase()} · {p.senderPhone} · TID: {p.trxId}
                        {p.orderRef ? ` · ${p.orderRef}` : ""}
                      </p>
                      {p.verificationNote && (
                        <p className="text-[11px] text-[#00D26A] mt-0.5">{p.verificationNote}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="font-mono-tabular font-semibold text-amber-400">
                        PKR {p.amountPkr}
                      </span>
                      <select
                        value={p.status}
                        onChange={(e) =>
                          handlePaymentStatus(
                            p.id,
                            e.target.value as PaymentSubmission["status"]
                          )
                        }
                        className={`px-2 py-1 rounded-lg bg-[#0B0D12] border text-white ${
                          p.status === "verified"
                            ? "border-[#00D26A]/40 text-[#00D26A]"
                            : p.status === "pending"
                            ? "border-amber-500/40 text-amber-300"
                            : "border-red-500/40 text-red-400"
                        }`}
                      >
                        <option value="pending">Pending</option>
                        <option value="verified">Verified</option>
                        <option value="rejected">Rejected</option>
                      </select>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 5. PLAY STORE PUBLISHING & EARNINGS GUIDE (URDU + ENGLISH) */}
      {section === "playstore" && (
        <div className="space-y-5">
          <div className="rounded-2xl bg-[#141821] border border-white/10 p-6 space-y-4">
            <div className="flex items-center gap-2.5 text-[#00D26A]">
              <ShieldCheck className="w-5 h-5" />
              <h2 className="text-base font-bold text-white">
                Play Store Approval, Security & Monthly Earnings Guide
              </h2>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              {/* English Guide */}
              <div className="space-y-3 text-sm text-slate-300 leading-relaxed">
                <h3 className="font-semibold text-white">
                  1. How to Publish Dubox Player on Google Play Store
                </h3>
                <ul className="space-y-2 list-disc list-inside text-xs sm:text-sm text-slate-300">
                  <li>
                    <strong>Android Package (AAB):</strong> Wrap this web app with Capacitor or Trusted Web Activity (TWA / Bubblewrap) to generate a signed <code className="text-[#00D26A]">.aab</code> bundle.
                  </li>
                  <li>
                    <strong>Play Console Account:</strong> Register at Google Play Console ($25 one-time fee) and upload your signed AAB + Privacy Policy URL.
                  </li>
                  <li>
                    <strong>Play Store Security Compliance:</strong> Use Android scoped media permissions (<code className="text-[#00D26A]">READ_MEDIA_VIDEO</code>) and keep user videos inside private app storage—no unauthorized scraping or background tracking.
                  </li>
                  <li>
                    <strong>Google AdMob Automatic Ads & Payouts:</strong> Connect your AdMob Publisher ID above. Google automatically fills ads from advertisers worldwide, tracks views, and transfers your monthly earnings directly to your Pakistani Bank Account (IBAN Wire Transfer) once your balance reaches $100.
                  </li>
                </ul>
              </div>

              {/* Urdu Guide */}
              <div className="rtl-urdu space-y-3 text-sm text-slate-200 leading-loose bg-[#0B0D12] border border-white/10 rounded-2xl p-5">
                <h3 className="font-bold text-[#00D26A] text-base">
                  پلے اسٹور پر اپلوڈ اور ماہانہ کمائی کا مکمل طریقہ
                </h3>
                <ul className="space-y-2.5 text-xs sm:text-sm text-slate-200">
                  <li>
                    <CheckCircle2 className="w-4 h-4 text-[#00D26A] inline ml-1.5" />
                    <strong>پلے اسٹور پر کیسے چڑھائیں:</strong> اس ایپ کو Capacitor یا TWA کے ذریعے Android App Bundle (.aab) بنا کر Google Play Console پر اپلوڈ کریں (صرف ایک دفعہ 25 ڈالر فیس ہوتی ہے)۔
                  </li>
                  <li>
                    <CheckCircle2 className="w-4 h-4 text-[#00D26A] inline ml-1.5" />
                    <strong>پلے اسٹور سیکیورٹی:</strong> صرف گیلری ویڈیوز کی اجازت (READ_MEDIA_VIDEO) اور Privacy Policy شامل کریں تاکہ گوگل کی طرف سے کوئی مسئلہ نہ آئے۔
                  </li>
                  <li>
                    <CheckCircle2 className="w-4 h-4 text-[#00D26A] inline ml-1.5" />
                    <strong>اشتہارات سے خودکار کمائی (AdMob):</strong> جب آپ Google AdMob سے اپنا Publisher ID ایڈمن پینل میں لگائیں گے، تو گوگل خود بخود کمپنیوں کے اشتہارات چلائے گا۔ جتنے زیادہ لوگ ایپ استعمال اور ویڈیو ڈاؤن لوڈ کریں گے، اتنے ڈالر آپ کے AdMob اکاؤنٹ میں جمع ہوں گے اور ہر مہینے کی 21 تاریخ کو سیدھا آپ کے پاکستانی بینک اکاؤنٹ (IBAN) میں آ جائیں گے۔
                  </li>
                  <li>
                    <CheckCircle2 className="w-4 h-4 text-[#00D26A] inline ml-1.5" />
                    <strong>علاقائی زبانوں سے کمائی:</strong> پشتو، سرائیکی، بلوچی، سندھی، تامل جیسی زبانوں کی قیمت (مثلاً 10 یا 20 روپے) آپ ایڈمن کنٹرول سے سیٹ کر کے سیدھا اپنے EasyPaisa یا JazzCash میں وصول کر سکتے ہیں۔
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Sticky Floating Save Toast (Visible while scrolled down in Language List) */}
      {(saving || saveNote || saveError) && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 px-4 py-2.5 rounded-xl shadow-2xl border backdrop-blur-md text-xs font-semibold flex items-center gap-2 bg-[#141821]/95 border-white/15">
          {saving ? (
            <span className="text-amber-300">محفوظ ہو رہا ہے (Saving...)</span>
          ) : saveError ? (
            <span className="text-red-400">{saveError}</span>
          ) : (
            <span className="text-[#00D26A]">{saveNote}</span>
          )}
        </div>
      )}

      {/* Centered Inline Owner Admin PIN Unlock & Save Modal */}
      {pinModalOpen && !adminToken && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <form
            onSubmit={handleAdminAuthSubmit}
            className="w-full max-w-sm rounded-2xl bg-[#141821] border border-amber-500/40 p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-amber-400">
                <KeyRound className="w-5 h-5" />
                <h3 className="text-sm font-bold text-white">
                  {authStatus?.configured
                    ? "Unlock Admin PIN to Save"
                    : "Create Admin PIN & Save"}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  pendingSaveAfterUnlockRef.current = false;
                  setPinModalOpen(false);
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-slate-300 rtl-urdu leading-relaxed">
              {authStatus?.configured
                ? "اپنی تبدیلی محفوظ کرنے کے لیے اپنا ایڈمن پن (PIN) درج کریں، ان لاک ہوتے ہی سیٹنگ خودکار محفوظ ہو جائے گی۔"
                : "پہلی بار کم از کم 4 ہندسوں کا اپنا ایڈمن پن (PIN) بنائیں تاکہ صرف آپ قیمتیں اور اشتہار بدل سکیں اور تبدیلی فوراً محفوظ ہو جائے۔"}
            </p>

            <input
              type="password"
              autoFocus
              required
              minLength={4}
              maxLength={64}
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              placeholder={authStatus?.configured ? "Enter Admin PIN" : "Create 4+ char PIN (e.g. 1234)"}
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#0B0D12] border border-white/15 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
            />

            {authError && (
              <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
                {authError}
              </p>
            )}

            <button
              type="submit"
              disabled={authLoading}
              className="w-full py-2.5 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Unlock className="w-4 h-4" />
              <span>
                {authLoading
                  ? "Saving..."
                  : authStatus?.configured
                  ? "Unlock & Save"
                  : "Set PIN & Save"}
              </span>
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
