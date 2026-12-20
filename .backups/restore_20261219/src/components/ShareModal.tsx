import { useState } from "react";
import { Check, Copy, Link2, Share2, X } from "lucide-react";

interface ShareModalProps {
  open: boolean;
  appUrl: string;
  onClose: () => void;
}

export function ShareModal({ open, appUrl, onClose }: ShareModalProps) {
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const shareTarget = appUrl || window.location.origin;

  const handleCopy = () => {
    navigator.clipboard?.writeText(shareTarget).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleNativeShare = async () => {
    if (navigator.share) {
      await navigator
        .share({
          title: "Dubox Player — Watch Any Video in Any Language",
          text: "Download Dubox Player to watch your gallery videos in 130+ languages with separate character voices.",
          url: shareTarget,
        })
        .catch(() => undefined);
    } else {
      handleCopy();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-[#141821] border border-white/10 p-6 space-y-5 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-[#00D26A]/15 text-[#00D26A] flex items-center justify-center">
              <Link2 className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">Share Dubox Player</h3>
              <p className="text-xs text-slate-400">Direct download link (no referral tracking)</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <p className="text-sm text-slate-300 leading-loose rtl-urdu">
          یہ براہِ راست لنک اپنے دوستوں یا واٹس ایپ گروپ میں شیئر کریں تاکہ وہ Dubox Player ڈاؤن لوڈ کر کے کسی بھی ویڈیو کو اپنی زبان میں دیکھ سکیں۔
        </p>

        <div className="flex items-center gap-2 p-2.5 rounded-xl bg-[#0B0D12] border border-white/10">
          <input
            type="text"
            readOnly
            value={shareTarget}
            className="flex-1 bg-transparent text-xs font-mono-tabular text-slate-200 focus:outline-none truncate"
          />
          <button
            onClick={handleCopy}
            className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-medium text-white flex items-center gap-1.5 shrink-0 cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-[#00D26A]" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>

        <button
          onClick={handleNativeShare}
          className="w-full py-2.5 rounded-xl bg-[#00D26A] text-[#07140D] font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer"
        >
          <Share2 className="w-4 h-4" />
          <span>Share Link Now</span>
        </button>
      </div>
    </div>
  );
}
