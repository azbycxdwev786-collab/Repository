import { useState } from "react";
import { Check, Copy, Download, ExternalLink, Smartphone, X } from "lucide-react";
import { usePWAInstall } from "../hooks/usePWAInstall";
import { isNativeAndroidApk } from "../lib/androidBridge";

interface PWAInstallButtonProps {
  appUrl?: string;
  compact?: boolean;
}

export function PWAInstallButton({ appUrl, compact = false }: PWAInstallButtonProps) {
  const { isInstallable, isInstalled, isIOS, isInIframe, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);
  const [copied, setCopied] = useState(false);

  if (isInstalled || isNativeAndroidApk()) {
    return null;
  }

  const standaloneUrl = appUrl || window.location.origin;

  const handleClick = async () => {
    if (isInstallable) {
      const ok = await install();
      if (ok) return;
    }
    setShowGuide(true);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(standaloneUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  return (
    <>
      <button
        onClick={handleClick}
        className={`rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
          compact ? "px-3 py-2 text-xs" : "px-4 py-2 text-xs"
        }`}
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span>Install App</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4"
          onClick={() => setShowGuide(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl bg-[#141821] border border-white/10 p-6 space-y-4 shadow-2xl max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-2xl bg-[#00D26A]/15 border border-[#00D26A]/30 text-[#00D26A] flex items-center justify-center shrink-0">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">
                    Install Dubox Player
                  </h3>
                  <p className="text-xs text-slate-400">
                    Add to phone Home Screen & test offline
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowGuide(false)}
                className="p-2 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {isInstallable ? (
              <button
                onClick={async () => {
                  const ok = await install();
                  if (ok) setShowGuide(false);
                }}
                className="w-full py-3 px-4 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-bold text-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                <Download className="w-4 h-4" />
                <span>Tap Here to Install Dubox Player Now</span>
              </button>
            ) : (
              <div className="rounded-xl bg-[#00D26A]/10 border border-[#00D26A]/30 p-4 space-y-3">
                <p className="text-xs text-slate-200 leading-relaxed">
                  {isInIframe
                    ? "Android Chrome blocks app installation from inside a preview frame. Open the direct app link below in a standalone Chrome tab, then tap Install App:"
                    : "Open the standalone link below in Android Chrome or tap Chrome's menu (⋮) → Install app:"}
                </p>
                <a
                  href={standaloneUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-2.5 px-4 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold text-xs flex items-center justify-center gap-2"
                >
                  <ExternalLink className="w-4 h-4" />
                  <span>Open in Chrome & Install</span>
                </a>
                <button
                  onClick={handleCopy}
                  className="w-full py-2 px-3 rounded-xl bg-white/10 hover:bg-white/15 text-xs text-slate-200 flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#00D26A]" />
                      <span className="text-[#00D26A] font-medium">Link Copied! Paste in Chrome</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy Standalone App Link</span>
                    </>
                  )}
                </button>
              </div>
            )}

            <div className="space-y-3 text-xs text-slate-300 leading-relaxed">
              {isIOS ? (
                <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-4 space-y-1.5">
                  <p className="font-semibold text-white">On iPhone / iPad (Safari):</p>
                  <p>1. Open the standalone link in Safari.</p>
                  <p>2. Tap <strong>Share</strong> → <strong>Add to Home Screen</strong>.</p>
                </div>
              ) : (
                <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-4 space-y-1.5">
                  <p className="font-semibold text-white">On Android Chrome:</p>
                  <p>1. Tap <strong>Open in Chrome & Install</strong> above (opens outside AI Studio preview).</p>
                  <p>2. In the new Chrome tab, tap <strong>Install App</strong> or Chrome menu (<strong>⋮</strong>) → <strong>Install app</strong> / <strong>Add to Home screen</strong>.</p>
                </div>
              )}

              <div className="rtl-urdu rounded-xl bg-[#0B0D12] border border-white/10 p-4 space-y-1.5 text-slate-200">
                <p className="font-bold text-[#00D26A]">موبائل میں ایپ انسٹال کرنے کا صحیح طریقہ:</p>
                <p>1. Google AI Studio کے اندر سے براؤزر انسٹال نہیں کرنے دیتا۔ اوپر سبز بٹن <strong>Open in Chrome & Install</strong> پر کلک کریں۔</p>
                <p>2. جب نئے کروم ٹیب میں ایپ کھل جائے تو وہاں <strong>Install App</strong> دبائیں یا کروم کے تین نقطوں (⋮) میں جا کر <strong>Install app</strong> / <strong>Add to Home screen</strong> پر کلک کریں — ایپ آپ کے موبائل میں انسٹال ہو جائے گی!</p>
              </div>
            </div>

            <button
              onClick={() => setShowGuide(false)}
              className="w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-semibold text-white cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </>
  );
}
