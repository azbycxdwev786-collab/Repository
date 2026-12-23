import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

let cachedFfmpegBin: string | null = null;
let cachedFfprobeBin: string | null = null;

function ensureExecutable(filePath: string): string | null {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      fs.accessSync(filePath, fs.constants.X_OK);
    } catch {
      fs.chmodSync(filePath, 0o755);
    }
    return filePath;
  } catch {
    return null;
  }
}

function isCommandRunnable(bin: string): boolean {
  try {
    const res = spawnSync(bin, ["-version"], { stdio: "ignore", timeout: 4000 });
    return res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Resolves a working ffmpeg binary:
 * 1) Uses system `ffmpeg` if installed and runnable.
 * 2) Falls back to bundled `ffmpeg-static` so Cloud Run / published containers
 *    without system ffmpeg still extract audio, probe media, and dub videos seamlessly.
 */
export function resolveFfmpegBin(): string {
  if (cachedFfmpegBin) return cachedFfmpegBin;

  if (isCommandRunnable("ffmpeg")) {
    cachedFfmpegBin = "ffmpeg";
    return cachedFfmpegBin;
  }

  try {
    const staticPath = require("ffmpeg-static") as string | null;
    const valid = staticPath ? ensureExecutable(staticPath) : null;
    if (valid && isCommandRunnable(valid)) {
      cachedFfmpegBin = valid;
      return cachedFfmpegBin;
    }
  } catch {
    // ignore missing optional package
  }

  return "ffmpeg";
}

/**
 * Resolves system `ffprobe` when available; returns null otherwise so callers
 * can fall back to probing with `ffmpeg -hide_banner -i` (avoiding the 336 MB
 * cross-platform `ffprobe-static` package).
 */
export function resolveFfprobeBin(): string | null {
  if (cachedFfprobeBin) return cachedFfprobeBin;

  if (isCommandRunnable("ffprobe")) {
    cachedFfprobeBin = "ffprobe";
    return cachedFfprobeBin;
  }

  return null;
}

export function getMediaBinStatus(): {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegSource: "system" | "bundled" | "missing";
  ffprobeSource: "system" | "ffmpeg-fallback";
} {
  const ff = resolveFfmpegBin();
  const fp = resolveFfprobeBin();
  const ffOk = isCommandRunnable(ff);
  return {
    ffmpegAvailable: ffOk,
    ffprobeAvailable: Boolean(fp),
    ffmpegSource: !ffOk ? "missing" : ff === "ffmpeg" ? "system" : "bundled",
    ffprobeSource: fp ? "system" : "ffmpeg-fallback",
  };
}
