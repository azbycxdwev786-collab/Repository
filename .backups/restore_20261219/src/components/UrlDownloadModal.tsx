import { useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Globe,
  Link2,
  X,
  Zap,
} from "lucide-react";

interface IntegrityInfo {
  integrityOk: boolean;
  formatName: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  videoStreams: number;
  audioStreams: number;
  videoCodec: string;
  audioCodec: string;
  avSyncOffsetSec: number;
  summary: string;
}

interface UrlDownloadModalProps {
  open: boolean;
  onClose: () => void;
  onDownloadedFile: (blob: Blob, fileName: string, integrity: IntegrityInfo) => Promise<void>;
}

export function UrlDownloadModal({
  open,
  onClose,
  onDownloadedFile,
}: UrlDownloadModalProps) {
  const [urlInput, setUrlInput] = useState("");
  const [customName, setCustomName] = useState("");
  const [running, setRunning] = useState(false);
  const [engineLabel, setEngineLabel] = useState("");
  const [percent, setPercent] = useState(0);
  const [detail, setDetail] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [integrityReport, setIntegrityReport] = useState<IntegrityInfo | null>(null);
  const activeDidRef = useRef<string | null>(null);
  const cancelledRef = useRef(false);

  if (!open) return null;

  const formatEngineName = (engine: string) => {
    if (engine === "aria2") return "ARIA2 Multi-Connection (16 Streams)";
    if (engine === "hls-stream") return "HLS Stream-Aware Engine (.m3u8)";
    if (engine === "dash-stream") return "DASH Stream-Aware Engine (.mpd)";
    return "Multi-Connection HTTP Engine";
  };

  const handleCancel = async () => {
    cancelledRef.current = true;
    const did = activeDidRef.current;
    activeDidRef.current = null;
    if (did) {
      fetch(`/api/url-download/${did}/cancel`, {
        method: "POST",
        credentials: "same-origin",
      }).catch(() => undefined);
    }
    setRunning(false);
    setDetail("");
    onClose();
  };

  const handleStart = async (e: FormEvent) => {
    e.preventDefault();
    const cleanUrl = urlInput.trim();
    if (!cleanUrl) {
      setErrorMsg("Please enter an HTTP/HTTPS, HLS (.m3u8), or DASH (.mpd) video URL.");
      return;
    }

    cancelledRef.current = false;
    setRunning(true);
    setErrorMsg("");
    setIntegrityReport(null);
    setPercent(2);
    setEngineLabel("Detecting best engine...");
    setDetail("Validating URL & stream compatibility...");

    try {
      const startRes = await fetch("/api/url-download/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ url: cleanUrl, customName: customName.trim() || undefined }),
      });
      const startJson = (await startRes.json().catch(() => ({}))) as {
        ok?: boolean;
        did?: string;
        engine?: string;
        fileName?: string;
        error?: string;
      };
      if (!startRes.ok || !startJson.ok || !startJson.did) {
        throw new Error(startJson.error || "Could not start URL download.");
      }

      const did = startJson.did;
      activeDidRef.current = did;
      let resolvedFileName = startJson.fileName || `dubox_${Date.now()}.mp4`;
      setEngineLabel(formatEngineName(startJson.engine || "aria2"));

      let finalIntegrity: IntegrityInfo | null = null;
      let finalTotalBytes = 0;

      while (!cancelledRef.current) {
        await new Promise((r) => setTimeout(r, 500));
        if (cancelledRef.current) return;

        const stRes = await fetch(`/api/url-download/${did}/status`, {
          cache: "no-store",
          credentials: "same-origin",
        });
        const st = (await stRes.json().catch(() => ({}))) as {
          ok?: boolean;
          status?: string;
          engine?: string;
          percent?: number;
          totalBytes?: number;
          detail?: string;
          fileName?: string;
          error?: string;
          integrity?: IntegrityInfo;
        };
        if (!stRes.ok || !st.ok) {
          throw new Error(st.error || "Lost connection to download engine.");
        }
        if (st.engine) setEngineLabel(formatEngineName(st.engine));
        if (st.fileName) resolvedFileName = st.fileName;
        if (st.detail) setDetail(st.detail);

        if (st.status === "error") {
          throw new Error(st.error || "Download failed.");
        }
        if (st.status === "cancelled") {
          return;
        }
        const mappedPct = Math.min(82, Math.round(((st.percent || 0) / 100) * 82));
        setPercent(Math.max(3, mappedPct));

        if (st.status === "done" && st.integrity) {
          finalIntegrity = st.integrity;
          finalTotalBytes = st.integrity.sizeBytes || st.totalBytes || 0;
          setIntegrityReport(st.integrity);
          break;
        }
      }

      if (cancelledRef.current || !finalIntegrity || finalTotalBytes <= 0) return;

      setDetail("Saving verified HD video to Dubox Vault...");
      const chunkSize = 4 * 1024 * 1024;
      const partsCount = Math.max(1, Math.ceil(finalTotalBytes / chunkSize));
      const buffers = new Array<ArrayBuffer>(partsCount);
      let nextIdx = 0;
      let pulledBytes = 0;

      const worker = async () => {
        while (!cancelledRef.current) {
          const idx = nextIdx++;
          if (idx >= partsCount) return;
          const offset = idx * chunkSize;
          const expectedLen = Math.min(chunkSize, Math.max(0, finalTotalBytes - offset));
          let verified: ArrayBuffer | null = null;
          for (let retry = 0; retry < 4; retry++) {
            const res = await fetch(
              `/api/url-download/${did}/file?offset=${offset}&len=${chunkSize}`,
              { cache: "no-store", credentials: "same-origin" }
            );
            if (res.ok) {
              const buf = await res.arrayBuffer();
              if (expectedLen === 0 || buf.byteLength === expectedLen) {
                verified = buf;
                break;
              }
            }
            await new Promise((r) => setTimeout(r, 600 * (retry + 1)));
          }
          if (!verified) {
            throw new Error("Transfer interrupted while saving to Dubox Vault.");
          }
          buffers[idx] = verified;
          pulledBytes += verified.byteLength;
          const pct = Math.min(99, 82 + Math.round((pulledBytes / finalTotalBytes) * 17));
          setPercent(pct);
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(6, partsCount) }, () => worker())
      );

      if (cancelledRef.current) return;

      fetch(`/api/url-download/${did}/ack`, {
        method: "POST",
        credentials: "same-origin",
      }).catch(() => undefined);
      activeDidRef.current = null;

      const outBlob = new Blob(buffers, { type: "video/mp4" });
      await onDownloadedFile(outBlob, resolvedFileName, finalIntegrity);
      setPercent(100);
      setDetail(finalIntegrity.summary);
      setRunning(false);
    } catch (err) {
      setRunning(false);
      setErrorMsg(err instanceof Error ? err.message : "Download failed.");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
      onClick={() => (!running ? onClose() : undefined)}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-3xl bg-[#141821] border border-white/10 p-6 space-y-5 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-[#00D26A]/15 border border-[#00D26A]/35 text-[#00D26A] flex items-center justify-center">
              <Zap className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">
                ARIA2 / Stream Video Downloader
              </h3>
              <p className="text-[11px] text-slate-400">
                16-Connection ARIA2 (HTTP/HTTPS) · Stream-Aware HLS & DASH
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            aria-label="Close downloader"
            className="p-2 rounded-xl text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleStart} className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-[#00D26A]" />
              <span>Video URL (MP4 / MKV / .m3u8 / .mpd)</span>
            </label>
            <div className="relative">
              <Link2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="url"
                value={urlInput}
                disabled={running}
                onChange={(e) => setUrlInput(e.target.value)}
                placeholder="https://example.com/movie-1080p.mp4"
                className="w-full rounded-xl bg-[#0B0D12] border border-white/10 focus:border-[#00D26A] focus:outline-none pl-10 pr-3.5 py-2.5 text-sm text-white placeholder:text-slate-500"
                required
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-slate-300">
              File Name (Optional)
            </label>
            <input
              type="text"
              value={customName}
              disabled={running}
              onChange={(e) => setCustomName(e.target.value)}
              placeholder="e.g. Action_Movie_1080p.mp4"
              className="w-full rounded-xl bg-[#0B0D12] border border-white/10 focus:border-[#00D26A] focus:outline-none px-3.5 py-2 text-sm text-white placeholder:text-slate-500"
            />
          </div>

          {(running || percent > 0) && (
            <div className="rounded-2xl bg-[#0B0D12] border border-white/10 p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-[#00D26A] truncate">
                  {engineLabel}
                </span>
                <span className="font-mono-tabular text-white font-bold">
                  {percent}%
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-[#00D26A] transition-all duration-300"
                  style={{ width: `${percent}%` }}
                />
              </div>
              {detail && <p className="text-[11px] text-slate-300 truncate">{detail}</p>}
            </div>
          )}

          {integrityReport && !running && (
            <div className="rounded-2xl bg-[#00D26A]/10 border border-[#00D26A]/35 p-3.5 flex items-start gap-2.5 text-xs text-[#00D26A]">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-semibold">Audio & Video Integrity Verified</p>
                <p className="text-[11px] text-slate-200">{integrityReport.summary}</p>
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="rounded-xl bg-red-500/10 border border-red-500/35 px-3.5 py-2.5 flex items-center gap-2 text-xs text-red-200">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={handleCancel}
              className="px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-xs font-semibold text-slate-200 cursor-pointer"
            >
              {running ? "Cancel" : "Close"}
            </button>
            <button
              type="submit"
              disabled={running}
              className="px-5 py-2.5 rounded-xl bg-[#00D26A] hover:bg-[#00e072] disabled:opacity-60 text-[#07140D] text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>{running ? "Downloading..." : "Start Fast Download"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
