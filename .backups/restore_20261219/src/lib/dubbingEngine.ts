import type {
  DubDialogueSegment,
  DubSpeakerProfile,
  DubbedTrack,
  VaultVideo,
  WorldLanguage,
} from "../types/app";
import { saveDubbedTrack } from "./vault";

export interface DubbingProgress {
  stage:
    | "uploading"
    | "extracting"
    | "analyzing"
    | "synthesizing"
    | "vaulting"
    | "done"
    | "paused";
  percent: number;
  detail: string;
}

export interface DubbingController {
  pause: () => void;
  resume: () => void;
  cancel: () => void;
  isPaused: () => boolean;
}

interface SafeJsonResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  transient?: boolean;
}

async function safeFetchJson<T>(
  url: string,
  options: RequestInit & { retries?: number; timeoutMs?: number } = {}
): Promise<SafeJsonResult<T>> {
  const { retries = 6, timeoutMs = 45000, signal: callerSignal, ...fetchOpts } = options;
  let lastError = "Network error";

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (callerSignal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const reqCtrl = new AbortController();
    const timer = setTimeout(() => reqCtrl.abort(), timeoutMs);
    const onCallerAbort = () => reqCtrl.abort();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const res = await fetch(url, {
        credentials: "same-origin",
        ...fetchOpts,
        signal: reqCtrl.signal,
      });
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
      const rawText = await res.text();
      const trimmed = rawText.trim();

      const looksLikeHtml =
        trimmed.startsWith("<!") ||
        trimmed.startsWith("<html") ||
        trimmed.startsWith("<HTML");

      if (looksLikeHtml) {
        lastError = `Server connection busy (HTTP ${res.status}). Retrying...`;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, Math.min(6500, 1200 * (attempt + 1))));
          continue;
        }
        return {
          ok: false,
          status: res.status,
          error:
            "Server connection was temporarily interrupted. Please tap Retry.",
          transient: true,
        };
      }

      if (!trimmed) {
        if (res.status >= 500 && attempt < retries) {
          await new Promise((r) => setTimeout(r, Math.min(6500, 1200 * (attempt + 1))));
          continue;
        }
        return {
          ok: res.ok,
          status: res.status,
          error: res.ok ? undefined : `Empty server response (${res.status})`,
          transient: res.status >= 500,
        };
      }

      try {
        const parsed = JSON.parse(trimmed) as T & {
          error?: string;
          ok?: boolean;
        };
        if (!res.ok) {
          const isTransient =
            res.status === 502 || res.status === 503 || res.status === 504;
          if (isTransient && attempt < retries) {
            await new Promise((r) => setTimeout(r, Math.min(6500, 1200 * (attempt + 1))));
            continue;
          }
          return {
            ok: false,
            status: res.status,
            data: parsed,
            error: parsed?.error || `Request failed (${res.status})`,
            transient: isTransient,
          };
        }
        return { ok: true, status: res.status, data: parsed };
      } catch {
        lastError = `Invalid server response (${res.status})`;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
          continue;
        }
        return {
          ok: false,
          status: res.status,
          error:
            "Received unexpected response from dubbing server. Please retry.",
          transient: true,
        };
      }
      } catch (err: unknown) {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onCallerAbort);
        if (callerSignal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const offline = typeof navigator !== "undefined" && navigator.onLine === false;
        lastError = offline
          ? "Internet connection lost. Please check Wi-Fi / mobile data and retry."
          : err instanceof Error
          ? err.message
          : "Network connection lost";
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, Math.min(6500, 1400 * (attempt + 1))));
          continue;
        }
        return {
          ok: false,
          status: 0,
        error: offline
          ? lastError
          : "Network request failed (slow or interrupted connection). Please tap Retry.",
        transient: true,
      };
    }
  }

  return { ok: false, status: 0, error: lastError, transient: true };
}

function encodeWavChannels(channels: Float32Array[], sampleRate = 16000): ArrayBuffer {
  const numChannels = Math.max(1, Math.min(2, channels.length));
  const frameCount = channels[0]?.length || 0;
  const dataBytes = frameCount * numChannels * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * 2, true);
  view.setUint16(32, numChannels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      const s = Math.max(-1, Math.min(1, channels[ch][i] ?? 0));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return buffer;
}

export async function extractAudioToWavBlob(
  videoBlob: Blob,
  sampleRate = 24000,
  preserveStereo = false
): Promise<Blob> {
  const arrayBuf = await videoBlob.arrayBuffer();
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
    const channelsToRender = preserveStereo && decoded.numberOfChannels >= 2 ? 2 : 1;
    const length = Math.max(1, Math.floor(decoded.duration * sampleRate));
    const offline = new OfflineAudioContext(channelsToRender, length, sampleRate);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    const channelData: Float32Array[] = [];
    for (let ch = 0; ch < channelsToRender; ch++) {
      channelData.push(rendered.getChannelData(ch));
    }
    const wav = encodeWavChannels(channelData, sampleRate);
    return new Blob([wav], { type: "audio/wav" });
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

async function sampleVideoStoryboardFrames(
  videoBlob: Blob,
  durationSec: number,
  maxFrames = 6
): Promise<Array<{ timeSec: number; jpegBase64: string }>> {
  const frames: Array<{ timeSec: number; jpegBase64: string }> = [];
  if (!videoBlob.type.startsWith("video/") && videoBlob.type.startsWith("audio/")) {
    return frames;
  }
  const url = URL.createObjectURL(videoBlob);
  const vid = document.createElement("video");
  vid.muted = true;
  vid.playsInline = true;
  vid.preload = "metadata";
  vid.src = url;

  try {
    await new Promise<void>((resolve) => {
      vid.onloadedmetadata = () => resolve();
      vid.onerror = () => resolve();
      setTimeout(resolve, 2500);
    });
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : durationSec || 30;
    if (vid.videoWidth === 0 || dur <= 0.5) return frames;

    const count = Math.max(1, Math.min(maxFrames, Math.ceil(dur / 12)));
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = Math.max(96, Math.round((vid.videoHeight / Math.max(1, vid.videoWidth)) * 256));
    const ctx = canvas.getContext("2d");
    if (!ctx) return frames;

    for (let i = 0; i < count; i++) {
      const targetSec = Math.min(dur - 0.2, Math.max(0.2, ((i + 0.5) / count) * dur));
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        vid.onseeked = finish;
        try {
          vid.currentTime = targetSec;
        } catch {
          finish();
        }
        setTimeout(finish, 800);
      });
      try {
        ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL("image/jpeg", 0.5);
        const b64 = dataUrl.split(",")[1];
        if (b64 && b64.length > 200) {
          frames.push({ timeSec: Number(targetSec.toFixed(1)), jpegBase64: b64 });
        }
      } catch {
        // ignore frame draw failure
      }
    }
  } catch {
    // ignore visual sampling fallback
  } finally {
    try {
      vid.pause();
      vid.removeAttribute("src");
      vid.load();
    } catch {
      // ignore
    }
    URL.revokeObjectURL(url);
  }
  return frames;
}

export function startDubbingTask(params: {
  video: VaultVideo;
  videoBlob: Blob;
  language: WorldLanguage;
  paidAmountPkr: number;
  paymentToken?: string;
  onProgress: (p: DubbingProgress) => void;
  onComplete: (track: DubbedTrack) => void;
  onError: (errMsg: string) => void;
}): DubbingController {
  let paused = false;
  let cancelled = false;
  let jobId: string | null = null;
  let resumeResolver: (() => void) | null = null;
  const abortController = new AbortController();
  let lastPercent = 2;

  const waitIfPausedDuringUpload = async () => {
    while (paused && !cancelled) {
      params.onProgress({
        stage: "paused",
        percent: lastPercent,
        detail: `Paused (${params.language.name}) — tap resume`,
      });
      await new Promise<void>((res) => {
        resumeResolver = res;
      });
    }
    if (cancelled) throw new Error("Dubbing cancelled.");
  };

  (async () => {
    try {
      params.onProgress({
        stage: "extracting",
        percent: 2,
        detail: `Turbo Audio: extracting audio track for ${params.language.name}...`,
      });

      const storyboardPromise = Promise.race([
        sampleVideoStoryboardFrames(
          params.videoBlob,
          params.video.durationSec || 60,
          4
        ),
        new Promise<Array<{ timeSec: number; jpegBase64: string }>>((r) =>
          setTimeout(() => r([]), 1200)
        ),
      ]);

      let lastDemuxReportAt = 0;
      const fastDemuxPromise = import("./fastAudioDemux")
        .then(({ extractAudioOnlyFast }) =>
          extractAudioOnlyFast(
            params.videoBlob,
            (p01) => {
              const now = Date.now();
              if (now - lastDemuxReportAt < 250 && p01 < 1) return;
              lastDemuxReportAt = now;
              lastPercent = Math.max(2, Math.min(4, 2 + Math.round(p01 * 2)));
              params.onProgress({
                stage: "extracting",
                percent: lastPercent,
                detail: `Extracting audio only (${Math.round(p01 * 100)}%) — skipping heavy HD video...`,
              });
            },
            abortController.signal
          )
        )
        .catch((err) => {
          if (
            abortController.signal.aborted ||
            (err instanceof Error &&
              (err.name === "AbortError" || err.name === "ConversionCanceledError"))
          ) {
            throw err;
          }
          return null;
        });

      const [visualFrames, fastDemux] = await Promise.all([
        storyboardPromise,
        fastDemuxPromise,
      ]);

      let uploadBlob: Blob = params.videoBlob;
      let uploadFileName = params.video.fileName;
      if (fastDemux && fastDemux.blob.size > 512) {
        uploadBlob = fastDemux.blob;
        uploadFileName = `${params.video.title}_audio.${fastDemux.extension}`;
      } else if (params.videoBlob.size <= 25 * 1024 * 1024) {
        const wavAudio = await extractAudioToWavBlob(
          params.videoBlob,
          16000,
          true
        ).catch(() => null);
        if (
          wavAudio &&
          wavAudio.size > 100 &&
          wavAudio.size < params.videoBlob.size * 0.85
        ) {
          uploadBlob = wavAudio;
          uploadFileName = `${params.video.title}_audio.wav`;
        }
      }

      const formatSpeed = (bytesPerSec: number) => {
        if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0.0 MB/s";
        const mbps = bytesPerSec / (1024 * 1024);
        if (mbps >= 0.8) return `${mbps.toFixed(1)} MB/s`;
        return `${Math.round(bytesPerSec / 1024)} KB/s`;
      };

      const savedJobStorageKey = `dubox_saved_job_${params.video.id}_${params.language.code}`;
      const clearSavedJob = () => {
        try {
          localStorage.removeItem(savedJobStorageKey);
        } catch {
          // ignore
        }
      };

      for (let serverCycle = 0; serverCycle < 2; serverCycle++) {
        await waitIfPausedDuringUpload();

        let reusedExistingJob = false;
        let partialResumeJobId: string | null = null;
        let existingUploadedOffsets = new Set<number>();
        let savedChunkSize: number | undefined;
        let needToTriggerProcess = true;
        try {
          const rawSaved = localStorage.getItem(savedJobStorageKey);
          if (rawSaved) {
            const parsedSaved = JSON.parse(rawSaved) as {
              jobId?: string;
              totalBytes?: number;
              chunkSize?: number;
              uploadedAll?: boolean;
            };
            if (parsedSaved?.jobId && parsedSaved.totalBytes === uploadBlob.size) {
              if (parsedSaved.uploadedAll) {
                const checkRes = await safeFetchJson<{
                  ok: boolean;
                  status: string;
                  percent: number;
                  detail: string;
                  receivedBytes?: number;
                  totalBytes?: number;
                }>(`/api/dub/job/${parsedSaved.jobId}/status`, {
                  signal: abortController.signal,
                  retries: 2,
                });
                if (checkRes.ok && checkRes.data?.ok) {
                  const st = checkRes.data.status;
                  if (
                    st === "done" ||
                    st === "analyzing" ||
                    st === "synthesizing" ||
                    st === "extracting" ||
                    st === "error" ||
                    st === "paused"
                  ) {
                    jobId = parsedSaved.jobId;
                    reusedExistingJob = true;
                    needToTriggerProcess = st === "error" || st === "paused";
                    params.onProgress({
                      stage: st === "done" ? "vaulting" : "analyzing",
                      percent: Math.max(26, checkRes.data.percent || 26),
                      detail: `Upload saved (0 MB re-uploaded) — continuing ${params.language.name}...`,
                    });
                  }
                }
              } else {
                const stateRes = await safeFetchJson<{
                  ok: boolean;
                  status: string;
                  totalBytes: number;
                  uploadedOffsets?: number[];
                }>(`/api/dub/job/${parsedSaved.jobId}/upload-state`, {
                  signal: abortController.signal,
                  retries: 2,
                });
                if (
                  stateRes.ok &&
                  stateRes.data?.ok &&
                  stateRes.data.status === "uploading" &&
                  Array.isArray(stateRes.data.uploadedOffsets) &&
                  stateRes.data.uploadedOffsets.length > 0
                ) {
                  partialResumeJobId = parsedSaved.jobId;
                  savedChunkSize = parsedSaved.chunkSize;
                  existingUploadedOffsets = new Set(stateRes.data.uploadedOffsets);
                }
              }
            }
          }
        } catch {
          // fall back to fresh upload
        }

        if (!reusedExistingJob) {
          if (partialResumeJobId) {
            jobId = partialResumeJobId;
            params.onProgress({
              stage: "uploading",
              percent: 5,
              detail: `Resuming saved upload (${existingUploadedOffsets.size} parts kept)...`,
            });
          } else {
            params.onProgress({
              stage: "uploading",
              percent: 4,
              detail:
                serverCycle === 0
                  ? `Turbo Boost ${params.language.name}: opening multi-stream pipeline...`
                  : `Resuming ${params.language.name} dubbing automatically...`,
            });

            const initRes = await safeFetchJson<{
              ok: boolean;
              jobId: string;
              error?: string;
            }>("/api/dub/job/init", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              signal: abortController.signal,
              retries: 6,
              body: JSON.stringify({
                videoId: params.video.id,
                videoTitle: params.video.title,
                fileName: uploadFileName,
                totalBytes: uploadBlob.size,
                targetLanguage: params.language.name,
                targetLanguageNative: params.language.nativeName,
                languageCode: params.language.code,
                paymentToken: params.paymentToken,
                durationSec: params.video.durationSec || 60,
                movieSeed: `${params.video.id}_${params.language.code}`,
                visualFrames,
              }),
            });

            if (!initRes.ok || !initRes.data?.ok) {
              throw new Error(initRes.error || "Failed to initialize dubbing job.");
            }
            jobId = initRes.data.jobId;
          }

          // Turbo Multi-Stream Wi-Fi Accelerator with chunk-offset resume safety
          const totalBytes = uploadBlob.size;
          const CHUNK_SIZE =
            savedChunkSize ||
            (totalBytes > 12 * 1024 * 1024 ? 4 * 1024 * 1024 : 2 * 1024 * 1024);
          const CONCURRENCY =
            totalBytes > 80 * 1024 * 1024
              ? 6
              : totalBytes > 12 * 1024 * 1024
              ? 5
              : 4;

          try {
            localStorage.setItem(
              savedJobStorageKey,
              JSON.stringify({
                jobId,
                totalBytes: uploadBlob.size,
                chunkSize: CHUNK_SIZE,
                uploadedAll: false,
              })
            );
          } catch {
            // ignore storage quota errors
          }

          const chunkTasks: Array<{ offset: number; slice: Blob }> = [];
          let alreadyUploadedBytes = 0;
          for (let off = 0; off < totalBytes; off += CHUNK_SIZE) {
            const slice = uploadBlob.slice(off, Math.min(totalBytes, off + CHUNK_SIZE));
            if (existingUploadedOffsets.has(off)) {
              alreadyUploadedBytes += slice.size;
            } else {
              chunkTasks.push({ offset: off, slice });
            }
          }

          let uploadedBytes = alreadyUploadedBytes;
          let nextTaskIdx = 0;
          const speedWindow: Array<{ at: number; bytes: number }> = [];

          const uploadWorker = async () => {
            while (true) {
              await waitIfPausedDuringUpload();
              const idx = nextTaskIdx++;
              if (idx >= chunkTasks.length) return;
              const { offset, slice } = chunkTasks[idx];

              const chunkRes = await safeFetchJson<{
                ok: boolean;
                receivedBytes: number;
                percent: number;
                error?: string;
              }>(`/api/dub/job/${jobId}/chunk?offset=${offset}`, {
                method: "POST",
                headers: { "Content-Type": "application/octet-stream" },
                cache: "no-store",
                signal: abortController.signal,
                body: slice,
                retries: 7,
                timeoutMs: 60000,
              });

              if (!chunkRes.ok || !chunkRes.data?.ok) {
                throw new Error(chunkRes.error || "Upload chunk failed.");
              }

              const now = Date.now();
              uploadedBytes = Math.min(totalBytes, uploadedBytes + slice.size);
              speedWindow.push({ at: now, bytes: slice.size });
              while (speedWindow.length > 1 && now - speedWindow[0].at > 3000) {
                speedWindow.shift();
              }
              const winBytes = speedWindow.reduce((sum, s) => sum + s.bytes, 0);
              const winSec = Math.max(
                0.35,
                (now - (speedWindow[0]?.at ?? now - 400)) / 1000
              );
              const instantSpeed = formatSpeed(winBytes / winSec);
              lastPercent = Math.max(
                5,
                Math.round((uploadedBytes / Math.max(1, totalBytes)) * 25)
              );
              params.onProgress({
                stage: "uploading",
                percent: lastPercent,
                detail: `Turbo Boost ${instantSpeed} · ${(
                  uploadedBytes /
                  (1024 * 1024)
                ).toFixed(1)}/${(totalBytes / (1024 * 1024)).toFixed(1)} MB`,
              });
            }
          };

          const workerCount = Math.min(CONCURRENCY, Math.max(1, chunkTasks.length));
          if (chunkTasks.length > 0) {
            await Promise.all(Array.from({ length: workerCount }, () => uploadWorker()));
          }

          try {
            localStorage.setItem(
              savedJobStorageKey,
              JSON.stringify({
                jobId,
                totalBytes: uploadBlob.size,
                chunkSize: CHUNK_SIZE,
                uploadedAll: true,
              })
            );
          } catch {
            // ignore storage quota errors
          }

          await waitIfPausedDuringUpload();
        }

        if (needToTriggerProcess) {
          // Trigger server FFmpeg + Gemini dubbing pipeline
          const procRes = await safeFetchJson<{ ok: boolean; error?: string }>(
            `/api/dub/job/${jobId}/process`,
            {
              method: "POST",
              signal: abortController.signal,
              retries: 7,
            }
          );
          if (!procRes.ok || !procRes.data?.ok) {
            throw new Error(
              procRes.error || "Could not start server dubbing processor."
            );
          }
        }

        // Fast 450ms status polling (tolerating transient proxy/network blips & server restarts)
        let consecutiveTransientErrors = 0;
        let shouldAutoRestart = false;
        while (!cancelled) {
          await new Promise((r) => setTimeout(r, 450));
          if (cancelled) break;

          const statusRes = await safeFetchJson<{
            ok: boolean;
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
          }>(`/api/dub/job/${jobId}/status`, {
            signal: abortController.signal,
            retries: 3,
            timeoutMs: 20000,
          });

          if (!statusRes.ok || !statusRes.data?.ok) {
            if (statusRes.status === 404 && serverCycle === 0) {
              clearSavedJob();
              shouldAutoRestart = true;
              break;
            }
            if (statusRes.transient && consecutiveTransientErrors < 60) {
              consecutiveTransientErrors += 1;
              await new Promise((r) => setTimeout(r, 1500));
              continue;
            }
            throw new Error(statusRes.error || "Lost connection to dubbing job.");
          }
          consecutiveTransientErrors = 0;

          const st = statusRes.data;
          if (st.status === "error") {
            if (
              serverCycle === 0 &&
              ((st.error && /restarted|interrupted/i.test(st.error)) ||
                (reusedExistingJob && st.error && /empty|not found/i.test(st.error)))
            ) {
              clearSavedJob();
              shouldAutoRestart = true;
              break;
            }
            throw new Error(st.error || "Dubbing failed on server.");
          }
          if (st.status === "cancelled") {
            return;
          }

          lastPercent = st.percent ?? lastPercent;
          params.onProgress({
            stage: st.status,
            percent: lastPercent,
            detail: st.detail || "Processing...",
          });

          if (st.status === "done") {
            break;
          }
        }

        if (shouldAutoRestart && !cancelled) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        break;
      }

      if (cancelled) return;

      params.onProgress({
        stage: "vaulting",
        percent: 96,
        detail: `Turbo Download: fetching ${params.language.name} studio audio...`,
      });

      // Paged multi-stream result download (handles 1-minute clips to 10-hour movies cleanly under Cloud Run's response cap)
      const metaRes = await safeFetchJson<{
        ok: boolean;
        meta: {
          detectedSourceLanguage: string;
          ambienceSummary: string;
          speakers: DubSpeakerProfile[];
          segmentCount: number;
          hasBg: boolean;
          bgLength: number;
          voiceBakedOnServer?: boolean;
          totalSizeBytes: number;
        };
        error?: string;
      }>(`/api/dub/job/${jobId}/result?part=meta`, {
        signal: abortController.signal,
        retries: 4,
      });

      if (!metaRes.ok || !metaRes.data?.ok || !metaRes.data.meta) {
        throw new Error(metaRes.error || "Failed to retrieve dubbed track metadata.");
      }

      const meta = metaRes.data.meta;
      let downloadedPayloadBytes = 0;
      const dlStartAt = Date.now();

      // Build 12-stream parallel download tasks for BG audio slices + dialogue segment pages
      const BG_SLICE_LEN = 1_500_000;
      const bgSliceCount =
        meta.hasBg && meta.bgLength > 0 ? Math.ceil(meta.bgLength / BG_SLICE_LEN) : 0;
      const bgParts = new Array<string>(bgSliceCount);

      const SEG_PAGE_SIZE = 30;
      const segPageCount =
        meta.segmentCount > 0 ? Math.ceil(meta.segmentCount / SEG_PAGE_SIZE) : 0;
      const segPages = new Array<DubDialogueSegment[]>(segPageCount);

      type DlTask =
        | { kind: "bg"; index: number; start: number; len: number }
        | { kind: "seg"; index: number; offset: number; limit: number };

      const dlTasks: DlTask[] = [];
      for (let i = 0; i < bgSliceCount; i++) {
        dlTasks.push({
          kind: "bg",
          index: i,
          start: i * BG_SLICE_LEN,
          len: BG_SLICE_LEN,
        });
      }
      for (let i = 0; i < segPageCount; i++) {
        dlTasks.push({
          kind: "seg",
          index: i,
          offset: i * SEG_PAGE_SIZE,
          limit: SEG_PAGE_SIZE,
        });
      }

      let nextDlIdx = 0;
      let completedDlTasks = 0;
      const totalDlTasks = Math.max(1, dlTasks.length);

      const downloadWorker = async () => {
        while (!cancelled) {
          const idx = nextDlIdx++;
          if (idx >= dlTasks.length) return;
          const task = dlTasks[idx];
          if (task.kind === "bg") {
            const bgRes = await safeFetchJson<{
              ok: boolean;
              chunk: string;
              error?: string;
            }>(
              `/api/dub/job/${jobId}/result?part=bg&start=${task.start}&len=${task.len}`,
              { signal: abortController.signal, cache: "no-store", retries: 4 }
            );
            if (!bgRes.ok || !bgRes.data?.ok) {
              throw new Error(bgRes.error || "Failed to download background audio.");
            }
            bgParts[task.index] = bgRes.data.chunk || "";
            downloadedPayloadBytes += bgParts[task.index].length;
          } else {
            const segRes = await safeFetchJson<{
              ok: boolean;
              segments: DubDialogueSegment[];
              error?: string;
            }>(
              `/api/dub/job/${jobId}/result?part=segments&offset=${task.offset}&limit=${task.limit}`,
              { signal: abortController.signal, cache: "no-store", retries: 4 }
            );
            if (!segRes.ok || !segRes.data?.ok) {
              throw new Error(segRes.error || "Failed to download dubbed dialogue.");
            }
            const segs = segRes.data.segments || [];
            segPages[task.index] = segs;
            for (const s of segs) {
              downloadedPayloadBytes += (s.audioBase64?.length || 0) + 180;
            }
          }
          completedDlTasks += 1;
          const elapsedSec = Math.max(0.2, (Date.now() - dlStartAt) / 1000);
          const dlSpeed = formatSpeed(downloadedPayloadBytes / elapsedSec);
          const pct = Math.min(99, 96 + Math.round((completedDlTasks / totalDlTasks) * 3));
          params.onProgress({
            stage: "vaulting",
            percent: pct,
            detail: `Turbo Download ${dlSpeed} · ${completedDlTasks}/${totalDlTasks} parts`,
          });
        }
      };

      const dlWorkerCount = Math.min(6, Math.max(1, dlTasks.length));
      await Promise.all(Array.from({ length: dlWorkerCount }, () => downloadWorker()));

      if (cancelled) return;

      const bgAudioBase64 = bgSliceCount > 0 ? bgParts.join("") : undefined;
      const segments = segPages.flat();

      // Acknowledge download completion so server cleans up temp files cleanly
      fetch(`/api/dub/job/${jobId}/result/ack`, {
        method: "POST",
        credentials: "same-origin",
      }).catch(() => undefined);

      const track: DubbedTrack = {
        id: `dub_${params.video.id}_${params.language.code}`,
        videoId: params.video.id,
        languageCode: params.language.code,
        languageName: params.language.name,
        nativeName: params.language.nativeName,
        detectedSourceLanguage: meta.detectedSourceLanguage || "Auto-detected",
        ambienceSummary:
          meta.ambienceSummary || "Background music & SFX preserved",
        speakers: meta.speakers || [],
        segments,
        bgAudioBase64,
        voiceBakedOnServer: Boolean(meta.voiceBakedOnServer),
        syncOffsetSec: 0,
        preserveBackgroundAudio: true,
        downloadedAt: new Date().toISOString(),
        sizeBytes: meta.totalSizeBytes || 0,
        vaultProtected: true,
      };

      await saveDubbedTrack(track);
      clearSavedJob();

      await fetch("/api/analytics/download", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          languageCode: params.language.code,
          languageName: params.language.name,
          revenuePkr: params.paidAmountPkr,
        }),
      }).catch(() => undefined);

      params.onProgress({
        stage: "done",
        percent: 100,
        detail: `${params.language.name} track ready inside Dubox Vault!`,
      });
      params.onComplete(track);
    } catch (err: unknown) {
      if (cancelled || (err instanceof Error && err.name === "AbortError")) {
        return;
      }
      const msg = err instanceof Error ? err.message : "Dubbing failed.";
      params.onError(msg);
    }
  })();

  return {
    pause: () => {
      paused = true;
      if (jobId) {
        fetch(`/api/dub/job/${jobId}/pause`, {
          method: "POST",
          credentials: "same-origin",
        }).catch(() => undefined);
      }
    },
    resume: () => {
      paused = false;
      if (resumeResolver) {
        const r = resumeResolver;
        resumeResolver = null;
        r();
      }
      if (jobId) {
        fetch(`/api/dub/job/${jobId}/resume`, {
          method: "POST",
          credentials: "same-origin",
        }).catch(() => undefined);
      }
    },
    cancel: () => {
      cancelled = true;
      abortController.abort();
      if (resumeResolver) {
        const r = resumeResolver;
        resumeResolver = null;
        r();
      }
      try {
        localStorage.removeItem(`dubox_saved_job_${params.video.id}_${params.language.code}`);
      } catch {
        // ignore
      }
      if (jobId) {
        fetch(`/api/dub/job/${jobId}/cancel`, {
          method: "POST",
          credentials: "same-origin",
        }).catch(() => undefined);
      }
    },
    isPaused: () => paused,
  };
}
