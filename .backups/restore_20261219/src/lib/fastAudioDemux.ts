import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  MkvOutputFormat,
  Mp4OutputFormat,
  Output,
} from "mediabunny";

export interface FastDemuxAudioResult {
  blob: Blob;
  extension: "m4a" | "mka";
  mimeType: string;
}

/**
 * Losslessly demuxes ONLY the primary audio stream out of any HD/1080p/2K/4K/8K video
 * via random-access Blob.slice packet copying — without decoding a single video frame,
 * touching the user's original file, or shifting audio/lip-sync timestamps.
 */
export async function extractAudioOnlyFast(
  videoBlob: Blob,
  onProgress?: (progress01: number) => void,
  signal?: AbortSignal
): Promise<FastDemuxAudioResult | null> {
  if (!videoBlob || videoBlob.size < 1024) return null;
  if (videoBlob.type && videoBlob.type.startsWith("audio/")) {
    return null;
  }
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const input = new Input({
    source: new BlobSource(videoBlob),
    formats: ALL_FORMATS,
  });

  let activeConv: Conversion | null = null;
  const onAbort = () => {
    if (activeConv) {
      activeConv.cancel().catch(() => undefined);
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const audioTrack = await input.getPrimaryAudioTrack();
    if (!audioTrack) {
      return null;
    }

    const attempts: Array<{
      createFormat: () => Mp4OutputFormat | MkvOutputFormat;
      extension: "m4a" | "mka";
      mimeType: string;
      shiftTolerance: number;
    }> = [
      {
        createFormat: () => new Mp4OutputFormat({ fastStart: false }),
        extension: "m4a",
        mimeType: "audio/mp4",
        shiftTolerance: 0,
      },
      {
        createFormat: () => new MkvOutputFormat(),
        extension: "mka",
        mimeType: "audio/x-matroska",
        shiftTolerance: 0,
      },
      {
        createFormat: () => new Mp4OutputFormat({ fastStart: false }),
        extension: "m4a",
        mimeType: "audio/mp4",
        shiftTolerance: 0.25,
      },
      {
        createFormat: () => new MkvOutputFormat(),
        extension: "mka",
        mimeType: "audio/x-matroska",
        shiftTolerance: 0.25,
      },
    ];

    for (const attempt of attempts) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const target = new BufferTarget();
      const output = new Output({
        format: attempt.createFormat(),
        target,
      });

      let conv: Conversion;
      try {
        conv = await Conversion.init({
          input,
          output,
          tracks: "primary",
          video: { discard: true },
          trim: { start: 0 },
          copy: { mode: "forced", shiftTolerance: attempt.shiftTolerance },
          showWarnings: false,
        });
      } catch {
        continue;
      }

      if (!conv.isValid || conv.utilizedTracks.length === 0) {
        continue;
      }

      activeConv = conv;
      conv.onProgress = (progress) => {
        if (onProgress && Number.isFinite(progress)) {
          onProgress(Math.max(0, Math.min(1, progress)));
        }
      };

      await conv.execute();
      activeConv = null;

      const buf = target.buffer;
      if (buf && buf.byteLength > 512) {
        const audioBlob = new Blob([buf], { type: attempt.mimeType });
        if (audioBlob.size < videoBlob.size * 0.92) {
          return {
            blob: audioBlob,
            extension: attempt.extension,
            mimeType: attempt.mimeType,
          };
        }
      }
      return null;
    }

    return null;
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof Error &&
        (err.name === "AbortError" || err.name === "ConversionCanceledError"))
    ) {
      throw err;
    }
    return null;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      input.dispose();
    } catch {
      // ignore dispose error
    }
  }
}
