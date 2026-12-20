import { useEffect, useMemo, useRef, useState } from "react";
import QRCode from "qrcode";
import {
  AlertTriangle,
  ArrowLeft,
  Building2,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  Download,
  Globe,
  Loader2,
  Lock,
  Play,
  QrCode,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Tv,
  X,
} from "lucide-react";
import { WORLD_LANGUAGES } from "../data/languages";
import type {
  AdminConfig,
  DubbedTrack,
  VaultVideo,
  WorldLanguage,
} from "../types/app";

interface LanguageDownloadModalProps {
  video: VaultVideo | null;
  existingTracks: DubbedTrack[];
  adminConfig: AdminConfig;
  activeDubJobs?: Array<{ languageCode: string; percent: number; detail: string }>;
  onClose: () => void;
  onStartDownload: (
    language: WorldLanguage,
    paidAmountPkr: number,
    paymentToken?: string
  ) => void;
  onPlayTrack: (video: VaultVideo, track: DubbedTrack) => void;
}

type PayMethod = "easypaisa" | "jazzcash" | "bank";

interface PendingOrderState {
  paymentId: string;
  orderRef: string;
  trxId: string;
  method: PayMethod;
  amountPkr: number;
  languageCode: string;
}

function isDummyAccountValue(raw: string): boolean {
  const digits = String(raw || "").replace(/[^\d]/g, "");
  if (!digits || digits.length < 8) return true;
  if (digits === "03000000000" || digits === "03450000000") return true;
  const tail = digits.slice(-7);
  return /^(\d)\1+$/.test(tail);
}

function findMatchingWorldLanguage(query: string): WorldLanguage | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  if (/(qaisrani|kesrani|kaksarani|kasrani|qasarani|قیصرانی|کیسرانی|قصرانی|ککسرانی|کسرانی)/i.test(q)) {
    const qaisrani = WORLD_LANGUAGES.find((l) => l.code === "bal-qaisrani");
    if (qaisrani) return qaisrani;
  }
  return WORLD_LANGUAGES.find((l) => {
    const baseName = l.name.replace(/\s*\([^)]*\)/g, "").trim().toLowerCase();
    const aliasTokens = (l.aliases || "")
      .toLowerCase()
      .split(/[,/]+/)
      .flatMap((s) => {
        const t = s.trim();
        return t ? [t, ...t.split(/\s+/)] : [];
      })
      .filter(Boolean);
    return (
      l.code.toLowerCase() === q ||
      l.name.toLowerCase() === q ||
      baseName === q ||
      l.nativeName.toLowerCase() === q ||
      aliasTokens.includes(q)
    );
  });
}

export function LanguageDownloadModal({
  video,
  existingTracks,
  adminConfig,
  activeDubJobs = [],
  onClose,
  onStartDownload,
  onPlayTrack,
}: LanguageDownloadModalProps) {
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<"all" | "free" | "regional" | "downloaded">("all");
  const [checkoutLang, setCheckoutLang] = useState<{
    lang: WorldLanguage;
    pricePkr: number;
    orderRef: string;
  } | null>(null);
  const [payMethod, setPayMethod] = useState<PayMethod>("jazzcash");
  const [senderPhone, setSenderPhone] = useState("");
  const [trxId, setTrxId] = useState("");
  const [payError, setPayError] = useState("");
  const [paySubmitting, setPaySubmitting] = useState(false);
  const [copiedNum, setCopiedNum] = useState(false);
  const [copiedRef, setCopiedRef] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string>("");
  const [pendingOrder, setPendingOrder] = useState<PendingOrderState | null>(null);
  const triggeredOrderIdsRef = useRef<Set<string>>(new Set());

  // Multi-Ad Reward Unlock state
  const [adUnlockState, setAdUnlockState] = useState<{
    lang: WorldLanguage;
    sessionId: string;
    totalAds: number;
    currentAd: number;
    countdown: number;
    busy: boolean;
    error: string;
  } | null>(null);

  const downloadedMap = useMemo(() => {
    const map = new Map<string, DubbedTrack>();
    for (const t of existingTracks) {
      if (video && t.videoId === video.id) {
        map.set(t.languageCode, t);
      }
    }
    return map;
  }, [existingTracks, video]);

  const availableMethods = useMemo(() => {
    const methods: Array<{
      id: PayMethod;
      label: string;
      sub: string;
      number: string;
      title: string;
      configured: boolean;
    }> = [];
    if (adminConfig.jazzcash.enabled) {
      methods.push({
        id: "jazzcash",
        label: "JazzCash",
        sub: "Mobile Wallet / App",
        number: adminConfig.jazzcash.number,
        title: adminConfig.jazzcash.accountTitle,
        configured: !isDummyAccountValue(adminConfig.jazzcash.number),
      });
    }
    if (adminConfig.easypaisa.enabled) {
      methods.push({
        id: "easypaisa",
        label: "EasyPaisa",
        sub: "Mobile Wallet / App",
        number: adminConfig.easypaisa.number,
        title: adminConfig.easypaisa.accountTitle,
        configured: !isDummyAccountValue(adminConfig.easypaisa.number),
      });
    }
    if (adminConfig.bankAccount?.enabled) {
      const bank = adminConfig.bankAccount;
      const dest = bank.iban?.trim() || bank.raastId?.trim() || bank.accountNumber?.trim() || "";
      methods.push({
        id: "bank",
        label: bank.bankName || "Bank / RAAST",
        sub: "RAAST IBAN Transfer",
        number: dest,
        title: bank.accountTitle || "Owner Bank Account",
        configured: dest.replace(/[\s-]/g, "").length >= 8 && !/^0+$/.test(dest.replace(/[\s-]/g, "")),
      });
    }
    return methods;
  }, [adminConfig]);

  // Keep selected payment method valid
  useEffect(() => {
    if (availableMethods.length === 0) return;
    const cur = availableMethods.find((m) => m.id === payMethod);
    if (!cur) {
      const firstReal = availableMethods.find((m) => m.configured) || availableMethods[0];
      setPayMethod(firstReal.id);
    }
  }, [availableMethods, payMethod]);

  const activeMethodInfo =
    availableMethods.find((m) => m.id === payMethod) || availableMethods[0];

  // Generate real QR code for active receiving account + exact PKR amount + Order Ref
  useEffect(() => {
    if (!checkoutLang || !activeMethodInfo || !activeMethodInfo.configured) {
      setQrDataUrl("");
      return;
    }
    const qrPayload =
      activeMethodInfo.id === "bank"
        ? `RAAST|BANK:${activeMethodInfo.label}|ACC:${activeMethodInfo.number}|NAME:${activeMethodInfo.title}|AMT:PKR ${checkoutLang.pricePkr}|REF:${checkoutLang.orderRef}`
        : `${activeMethodInfo.id.toUpperCase()}|MOBILE:${activeMethodInfo.number}|NAME:${activeMethodInfo.title}|AMT:PKR ${checkoutLang.pricePkr}|REF:${checkoutLang.orderRef}`;

    QRCode.toDataURL(qrPayload, {
      width: 196,
      margin: 2,
      color: { dark: "#0B0D12", light: "#FFFFFF" },
    })
      .then((url) => setQrDataUrl(url))
      .catch(() => setQrDataUrl(""));
  }, [checkoutLang, activeMethodInfo]);

  // Poll server every 2s while order is pending real account credit — AUTO-DOWNLOADS immediately on match!
  useEffect(() => {
    if (!pendingOrder || !checkoutLang || !video) return;
    let cancelled = false;
    const storageKey = `dubox_pending_order_${video.id}_${checkoutLang.lang.code}`;

    const pollOnce = async () => {
      try {
        const res = await fetch(
          `/api/payments/status/${encodeURIComponent(
            pendingOrder.paymentId
          )}?videoId=${encodeURIComponent(video.id)}`
        );
        if (!res.ok) return;
        const json = (await res.json()) as {
          ok?: boolean;
          status?: "verified" | "pending" | "rejected";
          paymentToken?: string;
          verificationNote?: string;
        };
        if (cancelled || !json.ok) return;

        if (json.status === "verified" && json.paymentToken) {
          if (triggeredOrderIdsRef.current.has(pendingOrder.paymentId)) return;
          triggeredOrderIdsRef.current.add(pendingOrder.paymentId);
          try {
            localStorage.removeItem(storageKey);
          } catch {
            // ignore
          }
          const selected = checkoutLang;
          setPendingOrder(null);
          setCheckoutLang(null);
          setSenderPhone("");
          setTrxId("");
          onStartDownload(selected.lang, selected.pricePkr, json.paymentToken);
          onClose();
        } else if (json.status === "rejected") {
          try {
            localStorage.removeItem(storageKey);
          } catch {
            // ignore
          }
          setPendingOrder(null);
          setPayError(
            "Payment verification rejected: no matching funds were found in the receiving account."
          );
        }
      } catch {
        // retry on next interval
      }
    };

    void pollOnce();
    const timer = setInterval(() => void pollOnce(), 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pendingOrder, checkoutLang, video, onStartDownload, onClose]);

  // Reset ad-unlock and checkout state when switching videos
  useEffect(() => {
    setAdUnlockState(null);
    setCheckoutLang(null);
    setPendingOrder(null);
    setPayError("");
  }, [video?.id]);

  // Countdown timer for sequential rewarded ads
  useEffect(() => {
    if (!adUnlockState || adUnlockState.countdown <= 0) return;
    const t = setInterval(() => {
      setAdUnlockState((prev) =>
        prev ? { ...prev, countdown: Math.max(0, prev.countdown - 1) } : null
      );
    }, 1000);
    return () => clearInterval(t);
  }, [adUnlockState?.sessionId, adUnlockState?.currentAd, adUnlockState?.countdown]);

  const getEffectivePricing = (lang: WorldLanguage) => {
    const override = adminConfig.languageOverrides[lang.code];
    const fallbackAds = Math.max(
      1,
      Math.min(10, Math.round(Number(adminConfig.defaultRegionalAdsRequired ?? 3)))
    );
    if (override) {
      if (override.mode === "free") {
        return { mode: "free" as const, isPaid: false, pricePkr: 0, adsRequired: 0 };
      }
      if (override.mode === "ads") {
        const ads = Math.max(
          1,
          Math.min(10, Math.round(Number(override.adsRequired || fallbackAds)))
        );
        return { mode: "ads" as const, isPaid: false, pricePkr: 0, adsRequired: ads };
      }
      if (override.mode === "paid") {
        const p = Math.max(0, Number(override.pricePkr || 0));
        return p > 0
          ? { mode: "paid" as const, isPaid: true, pricePkr: p, adsRequired: 0 }
          : { mode: "free" as const, isPaid: false, pricePkr: 0, adsRequired: 0 };
      }
      const p = Math.max(0, Number(override.pricePkr || 0));
      if (override.isPaid && p > 0) {
        return { mode: "paid" as const, isPaid: true, pricePkr: p, adsRequired: 0 };
      }
      if (!override.isPaid && Number(override.adsRequired || 0) > 0) {
        return {
          mode: "ads" as const,
          isPaid: false,
          pricePkr: 0,
          adsRequired: Math.max(1, Math.min(10, Math.round(Number(override.adsRequired)))),
        };
      }
      return { mode: "free" as const, isPaid: false, pricePkr: 0, adsRequired: 0 };
    }
    if (lang.tier === "regional") {
      if (adminConfig.defaultRegionalMode === "free") {
        return { mode: "free" as const, isPaid: false, pricePkr: 0, adsRequired: 0 };
      }
      if (adminConfig.defaultRegionalMode === "ads") {
        return { mode: "ads" as const, isPaid: false, pricePkr: 0, adsRequired: fallbackAds };
      }
      const regPrice = Math.max(
        0,
        Number(adminConfig.defaultRegionalPricePkr ?? lang.defaultPricePkr ?? 10)
      );
      return regPrice > 0
        ? { mode: "paid" as const, isPaid: true, pricePkr: regPrice, adsRequired: 0 }
        : { mode: "free" as const, isPaid: false, pricePkr: 0, adsRequired: 0 };
    }
    const natPrice = Math.max(0, Number(adminConfig.defaultNationalPricePkr ?? 0));
    return natPrice > 0
      ? { mode: "paid" as const, isPaid: true, pricePkr: natPrice, adsRequired: 0 }
      : { mode: "free" as const, isPaid: false, pricePkr: 0, adsRequired: 0 };
  };

  const filteredLanguages = useMemo(() => {
    const q = search.trim().toLowerCase();
    return WORLD_LANGUAGES.filter((lang) => {
      const { mode } = getEffectivePricing(lang);
      const isDownloaded = downloadedMap.has(lang.code);
      if (tab === "free" && mode !== "free") return false;
      if (tab === "regional" && lang.tier !== "regional") return false;
      if (tab === "downloaded" && !isDownloaded) return false;
      if (!q) return true;
      return (
        lang.name.toLowerCase().includes(q) ||
        lang.nativeName.toLowerCase().includes(q) ||
        lang.country.toLowerCase().includes(q) ||
        lang.code.toLowerCase().includes(q) ||
        Boolean(lang.aliases?.toLowerCase().includes(q))
      );
    }).sort((a, b) => {
      const ad = downloadedMap.has(a.code) ? 1 : 0;
      const bd = downloadedMap.has(b.code) ? 1 : 0;
      if (ad !== bd) return bd - ad;
      const ap = a.popular ? 1 : 0;
      const bp = b.popular ? 1 : 0;
      return bp - ap;
    });
  }, [search, tab, downloadedMap, adminConfig]);

  if (!video) return null;

  const startAdUnlockFlow = async (lang: WorldLanguage, adsRequired: number) => {
    setAdUnlockState({
      lang,
      sessionId: "",
      totalAds: adsRequired,
      currentAd: 1,
      countdown: 4,
      busy: true,
      error: "",
    });
    try {
      const res = await fetch("/api/ads/reward-start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoId: video.id,
          languageCode: lang.code,
          languageName: lang.name,
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        unlocked?: boolean;
        sessionId?: string;
        adsRequired?: number;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        setAdUnlockState((prev) =>
          prev ? { ...prev, busy: false, error: json.error || "Could not start ad session." } : null
        );
        return;
      }
      if (json.unlocked) {
        setAdUnlockState(null);
        onStartDownload(lang, 0);
        onClose();
        return;
      }
      setAdUnlockState({
        lang,
        sessionId: json.sessionId || "",
        totalAds: json.adsRequired || adsRequired,
        currentAd: 1,
        countdown: 4,
        busy: false,
        error: "",
      });
    } catch {
      setAdUnlockState((prev) =>
        prev ? { ...prev, busy: false, error: "Network error starting ad session." } : null
      );
    }
  };

  const handleAdvanceRewardAd = async () => {
    if (!adUnlockState || adUnlockState.countdown > 0 || adUnlockState.busy || !adUnlockState.sessionId) {
      return;
    }
    setAdUnlockState((prev) => (prev ? { ...prev, busy: true, error: "" } : null));
    try {
      const res = await fetch("/api/ads/reward-step", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: adUnlockState.sessionId }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        adsWatched?: number;
        adsRequired?: number;
        unlocked?: boolean;
        paymentToken?: string;
        error?: string;
      };
      if (!res.ok || !json.ok) {
        setAdUnlockState((prev) =>
          prev ? { ...prev, busy: false, error: json.error || "Please wait for ad timer." } : null
        );
        return;
      }
      if (json.unlocked && json.paymentToken) {
        const targetLang = adUnlockState.lang;
        setAdUnlockState(null);
        onStartDownload(targetLang, 0, json.paymentToken);
        onClose();
        return;
      }
      setAdUnlockState((prev) =>
        prev
          ? {
              ...prev,
              currentAd: (json.adsWatched || prev.currentAd) + 1,
              countdown: 4,
              busy: false,
              error: "",
            }
          : null
      );
    } catch {
      setAdUnlockState((prev) =>
        prev ? { ...prev, busy: false, error: "Network error verifying ad step." } : null
      );
    }
  };

  const handleLanguageClick = (lang: WorldLanguage) => {
    const existing = downloadedMap.get(lang.code);
    if (existing) {
      onPlayTrack(video, existing);
      onClose();
      return;
    }
    const { mode, pricePkr, adsRequired } = getEffectivePricing(lang);
    if (mode === "ads" && adsRequired > 0) {
      void startAdUnlockFlow(lang, adsRequired);
      return;
    }
    if (mode === "paid" && pricePkr > 0) {
      const orderRef = `DBX-${Math.floor(10000 + Math.random() * 89999)}`;
      setCheckoutLang({ lang, pricePkr, orderRef });
      setPayError("");
      setPendingOrder(null);
      try {
        const savedRaw = localStorage.getItem(
          `dubox_pending_order_${video.id}_${lang.code}`
        );
        if (savedRaw) {
          const parsed = JSON.parse(savedRaw) as PendingOrderState;
          if (parsed?.paymentId && parsed.languageCode === lang.code) {
            setPendingOrder(parsed);
          }
        }
      } catch {
        // ignore
      }
      return;
    }
    onStartDownload(lang, 0);
    onClose();
  };

  const handleCopyText = (val: string, kind: "num" | "ref") => {
    navigator.clipboard?.writeText(val).catch(() => undefined);
    if (kind === "num") {
      setCopiedNum(true);
      setTimeout(() => setCopiedNum(false), 1800);
    } else {
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 1800);
    }
  };

  const handlePaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkoutLang || !activeMethodInfo) return;
    setPayError("");
    setPaySubmitting(true);
    try {
      const res = await fetch("/api/payments/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderRef: checkoutLang.orderRef,
          videoId: video.id,
          videoTitle: video.title,
          languageCode: checkoutLang.lang.code,
          languageName: checkoutLang.lang.name,
          method: activeMethodInfo.id,
          senderPhone,
          trxId,
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        status?: "verified" | "pending";
        paymentToken?: string;
        payment?: { id: string; trxId: string; amountPkr: number };
        error?: string;
      };
      if (!res.ok || !json.ok || !json.payment) {
        setPayError(json.error || "Payment verification failed.");
        return;
      }

      if (json.status === "verified" && json.paymentToken) {
        if (triggeredOrderIdsRef.current.has(json.payment.id)) return;
        triggeredOrderIdsRef.current.add(json.payment.id);
        const selected = checkoutLang;
        setCheckoutLang(null);
        setPendingOrder(null);
        setSenderPhone("");
        setTrxId("");
        onStartDownload(selected.lang, selected.pricePkr, json.paymentToken);
        onClose();
        return;
      }

      // Real verification pending: wait for funds receipt in owner's account (auto-polls & auto-downloads!)
      const order: PendingOrderState = {
        paymentId: json.payment.id,
        orderRef: checkoutLang.orderRef,
        trxId: json.payment.trxId,
        method: activeMethodInfo.id,
        amountPkr: json.payment.amountPkr,
        languageCode: checkoutLang.lang.code,
      };
      try {
        localStorage.setItem(
          `dubox_pending_order_${video.id}_${checkoutLang.lang.code}`,
          JSON.stringify(order)
        );
      } catch {
        // ignore
      }
      setPendingOrder(order);
    } catch {
      setPayError("Network error while submitting payment details.");
    } finally {
      setPaySubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm">
      <div className="w-full sm:max-w-2xl max-h-[92vh] flex flex-col rounded-t-3xl sm:rounded-2xl bg-[#141821] border border-white/10 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-white/10">
          {adUnlockState ? (
            <button
              onClick={() => setAdUnlockState(null)}
              className="flex items-center gap-2 text-sm text-slate-300 hover:text-white cursor-pointer min-h-[40px]"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Languages</span>
            </button>
          ) : checkoutLang ? (
            <button
              onClick={() => {
                setCheckoutLang(null);
                setPendingOrder(null);
              }}
              className="flex items-center gap-2 text-sm text-slate-300 hover:text-white cursor-pointer min-h-[40px]"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Languages</span>
            </button>
          ) : (
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-12 h-8 rounded-lg bg-slate-800 overflow-hidden shrink-0">
                {video.thumbnailDataUrl ? (
                  <img
                    src={video.thumbnailDataUrl}
                    alt={video.title}
                    className="w-full h-full object-cover"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-slate-500">
                    <Globe className="w-4 h-4" />
                  </div>
                )}
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-white truncate">
                  Download Multi-Speaker Dubbing
                </h2>
                <p className="text-xs text-slate-400 truncate rtl-urdu text-right sm:text-left">
                  {video.title} · دنیا کی کوئی بھی زبان منتخب کریں (ہر کردار کی الگ آواز)
                </p>
              </div>
            </div>
          )}
          <button
            onClick={() => {
              setAdUnlockState(null);
              onClose();
            }}
            aria-label="Close"
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {adUnlockState ? (
          <div className="p-6 overflow-y-auto space-y-5 text-center">
            <div className="flex items-center justify-between text-xs text-slate-400 border-b border-white/10 pb-3">
              <span className="font-semibold text-sky-400 flex items-center gap-1.5">
                <Tv className="w-4 h-4" />
                <span>Sponsored · Google AdMob</span>
              </span>
              <span className="font-mono-tabular font-bold text-white">
                Ad {adUnlockState.currentAd} / {adUnlockState.totalAds}
              </span>
            </div>

            <div className="w-16 h-16 mx-auto rounded-2xl bg-sky-500/15 border border-sky-400/30 flex items-center justify-center">
              <ShieldCheck className="w-8 h-8 text-sky-400" />
            </div>

            <div className="space-y-1.5">
              <h3 className="text-lg font-bold text-white">
                Unlock {adUnlockState.lang.name} ({adUnlockState.lang.nativeName})
              </h3>
              <p className="text-xs text-slate-300 rtl-urdu leading-relaxed max-w-md mx-auto">
                یہ زبان ان لاک کرنے کے لیے{" "}
                <span className="text-sky-400 font-bold">{adUnlockState.totalAds} اشتہار (Ads)</span>{" "}
                دیکھیں — ابھی اشتہار نمبر{" "}
                <span className="text-white font-bold">{adUnlockState.currentAd}</span> چل رہا ہے۔
              </p>
            </div>

            {/* Step progress bar across required ads */}
            <div className="flex items-center justify-center gap-2 max-w-xs mx-auto">
              {Array.from({ length: adUnlockState.totalAds }, (_, i) => {
                const done = i + 1 < adUnlockState.currentAd;
                const active = i + 1 === adUnlockState.currentAd;
                return (
                  <div
                    key={i}
                    className={`h-2 flex-1 rounded-full transition-colors ${
                      done
                        ? "bg-[#00D26A]"
                        : active
                        ? "bg-sky-400"
                        : "bg-white/10"
                    }`}
                  />
                );
              })}
            </div>

            <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-4 space-y-2">
              <p className="text-sm font-semibold text-white">
                {adminConfig.offlineAdHeadline || "AdMob Verified Partner Placement"}
              </p>
              <p className="text-xs text-slate-400">
                Rewarded Ad {adUnlockState.currentAd} of {adUnlockState.totalAds} ·{" "}
                {adminConfig.adMobAppId || "Google AdMob"}
              </p>
            </div>

            {adUnlockState.error && (
              <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
                {adUnlockState.error}
              </p>
            )}

            <button
              type="button"
              disabled={adUnlockState.countdown > 0 || adUnlockState.busy || !adUnlockState.sessionId}
              onClick={() => void handleAdvanceRewardAd()}
              className="w-full py-3 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-bold text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-40"
            >
              {adUnlockState.busy ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Loading Ad...</span>
                </>
              ) : adUnlockState.countdown > 0 ? (
                <span>
                  Ad {adUnlockState.currentAd}/{adUnlockState.totalAds} · Wait {adUnlockState.countdown}s
                </span>
              ) : adUnlockState.currentAd < adUnlockState.totalAds ? (
                <span>
                  Next Ad ({adUnlockState.currentAd + 1}/{adUnlockState.totalAds})
                </span>
              ) : (
                <span>Unlock & Start {adUnlockState.lang.name} Download</span>
              )}
            </button>
          </div>
        ) : checkoutLang ? (
          pendingOrder ? (
            <div className="p-6 overflow-y-auto space-y-5 text-center">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
                <Loader2 className="w-7 h-7 animate-spin" />
              </div>

              <div className="space-y-1.5">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-500/15 text-amber-300 text-xs font-semibold">
                  <Clock className="w-3.5 h-3.5" />
                  <span>Awaiting Real Account Credit</span>
                </span>
                <h3 className="text-lg font-bold text-white pt-1">
                  Verifying PKR {pendingOrder.amountPkr} · {checkoutLang.lang.name}
                </h3>
                <p className="text-xs text-slate-300 rtl-urdu leading-relaxed max-w-md mx-auto">
                  آپ کی ٹرانزیکشن آئی ڈی (<span className="font-mono-tabular text-white">{pendingOrder.trxId}</span>) جمع ہو چکی ہے۔ جیسے ہی{" "}
                  <span className="text-[#00D26A] font-semibold">PKR {pendingOrder.amountPkr}</span> اصل میں اکاؤنٹ میں موصول ہوں گے، ڈاؤن لوڈنگ خودکار شروع ہو جائے گی۔
                </p>
              </div>

              <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-4 text-left space-y-2 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-400">Payment Channel</span>
                  <span className="text-white font-semibold uppercase">{pendingOrder.method}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Transaction ID (TID)</span>
                  <span className="text-[#00D26A] font-mono-tabular font-semibold">{pendingOrder.trxId}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Order Reference</span>
                  <span className="text-white font-mono-tabular">{pendingOrder.orderRef}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Live Status</span>
                  <span className="text-amber-400 font-semibold flex items-center gap-1.5">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Checking every 2s...
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    try {
                      localStorage.removeItem(
                        `dubox_pending_order_${video.id}_${checkoutLang.lang.code}`
                      );
                    } catch {
                      // ignore
                    }
                    setPendingOrder(null);
                  }}
                  className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-slate-200 cursor-pointer"
                >
                  Enter Different TID
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handlePaymentSubmit} className="p-5 overflow-y-auto space-y-4">
              <div className="rounded-xl bg-[#0B0D12] border border-amber-500/30 p-4 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold text-white">
                    {checkoutLang.lang.name} ({checkoutLang.lang.nativeName})
                  </span>
                  <span className="font-mono-tabular text-base font-bold text-amber-400">
                    PKR {checkoutLang.pricePkr}
                  </span>
                </div>
                <p className="text-xs text-slate-400 rtl-urdu">
                  اصلی رقم بھیجنے کے بعد ٹرانزیکشن آئی ڈی درج کریں — اکاؤنٹ میں پیسے آتے ہی ڈاؤن لوڈ خودکار شروع ہو جائے گا۔
                </p>
              </div>

              {/* Payment Method Cards (JazzCash, EasyPaisa, Bank/RAAST) */}
              <div className={`grid gap-2.5 ${availableMethods.length >= 3 ? "grid-cols-3" : "grid-cols-2"}`}>
                {availableMethods.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setPayMethod(m.id)}
                    className={`p-3 rounded-xl border text-left transition-colors cursor-pointer ${
                      payMethod === m.id
                        ? m.id === "easypaisa"
                          ? "border-[#00D26A] bg-[#00D26A]/10"
                          : m.id === "jazzcash"
                          ? "border-red-500 bg-red-500/10"
                          : "border-sky-400 bg-sky-500/10"
                        : "border-white/10 bg-[#0B0D12] hover:border-white/20"
                    }`}
                  >
                    <p className="text-xs sm:text-sm font-semibold text-white truncate flex items-center gap-1.5">
                      {m.id === "bank" && <Building2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />}
                      <span className="truncate">{m.label}</span>
                    </p>
                    <p className="text-[11px] text-slate-400 mt-0.5 truncate">{m.sub}</p>
                  </button>
                ))}
              </div>

              {activeMethodInfo && !activeMethodInfo.configured ? (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 flex items-start gap-3 text-xs text-amber-200">
                  <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-semibold text-amber-300">
                      Real Receiving Account Not Configured Yet
                    </p>
                    <p className="rtl-urdu leading-relaxed">
                      ایڈمن پینل (Admin &rarr; EasyPaisa & JazzCash) میں جا کر اپنا اصلی EasyPaisa، JazzCash یا بینک / RAAST اکاؤنٹ نمبر درج کریں۔ ڈمی نمبر (0300-0000000) پر پیمنٹ قبول نہیں کی جاتی۔
                    </p>
                  </div>
                </div>
              ) : activeMethodInfo ? (
                <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-4 space-y-3">
                  <div className="flex flex-col sm:flex-row items-center gap-4">
                    {qrDataUrl && (
                      <div className="shrink-0 flex flex-col items-center gap-1.5">
                        <div className="p-2 rounded-xl bg-white shadow">
                          <img
                            src={qrDataUrl}
                            alt="Payment QR Code"
                            className="w-28 h-28 sm:w-32 sm:h-32 object-contain"
                          />
                        </div>
                        <span className="text-[10px] text-slate-400 flex items-center gap-1">
                          <QrCode className="w-3 h-3 text-[#00D26A]" />
                          Scan QR Details
                        </span>
                      </div>
                    )}

                    <div className="flex-1 w-full space-y-2.5 min-w-0">
                      <p className="text-xs text-slate-300 rtl-urdu">
                        نیچے دیے گئے {activeMethodInfo.label} اکاؤنٹ پر{" "}
                        <span className="text-white font-semibold">PKR {checkoutLang.pricePkr}</span> بھیجیں:
                      </p>

                      <div className="flex items-center justify-between gap-2 rounded-lg bg-[#141821] px-3 py-2 border border-white/5">
                        <div className="min-w-0">
                          <p className="font-mono-tabular text-sm sm:text-base font-bold text-white truncate">
                            {activeMethodInfo.number}
                          </p>
                          <p className="text-[11px] text-slate-400 truncate">
                            Title: {activeMethodInfo.title}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCopyText(activeMethodInfo.number, "num")}
                          className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center gap-1 shrink-0 cursor-pointer"
                        >
                          <Copy className="w-3.5 h-3.5" />
                          <span>{copiedNum ? "Copied" : "Copy"}</span>
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 rounded-lg bg-[#141821] px-3 py-1.5 border border-white/5">
                        <div className="text-[11px]">
                          <span className="text-slate-400">Ref: </span>
                          <span className="font-mono-tabular font-semibold text-[#00D26A]">
                            {checkoutLang.orderRef}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCopyText(checkoutLang.orderRef, "ref")}
                          className="text-[11px] text-slate-300 hover:text-white flex items-center gap-1 cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          <span>{copiedRef ? "Copied" : "Copy Ref"}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Your Mobile Number (03XX-XXXXXXX)
                  </label>
                  <input
                    type="tel"
                    required
                    value={senderPhone}
                    onChange={(e) => setSenderPhone(e.target.value)}
                    placeholder="0301-2345678"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Official Receipt TID / Trx ID
                  </label>
                  <input
                    type="text"
                    required
                    value={trxId}
                    onChange={(e) => setTrxId(e.target.value)}
                    placeholder="e.g. 09283746510"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A] font-mono-tabular"
                  />
                </div>
              </div>

              {payError && (
                <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
                  {payError}
                </p>
              )}

              <button
                type="submit"
                disabled={paySubmitting || !activeMethodInfo?.configured}
                className="w-full py-3 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold text-sm flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
              >
                <CreditCard className="w-4 h-4" />
                <span>
                  {paySubmitting
                    ? "Checking Account Receipt..."
                    : `Verify PKR ${checkoutLang.pricePkr} Receipt & Unlock`}
                </span>
              </button>
            </form>
          )
        ) : (
          <>
            {/* Search & Filter Controls */}
            <div className="p-4 space-y-3 border-b border-white/10">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search languages (Urdu, Punjabi, Saraiki, Sindhi, Balochi, Hindi, Tamil...)"
                  className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
                />
              </div>

              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
                {(
                  [
                    { id: "all", label: `All (${WORLD_LANGUAGES.length})` },
                    { id: "free", label: "Free Languages" },
                    { id: "regional", label: "Regional & Local" },
                    { id: "downloaded", label: `Downloaded (${downloadedMap.size})` },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    onClick={() => setTab(item.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      tab === item.id
                        ? "bg-[#00D26A] text-[#07140D]"
                        : "bg-[#0B0D12] text-slate-300 hover:text-white border border-white/5"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Language List */}
            <div className="flex-1 overflow-y-auto divide-y divide-white/5 px-2 py-1">
              {search.trim().length >= 2 &&
                !findMatchingWorldLanguage(search) &&
                !filteredLanguages.some(
                  (l) =>
                    l.name.toLowerCase() === search.trim().toLowerCase() ||
                    l.nativeName.toLowerCase() === search.trim().toLowerCase()
                ) && (
                  <button
                    onClick={() => {
                      const raw = search.trim();
                      const matched = findMatchingWorldLanguage(raw);
                      if (matched) {
                        handleLanguageClick(matched);
                        return;
                      }
                      const customLang: WorldLanguage = {
                        code: `custom_${raw.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`,
                        name: raw,
                        nativeName: raw,
                        country: "World / Custom Dialect",
                        countryCode: "UN",
                        tier: "national",
                        popular: false,
                        defaultPaid: false,
                        defaultPricePkr: 0,
                      };
                      handleLanguageClick(customLang);
                    }}
                    className="w-full flex items-center justify-between gap-3 px-3 py-3 rounded-xl bg-[#00D26A]/10 hover:bg-[#00D26A]/20 border border-[#00D26A]/30 transition-colors text-left cursor-pointer my-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-white">
                        Dub in "{search.trim()}"
                      </p>
                      <p className="text-xs text-[#00D26A] rtl-urdu">
                        کسی بھی زبان یا بولی میں براہِ راست ڈبنگ اور ڈاؤن لوڈ کریں
                      </p>
                    </div>
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-[#00D26A] shrink-0">
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Download</span>
                      <Download className="w-4 h-4" />
                    </span>
                  </button>
                )}

              {filteredLanguages.length === 0 ? (
                <div className="py-8 text-center text-sm text-slate-400 rtl-urdu">
                  "{search}" لسٹ میں نہیں ملی، اوپر سبز بٹن دبا کر براہِ راست ڈبنگ شروع کریں۔
                </div>
              ) : (
                filteredLanguages.map((lang) => {
                  const downloaded = downloadedMap.get(lang.code);
                  const { mode, pricePkr, adsRequired } = getEffectivePricing(lang);
                  const activeJobForLang = activeDubJobs.find(
                    (j) => j.languageCode === lang.code
                  );

                  return (
                    <button
                      key={lang.code}
                      onClick={() => handleLanguageClick(lang)}
                      className="w-full flex items-center justify-between gap-3 px-3 py-3 rounded-xl hover:bg-white/5 transition-colors text-left cursor-pointer min-h-[56px]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-white truncate">
                            {lang.name}
                          </span>
                          <span className="text-sm text-slate-300 font-medium">
                            {lang.nativeName}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-xs text-slate-400 mt-0.5">
                          <span>{lang.country}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {lang.tier === "national" ? "National" : "Regional"}
                          </span>
                          {downloaded && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-[#00D26A]">
                                {downloaded.speakers.length} unique voices vaulted
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {activeJobForLang ? (
                          <span className="text-xs font-mono-tabular text-[#00D26A] font-semibold">
                            {activeJobForLang.percent}%
                          </span>
                        ) : downloaded ? (
                          <span className="flex items-center gap-1.5 text-xs font-semibold text-[#00D26A]">
                            <CheckCircle2 className="w-4 h-4" />
                            <span>Play</span>
                            <Play className="w-3.5 h-3.5 fill-current" />
                          </span>
                        ) : mode === "ads" && adsRequired > 0 ? (
                          <span className="flex items-center gap-1.5 text-xs font-semibold text-sky-400 font-mono-tabular">
                            <Tv className="w-3.5 h-3.5" />
                            <span>{adsRequired} Ads</span>
                          </span>
                        ) : mode === "paid" && pricePkr > 0 ? (
                          <span className="flex items-center gap-1.5 text-xs font-semibold text-amber-400 font-mono-tabular">
                            <Lock className="w-3.5 h-3.5" />
                            <span>PKR {pricePkr}</span>
                          </span>
                        ) : (
                          <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                            <Sparkles className="w-3.5 h-3.5 text-[#00D26A]" />
                            <span>Free</span>
                            <Download className="w-4 h-4 text-[#00D26A]" />
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
