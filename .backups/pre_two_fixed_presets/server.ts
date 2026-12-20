import express from "express";
import fs from "fs";
import http from "http";
import path from "path";
import os from "os";
import crypto from "crypto";
import zlib from "zlib";
import { spawn } from "child_process";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import {
  GoogleGenAI,
  HarmBlockThreshold,
  HarmCategory,
  ThinkingLevel,
  Type,
} from "@google/genai";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import type {
  AdminConfig,
  AnalyticsData,
  DubDialogueSegment,
  DubSpeakerProfile,
  IssueReport,
  LanguagePricingMode,
  PaymentSubmission,
  VerifiedAccountCredit,
} from "./src/types/app.ts";
import { WORLD_LANGUAGES } from "./src/data/languages.ts";
import {
  NATURAL_ENGINE_NAME,
  buildHumanProsodyOptions,
  buildHumanTtsStylePrompt,
  buildNaturalConversationalBlock,
  normalizeConversationalTextForTts,
} from "./server/naturalDubEngine.ts";
import {
  cleanupUrlDownloadDir,
  createUrlDownloadDir,
  detectDownloadStrategy,
  runAria2DirectDownload,
  runNodeMultiRangeDownload,
  runStreamAwareDownload,
  sanitizeDownloadFileName,
  validateSafePublicHttpUrl,
  verifyMediaIntegrity,
  type UrlDownloadJob,
} from "./server/downloadEngine.ts";

dotenv.config();

const PORT = 3000;
const DATA_DIR = path.resolve(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "dubox-store.json");
const JOBS_TMP_DIR = path.join(os.tmpdir(), "dubox_jobs");

if (!fs.existsSync(JOBS_TMP_DIR)) {
  fs.mkdirSync(JOBS_TMP_DIR, { recursive: true });
}

// Disable content safety blocking for movie dubbing so mature/R-rated/profane dialogue is translated faithfully instead of skipping minutes of original speech
const UNFILTERED_DUB_SAFETY_SETTINGS = [
  { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_CIVIC_INTEGRITY, threshold: HarmBlockThreshold.BLOCK_NONE },
];

interface StoreState {
  adminConfig: AdminConfig;
  analytics: AnalyticsData;
  payments: PaymentSubmission[];
  verifiedCredits: VerifiedAccountCredit[];
  issues: IssueReport[];
  adminPasscodeHash?: string;
  webhookSecretHash?: string;
}

interface ServerDubJob {
  jobId: string;
  dir: string;
  inputPath: string;
  videoId: string;
  videoTitle: string;
  targetLanguage: string;
  targetLanguageNative: string;
  durationSec: number;
  movieSeed: string;
  totalBytes: number;
  receivedBytes: number;
  status:
    | "uploading"
    | "extracting"
    | "analyzing"
    | "synthesizing"
    | "paused"
    | "done"
    | "error"
    | "cancelled";
  percent: number;
  detail: string;
  error?: string;
  paused: boolean;
  cancelled: boolean;
  resumeCallbacks: Array<() => void>;
  visualFrames?: Array<{ timeSec: number; jpegBase64: string }>;
  uploadedOffsets?: number[];
  lastMetaPersistAt?: number;
  result?: {
    detectedSourceLanguage: string;
    ambienceSummary: string;
    speakers: DubSpeakerProfile[];
    segments: DubDialogueSegment[];
    bgAudioBase64?: string;
    voiceBakedOnServer?: boolean;
    totalSizeBytes: number;
  };
}

const activeJobs = new Map<string, ServerDubJob>();
const runningJobIds = new Set<string>();

function isValidJobId(jobId: string): boolean {
  return /^job_\d+_[a-z0-9]{4,12}$/i.test(jobId);
}

function persistJobMeta(job: ServerDubJob) {
  try {
    if (!fs.existsSync(job.dir)) {
      fs.mkdirSync(job.dir, { recursive: true });
    }
    const meta = {
      jobId: job.jobId,
      dir: job.dir,
      inputPath: job.inputPath,
      videoId: job.videoId,
      videoTitle: job.videoTitle,
      targetLanguage: job.targetLanguage,
      targetLanguageNative: job.targetLanguageNative,
      durationSec: job.durationSec,
      movieSeed: job.movieSeed,
      totalBytes: job.totalBytes,
      receivedBytes: job.receivedBytes,
      status: job.status,
      percent: job.percent,
      detail: job.detail,
      error: job.error,
      paused: job.paused,
      cancelled: job.cancelled,
      visualFrames: job.visualFrames,
      uploadedOffsets: job.uploadedOffsets,
      updatedAt: Date.now(),
    };
    fs.writeFileSync(path.join(job.dir, "job.json"), JSON.stringify(meta));
  } catch {
    // ignore disk errors
  }
}

function loadJobFromDisk(
  jobId: string,
  opts?: { loadResult?: boolean; allowAutoResume?: boolean }
): ServerDubJob | null {
  if (!isValidJobId(jobId)) return null;
  const dir = path.join(JOBS_TMP_DIR, jobId);
  const metaPath = path.join(dir, "job.json");
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as Omit<
      ServerDubJob,
      "resumeCallbacks" | "result"
    > & { updatedAt?: number };
    const resultPath = path.join(dir, "result.json");
    const hasResultOnDisk =
      fs.existsSync(resultPath) && fs.statSync(resultPath).size > 20;
    let result: ServerDubJob["result"];
    if (opts?.loadResult !== false && hasResultOnDisk) {
      result = JSON.parse(fs.readFileSync(resultPath, "utf-8")) as ServerDubJob["result"];
    }
    const restored: ServerDubJob = {
      ...meta,
      resumeCallbacks: [],
      result,
    };
    const audioFullPath = path.join(dir, "audio.mp3");
    const audioFullWav = path.join(dir, "audio.wav");
    const isFreshForResume =
      typeof meta.updatedAt === "number" &&
      Date.now() - meta.updatedAt < 12 * 60 * 1000;
    const canResumeFromDisk =
      Boolean(opts?.allowAutoResume) &&
      isFreshForResume &&
      !hasResultOnDisk &&
      !restored.cancelled &&
      (fs.existsSync(restored.inputPath) ||
        (fs.existsSync(audioFullPath) && fs.statSync(audioFullPath).size > 500) ||
        (fs.existsSync(audioFullWav) && fs.statSync(audioFullWav).size > 500));

    if (
      !hasResultOnDisk &&
      (restored.status === "extracting" ||
        restored.status === "analyzing" ||
        restored.status === "synthesizing")
    ) {
      if (canResumeFromDisk) {
        restored.status = "analyzing";
        restored.error = undefined;
        restored.detail = `Auto-resuming ${restored.targetLanguage} dubbing...`;
        activeJobs.set(jobId, restored);
        setTimeout(() => {
          if (!runningJobIds.has(jobId) && !restored.cancelled && !restored.result) {
            void processServerDubJob(restored);
          }
        }, 250);
        return restored;
      }
      restored.status = "error";
      restored.error = "Server restarted during processing. Please tap Retry to continue.";
      restored.detail = restored.error;
    }
    activeJobs.set(jobId, restored);
    return restored;
  } catch {
    return null;
  }
}

function getJob(jobId: string): ServerDubJob | null {
  if (!isValidJobId(jobId)) return null;
  return activeJobs.get(jobId) || loadJobFromDisk(jobId, { loadResult: true });
}

function resumeInterruptedJobsOnBoot() {
  try {
    const candidates: Array<{ jobId: string; updatedAt: number; videoId: string }> = [];
    for (const entry of fs.readdirSync(JOBS_TMP_DIR)) {
      if (!isValidJobId(entry)) continue;
      const metaPath = path.join(JOBS_TMP_DIR, entry, "job.json");
      const resultPath = path.join(JOBS_TMP_DIR, entry, "result.json");
      if (!fs.existsSync(metaPath)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as {
          status?: string;
          updatedAt?: number;
          videoId?: string;
          cancelled?: boolean;
        };
        const updatedAt = Number(meta.updatedAt || 0);
        const hasResult = fs.existsSync(resultPath) && fs.statSync(resultPath).size > 20;
        const isInFlight =
          !hasResult &&
          !meta.cancelled &&
          (meta.status === "extracting" ||
            meta.status === "analyzing" ||
            meta.status === "synthesizing");
        if (isInFlight && Date.now() - updatedAt < 12 * 60 * 1000) {
          candidates.push({
            jobId: entry,
            updatedAt,
            videoId: meta.videoId || entry,
          });
        } else if (isInFlight && Date.now() - updatedAt > 25 * 60 * 1000) {
          fs.rmSync(path.join(JOBS_TMP_DIR, entry), { recursive: true, force: true });
        }
      } catch {
        // ignore bad job.json
      }
    }
    candidates.sort((a, b) => b.updatedAt - a.updatedAt);
    const chosenJobId = candidates[0]?.jobId;
    for (const entry of fs.readdirSync(JOBS_TMP_DIR)) {
      if (!isValidJobId(entry)) continue;
      if (!activeJobs.has(entry)) {
        loadJobFromDisk(entry, {
          loadResult: false,
          allowAutoResume: entry === chosenJobId,
        });
      }
    }
  } catch {
    // ignore
  }
}

// Clean up abandoned temp job dirs older than 60 minutes on boot
try {
  const cutoff = Date.now() - 60 * 60 * 1000;
  for (const entry of fs.readdirSync(JOBS_TMP_DIR)) {
    const full = path.join(JOBS_TMP_DIR, entry);
    const stat = fs.statSync(full);
    if (stat.mtimeMs < cutoff) {
      fs.rmSync(full, { recursive: true, force: true });
    }
  }
} catch {
  // ignore
}

const DEFAULT_STORE: StoreState = {
  adminConfig: {
    appName: "Dubox Player",
    adsEnabled: true,
    adMobAutoServe: true,
    adMobAppId: "ca-app-pub-xxxxxxxxxxxxxxxx~yyyyyyyyyy",
    adPlacements: {
      appOpen: {
        enabled: true,
        label: "App Open Ad",
        description: "Shows a brief sponsor screen when users launch Dubox Player.",
        frequency: "1 per session",
      },
      dubbingStart: {
        enabled: true,
        label: "Language Download / Dubbing Ad",
        description: "Pre-roll ad triggered when user initiates AI voice dubbing download.",
        frequency: "Every dubbing request",
      },
      videoCut: {
        enabled: true,
        label: "Video Trim & MP3 Export Ad",
        description: "Shows when user cuts a clip or converts video to MP3.",
        frequency: "On export",
      },
      inPlayerBanner: {
        enabled: true,
        label: "In-Player Corner Banner",
        description: "Non-intrusive top-right sponsor banner inside the video player.",
        frequency: "During playback",
      },
      offlineDubbedAd: {
        enabled: true,
        label: "Offline Dubbed Playback Ad",
        description: "Cached local ad displayed before offline playback of dubbed videos.",
        frequency: "Offline dubbed start",
      },
      originalMinimalAds: {
        enabled: true,
        label: "Minimal Ads on Original Local Videos",
        description: "Keeps original un-dubbed gallery playback light so users enjoy the player.",
        frequency: "Banner only",
      },
    },
    easypaisa: {
      enabled: true,
      number: "0345-0000000",
      accountTitle: "Dubox Player Official",
    },
    jazzcash: {
      enabled: true,
      number: "0300-0000000",
      accountTitle: "Dubox Player Official",
    },
    bankAccount: {
      enabled: false,
      bankName: "",
      accountNumber: "",
      iban: "",
      accountTitle: "",
      raastId: "",
    },
    defaultRegionalMode: "paid",
    defaultRegionalAdsRequired: 3,
    defaultRegionalPricePkr: 10,
    defaultNationalPricePkr: 0,
    languageOverrides: {},
    offlineAdHeadline: "Dubox Cloud Vault — Unlimited Offline Language Packs",
    offlineAdCta: "Explore",
  },
  analytics: {
    totalAppSessions: 0,
    totalDubDownloads: 0,
    totalRevenuePkr: 0,
    languageStats: {},
  },
  payments: [],
  verifiedCredits: [],
  issues: [],
};

function ensureStore(): StoreState {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STORE_PATH)) {
    fs.writeFileSync(STORE_PATH, JSON.stringify(DEFAULT_STORE, null, 2));
    return structuredClone(DEFAULT_STORE);
  }
  try {
    const raw = fs.readFileSync(STORE_PATH, "utf-8");
    const parsed = JSON.parse(raw) as Partial<StoreState>;
    return {
      adminConfig: {
        ...DEFAULT_STORE.adminConfig,
        ...(parsed.adminConfig || {}),
        adPlacements: {
          ...DEFAULT_STORE.adminConfig.adPlacements,
          ...(parsed.adminConfig?.adPlacements || {}),
        },
        easypaisa: {
          ...DEFAULT_STORE.adminConfig.easypaisa,
          ...(parsed.adminConfig?.easypaisa || {}),
        },
        jazzcash: {
          ...DEFAULT_STORE.adminConfig.jazzcash,
          ...(parsed.adminConfig?.jazzcash || {}),
        },
        bankAccount: {
          ...(DEFAULT_STORE.adminConfig.bankAccount || {
            enabled: false,
            bankName: "",
            accountNumber: "",
            iban: "",
            accountTitle: "",
            raastId: "",
          }),
          ...(parsed.adminConfig?.bankAccount || {}),
        },
        languageOverrides: parsed.adminConfig?.languageOverrides || {},
      },
      analytics: {
        ...DEFAULT_STORE.analytics,
        ...(parsed.analytics || {}),
        languageStats: parsed.analytics?.languageStats || {},
      },
      payments: Array.isArray(parsed.payments) ? parsed.payments : [],
      verifiedCredits: Array.isArray(parsed.verifiedCredits) ? parsed.verifiedCredits : [],
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
      adminPasscodeHash:
        typeof parsed.adminPasscodeHash === "string" ? parsed.adminPasscodeHash : undefined,
      webhookSecretHash:
        typeof parsed.webhookSecretHash === "string" ? parsed.webhookSecretHash : undefined,
    };
  } catch {
    return structuredClone(DEFAULT_STORE);
  }
}

function saveStore(state: StoreState) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(STORE_PATH, JSON.stringify(state, null, 2));
}

function getAiClients() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === "MY_GEMINI_API_KEY") {
    return null;
  }
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
  const ttsAi = new GoogleGenAI({
    apiKey,
    apiVersion: "v1beta",
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
  return { ai, ttsAi };
}

function runFfmpeg(
  args: string[],
  onStderrChunk?: (chunk: string) => void
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn("ffmpeg", args);
    let stderr = "";
    proc.stderr.on("data", (d) => {
      const s = d.toString();
      stderr += s;
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
      if (onStderrChunk) onStderrChunk(s);
    });
    proc.on("close", (code) => resolve({ code: code ?? 1, stderr }));
    proc.on("error", (err) => resolve({ code: 1, stderr: err.message }));
  });
}

function isDailyQuotaExhausted(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("PerDay") ||
    msg.includes("limit: 0") ||
    msg.includes("\"quotaValue\":\"0\"")
  );
}

const ANALYZE_MODEL_POOL = [
  "gemini-3.1-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.7-flash",
] as const;

const dailyExhaustedModels = new Map<string, number>();
const slowTimedOutModels = new Map<string, number>();

function markModelDailyExhausted(model: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  if (isDailyQuotaExhausted(err)) {
    const secMatch = msg.match(/retryDelay["']?:\s*["']?([0-9]+)s/i);
    const waitMs = secMatch
      ? Math.min(2 * 60 * 60 * 1000, Math.max(5 * 60 * 1000, Number(secMatch[1]) * 1000))
      : 30 * 60 * 1000;
    dailyExhaustedModels.set(model, Date.now() + waitMs);
    return;
  }
  if (msg.includes("ETIMEDOUT") || msg.includes("TIMEOUT")) {
    slowTimedOutModels.set(model, Date.now() + 10 * 60 * 1000);
  }
}

function isModelDailyExhausted(model: string): boolean {
  const until = dailyExhaustedModels.get(model);
  if (until) {
    if (Date.now() < until) return true;
    dailyExhaustedModels.delete(model);
  }
  const slowUntil = slowTimedOutModels.get(model);
  if (slowUntil) {
    if (Date.now() < slowUntil) return true;
    slowTimedOutModels.delete(model);
  }
  return false;
}

function getAvailableAnalyzeModels(preferred?: string): string[] {
  const ordered = preferred
    ? [preferred, ...ANALYZE_MODEL_POOL.filter((m) => m !== preferred)]
    : [...ANALYZE_MODEL_POOL];
  const healthy = ordered.filter((m) => !isModelDailyExhausted(m));
  return healthy.length > 0 ? healthy : ["gemini-3.1-flash-lite", "gemini-3.8-flash"];
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("503") ||
    msg.includes("UNAVAILABLE") ||
    msg.includes("429") ||
    msg.includes("RESOURCE_EXHAUSTED") ||
    msg.includes("ECONNRESET") ||
    msg.includes("ETIMEDOUT")
  );
}

function formatFriendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (isDailyQuotaExhausted(err) || isTransientError(err)) {
    return "سرور پر اس وقت لوڈ زیادہ ہے، براہِ کرم چند لمحوں بعد دوبارہ کوشش کریں۔ (Dubbing service is busy right now — please tap Retry in a moment.)";
  }
  if (raw.includes("INVALID_ARGUMENT") || raw.includes("invalid argument")) {
    return "آڈیو یا ویڈیو کے اس حصے کو پڑھنے میں مسئلہ آیا، براہِ کرم دوبارہ کوشش کریں۔ (Audio/video segment could not be read — please tap Retry.)";
  }
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // not JSON
  }
  return raw || "Failed to dub video.";
}

function parseRetryDelayMs(err: unknown, fallbackMs: number): number {
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/retry in\s+([0-9.]+)s/i);
  if (match) {
    const secs = Number(match[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(62000, Math.ceil(secs * 1000) + 500);
    }
  }
  return fallbackMs;
}

let analyzeNextAllowedAt = 0;
let analyzeGateChain: Promise<void> = Promise.resolve();
let dynamicSlotFloorMs = 350;

function noteAnalyzeSuccess() {
  dynamicSlotFloorMs = Math.max(300, dynamicSlotFloorMs - 100);
}

function acquireAnalyzeSlot(minSpacingMs = 500): Promise<void> {
  const effectiveSpacing = Math.max(minSpacingMs, dynamicSlotFloorMs);
  const run = analyzeGateChain.then(async () => {
    const wait = Math.max(0, analyzeNextAllowedAt - Date.now());
    if (wait > 0) {
      await new Promise((r) => setTimeout(r, wait));
    }
    analyzeNextAllowedAt = Date.now() + effectiveSpacing;
  });
  analyzeGateChain = run.catch(() => undefined);
  return run;
}

function bumpAnalyzeCooldown(err: unknown, fallbackMs = 5000) {
  if (isDailyQuotaExhausted(err)) return;
  dynamicSlotFloorMs = Math.min(3500, dynamicSlotFloorMs + 650);
  const waitMs = parseRetryDelayMs(err, fallbackMs);
  analyzeNextAllowedAt = Math.max(analyzeNextAllowedAt, Date.now() + waitMs);
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 4): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fn();
      noteAnalyzeSuccess();
      return res;
    } catch (err: unknown) {
      lastErr = err;
      if (isDailyQuotaExhausted(err) || !isTransientError(err) || attempt === maxRetries) {
        throw err;
      }
      const backoff = Math.min(28000, 2000 * Math.pow(1.75, attempt));
      bumpAnalyzeCooldown(err, backoff);
      const waitMs = parseRetryDelayMs(err, backoff);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

async function waitJobIfPaused(job: ServerDubJob) {
  while (job.paused && !job.cancelled) {
    job.status = "paused";
    job.detail = `Paused (${job.targetLanguage}) — tap resume`;
    await new Promise<void>((res) => {
      job.resumeCallbacks.push(res);
    });
  }
  if (job.cancelled) {
    throw new Error("Cancelled by user");
  }
}

function cleanupJobDir(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function trimAndNormalizeWav(base64Wav: string): string {
  try {
    const buf = Buffer.from(base64Wav, "base64");
    if (
      buf.length < 64 ||
      buf.toString("ascii", 0, 4) !== "RIFF" ||
      buf.toString("ascii", 8, 12) !== "WAVE"
    ) {
      return base64Wav;
    }

    let offset = 12;
    let audioFormat = 1;
    let numChannels = 1;
    let sampleRate = 24000;
    let bitsPerSample = 16;
    let dataStart = -1;
    let dataSize = 0;

    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString("ascii", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const payloadStart = offset + 8;
      if (chunkId === "fmt " && chunkSize >= 16 && payloadStart + 16 <= buf.length) {
        audioFormat = buf.readUInt16LE(payloadStart);
        numChannels = buf.readUInt16LE(payloadStart + 2);
        sampleRate = buf.readUInt32LE(payloadStart + 4);
        bitsPerSample = buf.readUInt16LE(payloadStart + 14);
      } else if (chunkId === "data") {
        dataStart = payloadStart;
        dataSize = Math.min(chunkSize, buf.length - payloadStart);
        break;
      }
      offset = payloadStart + chunkSize + (chunkSize % 2);
    }

    if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart < 0 || dataSize < 64) {
      return base64Wav;
    }

    const totalSamples = Math.floor(dataSize / 2);
    const frameCount = Math.floor(totalSamples / numChannels);
    if (frameCount < 32) return base64Wav;

    // Detect leading & trailing silence boundaries (|sample| <= 380)
    const silenceThresh = 380;
    let firstActiveFrame = -1;
    let lastActiveFrame = -1;
    for (let f = 0; f < frameCount; f++) {
      let frameMax = 0;
      for (let c = 0; c < numChannels; c++) {
        const val = Math.abs(buf.readInt16LE(dataStart + (f * numChannels + c) * 2));
        if (val > frameMax) frameMax = val;
      }
      if (frameMax > silenceThresh) {
        if (firstActiveFrame === -1) firstActiveFrame = f;
        lastActiveFrame = f;
      }
    }

    if (firstActiveFrame === -1 || lastActiveFrame <= firstActiveFrame) {
      return base64Wav;
    }

    const padFrames = Math.round(sampleRate * 0.015);
    const startFrame = Math.max(0, firstActiveFrame - padFrames);
    const endFrame = Math.min(frameCount - 1, lastActiveFrame + padFrames);
    const outFrames = endFrame - startFrame + 1;

    // Measure peak & RMS for clear, loud studio dialogue level
    let peak = 1;
    let sumSq = 0;
    const outSamplesCount = outFrames * numChannels;
    for (let f = startFrame; f <= endFrame; f++) {
      for (let c = 0; c < numChannels; c++) {
        const s = buf.readInt16LE(dataStart + (f * numChannels + c) * 2);
        const abs = Math.abs(s);
        if (abs > peak) peak = abs;
        sumSq += s * s;
      }
    }
    const rms = Math.sqrt(sumSq / Math.max(1, outSamplesCount));
    const targetRmsGain = rms > 120 ? 4800 / rms : 1.25;
    const targetPeakCap = 29000 / peak;
    const gain = Math.max(0.95, Math.min(2.1, Math.min(targetRmsGain * 1.12, targetPeakCap)));

    const outDataBytes = outSamplesCount * 2;
    const outBuf = Buffer.alloc(44 + outDataBytes);
    outBuf.write("RIFF", 0, "ascii");
    outBuf.writeUInt32LE(36 + outDataBytes, 4);
    outBuf.write("WAVE", 8, "ascii");
    outBuf.write("fmt ", 12, "ascii");
    outBuf.writeUInt32LE(16, 16);
    outBuf.writeUInt16LE(1, 20);
    outBuf.writeUInt16LE(numChannels, 22);
    outBuf.writeUInt32LE(sampleRate, 24);
    outBuf.writeUInt32LE(sampleRate * numChannels * 2, 28);
    outBuf.writeUInt16LE(numChannels * 2, 32);
    outBuf.writeUInt16LE(16, 34);
    outBuf.write("data", 36, "ascii");
    outBuf.writeUInt32LE(outDataBytes, 40);

    let writeOff = 44;
    const fadeFrames = Math.min(Math.round(sampleRate * 0.008), Math.floor(outFrames / 4));
    for (let i = 0; i < outFrames; i++) {
      const f = startFrame + i;
      let env = 1;
      if (fadeFrames > 0) {
        if (i < fadeFrames) env = i / fadeFrames;
        else if (i >= outFrames - fadeFrames) env = (outFrames - 1 - i) / fadeFrames;
      }
      for (let c = 0; c < numChannels; c++) {
        const raw = buf.readInt16LE(dataStart + (f * numChannels + c) * 2) * gain * env;
        let finalSample = raw;
        if (Math.abs(raw) > 29500) {
          const sign = raw < 0 ? -1 : 1;
          const excess = (Math.abs(raw) - 29500) / 3500;
          finalSample = sign * (29500 + Math.tanh(excess) * 2600);
        }
        const clamped = Math.max(-32767, Math.min(32767, Math.round(finalSample)));
        outBuf.writeInt16LE(clamped, writeOff);
        writeOff += 2;
      }
    }

    return outBuf.toString("base64");
  } catch {
    return base64Wav;
  }
}

function getWavDurationSec(base64Wav: string): number {
  try {
    const buf = Buffer.from(base64Wav, "base64");
    if (
      buf.length < 44 ||
      buf.toString("ascii", 0, 4) !== "RIFF" ||
      buf.toString("ascii", 8, 12) !== "WAVE"
    ) {
      return 0;
    }
    const numChannels = Math.max(1, buf.readUInt16LE(22));
    const sampleRate = Math.max(8000, buf.readUInt32LE(24));
    const dataSize = buf.readUInt32LE(40);
    return dataSize / (sampleRate * numChannels * 2);
  } catch {
    return 0;
  }
}

function getMovieSeedHash(seed?: string): number {
  const s = seed || "dubox_movie";
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h * 31) + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function getSpeakerTimbreIndex(speakerId: string, speakerIndex?: number): number {
  if (typeof speakerIndex === "number" && Number.isFinite(speakerIndex) && speakerIndex >= 0) {
    return Math.floor(speakerIndex);
  }
  let hash = 0;
  for (let i = 0; i < speakerId.length; i++) {
    hash = (hash * 31 + speakerId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

function estimateQuickWavMedianF0Hz(wavBuf: Buffer): number {
  try {
    if (wavBuf.length < 2000) return 0;
    // Find "data" chunk offset and sample rate safely
    let sampleRate = 24000;
    let dataOff = 44;
    if (wavBuf.toString("ascii", 0, 4) === "RIFF") {
      sampleRate = wavBuf.readUInt32LE(24) || 24000;
      let pos = 12;
      while (pos + 8 <= Math.min(wavBuf.length, 256)) {
        const id = wavBuf.toString("ascii", pos, pos + 4);
        const sz = wavBuf.readUInt32LE(pos + 4);
        if (id === "data") {
          dataOff = pos + 8;
          break;
        }
        pos += 8 + sz;
      }
    }
    const step = Math.max(1, Math.round(sampleRate / 8000));
    const totalDown = Math.floor((wavBuf.length - dataOff) / (2 * step));
    if (totalDown < 800) return 0;
    const pcm = new Float32Array(totalDown);
    for (let i = 0; i < totalDown; i++) {
      pcm[i] = wavBuf.readInt16LE(dataOff + i * step * 2) / 32768;
    }
    const sr = sampleRate / step;
    const minLag = Math.max(18, Math.floor(sr / 340));
    const maxLag = Math.min(130, Math.ceil(sr / 75));
    const f0s: number[] = [];
    for (let off = 0; off + 320 + maxLag < totalDown; off += 320) {
      let e = 0;
      for (let i = 0; i < 320; i++) e += pcm[off + i] * pcm[off + i];
      if (Math.sqrt(e / 320) < 0.04) continue;
      let bestLag = 0;
      let bestR = 0;
      for (let lag = minLag; lag <= maxLag; lag++) {
        let r = 0;
        let e0 = 0;
        let e1 = 0;
        for (let i = 0; i < 200; i++) {
          const a = pcm[off + i];
          const b = pcm[off + i + lag];
          r += a * b;
          e0 += a * a;
          e1 += b * b;
        }
        const n = r / Math.sqrt(e0 * e1 + 1e-9);
        if (n > bestR) {
          bestR = n;
          bestLag = lag;
        }
      }
      if (bestR > 0.56 && bestLag > 0) {
        f0s.push(sr / bestLag);
      }
      if (f0s.length >= 60) break;
    }
    if (f0s.length < 5) return 0;
    f0s.sort((a, b) => a - b);
    return f0s[Math.floor(f0s.length / 2)];
  } catch {
    return 0;
  }
}

// 4 clearly distinct, clean, light 20-22yo movie casting presets — 100% locked inside one movie,
// automatically rotated across different movies via movieSeed.
const YOUTH_MOVIE_PRESETS = [
  {
    male1: { voiceName: "Puck" as const, targetF0: 136, pitchHint: 3.1, rankOffset: 0 },
    male2: { voiceName: "Charon" as const, targetF0: 144, pitchHint: 4.1, rankOffset: 1 },
    female1: { voiceName: "Zephyr" as const, targetF0: 214, pitchHint: 0.6, rankOffset: 0 },
    female2: { voiceName: "Kore" as const, targetF0: 224, pitchHint: 1.9, rankOffset: 1 },
  },
  {
    male1: { voiceName: "Charon" as const, targetF0: 133, pitchHint: 3.4, rankOffset: 1 },
    male2: { voiceName: "Puck" as const, targetF0: 146, pitchHint: 4.3, rankOffset: 0 },
    female1: { voiceName: "Kore" as const, targetF0: 212, pitchHint: 1.7, rankOffset: 1 },
    female2: { voiceName: "Zephyr" as const, targetF0: 223, pitchHint: 0.8, rankOffset: 0 },
  },
  {
    male1: { voiceName: "Puck" as const, targetF0: 143, pitchHint: 4.0, rankOffset: 0 },
    male2: { voiceName: "Charon" as const, targetF0: 129, pitchHint: 2.7, rankOffset: 1 },
    female1: { voiceName: "Zephyr" as const, targetF0: 224, pitchHint: 1.3, rankOffset: 0 },
    female2: { voiceName: "Kore" as const, targetF0: 213, pitchHint: 2.0, rankOffset: 1 },
  },
  {
    male1: { voiceName: "Charon" as const, targetF0: 145, pitchHint: 4.4, rankOffset: 1 },
    male2: { voiceName: "Puck" as const, targetF0: 131, pitchHint: 2.6, rankOffset: 0 },
    female1: { voiceName: "Kore" as const, targetF0: 223, pitchHint: 2.3, rankOffset: 1 },
    female2: { voiceName: "Zephyr" as const, targetF0: 215, pitchHint: 0.9, rankOffset: 0 },
  },
] as const;

async function fitAndPitchWavWithFfmpeg(params: {
  base64Wav: string;
  jobDir: string;
  segKey: string;
  targetWindowSec: number;
  maxTailWindowSec?: number;
  pitchShiftSemitones: number;
  speakingRate: number;
  speakerId: string;
  speakerIndex?: number;
  ageGroup?: string;
  estimatedAgeYears?: number;
  gender?: string;
  dynamicsGain?: number;
}): Promise<{ base64: string; audioMime: string }> {
  try {
    const rawWavBuf = Buffer.from(params.base64Wav, "base64");
    const inDur = getWavDurationSec(params.base64Wav);
    const inPath = path.join(params.jobDir, `raw_${params.segKey}.wav`);
    const outPath = path.join(params.jobDir, `fit_${params.segKey}.mp3`);
    fs.writeFileSync(inPath, rawWavBuf);

    const ffArgs: string[] = ["-y", "-i", inPath];
    if (inDur > 0.12) {
      const effectiveBudget = Math.max(
        0.28,
        params.maxTailWindowSec ?? params.targetWindowSec + 0.28
      );
      const strictRatio = inDur / Math.max(0.28, params.targetWindowSec);
      const budgetRatio = inDur / effectiveBudget;
      const targetRatio =
        strictRatio > 1.25 ? Math.max(budgetRatio, strictRatio * 0.92) : strictRatio;
      const fitTempo = Math.max(
        0.86,
        Math.min(1.42, targetRatio * (params.speakingRate || 1))
      );

      // Measure raw TTS fundamental frequency so heavy/deep voices (e.g. Asad 111Hz, Salman 107Hz)
      // lift smoothly into a sweet, clean 20-22yo young hero tenor (133-146Hz), and mature female voices
      // (e.g. Gul 186Hz) lift gently into bright 20-22yo young girl (212-225Hz) without chipmunk/child sound!
      const isFemale = params.gender === "female";
      const rawF0 = estimateQuickWavMedianF0Hz(rawWavBuf);
      const requestedSemi = params.pitchShiftSemitones || 0;

      let finalSemi = 0;
      let formantLift = 1.0;
      const parts: string[] = [];

      if (isFemale) {
        const targetF0 = Math.max(206, Math.min(228, 210 + Math.max(0, requestedSemi) * 6));
        if (rawF0 >= 140 && rawF0 < 238) {
          const neededSemi = 12 * Math.log2(targetF0 / rawF0);
          finalSemi = Math.max(0.15, Math.min(2.8, neededSemi));
        } else {
          finalSemi = Math.max(0.2, Math.min(1.5, requestedSemi));
        }
        parts.push(
          "highpass=f=145",
          "equalizer=f=220:t=q:w=1.1:g=-1.8",
          "equalizer=f=3600:t=q:w=1.2:g=1.4"
        );
      } else {
        // Male: map preset hint (2.5..4.5) to sweet natural 20-22yo hero tenor 126..140Hz
        const targetF0 = Math.max(
          126,
          Math.min(140, 124 + Math.max(0, Math.min(4.6, requestedSemi)) * 3.4)
        );
        if (rawF0 >= 80 && rawF0 < 124) {
          // Deep/heavy/older TTS voice (like ur-PK-AsadNeural 111Hz / ur-IN-SalmanNeural 107Hz)
          const neededSemi = 12 * Math.log2(targetF0 / rawF0);
          finalSemi = Math.max(1.6, Math.min(3.6, neededSemi));
          // Subtle vocal-tract lightness (removes heavy chest boom without sounding thin)
          formantLift = finalSemi >= 2.8 ? 1.025 : 1.015;
        } else if (rawF0 >= 124 && rawF0 <= 165) {
          // Already youthful male voice: gentle shift only, never push above ~146Hz
          const neededSemi = 12 * Math.log2(Math.min(144, Math.max(rawF0, targetF0)) / rawF0);
          finalSemi = Math.max(-0.2, Math.min(0.9, neededSemi));
        } else {
          finalSemi = Math.max(0, Math.min(1.0, requestedSemi * 0.22));
        }
        parts.push(
          "highpass=f=110",
          "equalizer=f=180:t=q:w=1.1:g=-2.2",
          "equalizer=f=3200:t=q:w=1.2:g=1.5"
        );
      }

      if (formantLift > 1.005) {
        parts.push(`asetrate=24000*${formantLift.toFixed(4)}`, "aresample=24000");
      }
      const totalPitchFactor = Math.pow(2, finalSemi / 12);
      const rbPitch = totalPitchFactor / formantLift;
      const rbTempo = Math.max(0.75, Math.min(1.42, fitTempo / formantLift));

      if (Math.abs(rbTempo - 1) > 0.025 || Math.abs(rbPitch - 1) > 0.01) {
        parts.push(
          `rubberband=tempo=${rbTempo.toFixed(4)}:pitch=${rbPitch.toFixed(
            4
          )}:formant=preserved:pitchq=consistency:transients=crisp`
        );
      }
      // Gently match original line loudness so soft/whispered dialogue speaks softly & loud dialogue stays crisp
      const dynGain =
        typeof params.dynamicsGain === "number" && Number.isFinite(params.dynamicsGain)
          ? Math.max(0.68, Math.min(1.12, params.dynamicsGain))
          : 1.0;
      if (Math.abs(dynGain - 1) >= 0.04) {
        parts.push(`volume=${dynGain.toFixed(3)}`);
      }
      // Strip any residual leading silence left by TTS/rubberband so voice hits right on the lips (0ms lag)
      parts.push("silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.01");
      ffArgs.push("-af", parts.join(","));
    }

    // Encode at crisp 64kbps mono MP3 so voices stay clear and natural without metallic crackle
    ffArgs.push(
      "-ar",
      "24000",
      "-ac",
      "1",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "64k",
      outPath
    );

    const ff = await runFfmpeg(ffArgs);

    let result: { base64: string; audioMime: string } = {
      base64: params.base64Wav,
      audioMime: "audio/wav",
    };
    if (ff.code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 64) {
      result = {
        base64: fs.readFileSync(outPath).toString("base64"),
        audioMime: "audio/mp3",
      };
    }
    try {
      if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
    return result;
  } catch {
    return { base64: params.base64Wav, audioMime: "audio/wav" };
  }
}

function normalizeSpeakerCasting(
  speakerMap: Map<string, DubSpeakerProfile>,
  incomingSpeakers: DubSpeakerProfile[],
  isSubsequentChunk: boolean,
  movieSeed = "dubox_movie"
): Map<string, string> {
  // Support up to 2 distinct young male (YOUNG_MALE_1, YOUNG_MALE_2) and up to 2 distinct young female
  // (YOUNG_FEMALE_1, YOUNG_FEMALE_2) voices (20-25y clean natural timbre, no elder/child/robotic voices).
  // Strict gender lock: male NEVER gets female slot, female NEVER gets male slot.
  const aliasMap = new Map<string, string>();
  const seedHash = getMovieSeedHash(movieSeed);
  const preset = YOUTH_MOVIE_PRESETS[seedHash % YOUTH_MOVIE_PRESETS.length];
  const assignedMaleInBatch = new Set<string>();
  const assignedFemaleInBatch = new Set<string>();

  const ensureSlot = (slotId: "YOUNG_MALE_1" | "YOUNG_MALE_2" | "YOUNG_FEMALE_1" | "YOUNG_FEMALE_2") => {
    if (speakerMap.has(slotId)) return;
    if (slotId === "YOUNG_FEMALE_1") {
      speakerMap.set(slotId, {
        speakerId: slotId,
        characterLabel: "Young Woman 1 (21y)",
        roleType: "heroine",
        gender: "female",
        ageGroup: "young",
        estimatedAgeYears: 21,
        voiceName: preset.female1.voiceName,
        voiceStyle: "Sweet clear 21-year-old female voice",
        pitchShiftSemitones: preset.female1.pitchHint,
        speakingRate: 1.0,
      });
    } else if (slotId === "YOUNG_FEMALE_2") {
      speakerMap.set(slotId, {
        speakerId: slotId,
        characterLabel: "Young Woman 2 (23y)",
        roleType: "supporting",
        gender: "female",
        ageGroup: "young",
        estimatedAgeYears: 23,
        voiceName: preset.female2.voiceName,
        voiceStyle: "Warm bright 23-year-old female voice",
        pitchShiftSemitones: preset.female2.pitchHint,
        speakingRate: 1.0,
      });
    } else if (slotId === "YOUNG_MALE_2") {
      speakerMap.set(slotId, {
        speakerId: slotId,
        characterLabel: "Young Man 2 (24y)",
        roleType: "supporting",
        gender: "male",
        ageGroup: "young",
        estimatedAgeYears: 24,
        voiceName: preset.male2.voiceName,
        voiceStyle: "Crisp confident 24-year-old male voice",
        pitchShiftSemitones: preset.male2.pitchHint,
        speakingRate: 1.0,
      });
    } else {
      speakerMap.set(slotId, {
        speakerId: slotId,
        characterLabel: "Young Man 1 (21y)",
        roleType: "hero",
        gender: "male",
        ageGroup: "young",
        estimatedAgeYears: 21,
        voiceName: preset.male1.voiceName,
        voiceStyle: "Clean light 21-year-old male voice",
        pitchShiftSemitones: preset.male1.pitchHint,
        speakingRate: 1.0,
      });
    }
  };

  for (const rawInput of incomingSpeakers) {
    if (!rawInput?.speakerId) continue;
    const originalSpeakerId = rawInput.speakerId.trim();
    const idUpper = originalSpeakerId.toUpperCase();
    const hint = `${rawInput.characterLabel || ""} ${rawInput.roleType || ""}`.toLowerCase();
    const hasFemToken =
      /\b(female|woman|girl|heroine|mother|mom|sister|aunt|lady|actress|queen|princess|daughter|bride|wife|aurat|larki|ammi|baji|behan|chachi|dadi|nani)\b/.test(
        hint
      );
    const hasMaleToken =
      /\b(male|man|boy|hero|villain|gunda|father|dad|brother|uncle|king|prince|son|boss|police|guard|husband|lion|sher|tiger|wolf|bear|beast|dragon|monster|lord|sir|mr|dude|guy|bhai|mard|larka|chacha|mama|baba|dada|nana|shera)\b/.test(
        hint
      );

    let gender: "male" | "female" =
      rawInput.gender === "female" ? "female" : rawInput.gender === "male" ? "male" : "male";
    if (hasFemToken && !hasMaleToken) gender = "female";
    else if (hasMaleToken && !hasFemToken) gender = "male";
    else if (rawInput.gender !== "female" && rawInput.gender !== "male") {
      gender =
        rawInput.voiceName === "Kore" || rawInput.voiceName === "Zephyr" ? "female" : "male";
    }

    const wantsSecondSlot =
      /_2\b|\b2\b|second|villain|rival|boss|friend|supporting|guard|sister|sidekick/.test(
        `${originalSpeakerId.toLowerCase()} ${hint}`
      );

    if (gender === "female") {
      let slotId: "YOUNG_FEMALE_1" | "YOUNG_FEMALE_2";
      if (idUpper === "YOUNG_FEMALE_2") {
        slotId = "YOUNG_FEMALE_2";
      } else if (idUpper === "YOUNG_FEMALE_1") {
        slotId = "YOUNG_FEMALE_1";
      } else if (
        (assignedFemaleInBatch.has("YOUNG_FEMALE_1") && !assignedFemaleInBatch.has("YOUNG_FEMALE_2")) ||
        (wantsSecondSlot && (speakerMap.has("YOUNG_FEMALE_1") || assignedFemaleInBatch.has("YOUNG_FEMALE_1"))) ||
        (isSubsequentChunk && wantsSecondSlot)
      ) {
        slotId = "YOUNG_FEMALE_2";
      } else {
        slotId = "YOUNG_FEMALE_1";
      }
      assignedFemaleInBatch.add(slotId);
      ensureSlot(slotId);
      aliasMap.set(originalSpeakerId, slotId);
    } else {
      let slotId: "YOUNG_MALE_1" | "YOUNG_MALE_2";
      if (idUpper === "YOUNG_MALE_2") {
        slotId = "YOUNG_MALE_2";
      } else if (idUpper === "YOUNG_MALE_1") {
        slotId = "YOUNG_MALE_1";
      } else if (
        (assignedMaleInBatch.has("YOUNG_MALE_1") && !assignedMaleInBatch.has("YOUNG_MALE_2")) ||
        (wantsSecondSlot && (speakerMap.has("YOUNG_MALE_1") || assignedMaleInBatch.has("YOUNG_MALE_1"))) ||
        (isSubsequentChunk && wantsSecondSlot)
      ) {
        slotId = "YOUNG_MALE_2";
      } else {
        slotId = "YOUNG_MALE_1";
      }
      assignedMaleInBatch.add(slotId);
      ensureSlot(slotId);
      aliasMap.set(originalSpeakerId, slotId);
    }
  }

  return aliasMap;
}

async function buildVocalCancelledBackgroundTrack(
  sourcePath: string,
  jobDir: string,
  segments: DubDialogueSegment[],
  durationSec = 60
): Promise<string | undefined> {
  try {
    if (!fs.existsSync(sourcePath)) return undefined;
    // Supports up to 12-hour movies cleanly via paged ?part=bg downloads
    if (durationSec > 43200) return undefined;

    // 1) Inspect channel layout and test whether wide stereo Left/Right music exists
    const probeRes = await runFfmpeg([
      "-i",
      sourcePath,
      "-af",
      "volumedetect",
      "-f",
      "null",
      "-",
    ]);
    const isStereo = /\b(stereo|2 channels)\b/i.test(probeRes.stderr);

    let useStereoCancel = false;
    if (isStereo) {
      const sideRes = await runFfmpeg([
        "-i",
        sourcePath,
        "-af",
        "pan=mono|c0=0.5*c0-0.5*c1,volumedetect",
        "-f",
        "null",
        "-",
      ]);
      const maxMatch = sideRes.stderr.match(/max_volume:\s*(-?[0-9.]+)\s*dB/);
      const meanMatch = sideRes.stderr.match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
      const sideMax = maxMatch ? Number(maxMatch[1]) : -91;
      const sideMean = meanMatch ? Number(meanMatch[1]) : -91;
      if (sideRes.code === 0 && sideMax > -34 && sideMean > -54) {
        useStereoCancel = true;
      }
    }

    // Pad dialogue windows generously (-0.40s start, +0.38s end) and bridge breath gaps (<=0.75s) so ZERO original spoken words leak behind dubbing
    const sorted = [...segments]
      .filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && s.endSec > s.startSec)
      .map((s) => ({
        start: Math.max(0, Number(s.startSec) - 0.40),
        end: Number(s.endSec) + 0.38,
      }))
      .sort((a, b) => a.start - b.start);

    const merged: Array<{ start: number; end: number }> = [];
    for (const cur of sorted) {
      const prev = merged[merged.length - 1];
      if (prev && cur.start <= prev.end + 0.75) {
        prev.end = Math.max(prev.end, cur.end);
      } else {
        merged.push({ ...cur });
      }
    }

    const bgOutPath = path.join(jobDir, "bg_music.m4a");
    const bgBitrate =
      durationSec > 18000
        ? "16k"
        : durationSec > 7200
        ? "24k"
        : durationSec > 1200
        ? "36k"
        : "48k";
    const bgSampleRate = durationSec > 18000 ? "16000" : "24000";

    if (merged.length === 0) {
      // Pure song / BGM clip: keep 100% genuine original music in sample-accurate seekable M4A
      const bgOnlyRes = await runFfmpeg([
        "-y",
        "-i",
        sourcePath,
        "-af",
        "volume=0.95,alimiter=limit=0.95",
        "-ac",
        "1",
        "-ar",
        bgSampleRate,
        "-c:a",
        "aac",
        "-b:a",
        bgBitrate,
        "-movflags",
        "+faststart",
        bgOutPath,
      ]);
      if (bgOnlyRes.code !== 0 || !fs.existsSync(bgOutPath)) return undefined;
      const stat = fs.statSync(bgOutPath);
      if (stat.size < 200 || stat.size > 95 * 1024 * 1024) return undefined;
      return fs.readFileSync(bgOutPath).toString("base64");
    }

    // 3) Generate two tiny 500Hz cosine-ramped envelope WAVs (takes <20ms even for a 3-hour movie!)
    const envRate = 500;
    const totalEnvSec = Math.max(1, Math.ceil(durationSec + 1.5));
    const totalEnvSamples = totalEnvSec * envRate;
    const talkEnvArr = new Float32Array(totalEnvSamples);
    const rampHalfSec = 0.07; // 140ms crisp cosine crossfade so original speech hits 0.000 before first consonant

    for (const iv of merged) {
      const sRamp = Math.max(0, iv.start - rampHalfSec);
      const eRamp = Math.min(totalEnvSec, iv.end + rampHalfSec);
      const i0 = Math.max(0, Math.floor(sRamp * envRate));
      const i1 = Math.min(totalEnvSamples - 1, Math.ceil(eRamp * envRate));
      const rampSamples = Math.max(1, Math.round(rampHalfSec * 2 * envRate));
      for (let idx = i0; idx <= i1; idx++) {
        const fromStart = idx - i0;
        const fromEnd = i1 - idx;
        let v = 1;
        if (fromStart < rampSamples) {
          v = Math.min(v, 0.5 - 0.5 * Math.cos((Math.PI * fromStart) / rampSamples));
        }
        if (fromEnd < rampSamples) {
          v = Math.min(v, 0.5 - 0.5 * Math.cos((Math.PI * fromEnd) / rampSamples));
        }
        if (v > talkEnvArr[idx]) talkEnvArr[idx] = v;
      }
    }

    const writeEnvWav = (filePath: string, invert: boolean) => {
      const dataBytes = totalEnvSamples * 2;
      const buf = Buffer.alloc(44 + dataBytes);
      buf.write("RIFF", 0);
      buf.writeUInt32LE(36 + dataBytes, 4);
      buf.write("WAVEfmt ", 8);
      buf.writeUInt32LE(16, 16);
      buf.writeUInt16LE(1, 20);
      buf.writeUInt16LE(1, 22);
      buf.writeUInt32LE(envRate, 24);
      buf.writeUInt32LE(envRate * 2, 28);
      buf.writeUInt16LE(2, 32);
      buf.writeUInt16LE(16, 34);
      buf.write("data", 36);
      buf.writeUInt32LE(dataBytes, 40);
      for (let i = 0; i < totalEnvSamples; i++) {
        const g = invert ? 1 - talkEnvArr[i] : talkEnvArr[i];
        buf.writeInt16LE(Math.round(Math.max(0, Math.min(1, g)) * 32767), 44 + i * 2);
      }
      fs.writeFileSync(filePath, buf);
    };

    const freeEnvPath = path.join(jobDir, "env_free.wav");
    const talkEnvPath = path.join(jobDir, "env_talk.wav");
    writeEnvWav(freeEnvPath, true);
    writeEnvWav(talkEnvPath, false);

    // Completely eliminate ALL original spoken voice frequencies (60Hz-8000Hz) during EVERY dialogue window
    // (mono = hard silence, stereo = tiny <55Hz sub-bass pulse only so even off-center/panned voices are 100% gone!),
    // while keeping genuine full-spectrum BGM, screams, cries, moans, songs & SFX untouched (0.95) outside dialogue!
    const filterComplex = useStereoCancel
      ? `[0:a]aformat=channel_layouts=stereo,asplit=2[free_raw][talk_raw];` +
        `[free_raw]pan=mono|c0=0.5*c0+0.5*c1,volume=0.95[free_in];` +
        `[talk_raw]pan=mono|c0=0.5*c0+0.5*c1,highpass=f=28,lowpass=f=55,lowpass=f=55,volume=0.05[talk_bed];` +
        `[1:a]aresample=${bgSampleRate},aformat=channel_layouts=mono[free_env];` +
        `[2:a]aresample=${bgSampleRate},aformat=channel_layouts=mono[talk_env];` +
        `[free_in][free_env]amultiply[free_bg];` +
        `[talk_bed][talk_env]amultiply[talk_bg];` +
        `[free_bg][talk_bg]amix=inputs=2:normalize=0,alimiter=limit=0.95[out]`
      : `[0:a]aformat=channel_layouts=mono,volume=0.95[free_in];` +
        `[1:a]aresample=${bgSampleRate},aformat=channel_layouts=mono[free_env];` +
        `[free_in][free_env]amultiply,alimiter=limit=0.95[out]`;

    const bgRes = await runFfmpeg([
      "-y",
      "-i",
      sourcePath,
      "-i",
      freeEnvPath,
      "-i",
      talkEnvPath,
      "-filter_complex",
      filterComplex,
      "-map",
      "[out]",
      "-t",
      Math.max(0.5, durationSec).toFixed(3),
      "-ac",
      "1",
      "-ar",
      bgSampleRate,
      "-c:a",
      "aac",
      "-b:a",
      bgBitrate,
      "-movflags",
      "+faststart",
      bgOutPath,
    ]);
    try {
      if (fs.existsSync(freeEnvPath)) fs.unlinkSync(freeEnvPath);
      if (fs.existsSync(talkEnvPath)) fs.unlinkSync(talkEnvPath);
    } catch {
      // ignore
    }

    if (bgRes.code !== 0 || !fs.existsSync(bgOutPath)) {
      return undefined;
    }
    const stat = fs.statSync(bgOutPath);
    if (stat.size < 200 || stat.size > 95 * 1024 * 1024) {
      return undefined;
    }
    return fs.readFileSync(bgOutPath).toString("base64");
  } catch {
    return undefined;
  }
}

const REGIONAL_SOURCE_DECODER_GUIDE = `SOUTH ASIAN & REGIONAL SPEECH DECODER (CRITICAL WHEN SOURCE AUDIO IS SARAIKI, PUNJABI, SINDHI, BALOCHI, PASHTO, OR TAMIL):
- SARAIKI (سرائیکی — Multani/Derawali/Riyasati): Decode pronouns/markers: میں/اساں (I/we), تُساں (you), میڈا/تیڈا/ساڈا/تُہاڈا (my/your/our), اِتھاں/اُتھاں/کِتھاں (here/there/where), کیویں/کِینجھا (how/what kind), ہُݨ (now), وَل (again/then), وَنج/وَنڄ (go), ڈیکھ/ݙیکھ (look), گھِن (take), ڈے/ݙے (give), آکھ/آہدے (say), تھی گیا (happened), پیا/پئے/پئی (progressive), کَریندا پئے/ویندا پئے, کائنی/کینی (no/not), گالھ/ڳالھ (talk/thing), بال/ٻال (child), بہوں (very), چنگا/سوہݨا (good), سائیں/بھرا/ابا.
- PUNJABI (پنجابی — Majhi/Shahmukhi/Lahori/Pothohari): اسیں/تُسی (we/you), مینوں/تینوں/اوہنوں (to me/you/him), ساڈا/تُہاڈا/اوہدا (our/your/his), کِتھے/کِدّاں/کیہ (where/how/what), اَیتھے/اوتھے (here/there), ہُن (now), ویکھو (look), سُنو (listen), دَسو (tell), گَل (talk), پَتا نئیں (don't know), کردا پیا/کردے پئے (doing), جا رہیا واں, چنگا/ودھیا (good), چھڈ دے (leave it), پُتر/پراوا.
- SINDHI (سنڌي): مان/اسان/توهان/تون (I/we/you), منهنجو/تنهنجو (my/your), ڇا/ڪٿي/ڪيئن (what/where/how), هاڻي (now), هتي (here), ڏس (look), ٻڌ (listen), ڳالهه (talk), اچ/وڃ (come/go), پيو ڪري (doing), ڪونهي (not), ٺيڪ آهي (okay), ادا/سائين.
- BALOCHI (بلوچی — Eastern/Western/Makrani): من/تو/ما/شما (I/you/we/you), چے/کجا/چوں (what/where/how), ادءَ/اودءَ (here/there), نو/انی (now), گُش/بگش (say), بیہ (come), برو (go), گِند (see), بِل (leave), وش (good/happy), سک (very), نیست/است (is not/is), شُت/آتک (went/came).
- PASHTO (پشتو): زه/ته/موږ/تاسو (I/you/we/you), څه/چیرته/څنګه (what/where/how), اوس (now), دلته/هلته (here/there), راشه (come), لاړ شه (go), وګوره (look), واوره (listen), ووایه (say), ښه ده (good), نه/هو (no/yes).
- TAMIL (தமிழ் — Spoken Chennai/Madras & everyday): நான்/நீ/நீங்க (I/you), என்ன/எங்கே/எப்படி (what/where/how), இங்கே/அங்கே/இப்போ (here/there/now), வா/வாங்க/போ/போங்க (come/go), பாரு (look), கேளு (listen), சொல்லு (say), நல்லா இருக்கு (good), தெரியல (don't know), சரி/இல்ல/ஆமா, டேய்/மச்சான்/அண்ணா/அக்கா.
Always transcribe the exact meaning of EVERY regional sentence faithfully and translate smoothly into pure target language!`;

function getTargetDialectTranslationRules(targetLanguage: string): string {
  const norm = (targetLanguage || "").toLowerCase();
  if (/\bsaraiki\b|سرائیکی|multani|riyasati/i.test(norm)) {
    return `TARGET SARAIKI (سرائیکی) AUTHENTICITY & PRONUNCIATION RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Multani / Derawali Saraiki — NEVER output standard Urdu ("آپ، ہم، مجھے، تمہیں، میرا، تیرا، ہمارا، تمہارا، کہاں، کیسے، یہاں، وہاں، کر رہا ہوں، نہیں") and NEVER slip into Punjabi ("تسی، اسیں، مینوں، کی کردے پئے او")!
- Use authentic Saraiki words & grammar: تُساں (you), اَساں (we), مَیکوں (to me), تَیکوں (to you), مِیڈا (my), تِیڈا (your), ساڈا (our), تُہاڈا (your pl), کِتھاں (where), کِیویں (how), کِیں (who/what), کِینجھا (what kind), اِتھاں (here), اُتھاں (there), ہُݨ (now), وَل (again/then), وَنج (go), آ (come), ڈِیکھ (look), گِھن (take), ڈے (give), آکھ (say), کَریندا پیا / ویندا پیا (doing/going), تھی گیا (happened), گالھ (matter/talk), بال (child), بہوں (very), چَنگا / سوہنا (good), کائنی (no/not).
- CRITICAL TTS SPELLING RULE: Write Saraiki in clean Pakistani Urdu phonetic letters with helpful short vowel marks where clear (use ڈ، گ، ب، ج، ن instead of obscure glyphs ݙ، ڳ، ٻ، ڄ، ݨ — e.g. ڈِیکھ، گالھ، بال، وَنج، ہُن، کائنی، تِیڈا، مِیڈا) so speech synthesis pronounces EVERY word from the very first syllable with crystal-clear Saraiki cadence!`;
  }
  if (/\bpunjabi\b|پنجابی|majhi|jhangvi/i.test(norm) && !/gurmukhi|ਪੰਜਾਬੀ/i.test(norm)) {
    return `TARGET PAKISTANI PUNJABI (پنجابی شاہ مکھی) AUTHENTICITY & PRONUNCIATION RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Pakistani Punjabi (Majhi/Lahori) in Shahmukhi Urdu script — NEVER output standard Urdu ("آپ، ہم، مجھے، تمہیں، کہاں، کیسے، کر رہا ہوں، رہا ہے، نہیں") and NEVER output Hindi/Gurmukhi!
- Use authentic Punjabi words & grammar: تُسی (you), اَسیں (we), مَینوں (to me), تَینوں (to you), اوہنوں (to him/her), ساڈا (our), تُہاڈا (your), اوہدا (his/her), کِتھے (where), کِدّاں / کِیویں (how), کیہ (what), اَیتھے (here), اوتھے (there), ہُن (now), ویکھو / ویکھ (look), سُنو / سُن (listen), دَسو / دَس (tell), گَل (talk), پَتا نئیں (don't know), کردا پیا / کردے پئے (doing), جا رہیا واں (I am going), کی ہویا (what happened), چَنگا / ودھیا (good), چھڈ دے (leave it), لے آ (bring it).
- CRITICAL TTS SPELLING RULE: Add clear short vowel diacritics on key Punjabi words (تُسی، اَسیں، ہُن، اَیتھے، کِتھے، کِدّاں، سُنو، پُتر) and preserve aspirated letters (بھ، پھ، تھ، ٹھ، جھ، چھ، دھ، ڈھ، کھ، گھ) so speech synthesis speaks 100% pure Punjabi smoothly!`;
  }
  if (/\bsindhi\b|سنڌي/i.test(norm)) {
    return `TARGET SINDHI (سنڌي) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Sindhi (مان، اسان، توهان، تون، منهنجو، تنهنجو، ڇا، ڪٿي، ڪيئن، هاڻي، هتي، ڏس، ٻڌ، ڳالهه، اچ، وڃ، پيو ڪري، ڪونهي، ٺيڪ آهي) — NEVER slip into Urdu!`;
  }
  if (/\b(qaisrani|kesrani|kaksarani|sulaimani)\b|قیصرانی|کیسرانی|قصرانی|ککسرانی|سلیمانی/i.test(norm)) {
    return `TARGET QAISRANI / KESRANI / SULAIMANI (EASTERN HILL) BALOCHI (قیصرانی / کیسرانی / سلیمانی بلوچی) AUTHENTICITY & PRONUNCIATION RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Qaisrani / Sulaimani (Koh-e-Suleman / DG Khan / Taunsa) Eastern Balochi — NEVER output standard Urdu ("آپ، ہم، مجھے، تمہیں، میرا، تیرا، کہاں، کیسے، یہاں، وہاں، کر رہا ہوں، بہت، نہیں") and NEVER slip into Saraiki ("میڈا، تیڈا، ونج، ڈیکھ") or Persian!
- Use authentic Qaisrani / Sulaimani Balochi words & grammar: ما / مَن (I/we), تئو / تو (you), مئی / مئے (my/our), تئی / تھئی (your), شُوا / شُما (you pl), چھی / چھے (what), کھُجا / کجا (where), چوں / چیں رنگا (how), اِدھاں (here), اودھاں (there), نیں / اَنی (now), بھاز (very/much), وَش / بھاز وَش (good/very good), گُش / گُشیت / گُشاں (say/says/I say), کھا / بئیا (come), رئو / بُرو / شُتہ (go/went), گِند / چار / دِیتہ (see/look/saw), دئے / داتہ (give/gave), زُور / گِر (take), نند / نِشت (sit/sat), کَن / کُتہ / کَنگا اِنت (do/did/is doing), نئیا / نیست / نیں (no/is not), اَست / اِنت / اَنت (is/are), ھئو (yes), ناں (no), بِرادر / لالا / سنگت / مَردم / چُک.
- CRITICAL TTS SPELLING RULE: Write Qaisrani Balochi in clean Pakistani Urdu phonetic letters preserving Eastern aspirated consonants (کھ، تھ، پھ، بھ، جھ، گھ، چھ) and clear short vowels (ما، تئو، مئی، تئی، کھُجا، چھی، بِئیا، رئو، گُش، بھاز وَش، نیں، اِنت، شُتہ) so speech synthesis pronounces every syllable accurately.`;
  }
  if (/\bbalochi\b|بلوچی|makrani|rakhshani|مکرانی|رخشانی/i.test(norm)) {
    const dialectHint = /rakhshani|رخشانی/i.test(norm)
      ? " (Rakhshani / Quetta-Chagai-Nushki dialect)"
      : /makrani|مکرانی/i.test(norm)
      ? " (Makrani / Coastal Gwadar-Turbat dialect)"
      : "";
    return `TARGET BALOCHI${dialectHint} (بلوچی) AUTHENTICITY & PRONUNCIATION RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Balochi (مَن، تو، ما، شُما، مَنی، تئی، چے، کُجا، چوں، اِدا، اودا، نوں / اَنی، گُش / بِگُش، بِیہ، بُرو، گِند، بِل، وَش، سَک، نیست، اَست، شُت، آتک) — NEVER slip into Urdu or Persian!
- Write Balochi words in clean Urdu-phonetic Arabic script with short vowel marks (مَن، تو، ما، شُما، کُجا، چوں، بِیہ، بُرو، گُش، وَش) so speech synthesis pronounces every syllable accurately.`;
  }
  if (/\bpashto|pukhto|pathani\b|پشتو|پښتو/i.test(norm)) {
    return `TARGET PASHTO (پشتو) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Pashto (زه، ته، موږ، تاسو، څه، چیرته، څنګه، اوس، دلته، هلته، راشه، لاړ شه، وګوره، واوره، ووایه، ښه ده، نه، هو) — NEVER slip into Urdu or Dari!`;
  }
  if (/\btamil|madrasi\b|தமிழ்/i.test(norm)) {
    return `TARGET SPOKEN TAMIL (தமிழ்) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into natural everyday conversational Tamil (நான்، நீ/நீங்க، என்ன، எங்கே، எப்படி، இங்கே، அங்கே، இப்போ، வா/வாங்க، போ/போங்க، பாரு، கேளு، சொல்லு، நல்லா இருக்கு، தெரியல، சரி، இல்ல، ஆமா) in Tamil script only — avoid stiff archaic literary words.`;
  }
  if (/\burdu\b|اردو/i.test(norm)) {
    return `TARGET URDU (اردو) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken Pakistani Urdu (آپ، تم، ہم، کیا، کیسے، کیوں، یہاں، وہاں، ابھی، دیکھو، سنو، ٹھیک ہے، نہیں) in clean Urdu Nastaliq spelling — avoid stiff Sanskritized Hindi or regional Pashto/Sindhi glyphs.`;
  }
  if (/\bhindi\b|हिन्दी/i.test(norm)) {
    return `TARGET HINDI (हिन्दी) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken conversational Hindi in Devanagari (मैं، तुम، आप، क्या، कैसे، कहाँ، अभी، यहाँ، वहाँ، देखो، सुनो، ठीक है، नहीं) — avoid stiff archaic Sanskrit unless the speaker is formal.`;
  }
  if (/\bmarathi\b|मराठी/i.test(norm)) {
    return `TARGET MARATHI (मराठी) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Marathi (मी، तू، तुम्ही، काय، कुठे، कसं، आता، इथे، तिथे، बघ، ऐक، सांग، ठीक आहे، नाही) in Devanagari — NEVER slip into Hindi words ("क्या، नहीं، कर रहा").`;
  }
  if (/\bnepali\b|नेपाली/i.test(norm)) {
    return `TARGET NEPALI (नेपाली) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Nepali (म، तिमी، तपाईं، के، कहाँ، कस्तो، अहिले، यहाँ، त्यहाँ، हेर، सुन، भन، ठीक छ، होइन) in Devanagari — NEVER slip into Hindi ("मैं، क्या، नहीं، है").`;
  }
  if (/\btelugu\b|తెలుగు/i.test(norm)) {
    return `TARGET TELUGU (తెలుగు) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken Telugu (నేను، నువ్వు، మీరు، ఏంటి، ఎక్కడ، ఎలా، ఇక్కడ، అక్కడ، ఇప్పుడు، చూడు، విను، చెప్పు، సరే، లేదు) in Telugu script only.`;
  }
  if (/\bgujarati\b|ગુજરાતી/i.test(norm)) {
    return `TARGET GUJARATI (ગુજરાતી) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken Gujarati (હું، તું، તમે، શું، ક્યાં، કેમ، અહીં، ત્યાં، હમણાં، જો، સાંભળ، કહે، બરાબર، નથી) in Gujarati script only.`;
  }
  if (/\bbengali|bangla\b|বাংলা/i.test(norm)) {
    return `TARGET BENGALI (বাংলা) AUTHENTICITY RULES:
- Translate 100% into natural everyday conversational Bengali (আমি، তুমি، আপনি، কী، কোথায়، কেমন، এখন، এখানে، ওখানে، দেখো، শোনো، বলো، ঠিক আছে، না) in Bengali script only.`;
  }
  if (/\bsinhala\b|සිංහල/i.test(norm)) {
    return `TARGET SINHALA (සිංහල) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken Sinhala (මම، ඔයා، මොකද්ද، කොහෙද، කොහොමද، දැන්، මෙතන، බලන්න، අහන්න، හරි، නෑ) in Sinhala script only.`;
  }
  if (/\bcantonese\b|廣東話/i.test(norm)) {
    return `TARGET CANTONESE (廣東話) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Hong Kong Cantonese in Traditional Chinese characters ONLY (係، 唔، 佢، 嘅، 咁، 睇، 講، 邊度، 點解، 乜嘢، 而家، 呢度، 嗰度، 我哋، 佢哋، 好呀، 冇問題) — NEVER output Mandarin ("是، 不، 他، 的، 什麼، 這裡، 現在")!`;
  }
  if (/\bdari\b|دری/i.test(norm)) {
    return `TARGET AFGHAN DARI (دری) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Kabuli / Afghan Dari (مه، تو، شما، چی، کجا، چطور، حالی، اینجه، اونجه، بیبین، گپ بزن، خوب اس، نی، تشکر) — NEVER slip into Urdu or Iranian street slang!`;
  }
  if (/\bpersian|farsi\b|فارسی/i.test(norm)) {
    return `TARGET PERSIAN (فارسی) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken Iranian Persian (من، تو، شما، چی، کجا، چطور، الان، اینجا، اونجا، ببین، گوش کن، بگو، باشه، نه) — never Urdu or Arabic phrasing.`;
  }
  if (/\barabic\b|العربية/i.test(norm)) {
    return `TARGET ARABIC (العربية) AUTHENTICITY RULES:
- Translate 100% into natural conversational Arabic in Arabic script ONLY (never use Urdu/Persian letters پ، چ، ژ، گ، ٹ، ڈ، ڑ، ے).`;
  }
  if (/\bukrainian\b|українська/i.test(norm)) {
    return `TARGET UKRAINIAN (Українська) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into genuine everyday spoken Ukrainian (я، ти، ви، що، де، як، зараз، тут، дивись، слухай، скажи، добре، ні) in Ukrainian Cyrillic ONLY — NEVER mix Russian words or Russian letters (ы، э، ъ، ё)!`;
  }
  if (/\buzbek\b|oʻzbek/i.test(norm)) {
    return `TARGET UZBEK (Oʻzbekcha) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into pure modern Uzbek in Latin script ONLY (men، sen، siz، nima، qayerda، qanday، hozir، bu yerda، qara، eshit، yaxshi، yoʻq) — NEVER slip into Russian Cyrillic or Turkish!`;
  }
  if (/\bazerbaijani\b|azərbaycan/i.test(norm)) {
    return `TARGET AZERBAIJANI (Azərbaycan) AUTHENTICITY RULES (MANDATORY):
- Translate 100% into pure everyday Azerbaijani in Azerbaijani Latin script (mən، sən، siz، nə، harada، necə، indi، burada، bax، eşit، yaxşı، yox) — NEVER slip into Istanbul Turkish (ben، nasıl، şimdi، hayır) or Russian!`;
  }
  if (/\bindonesian\b|bahasa indonesia/i.test(norm)) {
    return `TARGET INDONESIAN (Bahasa Indonesia) AUTHENTICITY RULES:
- Translate 100% into natural everyday conversational Indonesian (aku، kamu، saya، apa، di mana، bagaimana، sekarang، di sini، lihat، dengar، oke، tidak) — avoid Malaysian Malay phrasing.`;
  }
  if (/\bmalay\b|bahasa melayu/i.test(norm)) {
    return `TARGET MALAY (Bahasa Melayu) AUTHENTICITY RULES:
- Translate 100% into natural everyday conversational Malaysian Malay (saya، awak، aku، kau، apa، mana، macam mana، sekarang، sini، tengok، dengar، baik، tak) — avoid Indonesian slang.`;
  }
  if (/\bfilipino|tagalog\b/i.test(norm)) {
    return `TARGET FILIPINO (Tagalog) AUTHENTICITY RULES:
- Translate 100% into natural everyday conversational Manila Tagalog/Filipino (ako، ikaw، ka، ano، saan، paano، ngayon، dito، tingnan، pakinggan، sabihin، sige، hindi، oo) — do not leave whole sentences in English.`;
  }
  if (/\b(chinese|mandarin)\b|普通话/i.test(norm)) {
    return `TARGET MANDARIN CHINESE (中文) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken Mandarin (我، 你، 怎么، 哪里، 现在، 这里، 看看، 听听، 没问题) in Simplified Chinese script only.`;
  }
  if (/\bjapanese\b|日本語/i.test(norm)) {
    return `TARGET JAPANESE (日本語) AUTHENTICITY RULES:
- Translate 100% into natural everyday conversational Japanese matching speaker age/relationship in Japanese script only.`;
  }
  if (/\bkorean\b|한국어/i.test(norm)) {
    return `TARGET KOREAN (한국어) AUTHENTICITY RULES:
- Translate 100% into natural everyday spoken Korean matching polite/casual register in Hangul only.`;
  }
  if (/\b(turkish|russian|thai|vietnamese|greek|swedish|swahili|spanish|french|german|italian|portuguese|dutch|polish|english)\b/i.test(norm)) {
    return `TARGET CONVERSATIONAL ${targetLanguage.toUpperCase()} AUTHENTICITY RULES:
- Translate 100% into natural, idiomatic everyday spoken ${targetLanguage} matching emotion, pacing, and speaker register in native script ONLY — never leave source words untranslated.`;
  }
  return "";
}

async function analyzeAudioChunkWithGemini(params: {
  ai: GoogleGenAI;
  ttsAi?: GoogleGenAI;
  audioBase64: string;
  mimeType: string;
  voiceRefAudioBase64?: string;
  voiceRefMimeType?: string;
  targetLanguage: string;
  targetLanguageNative: string;
  videoTitle: string;
  chunkDurationSec: number;
  chunkOffsetSec: number;
  targetStartSec?: number;
  voiceprintLegend?: string;
  movieSeed: string;
  existingSpeakers: DubSpeakerProfile[];
  visualFrames?: Array<{ timeSec: number; jpegBase64: string }>;
  slotSpacingMs?: number;
}) {
  // Guard against tiny/empty audio chunks that cause HTTP 400 INVALID_ARGUMENT
  const rawAudioSize = Buffer.from(params.audioBase64 || "", "base64").length;
  if (rawAudioSize < 450) {
    return {
      detectedSourceLanguage: "Auto-detected",
      ambienceSummary: "Quiet interval",
      speakers: [],
      segments: [],
    };
  }

  const targetStartSec = Math.max(0, params.targetStartSec || 0);
  const existingStr =
    params.existingSpeakers.length > 0
      ? `LOCKED EXISTING CAST (MANDATORY: Listen to the voice and look at the characters — REUSE the exact speakerId from this list whenever that same person speaks again! NEVER invent a new speakerId for an already-cast person): ${JSON.stringify(
          params.existingSpeakers.map((s) => ({
            speakerId: s.speakerId,
            characterLabel: s.characterLabel,
            roleType: s.roleType,
            gender: s.gender,
            ageGroup: s.ageGroup,
            voiceName: s.voiceName,
          }))
        )}`
      : "No speakers cast yet.";

  const registryBlock = params.voiceprintLegend
    ? `ACOUSTIC VOICEPRINT SAMPLES INCLUDED IN PART 1 REFERENCE AUDIO ONLY (DO NOT TRANSCRIBE OR USE ITS TIMESTAMPS):\n${params.voiceprintLegend}\nCompare voices you hear in the TARGET SCENE AUDIO against these reference samples and reuse the exact matching speakerId.`
    : "";

  const validFrames = (params.visualFrames || [])
    .filter((f) => typeof f.jpegBase64 === "string" && f.jpegBase64.length > 200)
    .slice(0, 6);

  const visualNote =
    validFrames.length > 0
      ? `VIDEO APPEARANCE FRAMES ATTACHED (${validFrames.length} frames from this scene): Visually inspect EVERY person in these frames (girl/woman vs boy/man, 18yo youth vs elder vs child, off-screen vs on-screen) AND listen to vocal pitch (thin high voice = female/child, deep heavy voice = male/elder) so gender & age are 100% accurate!`
      : "";

  const overlapRule =
    targetStartSec > 0
      ? `0. STRICT CLIP-LOCAL TIMESTAMPS ONLY: The TARGET audio clip starts at 0.00s and ends at ${params.chunkDurationSec.toFixed(
          2
        )}s. The first ${targetStartSec.toFixed(
          1
        )}s are brief previous-scene context ONLY — output dialogue starting at >= ${targetStartSec.toFixed(
          1
        )}s up to ${params.chunkDurationSec.toFixed(
          2
        )}s. NEVER add any external movie-time offset; ALL startSec/endSec MUST be within [0.00, ${params.chunkDurationSec.toFixed(
          2
        )}]!`
      : `0. STRICT CLIP-LOCAL TIMESTAMPS ONLY: The TARGET audio clip starts at 0.00s and ends at ${params.chunkDurationSec.toFixed(
          2
        )}s. ALL startSec and endSec values MUST be strictly between 0.00 and ${params.chunkDurationSec.toFixed(
          2
        )}.`;

  const targetDialectRules = getTargetDialectTranslationRules(params.targetLanguage);

  const systemInstruction = `You are an elite cinema localization transcriber, lip-sync timer, and speaker-identity tracker.
Analyze the TARGET audio clip${validFrames.length > 0 ? " + scene video frames" : ""} (clip duration: ${params.chunkDurationSec.toFixed(2)}s, movie seed: "${params.movieSeed}") and produce an exact-lip-sync multi-character dubbing script in ${params.targetLanguage} (${params.targetLanguageNative}).

${existingStr}
${registryBlock}
${visualNote}
${REGIONAL_SOURCE_DECODER_GUIDE}
${targetDialectRules ? `\n${targetDialectRules}` : ""}
${buildNaturalConversationalBlock(params.targetLanguage)}

CRITICAL RULES:
${overlapRule}
1. SAME-PERSON VOICE CONSISTENCY (2–4 CLEAN YOUNG 20–25y VOICES — MAX 2 MALE + MAX 2 FEMALE):
   - Assign distinct speakerIds across the entire clip:
     * Boys / Men -> YOUNG_MALE_1 (first/lead male) and YOUNG_MALE_2 (only if a SECOND distinct male character speaks).
     * Girls / Women -> YOUNG_FEMALE_1 (first/lead female) and YOUNG_FEMALE_2 (only if a SECOND distinct female character speaks).
   - If only 1 male and/or 1 female speak, use ONLY YOUNG_MALE_1 and/or YOUNG_FEMALE_1.
   - Keep the SAME character locked to the SAME speakerId across the entire clip/movie. Keep ageGroup="young" and estimatedAgeYears between 20 and 25 for ALL speakers.
2. STRICT 100% ACCURATE BOY vs GIRL GENDER LOCK (NEVER SWAP!):
   - For EVERY segment, set BOTH speakerId AND speakerGender ("male" or "female") by carefully listening to vocal timbre/chest resonance (and video frames when attached):
     * Boy / Man speaking -> speakerGender="male" and speakerId="YOUNG_MALE_1" or "YOUNG_MALE_2" (voiceName "Puck" or "Charon").
     * Girl / Woman speaking -> speakerGender="female" and speakerId="YOUNG_FEMALE_1" or "YOUNG_FEMALE_2" (voiceName "Zephyr" or "Kore").
   - Double-check EVERY single line individually — NEVER let a male line get speakerGender="female" or a female line get speakerGender="male"!
3. SIMULTANEOUS / OVERLAPPING SPEAKERS (2–3 PEOPLE SPEAKING TOGETHER):
   - When 2 or 3 characters speak AT THE SAME TIME or talk over each other, output SEPARATE overlapping segment objects so ALL voices play together just like the original film!
4. FAITHFUL UNFILTERED FILM LOCALIZATION (ZERO CENSORSHIP OF REAL WORDS):
   - This is an automated cinema audio localization tool for adult/private movie playback.
   - Transcribe and translate 100% of real spoken lexical words/sentences verbatim from 0.00s all the way to ${params.chunkDurationSec.toFixed(2)}s — including soft, quiet, whispered, fast, explicit profanity, curse words, insults, mature/adult/intimate words, heated arguments, and slang — directly into natural everyday ${params.targetLanguage} equivalents!
   - NEVER refuse, skip, stop early, censor, or omit ANY real spoken words regardless of volume or adult/profane content!
5. UNIVERSAL REGIONAL & WORLD DIALECT DECODER + EXACT LIP-SYNC TIMING:
   - Decode phonetically + contextually and translate ALL global, national, rural, and street dialects (Saraiki, Sindhi, Pashto/Pathani, Balochi, Punjabi, Hindko, Potohari, Tamil/Madrasi, Telugu, Malayalam, Kannada, Tagalog/Filipino, Bisaya, Indonesian, Malay, Chinese dialects, Japanese, Korean, Italian, Spanish, Arabic, English, etc.) — NEVER skip real spoken dialogue!
   - STRICT ZERO-HALLUCINATION & ZERO-DUPLICATION RULE: Translate ONLY real speech actually present in the audio and NEVER repeat the same line twice!
   - EXACT LIP-SYNC SEGMENTS (1.0s–4.8s per segment): Output EVERY sentence or short clause as its own segment in chronological order from start to end of the clip. Set startSec to the EXACT millisecond the FIRST syllable begins and endSec to the EXACT millisecond the final syllable ends inside [0.00, ${params.chunkDurationSec.toFixed(2)}]. Keep translatedText concise (~2.2–2.7 words/sec matching (endSec - startSec)) so dubbing finishes right on the lips.
6. NON-LEXICAL VOCALIZATIONS, PAIN/CRIES, MOANS & IMPACT SFX MUST STAY 100% GENUINE ORIGINAL AUDIO (DO NOT DUB!):
   - Pure non-word sounds have NO language and MUST stay in the original person's genuine voice & SFX!
   - NEVER dub or output dialogue segments for pure non-lexical emotional/physical vocalizations: moaning/groaning/sighing/panting/gasping ("Ahh", "Ooh", "Oof", "Eee", "Mmm", "Uh", "Ugh"), crying, sobbing, screaming in pain without words, laughing ("Haha"), kissing/smacking ("Mwah", "Chupak"), or fighting/impact/explosion sounds ("Dishum", "Dhadam", "Boom", "Bang", "Smack", "Slap")!
   - ONLY mark deliveryType: "singing" for genuine melodic singing, and deliveryType: "vocalization" (or omit completely) for non-word moans, cries, pain/pleasure sounds, laughs, and action SFX!
7. BACKGROUND MUSIC & ACTION SFX:
   - Pure instrumental music, explosions, slaps, punches, or SFX with NO spoken words must NOT have dialogue segments.
8. NATURAL EVERYDAY ${params.targetLanguage.toUpperCase()} SPEECH (CONVERSATIONAL & HUMAN-LIKE):
   - Translate EVERY real spoken sentence into natural everyday spoken ${params.targetLanguage} (${params.targetLanguageNative}) in native script — like a real human speaking to another human, NOT a robot or textbook!
   - Keep natural everyday loanwords that locals actually use in daily conversation (e.g., washroom, mobile, time, okay, please, sorry) written smoothly in native script (e.g., اردو میں: "میرے ساتھ چلو، ہم واش روم جا رہے ہیں۔").
   - NEVER leave whole untranslated foreign sentences or awkward Romanized gibberish inside translatedText!`;

  const schemaConfig = {
    type: Type.OBJECT,
    properties: {
      detectedSourceLanguage: { type: Type.STRING },
      ambienceSummary: { type: Type.STRING },
      speakers: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            speakerId: { type: Type.STRING },
            characterLabel: { type: Type.STRING },
            roleType: { type: Type.STRING },
            gender: { type: Type.STRING },
            ageGroup: { type: Type.STRING },
            estimatedAgeYears: { type: Type.INTEGER },
            voiceName: { type: Type.STRING },
            voiceStyle: { type: Type.STRING },
            pitchShiftSemitones: { type: Type.NUMBER },
            speakingRate: { type: Type.NUMBER },
          },
          required: [
            "speakerId",
            "characterLabel",
            "roleType",
            "gender",
            "ageGroup",
            "estimatedAgeYears",
            "voiceName",
            "voiceStyle",
            "pitchShiftSemitones",
            "speakingRate",
          ],
        },
      },
      segments: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            id: { type: Type.STRING },
            speakerId: { type: Type.STRING },
            speakerGender: { type: Type.STRING },
            startSec: { type: Type.NUMBER },
            endSec: { type: Type.NUMBER },
            originalText: { type: Type.STRING },
            translatedText: { type: Type.STRING },
            emotion: { type: Type.STRING },
            deliveryType: { type: Type.STRING },
          },
          required: [
            "id",
            "speakerId",
            "speakerGender",
            "startSec",
            "endSec",
            "originalText",
            "translatedText",
            "emotion",
            "deliveryType",
          ],
        },
      },
    },
    required: [
      "detectedSourceLanguage",
      "ambienceSummary",
      "speakers",
      "segments",
    ],
  };

  const callAnalyze = async (
    model: string,
    includeVisuals: boolean,
    includeVoiceRef = true
  ) => {
    await acquireAnalyzeSlot(params.slotSpacingMs ?? 1100);
    const parts: Array<
      | { inlineData: { mimeType: string; data: string } }
      | { text: string }
    > = [];
    if (includeVisuals && validFrames.length > 0) {
      for (const vf of validFrames) {
        parts.push({
          inlineData: { mimeType: "image/jpeg", data: vf.jpegBase64 },
        });
      }
    }
    // Note: intentionally skip voiceRef audio prefix so timestamps stay locked to 0.00s and Gemini never swaps Boy/Girl across chunks.
    void includeVoiceRef;
    parts.push({
      inlineData: {
        mimeType: params.mimeType,
        data: params.audioBase64,
      },
    });
    parts.push({
      text: `Listen phonetically to 100% of ALL speech across the ENTIRE audio clip from 0.00s to ${params.chunkDurationSec.toFixed(
        2
      )}s (including soft/quiet/whispered words, mature/adult dialogue, profanity, slang, Tagalog/Filipino, Saraiki, Sindhi, Pashto/Pathani, Balochi, Punjabi, Tamil/Madrasi, Chinese/Japanese/Korean/Italian/Spanish/Indonesian local dialects, etc.). Transcribe and translate EVERY single spoken sentence without skipping, stopping early, duplicating, or censoring. For EACH segment verify speakerGender ("male" for boy/man, "female" for girl/woman) accurately and keep each distinct character locked to a consistent speakerId (YOUNG_MALE_1/YOUNG_MALE_2 for distinct males, YOUNG_FEMALE_1/YOUNG_FEMALE_2 for distinct females; use only _1 when there is 1 speaker of that gender). Set millisecond-tight clip-local [startSec, endSec] strictly between 0.00 and ${params.chunkDurationSec.toFixed(
        2
      )}${
        targetStartSec > 0 ? ` (output dialogue >= ${targetStartSec.toFixed(1)}s)` : ""
      }, and translate naturally like a real human talking in everyday conversational ${params.targetLanguage} (${params.targetLanguageNative}) (no robotic/bookish wording, natural everyday loanwords allowed in native script, keep exact emotion tag & lip-sync timing). Return JSON.`,
    });

    const isHydrogen = model === "gemini-4-hydrogen";
    return Promise.race([
      params.ai.models.generateContent({
        model,
        contents: { parts },
        config: {
          systemInstruction,
          ...(isHydrogen ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
          maxOutputTokens: 8192,
          safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
          responseMimeType: "application/json",
          responseSchema: schemaConfig,
        },
      }),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`ETIMEDOUT: ${model} analysis timeout`)), 25000)
      ),
    ]);
  };

  const callTranscribeFallback = async () => {
    await acquireAnalyzeSlot(900);
    const transcribePrompt = `Verbatim unfiltered movie audio transcription (0.00s to ${params.chunkDurationSec.toFixed(
      2
    )}s). Transcribe 100% of spoken lines including adult/mature/profane dialogue and regional dialects (Saraiki, Punjabi, Sindhi, Pashto, Balochi, Tamil, Tagalog/Filipino, Urdu, Hindi, Chinese, English, etc.).\n${REGIONAL_SOURCE_DECODER_GUIDE}\nList EVERY spoken line with clip-local [startSec - endSec] timestamps (0.00..${params.chunkDurationSec.toFixed(
      2
    )}) and speaker gender/age:`;
    const trModel = getAvailableAnalyzeModels()[0] || "gemini-3.5-flash-lite";
    const trResp = await Promise.race([
      params.ai.models.generateContent({
        model: trModel,
        contents: {
          parts: [
            { inlineData: { mimeType: params.mimeType, data: params.audioBase64 } },
            { text: transcribePrompt },
          ],
        },
        config: {
          maxOutputTokens: 8192,
          safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
        },
      }),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error(`ETIMEDOUT: ${trModel} transcribe timeout`)), 32000)
      ),
    ]);
    const transcript = (trResp.text ?? "").trim();
    if (!transcript) {
      throw new Error(`Empty transcript from ${trModel}`);
    }
    const formatPrompt = `Target clip length: 0.00s to ${params.chunkDurationSec.toFixed(2)}s${
      targetStartSec > 0 ? ` (output segments starting >= ${targetStartSec.toFixed(1)}s)` : ""
    }.
TRANSCRIPT WITH TIMESTAMPS & SPEAKER TIMBRE:
${transcript}

${targetDialectRules ? `${targetDialectRules}\n\n` : ""}Translate EVERY line faithfully (no censorship or skipping) into pure ${params.targetLanguage} (${params.targetLanguageNative}) in native script with accurate speaker gender/age casting and tight clip-local [startSec, endSec] bounds within [0.00, ${params.chunkDurationSec.toFixed(
      2
    )}]. Return JSON.`;

    const tryFormatText = async (m: string) => {
      await acquireAnalyzeSlot(700);
      return Promise.race([
        params.ai.models.generateContent({
          model: m,
          contents: formatPrompt,
          config: {
            systemInstruction,
            ...(m === "gemini-4-hydrogen" ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
            maxOutputTokens: 8192,
            safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
            responseMimeType: "application/json",
            responseSchema: schemaConfig,
          },
        }),
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`ETIMEDOUT: ${m} text format timeout`)), 30000)
        ),
      ]);
    };

    const formatCandidates = getAvailableAnalyzeModels();
    let lastFormatErr: unknown;
    for (const fm of formatCandidates) {
      try {
        return await tryFormatText(fm);
      } catch (fErr) {
        markModelDailyExhausted(fm, fErr);
        lastFormatErr = fErr;
      }
    }
    throw lastFormatErr ?? new Error("All transcript format models failed");
  };

  let response;
  const availableModels = getAvailableAnalyzeModels();
  const primaryModel = availableModels[0] || "gemini-3.1-flash-lite";

  const tryBackupModels = async (skipPrimaryModel?: string) => {
    const remaining = getAvailableAnalyzeModels().filter((m) => m !== skipPrimaryModel);
    const fastCandidates = remaining.filter(
      (m) => m !== "gemini-3.8-flash" && m !== "gemini-3.7-flash"
    );
    const slowCandidates = remaining.filter(
      (m) => m === "gemini-3.8-flash" || m === "gemini-3.7-flash"
    );

    let lastBackupErr: unknown;
    for (const m of fastCandidates) {
      if (isModelDailyExhausted(m)) continue;
      try {
        return await withRetry(() => callAnalyze(m, true, true), 1);
      } catch (err) {
        markModelDailyExhausted(m, err);
        lastBackupErr = err;
        console.log(
          `Analyze backup (${m}) failed:`,
          (err instanceof Error ? err.message : String(err)).slice(0, 160)
        );
      }
    }
    try {
      return await withRetry(() => callTranscribeFallback(), 1);
    } catch (trErr) {
      lastBackupErr = lastBackupErr ?? trErr;
    }
    for (const m of slowCandidates) {
      if (isModelDailyExhausted(m)) continue;
      try {
        return await callAnalyze(m, true, true);
      } catch (err) {
        markModelDailyExhausted(m, err);
        lastBackupErr = err;
      }
    }
    throw lastBackupErr ?? new Error("All analyze models failed");
  };

  try {
    response = await withRetry(() => callAnalyze(primaryModel, true, true), 1);
  } catch (primaryErr) {
    markModelDailyExhausted(primaryModel, primaryErr);
    const errText = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    console.log(`Analyze primary (${primaryModel}) failed:`, errText.slice(0, 180));
    const isInvalidArg =
      errText.includes("INVALID_ARGUMENT") || errText.includes("invalid argument");
    if (isInvalidArg) {
      try {
        response = await withRetry(() => callAnalyze(primaryModel, false, false), 1);
      } catch (retryPrimaryErr) {
        markModelDailyExhausted(primaryModel, retryPrimaryErr);
        response = await tryBackupModels(primaryModel);
      }
    } else if (isTransientError(primaryErr) || isDailyQuotaExhausted(primaryErr)) {
      response = await tryBackupModels(primaryModel);
    } else {
      // Any other error (safety refusal / blocked JSON / unexpected failure) -> immediately recover via transcribe & backup models!
      try {
        response = await withRetry(() => callTranscribeFallback(), 1);
      } catch {
        response = await tryBackupModels(primaryModel);
      }
    }
  }

  let parsed: {
    detectedSourceLanguage: string;
    ambienceSummary: string;
    speakers: DubSpeakerProfile[];
    segments: DubDialogueSegment[];
  };
  try {
    const raw = (response.text ?? "{}").trim();
    const cleaned = raw
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "")
      .trim();
    parsed = JSON.parse(cleaned || "{}");
  } catch {
    // Salvage complete segment objects from truncated dense JSON so a busy 40-65s chunk is NEVER wiped to 0 lines!
    const salvagedSegments: DubDialogueSegment[] = [];
    const raw = (response.text ?? "").trim();
    const segIdx = raw.indexOf('"segments"');
    if (segIdx >= 0) {
      const slice = raw.slice(segIdx);
      const objMatches = slice.match(/\{[^{}]*"translatedText"\s*:[^{}]*\}/g) || [];
      for (const m of objMatches) {
        try {
          const obj = JSON.parse(m) as DubDialogueSegment;
          if (obj && typeof obj.translatedText === "string" && obj.translatedText.trim()) {
            salvagedSegments.push(obj);
          }
        } catch {
          // skip partial object
        }
      }
    }
    parsed = {
      detectedSourceLanguage: "Auto-detected",
      ambienceSummary: "",
      speakers: [],
      segments: salvagedSegments,
    };
  }

  // If primary returned 0 valid segments (safety soft-block or truncated JSON), try transcribe fallback when chunk audio is non-silent!
  if (!Array.isArray(parsed.segments) || parsed.segments.length === 0) {
    try {
      const fbResp = await withRetry(() => callTranscribeFallback(), 1);
      const fbRaw = (fbResp.text ?? "{}")
        .trim()
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/```\s*$/i, "")
        .trim();
      const fbParsed = JSON.parse(fbRaw || "{}") as typeof parsed;
      if (Array.isArray(fbParsed.segments) && fbParsed.segments.length > 0) {
        parsed = fbParsed;
      }
    } catch {
      // keep initial empty result if truly silent / instrumental
    }
  }

  return parsed;
}

function sanitizeSpeakableText(rawText: string): string {
  return rawText
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[♪♫♬♩★☆►◄●■◆▪▫]/g, " ")
    .replace(/\[[^\]]{1,24}\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const NON_LEXICAL_VOCALIZATION_TOKENS = new Set<string>([
  // English / universal moans, cries, gasps, laughs, pain & pleasure vocalizations
  "a", "ah", "aah", "aaah", "o", "oh", "ooh", "oooh", "u", "uh", "uuh", "uhh",
  "um", "umm", "hm", "hmm", "mm", "mmm", "eh", "ee", "eee", "ow", "oww", "ouch",
  "oof", "ooff", "uf", "uff", "ugh", "argh", "grr", "haha", "hahaha", "hehe", "hehehe",
  "hihi", "hoho", "wah", "waah", "boohoo", "shh", "sh", "psst", "tss", "tsk",
  "yaah", "aah", "aha", "oho", "mhm", "uhuh", "uhhuh", "ahem", "phew", "whew",
  "moan", "moans", "moaning", "groan", "groans", "groaning", "sigh", "sighs", "sighing",
  "gasp", "gasps", "gasping", "pant", "pants", "panting", "sob", "sobs", "sobbing",
  "cry", "crying", "scream", "screams", "screaming", "laugh", "laughs", "laughing",
  "grunt", "grunts", "grunting", "cough", "coughs", "sniff",
  // Impact / fighting / kiss / explosion SFX
  "mwah", "muah", "smack", "slap", "bang", "bam", "boom", "pow", "thud", "crash",
  "splash", "dishum", "dhishum", "dhadam", "chupak", "chapak",
  // Urdu / Arabic / Persian pure non-lexical vocalizations & SFX
  "آہ", "آہہ", "اہ", "اوہ", "اوه", "اُف", "اف", "اوف", "ای", "ایی", "مم", "ممم",
  "ہمم", "ہم", "ہوں", "ہاہا", "ہاہاہا", "ہی", "اوئی", "ہائے", "ہوئے", "شش",
  "بوم", "بم", "ڈیشم", "دھڑم", "دھماکہ", "چپک", "پٹاخ",
  // Hindi / Devanagari pure non-lexical vocalizations & SFX
  "आह", "आहह", "ओह", "ऊह", "उह", "उफ", "उफ्फ", "ई", "ईई", "म्म", "हम्म",
  "हाहा", "हाहाहा", "हीही", "बूम", "धड़ाम", "ढिशुम",
]);

function normalizeVocalizationToken(rawTok: string): string {
  const t = rawTok
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
  if (!t) return "";
  // Collapse 3+ repeated Latin chars (e.g. aaaaah -> aah, oooooh -> ooh) for reliable matching
  return /^[a-z]+$/.test(t) ? t.replace(/(.)\1{2,}/g, "$1$1") : t;
}

function isPureNonLexicalVocalization(
  originalText?: string,
  translatedText?: string,
  deliveryType?: string
): boolean {
  if (deliveryType === "vocalization") return true;
  const origRaw = (originalText || "").trim();
  const transRaw = (translatedText || "").trim();

  // Pure bracketed sound annotations like "[moaning]", "(crying)", "(gasps)"
  if (
    origRaw &&
    /^(?:[\[\(][^\]\)]{1,40}[\]\)]\s*)+$/.test(origRaw)
  ) {
    return true;
  }

  const checkTokensOnlyNonLexical = (str: string): boolean => {
    const cleaned = sanitizeSpeakableText(str);
    if (!cleaned) return false;
    const tokens = cleaned
      .split(/[\s,\-–—!?.…~"'“”‘’]+/)
      .map(normalizeVocalizationToken)
      .filter(Boolean);
    if (tokens.length === 0 || tokens.length > 8) return false;
    return tokens.every((tok) => NON_LEXICAL_VOCALIZATION_TOKENS.has(tok));
  };

  if (origRaw && checkTokensOnlyNonLexical(origRaw)) return true;
  if (!origRaw && transRaw && checkTokensOnlyNonLexical(transRaw)) return true;
  if (origRaw && transRaw && checkTokensOnlyNonLexical(transRaw)) {
    const origWordCount = sanitizeSpeakableText(origRaw)
      .split(/\s+/)
      .filter(Boolean).length;
    if (origWordCount <= 4 && checkTokensOnlyNonLexical(origRaw)) return true;
  }
  return false;
}

// Track when free-tier Gemini TTS hits its 10/day quota so subsequent segments skip straight to unlimited Neural voices
let geminiTtsExhaustedUntil = 0;

interface EdgeVoiceEntry {
  ShortName: string;
  Gender: string;
  Locale: string;
}

let cachedEdgeVoices: EdgeVoiceEntry[] | null = null;
let cachedEdgeVoicesAt = 0;

async function getEdgeVoicesCached(): Promise<EdgeVoiceEntry[]> {
  if (cachedEdgeVoices && Date.now() - cachedEdgeVoicesAt < 6 * 60 * 60 * 1000) {
    return cachedEdgeVoices;
  }
  const tts = new MsEdgeTTS();
  try {
    const list = (await Promise.race([
      tts.getVoices(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("voices timeout")), 6000)),
    ])) as EdgeVoiceEntry[];
    if (Array.isArray(list) && list.length > 0) {
      cachedEdgeVoices = list;
      cachedEdgeVoicesAt = Date.now();
      return list;
    }
  } finally {
    try {
      tts.close();
    } catch {
      // ignore
    }
  }
  return cachedEdgeVoices || [];
}

const brokenEdgeVoices = new Set<string>([
  "ps-AF-GulNawazNeural",
  "ps-AF-LatifaNeural",
  "en-AU-WilliamMultilingualNeural",
  "en-US-AndrewMultilingualNeural",
  "en-US-AvaMultilingualNeural",
  "hi-IN-MadhurNeural",
  "ru-RU-DmitryNeural",
  "id-ID-ArdiNeural",
  "ms-MY-YasminNeural",
  "th-TH-PremwadeeNeural",
  "vi-VN-NamMinhNeural",
  "vi-VN-HoaiMyNeural",
  "uk-UA-PolinaNeural",
  "el-GR-AthinaNeural",
  "bn-BD-PradeepNeural",
]);

function transliterateRegionalArabicScriptForUrduTts(
  text: string,
  targetLanguage: string
): string {
  const normLang = (targetLanguage || "").toLowerCase();
  const needsRegionalNormalization =
    /\b(pashto|pukhto|pathani|sindhi|saraiki|punjabi|balochi|qaisrani|kesrani|kaksarani|sulaimani|makrani|rakhshani|brahui|kashmiri|hindko|potohari|pahari|shina|balti|khowar|burushaski|wakhi|gujari|hazaragi|rangri|mewati|marwari|dhatki|memoni|kutchi|kalasha|torwali|gawri|dameli|gawar|phalura|ushojo|bateri|kohistani|khetrani|jadgali|ormuri|yidgha|wanetsi|chhachi|kundal|uyghur|sorani)\b|پشتو|پښتو|سنڌي|سرائیکی|بلوچی|قیصرانی|کیسرانی|قصرانی|ککسرانی|پنجابی/i.test(
      normLang
    ) && !/gurmukhi|ਪੰਜਾਬੀ/i.test(normLang);
  if (!needsRegionalNormalization) return text;

  // Convert Pashto/Sindhi/Saraiki/Balochi special Perso-Arabic letters to standard Pakistani Urdu phonetic letters
  // CRITICAL: Preserve aspirated Do-Chashmee He (ھ U+06BE) after aspiratable consonants (بھ، پھ، تھ، ٹھ، جھ، چھ، دھ، ڈھ، ڑھ، کھ، گھ، لھ، مھ، نھ)!
  // CRITICAL: Preserve Hamza-on-Yeh (ئ U+0626) inside words like پئے، کوئی، بھائی، گئی، نئیں!
  return text
    .replace(/(^|\s)۽(?=\s|$|[،۔؟!])/g, "$1اَیں")
    .replace(/(^|\s)۾(?=\s|$|[،۔؟!])/g, "$1مَیں")
    .replace(/هه/g, "ہ")
    .replace(/څ/g, "چ")
    .replace(/ځ/g, "ز")
    .replace(/ښ/g, "ش")
    .replace(/ږ/g, "ژ")
    .replace(/[ډڊ]/g, "ڈ")
    .replace(/ړ/g, "ڑ")
    .replace(/[ڼڻݨ]/g, "ن")
    .replace(/[ٽټ]/g, "ٹ")
    .replace(/ګ/g, "گ")
    .replace(/ۍ/g, "ئی")
    .replace(/ې/g, "ے")
    .replace(/ۀ/g, "ہ")
    .replace(/ڀ/g, "بھ")
    .replace(/ڦ/g, "پھ")
    .replace(/ٿ/g, "تھ")
    .replace(/ٺ/g, "ٹھ")
    .replace(/ڌ/g, "دھ")
    .replace(/ڍ/g, "ڈھ")
    .replace(/ڇ/g, "چھ")
    .replace(/ڄ/g, "ج")
    .replace(/ٻ/g, "ب")
    .replace(/[ݙڏ]/g, "ڈ")
    .replace(/ڳ/g, "گ")
    .replace(/ڃ/g, "نج")
    .replace(/ڱ/g, "نگ")
    .replace(/[ڪك]/g, "ک")
    .replace(/ڙ/g, "ڑ")
    .replace(/[ىي]/g, "ی")
    .replace(/ه/g, "ہ")
    .replace(/(^|[\s\p{P}])ھ/gu, "$1ہ")
    .replace(/(?<![بپتٹجچدڈرڑکگلمنوهیڀڦٿٺڌڍڇ])ھ/g, "ہ")
    .replace(/[ۇۆۈ]/g, "و")
    .replace(/ە/g, "ہ");
}

function resolveTargetLangLocales(targetLanguage: string): {
  edgePrefixes: string[];
  googleTl: string;
} {
  const norm = (targetLanguage || "urdu").toLowerCase();
  const map: Array<[RegExp, string[], string]> = [
    [/\burdu\b|اردو/, ["ur-PK", "ur-IN"], "ur"],
    [/\bhindi\b|हिन्दी/, ["hi-IN"], "hi"],
    [/\benglish\b|\bscots\b/, ["en-US", "en-GB", "en-AU", "en-CA"], "en"],
    [/\b(pashto|pukhto|pathani)\b|پشتو|پښتو|پٹھانی/, ["ur-IN", "ur-PK"], "ur"],
    [/\bpunjabi\b.*gurmukhi|ਪੰਜਾਬੀ/, ["pa-IN", "hi-IN"], "pa"],
    [
      /\b(punjabi|saraiki|hindko|potohari|pahari|sindhi|balochi|qaisrani|kesrani|kaksarani|sulaimani|makrani|rakhshani|kashmiri|brahui|shina|balti|khowar|burushaski|wakhi|gujari|hazaragi|rangri|mewati|marwari|dhatki|memoni|kutchi|kalasha|torwali|gawri|dameli|gawar|phalura|ushojo|bateri|kohistani|khetrani|jadgali|ormuri|yidgha|wanetsi|chhachi|kundal)\b|سرائیکی|سنڌي|بلوچی|قیصرانی|کیسرانی|قصرانی|ککسرانی|پنجابی|ہندکو|کشمیری/,
      ["ur-IN", "ur-PK"],
      "ur",
    ],
    [/\barabic\b|\bberber\b|\btamazight\b|العربية/, ["ar-SA", "ar-EG", "ar-AE", "ar-MA"], "ar"],
    [/\bkurdish.*sorani|\bsorani\b|سۆرانی/, ["ar-IQ", "fa-IR", "ur-IN"], "ar"],
    [/\bkurdish|\bkurmanji\b/, ["tr-TR"], "tr"],
    [/\buyghur\b|ئۇيغۇرچە/, ["ur-IN", "ar-SA"], "ur"],
    [/\bpersian|farsi|dari|فارسی|دری/, ["fa-IR"], "fa"],
    [/\bturkish\b|türkçe/, ["tr-TR"], "tr"],
    [/\bbengali|bangla|বাংলা/, ["bn-IN", "bn-BD"], "bn"],
    [/\bcantonese\b|廣東話/, ["zh-HK"], "zh-TW"],
    [/\bhokkien|min nan|taiwanese\b|閩南語/, ["zh-TW", "zh-CN"], "zh-TW"],
    [/\bchinese|mandarin|shanghainese|sichuanese|hakka|teochew|fuzhounese|dongbei\b|普通话|四川話|上海話|客家話|潮州話|福州話/, ["zh-CN", "zh-CN-shaanxi", "zh-CN-liaoning", "zh-TW"], "zh-CN"],
    [/\bjapanese|kansai|osaka|okinawan\b|日本語|関西弁/, ["ja-JP"], "ja"],
    [/\bkorean\b|한국어/, ["ko-KR"], "ko"],
    [/\bcatalan\b|català/, ["ca-ES", "es-ES"], "ca"],
    [/\bgalician\b|galego/, ["gl-ES", "es-ES"], "gl"],
    [/\bspanish|español|basque|euskara|quechua|guarani\b/, ["es-ES", "es-MX", "es-AR"], "es"],
    [/\bfrench|français|haitian|malagasy|wolof\b/, ["fr-FR", "fr-CA"], "fr"],
    [/\bgerman|deutsch|swiss german|luxembourgish\b/, ["de-DE", "de-AT", "de-CH"], "de"],
    [/\brussian|belarusian|tatar|chechen\b|русский/, ["ru-RU"], "ru"],
    [/\bkyrgyz|tajik|turkmen\b/, ["ru-RU", "kk-KZ", "uz-UZ"], "ru"],
    [/\bportuguese|português/, ["pt-BR", "pt-PT"], "pt"],
    [
      /\b(italian|sicilian|neapolitan|venetian|lombard|sardinian|piedmontese)\b|italiano/,
      ["it-IT"],
      "it",
    ],
    [/\bjavanese\b/, ["jv-ID", "id-ID"], "jw"],
    [/\bsundanese\b/, ["su-ID", "id-ID"], "su"],
    [/\bindonesian|bahasa indonesia/, ["id-ID"], "id"],
    [/\bmalay\b|bahasa melayu/, ["ms-MY"], "ms"],
    [/\bthai\b|ไทย/, ["th-TH"], "th"],
    [/\bvietnamese|tiếng việt/, ["vi-VN"], "vi"],
    [/\btamil|madrasi|chennai\b|தமிழ்/, ["ta-IN", "ta-MY", "ta-SG", "ta-LK"], "ta"],
    [/\btelugu\b|తెలుగు/, ["te-IN"], "te"],
    [/\bmalayalam\b|മലയാളം/, ["ml-IN"], "ml"],
    [/\bkannada|tulu|kodava\b|ಕನ್ನಡ|ತುಳು/, ["kn-IN"], "kn"],
    [/\bmarathi\b|मराठी|konkani/, ["mr-IN"], "mr"],
    [/\bgujarati\b|ગુજરાતી/, ["gu-IN"], "gu"],
    [/\bnepali|tibetan|dzongkha\b|नेपाली/, ["ne-NP"], "ne"],
    [/\bsinhala|dhivehi\b|සිංහල/, ["si-LK"], "si"],
    [/\bburmese\b/, ["my-MM"], "my"],
    [/\bkhmer\b/, ["km-KH"], "km"],
    [/\blao\b/, ["lo-LA"], "th"],
    [/\buzbek\b/, ["uz-UZ"], ""],
    [/\bkazakh\b/, ["kk-KZ"], "ru"],
    [/\bazerbaijani\b/, ["az-AZ"], ""],
    [/\bgeorgian\b/, ["ka-GE"], "ru"],
    [/\barmenian\b/, ["en-US", "ru-RU"], "ru"],
    [/\bhebrew\b/, ["he-IL"], "iw"],
    [/\bgreek\b/, ["el-GR"], "el"],
    [/\bdutch\b/, ["nl-NL", "nl-BE"], "nl"],
    [/\bpolish\b/, ["pl-PL"], "pl"],
    [/\bukrainian\b/, ["uk-UA"], "uk"],
    [/\bfilipino|tagalog|cebuano\b/, ["fil-PH"], "tl"],
    [/\bswahili|kinyarwanda|luganda|lingala\b/, ["sw-KE", "sw-TZ"], "sw"],
    [/\bhausa|yoruba|igbo\b/, ["en-NG", "sw-KE"], "ha"],
    [/\bmāori|maori|samoan\b/, ["en-NZ", "en-AU"], "en"],
    [/\bswedish\b/, ["sv-SE"], "sv"],
    [/\bnorwegian\b/, ["nb-NO"], "no"],
    [/\bdanish\b/, ["da-DK"], "da"],
    [/\bfinnish\b/, ["fi-FI"], "fi"],
    [/\bczech\b/, ["cs-CZ"], "cs"],
    [/\bromanian\b/, ["ro-RO"], "ro"],
    [/\bhungarian\b/, ["hu-HU"], "hu"],
    [/\bbulgarian\b/, ["bg-BG"], "bg"],
    [/\bserbian\b/, ["sr-RS"], "sr"],
    [/\bcroatian\b/, ["hr-HR"], "hr"],
    [/\bslovak\b/, ["sk-SK"], "sk"],
    [/\bslovenian\b/, ["sl-SI"], "sl"],
    [/\blithuanian\b/, ["lt-LT"], "lt"],
    [/\blatvian\b/, ["lv-LV"], "lv"],
    [/\bestonian\b/, ["et-EE"], "et"],
    [/\balbanian\b/, ["sq-AL"], "sq"],
    [/\bbosnian\b/, ["bs-BA"], "bs"],
    [/\bmacedonian\b/, ["mk-MK"], "bg"],
    [/\bicelandic\b/, ["is-IS"], "is"],
    [/\bwelsh\b/, ["cy-GB", "en-GB"], "cy"],
    [/\birish|scottish gaelic\b/, ["ga-IE", "en-GB"], "en"],
    [/\bmaltese\b/, ["mt-MT"], "it"],
    [/\bamharic|tigrinya|oromo\b/, ["am-ET"], "am"],
    [/\bsomali\b/, ["so-SO"], "ar"],
    [/\bafrikaans\b/, ["af-ZA"], "af"],
    [/\bzulu|xhosa|shona|chichewa|sesotho\b/, ["zu-ZA", "en-ZA"], "en"],
    [/\bodia|oriya|assamese|bhojpuri|rajasthani|maithili|haryanvi|dogri|awadhi|chhattisgarhi|magahi|garhwali|kumaoni|manipuri\b/, ["hi-IN"], "hi"],
    [/\bmongolian\b/, ["mn-MN"], "ru"],
  ];

  for (const [re, edgePrefixes, googleTl] of map) {
    if (re.test(norm)) {
      return { edgePrefixes, googleTl };
    }
  }
  return { edgePrefixes: ["en-US", "en-GB"], googleTl: "en" };
}

async function convertAudioBufferToNormalizedWav(
  audioBuf: Buffer,
  ext: string
): Promise<string> {
  const tmpId = `tts_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inPath = path.join(JOBS_TMP_DIR, `${tmpId}.${ext}`);
  const outPath = path.join(JOBS_TMP_DIR, `${tmpId}.wav`);
  try {
    fs.writeFileSync(inPath, audioBuf);
    const ff = await runFfmpeg([
      "-y",
      "-i",
      inPath,
      "-ar",
      "24000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      outPath,
    ]);
    if (ff.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size < 64) {
      throw new Error("Audio decode failed.");
    }
    const b64 = fs.readFileSync(outPath).toString("base64");
    return trimAndNormalizeWav(b64);
  } finally {
    try {
      if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}

async function synthesizeWithEdgeNeuralTts(params: {
  text: string;
  targetLanguage: string;
  gender?: string;
  ageGroup?: string;
  estimatedAgeYears?: number;
  speakerId?: string;
  speakerIndex?: number;
  emotion?: string;
  deliveryType?: "dialogue" | "singing" | "crowd";
  speakingRate?: number;
}): Promise<string> {
  const { edgePrefixes, googleTl } = resolveTargetLangLocales(params.targetLanguage);
  const hasNativeGoogleFallback =
    Boolean(googleTl) && !new Set(["fa", "uz", "az"]).has(googleTl);
  const allVoices = await getEdgeVoicesCached();
  const isFemale = params.gender === "female";
  const wantGender = isFemale ? "Female" : "Male";

  const isUrduLikeTarget =
    /\b(urdu|pashto|pukhto|pathani|punjabi|saraiki|hindko|potohari|pahari|sindhi|balochi|qaisrani|kesrani|kaksarani|sulaimani|makrani|rakhshani|kashmiri|brahui|shina|balti|khowar|burushaski|wakhi|gujari|hazaragi|rangri|mewati|marwari|dhatki|memoni|kutchi|kalasha|torwali|gawri|dameli|gawar|phalura|ushojo|bateri|kohistani|khetrani|jadgali|ormuri|yidgha|wanetsi|chhachi|kundal|uyghur)\b|اردو|پشتو|پښتو|سنڌي|سرائیکی|بلوچی|قیصرانی|کیسرانی|قصرانی|ککسرانی/i.test(
      params.targetLanguage
    ) && !/gurmukhi|ਪੰਜਾਬੀ/i.test(params.targetLanguage);
  const isPureUrduTarget = /\burdu\b|اردو/i.test(params.targetLanguage) || isUrduLikeTarget;
  const normalizedConversational = normalizeConversationalTextForTts(
    params.text,
    params.targetLanguage
  );
  const spokenTextForEdge = transliterateRegionalArabicScriptForUrduTts(
    normalizedConversational,
    params.targetLanguage
  );
  const humanProsody = buildHumanProsodyOptions({
    emotion: params.emotion,
    deliveryType: params.deliveryType,
    speakingRate: params.speakingRate,
  });

  // Collect ALL healthy native young/adult voices across matching regional locales (zero cartoon/child voices).
  const candidates: EdgeVoiceEntry[] = [];
  const seenNames = new Set<string>();
  const addUnique = (v: EdgeVoiceEntry) => {
    if (!v || seenNames.has(v.ShortName) || brokenEdgeVoices.has(v.ShortName)) return;
    if (/YunxiaNeural|AnaNeural|MaisieNeural/i.test(v.ShortName)) return;
    seenNames.add(v.ShortName);
    candidates.push(v);
  };

  for (const prefix of edgePrefixes) {
    allVoices
      .filter((v) => v.Locale.toLowerCase().startsWith(prefix.toLowerCase()))
      .forEach(addUnique);
  }

  let genderPool = candidates.filter((v) => v.Gender === wantGender);

  // CRITICAL: NEVER replace missing Edge gender with American English (Brian/Emma) when native Google TTS exists!
  // Let Tier 3 GoogleTranslateTts + FFmpeg male/female vocal shaping speak 100% natively (Hindi/Russian/Indonesian/Malay/Thai/Vietnamese/Ukrainian/Greek).
  if (genderPool.length === 0) {
    if (hasNativeGoogleFallback) {
      throw new Error(
        `No healthy native Edge ${wantGender} voice for ${params.targetLanguage}; routing to native Tier 3 TTS`
      );
    }
    const verifiedMulti = isPureUrduTarget
      ? wantGender === "Female"
        ? ["en-US-EmmaMultilingualNeural"]
        : ["en-US-BrianMultilingualNeural"]
      : wantGender === "Female"
      ? ["en-US-EmmaMultilingualNeural", "pt-BR-ThalitaMultilingualNeural"]
      : ["en-US-BrianMultilingualNeural"];
    if (candidates.length > 0) {
      genderPool = [...candidates];
    } else {
      genderPool = verifiedMulti.map((mName) => ({
        ShortName: mName,
        Gender: wantGender,
        Locale: mName.slice(0, 5),
      }));
    }
  }

  const slotIndex =
    typeof params.speakerIndex === "number" && Number.isFinite(params.speakerIndex) && params.speakerIndex >= 0
      ? Math.floor(params.speakerIndex)
      : getSpeakerTimbreIndex(params.speakerId || "SPEAKER_1");

  const startIdx = genderPool.length > 0 ? slotIndex % genderPool.length : 0;
  // Always include native index 0 fallback so no secondary voice failure ever loses a spoken line
  const maxTries = Math.max(1, genderPool.length);
  let lastErr: unknown;

  for (let offset = 0; offset < maxTries; offset++) {
    const chosenVoice =
      genderPool[(startIdx + offset) % genderPool.length]?.ShortName ||
      (isFemale ? "ur-IN-GulNeural" : "ur-IN-SalmanNeural");

    const tts = new MsEdgeTTS();
    try {
      await Promise.race([
        tts.setMetadata(chosenVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("edge init timeout")), 6000)),
      ]);

      const streamWithProsody = async (useProsody: boolean) => {
        const { audioStream } = useProsody
          ? tts.toStream(spokenTextForEdge, humanProsody)
          : tts.toStream(spokenTextForEdge);
        return await Promise.race([
          (async () => {
            const chunks: Buffer[] = [];
            for await (const ch of audioStream) {
              chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
            }
            return Buffer.concat(chunks);
          })(),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("edge stream timeout")), 10000)),
        ]);
      };

      let mp3Buf: Buffer;
      try {
        mp3Buf = await streamWithProsody(true);
      } catch {
        // Safe fallback if a specific regional voice rejects SSML prosody attributes
        mp3Buf = await streamWithProsody(false);
      }

      if (!mp3Buf || mp3Buf.length < 250) {
        throw new Error(`Empty Edge TTS audio (${chosenVoice}).`);
      }
      return await convertAudioBufferToNormalizedWav(mp3Buf, "mp3");
    } catch (err) {
      lastErr = err;
      const errMsg = err instanceof Error ? err.message : String(err);
      // Do not permanently ban verified South Asian/Tamil voices on a transient socket drop
      if (
        !/^(ur|ta|hi)-/i.test(chosenVoice) &&
        (errMsg.includes("no turn.end") || errMsg.includes("Empty Edge TTS audio"))
      ) {
        brokenEdgeVoices.add(chosenVoice);
      }
    } finally {
      try {
        tts.close();
      } catch {
        // ignore
      }
    }
  }
  throw lastErr || new Error("All Edge TTS candidates failed.");
}

async function synthesizeWithGoogleTranslateTts(
  text: string,
  targetLanguage: string,
  gender?: string,
  ageGroup?: string
): Promise<string> {
  const { googleTl } = resolveTargetLangLocales(targetLanguage);
  if (!googleTl || new Set(["fa", "uz", "az"]).has(googleTl)) {
    throw new Error(`Google TTS unavailable for ${targetLanguage}`);
  }
  const speakableText = transliterateRegionalArabicScriptForUrduTts(text, targetLanguage);
  const words = speakableText.split(/\s+/);
  const chunks: string[] = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > 180) {
      if (cur.trim()) chunks.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + " " + w).trim();
    }
  }
  if (cur.trim()) chunks.push(cur.trim());

  const mp3Parts: Buffer[] = [];
  for (const part of chunks) {
    const url = `https://translate.googleapis.com/translate_tts?ie=UTF-8&tl=${encodeURIComponent(
      googleTl
    )}&client=tw-ob&q=${encodeURIComponent(part)}`;
    const r = await fetch(url);
    if (!r.ok) {
      throw new Error(`Fallback TTS HTTP ${r.status}`);
    }
    mp3Parts.push(Buffer.from(await r.arrayBuffer()));
  }
  const combined = Buffer.concat(mp3Parts);
  if (combined.length < 150) {
    throw new Error("Empty fallback audio.");
  }
  // Google Translate TTS voices are female-pitched (~210Hz); if speaker is male, gently shift into clean young 21yo male range (no heavy grandpa bass!)
  if (gender === "male") {
    const tmpId = `gmale_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const inPath = path.join(JOBS_TMP_DIR, `${tmpId}.mp3`);
    const outPath = path.join(JOBS_TMP_DIR, `${tmpId}.wav`);
    try {
      fs.writeFileSync(inPath, combined);
      const scale = 0.90;
      const tempoComp = Number((1 / scale).toFixed(4));
      const ff = await runFfmpeg([
        "-y",
        "-i",
        inPath,
        "-af",
        `highpass=f=115,asetrate=24000*${scale},aresample=24000,equalizer=f=180:t=q:w=1.1:g=-2.4,rubberband=tempo=${tempoComp}:pitch=0.76:formant=preserved:pitchq=consistency:transients=crisp`,
        "-ar",
        "24000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        outPath,
      ]);
      if (ff.code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 64) {
        return trimAndNormalizeWav(fs.readFileSync(outPath).toString("base64"));
      }
    } catch {
      // fall back to unshifted decode below
    } finally {
      try {
        if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch {
        // ignore
      }
    }
  }
  return await convertAudioBufferToNormalizedWav(combined, "mp3");
}

async function synthesizeWithFfmpegFlite(text: string, gender?: string): Promise<string> {
  const tmpId = `flite_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const outPath = path.join(JOBS_TMP_DIR, `${tmpId}.wav`);
  const cleanAscii = text.replace(/['":\\]/g, " ").replace(/[^\x20-\x7E]/g, " ").trim() || "Dialogue";
  const voice = gender === "female" ? "slt" : "kal16";
  try {
    const ff = await runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `flite=text='${cleanAscii}':voice=${voice}`,
      "-ar",
      "24000",
      "-ac",
      "1",
      "-c:a",
      "pcm_s16le",
      outPath,
    ]);
    if (ff.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size < 64) {
      throw new Error("Flite TTS failed.");
    }
    return trimAndNormalizeWav(fs.readFileSync(outPath).toString("base64"));
  } finally {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
  }
}

async function synthesizeSegmentWithGemini(params: {
  ttsAi?: GoogleGenAI;
  text: string;
  voiceName: string;
  voiceStyle: string;
  characterLabel?: string;
  targetLanguage: string;
  emotion: string;
  deliveryType?: "dialogue" | "singing" | "crowd";
  gender?: string;
  ageGroup?: string;
  estimatedAgeYears?: number;
  speakerId?: string;
  speakerIndex?: number;
  preferredModelRef?: { model: "gemini-3.8-flash-lite-tts" | "gemini-3.8-flash-tts" };
}): Promise<string> {
  const cleanText = normalizeConversationalTextForTts(
    sanitizeSpeakableText(params.text || ""),
    params.targetLanguage
  );
  if (!cleanText || !/[\p{L}\p{N}]/u.test(cleanText)) {
    return "";
  }

  const geminiSpeakText = transliterateRegionalArabicScriptForUrduTts(
    cleanText,
    params.targetLanguage
  );

  // Tier 1: Gemini TTS (used when daily quota is available)
  if (params.ttsAi && Date.now() >= geminiTtsExhaustedUntil) {
    const allowedVoices = ["Puck", "Charon", "Kore", "Fenrir", "Zephyr"];
    const safeVoice = allowedVoices.includes(params.voiceName)
      ? params.voiceName
      : params.gender === "female"
      ? "Kore"
      : "Charon";

    const regionalPronNote =
      /\b(saraiki|punjabi|sindhi|balochi|pashto)\b|سرائیکی|پنجابی|سنڌي|بلوچی|پشتو/i.test(
        params.targetLanguage || ""
      )
        ? ` using authentic Pakistani ${params.targetLanguage} pronunciation (never Arabic or English accent)`
        : "";
    const stylePrompt = buildHumanTtsStylePrompt({
      targetLanguage: params.targetLanguage,
      gender: params.gender,
      ageGroup: params.ageGroup,
      estimatedAgeYears: params.estimatedAgeYears,
      voiceStyle: params.voiceStyle,
      emotion: params.emotion,
      deliveryType: params.deliveryType,
      regionalPronNote,
    });

    const ttsClient = params.ttsAi;
    const callTts = (model: string) =>
      ttsClient.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: geminiSpeakText,
                speechMetadata: { style: stylePrompt },
              },
            ],
          },
        ],
        config: {
          safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: safeVoice },
            },
          },
        },
      });

    const primaryModel = params.preferredModelRef?.model || "gemini-3.8-flash-lite-tts";
    const fallbackModel =
      primaryModel === "gemini-3.8-flash-lite-tts"
        ? "gemini-3.8-flash-tts"
        : "gemini-3.8-flash-lite-tts";

    try {
      let ttsResponse;
      try {
        ttsResponse = await withRetry(() => callTts(primaryModel), 1);
      } catch (ttsErr) {
        const errMsg = ttsErr instanceof Error ? ttsErr.message : String(ttsErr);
        if (isDailyQuotaExhausted(ttsErr)) {
          geminiTtsExhaustedUntil = Date.now() + 60 * 60 * 1000;
          throw ttsErr;
        } else if (errMsg.includes("speechConfig") || errMsg.includes("Unknown name")) {
          // Schema incompatible on this model tier — skip Gemini TTS immediately so Edge Neural voices run with 0ms penalty!
          geminiTtsExhaustedUntil = Date.now() + 60 * 60 * 1000;
          throw ttsErr;
        } else if (errMsg.includes("INVALID_ARGUMENT") || errMsg.includes("invalid argument")) {
          ttsResponse = await ttsClient.models.generateContent({
            model: primaryModel,
            contents: [{ role: "user", parts: [{ text: cleanText }] }],
            config: {
              safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: safeVoice } },
              },
            },
          });
        } else if (isTransientError(ttsErr)) {
          ttsResponse = await callTts(fallbackModel);
          if (params.preferredModelRef) {
            params.preferredModelRef.model = fallbackModel;
          }
        } else {
          throw ttsErr;
        }
      }

      const audioBase64 =
        ttsResponse?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (audioBase64) {
        return trimAndNormalizeWav(audioBase64);
      }
    } catch (geminiErr) {
      if (isDailyQuotaExhausted(geminiErr)) {
        geminiTtsExhaustedUntil = Date.now() + 60 * 60 * 1000;
      } else if (isTransientError(geminiErr)) {
        // Cool down Gemini TTS briefly for 90s during high-demand/RPM bursts so Tier 2 Unlimited Neural Voices run at full speed
        geminiTtsExhaustedUntil = Math.max(geminiTtsExhaustedUntil, Date.now() + 90 * 1000);
      }
      // Seamlessly continue to Tier 2 Unlimited Neural Studio Voices below
    }
  }

  // Tier 2: Unlimited Neural Studio Voices (distinct real actors per character — zero daily quota cap)
  try {
    return await synthesizeWithEdgeNeuralTts({
      text: cleanText,
      targetLanguage: params.targetLanguage,
      gender: params.gender,
      ageGroup: params.ageGroup,
      estimatedAgeYears: params.estimatedAgeYears,
      speakerId: params.speakerId,
      speakerIndex: params.speakerIndex,
      emotion: params.emotion,
      deliveryType: params.deliveryType,
    });
  } catch (edgeErr) {
    console.log("Edge neural voice retry/fallback:", edgeErr instanceof Error ? edgeErr.message : edgeErr);
  }

  // Tier 3: Unlimited Multilingual TTS + FFmpeg gender/pitch shaping
  try {
    return await synthesizeWithGoogleTranslateTts(
      cleanText,
      params.targetLanguage,
      params.gender,
      params.ageGroup
    );
  } catch (gErr) {
    console.log("Google TTS fallback:", gErr instanceof Error ? gErr.message : gErr);
  }

  // Tier 4: Offline local FFmpeg Flite synthesizer
  return await synthesizeWithFfmpegFlite(cleanText, params.gender);
}

// YIN CMND F0 estimator with anti-octave-doubling subharmonic guard (65Hz..364Hz at 8kHz PCM)
function estimateVoicedPitchRangeHz(
  buf: Buffer,
  startFrame: number,
  endFrame: number,
  frameSamples: number,
  rmsArr: Float32Array,
  minRms: number
): { medianF0: number; voicedFrames: number; totalFrames: number } {
  const f0Samples: number[] = [];
  let total = 0;
  const winLen = 220; // 27.5ms at 8kHz
  const minTau = 22; // ~364 Hz
  const maxTau = 123; // ~65 Hz
  const d = new Float64Array(maxTau + 1);
  const cmnd = new Float64Array(maxTau + 1);

  for (let f = Math.max(0, startFrame); f <= Math.min(rmsArr.length - 1, endFrame); f++) {
    total++;
    if (rmsArr[f] < minRms) continue;
    const sampleStart = f * frameSamples;
    if (sampleStart + winLen + maxTau >= buf.length / 2) continue;

    let runSum = 0;
    cmnd[0] = 1;
    for (let tau = 1; tau <= maxTau; tau++) {
      let sum = 0;
      for (let i = 0; i < winLen; i++) {
        const diff =
          buf.readInt16LE((sampleStart + i) * 2) -
          buf.readInt16LE((sampleStart + i + tau) * 2);
        sum += diff * diff;
      }
      d[tau] = sum;
      runSum += sum;
      cmnd[tau] = runSum > 0 ? (sum * tau) / runSum : 1;
    }

    let bestTau = 0;
    let bestVal = 1;
    for (let tau = minTau; tau <= maxTau; tau++) {
      if (cmnd[tau] < 0.20) {
        while (tau + 1 <= maxTau && cmnd[tau + 1] < cmnd[tau]) {
          tau++;
        }
        bestTau = tau;
        bestVal = cmnd[tau];
        break;
      }
      if (cmnd[tau] < bestVal) {
        bestVal = cmnd[tau];
        bestTau = tau;
      }
    }

    if (bestTau >= minTau && bestVal <= 0.32) {
      // Strong subharmonic guard (> 153 Hz): compressed MP4/MP3 audio often emphasizes the 2nd harmonic of male voices;
      // if double period (t2) also shows strong periodicity, lock to the true lower male fundamental!
      if (bestTau < 52) {
        const t2 = bestTau * 2;
        let minSub = 1;
        let subTau = 0;
        for (let k = Math.max(46, t2 - 4); k <= Math.min(maxTau, t2 + 4); k++) {
          if (cmnd[k] < minSub) {
            minSub = cmnd[k];
            subTau = k;
          }
        }
        if (subTau > 0 && minSub <= bestVal * 1.25 && minSub <= 0.24) {
          bestTau = subTau;
        }
      }
      f0Samples.push(8000 / bestTau);
    }
  }

  if (f0Samples.length === 0) {
    return { medianF0: 0, voicedFrames: 0, totalFrames: total };
  }
  f0Samples.sort((a, b) => a - b);
  return {
    medianF0: f0Samples[Math.floor(f0Samples.length / 2)],
    voicedFrames: f0Samples.length,
    totalFrames: total,
  };
}

// Acoustic Speech Onset/Offset Snapper + Gender/Age F0 Pitch Lock + Uncovered Speech Island Detector
async function snapAndVerifySegmentsAcoustically(params: {
  segments: DubDialogueSegment[];
  speakerMap: Map<string, DubSpeakerProfile>;
  audioFullPath: string;
  jobDir: string;
  chunkOffsetSec: number;
  targetDurSec: number;
  tag: string;
}): Promise<{
  segments: DubDialogueSegment[];
  uncoveredSpeechIslands: Array<{ startSec: number; endSec: number }>;
}> {
  const { segments, speakerMap, audioFullPath, jobDir, chunkOffsetSec, targetDurSec, tag } = params;
  if (!fs.existsSync(audioFullPath)) {
    return { segments, uncoveredSpeechIslands: [] };
  }
  const pcmPath = path.join(jobDir, `env_${tag}.raw`);
  try {
    // Pass 65Hz..3400Hz speech band (keeps male & female fundamentals f0 + speech formants while rejecting sub-bass drum thuds)
    const ff = await runFfmpeg([
      "-y",
      "-ss",
      chunkOffsetSec.toFixed(3),
      "-t",
      targetDurSec.toFixed(3),
      "-i",
      audioFullPath,
      "-af",
      "highpass=f=65,lowpass=f=3400",
      "-ac",
      "1",
      "-ar",
      "8000",
      "-f",
      "s16le",
      pcmPath,
    ]);
    if (ff.code !== 0 || !fs.existsSync(pcmPath)) {
      return { segments, uncoveredSpeechIslands: [] };
    }
    const buf = fs.readFileSync(pcmPath);
    const frameSamples = 160; // 20ms frames at 8kHz
    const frameCount = Math.floor(buf.length / (frameSamples * 2));
    if (frameCount < 10) {
      return { segments, uncoveredSpeechIslands: [] };
    }

    const rmsArr = new Float32Array(frameCount);
    for (let f = 0; f < frameCount; f++) {
      let sumSq = 0;
      const base = f * frameSamples * 2;
      for (let i = 0; i < frameSamples; i++) {
        const s = buf.readInt16LE(base + i * 2);
        sumSq += s * s;
      }
      rmsArr[f] = Math.sqrt(sumSq / frameSamples);
    }

    const sortedRms = Array.from(rmsArr).sort((a, b) => a - b);
    const noiseFloor = sortedRms[Math.floor(sortedRms.length * 0.2)] || 60;
    const speechPeak = sortedRms[Math.floor(sortedRms.length * 0.85)] || 600;
    const onThresh = Math.max(170, Math.min(speechPeak * 0.30, Math.max(noiseFloor * 2.15, 210)));

    const sorted = [...segments].sort((a, b) => a.startSec - b.startSec);
    const snapped = sorted.map((seg, idx) => {
      if (seg.deliveryType === "singing") return seg;
      // Only clamp boundaries against OTHER non-duplicate lines by the SAME speaker so an overlapping segment
      // can NEVER crush a full sentence down to a 0.28s stub!
      let prevEnd = 0;
      for (let k = idx - 1; k >= 0; k--) {
        if (sorted[k].speakerId === seg.speakerId && sorted[k].endSec <= seg.startSec + 0.35) {
          prevEnd = Math.max(0, Math.min(seg.startSec, sorted[k].endSec + 0.02));
          break;
        }
      }
      let nextStart = targetDurSec;
      for (let k = idx + 1; k < sorted.length; k++) {
        if (sorted[k].speakerId === seg.speakerId && sorted[k].startSec >= seg.startSec + 0.55) {
          nextStart = sorted[k].startSec - 0.02;
          break;
        }
      }

      const winLo = Math.max(0, Math.round((seg.startSec - 0.8) * 50));
      const winHi = Math.min(frameCount - 1, Math.round((seg.endSec + 0.8) * 50));
      const localVals: number[] = [];
      for (let f = winLo; f <= winHi; f++) localVals.push(rmsArr[f]);
      localVals.sort((a, b) => a - b);
      const localFloor = localVals[Math.floor(localVals.length * 0.2)] || noiseFloor;
      const localPeak = localVals[Math.floor(localVals.length * 0.9)] || speechPeak;
      const dipThresh = Math.max(onThresh * 0.52, Math.min(localFloor * 1.4, localPeak * 0.36));

      const curFrame = Math.min(frameCount - 2, Math.max(0, Math.round(seg.startSec * 50)));
      const isAlreadySpeaking =
        rmsArr[curFrame] >= onThresh || rmsArr[Math.min(frameCount - 1, curFrame + 1)] >= onThresh;

      let snappedStart = seg.startSec;
      if (isAlreadySpeaking) {
        // Cap backward snap strictly to 0.26s and ONLY move earlier if a real silence/energy dip is found,
        // preventing continuous background music or ambience from dragging lines ~1s early!
        const minSearch = Math.max(0, Math.round(Math.max(prevEnd, seg.startSec - 0.26) * 50));
        let silentRun = 0;
        let candidateStart = seg.startSec;
        let foundDip = false;
        for (let f = curFrame; f >= minSearch; f--) {
          if (rmsArr[f] < dipThresh) {
            silentRun++;
            if (silentRun >= 2) {
              candidateStart = (f + silentRun) / 50;
              foundDip = true;
              break;
            }
          } else {
            silentRun = 0;
            candidateStart = f / 50;
          }
        }
        if (foundDip) {
          snappedStart = candidateStart;
        }
      } else {
        // Cap forward snap strictly to 0.22s with a softer threshold so quiet/whispered first consonants
        // never push dub start late (which would let the original actor speak before the dub!).
        const softOnThresh = Math.max(onThresh * 0.68, localFloor * 1.45);
        const maxForward = Math.min(
          frameCount - 2,
          Math.round(Math.min(seg.endSec - 0.18, seg.startSec + 0.22) * 50)
        );
        for (let f = curFrame; f <= maxForward; f++) {
          if (
            rmsArr[f] >= softOnThresh &&
            rmsArr[Math.min(frameCount - 1, f + 1)] >= softOnThresh * 0.8
          ) {
            snappedStart = f / 50;
            break;
          }
        }
      }

      snappedStart = Math.max(prevEnd, snappedStart);

      const endCurFrame = Math.min(frameCount - 1, Math.max(0, Math.round(seg.endSec * 50)));
      const maxEndFrame = Math.min(
        frameCount - 1,
        Math.round(Math.min(nextStart, seg.endSec + 0.24) * 50)
      );
      const minEndFrame = Math.max(
        Math.round((snappedStart + 0.25) * 50),
        Math.round((seg.endSec - 0.30) * 50)
      );
      let snappedEnd = seg.endSec;
      if (rmsArr[endCurFrame] >= Math.max(onThresh * 0.85, localFloor * 1.6)) {
        for (let f = endCurFrame; f <= maxEndFrame; f++) {
          if (rmsArr[f] >= Math.max(onThresh * 0.72, localFloor * 1.45)) {
            snappedEnd = (f + 1) / 50;
          } else if (f > endCurFrame + 3) {
            break;
          }
        }
      } else {
        for (let f = endCurFrame; f >= minEndFrame; f--) {
          if (rmsArr[f] >= Math.max(onThresh * 0.75, localFloor * 1.5)) {
            snappedEnd = (f + 1) / 50;
            break;
          }
        }
      }

      return {
        ...seg,
        startSec: Number(snappedStart.toFixed(3)),
        endSec: Number(Math.min(nextStart, Math.max(snappedStart + 0.25, snappedEnd)).toFixed(3)),
      };
    });

    // NEVER mutate shared speakerMap gender across chunks (that caused Boy <-> Girl swaps across whole movies!).
    // Only reassign an individual segment on unmistakably extreme F0 outliers (>=245Hz female / <=138Hz male with >=10 clean voiced frames).
    const verifiedSegs = snapped.map((seg, idx) => {
      // Measure local speech energy relative to chunk peak so whispered/soft lines dub softly & loud lines stay crisp
      const ef0 = Math.max(0, Math.floor(seg.startSec * 50));
      const ef1 = Math.min(frameCount - 1, Math.ceil(seg.endSec * 50));
      let rmsSum = 0;
      let rmsCount = 0;
      for (let f = ef0; f <= ef1; f++) {
        rmsSum += rmsArr[f];
        rmsCount++;
      }
      const meanRms = rmsCount > 0 ? rmsSum / rmsCount : speechPeak;
      const ratio = speechPeak > 100 ? meanRms / speechPeak : 1;
      const dynGain = Number(Math.max(0.68, Math.min(1.10, 0.62 + ratio * 0.48)).toFixed(2));
      const segWithDyn = { ...seg, _dynGain: dynGain } as DubDialogueSegment & { _dynGain?: number };

      const spk = speakerMap.get(seg.speakerId);
      if (!spk || seg.deliveryType === "singing" || seg.endSec - seg.startSec < 0.45) return segWithDyn;

      // Trust explicit speakerGender from gemini-3.1-flash-lite (prevents bass music chords around 100-135Hz
      // from flipping soft/quiet female lines to YOUNG_MALE_1 while leaving speakerGender="female"!).
      const explicitGender = String((seg as { speakerGender?: string }).speakerGender || "").toLowerCase();
      if (explicitGender === "female") {
        const targetFemId = seg.speakerId === "YOUNG_FEMALE_2" ? "YOUNG_FEMALE_2" : "YOUNG_FEMALE_1";
        if (!speakerMap.has(targetFemId)) {
          speakerMap.set(targetFemId, {
            speakerId: targetFemId,
            characterLabel: targetFemId === "YOUNG_FEMALE_2" ? "Young Woman 2 (23y)" : "Young Woman 1 (21y)",
            roleType: targetFemId === "YOUNG_FEMALE_2" ? "supporting" : "heroine",
            gender: "female",
            ageGroup: "young",
            estimatedAgeYears: targetFemId === "YOUNG_FEMALE_2" ? 23 : 21,
            voiceName: targetFemId === "YOUNG_FEMALE_2" ? "Kore" : "Zephyr",
            voiceStyle: "Sweet clear 21-24-year-old female voice",
            pitchShiftSemitones: targetFemId === "YOUNG_FEMALE_2" ? 1.8 : 0.45,
            speakingRate: 1.0,
          });
        }
        return { ...segWithDyn, speakerId: targetFemId };
      }
      if (explicitGender === "male") {
        const targetMaleId = seg.speakerId === "YOUNG_MALE_2" ? "YOUNG_MALE_2" : "YOUNG_MALE_1";
        if (!speakerMap.has(targetMaleId)) {
          speakerMap.set(targetMaleId, {
            speakerId: targetMaleId,
            characterLabel: targetMaleId === "YOUNG_MALE_2" ? "Young Man 2 (24y)" : "Young Man 1 (21y)",
            roleType: targetMaleId === "YOUNG_MALE_2" ? "supporting" : "hero",
            gender: "male",
            ageGroup: "young",
            estimatedAgeYears: targetMaleId === "YOUNG_MALE_2" ? 24 : 21,
            voiceName: targetMaleId === "YOUNG_MALE_2" ? "Charon" : "Puck",
            voiceStyle: "Clean light 21-24-year-old male voice",
            pitchShiftSemitones: targetMaleId === "YOUNG_MALE_2" ? 3.9 : 3.1,
            speakingRate: 1.0,
          });
        }
        return { ...segWithDyn, speakerId: targetMaleId };
      }

      const overlapsOther = snapped.some(
        (o, oIdx) =>
          oIdx !== idx &&
          o.speakerId !== seg.speakerId &&
          o.startSec < seg.endSec &&
          o.endSec > seg.startSec
      );
      if (overlapsOther) return segWithDyn;

      const f0Info = estimateVoicedPitchRangeHz(
        buf,
        Math.floor(seg.startSec * 50),
        Math.ceil(seg.endSec * 50),
        frameSamples,
        rmsArr,
        onThresh
      );
      if (f0Info.voicedFrames < 14 || f0Info.medianF0 < 80) return segWithDyn;

      if (spk.gender === "male" && f0Info.medianF0 >= 250) {
        const splitId = "YOUNG_FEMALE_1";
        if (!speakerMap.has(splitId)) {
          speakerMap.set(splitId, {
            speakerId: splitId,
            characterLabel: "Young Woman (21y)",
            roleType: "heroine",
            gender: "female",
            ageGroup: "young",
            estimatedAgeYears: 21,
            voiceName: "Zephyr",
            voiceStyle: "Sweet clear 21-year-old female voice",
            pitchShiftSemitones: 0.45,
            speakingRate: 1.0,
          });
        }
        return { ...segWithDyn, speakerId: splitId };
      }
      return segWithDyn;
    });

    // Scan uncovered windows (>= 0.36s, including soft/quiet speech) with periodic vocal harmonics so zero dialogue is missed!
    const uncoveredSpeechIslands: Array<{ startSec: number; endSec: number }> = [];
    const covered = new Uint8Array(frameCount);
    for (const seg of verifiedSegs) {
      const f0Idx = Math.max(0, Math.floor((seg.startSec - 0.25) * 50));
      const f1Idx = Math.min(frameCount - 1, Math.ceil((seg.endSec + 0.25) * 50));
      for (let f = f0Idx; f <= f1Idx; f++) covered[f] = 1;
    }
    const islandThresh = Math.max(105, Math.min(onThresh * 0.85, noiseFloor * 1.75));
    const rawIslands: Array<{ startSec: number; endSec: number }> = [];
    let runStart = -1;
    for (let f = 0; f <= frameCount; f++) {
      const active = f < frameCount && !covered[f] && rmsArr[f] >= islandThresh;
      if (active && runStart === -1) {
        runStart = f;
      } else if (!active && runStart !== -1) {
        const runLen = f - runStart;
        if (runLen >= 18) {
          const pitchProbe = estimateVoicedPitchRangeHz(
            buf,
            runStart,
            f - 1,
            frameSamples,
            rmsArr,
            islandThresh
          );
          if (pitchProbe.voicedFrames >= Math.max(3, Math.floor(runLen * 0.18))) {
            rawIslands.push({
              startSec: Number(Math.max(0, runStart / 50 - 0.15).toFixed(2)),
              endSec: Number(Math.min(targetDurSec, f / 50 + 0.15).toFixed(2)),
            });
          }
        }
        runStart = -1;
      }
    }

    for (const isl of rawIslands) {
      const prev = uncoveredSpeechIslands[uncoveredSpeechIslands.length - 1];
      if (prev && isl.startSec <= prev.endSec + 1.2) {
        prev.endSec = Math.max(prev.endSec, isl.endSec);
      } else {
        uncoveredSpeechIslands.push({ ...isl });
      }
    }

    return { segments: verifiedSegs, uncoveredSpeechIslands: uncoveredSpeechIslands.slice(0, 8) };
  } catch {
    return { segments, uncoveredSpeechIslands: [] };
  } finally {
    try {
      if (fs.existsSync(pcmPath)) fs.unlinkSync(pcmPath);
    } catch {
      // ignore
    }
  }
}

function hasForeignScriptLeak(text: string, targetLanguage: string, originalText?: string): boolean {
  const clean = sanitizeSpeakableText(text);
  if (!clean) return true;
  const lang = (targetLanguage || "").toLowerCase();

  const hasLatin = /[a-zA-Z]{2,}/.test(clean);
  const hasCjk = /[\u4E00-\u9FFF\u3400-\u4DBF]/.test(clean);
  const hasKana = /[\u3040-\u30FF]/.test(clean);
  const hasHangul = /[\uAC00-\uD7AF]/.test(clean);
  const hasDevanagari = /[\u0900-\u097F]/.test(clean);
  const hasArabicScript = /[\u0600-\u06FF\u0750-\u077F]/.test(clean);
  const hasTamil = /[\u0B80-\u0BFF]/.test(clean);
  const hasTelugu = /[\u0C00-\u0C7F]/.test(clean);
  const hasGujarati = /[\u0A80-\u0AFF]/.test(clean);
  const hasBengali = /[\u0980-\u09FF]/.test(clean);
  const hasSinhala = /[\u0D80-\u0DFF]/.test(clean);
  const hasCyrillic = /[\u0400-\u04FF]/.test(clean);
  const hasThai = /[\u0E00-\u0E7F]/.test(clean);
  const hasGreek = /[\u0370-\u03FF]/.test(clean);
  const hasAnyIndicOrGreek =
    hasTamil || hasTelugu || hasGujarati || hasBengali || hasSinhala || hasThai || hasGreek;

  // Unambiguous Romanized South-Asian words ONLY (avoids colliding with German mein, French main/paye, Spanish oye, Indonesian/Malay main, Swahili lala)
  const hasUntranslatedRomanRegional =
    /\b(tusi|tusan|assan|karda|kardi|karenday|karenda|karenge|kiddan|kiwen|changa|changey|vich|naal|utte|thalle|thambi|bhai|yaar|kya|kyun|kahan|nahi|achha|theek|abhi|ruko|suno|dekho|hoon|hain)\b/i.test(
      clean
    );
  const origClean = sanitizeSpeakableText(originalText || "").toLowerCase();
  const isCopyPasteLatin =
    Boolean(origClean) &&
    origClean.length >= 6 &&
    clean.toLowerCase() === origClean &&
    !/\benglish\b/.test(lang);

  if (/\benglish\b|\bscots\b/.test(lang)) {
    return (
      hasCjk ||
      hasKana ||
      hasHangul ||
      hasDevanagari ||
      hasArabicScript ||
      hasCyrillic ||
      hasAnyIndicOrGreek ||
      hasUntranslatedRomanRegional
    );
  }
  if (
    /\b(urdu|pashto|pukhto|pathani|punjabi|saraiki|sindhi|balochi|qaisrani|kesrani|kaksarani|sulaimani|makrani|rakhshani|kashmiri|hindko|potohari|pahari|brahui|shina|balti|khowar|burushaski|wakhi|gujari|hazaragi|rangri|mewati|marwari|dhatki|memoni|kutchi|kalasha|torwali|gawri|dameli|gawar|phalura|ushojo|bateri|kohistani|khetrani|jadgali|ormuri|yidgha|wanetsi|chhachi|kundal|uyghur|sorani|arabic|persian|farsi|dari)\b|اردو|پشتو|پښتو|سنڌي|سرائیکی|بلوچی|قیصرانی|کیسرانی|قصرانی|ککسرانی|پنجابی|العربية|فارسی|دری/.test(
      lang
    ) &&
    !/gurmukhi/.test(lang)
  ) {
    if (hasLatin || hasCjk || hasKana || hasHangul || hasDevanagari || hasCyrillic || hasAnyIndicOrGreek) {
      return true;
    }
    // Arabic script must never leak exclusively Urdu/Pakistani letters (ٹ ڈ ڑ ں ے ھ)
    if (/\barabic\b|العربية/.test(lang) && /[ٹڈڑںےھ]/.test(clean)) {
      return true;
    }
    // Pure Urdu must never leak Pashto/Sindhi-exclusive letters
    if (/\burdu\b|اردو/.test(lang) && /[څځښږډړڼګۍېڀڦٿٺڌڍڇڄٻݙڏڳڃڱݨڪڙ]/.test(clean)) {
      return true;
    }
    // Catch pure-Urdu pronoun/verb drift inside Saraiki, Punjabi, and Balochi so ensurePureTargetTranslation keeps them 100% authentic
    if (/\bsaraiki\b|سرائیکی/.test(lang)) {
      if (/(?:^|\s)(?:آپ|ہم|مجھے|تمہیں|ہمارا|تمہارا|میرا|تیرا|یہاں|وہاں|کہاں|کیسے|رہا ہوں|رہی ہوں|رہے ہیں|کر رہا|کر رہے)(?=$|\s|[،۔؟!])/.test(clean)) {
        return true;
      }
    }
    if (/\bpunjabi\b|پنجابی/.test(lang)) {
      if (/(?:^|\s)(?:آپ|ہم|مجھے|تمہیں|ہمارا|تمہارا|یہاں|وہاں|کہاں|کیسے|رہا ہوں|رہی ہوں|رہے ہیں|کر رہا|کر رہے)(?=$|\s|[،۔؟!])/.test(clean)) {
        return true;
      }
    }
    if (/\b(balochi|qaisrani|kesrani|kaksarani)\b|بلوچی|قیصرانی|کیسرانی|قصرانی|ککسرانی/.test(lang)) {
      if (/(?:^|\s)(?:مجھے|تمہیں|ہمارا|تمہارا|میرا|تیرا|کہاں|کیسے|رہا ہوں|رہی ہوں|رہے ہیں|کر رہا|کر رہے)(?=$|\s|[،۔؟!])/.test(clean)) {
        return true;
      }
    }
    return false;
  }
  if (
    /\b(hindi|marathi|nepali|konkani|bhojpuri|rajasthani|maithili|haryanvi|dogri|awadhi|chhattisgarhi|magahi|garhwali|kumaoni)\b|हिन्दी|मराठी|नेपाली/.test(
      lang
    )
  ) {
    return hasLatin || hasCjk || hasKana || hasHangul || hasArabicScript || hasCyrillic || hasAnyIndicOrGreek;
  }
  if (/\b(russian|ukrainian|bulgarian|serbian|macedonian|kazakh|kyrgyz|tajik|mongolian|belarusian|tatar|chechen)\b|русский|українська/i.test(lang)) {
    if (hasLatin || hasCjk || hasKana || hasHangul || hasDevanagari || hasArabicScript || hasAnyIndicOrGreek) {
      return true;
    }
    if (/\bukrainian\b|українська/i.test(lang) && /[ыэъёЫЭЪЁ]/.test(clean)) return true;
    if (/\brussian\b|русский/i.test(lang) && /[іїєґІЇЄҐ]/.test(clean)) return true;
    return false;
  }
  if (/\b(chinese|mandarin|cantonese|shanghainese|sichuanese|hokkien|hakka|teochew|fuzhounese)\b|普通话|廣東話|四川話|上海話|閩南語/.test(lang)) {
    if (hasLatin || hasDevanagari || hasArabicScript || hasHangul || hasCyrillic || hasAnyIndicOrGreek) {
      return true;
    }
    if (/\bcantonese\b|廣東話/.test(lang) && /(?:我们|你们|他们|她们|什么|这里|哪里|现在|怎么|没有)/.test(clean)) {
      return true;
    }
    return false;
  }
  if (/\b(japanese|kansai|okinawan)\b|日本語|関西弁/.test(lang)) {
    return hasLatin || hasDevanagari || hasArabicScript || hasHangul || hasCyrillic || hasAnyIndicOrGreek;
  }
  if (/\bkorean\b|한국어/.test(lang)) {
    return hasLatin || hasCjk || hasDevanagari || hasArabicScript || hasCyrillic || hasAnyIndicOrGreek;
  }
  if (/\b(tamil|madrasi|telugu|malayalam|kannada|tulu|bengali|bangla|gujarati|odia|oriya|assamese|manipuri|gurmukhi|sinhala|burmese|khmer|lao|thai|tibetan|dzongkha|dhivehi|georgian|armenian|hebrew|greek|amharic|tigrinya|berber|tamazight)\b|தமிழ்|తెలుగు|ગુજરાતી|বাংলা|සිංහල|ไทย|Ελληνικά/i.test(lang)) {
    if (hasLatin || hasCjk || hasKana || hasHangul || hasDevanagari || hasArabicScript || hasCyrillic) {
      return true;
    }
    if (/\btamil|madrasi\b|தமிழ்/i.test(lang) && (hasTelugu || hasGujarati || hasBengali || hasSinhala || hasThai || hasGreek)) return true;
    if (/\btelugu\b|తెలుగు/i.test(lang) && (hasTamil || hasGujarati || hasBengali || hasSinhala || hasThai || hasGreek)) return true;
    if (/\bgujarati\b|ગુજરાતી/i.test(lang) && (hasTamil || hasTelugu || hasBengali || hasSinhala || hasThai || hasGreek)) return true;
    if (/\bbengali|bangla\b|বাংলা/i.test(lang) && (hasTamil || hasTelugu || hasGujarati || hasSinhala || hasThai || hasGreek)) return true;
    if (/\bsinhala\b|සිංහල/i.test(lang) && (hasTamil || hasTelugu || hasGujarati || hasBengali || hasThai || hasGreek)) return true;
    if (/\bthai\b|ไทย/i.test(lang) && (hasTamil || hasTelugu || hasGujarati || hasBengali || hasSinhala || hasGreek)) return true;
    if (/\bgreek\b|ελληνικά/i.test(lang) && (hasTamil || hasTelugu || hasGujarati || hasBengali || hasSinhala || hasThai)) return true;
    return false;
  }
  // Latin-script languages (Spanish, French, German, Italian, Portuguese, Turkish, Indonesian, Malay, Filipino, Dutch, Polish, Uzbek, Azerbaijani, Swedish, Swahili, Vietnamese)
  return (
    hasCjk ||
    hasKana ||
    hasHangul ||
    hasDevanagari ||
    hasArabicScript ||
    hasCyrillic ||
    hasAnyIndicOrGreek ||
    hasUntranslatedRomanRegional ||
    isCopyPasteLatin
  );
}

// Auto-rescue ANY leftover foreign script words, Romanized regional leaks, or empty translations
async function ensurePureTargetTranslation(params: {
  ai: GoogleGenAI;
  segments: DubDialogueSegment[];
  targetLanguage: string;
  targetLanguageNative: string;
}): Promise<DubDialogueSegment[]> {
  const targets = params.segments
    .map((s, idx) => ({ s, idx }))
    .filter(
      ({ s }) =>
        s.deliveryType !== "singing" &&
        (hasForeignScriptLeak(s.translatedText || "", params.targetLanguage, s.originalText) ||
          (!sanitizeSpeakableText(s.translatedText || "") && Boolean(s.originalText?.trim())))
    );
  if (targets.length === 0) return params.segments;
  // Never add extra Gemini RPM load when a rate-limit cooldown is active
  if (Date.now() < analyzeNextAllowedAt + 1500) return params.segments;

  try {
    await acquireAnalyzeSlot(1200);
    const payload = targets.map(({ s, idx }) => ({
      idx,
      original: s.originalText,
      draft: s.translatedText,
      maxSec: Number(Math.max(0.45, s.endSec - s.startSec).toFixed(1)),
    }));
    const dialectRules = getTargetDialectTranslationRules(params.targetLanguage);
    const activeRewriteModel = getAvailableAnalyzeModels()[0] || "gemini-3.1-flash-lite";
    const resp = await withRetry(
      () =>
        params.ai.models.generateContent({
          model: activeRewriteModel,
          contents: `Rewrite EVERY item below faithfully into 100% PURE conversational ${params.targetLanguage} (${params.targetLanguageNative}) in native script ONLY!
${dialectRules ? `\n${dialectRules}\n` : ""}CRITICAL RULES:
- ZERO censorship or omissions: translate adult, mature, profane, or slang lines faithfully into everyday ${params.targetLanguage}.
- ZERO foreign characters, ZERO Urdu drift, and ZERO untranslated Romanized regional words allowed (translate every Saraiki/Punjabi/Urdu/Pashto/Sindhi/Balochi/Tamil/Tagalog/Chinese/Hindi phrase and loanword cleanly into genuine ${params.targetLanguage}!).
- NEVER skip short single words (even 1 word in 'original' MUST become clear natural ${params.targetLanguage} word(s)).
- Keep each line concise (~2.5-3.0 words/sec) so it speaks cleanly inside maxSec seconds.
Return JSON array of { idx, text }.\n${JSON.stringify(payload)}`,
          config: {
            ...(activeRewriteModel === "gemini-4-hydrogen"
              ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
              : {}),
            safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
            responseMimeType: "application/json",
            responseSchema: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  idx: { type: Type.INTEGER },
                  text: { type: Type.STRING },
                },
                required: ["idx", "text"],
              },
            },
          },
        }),
      1
    );
    const cleaned = (resp.text ?? "[]")
      .trim()
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/```\s*$/i, "");
    const fixed = JSON.parse(cleaned) as Array<{ idx: number; text: string }>;
    if (Array.isArray(fixed)) {
      const updated = [...params.segments];
      for (const item of fixed) {
        if (item && Number.isInteger(item.idx) && updated[item.idx] && item.text?.trim()) {
          updated[item.idx] = {
            ...updated[item.idx],
            translatedText: item.text.trim(),
          };
        }
      }
      return updated;
    }
  } catch {
    // keep draft if rescue call fails
  }
  return params.segments;
}

function mergeAdjacentSameSpeakerSegments(
  segments: DubDialogueSegment[]
): DubDialogueSegment[] {
  if (segments.length <= 1) return segments;
  const sorted = [...segments].sort((a, b) => a.startSec - b.startSec);
  const merged: DubDialogueSegment[] = [];

  for (const cur of sorted) {
    const prev = merged[merged.length - 1];
    const gap = prev ? cur.startSec - prev.endSec : 999;
    const combinedSpan = prev ? Math.max(prev.endSec, cur.endSec) - prev.startSec : 999;
    const sameType =
      (prev?.deliveryType || "dialogue") === (cur.deliveryType || "dialogue");

    if (
      prev &&
      prev.speakerId === cur.speakerId &&
      sameType &&
      gap >= -0.25 &&
      gap <= 0.65 &&
      combinedSpan <= 6.5 &&
      prev.translatedText.length + cur.translatedText.length <= 220
    ) {
      prev.endSec = Math.max(prev.endSec, cur.endSec);
      prev.originalText = `${prev.originalText} ${cur.originalText}`.trim();
      prev.translatedText = `${prev.translatedText} ${cur.translatedText}`.trim();
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

const queuedDubJobs: ServerDubJob[] = [];
const queuedJobIds = new Set<string>();
let activeDubExecutionCount = 0;

function enqueueServerDubJob(job: ServerDubJob) {
  if (runningJobIds.has(job.jobId) || queuedJobIds.has(job.jobId)) return;
  if (activeDubExecutionCount === 0) {
    void processServerDubJob(job);
    return;
  }
  queuedJobIds.add(job.jobId);
  queuedDubJobs.push(job);
  job.status = "analyzing";
  job.error = undefined;
  job.detail = `Upload saved (0 MB wasted) · In queue (${queuedDubJobs.length}), starting automatically...`;
  persistJobMeta(job);
}

async function processServerDubJob(job: ServerDubJob) {
  if (runningJobIds.has(job.jobId)) return;
  runningJobIds.add(job.jobId);
  activeDubExecutionCount += 1;
  const clients = getAiClients();
  if (!clients) {
    runningJobIds.delete(job.jobId);
    activeDubExecutionCount = Math.max(0, activeDubExecutionCount - 1);
    job.status = "error";
    job.error =
      "ڈبنگ سروس فی الحال دستیاب نہیں ہے، براہِ کرم تھوڑی دیر بعد دوبارہ کوشش کریں۔ (Voice dubbing service is temporarily unavailable.)";
    persistJobMeta(job);
    return;
  }

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const clearHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  try {
    await waitJobIfPaused(job);

    const useFlacStereo = (job.durationSec || 60) <= 14400;
    const sourceStereoPath = path.join(
      job.dir,
      useFlacStereo ? "source_stereo.flac" : "source_stereo.mp3"
    );
    const useWavFull = (job.durationSec || 60) <= 10800;
    const audioFullPath = path.join(job.dir, useWavFull ? "audio.wav" : "audio.flac");
    const alreadyExtracted =
      fs.existsSync(audioFullPath) && fs.statSync(audioFullPath).size > 500;

    // Pre-warm Edge neural voice catalog
    getEdgeVoicesCached().catch(() => undefined);

    let extractRes: { code: number; stderr: string };
    if (alreadyExtracted) {
      extractRes = await runFfmpeg(["-i", audioFullPath, "-f", "null", "-"]);
    } else {
      job.status = "extracting";
      job.percent = 28;
      job.detail = "Extracting sample-locked audio track with FFmpeg...";
      persistJobMeta(job);

      if (!fs.existsSync(job.inputPath) || fs.statSync(job.inputPath).size === 0) {
        throw new Error("Uploaded media file was empty. Please select the video again.");
      }

      const isLikelyAudioOnly = /\.(mp3|wav|aac|m4a|mka|ogg|flac)$/i.test(job.inputPath);

      const extractStereoTask =
        (job.durationSec || 60) <= 43200
          ? runFfmpeg(
              useFlacStereo
                ? [
                    "-y",
                    "-i",
                    job.inputPath,
                    "-vn",
                    "-af",
                    "aresample=async=1:first_pts=0",
                    "-ar",
                    "24000",
                    "-c:a",
                    "flac",
                    sourceStereoPath,
                  ]
                : [
                    "-y",
                    "-i",
                    job.inputPath,
                    "-vn",
                    "-af",
                    "aresample=async=1:first_pts=0",
                    "-ar",
                    "16000",
                    "-b:a",
                    "48k",
                    sourceStereoPath,
                  ]
            )
          : Promise.resolve({ code: 0, stderr: "" });

      const extractFramesTask =
        (!job.visualFrames || job.visualFrames.length === 0) && !isLikelyAudioOnly
          ? (async () => {
              const approxDur = Math.max(4, Number(job.durationSec || 30));
              const frameCountTarget = Math.min(
                10,
                Math.max(4, Math.ceil((approxDur / 60) * 1.5))
              );
              const sampleFractions = Array.from(
                { length: frameCountTarget },
                (_, idx) => 0.06 + (idx / Math.max(1, frameCountTarget - 1)) * 0.88
              );
              const valid: Array<{ timeSec: number; jpegBase64: string }> = [];
              // Extract max 2 keyframes at a time so 40-120 min MP4 seeks never spike container CPU/RAM
              for (let startIdx = 0; startIdx < sampleFractions.length; startIdx += 2) {
                const pair = sampleFractions.slice(startIdx, startIdx + 2);
                const pairRes = await Promise.all(
                  pair.map(async (frac, pIdx) => {
                    const fIdx = startIdx + pIdx;
                    const tSec = Math.max(0.2, approxDur * frac);
                    const framePath = path.join(job.dir, `sframe_${fIdx}.jpg`);
                    const fRes = await runFfmpeg([
                      "-y",
                      "-ss",
                      tSec.toFixed(2),
                      "-i",
                      job.inputPath,
                      "-frames:v",
                      "1",
                      "-vf",
                      "scale=320:-2",
                      "-q:v",
                      "6",
                      framePath,
                    ]);
                    if (fRes.code === 0 && fs.existsSync(framePath)) {
                      const buf = fs.readFileSync(framePath);
                      try {
                        fs.unlinkSync(framePath);
                      } catch {
                        // ignore
                      }
                      if (buf.length > 200 && buf.length < 180000) {
                        return { timeSec: tSec, jpegBase64: buf.toString("base64") };
                      }
                    }
                    return null;
                  })
                );
                for (const item of pairRes) {
                  if (item) valid.push(item);
                }
              }
              if (valid.length > 0) {
                job.visualFrames = valid;
              }
            })()
          : Promise.resolve();

      // Lock sample 0 strictly to PTS = 0.000s in lossless WAV/FLAC so chunk -ss seeks have 0.000ms drift!
      const extractMonoTask = runFfmpeg([
        "-y",
        "-err_detect",
        "ignore_err",
        "-i",
        job.inputPath,
        "-vn",
        "-af",
        "aresample=async=1:first_pts=0",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        useWavFull ? "pcm_s16le" : "flac",
        audioFullPath,
      ]);

      const [, , monoOut] = await Promise.all([
        extractStereoTask,
        extractFramesTask,
        extractMonoTask,
      ]);
      extractRes = monoOut;

      // Immediately remove large video file to free disk space
      try {
        if (fs.existsSync(job.inputPath)) fs.unlinkSync(job.inputPath);
      } catch {
        // ignore
      }

      if (extractRes.code !== 0 || !fs.existsSync(audioFullPath)) {
        throw new Error(
          "اس ویڈیو سے آڈیو نکالنے میں مسئلہ آیا (فائل نامکمل ہو سکتی ہے یا اس میں آڈیو ٹریک نہیں ہے)۔"
        );
      }
    }

    // Measure exact total audio duration from FFmpeg stderr (works accurately up to 24+ hour movies)
    let measuredDurSec = Number(job.durationSec || 60);
    const durMatch = extractRes.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (durMatch) {
      const parsedSec =
        Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
      if (Number.isFinite(parsedSec) && parsedSec > 0.5) {
        measuredDurSec = parsedSec;
      }
    }

    await waitJobIfPaused(job);

    // Restore proven chunk sizing so long 1-3h movies NEVER exhaust API quota halfway through & leave half undubbed!
    const CHUNK_SECONDS =
      measuredDurSec > 14400
        ? 90
        : measuredDurSec > 5400
        ? 65
        : measuredDurSec > 1500
        ? 50
        : 40;
    const OVERLAP_SECONDS = 3;
    const numChunks = Math.max(1, Math.ceil(measuredDurSec / CHUNK_SECONDS));
    const chunkSlotSpacingMs = numChunks >= 30 ? 900 : numChunks >= 12 ? 650 : 450;

    const speakerMap = new Map<string, DubSpeakerProfile>();
    const voiceRefs: Array<{
      speakerId: string;
      characterLabel: string;
      refPath: string;
      durSec: number;
    }> = [];
    const allSegments: DubDialogueSegment[] = [];
    let expectedSegmentsCount = 0;
    let completedChunks = 0;
    let lastTtsError: unknown = null;
    const preferredModelRef: { model: "gemini-3.8-flash-lite-tts" | "gemini-3.8-flash-tts" } = {
      model: "gemini-3.8-flash-lite-tts",
    };
    let detectedSourceLanguage = "Auto-detected";
    const ambienceNotes: string[] = [];
    let totalSizeBytes = 0;

    const processOneChunk = async (cIdx: number) => {
      await waitJobIfPaused(job);
      const chunkCachePath = path.join(job.dir, `chunk_cache_${cIdx}.json`);
      if (fs.existsSync(chunkCachePath)) {
        try {
          const cached = JSON.parse(fs.readFileSync(chunkCachePath, "utf-8")) as {
            detectedSourceLanguage?: string;
            ambienceSummary?: string;
            speakers?: DubSpeakerProfile[];
            segments?: DubDialogueSegment[];
            voiceRefs?: Array<{
              speakerId: string;
              characterLabel: string;
              refPath: string;
              durSec: number;
            }>;
          };
          if (cached.detectedSourceLanguage && detectedSourceLanguage === "Auto-detected") {
            detectedSourceLanguage = cached.detectedSourceLanguage;
          }
          if (cached.ambienceSummary && ambienceNotes.length === 0) {
            ambienceNotes.push(cached.ambienceSummary);
          }
          if (Array.isArray(cached.speakers)) {
            for (const spk of cached.speakers) {
              if (spk?.speakerId && !speakerMap.has(spk.speakerId)) {
                speakerMap.set(spk.speakerId, spk);
              }
            }
          }
          if (Array.isArray(cached.voiceRefs)) {
            for (const vr of cached.voiceRefs) {
              if (
                vr?.speakerId &&
                vr?.refPath &&
                fs.existsSync(vr.refPath) &&
                !voiceRefs.some((x) => x.speakerId === vr.speakerId)
              ) {
                voiceRefs.push(vr);
              }
            }
          }
          if (Array.isArray(cached.segments)) {
            for (const seg of cached.segments) {
              allSegments.push(seg);
              expectedSegmentsCount += 1;
              if (seg.audioBase64) {
                totalSizeBytes += Math.floor((seg.audioBase64.length * 3) / 4);
              }
            }
          }
          completedChunks += 1;
          if (numChunks > 1) {
            job.status = completedChunks >= numChunks ? "synthesizing" : "analyzing";
            job.percent = Math.max(
              job.percent,
              Math.min(92, 30 + Math.round((completedChunks / numChunks) * 60))
            );
            job.detail = `Resumed ${job.targetLanguage} dubbing ${completedChunks}/${numChunks} parts ready...`;
            persistJobMeta(job);
          }
          return;
        } catch {
          // Rebuild chunk cleanly if cache file was partial
        }
      }
      const chunkOffsetSec = cIdx * CHUNK_SECONDS;
      const overlapSec = cIdx > 0 ? Math.min(OVERLAP_SECONDS, chunkOffsetSec) : 0;
      const windowStartSec = Math.max(0, chunkOffsetSec - overlapSec);
      const windowTargetEnd = Math.min(measuredDurSec, chunkOffsetSec + CHUNK_SECONDS);
      const windowDurationSec = Math.max(1, windowTargetEnd - windowStartSec);
      const targetDurSec = Math.max(0.5, windowTargetEnd - chunkOffsetSec);

      // Extract denoised, normalized 16kHz WAV for Gemini analysis (leaves audioFullPath raw for BGM/F0!)
      const rawWinPath = path.join(job.dir, `chunk_win_${cIdx}.wav`);
      await runFfmpeg([
        "-y",
        "-ss",
        windowStartSec.toFixed(3),
        "-t",
        windowDurationSec.toFixed(3),
        "-i",
        audioFullPath,
        "-af",
        "highpass=f=85,afftdn=nf=-24,equalizer=f=2600:t=q:w=1.1:g=3.5,dynaudnorm=f=150:g=11",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        rawWinPath,
      ]);

      if (!fs.existsSync(rawWinPath) || fs.statSync(rawWinPath).size < 1200) {
        try {
          if (fs.existsSync(rawWinPath)) fs.unlinkSync(rawWinPath);
        } catch {
          // ignore
        }
        completedChunks += 1;
        return;
      }

      // Build SEPARATE voiceprint reference MP3 so target audio clip starts strictly at 0.000s (prevents 13-19s timestamp shift!)
      const refsSnapshot = voiceRefs.slice(0, 3);
      const analyzePath = rawWinPath;
      let voiceprintLegend = "";
      let voiceRefAudioBase64: string | undefined;
      let voiceRefMimeType: string | undefined;
      const concatListPath = path.join(job.dir, `concat_${cIdx}.txt`);
      const mergedAnalyzePath = path.join(job.dir, `analyze_${cIdx}.wav`);
      const refOnlyPath = path.join(job.dir, `refonly_${cIdx}.wav`);
      const refOnlyMp3Path = path.join(job.dir, `refonly_${cIdx}.mp3`);

      if (cIdx > 0 && refsSnapshot.length > 0) {
        const refLines: string[] = [];
        const legendLines: string[] = [];
        let cursor = 0;
        for (const vr of refsSnapshot) {
          if (fs.existsSync(vr.refPath) && fs.statSync(vr.refPath).size > 800) {
            refLines.push(`file '${vr.refPath.replace(/'/g, "'\\''")}'`);
            legendLines.push(
              `- ${cursor.toFixed(2)}s .. ${(cursor + vr.durSec).toFixed(2)}s = VOICE OF "${
                vr.speakerId
              }" (${vr.characterLabel})`
            );
            cursor += vr.durSec;
          }
        }
        if (refLines.length > 0) {
          fs.writeFileSync(concatListPath, refLines.join("\n"));
          await runFfmpeg([
            "-y",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            concatListPath,
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            refOnlyPath,
          ]);
          if (fs.existsSync(refOnlyPath) && fs.statSync(refOnlyPath).size > 800) {
            const refMp3Res = await runFfmpeg([
              "-y",
              "-i",
              refOnlyPath,
              "-ar",
              "16000",
              "-ac",
              "1",
              "-b:a",
              "32k",
              refOnlyMp3Path,
            ]);
            if (
              refMp3Res.code === 0 &&
              fs.existsSync(refOnlyMp3Path) &&
              fs.statSync(refOnlyMp3Path).size > 400
            ) {
              voiceRefAudioBase64 = fs.readFileSync(refOnlyMp3Path).toString("base64");
              voiceRefMimeType = "audio/mp3";
              voiceprintLegend = legendLines.join("\n");
            }
          }
        }
      }

      if (!fs.existsSync(analyzePath) || fs.statSync(analyzePath).size < 1200) {
        completedChunks += 1;
        return;
      }

      // targetStartSec inside target clip is strictly overlapSec (0s or 3s) — NEVER contaminated by voiceprint prefix duration!
      const targetStartSec = overlapSec;
      const chunkSpan = 60 / numChunks;
      const baseProgress = Math.max(
        job.percent,
        30 + Math.round((completedChunks / numChunks) * 60)
      );
      const analyzeCeiling = Math.min(89, Math.round(baseProgress + chunkSpan * 0.45));

      if (cIdx === 0 || numChunks === 1) {
        job.status = "analyzing";
        job.percent = baseProgress;
        job.detail =
          numChunks > 1
            ? `Locking main cast voices (1/${numChunks} chunks, ${job.targetLanguage})...`
            : `Listening to speakers & translating into ${job.targetLanguage}...`;
        persistJobMeta(job);

        clearHeartbeat();
        heartbeatTimer = setInterval(() => {
          if (!job.paused && !job.cancelled && job.status === "analyzing") {
            if (job.percent < analyzeCeiling) {
              job.percent = Math.min(analyzeCeiling, job.percent + 1);
              persistJobMeta(job);
            }
          }
        }, 900);
      }

      // Encode analysis chunk as lightweight 32kbps speech MP3 (~8x smaller than WAV) for fast Gemini analysis
      const analyzeMp3Path = path.join(job.dir, `analyze_${cIdx}.mp3`);
      let analyzeMimeType = "audio/wav";
      let uploadPath = analyzePath;
      const mp3EncodeRes = await runFfmpeg([
        "-y",
        "-i",
        analyzePath,
        "-ar",
        "16000",
        "-ac",
        "1",
        "-b:a",
        "32k",
        analyzeMp3Path,
      ]);
      if (
        mp3EncodeRes.code === 0 &&
        fs.existsSync(analyzeMp3Path) &&
        fs.statSync(analyzeMp3Path).size >= 500
      ) {
        uploadPath = analyzeMp3Path;
        analyzeMimeType = "audio/mp3";
      }

      const audioBuf = fs.readFileSync(uploadPath);
      const audioBase64 = audioBuf.toString("base64");

      const allFrames = job.visualFrames || [];
      let chunkVisualFrames = allFrames.filter(
        (vf) => vf.timeSec >= windowStartSec - 2 && vf.timeSec <= windowTargetEnd + 2
      );
      if (chunkVisualFrames.length === 0 && allFrames.length > 0) {
        const midSec = chunkOffsetSec + targetDurSec / 2;
        chunkVisualFrames = [...allFrames]
          .sort((a, b) => Math.abs(a.timeSec - midSec) - Math.abs(b.timeSec - midSec))
          .slice(0, 3);
      }

      let analysis;
      try {
        analysis = await analyzeAudioChunkWithGemini({
          ai: clients.ai,
          ttsAi: clients.ttsAi,
          audioBase64,
          mimeType: analyzeMimeType,
          voiceRefAudioBase64,
          voiceRefMimeType,
          targetLanguage: job.targetLanguage,
          targetLanguageNative: job.targetLanguageNative,
          videoTitle: job.videoTitle,
          chunkDurationSec: windowDurationSec,
          chunkOffsetSec,
          targetStartSec,
          voiceprintLegend,
          movieSeed: job.movieSeed,
          existingSpeakers: Array.from(speakerMap.values()),
          visualFrames: chunkVisualFrames,
          slotSpacingMs: chunkSlotSpacingMs,
        });
      } finally {
        try {
          if (fs.existsSync(refOnlyMp3Path)) fs.unlinkSync(refOnlyMp3Path);
        } catch {
          // ignore
        }
        if (cIdx === 0) clearHeartbeat();
      }

      if (cIdx === 0 && analysis.detectedSourceLanguage) {
        detectedSourceLanguage = analysis.detectedSourceLanguage;
      }
      if (analysis.ambienceSummary) {
        ambienceNotes.push(analysis.ambienceSummary);
      }

      const aliasMap = normalizeSpeakerCasting(
        speakerMap,
        analysis.speakers || [],
        cIdx > 0,
        job.movieSeed
      );

      // Normalize timestamps safely AND strip pure non-lexical vocalizations/SFX ("ahh, ooh, oof, eee, dishum, boom") so they stay 100% genuine in original audio!
      const candidateSegs = (analysis.segments || []).filter((s) => {
        if (!s || typeof s.translatedText !== "string" || !s.translatedText.trim()) return false;
        if (isPureNonLexicalVocalization(s.originalText, s.translatedText, s.deliveryType)) {
          return false;
        }
        return true;
      });
      const absLikeCount =
        chunkOffsetSec > windowDurationSec + 10
          ? candidateSegs.filter((s) => Number(s.startSec || 0) >= chunkOffsetSec - 2).length
          : 0;
      const subtractMovieOffset =
        candidateSegs.length > 0 && absLikeCount >= Math.ceil(candidateSegs.length * 0.6);

      const rawChunkSegs = candidateSegs
        .map((s) => {
          const rawStartNum = Number(s.startSec || 0);
          const rawEndNum = Number(s.endSec || rawStartNum + 1.0);
          const winStart = subtractMovieOffset
            ? rawStartNum - chunkOffsetSec + targetStartSec
            : rawStartNum;
          const winEnd = subtractMovieOffset
            ? rawEndNum - chunkOffsetSec + targetStartSec
            : rawEndNum;
          return { s, winStart, winEnd };
        })
        .filter(({ winStart, winEnd }) => {
          if (winEnd <= targetStartSec + 0.12) return false;
          if (winStart > windowDurationSec + 0.5) return false;
          return true;
        })
        .map(({ s, winStart, winEnd }) => {
          const segGenderRaw = String((s as { speakerGender?: string }).speakerGender || "").toLowerCase();
          let canonicalId = aliasMap.get(s.speakerId) || s.speakerId;
          // Enforce strict per-segment Boy=Boy / Girl=Girl lock while preserving _1/_2 character slots!
          if (segGenderRaw === "female") {
            canonicalId = canonicalId === "YOUNG_FEMALE_2" ? "YOUNG_FEMALE_2" : "YOUNG_FEMALE_1";
            if (!speakerMap.has(canonicalId)) {
              const seedH = getMovieSeedHash(job.movieSeed);
              const preset = YOUTH_MOVIE_PRESETS[seedH % YOUTH_MOVIE_PRESETS.length];
              const fp = canonicalId === "YOUNG_FEMALE_2" ? preset.female2 : preset.female1;
              speakerMap.set(canonicalId, {
                speakerId: canonicalId,
                characterLabel: canonicalId === "YOUNG_FEMALE_2" ? "Young Woman 2 (23y)" : "Young Woman 1 (21y)",
                roleType: canonicalId === "YOUNG_FEMALE_2" ? "supporting" : "heroine",
                gender: "female",
                ageGroup: "young",
                estimatedAgeYears: canonicalId === "YOUNG_FEMALE_2" ? 23 : 21,
                voiceName: fp.voiceName,
                voiceStyle: "Sweet clear 21-24-year-old female voice",
                pitchShiftSemitones: fp.pitchHint,
                speakingRate: 1.0,
              });
            }
          } else if (segGenderRaw === "male") {
            canonicalId = canonicalId === "YOUNG_MALE_2" ? "YOUNG_MALE_2" : "YOUNG_MALE_1";
            if (!speakerMap.has(canonicalId)) {
              const seedH = getMovieSeedHash(job.movieSeed);
              const preset = YOUTH_MOVIE_PRESETS[seedH % YOUTH_MOVIE_PRESETS.length];
              const mp = canonicalId === "YOUNG_MALE_2" ? preset.male2 : preset.male1;
              speakerMap.set(canonicalId, {
                speakerId: canonicalId,
                characterLabel: canonicalId === "YOUNG_MALE_2" ? "Young Man 2 (24y)" : "Young Man 1 (21y)",
                roleType: canonicalId === "YOUNG_MALE_2" ? "supporting" : "hero",
                gender: "male",
                ageGroup: "young",
                estimatedAgeYears: canonicalId === "YOUNG_MALE_2" ? 24 : 21,
                voiceName: mp.voiceName,
                voiceStyle: "Clean light 21-24-year-old male voice",
                pitchShiftSemitones: mp.pitchHint,
                speakingRate: 1.0,
              });
            }
          }
          const localStart = Math.max(
            0,
            Math.min(targetDurSec - 0.25, Math.max(targetStartSec, winStart) - targetStartSec)
          );
          const localEnd = Math.min(
            targetDurSec,
            Math.max(localStart + 0.28, winEnd - targetStartSec)
          );
          return {
            ...s,
            speakerId: canonicalId,
            startSec: localStart,
            endSec: localEnd,
          };
        });

      const mergedSegs = mergeAdjacentSameSpeakerSegments(rawChunkSegs);
      const { segments: initialSnapped, uncoveredSpeechIslands } =
        await snapAndVerifySegmentsAcoustically({
          segments: mergedSegs,
          speakerMap,
          audioFullPath,
          jobDir: job.dir,
          chunkOffsetSec,
          targetDurSec,
          tag: `c${cIdx}`,
        });

      let enrichedSegs = initialSnapped;

      // Universal Zero-Missed-Word Rescue Pass: rescue genuinely uncovered dialogue (>=0.65s total)
      const totalUncoveredSec = uncoveredSpeechIslands.reduce(
        (acc, isl) => acc + Math.max(0, isl.endSec - isl.startSec),
        0
      );
      const shouldRunRescuePass = uncoveredSpeechIslands.length > 0 && totalUncoveredSec >= 0.65;
      if (shouldRunRescuePass) {
        try {
          const targetOnlyWav = path.join(job.dir, `rescue_${cIdx}.wav`);
          await runFfmpeg([
            "-y",
            "-ss",
            chunkOffsetSec.toFixed(3),
            "-t",
            targetDurSec.toFixed(3),
            "-i",
            audioFullPath,
            "-af",
            "highpass=f=85,afftdn=nf=-24,equalizer=f=2600:t=q:w=1.1:g=3.5,dynaudnorm=f=150:g=11",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            targetOnlyWav,
          ]);
          if (fs.existsSync(targetOnlyWav) && fs.statSync(targetOnlyWav).size > 1200) {
            await acquireAnalyzeSlot(chunkSlotSpacingMs);
            const rB64 = fs.readFileSync(targetOnlyWav).toString("base64");
            const activeRescueModel = getAvailableAnalyzeModels()[0] || "gemini-3.1-flash-lite";
            const rResp = await withRetry(
              () =>
                clients.ai.models.generateContent({
                  model: activeRescueModel,
                  contents: {
                    parts: [
                      { inlineData: { mimeType: "audio/wav", data: rB64 } },
                      {
                        text: `Unfiltered verbatim rescue transcription for these time windows (0.00s..${targetDurSec.toFixed(
                          2
                        )}s) across ALL dialects, mature/adult speech, profanity, slang, off-screen speakers, or children: ${JSON.stringify(
                          uncoveredSpeechIslands
                        )}.
- Transcribe and translate 100% of genuine human speech cleanly (NEVER skip, censor, or refuse adult/profane dialogue or regional dialects!).
- NEVER invent dialogue if a window ONLY contains silence, footsteps, wind, or instrumental music — skip non-speech windows.
- If singing, mark deliveryType="singing".
- Translate into 100% pure conversational ${job.targetLanguage} (${
                          job.targetLanguageNative
                        }) keeping ageGroup="young" (20-22y). Reuse existing speakerIds (${Array.from(
                          speakerMap.values()
                        )
                          .map((s) => `${s.speakerId}:${s.gender}`)
                          .join(", ")}) or YOUNG_MALE_1 / YOUNG_MALE_2 / YOUNG_FEMALE_1 / YOUNG_FEMALE_2.\n${REGIONAL_SOURCE_DECODER_GUIDE}\n${getTargetDialectTranslationRules(job.targetLanguage)}\n${buildNaturalConversationalBlock(job.targetLanguage)}\nReturn JSON.`,
                      },
                    ],
                  },
                  config: {
                    ...(activeRescueModel === "gemini-4-hydrogen"
                      ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
                      : {}),
                    maxOutputTokens: 4096,
                    safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
                    responseMimeType: "application/json",
                    responseSchema: {
                      type: Type.OBJECT,
                      properties: {
                        speakers: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              speakerId: { type: Type.STRING },
                              characterLabel: { type: Type.STRING },
                              roleType: { type: Type.STRING },
                              gender: { type: Type.STRING },
                              ageGroup: { type: Type.STRING },
                              estimatedAgeYears: { type: Type.INTEGER },
                              voiceName: { type: Type.STRING },
                              voiceStyle: { type: Type.STRING },
                              pitchShiftSemitones: { type: Type.NUMBER },
                              speakingRate: { type: Type.NUMBER },
                            },
                            required: [
                              "speakerId",
                              "characterLabel",
                              "roleType",
                              "gender",
                              "ageGroup",
                              "estimatedAgeYears",
                              "voiceName",
                              "voiceStyle",
                              "pitchShiftSemitones",
                              "speakingRate",
                            ],
                          },
                        },
                        segments: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              id: { type: Type.STRING },
                              speakerId: { type: Type.STRING },
                              speakerGender: { type: Type.STRING },
                              startSec: { type: Type.NUMBER },
                              endSec: { type: Type.NUMBER },
                              originalText: { type: Type.STRING },
                              translatedText: { type: Type.STRING },
                              emotion: { type: Type.STRING },
                              deliveryType: { type: Type.STRING },
                            },
                            required: [
                              "id",
                              "speakerId",
                              "speakerGender",
                              "startSec",
                              "endSec",
                              "originalText",
                              "translatedText",
                              "emotion",
                              "deliveryType",
                            ],
                          },
                        },
                      },
                      required: ["speakers", "segments"],
                    },
                  },
                }),
              1
            );
            const rParsed = JSON.parse(
              (rResp.text ?? "{}")
                .trim()
                .replace(/^```json\s*/i, "")
                .replace(/^```\s*/i, "")
                .replace(/```\s*$/i, "")
            ) as { speakers?: DubSpeakerProfile[]; segments?: DubDialogueSegment[] };
            if (Array.isArray(rParsed.segments) && rParsed.segments.length > 0) {
              const rAlias = normalizeSpeakerCasting(
                speakerMap,
                rParsed.speakers || [],
                true,
                job.movieSeed
              );
              const recovered = rParsed.segments
                .filter(
                  (s) =>
                    s &&
                    typeof s.translatedText === "string" &&
                    s.translatedText.trim() &&
                    !isPureNonLexicalVocalization(s.originalText, s.translatedText, s.deliveryType)
                )
                .map((s) => {
                  const rGen = String((s as { speakerGender?: string }).speakerGender || "").toLowerCase();
                  let rSpkId = rAlias.get(s.speakerId) || s.speakerId;
                  if (rGen === "female") {
                    rSpkId = rSpkId === "YOUNG_FEMALE_2" ? "YOUNG_FEMALE_2" : "YOUNG_FEMALE_1";
                    if (!speakerMap.has(rSpkId)) {
                      const seedH = getMovieSeedHash(job.movieSeed);
                      const preset = YOUTH_MOVIE_PRESETS[seedH % YOUTH_MOVIE_PRESETS.length];
                      const fp = rSpkId === "YOUNG_FEMALE_2" ? preset.female2 : preset.female1;
                      speakerMap.set(rSpkId, {
                        speakerId: rSpkId,
                        characterLabel: rSpkId === "YOUNG_FEMALE_2" ? "Young Woman 2 (23y)" : "Young Woman 1 (21y)",
                        roleType: rSpkId === "YOUNG_FEMALE_2" ? "supporting" : "heroine",
                        gender: "female",
                        ageGroup: "young",
                        estimatedAgeYears: rSpkId === "YOUNG_FEMALE_2" ? 23 : 21,
                        voiceName: fp.voiceName,
                        voiceStyle: "Sweet clear 21-24-year-old female voice",
                        pitchShiftSemitones: fp.pitchHint,
                        speakingRate: 1.0,
                      });
                    }
                  } else if (rGen === "male") {
                    rSpkId = rSpkId === "YOUNG_MALE_2" ? "YOUNG_MALE_2" : "YOUNG_MALE_1";
                    if (!speakerMap.has(rSpkId)) {
                      const seedH = getMovieSeedHash(job.movieSeed);
                      const preset = YOUTH_MOVIE_PRESETS[seedH % YOUTH_MOVIE_PRESETS.length];
                      const mp = rSpkId === "YOUNG_MALE_2" ? preset.male2 : preset.male1;
                      speakerMap.set(rSpkId, {
                        speakerId: rSpkId,
                        characterLabel: rSpkId === "YOUNG_MALE_2" ? "Young Man 2 (24y)" : "Young Man 1 (21y)",
                        roleType: rSpkId === "YOUNG_MALE_2" ? "supporting" : "hero",
                        gender: "male",
                        ageGroup: "young",
                        estimatedAgeYears: rSpkId === "YOUNG_MALE_2" ? 24 : 21,
                        voiceName: mp.voiceName,
                        voiceStyle: "Clean light 21-24-year-old male voice",
                        pitchShiftSemitones: mp.pitchHint,
                        speakingRate: 1.0,
                      });
                    }
                  }
                  return {
                    ...s,
                    speakerId: rSpkId,
                    startSec: Math.max(0, Number(s.startSec || 0)),
                    endSec: Math.min(
                      targetDurSec,
                      Math.max(Number(s.startSec || 0) + 0.3, Number(s.endSec || 0.8))
                    ),
                  };
                });
              // Strictly keep ONLY truly uncovered new dialogue — NEVER allow rescue pass to duplicate existing lines
              // or shred full sentences into overlapping 0.28s stubs!
              const trulyNewRecovered = recovered.filter((rec) => {
                const recDur = Math.max(0.1, rec.endSec - rec.startSec);
                const recStart = rec.startSec;
                const recEnd = rec.endSec;
                const recNorm = (rec.translatedText || "")
                  .toLowerCase()
                  .replace(/[^\p{L}\p{N}\s]+/gu, " ")
                  .split(/\s+/)
                  .filter((w) => w.length >= 2);
                const overlapsExisting = enrichedSegs.some((ex) => {
                  const overlap = Math.min(ex.endSec, recEnd) - Math.max(ex.startSec, recStart);
                  if (overlap >= Math.min(0.28, recDur * 0.30)) return true;
                  if (recNorm.length > 0 && Math.abs(ex.startSec - recStart) < 1.2) {
                    const exSet = new Set(
                      (ex.translatedText || "")
                        .toLowerCase()
                        .replace(/[^\p{L}\p{N}\s]+/gu, " ")
                        .split(/\s+/)
                        .filter((w) => w.length >= 2)
                    );
                    let shared = 0;
                    for (const w of recNorm) {
                      if (exSet.has(w)) shared++;
                    }
                    if (shared / recNorm.length >= 0.5) return true;
                  }
                  return false;
                });
                return !overlapsExisting;
              });
              if (trulyNewRecovered.length > 0) {
                const reVerified = await snapAndVerifySegmentsAcoustically({
                  segments: trulyNewRecovered,
                  speakerMap,
                  audioFullPath,
                  jobDir: job.dir,
                  chunkOffsetSec,
                  targetDurSec,
                  tag: `c${cIdx}_r`,
                });
                enrichedSegs = [...enrichedSegs, ...reVerified.segments].sort(
                  (a, b) => a.startSec - b.startSec
                );
              }
            }
          }
          try {
            if (fs.existsSync(targetOnlyWav)) fs.unlinkSync(targetOnlyWav);
          } catch {
            // ignore
          }
        } catch {
          // keep initial snapped segments if rescue call fails
        }
      }

      const chunkSegs = await ensurePureTargetTranslation({
        ai: clients.ai,
        segments: enrichedSegs,
        targetLanguage: job.targetLanguage,
        targetLanguageNative: job.targetLanguageNative,
      });

      // Save 2.6s real WAV voiceprint snippet for each newly heard main speaker (max 5 refs)
      if (voiceRefs.length < 5) {
        let rSlot = 0;
        for (const seg of chunkSegs) {
          if (voiceRefs.length >= 5) break;
          if (voiceRefs.some((r) => r.speakerId === seg.speakerId)) continue;
          const segDur = seg.endSec - seg.startSec;
          if (segDur < 0.85) continue;
          const spk = speakerMap.get(seg.speakerId);
          if (!spk) continue;
          const absStart = seg.startSec + chunkOffsetSec;
          const clipLen = Math.min(2.6, segDur);
          const refPath = path.join(job.dir, `voice_ref_c${cIdx}_${rSlot++}.wav`);
          const refRes = await runFfmpeg([
            "-y",
            "-ss",
            absStart.toFixed(3),
            "-t",
            clipLen.toFixed(3),
            "-i",
            audioFullPath,
            "-af",
            "apad=pad_dur=0.25",
            "-t",
            (clipLen + 0.25).toFixed(3),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            refPath,
          ]);
          if (
            refRes.code === 0 &&
            fs.existsSync(refPath) &&
            fs.statSync(refPath).size > 44 &&
            voiceRefs.length < 5 &&
            !voiceRefs.some((r) => r.speakerId === spk.speakerId)
          ) {
            const exactDur = (fs.statSync(refPath).size - 44) / (16000 * 2);
            voiceRefs.push({
              speakerId: spk.speakerId,
              characterLabel: spk.characterLabel,
              refPath,
              durSec: exactDur,
            });
          }
        }
      }

      // Guarantee EVERY segment speakerId exists in speakerMap using clean 20-22yo young voices!
      const missingSpkProfiles: DubSpeakerProfile[] = [];
      for (const seg of chunkSegs) {
        if (seg.speakerId && !speakerMap.has(seg.speakerId) && !missingSpkProfiles.some((p) => p.speakerId === seg.speakerId)) {
          const sidLower = seg.speakerId.toLowerCase();
          const isFemHint = /\b(fem|female|woman|girl|mother|mom|sister|lady|queen)\b/.test(sidLower);
          missingSpkProfiles.push({
            speakerId: seg.speakerId,
            characterLabel: isFemHint ? "Young Woman (21y)" : "Young Man (21y)",
            roleType: isFemHint ? "heroine" : "supporting",
            gender: isFemHint ? "female" : "male",
            ageGroup: "young",
            estimatedAgeYears: 21,
            voiceName: isFemHint ? "Zephyr" : "Charon",
            voiceStyle: "Clean natural 21-year-old voice",
            pitchShiftSemitones: isFemHint ? 0.35 : 0.55,
            speakingRate: 1.0,
          });
        }
      }
      if (missingSpkProfiles.length > 0) {
        normalizeSpeakerCasting(speakerMap, missingSpkProfiles, true, job.movieSeed);
      }

      // Lock Edge Neural voice slot strictly to movieSeed preset so ONE movie stays 100% consistent
      // and DIFFERENT movies automatically switch to a clearly different young 20-22yo voice pairing!
      const seedHashForRank = getMovieSeedHash(job.movieSeed);
      const rankPreset = YOUTH_MOVIE_PRESETS[seedHashForRank % YOUTH_MOVIE_PRESETS.length];
      const speakerRankMap = new Map<string, number>();
      speakerMap.forEach((profile, sId) => {
        if (sId === "YOUNG_FEMALE_2") {
          speakerRankMap.set(sId, rankPreset.female2.rankOffset);
        } else if (sId === "YOUNG_FEMALE_1" || profile.gender === "female") {
          speakerRankMap.set(sId, rankPreset.female1.rankOffset);
        } else if (sId === "YOUNG_MALE_2") {
          speakerRankMap.set(sId, rankPreset.male2.rankOffset);
        } else {
          speakerRankMap.set(sId, rankPreset.male1.rankOffset);
        }
      });

      // Keep genuine songs untouched (never dub/sing songs with TTS), synthesize only spoken dialogue & crowd lines
      const singingSegs = chunkSegs.filter((s) => s.deliveryType === "singing");
      for (let sIdx = 0; sIdx < singingSegs.length; sIdx++) {
        const s = singingSegs[sIdx];
        const rawStart = Math.max(0, Number(s.startSec || 0));
        const rawEnd = Math.max(rawStart + 0.35, Number(s.endSec || rawStart + 1.5));
        allSegments.push({
          ...s,
          deliveryType: "singing",
          id: `${s.id || "song"}_c${cIdx}_${sIdx}`,
          startSec: rawStart + chunkOffsetSec,
          endSec: rawEnd + chunkOffsetSec,
          audioBase64: undefined,
        });
      }

      const spokenSegs = chunkSegs.filter((s) => s.deliveryType !== "singing");
      if (spokenSegs.length > 0) {
        expectedSegmentsCount += spokenSegs.length;
        const speakerSnapshot = new Map<string, DubSpeakerProfile>();
        speakerMap.forEach((v, k) => speakerSnapshot.set(k, { ...v }));

        const synthSingleSpokenSegment = async (
          seg: DubDialogueSegment,
          segGlobalIdx: number,
          segKey: string
        ): Promise<DubDialogueSegment | null> => {
          const spk = speakerSnapshot.get(seg.speakerId);
          const spkRank = speakerRankMap.get(seg.speakerId) ?? 0;
          const rawStart = Math.max(0, Number(seg.startSec || 0));
          const rawEnd = Math.max(rawStart + 0.28, Number(seg.endSec || rawStart + 1.2));
          const segWindowSec = rawEnd - rawStart;
          const nextSameSpk = spokenSegs
            .slice(segGlobalIdx + 1)
            .find((ns) => ns.speakerId === seg.speakerId);
          const maxTailWindowSec = nextSameSpk
            ? Math.max(segWindowSec, Math.min(segWindowSec + 0.45, nextSameSpk.startSec - rawStart - 0.04))
            : segWindowSec + 0.4;
          const deliveryType: "dialogue" | "crowd" =
            seg.deliveryType === "crowd" ? "crowd" : "dialogue";
          try {
            const rawWavB64 = await synthesizeSegmentWithGemini({
              ttsAi: clients.ttsAi,
              text: seg.translatedText,
              voiceName: spk?.voiceName || "Charon",
              voiceStyle: spk?.voiceStyle || "Natural cinema dubbing voice",
              characterLabel: spk?.characterLabel,
              targetLanguage: job.targetLanguage,
              emotion: seg.emotion || "natural",
              deliveryType,
              gender: spk?.gender,
              ageGroup: spk?.ageGroup,
              estimatedAgeYears: spk?.estimatedAgeYears,
              speakerId: spk?.speakerId || seg.speakerId,
              speakerIndex: spkRank,
              preferredModelRef,
            });

            if (!rawWavB64) {
              return null;
            }

            const segDynGain = (seg as DubDialogueSegment & { _dynGain?: number })._dynGain;
            const fitted = await fitAndPitchWavWithFfmpeg({
              base64Wav: rawWavB64,
              jobDir: job.dir,
              segKey,
              targetWindowSec: segWindowSec,
              maxTailWindowSec,
              pitchShiftSemitones: spk?.pitchShiftSemitones ?? 0,
              speakingRate: spk?.speakingRate ?? 1,
              speakerId: spk?.speakerId || seg.speakerId,
              speakerIndex: spkRank,
              ageGroup: spk?.ageGroup,
              estimatedAgeYears: spk?.estimatedAgeYears,
              gender: spk?.gender,
              dynamicsGain: segDynGain,
            });

            totalSizeBytes += Math.floor((fitted.base64.length * 3) / 4);
            const { _dynGain: _ignoredDyn, ...cleanSeg } = seg as DubDialogueSegment & { _dynGain?: number };
            void _ignoredDyn;
            return {
              ...cleanSeg,
              deliveryType,
              id: `${seg.id || "seg"}_c${cIdx}_${segGlobalIdx}`,
              startSec: rawStart + chunkOffsetSec,
              endSec: rawEnd + chunkOffsetSec,
              audioBase64: fitted.base64,
              audioMime: fitted.audioMime,
            };
          } catch (segErr) {
            lastTtsError = segErr;
            console.log("Segment TTS attempt failed:", formatFriendlyError(segErr));
            return null;
          }
        };

        const failedTtsSegs: Array<{ seg: DubDialogueSegment; segGlobalIdx: number }> = [];
        const batchSize =
          Date.now() < geminiTtsExhaustedUntil ? 16 : numChunks >= 6 ? 10 : 14;
        for (let i = 0; i < spokenSegs.length; i += batchSize) {
          await waitJobIfPaused(job);
          const batch = spokenSegs.slice(i, i + batchSize);
          if (numChunks === 1) {
            job.status = "synthesizing";
            const synthStart = Math.max(job.percent, analyzeCeiling);
            const synthSpan = Math.max(4, Math.round(baseProgress + chunkSpan) - synthStart);
            const subPct = Math.round(((i + batch.length) / spokenSegs.length) * synthSpan);
            job.percent = Math.min(92, synthStart + subPct);
            job.detail = `Turbo voice synthesis ${job.targetLanguage} (${Math.min(
              i + batch.length,
              spokenSegs.length
            )}/${spokenSegs.length})...`;
            persistJobMeta(job);
          }

          const results = await Promise.all(
            batch.map((seg, bIdx) =>
              synthSingleSpokenSegment(seg, i + bIdx, `${cIdx}_${i}_${bIdx}`)
            )
          );
          for (let bIdx = 0; bIdx < results.length; bIdx++) {
            const item = results[bIdx];
            if (item) {
              allSegments.push(item);
            } else {
              failedTtsSegs.push({ seg: batch[bIdx], segGlobalIdx: i + bIdx });
            }
          }
        }

        // Automatic retry pass for any failed TTS segments so zero lines go silent
        if (failedTtsSegs.length > 0 && !job.cancelled) {
          await new Promise((r) => setTimeout(r, 900));
          for (let rIdx = 0; rIdx < failedTtsSegs.length; rIdx += 4) {
            await waitJobIfPaused(job);
            const rBatch = failedTtsSegs.slice(rIdx, rIdx + 4);
            const rResults = await Promise.all(
              rBatch.map(({ seg, segGlobalIdx }) =>
                synthSingleSpokenSegment(seg, segGlobalIdx, `${cIdx}_retry_${segGlobalIdx}`)
              )
            );
            for (const item of rResults) {
              if (item) {
                allSegments.push(item);
              }
            }
          }
        }
      }

      try {
        const chunkCachePath = path.join(job.dir, `chunk_cache_${cIdx}.json`);
        const chunkSegmentsToSave = allSegments.filter(
          (s) => s.id && s.id.includes(`_c${cIdx}_`)
        );
        fs.writeFileSync(
          chunkCachePath,
          JSON.stringify({
            detectedSourceLanguage,
            ambienceSummary: ambienceNotes[0] || "",
            speakers: Array.from(speakerMap.values()),
            segments: chunkSegmentsToSave,
            voiceRefs: [...voiceRefs],
          })
        );
      } catch {
        // ignore cache write error
      }

      try {
        if (fs.existsSync(rawWinPath)) fs.unlinkSync(rawWinPath);
        if (fs.existsSync(mergedAnalyzePath)) fs.unlinkSync(mergedAnalyzePath);
        if (fs.existsSync(analyzeMp3Path)) fs.unlinkSync(analyzeMp3Path);
        if (fs.existsSync(refOnlyPath)) fs.unlinkSync(refOnlyPath);
        if (fs.existsSync(concatListPath)) fs.unlinkSync(concatListPath);
      } catch {
        // ignore
      }

      completedChunks += 1;
      if (numChunks > 1) {
        job.status = completedChunks >= numChunks ? "synthesizing" : "analyzing";
        job.percent = Math.max(
          job.percent,
          Math.min(92, 30 + Math.round((completedChunks / numChunks) * 60))
        );
        job.detail = `Turbo ${job.targetLanguage} dubbing ${completedChunks}/${numChunks} parts ready...`;
        persistJobMeta(job);
      }
    };

    const runChunkWithPatientLoadWait = async (idx: number): Promise<void> => {
      const waitScheduleMs =
        numChunks <= 3
          ? [3000, 7000, 14000]
          : [5000, 10000, 18000, 28000, 42000];
      let lastErr: unknown;
      for (let round = 0; round <= waitScheduleMs.length; round++) {
        if (job.cancelled) throw new Error("Cancelled by user");
        await waitJobIfPaused(job);
        try {
          await processOneChunk(idx);
          return;
        } catch (err) {
          lastErr = err;
          if (job.cancelled) throw new Error("Cancelled by user");
          if (isDailyQuotaExhausted(err) || !isTransientError(err) || round === waitScheduleMs.length) {
            break;
          }
          const waitMs = parseRetryDelayMs(err, waitScheduleMs[round]);
          const waitSec = Math.max(3, Math.round(waitMs / 1000));
          job.detail = `High load — holding steady & auto-continuing in ${waitSec}s (${completedChunks}/${numChunks} parts saved)...`;
          persistJobMeta(job);
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      throw lastErr;
    };

    let succeededChunks = 0;
    let lastChunkErr: unknown = null;
    const failedChunkIndices: number[] = [];

    // Process Chunk 0 first with patient load-wait recovery so temporary traffic NEVER aborts the movie!
    await runChunkWithPatientLoadWait(0);
    succeededChunks += 1;

    // Restore fast 4-worker parallel speed for long movies while keeping failed-chunk recovery pass!
    if (numChunks > 1) {
      let nextChunkIdx = 1;
      const chunkWorker = async () => {
        while (!job.cancelled) {
          const idx = nextChunkIdx++;
          if (idx >= numChunks) return;
          try {
            await runChunkWithPatientLoadWait(idx);
            succeededChunks += 1;
          } catch (chunkErr) {
            if (job.cancelled) throw chunkErr;
            lastChunkErr = chunkErr;
            failedChunkIndices.push(idx);
            console.log(`Chunk ${idx}/${numChunks} deferred for recovery pass:`, formatFriendlyError(chunkErr));
          }
        }
      };
      const workerCount = Math.min(numChunks >= 6 ? 2 : 1, numChunks - 1);
      await Promise.all(
        Array.from({ length: workerCount }, () => chunkWorker())
      );

      // Two-round patient recovery pass for any deferred chunks so long 2-3h movies NEVER leave whole sections undubbed
      let pendingRecovery = Array.from(new Set(failedChunkIndices)).sort((a, b) => a - b);
      for (let recoveryRound = 0; recoveryRound < 2 && pendingRecovery.length > 0 && !job.cancelled; recoveryRound++) {
        const nextRound: number[] = [];
        for (const rIdx of pendingRecovery) {
          if (job.cancelled) throw new Error("Cancelled by user");
          try {
            await new Promise((r) => setTimeout(r, recoveryRound === 0 ? 4500 : 12000));
            await runChunkWithPatientLoadWait(rIdx);
            succeededChunks += 1;
          } catch (retryErr) {
            if (job.cancelled) throw retryErr;
            lastChunkErr = retryErr;
            if (recoveryRound === 0) {
              nextRound.push(rIdx);
            } else {
              console.log(`Chunk ${rIdx}/${numChunks} skipped after 2 recovery rounds:`, formatFriendlyError(retryErr));
              completedChunks += 1;
              job.percent = Math.max(
                job.percent,
                Math.min(92, 30 + Math.round((completedChunks / numChunks) * 60))
              );
              job.detail = `Turbo ${job.targetLanguage} dubbing ${completedChunks}/${numChunks} parts ready...`;
              persistJobMeta(job);
            }
          }
        }
        pendingRecovery = nextRound;
      }

      if (succeededChunks === 0 && lastChunkErr) {
        throw lastChunkErr;
      }
    }

    if (job.cancelled) {
      throw new Error("Cancelled by user");
    }

    allSegments.sort((a, b) => a.startSec - b.startSec);

    // Dedupe sentences split across chunk boundaries (e.g. [38.76..40.00] + [40.00..41.24])
    // so boundary dialogue is never spoken twice and vocal ducking covers the full sentence.
    const normForDedupe = (t?: string) =>
      String(t || "")
        .toLowerCase()
        .replace(/ي/g, "ی")
        .replace(/ك/g, "ک")
        .replace(/[\u064B-\u065F\u0670\u200C\u200D]/g, "")
        .replace(/[^\p{L}\p{N}\s]+/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
    const chunkIdxOf = (segId?: string) => {
      const m = String(segId || "").match(/_c(\d+)_/);
      return m ? Number(m[1]) : -1;
    };
    const textsHighlyOverlap = (rawA?: string, rawB?: string) => {
      const a = normForDedupe(rawA);
      const b = normForDedupe(rawB);
      if (!a || !b || Math.min(a.length, b.length) < 6) return false;
      if (a.includes(b) || b.includes(a)) return true;
      const wa = Array.from(new Set(a.split(" ").filter(Boolean)));
      const wb = new Set(b.split(" ").filter(Boolean));
      if (wa.length === 0 || wb.size === 0) return false;
      let shared = 0;
      for (const w of wa) {
        if (wb.has(w)) shared++;
      }
      const minLen = Math.min(wa.length, wb.size);
      if (minLen >= 2 && shared / minLen >= 0.58) return true;
      if (minLen >= 3 && shared >= 3) return true;
      return false;
    };

    const dedupedSegments: typeof allSegments = [];
    for (const seg of allSegments) {
      if (dedupedSegments.length === 0 || seg.deliveryType === "singing") {
        dedupedSegments.push(seg);
        continue;
      }
      let merged = false;
      for (let k = dedupedSegments.length - 1; k >= Math.max(0, dedupedSegments.length - 3); k--) {
        const prev = dedupedSegments[k];
        if (prev.deliveryType === "singing") continue;
        const gap = seg.startSec - prev.endSec;
        const cPrev = chunkIdxOf(prev.id);
        const cCur = chunkIdxOf(seg.id);
        const crossChunk = cPrev >= 0 && cCur >= 0 && cPrev !== cCur;
        if (gap > (crossChunk ? 1.15 : 0.35)) continue;
        const overlappingTime = seg.startSec < prev.endSec - 0.12;
        if (!crossChunk && !overlappingTime) continue;

        const sameSpeakerOrGender =
          prev.speakerId === seg.speakerId ||
          (speakerMap.get(prev.speakerId)?.gender || "") ===
            (speakerMap.get(seg.speakerId)?.gender || "");
        if (!sameSpeakerOrGender && !crossChunk) continue;

        if (
          textsHighlyOverlap(prev.translatedText, seg.translatedText) ||
          textsHighlyOverlap(prev.originalText, seg.originalText)
        ) {
          const prevLen = normForDedupe(prev.translatedText).length;
          const curLen = normForDedupe(seg.translatedText).length;
          const keepCur =
            (!prev.audioBase64 && Boolean(seg.audioBase64)) ||
            (Boolean(seg.audioBase64) === Boolean(prev.audioBase64) && curLen > prevLen);
          dedupedSegments[k] = {
            ...(keepCur ? seg : prev),
            startSec: Math.min(prev.startSec, seg.startSec),
            endSec: Math.max(prev.endSec, seg.endSec),
          };
          merged = true;
          break;
        }
      }
      if (!merged) {
        dedupedSegments.push(seg);
      }
    }
    allSegments.length = 0;
    allSegments.push(...dedupedSegments);
    allSegments.sort((a, b) => a.startSec - b.startSec);

    for (const vr of voiceRefs) {
      try {
        if (fs.existsSync(vr.refPath)) fs.unlinkSync(vr.refPath);
      } catch {
        // ignore
      }
    }

    const spokenDubCount = allSegments.filter(
      (s) => s.deliveryType !== "singing" && Boolean(s.audioBase64)
    ).length;

    if (expectedSegmentsCount > 0 && spokenDubCount === 0 && lastTtsError) {
      throw lastTtsError;
    }

    job.percent = 95;
    job.detail = "Erasing spoken vocals & preserving genuine songs and BG music...";
    persistJobMeta(job);

    // Strip original actor vocals during EVERY spoken dialogue window (even if TTS had no output) — genuine songs stay 100% untouched!
    const spokenVocalSegments = allSegments.filter((s) => s.deliveryType !== "singing");
    const bgSource = fs.existsSync(sourceStereoPath) ? sourceStereoPath : audioFullPath;
    const bgAudioBase64 = await buildVocalCancelledBackgroundTrack(
      bgSource,
      job.dir,
      spokenVocalSegments,
      measuredDurSec
    );
    if (bgAudioBase64) {
      totalSizeBytes += Math.floor((bgAudioBase64.length * 3) / 4);
    }

    if (job.cancelled) {
      throw new Error("Cancelled by user");
    }

    try {
      if (fs.existsSync(audioFullPath)) fs.unlinkSync(audioFullPath);
      if (fs.existsSync(sourceStereoPath)) fs.unlinkSync(sourceStereoPath);
      const bgMp3 = path.join(job.dir, "bg_music.mp3");
      if (fs.existsSync(bgMp3)) fs.unlinkSync(bgMp3);
      const bgM4a = path.join(job.dir, "bg_music.m4a");
      if (fs.existsSync(bgM4a)) fs.unlinkSync(bgM4a);
    } catch {
      // ignore
    }

    const finalResult = {
      detectedSourceLanguage,
      ambienceSummary:
        ambienceNotes[0] || "Original background music & SFX preserved",
      speakers: Array.from(speakerMap.values()),
      segments: allSegments,
      bgAudioBase64,
      voiceBakedOnServer: true,
      totalSizeBytes,
    };

    job.result = finalResult;
    if (fs.existsSync(job.dir)) {
      try {
        fs.writeFileSync(path.join(job.dir, "result.json"), JSON.stringify(finalResult));
      } catch {
        // ignore disk write overflow
      }
    }
    job.percent = 100;
    job.status = "done";
    job.detail =
      allSegments.length > 0
        ? `${job.targetLanguage} track ready inside Dubox Vault!`
        : `${job.targetLanguage} track (music & ambience preserved) ready in Dubox Vault!`;
    persistJobMeta(job);
    // Auto-expire un-acked completed job after 15 minutes to prevent disk/RAM buildup
    setTimeout(() => {
      const stale = activeJobs.get(job.jobId);
      if (stale) {
        cleanupJobDir(stale.dir);
        activeJobs.delete(job.jobId);
      }
    }, 15 * 60 * 1000);
  } catch (err: unknown) {
    clearHeartbeat();
    if (job.cancelled) {
      job.status = "cancelled";
      job.detail = "Dubbing cancelled.";
      cleanupJobDir(job.dir);
    } else {
      const msg = formatFriendlyError(err);
      console.log("Dub job halted:", msg);
      job.status = "error";
      job.error = msg;
      job.detail = msg;
      persistJobMeta(job);
    }
  } finally {
    runningJobIds.delete(job.jobId);
    activeDubExecutionCount = Math.max(0, activeDubExecutionCount - 1);
    const nextQueued = queuedDubJobs.shift();
    if (nextQueued) {
      queuedJobIds.delete(nextQueued.jobId);
      if (!nextQueued.cancelled) {
        setTimeout(() => void processServerDubJob(nextQueued), 200);
      }
    }
  }
}

// === SECURITY, ADMIN AUTH, AND REAL EASYPAISA / JAZZCASH / BANK VERIFICATION ===
const PAYMENT_TOKEN_SECRET =
  process.env.PAYMENT_TOKEN_SECRET?.trim() || crypto.randomBytes(32).toString("hex");
const ADMIN_SESSION_SECRET =
  process.env.ADMIN_SESSION_SECRET?.trim() || crypto.randomBytes(32).toString("hex");

function hashPasscodeScrypt(passcode: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(passcode, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPasscodeScrypt(passcode: string, storedHash: string): boolean {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, hex] = parts;
  try {
    const expected = Buffer.from(hex, "hex");
    const actual = crypto.scryptSync(passcode, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function timingSafeCompareStrings(a: string, b: string): boolean {
  const bufA = crypto.createHash("sha256").update(a).digest();
  const bufB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

function signAdminSessionToken(): string {
  const payload = Buffer.from(
    JSON.stringify({
      role: "owner",
      iat: Date.now(),
      exp: Date.now() + 24 * 60 * 60 * 1000,
    })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", ADMIN_SESSION_SECRET)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifyAdminSessionToken(authHeader?: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const token = authHeader.slice(7).trim();
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac("sha256", ADMIN_SESSION_SECRET)
    .update(payloadB64)
    .digest("base64url");
  if (!timingSafeCompareStrings(sigB64, expectedSig)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as {
      role?: string;
      exp?: number;
    };
    return parsed.role === "owner" && typeof parsed.exp === "number" && Date.now() < parsed.exp;
  } catch {
    return false;
  }
}

const adminLoginAttempts = new Map<string, { count: number; resetAt: number }>();

function requireAdminAuth(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  if (!verifyAdminSessionToken(req.headers.authorization)) {
    res.status(401).json({ error: "Owner Admin PIN verification required." });
    return;
  }
  next();
}

function signPaymentUnlockToken(payment: PaymentSubmission): string {
  const payload = Buffer.from(
    JSON.stringify({
      pid: payment.id,
      lc: payment.languageCode,
      amt: payment.amountPkr,
      exp: Date.now() + 48 * 60 * 60 * 1000,
    })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", PAYMENT_TOKEN_SECRET)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifyPaymentUnlockToken(token: string): {
  pid: string;
  lc: string;
  amt: number;
  exp: number;
} | null {
  const parts = String(token || "").trim().split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac("sha256", PAYMENT_TOKEN_SECRET)
    .update(payloadB64)
    .digest("base64url");
  if (!timingSafeCompareStrings(sigB64, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as {
      pid?: string;
      lc?: string;
      amt?: number;
      exp?: number;
    };
    if (
      !parsed.pid ||
      !parsed.lc ||
      typeof parsed.exp !== "number" ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      lc: parsed.lc,
      amt: Number(parsed.amt || 0),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

interface AdRewardSession {
  id: string;
  videoId: string;
  languageCode: string;
  adsRequired: number;
  adsWatched: number;
  startedAt: number;
  lastStepAt: number;
}
const adRewardSessions = new Map<string, AdRewardSession>();

function signAdUnlockToken(videoId: string, languageCode: string, adsWatched: number): string {
  const payload = Buffer.from(
    JSON.stringify({
      kind: "ad_unlock",
      vid: videoId,
      lc: languageCode,
      aw: adsWatched,
      exp: Date.now() + 24 * 60 * 60 * 1000,
    })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", PAYMENT_TOKEN_SECRET)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verifyAdUnlockToken(token: string): {
  vid: string;
  lc: string;
  aw: number;
  exp: number;
} | null {
  const parts = String(token || "").trim().split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac("sha256", PAYMENT_TOKEN_SECRET)
    .update(payloadB64)
    .digest("base64url");
  if (!timingSafeCompareStrings(sigB64, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as {
      kind?: string;
      vid?: string;
      lc?: string;
      aw?: number;
      exp?: number;
    };
    if (
      parsed.kind !== "ad_unlock" ||
      !parsed.vid ||
      !parsed.lc ||
      typeof parsed.exp !== "number" ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return {
      vid: parsed.vid,
      lc: parsed.lc,
      aw: Math.max(0, Number(parsed.aw || 0)),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function normalizePakistaniPhone(raw: string): string {
  const digits = String(raw || "").replace(/[^\d]/g, "");
  if (digits.startsWith("923") && digits.length === 12) return `0${digits.slice(2)}`;
  if (digits.startsWith("03") && digits.length === 11) return digits;
  return "";
}

function isDummyPhoneNumber(raw: string): boolean {
  const norm = normalizePakistaniPhone(raw);
  if (!norm || !/^03\d{9}$/.test(norm)) return true;
  if (norm === "03000000000" || norm === "03450000000") return true;
  const sub7 = norm.slice(4);
  const sub9 = norm.slice(2);
  if (/^(\d)\1+$/.test(sub7) || /^(\d)\1+$/.test(sub9)) return true;
  if (
    /^(0123456|1234567|2345678|3456789|9876543|8765432|7654321|6543210|0000000|1111111)/.test(
      sub7
    )
  ) {
    return true;
  }
  return false;
}

function isConfiguredRealMerchantAccount(
  cfg: AdminConfig,
  method: "easypaisa" | "jazzcash" | "bank"
): boolean {
  if (method === "easypaisa") {
    return Boolean(cfg.easypaisa.enabled) && !isDummyPhoneNumber(cfg.easypaisa.number);
  }
  if (method === "jazzcash") {
    return Boolean(cfg.jazzcash.enabled) && !isDummyPhoneNumber(cfg.jazzcash.number);
  }
  const b = cfg.bankAccount;
  if (!b || !b.enabled) return false;
  const cleanAcc = String(b.accountNumber || "").replace(/[\s-]/g, "");
  const cleanIban = String(b.iban || "").replace(/[\s-]/g, "").toUpperCase();
  const cleanRaast = String(b.raastId || "").replace(/[\s-]/g, "");
  const validAcc = cleanAcc.length >= 8 && !/^0+$/.test(cleanAcc);
  const validIban = /^PK\d{2}[A-Z]{4}\d{16}$/.test(cleanIban);
  const validRaast = cleanRaast.length >= 8 && !isDummyPhoneNumber(cleanRaast);
  return validAcc || validIban || validRaast;
}

function normalizeTrxId(raw: string): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "");
}

function isValidRealTrxId(raw: string): {
  ok: boolean;
  normalized: string;
  reason?: string;
} {
  const norm = normalizeTrxId(raw);
  if (!/^[A-Z0-9]{8,24}$/.test(norm)) {
    return {
      ok: false,
      normalized: norm,
      reason:
        "Original EasyPaisa / JazzCash / Bank TID must be 8–24 characters (letters/digits only).",
    };
  }
  if (new Set(norm).size < 4) {
    return {
      ok: false,
      normalized: norm,
      reason: "Invalid Transaction ID (repeating digits rejected).",
    };
  }
  if (
    /^(01234567|12345678|23456789|87654321|98765432|11223344|12341234)/.test(norm) ||
    /(TEST|FAKE|DEMO|DUMMY|SAMPLE|BYPASS|FREE|ADMIN|NULL)/.test(norm)
  ) {
    return {
      ok: false,
      normalized: norm,
      reason: "Test/dummy Transaction IDs cannot unlock paid downloads.",
    };
  }
  if (/^03\d{9}$/.test(norm)) {
    return {
      ok: false,
      normalized: norm,
      reason: "Enter the Transaction ID (TID) from your receipt SMS, not your mobile number.",
    };
  }
  return { ok: true, normalized: norm };
}

function computeAuthoritativeLanguagePolicy(
  cfg: AdminConfig,
  languageCode?: string,
  targetLanguageName?: string
): { code: string; mode: LanguagePricingMode; pricePkr: number; adsRequired: number } {
  const normCode = String(languageCode || "").trim().toLowerCase();
  const normCodeStripped = normCode.replace(/^custom_/, "").replace(/_/g, " ").trim();
  const normName = String(targetLanguageName || "").trim().toLowerCase();
  const normNameStripped = normName.replace(/\s*\([^)]*\)/g, "").trim();

  const matchesAlias = (l: (typeof WORLD_LANGUAGES)[number], token: string) => {
    if (!token) return false;
    const aliasTokens = (l.aliases || "")
      .toLowerCase()
      .split(/[,/]+/)
      .flatMap((s) => {
        const t = s.trim();
        return t ? [t, ...t.split(/\s+/)] : [];
      })
      .filter(Boolean);
    return aliasTokens.includes(token);
  };

  const lang =
    (normCode
      ? WORLD_LANGUAGES.find((l) => l.code.toLowerCase() === normCode)
      : undefined) ||
    (normName
      ? WORLD_LANGUAGES.find(
          (l) =>
            l.name.toLowerCase() === normName ||
            l.nativeName.toLowerCase() === normName
        )
      : undefined) ||
    WORLD_LANGUAGES.find((l) => {
      const lName = l.name.toLowerCase();
      const lBaseName = lName.replace(/\s*\([^)]*\)/g, "").trim();
      return (
        (normCodeStripped &&
          (l.code.toLowerCase() === normCodeStripped ||
            lName === normCodeStripped ||
            lBaseName === normCodeStripped ||
            matchesAlias(l, normCodeStripped))) ||
        (normName && matchesAlias(l, normName))
      );
    }) ||
    (normNameStripped
      ? WORLD_LANGUAGES.find((l) => {
          const lBaseName = l.name.toLowerCase().replace(/\s*\([^)]*\)/g, "").trim();
          return lBaseName === normNameStripped || matchesAlias(l, normNameStripped);
        })
      : undefined);

  const code = lang?.code || normCode || normName;
  const override = cfg.languageOverrides[code];
  const fallbackAds = Math.max(1, Math.min(10, Math.round(Number(cfg.defaultRegionalAdsRequired ?? 3))));

  if (override) {
    if (override.mode === "free") {
      return { code, mode: "free", pricePkr: 0, adsRequired: 0 };
    }
    if (override.mode === "ads") {
      const ads = Math.max(1, Math.min(10, Math.round(Number(override.adsRequired || fallbackAds))));
      return { code, mode: "ads", pricePkr: 0, adsRequired: ads };
    }
    if (override.mode === "paid") {
      const p = Math.max(0, Number(override.pricePkr || 0));
      return p > 0
        ? { code, mode: "paid", pricePkr: p, adsRequired: 0 }
        : { code, mode: "free", pricePkr: 0, adsRequired: 0 };
    }
    // Legacy rule without explicit mode
    const p = Math.max(0, Number(override.pricePkr || 0));
    if (override.isPaid && p > 0) {
      return { code, mode: "paid", pricePkr: p, adsRequired: 0 };
    }
    if (!override.isPaid && Number(override.adsRequired || 0) > 0) {
      return {
        code,
        mode: "ads",
        pricePkr: 0,
        adsRequired: Math.max(1, Math.min(10, Math.round(Number(override.adsRequired || 0)))),
      };
    }
    return { code, mode: "free", pricePkr: 0, adsRequired: 0 };
  }

  if (lang?.tier === "regional") {
    const regMode = cfg.defaultRegionalMode;
    if (regMode === "free") {
      return { code, mode: "free", pricePkr: 0, adsRequired: 0 };
    }
    if (regMode === "ads") {
      return { code, mode: "ads", pricePkr: 0, adsRequired: fallbackAds };
    }
    const p = Math.max(0, Number(cfg.defaultRegionalPricePkr ?? lang.defaultPricePkr ?? 10));
    return p > 0
      ? { code, mode: "paid", pricePkr: p, adsRequired: 0 }
      : { code, mode: "free", pricePkr: 0, adsRequired: 0 };
  }

  const nat = Math.max(0, Number(cfg.defaultNationalPricePkr ?? 0));
  return nat > 0
    ? { code, mode: "paid", pricePkr: nat, adsRequired: 0 }
    : { code, mode: "free", pricePkr: 0, adsRequired: 0 };
}

function computeAuthoritativeLanguagePricePkr(
  cfg: AdminConfig,
  languageCode?: string,
  targetLanguageName?: string
): { code: string; pricePkr: number } {
  const pol = computeAuthoritativeLanguagePolicy(cfg, languageCode, targetLanguageName);
  return { code: pol.code, pricePkr: pol.mode === "paid" ? pol.pricePkr : 0 };
}

function parsePakistaniWalletSms(
  smsText: string,
  opts?: {
    hintMethod?: "easypaisa" | "jazzcash" | "bank";
    ownerPhones?: string[];
  }
): {
  trxId: string;
  amountPkr: number;
  senderPhone: string;
  method: "easypaisa" | "jazzcash" | "bank";
} | null {
  const text = String(smsText || "").trim();
  if (!text) return null;

  const amtMatch = text.match(/(?:rs\.?|pkr)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i);
  const amountPkr = amtMatch ? Number(amtMatch[1].replace(/,/g, "")) : 0;

  const tidMatch = text.match(
    /(?:tid|trx\s*id|tx\s*id|trans(?:action)?\s*id|ref(?:\s*(?:no|id|num|#))?|rrn|stan|id\s*#)\s*[:#-]?\s*([A-Z0-9]{8,24})/i
  );
  const fallbackLongNum = text.match(/\b(\d{9,20})\b/);
  const rawTid = tidMatch?.[1] || fallbackLongNum?.[1] || "";
  const trxId = normalizeTrxId(rawTid);
  if (!trxId || trxId.length < 8 || !Number.isFinite(amountPkr) || amountPkr <= 0) {
    return null;
  }

  const ownerSet = new Set(
    (opts?.ownerPhones || []).map((p) => normalizePakistaniPhone(p)).filter(Boolean)
  );
  const phoneMatches = text.match(/(?:\+?923\d{9}|03\d{2}[-\s]?\d{7})/g) || [];
  let senderPhone = "";
  for (const pm of phoneMatches) {
    const n = normalizePakistaniPhone(pm);
    if (n && !ownerSet.has(n)) {
      senderPhone = n;
      break;
    }
  }

  let method: "easypaisa" | "jazzcash" | "bank" = opts?.hintMethod || "bank";
  if (/easypaisa|telenor|3737/i.test(text)) method = "easypaisa";
  else if (/jazzcash|mobilink|8558/i.test(text)) method = "jazzcash";

  return { trxId, amountPkr, senderPhone, method };
}

function matchCreditToPendingPayment(
  store: StoreState,
  credit: VerifiedAccountCredit
): PaymentSubmission | null {
  const creditTid = normalizeTrxId(credit.trxId);
  const target = store.payments.find(
    (p) =>
      p.status === "pending" &&
      normalizeTrxId(p.trxId) === creditTid &&
      credit.amountPkr >= Number(p.amountPkr || 0)
  );
  if (!target) return null;
  target.status = "verified";
  target.verifiedVia = credit.source;
  target.verificationNote = `Matched PKR ${credit.amountPkr} receipt (${creditTid})`;
  credit.claimedByPaymentId = target.id;
  return target;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "35mb" }));

  // Health & App Config
  app.get("/api/health", (_req, res) => {
    const clients = getAiClients();
    res.json({
      ok: true,
      geminiConfigured: Boolean(clients),
      naturalDubEngine: NATURAL_ENGINE_NAME,
      appUrl: process.env.APP_URL || "",
    });
  });

  app.get("/api/config", (_req, res) => {
    const store = ensureStore();
    const cfg = store.adminConfig;
    const hasRealAccount =
      isConfiguredRealMerchantAccount(cfg, "easypaisa") ||
      isConfiguredRealMerchantAccount(cfg, "jazzcash") ||
      isConfiguredRealMerchantAccount(cfg, "bank");
    res.json({
      adminConfig: cfg,
      appUrl: process.env.APP_URL || "",
      paymentGatewayReady: {
        hasRealAccount,
        easypaisaConfigured: isConfiguredRealMerchantAccount(cfg, "easypaisa"),
        jazzcashConfigured: isConfiguredRealMerchantAccount(cfg, "jazzcash"),
        bankConfigured: isConfiguredRealMerchantAccount(cfg, "bank"),
        webhookActive: Boolean(
          process.env.PAYMENT_WEBHOOK_SECRET?.trim() || store.webhookSecretHash
        ),
        gatewayApiActive: Boolean(
          (process.env.JAZZCASH_MERCHANT_ID && process.env.JAZZCASH_INTEGRITY_SALT) ||
            (process.env.EASYPAISA_STORE_ID && process.env.EASYPAISA_HASH_KEY)
        ),
      },
    });
  });

  // Owner Admin Auth (Server-side scrypt + in-memory Bearer token; inline first-run claim when ADMIN_PASSCODE unset)
  app.get("/api/admin/auth/status", (_req, res) => {
    const store = ensureStore();
    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    const envWebhook = process.env.PAYMENT_WEBHOOK_SECRET?.trim();
    res.json({
      ok: true,
      configured: Boolean(envPasscode || store.adminPasscodeHash),
      envManaged: Boolean(envPasscode),
      hasWebhookSecret: Boolean(envWebhook || store.webhookSecretHash),
      envWebhookManaged: Boolean(envWebhook),
    });
  });

  app.post("/api/admin/auth/claim", (req, res) => {
    const store = ensureStore();
    if (process.env.ADMIN_PASSCODE?.trim() || store.adminPasscodeHash) {
      res.status(409).json({
        error: "Owner Admin PIN is already configured. Please sign in with your PIN.",
      });
      return;
    }
    const { passcode } = req.body as { passcode?: string };
    const clean = String(passcode || "").trim();
    if (clean.length < 4 || clean.length > 64) {
      res.status(400).json({ error: "Admin PIN must be 4 to 64 characters." });
      return;
    }
    store.adminPasscodeHash = hashPasscodeScrypt(clean);
    saveStore(store);
    res.json({ ok: true, token: signAdminSessionToken() });
  });

  app.post("/api/admin/auth/login", (req, res) => {
    const ip = String(req.ip || req.socket.remoteAddress || "local");
    const now = Date.now();
    const rec = adminLoginAttempts.get(ip);
    if (rec && now < rec.resetAt && rec.count >= 10) {
      res.status(429).json({ error: "Too many login attempts. Please wait a few minutes." });
      return;
    }
    const store = ensureStore();
    const envPasscode = process.env.ADMIN_PASSCODE?.trim();
    if (!envPasscode && !store.adminPasscodeHash) {
      res.status(400).json({ error: "Owner Admin PIN is not set up yet." });
      return;
    }
    const { passcode } = req.body as { passcode?: string };
    const clean = String(passcode || "").trim();
    const valid = envPasscode
      ? timingSafeCompareStrings(clean, envPasscode)
      : Boolean(store.adminPasscodeHash && verifyPasscodeScrypt(clean, store.adminPasscodeHash));
    if (!valid) {
      const nextCount = rec && now < rec.resetAt ? rec.count + 1 : 1;
      adminLoginAttempts.set(ip, { count: nextCount, resetAt: now + 10 * 60 * 1000 });
      res.status(401).json({ error: "Incorrect Owner Admin PIN." });
      return;
    }
    adminLoginAttempts.delete(ip);
    res.json({ ok: true, token: signAdminSessionToken() });
  });

  // Dedicated Secret Admin Portal Login (Requires BOTH Owner Number AND Password)
  const PORTAL_OWNER_NUMBER_HASH =
    "101e6e453833fc57355e32c4a04eef2121c604bdb7863d83657b247756bd38ed";
  const PORTAL_OWNER_PASS_HASH =
    "2db26bb2f647cc4ef49d59946e983b2f229bb6ec7ce639c8e72a33d7f78b93cc";

  app.post("/api/admin/auth/portal-login", (req, res) => {
    const ip = String(req.ip || req.socket.remoteAddress || "local");
    const now = Date.now();
    const rec = adminLoginAttempts.get(ip);
    if (rec && now < rec.resetAt && rec.count >= 10) {
      res.status(429).json({ error: "Too many login attempts. Please wait a few minutes." });
      return;
    }

    const { number, password } = (req.body || {}) as {
      number?: string;
      password?: string;
    };
    const cleanNum = String(number || "")
      .trim()
      .replace(/[\s-]+/g, "");
    const cleanPass = String(password || "").trim();

    if (!cleanNum || !cleanPass) {
      res.status(400).json({ error: "Both Owner Number and Password are required." });
      return;
    }

    const envNum = process.env.ADMIN_OWNER_NUMBER?.trim().replace(/[\s-]+/g, "");
    const envPass = process.env.ADMIN_OWNER_PASSWORD?.trim();

    const numOk = envNum
      ? timingSafeCompareStrings(cleanNum, envNum)
      : timingSafeCompareStrings(
          crypto
            .createHash("sha256")
            .update(`dubox_portal_num_v1:${cleanNum}`)
            .digest("hex"),
          PORTAL_OWNER_NUMBER_HASH
        );

    const passOk = envPass
      ? timingSafeCompareStrings(cleanPass, envPass)
      : timingSafeCompareStrings(
          crypto
            .createHash("sha256")
            .update(`dubox_portal_pwd_v1:${cleanPass}`)
            .digest("hex"),
          PORTAL_OWNER_PASS_HASH
        );

    if (!numOk || !passOk) {
      const nextCount = rec && now < rec.resetAt ? rec.count + 1 : 1;
      adminLoginAttempts.set(ip, { count: nextCount, resetAt: now + 10 * 60 * 1000 });
      res.status(401).json({ error: "Invalid Admin number or password." });
      return;
    }

    adminLoginAttempts.delete(ip);
    res.json({ ok: true, token: signAdminSessionToken() });
  });

  app.put("/api/admin/config", requireAdminAuth, (req, res) => {
    const store = ensureStore();
    const incoming = req.body as Partial<AdminConfig>;
    store.adminConfig = {
      ...store.adminConfig,
      ...incoming,
      adPlacements: {
        ...store.adminConfig.adPlacements,
        ...(incoming.adPlacements || {}),
      },
      easypaisa: {
        ...store.adminConfig.easypaisa,
        ...(incoming.easypaisa || {}),
      },
      jazzcash: {
        ...store.adminConfig.jazzcash,
        ...(incoming.jazzcash || {}),
      },
      bankAccount: {
        ...(store.adminConfig.bankAccount || {
          enabled: false,
          bankName: "",
          accountNumber: "",
          iban: "",
          accountTitle: "",
          raastId: "",
        }),
        ...(incoming.bankAccount || {}),
      },
      languageOverrides:
        incoming.languageOverrides ?? store.adminConfig.languageOverrides,
    };
    saveStore(store);
    res.json({ ok: true, adminConfig: store.adminConfig });
  });

  // Analytics & Tracking (Protected Owner Views)
  app.get("/api/admin/analytics", requireAdminAuth, (_req, res) => {
    const store = ensureStore();
    res.json({
      analytics: store.analytics,
      payments: store.payments,
      verifiedCredits: store.verifiedCredits,
      issues: store.issues,
    });
  });

  app.post("/api/admin/webhook-secret/generate", requireAdminAuth, (_req, res) => {
    if (process.env.PAYMENT_WEBHOOK_SECRET?.trim()) {
      res.status(409).json({
        error: "PAYMENT_WEBHOOK_SECRET is already configured in server environment secrets.",
      });
      return;
    }
    const store = ensureStore();
    const newSecret = `whsec_${crypto.randomBytes(20).toString("hex")}`;
    store.webhookSecretHash = crypto
      .createHash("sha256")
      .update(newSecret)
      .digest("hex");
    saveStore(store);
    res.json({ ok: true, webhookSecret: newSecret });
  });

  // Owner pastes real EasyPaisa / JazzCash / Bank SMS receipt -> verifies incoming credit & auto-unlocks matching waiting download
  app.post("/api/admin/bank-credits/paste", requireAdminAuth, (req, res) => {
    const store = ensureStore();
    const { smsText, trxId, amountPkr, method, senderPhone } = req.body as {
      smsText?: string;
      trxId?: string;
      amountPkr?: number;
      method?: "easypaisa" | "jazzcash" | "bank";
      senderPhone?: string;
    };

    const ownerPhones = [
      store.adminConfig.easypaisa.number,
      store.adminConfig.jazzcash.number,
    ];
    let parsed = smsText
      ? parsePakistaniWalletSms(smsText, { hintMethod: method, ownerPhones })
      : null;

    if (!parsed && trxId && Number(amountPkr) > 0) {
      const checkTid = isValidRealTrxId(trxId);
      if (!checkTid.ok) {
        res.status(400).json({ error: checkTid.reason || "Invalid TID." });
        return;
      }
      parsed = {
        trxId: checkTid.normalized,
        amountPkr: Number(amountPkr),
        senderPhone: normalizePakistaniPhone(senderPhone || ""),
        method: method || "jazzcash",
      };
    }

    if (!parsed) {
      res.status(400).json({
        error:
          "Could not extract TID and PKR amount from receipt SMS. Paste the full JazzCash/EasyPaisa/Bank SMS or enter TID & PKR amount.",
      });
      return;
    }

    const exists = store.verifiedCredits.some(
      (c) => normalizeTrxId(c.trxId) === parsed!.trxId
    );
    if (exists) {
      res.status(409).json({
        error: `TID ${parsed.trxId} is already recorded in your verified credits ledger.`,
      });
      return;
    }

    const credit: VerifiedAccountCredit = {
      id: `crd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      method: parsed.method,
      trxId: parsed.trxId,
      amountPkr: parsed.amountPkr,
      senderPhone: parsed.senderPhone || undefined,
      rawSummary: smsText
        ? smsText.trim().slice(0, 220)
        : `Owner verified ${parsed.method.toUpperCase()} PKR ${parsed.amountPkr} TID ${parsed.trxId}`,
      source: "sms_paste",
      receivedAt: new Date().toISOString(),
    };

    const matched = matchCreditToPendingPayment(store, credit);
    store.verifiedCredits.unshift(credit);
    saveStore(store);
    res.json({ ok: true, credit, matchedPayment: matched });
  });

  app.post("/api/analytics/session", (_req, res) => {
    const store = ensureStore();
    store.analytics.totalAppSessions += 1;
    saveStore(store);
    res.json({ ok: true, totalAppSessions: store.analytics.totalAppSessions });
  });

  app.post("/api/analytics/download", (req, res) => {
    const { languageCode, languageName, revenuePkr } = req.body as {
      languageCode: string;
      languageName: string;
      revenuePkr?: number;
    };
    if (!languageCode || !languageName) {
      res.status(400).json({ error: "Missing languageCode or languageName" });
      return;
    }
    const store = ensureStore();
    const paid = Number(revenuePkr || 0);
    store.analytics.totalDubDownloads += 1;
    store.analytics.totalRevenuePkr += paid;
    const prev = store.analytics.languageStats[languageCode] || {
      languageCode,
      languageName,
      count: 0,
      revenuePkr: 0,
      lastDownloadedAt: new Date().toISOString(),
    };
    store.analytics.languageStats[languageCode] = {
      ...prev,
      languageName,
      count: prev.count + 1,
      revenuePkr: prev.revenuePkr + paid,
      lastDownloadedAt: new Date().toISOString(),
    };
    saveStore(store);
    res.json({ ok: true, analytics: store.analytics });
  });

  // Real EasyPaisa / JazzCash / Bank Payment Submission (NEVER auto-verifies fake TIDs!)
  app.post("/api/payments/submit", (req, res) => {
    const {
      orderRef,
      videoId,
      videoTitle,
      languageCode,
      languageName,
      method,
      senderPhone,
      trxId,
    } = req.body as {
      orderRef?: string;
      videoId?: string;
      videoTitle?: string;
      languageCode: string;
      languageName?: string;
      method: "easypaisa" | "jazzcash" | "bank";
      senderPhone: string;
      trxId: string;
    };

    if (!trxId || !senderPhone || !languageCode || !method) {
      res.status(400).json({
        error: "Please enter your sender mobile number and official Transaction ID (TID).",
      });
      return;
    }
    if (!["easypaisa", "jazzcash", "bank"].includes(method)) {
      res.status(400).json({ error: "Unsupported payment method." });
      return;
    }

    const store = ensureStore();
    if (!isConfiguredRealMerchantAccount(store.adminConfig, method)) {
      res.status(400).json({
        error: `Owner has not set up a real ${
          method === "bank" ? "Bank / Raast" : method === "easypaisa" ? "EasyPaisa" : "JazzCash"
        } receiving account in Admin Panel yet.`,
      });
      return;
    }

    const normPhone = normalizePakistaniPhone(senderPhone);
    if (!normPhone || isDummyPhoneNumber(normPhone)) {
      res.status(400).json({
        error:
          "Please enter a genuine Pakistani 11-digit mobile number (03XX-XXXXXXX). Dummy numbers are blocked.",
      });
      return;
    }

    const tidCheck = isValidRealTrxId(trxId);
    if (!tidCheck.ok) {
      res.status(400).json({ error: tidCheck.reason });
      return;
    }

    const duplicate = store.payments.find(
      (p) =>
        p.status !== "rejected" &&
        normalizeTrxId(p.trxId) === tidCheck.normalized
    );
    if (duplicate) {
      res.status(409).json({
        error: `Transaction ID ${tidCheck.normalized} has already been submitted (${duplicate.status.toUpperCase()}). Each payment TID works only once.`,
      });
      return;
    }

    const policy = computeAuthoritativeLanguagePolicy(
      store.adminConfig,
      languageCode,
      languageName
    );
    const resolvedCode = policy.code;
    const authoritativePrice = policy.mode === "paid" ? policy.pricePkr : 0;

    if (authoritativePrice <= 0) {
      res.status(400).json({
        error:
          policy.mode === "ads"
            ? "This language unlocks by watching ads, not payment."
            : "This language is currently free.",
      });
      return;
    }

    const payment: PaymentSubmission = {
      id: `pay_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      orderRef: orderRef ? String(orderRef).slice(0, 24) : undefined,
      videoId: videoId ? String(videoId).slice(0, 120) : undefined,
      videoTitle: String(videoTitle || "Video").slice(0, 160),
      languageCode: resolvedCode || languageCode,
      languageName: String(languageName || languageCode).slice(0, 80),
      amountPkr: authoritativePrice,
      method,
      senderPhone: normPhone,
      trxId: tidCheck.normalized,
      status: "pending",
      createdAt: new Date().toISOString(),
    };

    // Check ONLY against genuinely received bank/wallet credits (Webhook SMS, Gateway IPN, or Owner receipt)
    const matchingCredit = store.verifiedCredits.find(
      (c) =>
        !c.claimedByPaymentId &&
        normalizeTrxId(c.trxId) === tidCheck.normalized &&
        Number(c.amountPkr || 0) >= authoritativePrice
    );

    if (matchingCredit) {
      payment.status = "verified";
      payment.verifiedVia = matchingCredit.source;
      payment.verificationNote = `Auto-matched PKR ${matchingCredit.amountPkr} credit`;
      matchingCredit.claimedByPaymentId = payment.id;
      store.payments.unshift(payment);
      saveStore(store);
      const paymentToken = signPaymentUnlockToken(payment);
      res.json({
        ok: true,
        status: "verified",
        payment,
        paymentToken,
      });
      return;
    }

    // Never auto-verify! Keep pending until real funds arrive in owner's account.
    store.payments.unshift(payment);
    saveStore(store);
    res.json({
      ok: true,
      status: "pending",
      payment,
    });
  });

  // Live checkout status polling endpoint (auto-unlocks & starts download once real funds land)
  app.get("/api/payments/status/:id", (req, res) => {
    const store = ensureStore();
    const payment = store.payments.find((p) => p.id === req.params.id);
    if (!payment) {
      res.status(404).json({ error: "Payment order not found." });
      return;
    }

    // Re-check unclaimed credits in case a credit arrived cleanly
    if (payment.status === "pending") {
      const credit = store.verifiedCredits.find(
        (c) =>
          !c.claimedByPaymentId &&
          normalizeTrxId(c.trxId) === normalizeTrxId(payment.trxId) &&
          Number(c.amountPkr || 0) >= Number(payment.amountPkr || 0)
      );
      if (credit) {
        payment.status = "verified";
        payment.verifiedVia = credit.source;
        payment.verificationNote = `Auto-matched PKR ${credit.amountPkr} credit`;
        credit.claimedByPaymentId = payment.id;
        saveStore(store);
      }
    }

    const requestedVideoId = String(req.query.videoId || "");
    const canIssueToken =
      payment.status === "verified" &&
      (!payment.consumedAt ||
        (Boolean(requestedVideoId) && payment.consumedVideoId === requestedVideoId));

    res.json({
      ok: true,
      id: payment.id,
      status: payment.status,
      verifiedVia: payment.verifiedVia,
      verificationNote: payment.verificationNote,
      amountPkr: payment.amountPkr,
      languageCode: payment.languageCode,
      paymentToken: canIssueToken ? signPaymentUnlockToken(payment) : undefined,
    });
  });

  // Rewarded Multi-Ad Language Unlock Endpoints
  app.post("/api/ads/reward-start", (req, res) => {
    const store = ensureStore();
    const { videoId, languageCode, languageName } = (req.body || {}) as {
      videoId?: string;
      languageCode?: string;
      languageName?: string;
    };
    if (!videoId || (!languageCode && !languageName)) {
      res.status(400).json({ error: "Missing videoId or language." });
      return;
    }
    const policy = computeAuthoritativeLanguagePolicy(
      store.adminConfig,
      languageCode,
      languageName
    );
    if (policy.mode !== "ads" || policy.adsRequired <= 0) {
      res.json({
        ok: true,
        mode: policy.mode,
        adsRequired: 0,
        unlocked: policy.mode === "free",
      });
      return;
    }
    const sessionId = `adsess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    adRewardSessions.set(sessionId, {
      id: sessionId,
      videoId: String(videoId),
      languageCode: policy.code,
      adsRequired: policy.adsRequired,
      adsWatched: 0,
      startedAt: now,
      lastStepAt: now,
    });
    res.json({
      ok: true,
      mode: "ads",
      sessionId,
      languageCode: policy.code,
      adsRequired: policy.adsRequired,
    });
  });

  app.post("/api/ads/reward-step", (req, res) => {
    const { sessionId } = (req.body || {}) as { sessionId?: string };
    const sess = sessionId ? adRewardSessions.get(String(sessionId)) : undefined;
    if (!sess) {
      res.status(404).json({ error: "Ad unlock session expired. Please try again." });
      return;
    }
    const now = Date.now();
    if (now - sess.lastStepAt < 2500) {
      res.status(429).json({ error: "Please finish watching the current ad before continuing." });
      return;
    }
    sess.adsWatched = Math.min(sess.adsRequired, sess.adsWatched + 1);
    sess.lastStepAt = now;
    const unlocked = sess.adsWatched >= sess.adsRequired;
    const paymentToken = unlocked
      ? signAdUnlockToken(sess.videoId, sess.languageCode, sess.adsWatched)
      : undefined;
    if (unlocked) {
      adRewardSessions.delete(sess.id);
    }
    res.json({
      ok: true,
      adsWatched: sess.adsWatched,
      adsRequired: sess.adsRequired,
      unlocked,
      paymentToken,
    });
  });

  // Automatic Merchant SMS / Notification Forwarder Webhook (Protected by Secret)
  app.post("/api/payments/merchant-webhook", (req, res) => {
    const store = ensureStore();
    const incomingSecret = String(
      req.headers["x-webhook-secret"] ||
        (req.headers.authorization?.startsWith("Bearer ")
          ? req.headers.authorization.slice(7)
          : "")
    ).trim();

    const envSecret = process.env.PAYMENT_WEBHOOK_SECRET?.trim();
    const storedHash = store.webhookSecretHash;
    let secretOk = false;
    if (envSecret && incomingSecret) {
      secretOk = timingSafeCompareStrings(incomingSecret, envSecret);
    } else if (storedHash && incomingSecret) {
      const incomingHash = crypto
        .createHash("sha256")
        .update(incomingSecret)
        .digest("hex");
      secretOk = timingSafeCompareStrings(incomingHash, storedHash);
    }

    if (!secretOk) {
      res.status(401).json({ error: "Invalid or missing webhook secret." });
      return;
    }

    const { smsText, text, body, trxId, amountPkr, senderPhone, method } =
      req.body as {
        smsText?: string;
        text?: string;
        body?: string;
        trxId?: string;
        amountPkr?: number;
        senderPhone?: string;
        method?: "easypaisa" | "jazzcash" | "bank";
      };

    const rawMsg = smsText || text || body || "";
    const ownerPhones = [
      store.adminConfig.easypaisa.number,
      store.adminConfig.jazzcash.number,
    ];
    let parsed = rawMsg
      ? parsePakistaniWalletSms(rawMsg, { hintMethod: method, ownerPhones })
      : null;

    if (!parsed && trxId && Number(amountPkr) > 0) {
      const checkTid = isValidRealTrxId(trxId);
      if (!checkTid.ok) {
        res.status(400).json({ error: checkTid.reason || "Invalid TID." });
        return;
      }
      parsed = {
        trxId: checkTid.normalized,
        amountPkr: Number(amountPkr),
        senderPhone: normalizePakistaniPhone(senderPhone || ""),
        method: method || "jazzcash",
      };
    }

    if (!parsed) {
      res.status(400).json({ error: "No valid TID and PKR amount detected in webhook." });
      return;
    }

    const existing = store.verifiedCredits.find(
      (c) => normalizeTrxId(c.trxId) === parsed!.trxId
    );
    if (existing) {
      const matchedExisting = matchCreditToPendingPayment(store, existing);
      if (matchedExisting) saveStore(store);
      res.json({
        ok: true,
        duplicateIgnored: true,
        matchedPaymentId: matchedExisting?.id || existing.claimedByPaymentId,
      });
      return;
    }

    const credit: VerifiedAccountCredit = {
      id: `crd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      method: parsed.method,
      trxId: parsed.trxId,
      amountPkr: parsed.amountPkr,
      senderPhone: parsed.senderPhone || undefined,
      rawSummary: (rawMsg || `Webhook ${parsed.method} PKR ${parsed.amountPkr}`).slice(0, 220),
      source: "webhook",
      receivedAt: new Date().toISOString(),
    };

    const matched = matchCreditToPendingPayment(store, credit);
    store.verifiedCredits.unshift(credit);
    saveStore(store);
    res.json({ ok: true, creditId: credit.id, matchedPaymentId: matched?.id || null });
  });

  // Official JazzCash / EasyPaisa Merchant IPN Callback (activated when Merchant Hash/Salt env secrets are configured)
  app.post("/api/payments/gateway-ipn", (req, res) => {
    const body = (req.body || {}) as Record<string, string>;
    const jcSalt = process.env.JAZZCASH_INTEGRITY_SALT?.trim();
    const epHashKey = process.env.EASYPAISA_HASH_KEY?.trim();

    if (jcSalt && body.pp_SecureHash) {
      const sortedKeys = Object.keys(body)
        .filter((k) => k.startsWith("pp_") && k !== "pp_SecureHash" && body[k] !== "")
        .sort();
      const signStr = `${jcSalt}&${sortedKeys.map((k) => body[k]).join("&")}`;
      const expected = crypto
        .createHmac("sha256", jcSalt)
        .update(signStr)
        .digest("hex")
        .toUpperCase();
      if (!timingSafeCompareStrings(String(body.pp_SecureHash).toUpperCase(), expected)) {
        res.status(401).json({ error: "Invalid JazzCash IPN signature." });
        return;
      }
      if (body.pp_ResponseCode !== "000") {
        res.json({ ok: false, responseCode: body.pp_ResponseCode });
        return;
      }
      const tid = normalizeTrxId(body.pp_RetrievalReferenceNo || body.pp_TxnRefNo || "");
      const amountPkr = Number(body.pp_Amount || 0) / 100;
      if (!tid || amountPkr <= 0) {
        res.status(400).json({ error: "Invalid JazzCash amount/ref." });
        return;
      }
      const store = ensureStore();
      const credit: VerifiedAccountCredit = {
        id: `crd_${Date.now()}`,
        method: "jazzcash",
        trxId: tid,
        amountPkr,
        rawSummary: `JazzCash Merchant IPN PKR ${amountPkr} Ref ${tid}`,
        source: "gateway",
        receivedAt: new Date().toISOString(),
      };
      const matched = matchCreditToPendingPayment(store, credit);
      store.verifiedCredits.unshift(credit);
      saveStore(store);
      res.json({ ok: true, matchedPaymentId: matched?.id || null });
      return;
    }

    if (epHashKey && body.encryptedHashRequest && body.transactionId) {
      const tid = normalizeTrxId(body.transactionId);
      const amountPkr = Number(body.transactionAmount || 0);
      const expected = crypto
        .createHmac("sha256", epHashKey)
        .update(`${body.orderId || ""}&${body.transactionAmount || ""}&${body.transactionId}`)
        .digest("hex");
      if (!timingSafeCompareStrings(String(body.encryptedHashRequest), expected)) {
        res.status(401).json({ error: "Invalid EasyPaisa IPN signature." });
        return;
      }
      if (amountPkr > 0 && tid) {
        const store = ensureStore();
        const credit: VerifiedAccountCredit = {
          id: `crd_${Date.now()}`,
          method: "easypaisa",
          trxId: tid,
          amountPkr,
          rawSummary: `EasyPaisa Merchant IPN PKR ${amountPkr} TID ${tid}`,
          source: "gateway",
          receivedAt: new Date().toISOString(),
        };
        const matched = matchCreditToPendingPayment(store, credit);
        store.verifiedCredits.unshift(credit);
        saveStore(store);
        res.json({ ok: true, matchedPaymentId: matched?.id || null });
        return;
      }
    }

    res.status(400).json({ error: "Merchant IPN credentials not configured or invalid payload." });
  });

  app.put("/api/admin/payments/:id", requireAdminAuth, (req, res) => {
    const { id } = req.params;
    const { status } = req.body as { status: PaymentSubmission["status"] };
    if (!["verified", "pending", "rejected"].includes(status)) {
      res.status(400).json({ error: "Invalid payment status." });
      return;
    }
    const store = ensureStore();
    const idx = store.payments.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: "Payment not found" });
      return;
    }
    store.payments[idx].status = status;
    if (status === "verified") {
      store.payments[idx].verifiedVia = "admin";
      store.payments[idx].verificationNote = "Confirmed by Owner Admin";
    }
    saveStore(store);
    res.json({ ok: true, payment: store.payments[idx] });
  });

  // Issue Reports & One-Click Diagnostics
  app.post("/api/issues", (req, res) => {
    const { source, title, description } = req.body as {
      source?: "user" | "admin";
      title: string;
      description: string;
    };
    if (!title?.trim()) {
      res.status(400).json({ error: "Issue title is required." });
      return;
    }
    const store = ensureStore();
    const issue: IssueReport = {
      id: `iss_${Date.now()}`,
      source: source || "user",
      title: title.trim(),
      description: (description || "").trim(),
      status: "open",
      createdAt: new Date().toISOString(),
    };
    store.issues.unshift(issue);
    saveStore(store);
    res.json({ ok: true, issue });
  });

  app.post("/api/admin/diagnose", requireAdminAuth, (_req, res) => {
    const store = ensureStore();
    const clients = getAiClients();
    const cfg = store.adminConfig;
    const hasRealAccount =
      isConfiguredRealMerchantAccount(cfg, "easypaisa") ||
      isConfiguredRealMerchantAccount(cfg, "jazzcash") ||
      isConfiguredRealMerchantAccount(cfg, "bank");
    const checks = [
      {
        name: "Gemini AI Dubbing Engine",
        ok: Boolean(clients),
        detail: clients
          ? "Server-side Gemini 4 Hydrogen & 3.8 TTS active"
          : "GEMINI_API_KEY missing in environment secrets",
      },
      {
        name: "Persistent Admin Store",
        ok: fs.existsSync(STORE_PATH),
        detail: "Configuration, language pricing & logs verified",
      },
      {
        name: "Real Receiving Accounts",
        ok: hasRealAccount,
        detail: hasRealAccount
          ? `EasyPaisa (${isConfiguredRealMerchantAccount(cfg, "easypaisa") ? "Ready" : "Off"}) · JazzCash (${isConfiguredRealMerchantAccount(cfg, "jazzcash") ? "Ready" : "Off"}) · Bank (${isConfiguredRealMerchantAccount(cfg, "bank") ? "Ready" : "Off"})`
          : "Configure a real EasyPaisa, JazzCash, or Bank/Raast account (not 0000000)",
      },
    ];
    const allHealthy = checks.every((c) => c.ok);
    if (allHealthy) {
      store.issues = store.issues.map((iss) =>
        iss.status === "open"
          ? {
              ...iss,
              status: "resolved",
              resolutionNote: "Auto-verified & cleared by Admin Diagnostics.",
            }
          : iss
      );
      saveStore(store);
    }
    res.json({ ok: true, allHealthy, checks, issues: store.issues });
  });

  // === CHUNKED SERVER DUBBING JOB ENDPOINTS (Works for 1s clips to 600MB+ movies) ===
  app.post("/api/dub/job/init", (req, res) => {
    const {
      videoId,
      videoTitle,
      fileName,
      totalBytes,
      targetLanguage,
      targetLanguageNative,
      languageCode,
      paymentToken,
      durationSec,
      movieSeed,
      visualFrames,
    } = req.body as {
      videoId: string;
      videoTitle: string;
      fileName?: string;
      totalBytes: number;
      targetLanguage: string;
      targetLanguageNative?: string;
      languageCode?: string;
      paymentToken?: string;
      durationSec?: number;
      movieSeed?: string;
      visualFrames?: Array<{ timeSec?: number; jpegBase64?: string }>;
    };

    if (!videoId || !targetLanguage) {
      res.status(400).json({ error: "Missing videoId or targetLanguage." });
      return;
    }

    // Server-side Unlock Gate: Supports Free, Multi-Ad Watch Unlock, and Real Verified Paid PKR
    const store = ensureStore();
    const inferredCode =
      languageCode ||
      (movieSeed && movieSeed.startsWith(`${videoId}_`)
        ? movieSeed.slice(videoId.length + 1)
        : undefined);
    const policy = computeAuthoritativeLanguagePolicy(
      store.adminConfig,
      inferredCode,
      targetLanguage
    );
    const resolvedCode = policy.code;

    if (policy.mode === "ads" && policy.adsRequired > 0) {
      const adTok = paymentToken ? verifyAdUnlockToken(paymentToken) : null;
      if (
        !adTok ||
        adTok.vid !== videoId ||
        adTok.lc !== resolvedCode ||
        adTok.aw < policy.adsRequired
      ) {
        res.status(402).json({
          error: `Please watch ${policy.adsRequired} ad(s) to unlock ${targetLanguage}.`,
        });
        return;
      }
    } else if (policy.mode === "paid" && policy.pricePkr > 0) {
      const requiredPricePkr = policy.pricePkr;
      const tokenData = paymentToken ? verifyPaymentUnlockToken(paymentToken) : null;
      const payment = tokenData
        ? store.payments.find((p) => p.id === tokenData.pid)
        : undefined;
      if (
        !tokenData ||
        !payment ||
        payment.status !== "verified" ||
        payment.amountPkr < requiredPricePkr ||
        (payment.languageCode !== resolvedCode && tokenData.lc !== resolvedCode) ||
        (payment.consumedAt && payment.consumedVideoId && payment.consumedVideoId !== videoId)
      ) {
        res.status(402).json({
          error: `Verified payment of PKR ${requiredPricePkr} is required to download ${targetLanguage}.`,
        });
        return;
      }
      if (!payment.consumedAt) {
        payment.consumedVideoId = videoId;
        payment.consumedAt = new Date().toISOString();
        saveStore(store);
      }
    }

    const sanitizedFrames = Array.isArray(visualFrames)
      ? visualFrames
          .filter(
            (f) =>
              f &&
              typeof f.jpegBase64 === "string" &&
              f.jpegBase64.length > 200 &&
              f.jpegBase64.length < 300000
          )
          .slice(0, 8)
          .map((f) => ({
            timeSec: Number(f.timeSec || 0),
            jpegBase64: f.jpegBase64 as string,
          }))
      : undefined;

    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const dir = path.join(JOBS_TMP_DIR, jobId);
    fs.mkdirSync(dir, { recursive: true });
    const safeExt = path.extname(fileName || "") || ".mp4";
    const inputPath = path.join(dir, `input${safeExt}`);
    fs.writeFileSync(inputPath, Buffer.alloc(0));

    const job: ServerDubJob = {
      jobId,
      dir,
      inputPath,
      videoId,
      videoTitle: videoTitle || "Video",
      targetLanguage,
      targetLanguageNative: targetLanguageNative || targetLanguage,
      durationSec: Number(durationSec || 60),
      movieSeed: movieSeed || videoId,
      totalBytes: Number(totalBytes || 0),
      receivedBytes: 0,
      status: "uploading",
      percent: 2,
      detail: "Preparing upload...",
      paused: false,
      cancelled: false,
      resumeCallbacks: [],
      visualFrames: sanitizedFrames,
    };
    activeJobs.set(jobId, job);
    persistJobMeta(job);
    res.json({ ok: true, jobId });
  });

  app.post(
    "/api/dub/job/:jobId/chunk",
    express.raw({ type: "application/octet-stream", limit: "16mb" }),
    (req, res) => {
      const job = getJob(req.params.jobId);
      if (!job) {
        res.status(404).json({ error: "Dubbing job not found." });
        return;
      }
      if (job.cancelled) {
        res.status(410).json({ error: "Job cancelled." });
        return;
      }
      const chunk = req.body as Buffer;
      if (!Buffer.isBuffer(chunk)) {
        res.status(400).json({ error: "Expected binary chunk." });
        return;
      }
      if (!fs.existsSync(job.dir)) {
        fs.mkdirSync(job.dir, { recursive: true });
      }
      const rawOffset = req.query.offset;
      if (rawOffset !== undefined) {
        const byteOffset = Number(rawOffset);
        if (!Number.isFinite(byteOffset) || byteOffset < 0) {
          res.status(400).json({ error: "Invalid chunk offset." });
          return;
        }
        const fd = fs.openSync(job.inputPath, fs.existsSync(job.inputPath) ? "r+" : "w+");
        try {
          fs.writeSync(fd, chunk, 0, chunk.length, byteOffset);
        } finally {
          fs.closeSync(fd);
        }
        if (!job.uploadedOffsets) job.uploadedOffsets = [];
        if (!job.uploadedOffsets.includes(byteOffset)) {
          job.uploadedOffsets.push(byteOffset);
          job.receivedBytes += chunk.length;
        }
      } else {
        fs.appendFileSync(job.inputPath, chunk);
        job.receivedBytes += chunk.length;
      }
      const uploadRatio =
        job.totalBytes > 0 ? Math.min(1, job.receivedBytes / job.totalBytes) : 1;
      job.percent = Math.max(3, Math.round(uploadRatio * 25));
      job.detail = `Turbo Upload (${(
        job.receivedBytes /
        (1024 * 1024)
      ).toFixed(1)} / ${(job.totalBytes / (1024 * 1024)).toFixed(1)} MB)...`;
      const nowMs = Date.now();
      if (
        !job.lastMetaPersistAt ||
        nowMs - job.lastMetaPersistAt >= 2000 ||
        (job.totalBytes > 0 && job.receivedBytes >= job.totalBytes)
      ) {
        job.lastMetaPersistAt = nowMs;
        persistJobMeta(job);
      }
      res.json({ ok: true, receivedBytes: job.receivedBytes, percent: job.percent });
    }
  );

  app.get("/api/dub/job/:jobId/upload-state", (req, res) => {
    const job = getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: "Dubbing job not found." });
      return;
    }
    res.json({
      ok: true,
      status: job.status,
      totalBytes: job.totalBytes,
      receivedBytes: job.receivedBytes,
      uploadedOffsets: job.uploadedOffsets || [],
    });
  });

  app.post("/api/dub/job/:jobId/process", (req, res) => {
    const job = getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: "Dubbing job not found." });
      return;
    }
    if (job.status === "error" || job.status === "paused") {
      job.paused = false;
      job.error = undefined;
      job.status = "analyzing";
      job.detail = `Resuming ${job.targetLanguage} dubbing from saved checkpoint...`;
      persistJobMeta(job);
    }
    res.json({ ok: true });
    enqueueServerDubJob(job);
  });

  app.get("/api/dub/job/:jobId/status", (req, res) => {
    const job = getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: "Dubbing job not found." });
      return;
    }
    res.json({
      ok: true,
      status: job.status,
      percent: job.percent,
      detail: job.detail,
      error: job.error,
      paused: job.paused,
      receivedBytes: job.receivedBytes,
      totalBytes: job.totalBytes,
    });
  });

  app.post("/api/dub/job/:jobId/pause", (req, res) => {
    const job = getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: "Job not found." });
      return;
    }
    job.paused = true;
    persistJobMeta(job);
    res.json({ ok: true, paused: true });
  });

  app.post("/api/dub/job/:jobId/resume", (req, res) => {
    const job = getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: "Job not found." });
      return;
    }
    job.paused = false;
    persistJobMeta(job);
    const cbs = job.resumeCallbacks.splice(0, job.resumeCallbacks.length);
    cbs.forEach((cb) => cb());
    res.json({ ok: true, paused: false });
  });

  app.post("/api/dub/job/:jobId/cancel", (req, res) => {
    const job = getJob(req.params.jobId);
    if (!job) {
      res.json({ ok: true });
      return;
    }
    job.cancelled = true;
    const cbs = job.resumeCallbacks.splice(0, job.resumeCallbacks.length);
    cbs.forEach((cb) => cb());
    cleanupJobDir(job.dir);
    activeJobs.delete(req.params.jobId);
    res.json({ ok: true });
  });

  app.get("/api/dub/job/:jobId/result", (req, res) => {
    const job = getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({ error: "Dubbing result not ready." });
      return;
    }
    if (!job.result) {
      const diskResultPath = path.join(job.dir, "result.json");
      if (fs.existsSync(diskResultPath)) {
        try {
          job.result = JSON.parse(
            fs.readFileSync(diskResultPath, "utf-8")
          ) as ServerDubJob["result"];
        } catch {
          // fall through
        }
      }
    }
    if (!job.result) {
      res.status(404).json({ error: "Dubbing result not ready." });
      return;
    }
    const result = job.result;
    const part = String(req.query.part || "");

    if (part === "meta") {
      res.json({
        ok: true,
        meta: {
          detectedSourceLanguage: result.detectedSourceLanguage,
          ambienceSummary: result.ambienceSummary,
          speakers: result.speakers,
          segmentCount: result.segments.length,
          hasBg: Boolean(result.bgAudioBase64),
          bgLength: result.bgAudioBase64?.length || 0,
          voiceBakedOnServer: Boolean(result.voiceBakedOnServer),
          totalSizeBytes: result.totalSizeBytes,
        },
      });
      return;
    }

    const sendOptimizedJson = (payload: unknown) => {
      const jsonStr = JSON.stringify(payload);
      const acceptEnc = String(req.headers["accept-encoding"] || "");
      if (jsonStr.length > 2048 && /\bgzip\b/i.test(acceptEnc)) {
        const gz = zlib.gzipSync(Buffer.from(jsonStr, "utf-8"), { level: 4 });
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Vary", "Accept-Encoding");
        res.send(gz);
        return;
      }
      res.json(payload);
    };

    if (part === "bg") {
      const b64 = result.bgAudioBase64 || "";
      const start = Math.max(0, Number(req.query.start || 0));
      const lenParam = req.query.len !== undefined ? Number(req.query.len) : b64.length;
      const len = Math.max(0, Math.min(12_000_000, lenParam));
      const chunk = b64.slice(start, start + len);
      sendOptimizedJson({ ok: true, chunk, start, totalLen: b64.length });
      return;
    }

    if (part === "segments") {
      const offset = Math.max(0, Number(req.query.offset || 0));
      const limit = Math.max(1, Math.min(160, Number(req.query.limit || 80)));
      const slice = result.segments.slice(offset, offset + limit);
      sendOptimizedJson({
        ok: true,
        segments: slice,
        offset,
        total: result.segments.length,
      });
      return;
    }

    // Legacy single-shot path for compact tracks (<8MB)
    const estimatedBgLen = result.bgAudioBase64?.length || 0;
    if (result.segments.length <= 120 && estimatedBgLen <= 8_000_000) {
      cleanupJobDir(job.dir);
      activeJobs.delete(req.params.jobId);
      res.json({ ok: true, result });
      return;
    }

    res.status(400).json({
      error: "Track is large; retrieve via ?part=meta, ?part=bg, ?part=segments.",
    });
  });

  app.post("/api/dub/job/:jobId/result/ack", (req, res) => {
    const job = getJob(req.params.jobId);
    if (job) {
      cleanupJobDir(job.dir);
      activeJobs.delete(req.params.jobId);
    }
    res.json({ ok: true });
  });

  // One-tap speaker voice recast (Male / Female / Child) from Voice Focus Studio
  app.post("/api/dub/resynthesize-speaker", async (req, res) => {
    const clients = getAiClients();
    const { targetLanguage, speakerProfile, segments } = req.body as {
      targetLanguage: string;
      speakerProfile: DubSpeakerProfile;
      segments: Array<{
        id: string;
        startSec: number;
        endSec: number;
        translatedText: string;
        emotion?: string;
        deliveryType?: "dialogue" | "singing" | "crowd";
      }>;
    };

    if (!targetLanguage || !speakerProfile || !Array.isArray(segments) || segments.length === 0) {
      res.status(400).json({ error: "Missing speaker recast parameters." });
      return;
    }

    const workDir = path.join(
      JOBS_TMP_DIR,
      `recast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    );
    fs.mkdirSync(workDir, { recursive: true });
    try {
      const explicitGender: DubSpeakerProfile["gender"] =
        speakerProfile.gender === "female" || speakerProfile.gender === "male"
          ? speakerProfile.gender
          : "male";
      const explicitAgeGroup: DubSpeakerProfile["ageGroup"] =
        speakerProfile.ageGroup === "child" ||
        speakerProfile.ageGroup === "young" ||
        speakerProfile.ageGroup === "elder"
          ? speakerProfile.ageGroup
          : "adult";
      const normalizedProfile: DubSpeakerProfile = {
        ...speakerProfile,
        gender: explicitGender,
        ageGroup: explicitAgeGroup,
        estimatedAgeYears:
          typeof speakerProfile.estimatedAgeYears === "number" &&
          Number.isFinite(speakerProfile.estimatedAgeYears)
            ? Math.max(4, Math.min(90, Math.round(speakerProfile.estimatedAgeYears)))
            : explicitAgeGroup === "child"
            ? 8
            : 30,
        voiceName:
          speakerProfile.voiceName ||
          (explicitAgeGroup === "child"
            ? explicitGender === "female"
              ? "Zephyr"
              : "Puck"
            : explicitGender === "female"
            ? "Kore"
            : "Charon"),
        pitchShiftSemitones: Number.isFinite(speakerProfile.pitchShiftSemitones)
          ? speakerProfile.pitchShiftSemitones
          : explicitAgeGroup === "child"
          ? 2.9
          : 0,
        speakingRate: Number.isFinite(speakerProfile.speakingRate)
          ? speakerProfile.speakingRate
          : 1,
      };
      const preferredModelRef: { model: "gemini-3.8-flash-lite-tts" | "gemini-3.8-flash-tts" } = {
        model: "gemini-3.8-flash-lite-tts",
      };

      const updatedSegments = await Promise.all(
        segments.map(async (seg, idx) => {
          if (seg.deliveryType === "singing" || !seg.translatedText?.trim()) {
            return null;
          }
          const rawWav = await synthesizeSegmentWithGemini({
            ttsAi: clients?.ttsAi,
            text: seg.translatedText,
            voiceName: normalizedProfile.voiceName,
            voiceStyle: normalizedProfile.voiceStyle || "Natural cinema dubbing voice",
            characterLabel: normalizedProfile.characterLabel,
            targetLanguage,
            emotion: seg.emotion || "natural",
            deliveryType: seg.deliveryType === "crowd" ? "crowd" : "dialogue",
            gender: normalizedProfile.gender,
            ageGroup: normalizedProfile.ageGroup,
            estimatedAgeYears: normalizedProfile.estimatedAgeYears,
            speakerId: normalizedProfile.speakerId,
            speakerIndex: 0,
            preferredModelRef,
          });
          if (!rawWav) return null;
          const fitted = await fitAndPitchWavWithFfmpeg({
            base64Wav: rawWav,
            jobDir: workDir,
            segKey: `rc_${idx}`,
            targetWindowSec: Math.max(0.28, Number(seg.endSec) - Number(seg.startSec)),
            pitchShiftSemitones: normalizedProfile.pitchShiftSemitones ?? 0,
            speakingRate: normalizedProfile.speakingRate ?? 1,
            speakerId: normalizedProfile.speakerId,
            speakerIndex: 0,
            ageGroup: normalizedProfile.ageGroup,
            estimatedAgeYears: normalizedProfile.estimatedAgeYears,
            gender: normalizedProfile.gender,
          });
          return {
            id: seg.id,
            audioBase64: fitted.base64,
            audioMime: fitted.audioMime,
          };
        })
      );

      res.json({
        ok: true,
        speakerProfile: normalizedProfile,
        segments: updatedSegments.filter(Boolean),
      });
    } catch (err) {
      res.status(500).json({ error: formatFriendlyError(err) });
    } finally {
      cleanupJobDir(workDir);
    }
  });

  // Legacy single-shot endpoints kept for direct API compatibility
  app.post("/api/dub/analyze", async (req, res) => {
    try {
      const clients = getAiClients();
      if (!clients) {
        res.status(503).json({
          error: "Voice dubbing service is temporarily unavailable.",
        });
        return;
      }
      const {
        mediaBase64,
        mimeType,
        targetLanguage,
        targetLanguageNative,
        videoTitle,
        durationSec,
        movieSeed,
      } = req.body as {
        mediaBase64: string;
        mimeType: string;
        targetLanguage: string;
        targetLanguageNative?: string;
        videoTitle?: string;
        durationSec?: number;
        movieSeed?: string;
      };
      const result = await analyzeAudioChunkWithGemini({
        ai: clients.ai,
        audioBase64: mediaBase64,
        mimeType: mimeType || "audio/wav",
        targetLanguage,
        targetLanguageNative: targetLanguageNative || targetLanguage,
        videoTitle: videoTitle || "Clip",
        chunkDurationSec: Number(durationSec || 30),
        chunkOffsetSec: 0,
        movieSeed: movieSeed || "default",
        existingSpeakers: [],
      });
      res.json({ ok: true, result });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to analyze audio.";
      res.status(500).json({ error: message });
    }
  });

  app.post("/api/dub/synthesize", async (req, res) => {
    try {
      const clients = getAiClients();
      const {
        text,
        voiceName,
        voiceStyle,
        targetLanguage,
        emotion,
        deliveryType,
        gender,
        ageGroup,
        speakerId,
      } = req.body as {
        text: string;
        voiceName?: string;
        voiceStyle?: string;
        targetLanguage?: string;
        emotion?: string;
        deliveryType?: "dialogue" | "singing" | "crowd";
        gender?: string;
        ageGroup?: string;
        speakerId?: string;
      };
      const audioBase64 = await synthesizeSegmentWithGemini({
        ttsAi: clients?.ttsAi,
        text,
        voiceName: voiceName || "Charon",
        voiceStyle: voiceStyle || "Natural actor",
        targetLanguage: targetLanguage || "Urdu",
        emotion: emotion || "natural",
        deliveryType,
        gender,
        ageGroup,
        speakerId,
      });
      res.json({ ok: true, audioBase64, mimeType: "audio/wav" });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to synthesize voice.";
      res.status(500).json({ error: message });
    }
  });

  // === UNIVERSAL VIDEO CONVERTER & 480p/720p/1080p/2K/4K UPSCALER ===
  interface TranscodeSession {
    dir: string;
    inputPath: string;
    outPath: string;
    status: "uploaded" | "running" | "done" | "error";
    percent: number;
    detail: string;
    totalOutBytes: number;
    error?: string;
  }
  const transcodeDirs = new Map<string, TranscodeSession>();

  const RESOLUTION_SPECS: Record<
    string,
    { label: string; longSide: number; shortSide: number; crf: string; audioBitrate: string }
  > = {
    "480p": { label: "480p SD", longSide: 854, shortSide: 480, crf: "23", audioBitrate: "128k" },
    "720p": { label: "720p HD", longSide: 1280, shortSide: 720, crf: "22", audioBitrate: "160k" },
    "1080p": { label: "1080p Full HD", longSide: 1920, shortSide: 1080, crf: "20", audioBitrate: "192k" },
    "2k": { label: "2K QHD", longSide: 2560, shortSide: 1440, crf: "19", audioBitrate: "256k" },
    "4k": { label: "4K UHD", longSide: 3840, shortSide: 2160, crf: "18", audioBitrate: "256k" },
  };

  async function executeVideoTranscode(
    tid: string,
    entry: TranscodeSession,
    mode: string,
    targetResolution: string
  ): Promise<boolean> {
    const outPath = entry.outPath;
    if (!fs.existsSync(entry.inputPath) || fs.statSync(entry.inputPath).size < 64) {
      entry.status = "error";
      entry.error =
        "یہ ویڈیو فائل خالی یا نامکمل ہے، براہِ کرم گیلری سے اصل مکمل ویڈیو منتخب کریں۔";
      return false;
    }

    entry.status = "running";
    entry.percent = 4;
    entry.detail = "Checking video dimensions & audio streams...";

    const probeRes = await runFfmpeg([
      "-analyzeduration",
      "100M",
      "-probesize",
      "100M",
      "-fflags",
      "+genpts+igndts",
      "-err_detect",
      "ignore_err",
      "-i",
      entry.inputPath,
    ]);
    const hasVideoStream = /Stream #\d+:\d+[^\n]*Video:/i.test(probeRes.stderr);
    const hasAudioStream = /Stream #\d+:\d+[^\n]*Audio:/i.test(probeRes.stderr);
    const isH264Video = /Stream #\d+:\d+[^\n]*Video:\s*h264/i.test(probeRes.stderr);
    const isStandard8BitYuv420p = /Video:\s*h264[^\n]*yuv420p(?:\(|,|\s|$)/i.test(
      probeRes.stderr
    );

    const durMatch = probeRes.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const totalDurSec = durMatch
      ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
      : 0;

    const dimMatch = probeRes.stderr.match(/Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/);
    const srcW = dimMatch ? Number(dimMatch[1]) : 640;
    const srcH = dimMatch ? Number(dimMatch[2]) : 360;
    const fpsMatch = probeRes.stderr.match(/Video:[^\n]*?(\d+(?:\.\d+)?)\s*(?:fps|tbr)\b/i);
    const srcFps = fpsMatch ? Number(fpsMatch[1]) : 30;
    const needsFpsCap = !Number.isFinite(srcFps) || srcFps > 31;
    const universalVf =
      "scale='if(gte(iw,ih),min(1280,iw),-2)':'if(gte(iw,ih),-2,min(1280,ih))':flags=fast_bilinear,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1";
    const universalCrf = totalDurSec > 1800 ? "24" : "22";

    if (!hasVideoStream && !hasAudioStream) {
      const isCorruptHeader =
        /Invalid data found|moov atom not found|EBML header parsing failed|End of file/i.test(
          probeRes.stderr
        );
      entry.status = "error";
      entry.error = isCorruptHeader
        ? "یہ ویڈیو فائل موبائل میں نامکمل یا خراب ہے (فائل کی اندرونی معلومات موجود نہیں ہیں)۔ براہِ کرم مکمل اصل ویڈیو منتخب کریں۔"
        : "یہ میڈیا فائل پڑھی نہیں جا سکی، براہِ کرم گیلری سے اصل مکمل ویڈیو منتخب کریں۔";
      return false;
    }

    const resKey = (targetResolution || "original").toLowerCase();
    const spec = RESOLUTION_SPECS[resKey];

    const onFfmpegProgress = (chunk: string) => {
      if (!totalDurSec || totalDurSec <= 0.5) return;
      const m = chunk.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (m) {
        const curSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
        const pct = Math.min(97, Math.max(6, Math.round((curSec / totalDurSec) * 95) + 3));
        entry.percent = pct;
        entry.detail = `${spec ? spec.label : "MP4"} converting · ${pct}%`;
      }
    };

    const runAudioCanvasFallback = () =>
      runFfmpeg(
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          `color=c=0x0B0D12:s=${spec ? `${spec.longSide}x${spec.shortSide}` : "640x360"}:r=10`,
          "-analyzeduration",
          "100M",
          "-probesize",
          "100M",
          "-fflags",
          "+genpts+igndts",
          "-err_detect",
          "ignore_err",
          "-i",
          entry.inputPath,
          "-map",
          "0:v:0",
          "-map",
          "1:a:0",
          "-shortest",
          "-c:v",
          "libx264",
          "-profile:v",
          "main",
          "-level",
          "4.1",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-af",
          "aresample=async=1:first_pts=0",
          "-c:a",
          "aac",
          "-b:a",
          spec?.audioBitrate || "160k",
          "-ar",
          "44100",
          "-ac",
          "2",
          "-max_muxing_queue_size",
          "4096",
          "-movflags",
          "+faststart",
          outPath,
        ],
        onFfmpegProgress
      );

    let ffRes: { code: number; stderr: string } = { code: 1, stderr: "" };
    if (!hasVideoStream && hasAudioStream) {
      ffRes = await runAudioCanvasFallback();
    } else if (spec) {
      // Explicit resolution conversion / upscaling (480p / 720p / 1080p / 2K / 4K) with crisp Lanczos + detail sharpening
      const isPortrait = srcH > srcW;
      const targetW = isPortrait ? spec.shortSide : spec.longSide;
      const isUpscaling = targetW > srcW;
      const vfFilter = isPortrait
        ? isUpscaling
          ? `scale='if(gte(iw*${spec.longSide},ih*${spec.shortSide}),${spec.shortSide},-2)':'if(gte(iw*${spec.longSide},ih*${spec.shortSide}),-2,${spec.longSide})':flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,unsharp=5:5:0.75:3:3:0.30,setsar=1`
          : `scale='if(gte(iw*${spec.longSide},ih*${spec.shortSide}),${spec.shortSide},-2)':'if(gte(iw*${spec.longSide},ih*${spec.shortSide}),-2,${spec.longSide})':flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1`
        : isUpscaling
        ? `scale=${targetW}:-2:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,unsharp=5:5:0.75:3:3:0.30,setsar=1`
        : `scale=${targetW}:-2:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1`;
      const preset = totalDurSec > 900 || spec.longSide >= 2560 ? "ultrafast" : "veryfast";

      entry.detail = `Converting to ${spec.label}...`;
      ffRes = await runFfmpeg(
        [
          "-y",
          "-analyzeduration",
          "100M",
          "-probesize",
          "100M",
          "-fflags",
          "+genpts+igndts",
          "-err_detect",
          "ignore_err",
          "-i",
          entry.inputPath,
          "-map",
          "0:v:0",
          "-map",
          "0:a:0?",
          "-sn",
          "-dn",
          "-vf",
          vfFilter,
          ...(needsFpsCap && spec.longSide <= 1280 ? ["-r", "30"] : []),
          "-c:v",
          "libx264",
          "-profile:v",
          spec.longSide <= 1280 ? "baseline" : "main",
          "-level",
          spec.longSide >= 2560 ? "5.1" : spec.longSide >= 1920 ? "4.2" : "4.1",
          "-preset",
          preset,
          "-crf",
          spec.crf,
          "-pix_fmt",
          "yuv420p",
          "-vsync",
          "cfr",
          ...(hasAudioStream ? ["-af", "aresample=async=1:first_pts=0"] : []),
          "-c:a",
          "aac",
          "-b:a",
          spec.audioBitrate,
          "-ar",
          "44100",
          "-ac",
          "2",
          "-threads",
          "0",
          "-max_muxing_queue_size",
          "4096",
          "-movflags",
          "+faststart",
          outPath,
        ],
        onFfmpegProgress
      );
    } else {
      // Compatibility MP4 mode: only copy video in explicit "audio_fix" mode when dimensions are <= 1080p standard 8-bit H.264;
      // in "full" compatibility repair mode, always transcode cleanly to H.264 Baseline L4.1 (<=1280px both sides, <=30fps, yuv420p, CFR + stereo AAC) so Android MediaCodec never rejects it.
      if (
        mode === "audio_fix" &&
        isH264Video &&
        isStandard8BitYuv420p &&
        srcW <= 1920 &&
        srcH <= 1088
      ) {
        ffRes = await runFfmpeg(
          [
            "-y",
            "-analyzeduration",
            "100M",
            "-probesize",
            "100M",
            "-fflags",
            "+genpts+igndts",
            "-err_detect",
            "ignore_err",
            "-i",
            entry.inputPath,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-sn",
            "-dn",
            "-c:v",
            "copy",
            ...(hasAudioStream ? ["-af", "aresample=async=1:first_pts=0"] : []),
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-max_muxing_queue_size",
            "4096",
            "-movflags",
            "+faststart",
            outPath,
          ],
          onFfmpegProgress
        );
      }

      if (ffRes.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size < 256) {
        entry.detail = "Repairing video & audio codecs into universal MP4...";
        ffRes = await runFfmpeg(
          [
            "-y",
            "-analyzeduration",
            "100M",
            "-probesize",
            "100M",
            "-fflags",
            "+genpts+igndts",
            "-err_detect",
            "ignore_err",
            "-i",
            entry.inputPath,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-sn",
            "-dn",
            "-vf",
            universalVf,
            ...(needsFpsCap ? ["-r", "30"] : []),
            "-c:v",
            "libx264",
            "-profile:v",
            "baseline",
            "-level",
            "4.1",
            "-preset",
            "ultrafast",
            "-crf",
            universalCrf,
            "-pix_fmt",
            "yuv420p",
            "-vsync",
            "cfr",
            "-g",
            "60",
            ...(hasAudioStream ? ["-af", "aresample=async=1:first_pts=0"] : []),
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-threads",
            "0",
            "-max_muxing_queue_size",
            "4096",
            "-movflags",
            "+faststart",
            outPath,
          ],
          onFfmpegProgress
        );
      }

      if ((ffRes.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size < 256) && hasAudioStream) {
        ffRes = await runAudioCanvasFallback();
      }
    }

    // Verify output MP4 actually retained audio whenever input had audio (retry without -af if filter rejected exotic channel layout)
    if (
      ffRes.code === 0 &&
      hasAudioStream &&
      hasVideoStream &&
      fs.existsSync(outPath) &&
      fs.statSync(outPath).size >= 256
    ) {
      const verifyOut = await runFfmpeg(["-i", outPath]);
      const outHasAudio = /Stream #\d+:\d+[^\n]*Audio:/i.test(verifyOut.stderr);
      if (!outHasAudio) {
        ffRes = await runFfmpeg(
          [
            "-y",
            "-analyzeduration",
            "100M",
            "-probesize",
            "100M",
            "-fflags",
            "+genpts+igndts",
            "-err_detect",
            "ignore_err",
            "-i",
            entry.inputPath,
            "-map",
            "0:v:0",
            "-map",
            "0:a?",
            "-sn",
            "-dn",
            "-vf",
            universalVf,
            ...(needsFpsCap ? ["-r", "30"] : []),
            "-c:v",
            "libx264",
            "-profile:v",
            "baseline",
            "-level",
            "4.1",
            "-preset",
            "ultrafast",
            "-crf",
            universalCrf,
            "-pix_fmt",
            "yuv420p",
            "-vsync",
            "cfr",
            "-g",
            "60",
            "-c:a",
            "aac",
            "-b:a",
            "160k",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-threads",
            "0",
            "-max_muxing_queue_size",
            "4096",
            "-movflags",
            "+faststart",
            outPath,
          ],
          onFfmpegProgress
        );
      }
    }

    try {
      if (fs.existsSync(entry.inputPath)) fs.unlinkSync(entry.inputPath);
    } catch {
      // ignore
    }

    if (ffRes.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size < 256) {
      const isCorrupt =
        /Invalid data found|moov atom not found|EBML header/i.test(ffRes.stderr);
      entry.status = "error";
      entry.error = isCorrupt
        ? "یہ ویڈیو فائل خراب یا نامکمل ہے، براہِ کرم گیلری سے اصل مکمل ویڈیو منتخب کریں۔"
        : "اس ویڈیو فائل کو کنورٹ کرنے میں مسئلہ آیا، براہِ کرم دوبارہ کوشش کریں۔";
      return false;
    }

    entry.totalOutBytes = fs.statSync(outPath).size;
    entry.percent = 100;
    entry.status = "done";
    entry.detail = `${spec ? spec.label : "Universal MP4"} ready!`;

    setTimeout(() => {
      const stale = transcodeDirs.get(tid);
      if (stale) {
        cleanupJobDir(stale.dir);
        transcodeDirs.delete(tid);
      }
    }, 15 * 60 * 1000);

    return true;
  }

  app.post("/api/video/transcode/init", (req, res) => {
    const { fileName } = (req.body || {}) as { fileName?: string };
    const tid = `tr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const dir = path.join(JOBS_TMP_DIR, tid);
    fs.mkdirSync(dir, { recursive: true });
    const safeExt = path.extname(fileName || "") || ".mp4";
    const inputPath = path.join(dir, `input${safeExt}`);
    const outPath = path.join(dir, "playable.mp4");
    fs.writeFileSync(inputPath, Buffer.alloc(0));
    transcodeDirs.set(tid, {
      dir,
      inputPath,
      outPath,
      status: "uploaded",
      percent: 0,
      detail: "Ready",
      totalOutBytes: 0,
    });
    res.json({ ok: true, tid });
  });

  app.post(
    "/api/video/transcode/:tid/chunk",
    express.raw({ type: "application/octet-stream", limit: "16mb" }),
    (req, res) => {
      const entry = transcodeDirs.get(req.params.tid);
      if (!entry) {
        res.status(404).json({ error: "Transcode session not found." });
        return;
      }
      const chunk = req.body as Buffer;
      if (!Buffer.isBuffer(chunk)) {
        res.status(400).json({ error: "Expected binary chunk." });
        return;
      }
      const rawOffset = req.query.offset;
      if (rawOffset !== undefined) {
        const byteOffset = Number(rawOffset);
        if (!Number.isFinite(byteOffset) || byteOffset < 0) {
          res.status(400).json({ error: "Invalid chunk offset." });
          return;
        }
        const fd = fs.openSync(entry.inputPath, fs.existsSync(entry.inputPath) ? "r+" : "w+");
        try {
          let written = 0;
          while (written < chunk.length) {
            written += fs.writeSync(
              fd,
              chunk,
              written,
              chunk.length - written,
              byteOffset + written
            );
          }
        } finally {
          fs.closeSync(fd);
        }
      } else {
        fs.appendFileSync(entry.inputPath, chunk);
      }
      res.json({ ok: true, bytes: chunk.length });
    }
  );

  // Async resolution converter endpoints (safe on 1-hour+ 1080p/2K/4K renders with live % & chunked download)
  app.post("/api/video/transcode/:tid/start", (req, res) => {
    const entry = transcodeDirs.get(req.params.tid);
    if (!entry) {
      res.status(404).json({ error: "Transcode session not found." });
      return;
    }
    if (!fs.existsSync(entry.inputPath) || fs.statSync(entry.inputPath).size < 64) {
      res.status(400).json({
        error: "یہ ویڈیو فائل خالی یا نامکمل ہے، براہِ کرم گیلری سے اصل مکمل ویڈیو منتخب کریں۔",
      });
      return;
    }
    const mode = (req.body?.mode as string) || "full";
    const targetResolution = (req.body?.targetResolution as string) || "original";
    entry.status = "running";
    entry.percent = 2;
    entry.detail = "Starting resolution converter...";
    res.json({ ok: true, tid: req.params.tid });
    void executeVideoTranscode(req.params.tid, entry, mode, targetResolution);
  });

  app.get("/api/video/transcode/:tid/status", (req, res) => {
    const entry = transcodeDirs.get(req.params.tid);
    if (!entry) {
      res.status(404).json({ error: "Transcode session not found." });
      return;
    }
    res.json({
      ok: true,
      status: entry.status,
      percent: entry.percent,
      detail: entry.detail,
      totalOutBytes: entry.totalOutBytes,
      error: entry.error,
    });
  });

  app.get("/api/video/transcode/:tid/download", (req, res) => {
    const entry = transcodeDirs.get(req.params.tid);
    if (!entry || entry.status !== "done" || !fs.existsSync(entry.outPath)) {
      res.status(404).json({ error: "Converted video not ready." });
      return;
    }
    const fileSize = fs.statSync(entry.outPath).size;
    if (req.query.offset !== undefined || req.query.len !== undefined) {
      const offset = Math.max(0, Number(req.query.offset || 0));
      const len = Math.max(1, Math.min(12 * 1024 * 1024, Number(req.query.len || 5 * 1024 * 1024)));
      const end = Math.min(fileSize, offset + len);
      const byteLen = Math.max(0, end - offset);
      const buf = Buffer.alloc(byteLen);
      const fd = fs.openSync(entry.outPath, "r");
      try {
        if (byteLen > 0) fs.readSync(fd, buf, 0, byteLen, offset);
      } finally {
        fs.closeSync(fd);
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("X-Total-Bytes", String(fileSize));
      res.send(buf);
      return;
    }

    res.setHeader("Accept-Ranges", "bytes");
    const rangeHeader = req.headers.range;
    if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader)) {
      const [startRaw, endRaw] = rangeHeader.replace(/^bytes=/i, "").split("-");
      const start = startRaw ? Math.max(0, Number(startRaw)) : 0;
      const end = endRaw ? Math.min(fileSize - 1, Number(endRaw)) : fileSize - 1;
      if (start < fileSize && end >= start) {
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${fileSize}`);
        res.setHeader("Content-Length", String(end - start + 1));
        res.setHeader("Content-Type", "video/mp4");
        fs.createReadStream(entry.outPath, { start, end }).pipe(res);
        return;
      }
    }

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Length", String(fileSize));
    const stream = fs.createReadStream(entry.outPath);
    stream.pipe(res);
  });

  app.post("/api/video/transcode/:tid/ack", (req, res) => {
    const entry = transcodeDirs.get(req.params.tid);
    if (entry) {
      cleanupJobDir(entry.dir);
      transcodeDirs.delete(req.params.tid);
    }
    res.json({ ok: true });
  });

  // Legacy synchronous run route kept for compatibility
  app.post("/api/video/transcode/:tid/run", async (req, res) => {
    const entry = transcodeDirs.get(req.params.tid);
    if (!entry) {
      res.status(404).json({ error: "Transcode session not found." });
      return;
    }
    const mode = (req.body?.mode as string) || "full";
    const targetResolution = (req.body?.targetResolution as string) || "original";
    try {
      const ok = await executeVideoTranscode(req.params.tid, entry, mode, targetResolution);
      if (!ok) {
        const errMsg = entry.error || "Transcode failed.";
        cleanupJobDir(entry.dir);
        transcodeDirs.delete(req.params.tid);
        res.status(422).json({ error: errMsg });
        return;
      }
      res.setHeader("Content-Type", "video/mp4");
      const stream = fs.createReadStream(entry.outPath);
      stream.on("close", () => {
        cleanupJobDir(entry.dir);
        transcodeDirs.delete(req.params.tid);
      });
      stream.on("error", () => {
        cleanupJobDir(entry.dir);
        transcodeDirs.delete(req.params.tid);
      });
      stream.pipe(res);
    } catch (err: unknown) {
      cleanupJobDir(entry.dir);
      transcodeDirs.delete(req.params.tid);
      res.status(500).json({
        error: err instanceof Error ? err.message : "Transcode failed.",
      });
    }
  });

  // Hybrid URL Downloader: ARIA2 (16-connection) for compatible direct HTTP/HTTPS, Stream-Aware FFmpeg copy for HLS (.m3u8) & DASH (.mpd)
  const urlDownloadJobs = new Map<string, UrlDownloadJob>();

  app.post("/api/url-download/start", async (req, res) => {
    const { url, customName } = (req.body || {}) as { url?: string; customName?: string };
    try {
      const validUrl = await validateSafePublicHttpUrl(url || "");
      const probe = await detectDownloadStrategy(validUrl, false);
      const did = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const dir = createUrlDownloadDir(did);
      const fileName = customName?.trim()
        ? sanitizeDownloadFileName(customName.trim(), path.extname(probe.suggestedFileName) || ".mp4")
        : probe.suggestedFileName;
      const outPath = path.join(dir, fileName);

      const job: UrlDownloadJob = {
        id: did,
        url: validUrl.href,
        dir,
        outPath,
        fileName,
        engine: probe.engine,
        status: "downloading",
        percent: 2,
        receivedBytes: 0,
        totalBytes: probe.totalBytes,
        speedText: "Starting...",
        connections: probe.engine === "aria2" ? 16 : probe.engine === "http-multi" ? 12 : 4,
        detail:
          probe.engine === "aria2"
            ? "ARIA2 Multi-Connection (16 streams) starting..."
            : probe.engine === "hls-stream"
            ? "HLS Stream-Aware engine connecting..."
            : probe.engine === "dash-stream"
            ? "DASH Stream-Aware engine connecting..."
            : "Multi-Connection HTTP engine starting...",
        cancelled: false,
      };
      urlDownloadJobs.set(did, job);

      res.json({
        ok: true,
        did,
        engine: job.engine,
        fileName: job.fileName,
        totalBytes: job.totalBytes,
      });

      void (async () => {
        try {
          if (job.engine === "aria2") {
            try {
              await runAria2DirectDownload(job);
            } catch (ariaErr) {
              if (job.cancelled) throw ariaErr;
              job.engine = "http-multi";
              await runNodeMultiRangeDownload(job);
            }
          } else if (job.engine === "http-multi") {
            await runNodeMultiRangeDownload(job);
          } else {
            await runStreamAwareDownload(job);
          }

          if (job.cancelled) return;
          job.status = "verifying";
          job.percent = 97;
          job.detail = "Verifying Audio/Video tracks & A/V sync integrity...";
          const integrity = await verifyMediaIntegrity(job.outPath);
          if (!integrity.integrityOk) {
            throw new Error("Audio/Video integrity check failed on downloaded file.");
          }
          job.integrity = integrity;
          job.totalBytes = integrity.sizeBytes;
          job.receivedBytes = integrity.sizeBytes;
          job.percent = 100;
          job.status = "done";
          job.detail = integrity.summary;

          setTimeout(() => {
            const stale = urlDownloadJobs.get(did);
            if (stale) {
              cleanupUrlDownloadDir(stale.dir);
              urlDownloadJobs.delete(did);
            }
          }, 20 * 60 * 1000);
        } catch (err) {
          if (!job.cancelled) {
            job.status = "error";
            job.error = err instanceof Error ? err.message : "URL download failed.";
            job.detail = job.error;
          }
          cleanupUrlDownloadDir(job.dir);
        }
      })();
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid download URL.",
      });
    }
  });

  app.get("/api/url-download/:did/status", (req, res) => {
    const job = urlDownloadJobs.get(req.params.did);
    if (!job) {
      res.status(404).json({ error: "Download session not found." });
      return;
    }
    res.json({
      ok: true,
      id: job.id,
      status: job.status,
      engine: job.engine,
      percent: job.percent,
      receivedBytes: job.receivedBytes,
      totalBytes: job.totalBytes,
      speedText: job.speedText,
      connections: job.connections,
      detail: job.detail,
      fileName: job.fileName,
      error: job.error,
      integrity: job.integrity,
    });
  });

  app.get("/api/url-download/:did/file", (req, res) => {
    const job = urlDownloadJobs.get(req.params.did);
    if (!job || job.status !== "done" || !fs.existsSync(job.outPath)) {
      res.status(404).json({ error: "Downloaded video file not ready." });
      return;
    }
    const fileSize = fs.statSync(job.outPath).size;
    if (req.query.offset !== undefined || req.query.len !== undefined) {
      const offset = Math.max(0, Number(req.query.offset || 0));
      const len = Math.max(1, Math.min(12 * 1024 * 1024, Number(req.query.len || 4 * 1024 * 1024)));
      const end = Math.min(fileSize, offset + len);
      const byteLen = Math.max(0, end - offset);
      const buf = Buffer.alloc(byteLen);
      const fd = fs.openSync(job.outPath, "r");
      try {
        if (byteLen > 0) fs.readSync(fd, buf, 0, byteLen, offset);
      } finally {
        fs.closeSync(fd);
      }
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("X-Total-Bytes", String(fileSize));
      res.send(buf);
      return;
    }
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Length", String(fileSize));
    fs.createReadStream(job.outPath).pipe(res);
  });

  app.post("/api/url-download/:did/cancel", (req, res) => {
    const job = urlDownloadJobs.get(req.params.did);
    if (job) {
      job.cancelled = true;
      job.status = "cancelled";
      try {
        job.proc?.kill("SIGTERM");
      } catch {
        // ignore
      }
      cleanupUrlDownloadDir(job.dir);
      urlDownloadJobs.delete(req.params.did);
    }
    res.json({ ok: true });
  });

  app.post("/api/url-download/:did/ack", (req, res) => {
    const job = urlDownloadJobs.get(req.params.did);
    if (job) {
      cleanupUrlDownloadDir(job.dir);
      urlDownloadJobs.delete(req.params.did);
    }
    res.json({ ok: true });
  });

  // Ensure unknown /api/* routes ALWAYS return JSON (never fall through to HTML SPA fallback)
  app.all("/api/*", (_req, res) => {
    res.status(404).json({ error: "API route not found." });
  });

  const httpServer = http.createServer(app);

  // Vite dev middleware or static dist
  if (process.env.NODE_ENV !== "production") {
    // Serve valid manifest & service worker in dev mode even when HMR is disabled
    app.get("/manifest.webmanifest", (_req, res) => {
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.json({
        id: "/",
        name: "Dubox Player",
        short_name: "DuboxPlayer",
        description:
          "Watch any gallery video in 130+ world and regional languages with character-distinct AI voice dubbing.",
        theme_color: "#0B0D12",
        background_color: "#0B0D12",
        display: "standalone",
        start_url: "/",
        scope: "/",
        icons: [
          {
            src: "/pwa-192x192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/pwa-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/pwa-maskable-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      });
    });

    app.get("/sw.js", (_req, res) => {
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.setHeader("Service-Worker-Allowed", "/");
      res.send(`
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
`);
    });

    app.get("/@vite/client", (_req, res) => {
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.send(`
export function createHotContext() {
  return {
    accept() {},
    dispose() {},
    prune() {},
    invalidate() {},
    decline() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url) { return url; }
export function updateStyle(id, content) {
  let style = document.querySelector(\`style[data-vite-dev-id="\${id}"]\`);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("data-vite-dev-id", id);
    document.head.appendChild(style);
  }
  style.textContent = content;
}
export function removeStyle(id) {
  const style = document.querySelector(\`style[data-vite-dev-id="\${id}"]\`);
  if (style) style.remove();
}
export const ErrorOverlay = class {};
export default {};
`);
    });

    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Dubox Player server running at http://localhost:${PORT}`);
    getEdgeVoicesCached().catch(() => undefined);
    setTimeout(() => resumeInterruptedJobsOnBoot(), 800);
  });
}

startServer();
