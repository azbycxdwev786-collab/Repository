let sharedAudioCtx: AudioContext | null = null;
let sharedSilentAudioEl: HTMLAudioElement | null = null;

export const SILENT_WAV_DATA_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

export function getSharedAudioContext(): AudioContext {
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    sharedAudioCtx = new Ctx();
  }
  return sharedAudioCtx;
}

/**
 * Call synchronously inside any click/tap/pointerdown handler BEFORE async awaits
 * (such as IndexedDB reads or modal transitions) so Android Chrome preserves
 * transient audio activation for Web Audio & HTMLAudio dubbing playback.
 */
export function unlockAudioOnUserGesture(): AudioContext | null {
  try {
    const ctx = getSharedAudioContext();
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => undefined);
    }
    try {
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      // ignore if node start not ready
    }

    if (typeof Audio !== "undefined") {
      if (!sharedSilentAudioEl) {
        sharedSilentAudioEl = new Audio(SILENT_WAV_DATA_URI);
        sharedSilentAudioEl.setAttribute("playsinline", "");
        sharedSilentAudioEl.muted = true;
      }
      if (sharedSilentAudioEl.paused) {
        sharedSilentAudioEl.play().catch(() => undefined);
      }
    }
    return ctx;
  } catch {
    return null;
  }
}
