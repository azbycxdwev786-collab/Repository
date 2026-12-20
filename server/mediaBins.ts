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
 *    without system ffmpeg still extract audio and dub videos seamlessly.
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
 * Resolves a working ffprobe binary (system first, then bundled `ffprobe-static`).
 */
export function resolveFfprobeBin(): string {
  if (cachedFfprobeBin) return cachedFfprobeBin;

  if (isCommandRunnable("ffprobe")) {
    cachedFfprobeBin = "ffprobe";
    return cachedFfprobeBin;
  }

  try {
    const staticMod = require("ffprobe-static") as { path?: string } | null;
    const valid = staticMod?.path ? ensureExecutable(staticMod.path) : null;
    if (valid && isCommandRunnable(valid)) {
      cachedFfprobeBin = valid;
      return cachedFfprobeBin;
    }
  } catch {
    // ignore missing optional package
  }

  return "ffprobe";
}

export function getMediaBinStatus(): {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegSource: "system" | "bundled" | "missing";
  ffprobeSource: "system" | "bundled" | "missing";
} {
  const ff = resolveFfmpegBin();
  const fp = resolveFfprobeBin();
  const ffOk = isCommandRunnable(ff);
  const fpOk = isCommandRunnable(fp);
  return {
    ffmpegAvailable: ffOk,
    ffprobeAvailable: fpOk,
    ffmpegSource: !ffOk ? "missing" : ff === "ffmpeg" ? "system" : "bundled",
    ffprobeSource: !fpOk ? "missing" : fp === "ffprobe" ? "system" : "bundled",
  };
}
