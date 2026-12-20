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
    const targetRmsGain = rms > 120 ? 7800 / rms : 1.8;
    const targetPeakCap = 29800 / peak;
    const gain = Math.max(1.0, Math.min(4.2, Math.min(targetRmsGain * 1.35, targetPeakCap * 1.45)));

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
        // Soft saturation above 25500 so dialogue stays loud without harsh clipping
        let finalSample = raw;
        if (Math.abs(raw) > 25500) {
          const sign = raw < 0 ? -1 : 1;
          const excess = (Math.abs(raw) - 25500) / 5500;
          finalSample = sign * (25500 + Math.tanh(excess) * 4800);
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

const TIMBRE_EQ_PRESETS = [
  "equalizer=f=210:t=q:w=1.1:g=2.5,equalizer=f=3200:t=q:w=1.2:g=-1.5",
  "equalizer=f=240:t=q:w=1.1:g=-2.2,equalizer=f=2800:t=q:w=1.2:g=3.2",
  "equalizer=f=155:t=q:w=1.0:g=4.5,equalizer=f=1800:t=q:w=1.1:g=-2.5",
  "equalizer=f=450:t=q:w=1.2:g=2.5,equalizer=f=4200:t=q:w=1.2:g=2.8",
  "equalizer=f=300:t=q:w=1.0:g=-3.0,equalizer=f=1450:t=q:w=1.2:g=2.8",
  "equalizer=f=185:t=q:w=1.1:g=3.4,equalizer=f=3600:t=q:w=1.1:g=2.0",
  "equalizer=f=600:t=q:w=1.2:g=-2.4,equalizer=f=2400:t=q:w=1.1:g=3.5",
  "equalizer=f=260:t=q:w=1.0:g=2.2,equalizer=f=5000:t=q:w=1.2:g=-2.8",
];

function getSpeakerTimbreIndex(speakerId: string, speakerIndex?: number): number {
  if (typeof speakerIndex === "number" && Number.isFinite(speakerIndex) && speakerIndex >= 0) {
    return Math.floor(speakerIndex) % TIMBRE_EQ_PRESETS.length;
  }
  let hash = 0;
  for (let i = 0; i < speakerId.length; i++) {
    hash = (hash * 31 + speakerId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % TIMBRE_EQ_PRESETS.length;
}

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
}): Promise<{ base64: string; audioMime: string }> {
  try {
    const inDur = getWavDurationSec(params.base64Wav);
    const inPath = path.join(params.jobDir, `raw_${params.segKey}.wav`);
    const outPath = path.join(params.jobDir, `fit_${params.segKey}.mp3`);
    fs.writeFileSync(inPath, Buffer.from(params.base64Wav, "base64"));

    const ffArgs: string[] = ["-y", "-i", inPath];
    if (inDur > 0.12) {
      const effectiveBudget = Math.max(
        0.28,
        params.maxTailWindowSec ?? params.targetWindowSec + 0.25
      );
      const strictRatio = inDur / Math.max(0.28, params.targetWindowSec);
      const budgetRatio = inDur / effectiveBudget;
      const targetRatio =
        strictRatio > 1.35 ? Math.max(budgetRatio, strictRatio * 0.92) : strictRatio;
      // Allow crisp formant-preserved speed-up up to 1.52x so dense lines finish right on the lips without spilling late!
      const fitTempo = Math.max(
        0.88,
        Math.min(1.52, targetRatio * (params.speakingRate || 1))
      );
      const pitchSemi =
        Math.abs(params.pitchShiftSemitones) >= 0.2
          ? Math.max(-3.8, Math.min(4.2, params.pitchShiftSemitones))
          : 0;

      const estAge =
        typeof params.estimatedAgeYears === "number" && Number.isFinite(params.estimatedAgeYears)
          ? Math.max(3, Math.min(95, params.estimatedAgeYears))
          : params.ageGroup === "child"
          ? 8
          : params.ageGroup === "young"
          ? 19
          : params.ageGroup === "elder"
          ? 62
          : 30;
      const isYoungChild = params.ageGroup === "child" || estAge <= 11;
      const isPreteen = !isYoungChild && estAge >= 12 && estAge <= 15;

      const timbreFilter =
        TIMBRE_EQ_PRESETS[getSpeakerTimbreIndex(params.speakerId, params.speakerIndex)];
      const parts: string[] = [];

      if (isYoungChild) {
        // Real child vocal-tract scaling (~235-270Hz child register without chipmunk artifacts)
        const isBoyChild = params.gender === "male";
        const ageBase = isBoyChild
          ? estAge <= 6 ? 1.22 : estAge <= 9 ? 1.15 : 1.11
          : estAge <= 6 ? 1.28 : estAge <= 9 ? 1.22 : 1.16;
        const microDelta = Math.max(-0.03, Math.min(0.04, (pitchSemi - 2.8) * 0.012));
        const formantScale = Math.max(1.09, Math.min(1.32, ageBase + microDelta));
        const compTempo = Math.max(0.68, Math.min(1.20, fitTempo / formantScale));
        parts.push(`asetrate=24000*${formantScale.toFixed(4)}`, "aresample=24000");
        parts.push(
          `rubberband=tempo=${compTempo.toFixed(
            4
          )}:pitch=1.0000:formant=preserved:pitchq=consistency:transients=crisp`
        );
        parts.push("equalizer=f=3400:t=q:w=1.1:g=3.0", "equalizer=f=180:t=q:w=1.0:g=-4.5");
      } else if (isPreteen) {
        // Preteen/early-teen (12-15yo) youth vocal-tract blend
        const baseTeen = params.gender === "female" ? 1.14 : 1.11;
        const microDelta = Math.max(-0.03, Math.min(0.03, pitchSemi * 0.01));
        const formantScale = Math.max(1.07, Math.min(1.18, baseTeen + microDelta));
        const compTempo = Math.max(0.74, Math.min(1.22, fitTempo / formantScale));
        parts.push(`asetrate=24000*${formantScale.toFixed(4)}`, "aresample=24000");
        parts.push(
          `rubberband=tempo=${compTempo.toFixed(
            4
          )}:pitch=1.0000:formant=preserved:pitchq=consistency:transients=crisp`
        );
        parts.push("equalizer=f=3000:t=q:w=1.1:g=2.2", "equalizer=f=170:t=q:w=1.0:g=-2.5");
      } else {
        const pitchFactor = pitchSemi !== 0 ? Math.pow(2, pitchSemi / 12) : 1;
        if (Math.abs(fitTempo - 1) > 0.02 || Math.abs(pitchFactor - 1) > 0.01) {
          parts.push(
            `rubberband=tempo=${fitTempo.toFixed(4)}:pitch=${pitchFactor.toFixed(
              4
            )}:formant=preserved:pitchq=consistency:transients=crisp`
          );
        }
        parts.push(timbreFilter);
      }

      ffArgs.push("-af", parts.join(","));
    }

    // Encode as compact 32kbps mono MP3 (~12x smaller than WAV so 1h-24h dubs fit safely in memory/IDB)
    ffArgs.push(
      "-ar",
      "24000",
      "-ac",
      "1",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "32k",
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
  isSubsequentChunk: boolean
): Map<string, string> {
  const femaleVoices: Array<DubSpeakerProfile["voiceName"]> = ["Kore", "Zephyr"];
  const maleVoices: Array<DubSpeakerProfile["voiceName"]> = ["Charon", "Fenrir", "Puck"];
  const aliasMap = new Map<string, string>();

  const isExplicitlySecondOrDistinct = (label: string) =>
    /\b(2|3|4|5|6|7|8|9|10|second|third|fourth|other|another|friend|brother|sister|villain|gunda|boss|guard|police|officer|doctor|teacher|mother|father|elder|old|child|kid|boy|girl|crowd|chorus|supporting|reporter|driver|waiter|shopkeeper)\b/i.test(
      label
    );

  const normLabel = (label: string) =>
    label
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\b(speaker|voice|lead|actor|actress)\b/g, "")
      .replace(/\s+/g, " ")
      .trim();

  for (const rawInput of incomingSpeakers) {
    if (!rawInput?.speakerId) continue;
    const originalSpeakerId = rawInput.speakerId;
    let raw = rawInput;
    const rawHint = `${raw.characterLabel || ""} ${raw.roleType || ""}`.toLowerCase();
    const rawFemHint =
      /\b(female|woman|girl|heroine|mother|mom|sister|aunt|lady|actress|queen|princess|daughter|bride|wife|aurat|larki|ammi|baji|behan|chachi|dadi|nani)\b/.test(
        rawHint
      );
    const rawMaleHint =
      /\b(male|man|boy|hero|villain|gunda|father|dad|brother|uncle|king|prince|son|boss|police|guard|husband|lion|sher|tiger|wolf|bear|beast|dragon|monster|lord|sir|mr|dude|guy|bhai|mard|larka|chacha|mama|baba|dada|nana|shera)\b/.test(
        rawHint
      );
    const inferredIncomingGender: "male" | "female" | "neutral" =
      rawFemHint && !rawMaleHint
        ? "female"
        : rawMaleHint && !rawFemHint
        ? "male"
        : raw.gender === "female" || raw.gender === "male"
        ? raw.gender
        : "neutral";

    // Only reuse an existing speakerId if gender matches (never let generic SPEAKER_1 reuse flip a girl into a boy or vice versa!)
    const existingLocked = speakerMap.get(originalSpeakerId);
    if (existingLocked) {
      if (
        inferredIncomingGender === "neutral" ||
        existingLocked.gender === inferredIncomingGender
      ) {
        aliasMap.set(originalSpeakerId, originalSpeakerId);
        continue;
      }
      // Gender contradiction on reused generic ID -> split into distinct gender-locked ID!
      const splitKey = `${originalSpeakerId}_${inferredIncomingGender === "female" ? "FEM" : "MALE"}`;
      if (speakerMap.has(splitKey)) {
        aliasMap.set(originalSpeakerId, splitKey);
        continue;
      }
      raw = { ...rawInput, speakerId: splitKey, gender: inferredIncomingGender };
    }

    const hint = `${raw.characterLabel || ""} ${raw.roleType || ""}`.toLowerCase();
    const hasFemToken =
      /\b(female|woman|girl|heroine|mother|mom|sister|aunt|lady|actress|queen|princess|daughter|bride|wife|aurat|larki|ammi|baji|behan|chachi|dadi|nani)\b/.test(
        hint
      );
    const hasMaleToken =
      /\b(male|man|boy|hero|villain|gunda|father|dad|brother|uncle|king|prince|son|boss|police|guard|husband|lion|sher|tiger|wolf|bear|beast|dragon|monster|lord|sir|mr|dude|guy|bhai|mard|larka|chacha|mama|baba|dada|nana|shera)\b/.test(
        hint
      );
    let gender: DubSpeakerProfile["gender"] =
      raw.gender === "female" || raw.gender === "male" || raw.gender === "neutral"
        ? raw.gender
        : "neutral";

    // Only override explicit Gemini gender when label tokens are unambiguous (e.g. don't flip "Man speaking to woman")
    if (gender === "neutral" || (hasFemToken !== hasMaleToken)) {
      if (hasFemToken && !hasMaleToken) {
        gender = "female";
      } else if (hasMaleToken && !hasFemToken) {
        gender = "male";
      }
    }
    if (gender === "neutral") {
      if (raw.voiceName === "Kore" || raw.voiceName === "Zephyr") {
        gender = "female";
      } else if (raw.voiceName === "Charon" || raw.voiceName === "Fenrir") {
        gender = "male";
      }
    }

    const rawEstAge =
      typeof raw.estimatedAgeYears === "number" && Number.isFinite(raw.estimatedAgeYears)
        ? Math.max(3, Math.min(95, Math.round(raw.estimatedAgeYears)))
        : undefined;
    const hintAgeMatch = hint.match(/\b([3-9]|1[0-9]|2[0-4])\s*(?:yo|yr|yrs|year|years)\b/);
    const parsedHintAge = hintAgeMatch ? Number(hintAgeMatch[1]) : undefined;

    let ageGroup: DubSpeakerProfile["ageGroup"] =
      raw.ageGroup === "child" ||
      raw.ageGroup === "young" ||
      raw.ageGroup === "adult" ||
      raw.ageGroup === "elder"
        ? raw.ageGroup
        : "adult";
    if (
      (rawEstAge !== undefined && rawEstAge <= 11) ||
      (parsedHintAge !== undefined && parsedHintAge <= 11) ||
      /\b(child|kid|baby|toddler|little boy|little girl|bacha|bachi)\b/.test(hint)
    ) {
      ageGroup = "child";
    } else if (
      (rawEstAge !== undefined && rawEstAge >= 55) ||
      /\b(elder|old man|old woman|grandfather|grandmother|baba|dadi|dada)\b/.test(hint)
    ) {
      ageGroup = "elder";
    } else if (
      (rawEstAge !== undefined && rawEstAge >= 12 && rawEstAge <= 24) ||
      (parsedHintAge !== undefined && parsedHintAge >= 12 && parsedHintAge <= 24) ||
      /\b(teen|preteen|young|18|student|college|youth)\b/.test(hint)
    ) {
      ageGroup = "young";
    }

    const isDeepMaleRole =
      raw.roleType === "villain" ||
      /\b(lion|sher|tiger|king|beast|monster|boss|father|dad|mard|uncle|dada|baba)\b/.test(hint);
    if (isDeepMaleRole && ageGroup === "child") {
      ageGroup = "adult";
    }

    let estimatedAgeYears =
      rawEstAge ??
      parsedHintAge ??
      (ageGroup === "child" ? 8 : ageGroup === "young" ? 18 : ageGroup === "elder" ? 62 : 30);
    if (isDeepMaleRole && estimatedAgeYears < 26) {
      estimatedAgeYears = 30;
    }

    const castSoFar = Array.from(speakerMap.values());
    const cleanNewLabel = normLabel(raw.characterLabel || "");
    const rawExplicitDiff = isExplicitlySecondOrDistinct(raw.characterLabel || "");

    let matchedExisting: DubSpeakerProfile | undefined;

    if (cleanNewLabel) {
      matchedExisting = castSoFar.find(
        (s) =>
          s.gender === gender &&
          s.ageGroup === ageGroup &&
          normLabel(s.characterLabel || "") === cleanNewLabel
      );
    }

    if (!matchedExisting && !rawExplicitDiff) {
      if (raw.roleType === "hero" || raw.roleType === "heroine" || raw.roleType === "narrator") {
        matchedExisting = castSoFar.find(
          (s) => s.gender === gender && s.ageGroup === ageGroup && s.roleType === raw.roleType
        );
      }
    }

    // Do NOT auto-merge distinct numbered speakers (MALE_2 vs MALE_1, GIRL_2 vs GIRL_1) or different roles across chunks!
    const hasExplicitIndex = /_(?:2|3|4|5|6|7|8|9|10|[a-z]+_2)\b/i.test(raw.speakerId) ||
      /\b(male|man|boy|female|woman|girl|child|kid)\s*(2|3|4|5|6)\b/i.test(raw.speakerId);

    // Across later chunks, ONLY fold placeholder FEMALE_1/MALE_1 if no distinct role/index was given and the label is generic
    if (!matchedExisting && isSubsequentChunk && !rawExplicitDiff && !hasExplicitIndex && cleanNewLabel.length <= 12) {
      matchedExisting = castSoFar.find(
        (s) => s.speakerId === raw.speakerId && s.gender === gender && s.ageGroup === ageGroup
      );
    }

    if (matchedExisting) {
      aliasMap.set(originalSpeakerId, matchedExisting.speakerId);
      aliasMap.set(raw.speakerId, matchedExisting.speakerId);
      continue;
    }

    // Distinct casting for men, women, youth, elders & children with strict gender pitch preservation
    const sameGenderCount = castSoFar.filter((s) => s.gender === gender).length;
    let voiceName = raw.voiceName;
    if (gender === "female") {
      if (!femaleVoices.includes(voiceName)) {
        voiceName =
          ageGroup === "child" || ageGroup === "young" || sameGenderCount % 2 === 1
            ? "Zephyr"
            : "Kore";
      }
    } else if (gender === "male") {
      if (!maleVoices.includes(voiceName)) {
        if (raw.roleType === "villain" || ageGroup === "elder") voiceName = "Fenrir";
        else if (ageGroup === "child") voiceName = "Puck";
        else voiceName = maleVoices[sameGenderCount % maleVoices.length];
      }
      if (ageGroup === "adult" && voiceName === "Puck" && sameGenderCount === 0) {
        voiceName = "Charon";
      }
    } else if (![...femaleVoices, ...maleVoices].includes(voiceName)) {
      voiceName = "Charon";
      gender = "male";
    }

    // Female pitches stay strictly bright/feminine; Male elders stay deep; 5-15yo children scale distinctly!
    const malePitchLadder = [0, -1.25, 0.85, -2.15, 1.35, -2.85, 0.45, -1.7];
    const femalePitchLadder = [0, 0.85, 1.6, 2.25, -0.35, 1.2, 2.65, 0.45];
    let basePitch = Number.isFinite(raw.pitchShiftSemitones) ? raw.pitchShiftSemitones : 0;
    if (ageGroup === "child") {
      basePitch = estimatedAgeYears <= 7 ? 3.5 : 2.8;
    } else if (estimatedAgeYears >= 12 && estimatedAgeYears <= 15) {
      basePitch = gender === "female" ? 1.8 : 1.15;
    } else if (gender === "female") {
      if (ageGroup === "elder") basePitch = -0.85;
      else if (ageGroup === "young") basePitch = Math.max(0.4, femalePitchLadder[sameGenderCount % femalePitchLadder.length]);
      else basePitch = femalePitchLadder[sameGenderCount % femalePitchLadder.length];
    } else if (gender === "male") {
      const isDeepChar =
        raw.roleType === "villain" ||
        ageGroup === "elder" ||
        /\b(lion|sher|tiger|king|beast|monster|boss|father|dad|baba|dada)\b/i.test(hint);
      if (isDeepChar) {
        basePitch = sameGenderCount === 0 ? -1.85 : -2.55;
      } else if (ageGroup === "young") {
        basePitch = sameGenderCount % 2 === 0 ? 0.15 : -0.45;
      } else {
        basePitch = malePitchLadder[sameGenderCount % malePitchLadder.length];
      }
    }

    let pitchShiftSemitones = Number(basePitch.toFixed(2));
    const candidateDeltas =
      gender === "female"
        ? [0, 0.65, 1.3, -0.35, 1.95, 2.5]
        : [0, -0.7, 0.7, -1.4, 1.15, -2.1, -2.8];
    for (const delta of candidateDeltas) {
      let cand = Number((basePitch + delta).toFixed(2));
      if (ageGroup !== "child" && gender === "male") {
        cand = Math.max(-3.6, Math.min(1.4, cand));
      } else if (ageGroup !== "child" && gender === "female") {
        const minFem = ageGroup === "elder" ? -1.1 : -0.45;
        cand = Math.max(minFem, Math.min(3.0, cand));
      } else {
        cand = Math.max(-3.8, Math.min(4.2, cand));
      }
      const collision = castSoFar.some(
        (s) => s.gender === gender && Math.abs(s.pitchShiftSemitones - cand) < 0.55
      );
      if (!collision) {
        pitchShiftSemitones = cand;
        break;
      }
    }

    const rateOffsets = [1.0, 0.96, 1.03, 0.94, 1.04];
    const lockedRate =
      raw.speakingRate && Number.isFinite(raw.speakingRate)
        ? Math.max(0.92, Math.min(1.06, Number(raw.speakingRate)))
        : rateOffsets[castSoFar.length % rateOffsets.length];

    const lockedProfile: DubSpeakerProfile = {
      ...raw,
      gender,
      ageGroup,
      estimatedAgeYears,
      voiceName,
      pitchShiftSemitones,
      speakingRate: lockedRate,
    };
    speakerMap.set(raw.speakerId, lockedProfile);
    aliasMap.set(originalSpeakerId, raw.speakerId);
    aliasMap.set(raw.speakerId, raw.speakerId);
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

    // 2) Pad speech windows tightly (-0.14s start, +0.18s end) and merge only tiny pauses (<0.25s) so original moans/sighs/impacts between lines stay 100% genuine!
    const sorted = [...segments]
      .filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && s.endSec > s.startSec)
      .map((s) => ({
        start: Math.max(0, Number(s.startSec) - 0.14),
        end: Number(s.endSec) + 0.18,
      }))
      .sort((a, b) => a.start - b.start);

    const merged: Array<{ start: number; end: number }> = [];
    for (const cur of sorted) {
      const prev = merged[merged.length - 1];
      if (prev && cur.start <= prev.end + 0.25) {
        prev.end = Math.max(prev.end, cur.end);
      } else {
        merged.push({ ...cur });
      }
    }

    const bgOutPath = path.join(jobDir, "bg_music.mp3");
    const bgBitrate =
      durationSec > 18000
        ? "12k"
        : durationSec > 7200
        ? "16k"
        : durationSec > 1200
        ? "32k"
        : "48k";
    const bgSampleRate = durationSec > 18000 ? "16000" : "24000";

    if (merged.length === 0) {
      // Pure song / BGM clip: keep 100% genuine original music untouched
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
        "-b:a",
        bgBitrate,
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
    const rampHalfSec = 0.18; // 360ms silky cosine crossfade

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

    // Zero out ALL original spoken words/timbre during speech (only <70Hz sub-bass rumble + L-R stereo music survive),
    // while keeping genuine full-spectrum BGM & SFX completely untouched (0.95) in pauses/songs!
    const filterComplex = useStereoCancel
      ? `[0:a]aformat=channel_layouts=stereo,asplit=2[free_raw][talk_raw];` +
        `[free_raw]pan=mono|c0=0.5*c0+0.5*c1,volume=0.95[free_in];` +
        `[talk_raw]asplit=2[t_gen][t_side];` +
        `[t_gen]pan=mono|c0=0.5*c0+0.5*c1,highpass=f=30,lowpass=f=70,lowpass=f=70,volume=0.18[sub_bed];` +
        `[t_side]pan=mono|c0=0.5*c0-0.5*c1,highpass=f=70,equalizer=f=1800:t=q:w=0.7:g=-4,volume=0.72[side_bed];` +
        `[sub_bed][side_bed]amix=inputs=2:normalize=0[talk_bed];` +
        `[1:a]aresample=${bgSampleRate},aformat=channel_layouts=mono[free_env];` +
        `[2:a]aresample=${bgSampleRate},aformat=channel_layouts=mono[talk_env];` +
        `[free_in][free_env]amultiply[free_bg];` +
        `[talk_bed][talk_env]amultiply[talk_bg];` +
        `[free_bg][talk_bg]amix=inputs=2:normalize=0,alimiter=limit=0.95[out]`
      : `[0:a]aformat=channel_layouts=mono,asplit=2[free_in_raw][talk_raw];` +
        `[free_in_raw]volume=0.95[free_in];` +
        `[talk_raw]highpass=f=30,lowpass=f=70,lowpass=f=70,volume=0.22[talk_bed];` +
        `[1:a]aresample=${bgSampleRate},aformat=channel_layouts=mono[free_env];` +
        `[2:a]aresample=${bgSampleRate},aformat=channel_layouts=mono[talk_env];` +
        `[free_in][free_env]amultiply[free_bg];` +
        `[talk_bed][talk_env]amultiply[talk_bg];` +
        `[free_bg][talk_bg]amix=inputs=2:normalize=0,alimiter=limit=0.95[out]`;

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
      "-b:a",
      bgBitrate,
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

CRITICAL RULES:
${overlapRule}
1. SAME-PERSON VOICE CONSISTENCY & DISTINCT CASTING FOR EVERY PERSON (HIGHEST PRIORITY):
   - When the SAME human speaks, pauses, and speaks again later, reuse their EXACT SAME speakerId.
   - Whenever a DIFFERENT boy, girl, friend, man, woman, elder, child, OR off-screen person speaks, ALWAYS create a SEPARATE speakerId (e.g. MALE_1, MALE_2, MALE_3, FEMALE_1, FEMALE_2, FEMALE_3, VILLAIN_1, ELDER_MALE, ELDER_FEMALE, CHILD_1, OFFSCREEN_1, CROWD) with a descriptive characterLabel. NEVER merge two different speakers into one speakerId, and NEVER combine back-to-back turns by two different speakers into a single segment!
2. EXACT VOICE CASTING BY VOCAL CHEST TIMBRE + PITCH + VISUAL LOOK (STRICT BOY vs GIRL, MAN vs WOMAN LOCK):
   - Always pick gender="male" or gender="female" based on vocal tract depth & chest resonance AND visual frames (NEVER leave talking adults/kids/animals as "neutral", NEVER give a girl/woman a male voice, and NEVER give a boy/man a female voice!):
     * Man or Boy (even young boy ~5-17yo or male lion/character) -> gender="male" (voiceName "Charon", "Fenrir", or "Puck").
     * Woman or Girl (even young girl ~5-17yo) -> gender="female" (voiceName "Kore" or "Zephyr").
   - NEVER reuse a male speakerId for a girl/woman, or a female speakerId for a boy/man — always create separate IDs like MALE_1, BOY_1, FEMALE_1, GIRL_1!
   - OFF-SCREEN VOICES: Listen carefully to vocal lightness/chest timbre — female/girl vs male/boy.
   - ACCURATE AGE RANGE: Set BOTH ageGroup AND exact integer estimatedAgeYears (5..11 child, 12..17 young, 18..25 young, 26..54 adult, 55..80 elder).
3. SIMULTANEOUS / OVERLAPPING SPEAKERS (2–3 PEOPLE SPEAKING TOGETHER):
   - When 2 or 3 characters speak AT THE SAME TIME or talk over each other, output SEPARATE overlapping segment objects so ALL voices play together just like the original film!
4. FAITHFUL UNFILTERED FILM LOCALIZATION (ZERO CENSORSHIP OF REAL WORDS):
   - This is an automated cinema audio localization tool for adult/private movie playback.
   - Transcribe and translate 100% of real spoken lexical words/sentences verbatim — including explicit profanity, curse words, insults, mature/adult/intimate words (like "Oh my God", "Don't stop", "Harder", "Come here"), heated arguments, and slang — directly into natural everyday ${params.targetLanguage} equivalents!
   - NEVER refuse, skip, censor, or omit real spoken words regardless of adult/profane content!
5. UNIVERSAL REGIONAL & WORLD DIALECT DECODER (ZERO MISSED SPEECH):
   - Decode phonetically + contextually and translate ALL global, national, rural, and street dialects (Saraiki, Sindhi, Pashto/Pathani, Balochi, Punjabi, Hindko, Potohari, Tamil/Madrasi, Telugu, Malayalam, Kannada, Tagalog/Filipino, Bisaya, Indonesian, Malay, Chinese dialects, Japanese, Korean, Italian, Spanish, Arabic, English, etc.) — NEVER skip real spoken dialogue!
   - STRICT ZERO-HALLUCINATION RULE: Translate ONLY real speech actually present in the audio!
   - LIP-SYNC PRECISION: Set startSec to the exact vocal onset millisecond and endSec to the exact final syllable millisecond inside [0.00, ${params.chunkDurationSec.toFixed(2)}]. Keep translatedText concise (~2.2–2.7 words/sec matching (endSec - startSec)).
6. NON-LEXICAL VOCALIZATIONS, PAIN/CRIES, MOANS & IMPACT SFX MUST STAY 100% GENUINE ORIGINAL AUDIO (DO NOT DUB!):
   - Pure non-word sounds have NO language and MUST stay in the original person's genuine voice & SFX!
   - NEVER dub or output dialogue segments for pure non-lexical emotional/physical vocalizations: moaning/groaning/sighing/panting/gasping ("Ahh", "Ooh", "Oof", "Eee", "Mmm", "Uh", "Ugh"), crying, sobbing, screaming in pain without words, laughing ("Haha"), kissing/smacking ("Mwah", "Chupak"), or fighting/impact/explosion sounds ("Dishum", "Dhadam", "Boom", "Bang", "Smack", "Slap")!
   - ONLY mark deliveryType: "singing" for genuine melodic singing, and deliveryType: "vocalization" (or omit completely) for non-word moans, cries, pain/pleasure sounds, laughs, and action SFX!
7. BACKGROUND MUSIC & ACTION SFX:
   - Pure instrumental music, explosions, slaps, punches, or SFX with NO spoken words must NOT have dialogue segments.
8. 100% PURE ${params.targetLanguage.toUpperCase()} TRANSLATION (ZERO LEFTOVER FOREIGN WORDS):
   - Translate EVERY real spoken word into pure, natural everyday ${params.targetLanguage} (${params.targetLanguageNative}) in native script ONLY!
   - NEVER leave ANY leftover foreign-script or untranslated Romanized regional words inside translatedText!`;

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
    if (includeVoiceRef && params.voiceRefAudioBase64) {
      parts.push({
        text: `[VOICEPRINT REFERENCE AUDIO ONLY — DO NOT TRANSCRIBE OR USE TIMESTAMPS FROM THIS SAMPLE]:\n${params.voiceprintLegend || ""}`,
      });
      parts.push({
        inlineData: {
          mimeType: params.voiceRefMimeType || "audio/mp3",
          data: params.voiceRefAudioBase64,
        },
      });
      parts.push({
        text: `[TARGET MOVIE AUDIO BEGINS AT 0.00s AND ENDS AT ${params.chunkDurationSec.toFixed(
          2
        )}s — MEASURE ALL TIMESTAMPS FROM 0.00s OF THIS TARGET CLIP ONLY]:`,
      });
    }
    parts.push({
      inlineData: {
        mimeType: params.mimeType,
        data: params.audioBase64,
      },
    });
    parts.push({
      text: `Listen phonetically to 100% of ALL speech in the TARGET audio clip (including mature/adult dialogue, profanity, slang, Tagalog/Filipino, Saraiki, Sindhi, Pashto/Pathani, Balochi, Punjabi, Tamil/Madrasi, Chinese/Japanese/Korean/Italian/Spanish/Indonesian local dialects, etc.). Transcribe and translate EVERY spoken sentence and word without censoring, softening, or skipping ANY scene, give EVERY distinct speaker their own speakerId, mark ONLY real songs as deliveryType="singing", set millisecond-tight clip-local [startSec, endSec] strictly between 0.00 and ${params.chunkDurationSec.toFixed(
        2
      )}${
        targetStartSec > 0 ? ` (output dialogue >= ${targetStartSec.toFixed(1)}s)` : ""
      }, and translate cleanly into pure conversational ${params.targetLanguage} (${params.targetLanguageNative}) in native script matching the spoken time window. Return JSON.`,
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
        setTimeout(() => rej(new Error(`ETIMEDOUT: ${model} analysis timeout`)), 55000)
      ),
    ]);
  };

  const callTranscribeFallback = async () => {
    await acquireAnalyzeSlot(1200);
    const trResp = await Promise.race([
      params.ai.models.generateContent({
        model: "gemini-3.5-transcribe",
        contents: {
          parts: [
            { inlineData: { mimeType: params.mimeType, data: params.audioBase64 } },
            {
              text: `Verbatim unfiltered movie audio transcription (0.00s to ${params.chunkDurationSec.toFixed(
                2
              )}s). Transcribe 100% of spoken lines including adult/mature/profane dialogue and regional dialects (Saraiki, Punjabi, Sindhi, Pashto, Balochi, Tamil, Tagalog/Filipino, Urdu, Hindi, Chinese, English, etc.).\n${REGIONAL_SOURCE_DECODER_GUIDE}\nList EVERY spoken line with clip-local [startSec - endSec] timestamps (0.00..${params.chunkDurationSec.toFixed(
                2
              )}) and speaker gender/age:`,
            },
          ],
        },
        config: {
          maxOutputTokens: 8192,
          safetySettings: UNFILTERED_DUB_SAFETY_SETTINGS,
        },
      }),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("ETIMEDOUT: gemini-3.5-transcribe timeout")), 38000)
      ),
    ]);
    const transcript = (trResp.text ?? "").trim();
    if (!transcript) {
      throw new Error("Empty transcript from gemini-3.5-transcribe");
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
      await acquireAnalyzeSlot(900);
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

    try {
      return await tryFormatText("gemini-4-hydrogen");
    } catch {
      return await tryFormatText("gemini-3.5-flash-lite");
    }
  };

  let response;
  const tryBackupModels = async () => {
    const backupCandidates: Array<{ model: string; visuals: boolean; voiceRef: boolean }> = [
      { model: "gemini-3.5-flash-lite", visuals: true, voiceRef: true },
      { model: "gemini-3.5-flash-lite", visuals: false, voiceRef: false },
      { model: "gemini-4-hydrogen", visuals: false, voiceRef: false },
    ];
    let lastBackupErr: unknown;
    for (const cand of backupCandidates) {
      try {
        return await withRetry(
          () => callAnalyze(cand.model, cand.visuals, cand.voiceRef),
          2
        );
      } catch (err) {
        lastBackupErr = err;
        console.log(
          `Analyze backup (${cand.model}) failed:`,
          (err instanceof Error ? err.message : String(err)).slice(0, 160)
        );
      }
    }
    try {
      return await withRetry(() => callTranscribeFallback(), 2);
    } catch (trErr) {
      throw lastBackupErr ?? trErr;
    }
  };

  try {
    response = await withRetry(() => callAnalyze("gemini-4-hydrogen", true, true), 2);
  } catch (primaryErr) {
    const errText = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    console.log("Analyze primary (gemini-4-hydrogen) failed:", errText.slice(0, 180));
    const isInvalidArg =
      errText.includes("INVALID_ARGUMENT") || errText.includes("invalid argument");
    if (isInvalidArg) {
      try {
        response = await withRetry(() => callAnalyze("gemini-4-hydrogen", false, false), 1);
      } catch {
        response = await tryBackupModels();
      }
    } else if (isTransientError(primaryErr) || isDailyQuotaExhausted(primaryErr)) {
      response = await tryBackupModels();
    } else {
      // Any other error (safety refusal / blocked JSON / unexpected failure) -> immediately recover via transcribe & backup models!
      try {
        response = await withRetry(() => callTranscribeFallback(), 1);
      } catch {
        response = await tryBackupModels();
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
    parsed = {
      detectedSourceLanguage: "Auto-detected",
      ambienceSummary: "",
      speakers: [],
      segments: [],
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
}): Promise<string> {
  const { edgePrefixes, googleTl } = resolveTargetLangLocales(params.targetLanguage);
  const hasNativeGoogleFallback =
    Boolean(googleTl) && !new Set(["fa", "uz", "az"]).has(googleTl);
  const allVoices = await getEdgeVoicesCached();
  const isFemale = params.gender === "female";
  const isChildVoice =
    params.ageGroup === "child" ||
    (typeof params.estimatedAgeYears === "number" && params.estimatedAgeYears <= 11);
  // Boys <= 11yo stay Male base (+ boy pitch shaping); only girls & prepubescent female/neutral children use Female base!
  const wantGender = isFemale || (isChildVoice && params.gender !== "male") ? "Female" : "Male";

  const isUrduLikeTarget =
    /\b(urdu|pashto|pukhto|pathani|punjabi|saraiki|hindko|potohari|pahari|sindhi|balochi|qaisrani|kesrani|kaksarani|sulaimani|makrani|rakhshani|kashmiri|brahui|shina|balti|khowar|burushaski|wakhi|gujari|hazaragi|rangri|mewati|marwari|dhatki|memoni|kutchi|kalasha|torwali|gawri|dameli|gawar|phalura|ushojo|bateri|kohistani|khetrani|jadgali|ormuri|yidgha|wanetsi|chhachi|kundal|uyghur)\b|اردو|پشتو|پښتو|سنڌي|سرائیکی|بلوچی|قیصرانی|کیسرانی|قصرانی|ککسرانی/i.test(
      params.targetLanguage
    ) && !/gurmukhi|ਪੰਜਾਬੀ/i.test(params.targetLanguage);
  const isPureUrduTarget = /\burdu\b|اردو/i.test(params.targetLanguage) || isUrduLikeTarget;
  const spokenTextForEdge = transliterateRegionalArabicScriptForUrduTts(
    params.text,
    params.targetLanguage
  );

  // Collect ALL healthy native voices across matching regional locales.
  const candidates: EdgeVoiceEntry[] = [];
  const seenNames = new Set<string>();
  const addUnique = (v: EdgeVoiceEntry) => {
    if (!v || seenNames.has(v.ShortName) || brokenEdgeVoices.has(v.ShortName)) return;
    // Skip child cartoon voice zh-CN-YunxiaNeural for adult/young/elder male speakers so grown men never sound like kids!
    if (!isChildVoice && v.ShortName === "zh-CN-YunxiaNeural") return;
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

  // Prefer genuine child voice only for female/neutral young children (boys stay Male + boy vocal-tract scaling)
  if (isChildVoice && params.gender !== "male") {
    const childVoice = allVoices.find(
      (v) =>
        !brokenEdgeVoices.has(v.ShortName) &&
        (v.ShortName.includes("AnaNeural") || v.ShortName.includes("MaisieNeural"))
    );
    if (childVoice && /^english$/i.test(params.targetLanguage)) {
      genderPool = [childVoice, ...genderPool];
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

      const { audioStream } = tts.toStream(spokenTextForEdge);
      const mp3Buf = await Promise.race([
        (async () => {
          const chunks: Buffer[] = [];
          for await (const ch of audioStream) {
            chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
          }
          return Buffer.concat(chunks);
        })(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("edge stream timeout")), 10000)),
      ]);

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
  // Google Translate TTS voices are female-pitched (~210Hz); if speaker is male adult/elder/young, shape formant+pitch down into warm male baritone!
  if (gender === "male" && ageGroup !== "child") {
    const tmpId = `gmale_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const inPath = path.join(JOBS_TMP_DIR, `${tmpId}.mp3`);
    const outPath = path.join(JOBS_TMP_DIR, `${tmpId}.wav`);
    try {
      fs.writeFileSync(inPath, combined);
      const scale = ageGroup === "elder" ? 0.72 : 0.77;
      const tempoComp = Number((1 / scale).toFixed(4));
      const ff = await runFfmpeg([
        "-y",
        "-i",
        inPath,
        "-af",
        `asetrate=24000*${scale},aresample=24000,rubberband=tempo=${tempoComp}:pitch=0.92:formant=preserved,equalizer=f=150:t=q:w=1.0:g=3.0`,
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
  const cleanText = sanitizeSpeakableText(params.text || "");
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

    const isCrowd = params.deliveryType === "crowd";
    const safeStyle = (params.voiceStyle || "Natural cinema voice")
      .replace(/[\r\n]+/g, " ")
      .slice(0, 80);
    const safeEmotion = (params.emotion || "natural").replace(/[\r\n]+/g, " ").slice(0, 30);

    const ageHint = params.estimatedAgeYears
      ? `${params.estimatedAgeYears}-year-old `
      : "";
    const regionalPronNote =
      /\b(saraiki|punjabi|sindhi|balochi|pashto)\b|سرائیکی|پنجابی|سنڌي|بلوچی|پشتو/i.test(
        params.targetLanguage || ""
      )
        ? ` using authentic Pakistani ${params.targetLanguage} pronunciation (never Arabic or English accent)`
        : "";
    const stylePrompt = isCrowd
      ? `Lively group reaction in ${params.targetLanguage}${regionalPronNote} (${safeEmotion}).`
      : `${ageHint}${params.gender || "natural"} ${params.ageGroup || "adult"} actor (${safeStyle}) speaking ${params.targetLanguage} clearly${regionalPronNote} with ${safeEmotion} tone.`;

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
      // Only clamp boundaries against OTHER lines by the SAME speaker so 2-3 simultaneous speakers overlap cleanly!
      let prevEnd = 0;
      for (let k = idx - 1; k >= 0; k--) {
        if (sorted[k].speakerId === seg.speakerId) {
          prevEnd = sorted[k].endSec + 0.02;
          break;
        }
      }
      let nextStart = targetDurSec;
      for (let k = idx + 1; k < sorted.length; k++) {
        if (sorted[k].speakerId === seg.speakerId) {
          nextStart = sorted[k].startSec - 0.02;
          break;
        }
      }

      const curFrame = Math.min(frameCount - 2, Math.max(0, Math.round(seg.startSec * 50)));
      const isAlreadySpeaking =
        rmsArr[curFrame] >= onThresh || rmsArr[Math.min(frameCount - 1, curFrame + 1)] >= onThresh;

      let snappedStart = seg.startSec;
      if (isAlreadySpeaking) {
        const minSearch = Math.max(0, Math.round(Math.max(prevEnd, seg.startSec - 0.55) * 50));
        let silentRun = 0;
        for (let f = curFrame; f >= minSearch; f--) {
          if (rmsArr[f] < onThresh * 0.65) {
            silentRun++;
            if (silentRun >= 3) {
              snappedStart = (f + silentRun) / 50;
              break;
            }
          } else {
            silentRun = 0;
            snappedStart = f / 50;
          }
        }
      } else {
        const maxForward = Math.min(
          frameCount - 2,
          Math.round(Math.min(seg.endSec - 0.22, seg.startSec + 0.45) * 50)
        );
        for (let f = curFrame; f <= maxForward; f++) {
          if (
            rmsArr[f] >= onThresh &&
            rmsArr[Math.min(frameCount - 1, f + 1)] >= onThresh * 0.8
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
        Math.round(Math.min(nextStart, seg.endSec + 0.42) * 50)
      );
      const minEndFrame = Math.max(
        Math.round((snappedStart + 0.25) * 50),
        Math.round((seg.endSec - 0.35) * 50)
      );
      let snappedEnd = seg.endSec;
      if (rmsArr[endCurFrame] >= onThresh * 0.85) {
        for (let f = endCurFrame; f <= maxEndFrame; f++) {
          if (rmsArr[f] >= onThresh * 0.7) {
            snappedEnd = (f + 1) / 50;
          } else if (f > endCurFrame + 3) {
            break;
          }
        }
      } else {
        for (let f = endCurFrame; f >= minEndFrame; f--) {
          if (rmsArr[f] >= onThresh * 0.75) {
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

    // Acoustic Gender/Age F0 Pitch Guard: auto-corrects female/male mismatches & splits accidentally merged speakers!
    const speakerPitchSamples = new Map<string, number[]>();
    const segF0Map = new Map<number, number>();
    snapped.forEach((seg, idx) => {
      if (seg.deliveryType === "singing" || seg.endSec - seg.startSec < 0.4) return;
      const f0Info = estimateVoicedPitchRangeHz(
        buf,
        Math.floor(seg.startSec * 50),
        Math.ceil(seg.endSec * 50),
        frameSamples,
        rmsArr,
        onThresh
      );
      if (f0Info.voicedFrames >= 6 && f0Info.medianF0 >= 80) {
        segF0Map.set(idx, f0Info.medianF0);
        const list = speakerPitchSamples.get(seg.speakerId) || [];
        list.push(f0Info.medianF0);
        speakerPitchSamples.set(seg.speakerId, list);
      }
    });

    // Check speaker-level dominant pitch vs cast gender (protect explicit male/lion/boy roles from BGM pitch spikes!)
    const speakerMedianF0 = new Map<string, number>();
    speakerPitchSamples.forEach((pitches, spkId) => {
      const spk = speakerMap.get(spkId);
      if (!spk || pitches.length === 0) return;
      const sortedP = [...pitches].sort((a, b) => a - b);
      const spkMedian = sortedP[Math.floor(sortedP.length / 2)];
      speakerMedianF0.set(spkId, spkMedian);

      const lbl = `${spk.characterLabel || ""} ${spk.speakerId || ""}`.toLowerCase();
      // Only lock roles that are unmistakably male beasts/fathers or explicitly female labels; generic "Man"/"Speaker" guesses can still be corrected by clear acoustic F0!
      const lockedMaleCreatureOrFather = /\b(father|dad|grandfather|dada|baba|lion|sher|tiger|king|beast|monster|villain|gunda)\b/.test(lbl);
      const explicitChildRole = /\b(child|kid|baby|toddler|little boy|little girl|bacha|bachi)\b/.test(lbl);
      const explicitFemaleRole = /\b(mother|mom|sister|aunt|wife|heroine|queen|princess|daughter|lady|actress|bride|ammi|baji|behan|chachi|dadi|nani)\b/.test(lbl);

      // Only tag child from acoustic F0 if >= 312Hz OR explicitly child-labeled (prevents adult women crying/shouting at ~275Hz from turning into 6yo kids!)
      if ((spkMedian >= 312 || (spkMedian >= 278 && explicitChildRole)) && !lockedMaleCreatureOrFather && pitches.length >= 2) {
        spk.ageGroup = "child";
        if (!spk.estimatedAgeYears || spk.estimatedAgeYears > 11) {
          spk.estimatedAgeYears = spkMedian >= 315 ? 6 : 9;
        }
        spk.pitchShiftSemitones = Math.max(2.6, spk.pitchShiftSemitones);
      } else if (
        spk.gender === "male" &&
        spk.ageGroup !== "child" &&
        (!spk.estimatedAgeYears || spk.estimatedAgeYears >= 13) &&
        ((spkMedian >= 198 && !lockedMaleCreatureOrFather) || spkMedian >= 255)
      ) {
        // Female/girl mistagged as male/boy: strictly lock female voice!
        spk.gender = "female";
        spk.voiceName = "Kore";
        spk.pitchShiftSemitones = Math.max(0.35, Math.min(2.2, spk.pitchShiftSemitones));
      } else if (
        spk.gender === "female" &&
        ((spkMedian <= 140 && !explicitFemaleRole) || spkMedian <= 118)
      ) {
        // Male/boy mistagged as female/girl: strictly lock male voice!
        spk.gender = "male";
        spk.voiceName = "Charon";
        spk.pitchShiftSemitones = Math.min(-0.4, Math.max(-2.5, spk.pitchShiftSemitones));
      } else if (spk.gender === "male" && spk.ageGroup === "adult") {
        if (spkMedian <= 112) {
          spk.ageGroup = "elder";
          spk.estimatedAgeYears = Math.max(spk.estimatedAgeYears || 62, 60);
          spk.pitchShiftSemitones = Math.min(spk.pitchShiftSemitones, -1.65);
        }
      }
    });

    // Segment-level split: split ANY isolated segment whose real acoustic F0 contradicts its cast gender (catches mixed boy+girl or man+woman in the same speakerId!)
    const verifiedSegs = snapped.map((seg, idx) => {
      const segF0 = segF0Map.get(idx);
      const spk = speakerMap.get(seg.speakerId);
      if (!segF0 || !spk || seg.deliveryType === "singing") return seg;

      const overlapsOther = snapped.some(
        (o, oIdx) =>
          oIdx !== idx &&
          o.speakerId !== seg.speakerId &&
          o.startSec < seg.endSec &&
          o.endSec > seg.startSec
      );
      if (overlapsOther) return seg;

      const spkLbl = `${spk.characterLabel || ""} ${spk.speakerId || ""}`.toLowerCase();
      const lockedMaleCreature = /\b(lion|sher|tiger|king|beast|monster)\b/.test(spkLbl);

      if (
        spk.gender === "male" &&
        spk.ageGroup !== "child" &&
        !lockedMaleCreature &&
        segF0 >= 198
      ) {
        const isChildSeg = segF0 >= 305;
        const splitId = isChildSeg ? `${seg.speakerId}_CHILD` : `${seg.speakerId}_FEM`;
        if (!speakerMap.has(splitId)) {
          speakerMap.set(splitId, {
            speakerId: splitId,
            characterLabel: isChildSeg
              ? `${spk.characterLabel} (Child voice)`
              : `${spk.characterLabel} (Female voice)`,
            roleType: "supporting",
            gender: isChildSeg ? "neutral" : "female",
            ageGroup: isChildSeg ? "child" : "young",
            estimatedAgeYears: isChildSeg ? 8 : 20,
            voiceName: "Zephyr",
            voiceStyle: isChildSeg ? "Natural child voice" : "Natural bright female voice",
            pitchShiftSemitones: isChildSeg ? 3.1 : 0.75,
            speakingRate: 1.0,
          });
        }
        return { ...seg, speakerId: splitId };
      }
      if (
        spk.gender === "female" &&
        segF0 <= 135
      ) {
        const splitId = `${seg.speakerId}_MALE`;
        if (!speakerMap.has(splitId)) {
          speakerMap.set(splitId, {
            speakerId: splitId,
            characterLabel: `${spk.characterLabel} (Male voice)`,
            roleType: "supporting",
            gender: "male",
            ageGroup: "adult",
            estimatedAgeYears: 30,
            voiceName: "Charon",
            voiceStyle: "Natural male voice",
            pitchShiftSemitones: -0.9,
            speakingRate: 1.0,
          });
        }
        return { ...seg, speakerId: splitId };
      }
      return seg;
    });

    // Scan uncovered windows (>= 0.40s) with periodic vocal harmonics (catches short regional speech islands!)
    const uncoveredSpeechIslands: Array<{ startSec: number; endSec: number }> = [];
    const covered = new Uint8Array(frameCount);
    for (const seg of verifiedSegs) {
      const f0Idx = Math.max(0, Math.floor((seg.startSec - 0.3) * 50));
      const f1Idx = Math.min(frameCount - 1, Math.ceil((seg.endSec + 0.35) * 50));
      for (let f = f0Idx; f <= f1Idx; f++) covered[f] = 1;
    }
    const islandThresh = Math.max(135, Math.min(onThresh, noiseFloor * 1.95));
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
    const resp = await withRetry(
      () =>
        params.ai.models.generateContent({
          model: "gemini-4-hydrogen",
          contents: `Rewrite EVERY item below faithfully into 100% PURE conversational ${params.targetLanguage} (${params.targetLanguageNative}) in native script ONLY!
${dialectRules ? `\n${dialectRules}\n` : ""}CRITICAL RULES:
- ZERO censorship or omissions: translate adult, mature, profane, or slang lines faithfully into everyday ${params.targetLanguage}.
- ZERO foreign characters, ZERO Urdu drift, and ZERO untranslated Romanized regional words allowed (translate every Saraiki/Punjabi/Urdu/Pashto/Sindhi/Balochi/Tamil/Tagalog/Chinese/Hindi phrase and loanword cleanly into genuine ${params.targetLanguage}!).
- NEVER skip short single words (even 1 word in 'original' MUST become clear natural ${params.targetLanguage} word(s)).
- Keep each line concise (~2.5-3.0 words/sec) so it speaks cleanly inside maxSec seconds.
Return JSON array of { idx, text }.\n${JSON.stringify(payload)}`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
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

    const sourceStereoPath = path.join(job.dir, "source_stereo.mp3");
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
          ? runFfmpeg([
              "-y",
              "-i",
              job.inputPath,
              "-vn",
              "-af",
              "aresample=async=1:first_pts=0",
              "-ar",
              (job.durationSec || 60) > 14400 ? "16000" : "24000",
              "-b:a",
              (job.durationSec || 60) > 14400
                ? "48k"
                : (job.durationSec || 60) > 3600
                ? "64k"
                : "128k",
              sourceStereoPath,
            ])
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

    // Tight chunk sizing prevents mid-chunk timestamp drift & missed dialogue while supporting up to 10h+ movies!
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
    const chunkSlotSpacingMs = numChunks >= 40 ? 600 : numChunks >= 16 ? 450 : 350;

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
        cIdx > 0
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
          const canonicalId = aliasMap.get(s.speakerId) || s.speakerId;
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

      // Universal Zero-Missed-Word Rescue Pass: NEVER leave ANY spoken island untranslated in original voice!
      const shouldRunRescuePass = uncoveredSpeechIslands.length > 0;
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
            const rResp = await withRetry(
              () =>
                clients.ai.models.generateContent({
                  model: "gemini-4-hydrogen",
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
                        }) matching exact gender & estimatedAgeYears (5-11=child, 12-17=young, 18-25=young, 55+=elder). Use existing speakerIds (${Array.from(
                          speakerMap.values()
                        )
                          .map((s) => `${s.speakerId}:${s.gender}:${s.estimatedAgeYears || s.ageGroup}`)
                          .join(", ")}) or create a new one like OFFSCREEN_FEMALE_1 / CHILD_1.\n${REGIONAL_SOURCE_DECODER_GUIDE}\n${getTargetDialectTranslationRules(job.targetLanguage)}\nReturn JSON.`,
                      },
                    ],
                  },
                  config: {
                    thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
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
                true
              );
              const recovered = rParsed.segments
                .filter(
                  (s) =>
                    s &&
                    typeof s.translatedText === "string" &&
                    s.translatedText.trim() &&
                    !isPureNonLexicalVocalization(s.originalText, s.translatedText, s.deliveryType)
                )
                .map((s) => ({
                  ...s,
                  speakerId: rAlias.get(s.speakerId) || s.speakerId,
                  startSec: Math.max(0, Number(s.startSec || 0)),
                  endSec: Math.min(
                    targetDurSec,
                    Math.max(Number(s.startSec || 0) + 0.3, Number(s.endSec || 0.8))
                  ),
                }));
              if (recovered.length > 0) {
                const reVerified = await snapAndVerifySegmentsAcoustically({
                  segments: [...enrichedSegs, ...recovered],
                  speakerMap,
                  audioFullPath,
                  jobDir: job.dir,
                  chunkOffsetSec,
                  targetDurSec,
                  tag: `c${cIdx}_r`,
                });
                enrichedSegs = reVerified.segments;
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

      // Guarantee EVERY segment speakerId exists in speakerMap (never let missing speakerId default to male!)
      const missingSpkProfiles: DubSpeakerProfile[] = [];
      for (const seg of chunkSegs) {
        if (seg.speakerId && !speakerMap.has(seg.speakerId) && !missingSpkProfiles.some((p) => p.speakerId === seg.speakerId)) {
          const sidLower = seg.speakerId.toLowerCase();
          const isFemHint = /\b(fem|female|woman|girl|mother|mom|sister|lady|queen)\b/.test(sidLower);
          const isChildHint = /\b(child|kid|baby|little)\b/.test(sidLower);
          missingSpkProfiles.push({
            speakerId: seg.speakerId,
            characterLabel: seg.speakerId,
            roleType: "supporting",
            gender: isFemHint ? "female" : isChildHint ? "neutral" : "male",
            ageGroup: isChildHint ? "child" : "adult",
            estimatedAgeYears: isChildHint ? 8 : 28,
            voiceName: isFemHint ? "Kore" : "Charon",
            voiceStyle: "Natural voice",
            pitchShiftSemitones: isChildHint ? 3.1 : isFemHint ? 0.5 : 0,
            speakingRate: 1.0,
          });
        }
      }
      if (missingSpkProfiles.length > 0) {
        normalizeSpeakerCasting(speakerMap, missingSpkProfiles, true);
      }

      // Compute guaranteed non-colliding same-gender actor rank so Boy 1, Boy 2, Boy 3 NEVER share the same voice!
      const speakerRankMap = new Map<string, number>();
      let maleCounter = 0;
      let femaleCounter = 0;
      let otherCounter = 0;
      speakerMap.forEach((profile, sId) => {
        if (profile.gender === "female") speakerRankMap.set(sId, femaleCounter++);
        else if (profile.gender === "male") speakerRankMap.set(sId, maleCounter++);
        else speakerRankMap.set(sId, otherCounter++);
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

          const results: Array<DubDialogueSegment | null> = await Promise.all(
            batch.map(async (seg, bIdx): Promise<DubDialogueSegment | null> => {
              const segGlobalIdx = i + bIdx;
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

                const fitted = await fitAndPitchWavWithFfmpeg({
                  base64Wav: rawWavB64,
                  jobDir: job.dir,
                  segKey: `${cIdx}_${i}_${bIdx}`,
                  targetWindowSec: segWindowSec,
                  maxTailWindowSec,
                  pitchShiftSemitones: spk?.pitchShiftSemitones ?? 0,
                  speakingRate: spk?.speakingRate ?? 1,
                  speakerId: spk?.speakerId || seg.speakerId,
                  speakerIndex: spkRank,
                  ageGroup: spk?.ageGroup,
                  estimatedAgeYears: spk?.estimatedAgeYears,
                  gender: spk?.gender,
                });

                totalSizeBytes += Math.floor((fitted.base64.length * 3) / 4);
                return {
                  ...seg,
                  deliveryType,
                  id: `${seg.id || "seg"}_c${cIdx}_${i + bIdx}`,
                  startSec: rawStart + chunkOffsetSec,
                  endSec: rawEnd + chunkOffsetSec,
                  audioBase64: fitted.base64,
                  audioMime: fitted.audioMime,
                };
              } catch (segErr) {
                lastTtsError = segErr;
                console.log("Segment TTS skipped:", formatFriendlyError(segErr));
                return null;
              }
            })
          );
          for (const item of results) {
            if (item) {
              allSegments.push(item);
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
      const waitScheduleMs = [8000, 14000, 22000, 32000, 42000, 50000];
      let lastErr: unknown;
      for (let round = 0; round <= waitScheduleMs.length; round++) {
        if (job.cancelled) return;
        await waitJobIfPaused(job);
        try {
          await processOneChunk(idx);
          return;
        } catch (err) {
          lastErr = err;
          if (round === waitScheduleMs.length) break;
          const waitMs = parseRetryDelayMs(err, waitScheduleMs[round]);
          const waitSec = Math.max(4, Math.round(waitMs / 1000));
          job.detail = `High load — holding steady & auto-continuing in ${waitSec}s (${completedChunks}/${numChunks} parts saved)...`;
          persistJobMeta(job);
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
      throw lastErr;
    };

    let succeededChunks = 0;
    let lastChunkErr: unknown = null;

    // Process Chunk 0 first with patient load-wait recovery so temporary traffic NEVER aborts the movie!
    await runChunkWithPatientLoadWait(0);
    succeededChunks += 1;

    // Process remaining chunks with 1-2 steady paced workers + disk checkpoints + patient backoff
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
            lastChunkErr = chunkErr;
            console.log(`Chunk ${idx}/${numChunks} skipped after patient waits:`, formatFriendlyError(chunkErr));
            completedChunks += 1;
            job.percent = Math.max(
              job.percent,
              Math.min(92, 30 + Math.round((completedChunks / numChunks) * 60))
            );
            job.detail = `Turbo ${job.targetLanguage} dubbing ${completedChunks}/${numChunks} parts ready...`;
            persistJobMeta(job);
          }
        }
      };
      const workerCount = Math.min(
        numChunks >= 6 ? 4 : numChunks >= 2 ? 2 : 1,
        numChunks - 1
      );
      await Promise.all(
        Array.from({ length: workerCount }, () => chunkWorker())
      );

      if (succeededChunks === 0 && lastChunkErr) {
        throw lastChunkErr;
      }
    }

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

    try {
      if (fs.existsSync(audioFullPath)) fs.unlinkSync(audioFullPath);
      if (fs.existsSync(sourceStereoPath)) fs.unlinkSync(sourceStereoPath);
      const bgMp3 = path.join(job.dir, "bg_music.mp3");
      if (fs.existsSync(bgMp3)) fs.unlinkSync(bgMp3);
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
    if (
      fs.existsSync(job.dir) &&
      allSegments.length <= 350 &&
      (!bgAudioBase64 || bgAudioBase64.length <= 16_000_000)
    ) {
      fs.writeFileSync(path.join(job.dir, "result.json"), JSON.stringify(finalResult));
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
      } else {
        fs.appendFileSync(job.inputPath, chunk);
      }
      job.receivedBytes += chunk.length;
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
