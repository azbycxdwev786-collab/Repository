import { spawn, spawnSync } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveFfmpegBin, resolveFfprobeBin } from "./mediaBins.ts";

export type DownloadEngineKind = "aria2" | "http-multi" | "hls-stream" | "dash-stream";

export interface MediaIntegrityReport {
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

export interface UrlDownloadJob {
  id: string;
  url: string;
  dir: string;
  outPath: string;
  fileName: string;
  engine: DownloadEngineKind;
  status: "probing" | "downloading" | "verifying" | "done" | "error" | "cancelled";
  percent: number;
  receivedBytes: number;
  totalBytes: number;
  speedText: string;
  connections: number;
  detail: string;
  error?: string;
  cancelled: boolean;
  integrity?: MediaIntegrityReport;
  proc?: ReturnType<typeof spawn>;
}

const DOWNLOADS_TMP_DIR = path.join(os.tmpdir(), "dubox_url_downloads");
if (!fs.existsSync(DOWNLOADS_TMP_DIR)) {
  fs.mkdirSync(DOWNLOADS_TMP_DIR, { recursive: true });
}

let cachedAria2Available: boolean | null = null;
export function hasAria2Binary(): boolean {
  if (cachedAria2Available !== null) return cachedAria2Available;
  try {
    const res = spawnSync("aria2c", ["--version"], { encoding: "utf-8", timeout: 3000 });
    cachedAria2Available = res.status === 0;
  } catch {
    cachedAria2Available = false;
  }
  return cachedAria2Available;
}

function isPrivateOrBlockedIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, "");
  const ipVer = net.isIP(clean);
  if (!ipVer) return true;

  if (ipVer === 4) {
    const parts = clean.split(".").map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
    if (a === 169 && b === 254) return true; // link-local & cloud metadata 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a >= 224) return true; // multicast/reserved
    return false;
  }

  const lower = clean.toLowerCase();
  if (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("ff")
  ) {
    return true;
  }
  return false;
}

export async function validateSafePublicHttpUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("Invalid URL format. Please enter a valid http:// or https:// video link.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only HTTP and HTTPS video links are supported.");
  }
  if (!parsed.hostname) {
    throw new Error("Missing hostname in download URL.");
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (
    hostLower === "localhost" ||
    hostLower.endsWith(".localhost") ||
    hostLower.endsWith(".local") ||
    hostLower === "metadata.google.internal"
  ) {
    throw new Error("Local or private network URLs are blocked for security.");
  }

  if (net.isIP(hostLower)) {
    if (isPrivateOrBlockedIp(hostLower)) {
      throw new Error("Private or loopback IP addresses are blocked for security.");
    }
    return parsed;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(parsed.hostname, { all: true });
  } catch {
    throw new Error("Could not resolve host address for this URL.");
  }
  if (!records.length || records.some((r) => isPrivateOrBlockedIp(r.address))) {
    throw new Error("URL resolves to a private or restricted IP address.");
  }
  return parsed;
}

export function sanitizeDownloadFileName(rawName: string, fallbackExt = ".mp4"): string {
  const base = path
    .basename(String(rawName || "").split("?")[0].split("#")[0])
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  const safeBase = base && base.length >= 2 ? base.slice(0, 120) : `dubox_video_${Date.now()}`;
  const ext = path.extname(safeBase).toLowerCase();
  if ([".mp4", ".mkv", ".webm", ".mov", ".m4v", ".ts", ".avi"].includes(ext)) {
    return safeBase;
  }
  return `${safeBase.replace(/\.[^.]+$/, "")}${fallbackExt}`;
}

export interface ProbeResult {
  engine: DownloadEngineKind;
  totalBytes: number;
  acceptsRanges: boolean;
  suggestedFileName: string;
  contentType: string;
}

export async function detectDownloadStrategy(
  urlObj: URL,
  allowPrivateForTest = false
): Promise<ProbeResult> {
  const pathLower = urlObj.pathname.toLowerCase();
  const baseName = path.basename(urlObj.pathname) || `video_${Date.now()}.mp4`;

  if (pathLower.endsWith(".m3u8") || /\.m3u8(\?|$)/i.test(urlObj.href)) {
    return {
      engine: "hls-stream",
      totalBytes: 0,
      acceptsRanges: false,
      suggestedFileName: sanitizeDownloadFileName(baseName.replace(/\.m3u8$/i, ".mp4"), ".mp4"),
      contentType: "application/vnd.apple.mpegurl",
    };
  }
  if (pathLower.endsWith(".mpd") || /\.mpd(\?|$)/i.test(urlObj.href)) {
    return {
      engine: "dash-stream",
      totalBytes: 0,
      acceptsRanges: false,
      suggestedFileName: sanitizeDownloadFileName(baseName.replace(/\.mpd$/i, ".mp4"), ".mp4"),
      contentType: "application/dash+xml",
    };
  }

  let contentType = "";
  let totalBytes = 0;
  let acceptsRanges = false;
  let currentUrl = urlObj.href;

  try {
    for (let hop = 0; hop < 5; hop++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7000);
      let headRes: Response;
      try {
        headRes = await fetch(currentUrl, {
          method: "HEAD",
          redirect: "manual",
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      if (headRes.status >= 300 && headRes.status < 400) {
        const loc = headRes.headers.get("location");
        if (!loc) break;
        const resolved = new URL(loc, currentUrl).href;
        if (!allowPrivateForTest) {
          await validateSafePublicHttpUrl(resolved);
        }
        currentUrl = resolved;
        continue;
      }

      if (headRes.status === 405 || headRes.status === 403 || headRes.status === 501) {
        const ctrl2 = new AbortController();
        const timer2 = setTimeout(() => ctrl2.abort(), 7000);
        try {
          const rangeRes = await fetch(currentUrl, {
            method: "GET",
            headers: { Range: "bytes=0-1023" },
            redirect: "manual",
            signal: ctrl2.signal,
          });
          await rangeRes.body?.cancel().catch(() => undefined);
          contentType = (rangeRes.headers.get("content-type") || "").toLowerCase();
          const cr = rangeRes.headers.get("content-range") || "";
          const crMatch = cr.match(/\/(\d+)$/);
          if (crMatch) totalBytes = Number(crMatch[1]) || 0;
          if (!totalBytes) {
            const lenHdr = Number(rangeRes.headers.get("content-length") || 0);
            if (Number.isFinite(lenHdr) && lenHdr > 0) totalBytes = lenHdr;
          }
          acceptsRanges =
            rangeRes.status === 206 ||
            (rangeRes.headers.get("accept-ranges") || "").toLowerCase().includes("bytes");
        } finally {
          clearTimeout(timer2);
        }
        break;
      }

      contentType = (headRes.headers.get("content-type") || "").toLowerCase();
      const lenHdr = Number(headRes.headers.get("content-length") || 0);
      if (Number.isFinite(lenHdr) && lenHdr > 0) totalBytes = lenHdr;
      acceptsRanges = (headRes.headers.get("accept-ranges") || "").toLowerCase().includes("bytes");
      break;
    }

    if (contentType.includes("mpegurl") || currentUrl.toLowerCase().includes(".m3u8")) {
      return {
        engine: "hls-stream",
        totalBytes: 0,
        acceptsRanges: false,
        suggestedFileName: sanitizeDownloadFileName(baseName, ".mp4"),
        contentType,
      };
    }
    if (contentType.includes("dash+xml") || currentUrl.toLowerCase().includes(".mpd")) {
      return {
        engine: "dash-stream",
        totalBytes: 0,
        acceptsRanges: false,
        suggestedFileName: sanitizeDownloadFileName(baseName, ".mp4"),
        contentType,
      };
    }
  } catch {
    // Fallback cleanly to ARIA2/HTTP probe if HEAD is blocked by CDN
  }

  const extFromMime = contentType.includes("webm")
    ? ".webm"
    : contentType.includes("matroska")
    ? ".mkv"
    : ".mp4";

  return {
    engine: hasAria2Binary() ? "aria2" : "http-multi",
    totalBytes,
    acceptsRanges,
    suggestedFileName: sanitizeDownloadFileName(baseName, extFromMime),
    contentType,
  };
}

export async function verifyMediaIntegrity(filePath: string): Promise<MediaIntegrityReport> {
  if (!fs.existsSync(filePath)) {
    throw new Error("Downloaded media file was not found on disk.");
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 1024) {
    throw new Error("Downloaded file is empty or too small to be valid media.");
  }

  const ffprobeBin = resolveFfprobeBin();

  if (ffprobeBin) {
    const ffprobeOut = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolve) => {
        const proc = spawn(ffprobeBin, [
          "-v",
          "error",
          "-show_entries",
          "format=duration,size,format_name:stream=index,codec_type,codec_name,channels,sample_rate,width,height,start_time",
          "-of",
          "json",
          filePath,
        ]);
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d) => {
          stdout += d.toString();
        });
        proc.stderr.on("data", (d) => {
          stderr += d.toString();
        });
        proc.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
        proc.on("error", (err) => resolve({ code: 1, stdout: "", stderr: err.message }));
      }
    );

    if (ffprobeOut.code !== 0 || !ffprobeOut.stdout.trim()) {
      throw new Error(
        "Downloaded link did not produce a valid audio/video file (HTML or corrupt payload)."
      );
    }

    const parsed = JSON.parse(ffprobeOut.stdout) as {
      format?: { duration?: string; size?: string; format_name?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
        start_time?: string;
      }>;
    };

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStreams = streams.filter((s) => s.codec_type === "video");
    const audioStreams = streams.filter((s) => s.codec_type === "audio");

    if (videoStreams.length === 0 && audioStreams.length === 0) {
      throw new Error("No video or audio tracks were detected inside the downloaded file.");
    }

    const firstVideo = videoStreams[0];
    const firstAudio = audioStreams[0];
    const vStart = Number(firstVideo?.start_time || 0);
    const aStart = Number(firstAudio?.start_time || 0);
    const avSyncOffsetSec =
      firstVideo && firstAudio && Number.isFinite(vStart) && Number.isFinite(aStart)
        ? Number(Math.abs(vStart - aStart).toFixed(3))
        : 0;

    const durationSec = Number(parsed.format?.duration || 0) || 0;
    const width = Number(firstVideo?.width || 0) || 0;
    const height = Number(firstVideo?.height || 0) || 0;
    const videoCodec = firstVideo?.codec_name || "none";
    const audioCodec = firstAudio?.codec_name || "none";

    const integrityOk =
      stat.size >= 1024 &&
      (videoStreams.length > 0 || audioStreams.length > 0) &&
      (durationSec > 0 || stat.size > 10000);

    return {
      integrityOk,
      formatName: parsed.format?.format_name || "mp4",
      sizeBytes: stat.size,
      durationSec,
      width,
      height,
      videoStreams: videoStreams.length,
      audioStreams: audioStreams.length,
      videoCodec,
      audioCodec,
      avSyncOffsetSec,
      summary: `Verified: ${width}x${height} (${videoCodec}) · ${audioStreams.length} Audio Track(s) (${audioCodec}) · Sync Offset ${avSyncOffsetSec}s`,
    };
  }

  // Fallback when system ffprobe is absent (e.g., published Cloud Run container):
  // inspect stream metadata directly via bundled ffmpeg.
  const ffmpegProbe = await new Promise<{ stderr: string }>((resolve) => {
    const proc = spawn(resolveFfmpegBin(), ["-hide_banner", "-i", filePath]);
    let stderr = "";
    proc.stderr.on("data", (d) => {
      stderr += d.toString();
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
    });
    proc.on("close", () => resolve({ stderr }));
    proc.on("error", (err) => resolve({ stderr: err.message }));
  });

  const info = ffmpegProbe.stderr;
  if (!/Input #0,/i.test(info)) {
    throw new Error(
      "Downloaded link did not produce a valid audio/video file (HTML or corrupt payload)."
    );
  }

  const fmtMatch = info.match(/Input #0,\s*([^,:\n]+)/i);
  const durMatch = info.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
  const startMatch = info.match(/start:\s*([\d.]+)/i);
  const videoLines = info.match(/Stream #\d+:\d+[^\n]*:\s*Video:\s*[^\n]+/gi) || [];
  const audioLines = info.match(/Stream #\d+:\d+[^\n]*:\s*Audio:\s*[^\n]+/gi) || [];

  if (videoLines.length === 0 && audioLines.length === 0) {
    throw new Error("No video or audio tracks were detected inside the downloaded file.");
  }

  const durationSec = durMatch
    ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
    : 0;
  const vCodecMatch = videoLines[0]?.match(/Video:\s*([a-z0-9_]+)/i);
  const aCodecMatch = audioLines[0]?.match(/Audio:\s*([a-z0-9_]+)/i);
  const dimMatch = videoLines[0]?.match(/\b(\d{2,5})x(\d{2,5})\b/);
  const width = dimMatch ? Number(dimMatch[1]) : 0;
  const height = dimMatch ? Number(dimMatch[2]) : 0;
  const videoCodec = vCodecMatch ? vCodecMatch[1] : "none";
  const audioCodec = aCodecMatch ? aCodecMatch[1] : "none";
  const avSyncOffsetSec = startMatch ? Number(Math.abs(Number(startMatch[1]) || 0).toFixed(3)) : 0;

  const integrityOk =
    stat.size >= 1024 &&
    (videoLines.length > 0 || audioLines.length > 0) &&
    (durationSec > 0 || stat.size > 10000);

  return {
    integrityOk,
    formatName: (fmtMatch?.[1] || "mp4").trim(),
    sizeBytes: stat.size,
    durationSec,
    width,
    height,
    videoStreams: videoLines.length,
    audioStreams: audioLines.length,
    videoCodec,
    audioCodec,
    avSyncOffsetSec,
    summary: `Verified: ${width}x${height} (${videoCodec}) · ${audioLines.length} Audio Track(s) (${audioCodec}) · Sync Offset ${avSyncOffsetSec}s`,
  };
}

function parseAria2SizeToBytes(raw: string): number {
  const m = raw.trim().match(/^([\d.]+)\s*(B|KiB|MiB|GiB|KB|MB|GB)?$/i);
  if (!m) return 0;
  const num = Number(m[1]);
  const unit = (m[2] || "B").toLowerCase();
  if (!Number.isFinite(num)) return 0;
  if (unit === "kib" || unit === "kb") return Math.round(num * 1024);
  if (unit === "mib" || unit === "mb") return Math.round(num * 1024 * 1024);
  if (unit === "gib" || unit === "gb") return Math.round(num * 1024 * 1024 * 1024);
  return Math.round(num);
}

export async function runAria2DirectDownload(job: UrlDownloadJob): Promise<void> {
  const outDir = path.dirname(job.outPath);
  const outBase = path.basename(job.outPath);
  if (!outDir.startsWith(DOWNLOADS_TMP_DIR + path.sep)) {
    throw new Error("Invalid download destination path.");
  }

  const args = [
    "-x",
    "16",
    "-s",
    "16",
    "-j",
    "1",
    "-k",
    "1M",
    "--min-split-size=1M",
    "--max-connection-per-server=16",
    "--file-allocation=none",
    "--continue=true",
    "--auto-file-renaming=false",
    "--allow-overwrite=true",
    "--follow-torrent=false",
    "--follow-metalink=false",
    "--summary-interval=1",
    "--console-log-level=notice",
    "--timeout=30",
    "--connect-timeout=15",
    "--max-tries=5",
    "--retry-wait=2",
    "-d",
    outDir,
    "-o",
    outBase,
    job.url,
  ];

  await new Promise<void>((resolve, reject) => {
    const proc = spawn("aria2c", args, { shell: false });
    job.proc = proc;
    let tailLog = "";

    const handleLine = (chunkText: string) => {
      tailLog = (tailLog + chunkText).slice(-4000);
      // Match aria2 progress: [#abc123 14MiB/100MiB(14%) CN:16 DL:22MiB ETA:3s]
      const progMatch = chunkText.match(
        /([\d.]+(?:B|KiB|MiB|GiB))\/([\d.]+(?:B|KiB|MiB|GiB))\((\d+)%\).*?CN:(\d+)\s+DL:([^\s\]]+)/i
      );
      if (progMatch) {
        const recBytes = parseAria2SizeToBytes(progMatch[1]);
        const totBytes = parseAria2SizeToBytes(progMatch[2]);
        const pct = Math.min(95, Math.max(2, Number(progMatch[3]) || 2));
        const cn = Number(progMatch[4]) || 16;
        const speed = `${progMatch[5]}/s`;
        job.receivedBytes = recBytes || job.receivedBytes;
        job.totalBytes = totBytes || job.totalBytes;
        job.connections = cn;
        job.speedText = speed;
        job.percent = pct;
        job.detail = `ARIA2 (${cn} connections) · ${speed}`;
      }
    };

    proc.stdout.on("data", (d) => handleLine(d.toString()));
    proc.stderr.on("data", (d) => handleLine(d.toString()));
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      job.proc = undefined;
      if (job.cancelled) {
        reject(new Error("Download cancelled by user."));
        return;
      }
      if (code === 0 && fs.existsSync(job.outPath) && fs.statSync(job.outPath).size > 512) {
        resolve();
      } else {
        reject(
          new Error(
            `ARIA2 download failed (exit ${code ?? 1}). ${
              tailLog.includes("status=403")
                ? "Server denied direct access (403)."
                : "Please check the link and retry."
            }`
          )
        );
      }
    });
  });
}

async function streamResponseToFile(
  res: Response,
  outPath: string,
  job: UrlDownloadJob
): Promise<void> {
  const headerTotal = Number(res.headers.get("content-length") || 0);
  if (headerTotal > 0 && !job.totalBytes) {
    job.totalBytes = headerTotal;
  }
  const body = res.body;
  if (!body) {
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(outPath, buf);
    job.receivedBytes = buf.length;
    job.totalBytes = job.totalBytes || buf.length;
    job.percent = 95;
    return;
  }
  const ws = fs.createWriteStream(outPath);
  const reader = body.getReader();
  const t0 = Date.now();
  let received = 0;
  try {
    while (true) {
      if (job.cancelled) {
        await reader.cancel();
        throw new Error("Download cancelled by user.");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const ok = ws.write(Buffer.from(value));
        if (!ok) {
          await new Promise<void>((resolve) => ws.once("drain", resolve));
        }
        received += value.byteLength;
        const sec = Math.max(0.25, (Date.now() - t0) / 1000);
        const mbps = (received / (1024 * 1024) / sec).toFixed(1);
        job.receivedBytes = received;
        job.speedText = `${mbps} MB/s`;
        if (job.totalBytes > 0) {
          job.percent = Math.min(95, Math.max(2, Math.round((received / job.totalBytes) * 95)));
          job.detail = `Direct Stream · ${job.percent}% · ${mbps} MB/s`;
        } else {
          job.detail = `Direct Stream · ${(received / (1024 * 1024)).toFixed(1)} MB · ${mbps} MB/s`;
        }
      }
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }
}

export async function runNodeMultiRangeDownload(job: UrlDownloadJob): Promise<void> {
  if (!job.totalBytes || job.totalBytes <= 2 * 1024 * 1024) {
    const res = await fetch(job.url, { redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status} while downloading link.`);
    await streamResponseToFile(res, job.outPath, job);
    return;
  }

  const total = job.totalBytes;
  const chunkSize = 4 * 1024 * 1024;
  const parts: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < total; start += chunkSize) {
    parts.push({ start, end: Math.min(total - 1, start + chunkSize - 1) });
  }

  const checkpointPath = `${job.outPath}.parts.json`;
  const completed = new Set<number>();
  let downloaded = 0;

  if (fs.existsSync(job.outPath) && fs.existsSync(checkpointPath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(checkpointPath, "utf8")) as {
        url?: string;
        total?: number;
        done?: number[];
      };
      if (saved.url === job.url && saved.total === total && Array.isArray(saved.done)) {
        for (const idx of saved.done) {
          if (typeof idx === "number" && idx >= 0 && idx < parts.length) {
            completed.add(idx);
            downloaded += parts[idx].end - parts[idx].start + 1;
          }
        }
      }
    } catch {
      completed.clear();
      downloaded = 0;
    }
  }

  const persistCheckpoint = () => {
    try {
      fs.writeFileSync(
        checkpointPath,
        JSON.stringify({ url: job.url, total, done: Array.from(completed) })
      );
    } catch {
      // ignore checkpoint write error
    }
  };

  const openFlags = completed.size > 0 && fs.existsSync(job.outPath) ? "r+" : "w+";
  const fd = fs.openSync(job.outPath, openFlags);
  const pendingIndices = parts.map((_, i) => i).filter((i) => !completed.has(i));
  let nextPos = 0;
  let rangeUnsupported = false;
  const t0 = Date.now();
  const initialDownloaded = downloaded;
  const concurrency = Math.max(1, Math.min(12, pendingIndices.length || 1));
  job.connections = concurrency;

  try {
    const worker = async () => {
      while (!job.cancelled && !rangeUnsupported) {
        const pos = nextPos++;
        if (pos >= pendingIndices.length) return;
        const idx = pendingIndices[pos];
        const { start, end } = parts[idx];
        const expectedLen = end - start + 1;

        let partBuf: Buffer | null = null;
        let lastErr: unknown = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          if (job.cancelled || rangeUnsupported) return;
          try {
            const res = await fetch(job.url, {
              headers: { Range: `bytes=${start}-${end}` },
              redirect: "follow",
            });
            if (res.status === 200) {
              // Server ignored Range header; fall back cleanly to single-stream download.
              rangeUnsupported = true;
              return;
            }
            if (!res.ok && res.status !== 206) {
              throw new Error(`HTTP ${res.status} on byte range ${start}-${end}`);
            }
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length !== expectedLen && res.status === 206) {
              throw new Error(`Incomplete byte range ${start}-${end} (${buf.length}/${expectedLen})`);
            }
            partBuf = buf;
            break;
          } catch (err) {
            lastErr = err;
            if (attempt < 3) {
              await new Promise((r) => setTimeout(r, 350 * attempt));
            }
          }
        }
        if (rangeUnsupported || job.cancelled) return;
        if (!partBuf) {
          throw lastErr instanceof Error ? lastErr : new Error(`Failed byte range ${start}-${end}`);
        }

        fs.writeSync(fd, partBuf, 0, partBuf.length, start);
        completed.add(idx);
        downloaded += partBuf.length;
        persistCheckpoint();
        const sec = Math.max(0.25, (Date.now() - t0) / 1000);
        const sessionBytes = Math.max(0, downloaded - initialDownloaded);
        const mbps = (sessionBytes / (1024 * 1024) / sec).toFixed(1);
        job.receivedBytes = downloaded;
        job.speedText = `${mbps} MB/s`;
        job.percent = Math.min(95, Math.max(2, Math.round((downloaded / total) * 95)));
        job.detail = `Multi-Connection (${concurrency} streams) · ${job.percent}% · ${mbps} MB/s`;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    fs.closeSync(fd);
  }

  if (job.cancelled) {
    throw new Error("Download cancelled by user.");
  }

  if (rangeUnsupported) {
    const res = await fetch(job.url, { redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status} while downloading link.`);
    job.connections = 1;
    await streamResponseToFile(res, job.outPath, job);
  }

  try {
    if (fs.existsSync(checkpointPath)) fs.unlinkSync(checkpointPath);
  } catch {
    // ignore cleanup error
  }
}

export async function runStreamAwareDownload(job: UrlDownloadJob): Promise<void> {
  const args = [
    "-y",
    "-protocol_whitelist",
    "file,http,https,tcp,tls,crypto",
    "-allowed_extensions",
    "ALL",
    "-i",
    job.url,
    "-map",
    "0:v?",
    "-map",
    "0:a?",
    "-c",
    "copy",
    "-bsf:a",
    "aac_adtstoasc",
    "-movflags",
    "+faststart",
    job.outPath,
  ];

  const runOnce = (cmdArgs: string[]) =>
    new Promise<{ code: number; stderr: string }>((resolve) => {
      const proc = spawn(resolveFfmpegBin(), cmdArgs, { shell: false });
      job.proc = proc;
      let stderr = "";
      let durSec = 0;
      proc.stderr.on("data", (d) => {
        const chunk = d.toString();
        stderr = (stderr + chunk).slice(-4000);
        const dm = chunk.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (dm) {
          durSec = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
        }
        const tm = chunk.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (tm) {
          const cur = Number(tm[1]) * 3600 + Number(tm[2]) * 60 + Number(tm[3]);
          if (durSec > 0) {
            job.percent = Math.min(95, Math.max(3, Math.round((cur / durSec) * 95)));
          }
          job.detail = `${job.engine === "hls-stream" ? "HLS" : "DASH"} Stream Copy · ${Math.round(
            cur
          )}s`;
        }
      });
      proc.on("close", (code) => {
        job.proc = undefined;
        resolve({ code: code ?? 1, stderr });
      });
      proc.on("error", (err) => {
        job.proc = undefined;
        resolve({ code: 1, stderr: err.message });
      });
    });

  let res = await runOnce(args);
  if (job.cancelled) throw new Error("Download cancelled by user.");

  // Retry without aac_adtstoasc if stream uses Opus/MP3/AC3 audio in MKV/MP4
  if (res.code !== 0 || !fs.existsSync(job.outPath) || fs.statSync(job.outPath).size < 1024) {
    const noBsfArgs = args.filter((a) => a !== "-bsf:a" && a !== "aac_adtstoasc");
    res = await runOnce(noBsfArgs);
  }
  if (job.cancelled) throw new Error("Download cancelled by user.");

  if (res.code !== 0 || !fs.existsSync(job.outPath) || fs.statSync(job.outPath).size < 1024) {
    throw new Error("Stream-aware HLS/DASH download failed. Check stream URL availability.");
  }
}

export function createUrlDownloadDir(did: string): string {
  if (!/^dl_\d+_[a-z0-9]{4,10}$/i.test(did)) {
    throw new Error("Invalid download job ID.");
  }
  const dir = path.join(DOWNLOADS_TMP_DIR, did);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function cleanupUrlDownloadDir(dir: string) {
  try {
    if (dir.startsWith(DOWNLOADS_TMP_DIR + path.sep)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // ignore
  }
}
