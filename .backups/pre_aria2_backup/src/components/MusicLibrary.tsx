import { Music, Pause, Play } from "lucide-react";
import { formatBytes, formatDuration } from "../lib/vault";
import type { ExtractedAudioItem } from "../types/app";

interface MusicLibraryProps {
  items: ExtractedAudioItem[];
  activeAudioId: string | null;
  isPlaying: boolean;
  onPlayAudio: (item: ExtractedAudioItem) => void;
}

export function MusicLibrary({
  items,
  activeAudioId,
  isPlaying,
  onPlayAudio,
}: MusicLibraryProps) {
  if (items.length === 0) {
    return (
      <div className="rounded-2xl bg-[#141821] border border-white/10 p-10 text-center space-y-3">
        <div className="w-14 h-14 mx-auto rounded-2xl bg-[#00D26A]/15 flex items-center justify-center text-[#00D26A]">
          <Music className="w-6 h-6" />
        </div>
        <h3 className="text-base font-semibold text-white">No Converted Audio Yet</h3>
        <p className="text-sm text-slate-400 max-w-md mx-auto">
          Tap the 3-dot menu on any video and choose "Convert to MP3 / Audio" to extract and listen offline here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {items.map((item) => {
        const active = activeAudioId === item.id;
        return (
          <button
            key={item.id}
            onClick={() => onPlayAudio(item)}
            className={`w-full flex items-center justify-between gap-3 p-3.5 rounded-2xl border text-left transition-colors cursor-pointer ${
              active
                ? "bg-[#00D26A]/10 border-[#00D26A]/40"
                : "bg-[#141821] border-white/10 hover:border-white/20"
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-11 h-11 rounded-xl bg-[#0B0D12] text-[#00D26A] flex items-center justify-center shrink-0">
                {active && isPlaying ? (
                  <Pause className="w-5 h-5 fill-current" />
                ) : (
                  <Play className="w-5 h-5 fill-current ml-0.5" />
                )}
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-white truncate">{item.title}</p>
                <p className="text-xs text-slate-400 font-mono-tabular">
                  {formatDuration(item.durationSec)} · {formatBytes(item.sizeBytes)} · Vault Audio
                </p>
              </div>
            </div>
            <span className="text-xs font-medium text-[#00D26A] shrink-0">
              {active && isPlaying ? "Playing" : "Play"}
            </span>
          </button>
        );
      })}
    </div>
  );
}
