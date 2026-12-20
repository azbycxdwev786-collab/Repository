import { useEffect, useState } from "react";
import { ExternalLink, ShieldCheck, X } from "lucide-react";
import type { AdminConfig } from "../types/app";

interface InterstitialAdModalProps {
  open: boolean;
  placementLabel: string;
  isOfflineMode?: boolean;
  adminConfig: AdminConfig;
  onClose: () => void;
}

export function InterstitialAdModal({
  open,
  placementLabel,
  isOfflineMode = false,
  adminConfig,
  onClose,
}: InterstitialAdModalProps) {
  const [countdown, setCountdown] = useState(4);

  useEffect(() => {
    if (!open) return;
    setCountdown(4);
    const timer = setInterval(() => {
      setCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [open]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/85 backdrop-blur-sm p-4">
      <div className="w-full max-w-md rounded-2xl bg-[#141821] border border-white/10 overflow-hidden shadow-2xl">
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/10 text-xs text-slate-400">
          <span className="font-medium text-slate-300">
            {isOfflineMode ? "Offline Sponsor · Cached" : "Sponsored · Google AdMob"}
          </span>
          {countdown > 0 ? (
            <span className="font-mono-tabular text-slate-400">
              Skip in {countdown}s
            </span>
          ) : (
            <button
              onClick={onClose}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 text-white hover:bg-white/20 transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              <span>Close</span>
            </button>
          )}
        </div>

        <div className="p-6 text-center space-y-4">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-[#00D26A]/15 border border-[#00D26A]/30 flex items-center justify-center">
            <ShieldCheck className="w-8 h-8 text-[#00D26A]" />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs text-slate-400">
              Placement: {placementLabel}
            </p>
            <h3 className="text-lg font-semibold text-white">
              {isOfflineMode
                ? adminConfig.offlineAdHeadline
                : "AdMob Verified Partner Placement"}
            </h3>
            <p className="text-sm text-slate-400 leading-relaxed">
              {isOfflineMode
                ? "Cached offline sponsor slot active during offline dubbed movie playback."
                : "Managed via Admin Ad Control. Automated Google AdMob campaigns serve here once published on Play Store."}
            </p>
          </div>
          <div className="pt-2 flex items-center justify-center gap-3">
            <button
              onClick={onClose}
              disabled={countdown > 0}
              className="px-5 py-2.5 rounded-xl bg-[#00D26A] text-[#07140D] font-semibold text-sm disabled:opacity-40 cursor-pointer transition-opacity"
            >
              {isOfflineMode ? adminConfig.offlineAdCta : "Continue"}
            </button>
          </div>
          <p className="text-[11px] text-slate-500 font-mono-tabular">
            Publisher: {adminConfig.adMobAppId || "Unconfigured"}
          </p>
        </div>
      </div>
    </div>
  );
}

interface PlayerCornerBannerAdProps {
  visible: boolean;
  isOffline?: boolean;
  adminConfig: AdminConfig;
  onDismiss: () => void;
}

export function PlayerCornerBannerAd({
  visible,
  isOffline,
  adminConfig,
  onDismiss,
}: PlayerCornerBannerAdProps) {
  if (!visible) return null;

  return (
    <div className="flex items-center gap-2.5 bg-white/95 text-slate-900 rounded-xl px-2.5 py-1.5 shadow-xl max-w-[260px]">
      <div className="w-8 h-8 rounded-lg bg-[#0B0D12] text-[#00D26A] flex items-center justify-center font-bold text-xs shrink-0">
        AD
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-[11px] font-semibold leading-tight truncate">
          {isOffline ? adminConfig.offlineAdHeadline : "Dubox Partner Offer"}
        </p>
        <p className="text-[10px] text-slate-500 truncate">
          {isOffline ? "Offline cached" : "Free · Verified"}
        </p>
      </div>
      <button
        onClick={onDismiss}
        className="px-2.5 py-1 rounded-lg bg-blue-600 text-white text-[11px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer hover:bg-blue-700"
        title="Ad action"
      >
        <span>{isOffline ? adminConfig.offlineAdCta : "OPEN"}</span>
        <ExternalLink className="w-2.5 h-2.5" />
      </button>
      <button
        onClick={onDismiss}
        aria-label="Hide ad"
        className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
