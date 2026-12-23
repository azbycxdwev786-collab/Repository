import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Bookmark,
  Captions,
  Cast,
  ChevronRight,
  Clock,
  Eye,
  FlipHorizontal,
  Gauge,
  Headphones,
  Heart,
  Info,
  ListVideo,
  Lock,
  Maximize,
  Minimize,
  Moon,
  MoreVertical,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  Repeat1,
  RotateCcw,
  RotateCw,
  Scissors,
  Share2,
  Shuffle,
  SkipBack,
  SkipForward,
  Sliders,
  Sparkles,
  Sun,
  Unlock,
  UserCheck,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { formatDuration } from "../lib/vault";
import { getSharedAudioContext, SILENT_WAV_DATA_URI } from "../lib/audioUnlock";
import {
  extractNativeMediaStoreId,
  getAndroidBridge,
  isNativeAndroidApk,
} from "../lib/androidBridge";
import type {
  ActiveConvertJob,
  AdminConfig,
  DubSpeakerProfile,
  DubbedTrack,
  VaultVideo,
  VideoResolutionTarget,
} from "../types/app";
import { PlayerCornerBannerAd } from "./AdOverlay";

interface CinemaPlayerProps {
  video: VaultVideo;
  videoUrl: string;
  dubbedTracks: DubbedTrack[];
  initialTrackId?: string | null;
  playlist: VaultVideo[];
  adminConfig: AdminConfig;
  onClose: () => void;
  onSelectVideo: (video: VaultVideo) => void;
  onToggleFavorite: (videoId: string) => void;
  onOpenLanguagePicker: (video: VaultVideo) => void;
  onSaveTrimmedClip: (sourceVideo: VaultVideo, startSec: number, endSec: number) => Promise<void>;
  onRepairVideo: (
    video: VaultVideo,
    mode: "full" | "audio_fix",
    targetResolution?: VideoResolutionTarget
  ) => Promise<void>;
  activeConvertJob?: ActiveConvertJob | null;
  onUpdateDubbedTrack?: (track: DubbedTrack) => Promise<void> | void;
  onReportIssue: (title: string, description: string) => Promise<void>;
  onTriggerCutAd: () => void;
  onShareApp: () => void;
  onUpdatePosition: (videoId: string, positionSec: number) => void;
}

const EQ_FREQS = [60, 230, 910, 3600, 14000];
const EQ_LABELS = ["60Hz", "230Hz", "910Hz", "3.6kHz", "14kHz"];

type LoopMode = "order" | "repeat_one" | "shuffle" | "single";
type ResizeMode = "fit" | "fill" | "stretch" | "zoom111";

export function CinemaPlayer({
  video,
  videoUrl,
  dubbedTracks,
  initialTrackId = null,
  playlist,
  adminConfig,
  onClose,
  onSelectVideo,
  onToggleFavorite,
  onOpenLanguagePicker,
  onSaveTrimmedClip,
  onRepairVideo,
  activeConvertJob = null,
  onUpdateDubbedTrack,
  onReportIssue,
  onTriggerCutAd,
  onShareApp,
  onUpdatePosition,
}: CinemaPlayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const dubAudioElRef = useRef<HTMLAudioElement | null>(null);
  const bgAudioElRef = useRef<HTMLAudioElement | null>(null);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [playBlockedNotice, setPlayBlockedNotice] = useState(false);
  const [videoErrorMsg, setVideoErrorMsg] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [scrubPreviewTime, setScrubPreviewTime] = useState<number | null>(null);
  const [duration, setDuration] = useState(video.durationSec || 0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [brightness, setBrightness] = useState(1); // 0.3 to 1.4
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isLocked, setIsLocked] = useState(false);
  const [isLandscape, setIsLandscape] = useState(false);
  const [gesturesEnabled, setGesturesEnabled] = useState(false);
  const [quickPanel, setQuickPanel] = useState<null | "volume" | "brightness">(null);

  // PLAYit visual & audio modes
  const [hdrEnabled, setHdrEnabled] = useState(false);
  const [nightMode, setNightMode] = useState(false);
  const [mirrorMode, setMirrorMode] = useState(false);
  const [vrMode, setVrMode] = useState(false);
  const [ccEnabled, setCcEnabled] = useState(false);
  const [hwDecoder, setHwDecoder] = useState(true);
  const [resizeMode, setResizeMode] = useState<ResizeMode>("fit");
  const [loopMode, setLoopMode] = useState<LoopMode>("order");
  const [abRepeat, setAbRepeat] = useState<{ a: number | null; b: number | null }>({
    a: null,
    b: null,
  });
  const [sleepTimerMin, setSleepTimerMin] = useState<number | null>(null);
  const [bookmarks, setBookmarks] = useState<number[]>([]);

  // Audio tracks & dubbing sync
  const [activeTrackId, setActiveTrackId] = useState<string | null>(initialTrackId);
  const [syncOffsetMap, setSyncOffsetMap] = useState<Record<string, number>>({});
  const [eqGains, setEqGains] = useState<number[]>([0, 0, 0, 0, 0]);

  // Drawers & Modals
  const [drawer, setDrawer] = useState<
    | null
    | "audio"
    | "voice_focus"
    | "quality"
    | "more"
    | "speed"
    | "eq"
    | "cut"
    | "playlist"
    | "info"
    | "feedback"
    | "timer"
  >(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Trim / Cut tool state
  const [cutStart, setCutStart] = useState(0);
  const [cutEnd, setCutEnd] = useState(Math.min(10, video.durationSec || 10));
  const [cutting, setCutting] = useState(false);

  // Feedback form
  const [issueText, setIssueText] = useState("");

  // Gesture HUDs
  const [hud, setHud] = useState<{
    type: "brightness" | "volume" | "seek" | "skip" | "resize" | "speed";
    value: string;
    numeric?: number;
  } | null>(null);

  // Web Audio graph refs (only attach MediaElementSource when user adjusts EQ so mobile audio never gets muted)
  const audioCtxRef = useRef<AudioContext | null>(null);
  const videoGainRef = useRef<GainNode | null>(null);
  const vocalDuckFilterRef = useRef<BiquadFilterNode | null>(null);
  const eqNodesRef = useRef<BiquadFilterNode[]>([]);
  const connectedVideoElRef = useRef<HTMLVideoElement | null>(null);

  // Dubbed segment playback refs (dual AudioBuffer + HTMLAudioElement fallback + vocal-cancelled BG track)
  const decodedBuffersRef = useRef<Map<string, AudioBuffer>>(new Map());
  const segBlobUrlsRef = useRef<Map<string, string>>(new Map());
  const bgAudioUrlRef = useRef<string | null>(null);
  const bgAudioBufferRef = useRef<AudioBuffer | null>(null);
  const bgSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const bgGainNodeRef = useRef<GainNode | null>(null);
  const bgStartedVideoTimeRef = useRef<number>(0);
  const bgStartedCtxTimeRef = useRef<number>(0);
  const dubCompRef = useRef<DynamicsCompressorNode | null>(null);
  const dubMasterGainRef = useRef<GainNode | null>(null);
  const fallbackActiveSegRef = useRef<{ id: string; endSec: number } | null>(null);
  const activeDubSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const activeFallbackAudiosRef = useRef<Set<HTMLAudioElement>>(new Set());
  const warmFallbackAudiosRef = useRef<Map<string, HTMLAudioElement>>(new Map());
  const playedSegmentIdsRef = useRef<Set<string>>(new Set());
  const lastTimeRef = useRef<number>(0);
  const lastBgSeekAtRef = useRef<number>(0);
  const lastUiTimeRef = useRef<number>(0);
  const lastSavedPosRef = useRef<number>(-10);
  const isScrubbingRef = useRef<boolean>(false);
  const scrubTimeRef = useRef<number | null>(null);
  const pendingSwipeSeekRef = useRef<number | null>(null);
  const seekAnchorRef = useRef<{ atMs: number; target: number } | null>(null);
  const seekingSinceRef = useRef<number>(0);
  const stallWatchRef = useRef<{ lastTime: number; lastAdvanceMs: number; recoveredAtMs: number }>({
    lastTime: 0,
    lastAdvanceMs: 0,
    recoveredAtMs: 0,
  });
  const bgAudioFailedRef = useRef<boolean>(false);
  const pendingBgSeekRef = useRef<number | null>(null);
  const decoderWakeRef = useRef<(() => void) | null>(null);
  const autoRepairedVideoIdsRef = useRef<Set<string>>(new Set());
  const repairPromiseRef = useRef<Promise<void> | null>(null);
  const wasRepairingRef = useRef<boolean>(false);
  const blockedSegCooldownRef = useRef<Map<string, number>>(new Map());
  const lastSuspendCheckAtRef = useRef<number>(0);
  const [audioBlockedNotice, setAudioBlockedNotice] = useState(false);
  const [repairingVideo, setRepairingVideo] = useState(false);
  const [recastingSpeakerId, setRecastingSpeakerId] = useState<string | null>(null);

  const activeTrack = useMemo(
    () => dubbedTracks.find((t) => t.id === activeTrackId) || null,
    [dubbedTracks, activeTrackId]
  );

  const currentSyncOffset = activeTrack
    ? syncOffsetMap[activeTrack.id] ?? activeTrack.syncOffsetSec ?? 0
    : 0;

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((prev) => (prev === msg ? null : prev)), 2500);
  }, []);

  const handleRecastSpeakerVoice = useCallback(
    async (
      spk: DubSpeakerProfile,
      nextGender: "male" | "female",
      nextAgeGroup: "adult" | "child"
    ) => {
      if (!activeTrack || recastingSpeakerId) return;
      const targetSegs = activeTrack.segments.filter(
        (s) => s.speakerId === spk.speakerId && s.deliveryType !== "singing" && s.translatedText?.trim()
      );
      if (targetSegs.length === 0) return;

      setRecastingSpeakerId(spk.speakerId);
      try {
        const nextAgeYears = nextAgeGroup === "child" ? 8 : 30;
        const nextVoiceName: DubSpeakerProfile["voiceName"] =
          nextAgeGroup === "child"
            ? nextGender === "female"
              ? "Zephyr"
              : "Puck"
            : nextGender === "female"
            ? "Kore"
            : "Charon";
        const draftProfile: DubSpeakerProfile = {
          ...spk,
          gender: nextGender,
          ageGroup: nextAgeGroup,
          estimatedAgeYears: nextAgeYears,
          voiceName: nextVoiceName,
          pitchShiftSemitones: nextAgeGroup === "child" ? 2.9 : 0,
        };

        const res = await fetch("/api/dub/resynthesize-speaker", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            targetLanguage: activeTrack.languageName,
            speakerProfile: draftProfile,
            segments: targetSegs.map((s) => ({
              id: s.id,
              startSec: s.startSec,
              endSec: s.endSec,
              translatedText: s.translatedText,
              emotion: s.emotion,
              deliveryType: s.deliveryType,
            })),
          }),
        });
        const json = await res.json();
        if (!res.ok || !json.ok || !Array.isArray(json.segments)) {
          throw new Error(json.error || "آواز تبدیل نہیں ہو سکی");
        }

        const recastMap = new Map<string, { audioBase64: string; audioMime?: string }>();
        for (const item of json.segments as Array<{ id: string; audioBase64: string; audioMime?: string }>) {
          recastMap.set(item.id, item);
          const oldUrl = segBlobUrlsRef.current.get(item.id);
          if (oldUrl) URL.revokeObjectURL(oldUrl);
          segBlobUrlsRef.current.delete(item.id);
          decodedBuffersRef.current.delete(item.id);
          playedSegmentIdsRef.current.delete(item.id);
        }

        const updatedProfile: DubSpeakerProfile = {
          ...(json.speakerProfile || draftProfile),
          userPitchDeltaSemitones: 0,
        };
        const updatedTrack: DubbedTrack = {
          ...activeTrack,
          speakers: activeTrack.speakers.map((s) =>
            s.speakerId === spk.speakerId ? updatedProfile : s
          ),
          segments: activeTrack.segments.map((s) => {
            const upd = recastMap.get(s.id);
            return upd
              ? { ...s, audioBase64: upd.audioBase64, audioMime: upd.audioMime || s.audioMime }
              : s;
          }),
        };
        await onUpdateDubbedTrack?.(updatedTrack);
        showToast(
          nextAgeGroup === "child"
            ? `${spk.characterLabel} کی آواز بچے میں تبدیل کر دی گئی!`
            : nextGender === "male"
            ? `${spk.characterLabel} کی آواز مرد میں تبدیل کر دی گئی!`
            : `${spk.characterLabel} کی آواز لڑکی میں تبدیل کر دی گئی!`
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : "آواز تبدیل کرنے میں مسئلہ آیا");
      } finally {
        setRecastingSpeakerId(null);
      }
    },
    [activeTrack, recastingSpeakerId, onUpdateDubbedTrack, showToast]
  );

  const ensureAudioContext = useCallback(() => {
    const ctx = getSharedAudioContext();
    if (audioCtxRef.current !== ctx || !dubCompRef.current || !dubMasterGainRef.current) {
      audioCtxRef.current = ctx;
      bgGainNodeRef.current = null;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 12;
      comp.ratio.value = 4;
      comp.attack.value = 0.005;
      comp.release.value = 0.12;

      const master = ctx.createGain();
      master.gain.value = 1.15;

      comp.connect(master);
      master.connect(ctx.destination);
      dubCompRef.current = comp;
      dubMasterGainRef.current = master;
    }
    if (ctx.state === "suspended") {
      ctx
        .resume()
        .then(() => setAudioBlockedNotice(false))
        .catch(() => undefined);
    } else if (ctx.state === "running") {
      setAudioBlockedNotice(false);
    }
    return ctx;
  }, []);

  const attachEqGraphIfNeeded = useCallback(() => {
    const vid = videoRef.current;
    if (!vid || connectedVideoElRef.current === vid) return;
    if (!eqGains.some((g) => g !== 0)) return;
    const ctx = ensureAudioContext();
    if (ctx.state !== "running") return;
    try {
      const source = ctx.createMediaElementSource(vid);
      const eqNodes = EQ_FREQS.map((freq, idx) => {
        const f = ctx.createBiquadFilter();
        f.type = idx === 0 ? "lowshelf" : idx === EQ_FREQS.length - 1 ? "highshelf" : "peaking";
        f.frequency.value = freq;
        f.Q.value = 1.0;
        f.gain.value = eqGains[idx] || 0;
        return f;
      });
      const vocalDuck = ctx.createBiquadFilter();
      vocalDuck.type = "peaking";
      vocalDuck.frequency.value = 1500;
      vocalDuck.Q.value = 0.7;
      vocalDuck.gain.value = 0;

      const gain = ctx.createGain();
      gain.gain.value = 1;

      let prev: AudioNode = source;
      for (const node of eqNodes) {
        prev.connect(node);
        prev = node;
      }
      prev.connect(vocalDuck);
      vocalDuck.connect(gain);
      gain.connect(ctx.destination);

      eqNodesRef.current = eqNodes;
      vocalDuckFilterRef.current = vocalDuck;
      videoGainRef.current = gain;
      connectedVideoElRef.current = vid;
    } catch {
      // Already connected
    }
  }, [ensureAudioContext, eqGains]);

  const stopBgWebAudio = useCallback(() => {
    if (bgSourceRef.current) {
      try {
        bgSourceRef.current.stop();
        bgSourceRef.current.disconnect();
      } catch {
        // ignore
      }
      bgSourceRef.current = null;
    }
  }, []);

  const stopAllDubSources = useCallback(() => {
    activeDubSourcesRef.current.forEach((src) => {
      try {
        src.stop();
      } catch {
        // ignore
      }
    });
    activeDubSourcesRef.current.clear();
    activeFallbackAudiosRef.current.forEach((aud) => {
      try {
        aud.pause();
        aud.removeAttribute("src");
        aud.load();
      } catch {
        // ignore
      }
    });
    activeFallbackAudiosRef.current.clear();
    fallbackActiveSegRef.current = null;
  }, []);

  // Sync initialTrackId when switching to a different video or opening a track
  useEffect(() => {
    setActiveTrackId(initialTrackId);
    playedSegmentIdsRef.current.clear();
    decodedBuffersRef.current.clear();
    warmFallbackAudiosRef.current.forEach((aud) => {
      try {
        aud.pause();
        aud.removeAttribute("src");
        aud.load();
      } catch {
        // ignore
      }
    });
    warmFallbackAudiosRef.current.clear();
    segBlobUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
    segBlobUrlsRef.current.clear();
    stopAllDubSources();
    bgAudioFailedRef.current = false;
    pendingBgSeekRef.current = null;
    seekingSinceRef.current = 0;
    setIsBuffering(false);
    setScrubPreviewTime(null);
    scrubTimeRef.current = null;
    isScrubbingRef.current = false;
    setCutStart(0);
    setCutEnd(Math.max(2, Math.min(15, video.durationSec || 15)));
    setBannerDismissed(false);
    setPlaybackRate(1);
    setHud(null);
    setQuickPanel(null);
    setPlayBlockedNotice(false);
    setVideoErrorMsg(null);
    setRepairingVideo(false);
    setIsPlaying(false);
    lastSavedPosRef.current = -10;
    lastUiTimeRef.current = 0;
  }, [video.id, initialTrackId, stopAllDubSources]);

  useEffect(() => {
    if (video.durationSec > 0) {
      setCutEnd((prev) =>
        prev === 15 ? Math.max(2, Math.min(15, video.durationSec)) : prev
      );
    }
  }, [video.durationSec]);

  useEffect(() => {
    connectedVideoElRef.current = null;
    setVideoErrorMsg(null);
  }, [videoUrl]);

  const unlockDubAudioNow = useCallback(() => {
    const ctx = ensureAudioContext();
    const vid = videoRef.current;
    blockedSegCooldownRef.current.clear();
    if (ctx.state === "suspended") {
      ctx
        .resume()
        .then(() => {
          setAudioBlockedNotice(false);
        })
        .catch(() => undefined);
    } else if (ctx.state === "running") {
      setAudioBlockedNotice(false);
    }

    if (dubAudioElRef.current) {
      const dubEl = dubAudioElRef.current;
      if (!dubEl.src) {
        dubEl.src = SILENT_WAV_DATA_URI;
      }
      if (dubEl.paused && (!fallbackActiveSegRef.current || dubEl.src.startsWith("data:"))) {
        dubEl.play().catch(() => undefined);
      }
    }

    if (bgAudioElRef.current) {
      const bgEl = bgAudioElRef.current;
      if (!bgEl.src) {
        bgEl.src = SILENT_WAV_DATA_URI;
        bgEl.muted = true;
        bgEl.play().catch(() => undefined);
      } else if (activeTrack?.bgAudioBase64 && !bgAudioBufferRef.current && vid && !vid.paused && !muted) {
        try {
          if (Math.abs(bgEl.currentTime - vid.currentTime) > 0.35 && bgEl.readyState >= 1) {
            bgEl.currentTime = vid.currentTime;
          }
        } catch {
          // ignore
        }
        bgEl.muted = false;
        bgEl.volume = Math.max(0.1, Math.min(1, volume * (activeTrack.bgVolumeScale ?? 1)));
        bgEl.play().catch(() => undefined);
      }
    }

    if (vid && activeTrack) {
      const curPos = vid.currentTime - currentSyncOffset;
      for (const seg of activeTrack.segments) {
        if (seg.endSec >= curPos - 0.25) {
          playedSegmentIdsRef.current.delete(seg.id);
        }
      }
    }
  }, [ensureAudioContext, activeTrack, muted, volume, currentSyncOffset]);

  // Resume playback automatically as soon as universal MP4 repair finishes and replaces videoUrl
  useEffect(() => {
    if (repairingVideo) {
      wasRepairingRef.current = true;
      return;
    }
    if (!wasRepairingRef.current) return;
    wasRepairingRef.current = false;
    if (videoErrorMsg) return;
    const vid = videoRef.current;
    if (!vid) return;
    unlockDubAudioNow();
    if (vid.paused) {
      const muteVideoForCleanBg = Boolean(activeTrack?.bgAudioBase64);
      vid.muted = muted || muteVideoForCleanBg;
      vid.volume =
        muted || muteVideoForCleanBg ? 0 : activeTrack ? volume * 0.012 : volume;
      vid
        .play()
        .then(() => {
          setIsPlaying(true);
          setPlayBlockedNotice(false);
          setVideoErrorMsg(null);
        })
        .catch(() => {
          setIsPlaying(false);
          setPlayBlockedNotice(true);
          setControlsVisible(true);
        });
    }
  }, [repairingVideo, videoUrl, videoErrorMsg, activeTrack, muted, volume, unlockDubAudioNow]);

  const triggerAutoUniversalConvert = useCallback(
    (reasonMode: "full" | "audio_fix" = "full") => {
      if (repairPromiseRef.current) {
        return;
      }
      if (autoRepairedVideoIdsRef.current.has(video.id)) {
        setVideoErrorMsg(
          "یہ ویڈیو فائل اس فون یا براؤزر میں چل نہیں سکی، براہِ کرم گیلری سے دوبارہ منتخب کریں۔"
        );
        return;
      }
      autoRepairedVideoIdsRef.current.add(video.id);
      setRepairingVideo(true);
      setVideoErrorMsg(null);
      setIsPlaying(false);
      const p = onRepairVideo(video, reasonMode)
        .then(() => {
          setRepairingVideo(false);
          setVideoErrorMsg(null);
          showToast("ویڈیو اور آواز ہر فارمیٹ کے مطابق تیار ہو گئی ہے!");
        })
        .catch((err) => {
          setRepairingVideo(false);
          setVideoErrorMsg(
            err instanceof Error
              ? err.message
              : "یہ ویڈیو فائل تبدیل نہیں ہو سکی، براہِ کرم دوبارہ کوشش کریں۔"
          );
        })
        .finally(() => {
          repairPromiseRef.current = null;
        });
      repairPromiseRef.current = p;
    },
    [video, onRepairVideo, showToast]
  );

  // Update EQ live if user changes bands
  useEffect(() => {
    if (eqGains.some((g) => g !== 0)) {
      attachEqGraphIfNeeded();
    }
    eqNodesRef.current.forEach((node, i) => {
      node.gain.value = eqGains[i] || 0;
    });
  }, [eqGains, attachEqGraphIfNeeded]);

  // Non-blocking sliding-window preparation: keep <90 AudioBuffers around playhead (<25 MB RAM even on 3-hour movies)
  useEffect(() => {
    if (!activeTrack) return;
    const ctx = ensureAudioContext();
    let cancelled = false;
    let wakeResolver: (() => void) | null = null;
    decoderWakeRef.current = () => {
      if (wakeResolver) {
        const r = wakeResolver;
        wakeResolver = null;
        r();
      }
    };

    const segTimeMap = new Map<string, number>();
    for (const seg of activeTrack.segments) {
      segTimeMap.set(seg.id, seg.startSec);
    }

    (async () => {
      // Pass 1: Build Blob URLs smoothly with micro-yields so 2,000+ segment movies never stutter UI
      for (let idx = 0; idx < activeTrack.segments.length; idx++) {
        if (cancelled) return;
        const seg = activeTrack.segments[idx];
        if (seg.audioBase64 && !segBlobUrlsRef.current.has(seg.id)) {
          try {
            const bin = atob(seg.audioBase64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const normalizedMime =
              seg.audioMime === "audio/mp3" ? "audio/mpeg" : seg.audioMime || "audio/wav";
            const audioBlob = new Blob([bytes], { type: normalizedMime });
            segBlobUrlsRef.current.set(seg.id, URL.createObjectURL(audioBlob));
          } catch {
            // ignore bad base64
          }
        }
        if (idx > 0 && idx % 140 === 0) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      // Pass 2: Decode only segments inside sliding playhead window [pos - 30s, pos + 210s]
      while (!cancelled) {
        const vidNow = videoRef.current?.currentTime || 0;
        const targetPos =
          vidNow > 1
            ? vidNow
            : video.durationSec > 120 && video.lastPositionSec > 5
            ? video.lastPositionSec
            : vidNow;

        if (decodedBuffersRef.current.size > 90) {
          for (const id of decodedBuffersRef.current.keys()) {
            const st = segTimeMap.get(id) ?? 0;
            if (st < targetPos - 120 || st > targetPos + 280) {
              decodedBuffersRef.current.delete(id);
            }
          }
        }

        let nextSeg: (typeof activeTrack.segments)[number] | null = null;
        let bestScore = Infinity;
        for (const s of activeTrack.segments) {
          if (!s.audioBase64 || decodedBuffersRef.current.has(s.id)) continue;
          if (s.endSec < targetPos - 30 || s.startSec > targetPos + 210) continue;
          const delta = s.startSec - targetPos;
          const score = delta >= -1.5 ? delta : Math.abs(delta) + 10000;
          if (score < bestScore) {
            bestScore = score;
            nextSeg = s;
          }
        }

        if (!nextSeg?.audioBase64) {
          await new Promise<void>((res) => {
            wakeResolver = res;
            setTimeout(() => {
              if (wakeResolver === res) {
                wakeResolver = null;
                res();
              }
            }, 900);
          });
          continue;
        }

        try {
          const bin = atob(nextSeg.audioBase64);
          const ab = new ArrayBuffer(bin.length);
          const bytes = new Uint8Array(ab);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const audioBuf = await ctx.decodeAudioData(ab);
          if (!cancelled) {
            decodedBuffersRef.current.set(nextSeg.id, audioBuf);
          }
        } catch {
          // Blob URL fallback remains ready
        }
        await new Promise((r) => setTimeout(r, 2));
      }
    })();

    return () => {
      cancelled = true;
      if (decoderWakeRef.current) {
        decoderWakeRef.current();
        decoderWakeRef.current = null;
      }
    };
  }, [activeTrack, ensureAudioContext, video.durationSec, video.lastPositionSec]);

  // Prepare vocal-cancelled background music + SFX track (M4A faststart or MP3)
  useEffect(() => {
    const bgEl = bgAudioElRef.current;
    let cancelled = false;
    stopBgWebAudio();
    bgAudioBufferRef.current = null;
    bgAudioFailedRef.current = false;
    pendingBgSeekRef.current = videoRef.current?.currentTime ?? null;
    if (bgAudioUrlRef.current) {
      URL.revokeObjectURL(bgAudioUrlRef.current);
      bgAudioUrlRef.current = null;
    }
    if (!activeTrack?.bgAudioBase64 || !bgEl) {
      if (bgEl) {
        bgEl.pause();
        bgEl.removeAttribute("src");
        bgEl.load();
      }
      return;
    }
    try {
      const bin = atob(activeTrack.bgAudioBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const isMp4Container =
        bytes.length > 8 &&
        bytes[4] === 0x66 &&
        bytes[5] === 0x74 &&
        bytes[6] === 0x79 &&
        bytes[7] === 0x70;
      const url = URL.createObjectURL(
        new Blob([bytes], { type: isMp4Container ? "audio/mp4" : "audio/mpeg" })
      );
      bgAudioUrlRef.current = url;
      bgEl.src = url;
      bgEl.load();

      // Only decode full PCM AudioBuffer for clips <= ~25 mins (8MB b64); longer 2-3h movies stream via <audio> directly with 0 RAM spike!
      if (activeTrack.bgAudioBase64.length <= 8_000_000) {
        const ctx = ensureAudioContext();
        const ab = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(ab).set(bytes);
        ctx
          .decodeAudioData(ab)
          .then((decoded) => {
            if (!cancelled) {
              bgAudioBufferRef.current = decoded;
            }
          })
          .catch(() => {
            // Keep <audio> element smooth drift-nudge bridge
          });
      }
    } catch {
      bgAudioFailedRef.current = true;
    }
    return () => {
      cancelled = true;
    };
  }, [activeTrack, ensureAudioContext, stopBgWebAudio]);

  // Cleanup Blob URLs & release Android hardware MediaCodec decoder on unmount
  useEffect(() => {
    const vidEl = videoRef.current;
    const bgEl = bgAudioElRef.current;
    return () => {
      stopBgWebAudio();
      stopAllDubSources();
      warmFallbackAudiosRef.current.forEach((aud) => {
        try {
          aud.pause();
          aud.removeAttribute("src");
          aud.load();
        } catch {
          // ignore
        }
      });
      warmFallbackAudiosRef.current.clear();
      segBlobUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
      segBlobUrlsRef.current.clear();
      if (bgAudioUrlRef.current) {
        URL.revokeObjectURL(bgAudioUrlRef.current);
        bgAudioUrlRef.current = null;
      }
      if (bgGainNodeRef.current) {
        try {
          bgGainNodeRef.current.disconnect();
        } catch {
          // ignore
        }
        bgGainNodeRef.current = null;
      }
      if (dubCompRef.current) {
        try {
          dubCompRef.current.disconnect();
        } catch {
          // ignore
        }
        dubCompRef.current = null;
      }
      if (dubMasterGainRef.current) {
        try {
          dubMasterGainRef.current.disconnect();
        } catch {
          // ignore
        }
        dubMasterGainRef.current = null;
      }
      if (bgEl) {
        try {
          bgEl.pause();
          bgEl.removeAttribute("src");
          bgEl.load();
        } catch {
          // ignore
        }
      }
      if (vidEl) {
        try {
          vidEl.pause();
          vidEl.removeAttribute("src");
          vidEl.load();
        } catch {
          // ignore
        }
      }
    };
  }, [stopAllDubSources, stopBgWebAudio]);

  // Active subtitle & dialogue scheduler
  const activeSubtitle = useMemo(() => {
    if (!activeTrack || !ccEnabled) return null;
    const t = currentTime - currentSyncOffset;
    const seg = activeTrack.segments.find((s) => t >= s.startSec && t <= s.endSec);
    if (!seg) return null;
    const spk = activeTrack.speakers.find((sp) => sp.speakerId === seg.speakerId);
    return { seg, spk };
  }, [activeTrack, ccEnabled, currentTime, currentSyncOffset]);

  // Scheduler for dubbed voice + vocal-removed BG music/SFX + exact lip-sync end clamping
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;

    const bgEl = bgAudioElRef.current;

    if (!activeTrack) {
      vid.muted = muted;
      vid.volume = muted ? 0 : volume;
      if (videoGainRef.current) videoGainRef.current.gain.value = 1;
      if (vocalDuckFilterRef.current) vocalDuckFilterRef.current.gain.value = 0;
      if (bgEl) bgEl.pause();
      stopBgWebAudio();
      stopAllDubSources();
      if (dubAudioElRef.current) dubAudioElRef.current.pause();
      setAudioBlockedNotice(false);
      return;
    }

    const hasCleanBgTrack = Boolean(
      activeTrack.bgAudioBase64 && (bgAudioBufferRef.current || bgAudioUrlRef.current)
    );
    const speakerMap = new Map<string, DubSpeakerProfile>();
    activeTrack.speakers.forEach((s) => speakerMap.set(s.speakerId, s));

    const runSchedulerTick = () => {
      const nowTime = vid.currentTime;
      if (vid.seeking || vid.readyState < 1) {
        if (bgEl && !bgEl.paused) bgEl.pause();
        stopBgWebAudio();
        stopAllDubSources();
        return;
      }
      if (nowTime < lastTimeRef.current - 0.18 || nowTime - lastTimeRef.current > 0.75) {
        playedSegmentIdsRef.current.clear();
        stopAllDubSources();
        stopBgWebAudio();
        if (dubAudioElRef.current) dubAudioElRef.current.pause();
        if (decoderWakeRef.current) decoderWakeRef.current();
        if (
          bgEl &&
          hasCleanBgTrack &&
          !bgAudioFailedRef.current &&
          !bgAudioBufferRef.current &&
          !bgEl.seeking &&
          bgEl.readyState >= 1
        ) {
          try {
            lastBgSeekAtRef.current = Date.now();
            bgEl.currentTime = nowTime;
          } catch {
            // ignore
          }
        }
      }
      lastTimeRef.current = nowTime;

      const ctx = audioCtxRef.current;
      if (ctx && ctx.state === "suspended" && !vid.paused && isPlaying && !muted) {
        const nowMs = Date.now();
        if (nowMs - lastSuspendCheckAtRef.current > 450) {
          lastSuspendCheckAtRef.current = nowMs;
          ctx
            .resume()
            .then(() => {
              if (ctx.state === "running") {
                setAudioBlockedNotice(false);
              }
            })
            .catch(() => {
              setAudioBlockedNotice(true);
            });
          setTimeout(() => {
            if (audioCtxRef.current?.state === "suspended" && !videoRef.current?.paused) {
              setAudioBlockedNotice(true);
            }
          }, 260);
        }
      }

      // Compensate ~45ms LAME MP3 encoder delay so the dubbed voice hits right on the actor's lips (0ms lag)
      const adjustedTime = nowTime - currentSyncOffset + 0.045;
      const isDialogueSpeakingNow = activeTrack.segments.some(
        (s) =>
          s.deliveryType !== "singing" &&
          adjustedTime >= s.startSec - 0.45 &&
          adjustedTime <= s.endSec + 0.42
      );

      // Stop Path B <audio> fallback cleanly with natural tail grace
      if (
        fallbackActiveSegRef.current &&
        adjustedTime > fallbackActiveSegRef.current.endSec + 0.14
      ) {
        dubAudioElRef.current?.pause();
        fallbackActiveSegRef.current = null;
      }

      const bgScalePref = Math.max(0, Math.min(1.2, activeTrack.bgVolumeScale ?? 1));
      const dubScalePref = Math.max(0.4, Math.min(1.6, activeTrack.dubVolumeScale ?? 1));
      const keepOriginalSongs = activeTrack.keepOriginalSongs !== false;
      const muteOriginalVocals = activeTrack.muteOriginalVocals !== false;
      const focusedId = activeTrack.focusedSpeakerId || null;
      const bgTrackHealthy =
        Boolean(bgAudioBufferRef.current) ||
        (Boolean(bgEl) && !bgAudioFailedRef.current && !bgEl?.error);

      if (hasCleanBgTrack && bgTrackHealthy && muteOriginalVocals) {
        vid.muted = true;
        vid.volume = 0;
        const targetBgVol = muted
          ? 0
          : Math.max(0, Math.min(1, volume * bgScalePref * (isDialogueSpeakingNow ? 0.90 : 0.98)));

        const bgBuf = bgAudioBufferRef.current;
        if (ctx && ctx.state === "running" && bgBuf) {
          if (bgEl && !bgEl.paused) bgEl.pause();
          if (!bgGainNodeRef.current) {
            const g = ctx.createGain();
            g.gain.value = targetBgVol;
            g.connect(ctx.destination);
            bgGainNodeRef.current = g;
          }
          bgGainNodeRef.current.gain.setTargetAtTime(targetBgVol, ctx.currentTime, 0.06);

          if (!vid.paused && isPlaying && !muted && vid.readyState >= 3) {
            const elapsedCtx = ctx.currentTime - bgStartedCtxTimeRef.current;
            const expectedPos = bgStartedVideoTimeRef.current + elapsedCtx * playbackRate;
            const drift = Math.abs(expectedPos - nowTime);
            if (!bgSourceRef.current || drift > 0.12) {
              stopBgWebAudio();
              if (nowTime < bgBuf.duration - 0.08) {
                const bgSrc = ctx.createBufferSource();
                bgSrc.buffer = bgBuf;
                bgSrc.playbackRate.value = playbackRate;
                bgSrc.connect(bgGainNodeRef.current);
                const startOffset = Math.max(0, Math.min(bgBuf.duration - 0.06, nowTime));
                bgSrc.start(ctx.currentTime, startOffset);
                bgStartedVideoTimeRef.current = startOffset;
                bgStartedCtxTimeRef.current = ctx.currentTime;
                bgSourceRef.current = bgSrc;
                bgSrc.onended = () => {
                  if (bgSourceRef.current === bgSrc) {
                    bgSourceRef.current = null;
                  }
                };
              }
            } else if (Math.abs(bgSourceRef.current.playbackRate.value - playbackRate) > 0.005) {
              bgSourceRef.current.playbackRate.value = playbackRate;
            }
          } else {
            stopBgWebAudio();
          }
        } else if (bgEl) {
          stopBgWebAudio();
          bgEl.muted = muted || bgEl.seeking;
          bgEl.volume =
            muted || bgEl.paused || bgEl.seeking
              ? 0
              : Math.max(0, Math.min(1, bgEl.volume + (targetBgVol - bgEl.volume) * 0.22));
          if (!vid.paused && isPlaying && !muted && vid.readyState >= 3) {
            if (bgEl.readyState >= 1) {
              const drift = bgEl.currentTime - nowTime;
              if (Math.abs(drift) > 0.10) {
                if (!bgEl.seeking && Date.now() - lastBgSeekAtRef.current > 450) {
                  try {
                    lastBgSeekAtRef.current = Date.now();
                    bgEl.currentTime = nowTime;
                    bgEl.playbackRate = playbackRate;
                  } catch {
                    // ignore
                  }
                }
              } else if (Math.abs(drift) > 0.08) {
                bgEl.playbackRate = playbackRate * (drift > 0 ? 0.985 : 1.015);
              } else {
                bgEl.playbackRate = playbackRate;
              }
              if (bgEl.paused && !bgEl.seeking) {
                bgEl.play().catch(() => {
                  setAudioBlockedNotice(true);
                });
              }
            } else {
              pendingBgSeekRef.current = nowTime;
            }
          } else if (!bgEl.paused) {
            bgEl.pause();
          }
        }
      } else {
        stopBgWebAudio();
        if (bgEl && !bgEl.paused) bgEl.pause();
        // Fallback if BG audio is absent or failed: mute video only during dubbed dialogue, restore original audio everywhere else so movie never goes silent!
        const muteSpeechFallback = muteOriginalVocals && isDialogueSpeakingNow;
        vid.muted = muted || muteSpeechFallback;
        const targetScale = muteSpeechFallback ? 0 : 0.94 * bgScalePref;
        const nextVidVol =
          muted || muteSpeechFallback
            ? 0
            : Math.max(
                0,
                Math.min(1, vid.volume + (volume * targetScale - vid.volume) * 0.28)
              );
        vid.volume = nextVidVol;
        if (videoGainRef.current) {
          videoGainRef.current.gain.value = targetScale;
        }
        if (vocalDuckFilterRef.current) {
          vocalDuckFilterRef.current.gain.value = muteSpeechFallback ? -24 : 0;
        }
      }

      if (vid.paused || !isPlaying || muted) {
        return;
      }

      // Pre-warm the next 3 upcoming un-decoded segments so mobile <audio> fallback starts instantly (~5-20ms, zero cold lag!)
      if (warmFallbackAudiosRef.current.size > 0) {
        warmFallbackAudiosRef.current.forEach((aud, id) => {
          const sMatch = activeTrack.segments.find((x) => x.id === id);
          if (!sMatch || sMatch.endSec < adjustedTime - 1 || decodedBuffersRef.current.has(id)) {
            if (!activeFallbackAudiosRef.current.has(aud)) {
              try {
                aud.pause();
                aud.removeAttribute("src");
                aud.load();
              } catch {
                // ignore
              }
            }
            warmFallbackAudiosRef.current.delete(id);
          }
        });
      }
      if (warmFallbackAudiosRef.current.size < 5) {
        for (let pIdx = 0; pIdx < activeTrack.segments.length && warmFallbackAudiosRef.current.size < 5; pIdx++) {
          const ps = activeTrack.segments[pIdx];
          if (
            !ps.audioBase64 ||
            (keepOriginalSongs && ps.deliveryType === "singing") ||
            playedSegmentIdsRef.current.has(ps.id) ||
            decodedBuffersRef.current.has(ps.id) ||
            warmFallbackAudiosRef.current.has(ps.id)
          ) {
            continue;
          }
          if (ps.startSec >= adjustedTime - 0.15 && ps.startSec <= adjustedTime + 15) {
            const pUrl = segBlobUrlsRef.current.get(ps.id);
            if (pUrl) {
              try {
                const preAudio = new Audio() as HTMLAudioElement & { preservesPitch?: boolean };
                preAudio.preload = "auto";
                preAudio.preservesPitch = true;
                preAudio.src = pUrl;
                preAudio.load();
                warmFallbackAudiosRef.current.set(ps.id, preAudio);
              } catch {
                // ignore
              }
            }
          }
        }
      }

      for (let sIdx = 0; sIdx < activeTrack.segments.length; sIdx++) {
        const seg = activeTrack.segments[sIdx];
        if (playedSegmentIdsRef.current.has(seg.id)) continue;
        // Skip singing segments when Keep Original Songs is ON so genuine original songs play untouched
        if ((keepOriginalSongs && seg.deliveryType === "singing") || !seg.audioBase64) continue;
        const hasWebAudioBuf = Boolean(ctx && ctx.state === "running" && decodedBuffersRef.current.get(seg.id));
        const triggerLeadSec = hasWebAudioBuf ? 0.25 : 0.30;
        if (
          adjustedTime >= seg.startSec - triggerLeadSec &&
          adjustedTime <= Math.max(seg.startSec + 0.18, seg.endSec - 0.04)
        ) {
          const buf = decodedBuffersRef.current.get(seg.id);
          const blobUrl = segBlobUrlsRef.current.get(seg.id);
          const spk = speakerMap.get(seg.speakerId);
          const segWindow = Math.max(0.28, seg.endSec - seg.startSec);
          // Only clamp tail grace against the NEXT line by the SAME speaker so simultaneous 2-3 speakers never clip each other!
          const nextSameSpeakerSeg = activeTrack.segments
            .slice(sIdx + 1)
            .find((ns) => ns.deliveryType !== "singing" && ns.speakerId === seg.speakerId);
          const naturalTailGrace = nextSameSpeakerSeg
            ? Math.min(0.85, Math.max(0.05, nextSameSpeakerSeg.startSec - seg.endSec - 0.04))
            : 0.85;
          const aheadSec = Math.max(0, seg.startSec - adjustedTime);
          const offsetIntoSeg = aheadSec > 0 ? 0 : Math.max(0, adjustedTime - seg.startSec);
          const remainingWinSec = Math.max(
            0.16,
            (segWindow - offsetIntoSeg + naturalTailGrace) / playbackRate
          );
          const serverBaked = Boolean(activeTrack.voiceBakedOnServer);
          const focusMultiplier =
            !focusedId ? 1 : focusedId === seg.speakerId ? 1.25 : 0.82;
          const spkBoost = Math.max(0.6, Math.min(1.6, spk?.userGainBoost ?? 1));
          const userPitchDelta = Number(spk?.userPitchDeltaSemitones ?? 0);

          // Path A: Web Audio API (locked voice pitch + concurrent overlapping speakers + full last-syllable lip-sync finish)
          if (ctx && ctx.state === "running" && buf) {
            playedSegmentIdsRef.current.add(seg.id);
            const fitRatio = buf.duration / segWindow;
            const maxAllowedDur = segWindow + Math.min(0.42, naturalTailGrace);
            const bakedRate = serverBaked
              ? buf.duration > maxAllowedDur
                ? Math.min(1.26, buf.duration / Math.max(0.25, maxAllowedDur))
                : 1
              : Math.max(0.88, Math.min(1.26, fitRatio * (spk?.speakingRate ?? 1)));
            const naturalRate = bakedRate * playbackRate;
            const bufOffset =
              aheadSec > 0
                ? 0
                : Math.min(Math.max(0, buf.duration - 0.05), offsetIntoSeg * naturalRate);
            const src = ctx.createBufferSource();
            src.buffer = buf;
            const baseDetuneSemi = serverBaked ? 0 : (spk?.pitchShiftSemitones ?? 0);
            src.detune.value = (baseDetuneSemi + userPitchDelta) * 100;
            src.playbackRate.value = naturalRate;

            const segGain = ctx.createGain();
            const targetGain = Math.min(
              2.2,
              Math.max(0.2, volume * 1.65 * dubScalePref * spkBoost * focusMultiplier)
            );
            const playDurationSec = Math.min(
              remainingWinSec,
              Math.max(0.14, (buf.duration - bufOffset) / naturalRate)
            );
            const startAt = ctx.currentTime + aheadSec / playbackRate;
            const fadeOutStart = startAt + Math.max(0.05, playDurationSec - 0.03);
            const stopAt = startAt + playDurationSec + 0.025;

            segGain.gain.setValueAtTime(targetGain, startAt);
            segGain.gain.setValueAtTime(targetGain, fadeOutStart);
            segGain.gain.linearRampToValueAtTime(0.001, startAt + playDurationSec);

            src.connect(segGain);
            segGain.connect(dubCompRef.current || ctx.destination);

            src.start(startAt, bufOffset);
            src.stop(stopAt);
            activeDubSourcesRef.current.add(src);
            src.onended = () => {
              activeDubSourcesRef.current.delete(src);
            };
          } else if (blobUrl) {
            const blockedUntil = blockedSegCooldownRef.current.get(seg.id) || 0;
            if (Date.now() < blockedUntil) continue;
            // Path B: Concurrent <audio> pool so 2-3 simultaneous speakers overlap even before Web Audio decode finishes
            playedSegmentIdsRef.current.add(seg.id);
            if (activeFallbackAudiosRef.current.size < 4) {
              const warmedAudio = warmFallbackAudiosRef.current.get(seg.id) as
                | (HTMLAudioElement & { preservesPitch?: boolean })
                | undefined;
              if (warmedAudio) {
                warmFallbackAudiosRef.current.delete(seg.id);
              }
              const fallbackAudio =
                warmedAudio ||
                (new Audio(blobUrl) as HTMLAudioElement & {
                  preservesPitch?: boolean;
                });
              fallbackAudio.preservesPitch = true;
              fallbackAudio.volume = Math.min(1, Math.max(0.28, volume * focusMultiplier));
              const estDur = buf?.duration || segWindow;
              const fitRatio = estDur / segWindow;
              fallbackAudio.playbackRate = serverBaked
                ? playbackRate
                : Math.max(0.88, Math.min(1.32, fitRatio)) * playbackRate;
              const applyOffset = () => {
                if (offsetIntoSeg > 0.06 && offsetIntoSeg < (fallbackAudio.duration || estDur)) {
                  try {
                    fallbackAudio.currentTime = offsetIntoSeg;
                  } catch {
                    // ignore
                  }
                }
              };
              if (fallbackAudio.readyState >= 1) {
                applyOffset();
              } else {
                fallbackAudio.addEventListener("loadedmetadata", applyOffset, { once: true });
              }
              activeFallbackAudiosRef.current.add(fallbackAudio);
              fallbackAudio.onended = () => {
                activeFallbackAudiosRef.current.delete(fallbackAudio);
                try {
                  fallbackAudio.removeAttribute("src");
                  fallbackAudio.load();
                } catch {
                  // ignore
                }
              };
              fallbackAudio.play().catch(() => {
                activeFallbackAudiosRef.current.delete(fallbackAudio);
                try {
                  fallbackAudio.removeAttribute("src");
                  fallbackAudio.load();
                } catch {
                  // ignore
                }
                if (dubAudioElRef.current) {
                  fallbackActiveSegRef.current = { id: seg.id, endSec: seg.endSec + naturalTailGrace };
                  dubAudioElRef.current.src = blobUrl;
                  dubAudioElRef.current.volume = Math.min(1, Math.max(0.28, volume));
                  dubAudioElRef.current.play().catch(() => {
                    blockedSegCooldownRef.current.set(seg.id, Date.now() + 2500);
                    playedSegmentIdsRef.current.delete(seg.id);
                    fallbackActiveSegRef.current = null;
                    setAudioBlockedNotice(true);
                  });
                }
              });
            } else if (dubAudioElRef.current) {
              fallbackActiveSegRef.current = { id: seg.id, endSec: seg.endSec + naturalTailGrace };
              dubAudioElRef.current.src = blobUrl;
              dubAudioElRef.current.volume = Math.min(1, Math.max(0.28, volume));
              dubAudioElRef.current.play().catch(() => {
                blockedSegCooldownRef.current.set(seg.id, Date.now() + 2500);
                playedSegmentIdsRef.current.delete(seg.id);
                fallbackActiveSegRef.current = null;
                setAudioBlockedNotice(true);
              });
            }
          }
        }
      }
    };

    runSchedulerTick();
    const timer = setInterval(runSchedulerTick, 20);
    return () => clearInterval(timer);
  }, [
    activeTrack,
    currentSyncOffset,
    isPlaying,
    muted,
    playbackRate,
    volume,
    stopAllDubSources,
    stopBgWebAudio,
  ]);

  // Stall & Post-Seek Hang Watchdog for 2-3 hour (1-2 GB) IndexedDB movies on mobile browsers
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !isPlaying || repairingVideo || videoErrorMsg) return;
    stallWatchRef.current = {
      lastTime: vid.currentTime || 0,
      lastAdvanceMs: Date.now(),
      recoveredAtMs: stallWatchRef.current.recoveredAtMs,
    };

    const wd = setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.ended || isScrubbingRef.current) return;
      const now = Date.now();
      const cur = v.currentTime || 0;

      if (Math.abs(cur - stallWatchRef.current.lastTime) > 0.05 && !v.seeking && v.readyState >= 3) {
        stallWatchRef.current.lastTime = cur;
        stallWatchRef.current.lastAdvanceMs = now;
        setIsBuffering(false);
        return;
      }

      const seekStuck = v.seeking && seekingSinceRef.current > 0 && now - seekingSinceRef.current > 2800;
      const bufferStuck = !v.seeking && v.readyState < 3 && now - stallWatchRef.current.lastAdvanceMs > 3200;

      if ((seekStuck || bufferStuck) && now - stallWatchRef.current.recoveredAtMs > 4500) {
        stallWatchRef.current.recoveredAtMs = now;
        stallWatchRef.current.lastAdvanceMs = now;
        seekingSinceRef.current = now;
        try {
          const maxDur = Number.isFinite(v.duration) && v.duration > 1 ? v.duration : cur + 1;
          const nudge = Math.min(maxDur - 0.1, cur + 0.04);
          v.currentTime = nudge;
          v.play().catch(() => undefined);
        } catch {
          // ignore
        }
      }
    }, 900);

    return () => clearInterval(wd);
  }, [isPlaying, repairingVideo, videoErrorMsg]);

  // Video element bindings
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    if (!activeTrack) {
      vid.muted = muted;
      vid.volume = muted ? 0 : volume;
    }
  }, [volume, muted, activeTrack]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.playbackRate = playbackRate;
    if (bgAudioElRef.current) {
      bgAudioElRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  // Sleep timer countdown
  useEffect(() => {
    if (!sleepTimerMin) return;
    const ms = sleepTimerMin * 60 * 1000;
    const t = setTimeout(() => {
      videoRef.current?.pause();
      bgAudioElRef.current?.pause();
      setIsPlaying(false);
      setSleepTimerMin(null);
      showToast("Sleep timer paused playback.");
    }, ms);
    return () => clearTimeout(t);
  }, [sleepTimerMin, showToast]);

  // Auto-hide controls (keep visible while paused or while a quick slider/drawer is open)
  useEffect(() => {
    if (!controlsVisible || drawer || quickPanel || !isPlaying) return;
    const t = setTimeout(() => setControlsVisible(false), 4500);
    return () => clearTimeout(t);
  }, [controlsVisible, drawer, quickPanel, isPlaying]);

  const togglePlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    unlockDubAudioNow();
    setQuickPanel(null);
    if (vid.paused) {
      const muteVideoForCleanBg = Boolean(activeTrack?.bgAudioBase64);
      vid.muted = muted || muteVideoForCleanBg;
      vid.volume =
        muted || muteVideoForCleanBg ? 0 : activeTrack ? volume * 0.012 : volume;
      if (bgAudioElRef.current && muteVideoForCleanBg && !muted) {
        try {
          bgAudioElRef.current.currentTime = vid.currentTime;
        } catch {
          // ignore
        }
        bgAudioElRef.current.play().catch(() => undefined);
      }
      vid
        .play()
        .then(() => {
          if (!activeTrack) {
            vid.muted = muted;
            vid.volume = muted ? 0 : volume;
          }
          setIsPlaying(true);
          setPlayBlockedNotice(false);
          setVideoErrorMsg(null);
        })
        .catch(() => {
          setIsPlaying(false);
          setPlayBlockedNotice(true);
        });
    } else {
      vid.pause();
      bgAudioElRef.current?.pause();
      setIsPlaying(false);
      stopAllDubSources();
    }
  };

  const commitSeek = useCallback(
    (targetSec: number) => {
      const vid = videoRef.current;
      if (!vid) return;
      const maxDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : duration || 0;
      const next = Math.max(0, maxDur > 0 ? Math.min(maxDur - 0.05, targetSec) : targetSec);
      playedSegmentIdsRef.current.clear();
      stopAllDubSources();
      stopBgWebAudio();
      if (dubAudioElRef.current) dubAudioElRef.current.pause();
      if (bgAudioElRef.current && !bgAudioElRef.current.paused) bgAudioElRef.current.pause();
      pendingBgSeekRef.current = next;
      seekingSinceRef.current = Date.now();
      setIsBuffering(true);
      try {
        vid.currentTime = next;
      } catch {
        // ignore invalid range
      }
      lastTimeRef.current = next;
      setCurrentTime(next);
      setScrubPreviewTime(null);
      scrubTimeRef.current = null;
      if (decoderWakeRef.current) decoderWakeRef.current();
    },
    [duration, stopAllDubSources, stopBgWebAudio]
  );

  const seekBy = (deltaSec: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    const now = Date.now();
    const base =
      seekAnchorRef.current && now - seekAnchorRef.current.atMs < 550
        ? seekAnchorRef.current.target
        : vid.currentTime;
    const maxDur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : duration || 0;
    const next = Math.max(0, maxDur > 0 ? Math.min(maxDur - 0.05, base + deltaSec) : base + deltaSec);
    seekAnchorRef.current = { atMs: now, target: next };
    commitSeek(next);
    setHud({
      type: "skip",
      value: `${deltaSec > 0 ? `+${deltaSec}` : deltaSec}s`,
    });
    setTimeout(() => setHud(null), 700);
  };

  const cycleResize = () => {
    const order: ResizeMode[] = ["fit", "fill", "zoom111", "stretch"];
    const next = order[(order.indexOf(resizeMode) + 1) % order.length];
    setResizeMode(next);
    const label =
      next === "fit"
        ? "100%"
        : next === "zoom111"
        ? "111%"
        : next === "fill"
        ? "Crop Fill"
        : "Stretch";
    setHud({ type: "resize", value: label });
    setTimeout(() => setHud(null), 900);
  };

  const handleToggleFullscreenOrRotate = async () => {
    const nextLandscape = !isLandscape;
    setIsLandscape(nextLandscape);
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (containerRef.current?.requestFullscreen) {
        await containerRef.current.requestFullscreen();
      }
    } catch {
      // ignore if iframe restricts fullscreen
    }
  };

  const handlePiP = async () => {
    const vid = videoRef.current;
    if (!vid) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (vid.requestPictureInPicture) {
        await vid.requestPictureInPicture();
      } else {
        showToast("Picture-in-Picture is not supported by this browser frame.");
      }
    } catch {
      showToast("Floating window requested.");
    }
  };

  // Safe, predictable touch interaction:
  // By default, single-tap shows/hides controls and double-tap skips -10s/+10s.
  // Swipe brightness/volume/seek only run when user explicitly turns on Touch Swipe Gestures in Settings.
  const gestureRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    startTime: number;
    startVal: number;
    mode: "none" | "brightness" | "volume" | "seek";
    lastTapAt: number;
    lastTapSide: "left" | "right";
  }>({
    active: false,
    startX: 0,
    startY: 0,
    startTime: 0,
    startVal: 0,
    mode: "none",
    lastTapAt: 0,
    lastTapSide: "left",
  });

  const resetGestureState = useCallback(() => {
    const g = gestureRef.current;
    g.active = false;
    g.mode = "none";
    setHud(null);
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    unlockDubAudioNow();
    if (playBlockedNotice && !isPlaying && !videoErrorMsg && !repairingVideo && !isLocked && !drawer) {
      togglePlay();
      return;
    }
    if (isLocked || drawer) return;

    const g = gestureRef.current;
    g.active = true;
    g.startX = e.clientX;
    g.startY = e.clientY;
    g.startTime = videoRef.current?.currentTime || 0;
    g.mode = "none";
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isLocked || drawer || !gesturesEnabled) return;
    const g = gestureRef.current;
    if (!g.active) return;
    if (e.buttons === 0 && e.pointerType === "mouse") return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;

    if (g.mode === "none") {
      if (Math.abs(dx) > 40 || Math.abs(dy) > 40) {
        const rect = e.currentTarget.getBoundingClientRect();
        const relX = (g.startX - rect.left) / rect.width;
        if (Math.abs(dx) > Math.abs(dy)) {
          g.mode = "seek";
        } else if (relX < 0.5) {
          g.mode = "brightness";
          g.startVal = brightness;
        } else {
          g.mode = "volume";
          g.startVal = volume;
        }
      }
    }

    if (g.mode === "brightness") {
      const next = Math.max(0.3, Math.min(1.4, g.startVal - dy / 220));
      setBrightness(next);
      const pct = Math.round(((next - 0.3) / 1.1) * 100);
      setHud({ type: "brightness", value: `${pct}`, numeric: pct });
    } else if (g.mode === "volume") {
      const next = Math.max(0, Math.min(1, g.startVal - dy / 220));
      setVolume(next);
      setMuted(next === 0);
      const pct = Math.round(next * 100);
      setHud({ type: "volume", value: `${pct}`, numeric: pct });
    } else if (g.mode === "seek") {
      const delta = Math.round(dx / 7);
      if (Math.abs(delta) < 1) return;
      const nextTime = Math.max(0, Math.min(duration || 60, g.startTime + delta));
      pendingSwipeSeekRef.current = nextTime;
      setScrubPreviewTime(nextTime);
      setCurrentTime(nextTime);
      setHud({
        type: "seek",
        value: `${formatDuration(nextTime)} [${delta >= 0 ? "+" : "-"}${formatDuration(Math.abs(delta))}]`,
      });
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = gestureRef.current;

    if (isLocked) {
      g.active = false;
      setControlsVisible((v) => !v);
      return;
    }

    if (!g.active) return;
    g.active = false;

    if (quickPanel) {
      setQuickPanel(null);
      g.mode = "none";
      pendingSwipeSeekRef.current = null;
      return;
    }

    if (g.mode !== "none") {
      if (g.mode === "seek" && pendingSwipeSeekRef.current !== null) {
        commitSeek(pendingSwipeSeekRef.current);
        pendingSwipeSeekRef.current = null;
      }
      g.mode = "none";
      setTimeout(() => setHud(null), 400);
      return;
    }

    // Only treat as tap if finger moved <= 18px
    if (Math.hypot(e.clientX - g.startX, e.clientY - g.startY) > 18) {
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    const side: "left" | "right" = relX < 0.5 ? "left" : "right";
    const now = Date.now();
    if (now - g.lastTapAt < 260 && g.lastTapSide === side && (relX < 0.35 || relX > 0.65)) {
      seekBy(side === "left" ? -10 : 10);
      g.lastTapAt = 0;
    } else {
      g.lastTapAt = now;
      g.lastTapSide = side;
      setControlsVisible((v) => !v);
    }
  };

  const handleVideoEnded = () => {
    stopAllDubSources();
    if (loopMode === "repeat_one") {
      if (videoRef.current) {
        videoRef.current.currentTime = 0;
        videoRef.current.play().catch(() => undefined);
      }
      playedSegmentIdsRef.current.clear();
      return;
    }
    if (loopMode === "single" || playlist.length <= 1) {
      setIsPlaying(false);
      return;
    }
    const idx = playlist.findIndex((v) => v.id === video.id);
    if (loopMode === "shuffle") {
      const other = playlist.filter((v) => v.id !== video.id);
      const next = other[Math.floor(Math.random() * other.length)];
      if (next) onSelectVideo(next);
      return;
    }
    const nextIdx = (idx + 1) % playlist.length;
    onSelectVideo(playlist[nextIdx]);
  };

  const handleSaveCut = async () => {
    if (cutEnd <= cutStart + 0.5) {
      showToast("End time must be at least 0.5s after start time.");
      return;
    }
    setCutting(true);
    try {
      onTriggerCutAd();
      await onSaveTrimmedClip(video, cutStart, cutEnd);
      setDrawer(null);
      showToast("Trimmed clip saved inside Dubox Vault!");
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : "Could not trim video.");
    } finally {
      setCutting(false);
    }
  };

  // Ad visibility rule: Respect Admin Config!
  // If video is NOT dubbed, respect originalMinimalAds; if dubbed, respect inPlayerBanner
  const showCornerAd =
    adminConfig.adsEnabled &&
    !bannerDismissed &&
    adminConfig.adPlacements.inPlayerBanner.enabled;

  const videoTransformClass =
    resizeMode === "fill"
      ? "object-cover w-full h-full"
      : resizeMode === "stretch"
      ? "object-fill w-full h-full"
      : resizeMode === "zoom111"
      ? "object-contain w-full h-full scale-[1.11]"
      : "object-contain w-full h-full";

  return (
    <div
      ref={containerRef}
      className={`fixed inset-0 z-50 bg-black flex flex-col select-none overflow-hidden ${
        isLandscape ? "sm:p-0" : ""
      }`}
    >
      {/* Video Surface */}
      <div
        className="relative flex-1 flex items-center justify-center bg-black overflow-hidden touch-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={resetGestureState}
      >
        <audio
          ref={dubAudioElRef}
          playsInline
          preload="auto"
          className="sr-only"
          onEnded={() => {
            fallbackActiveSegRef.current = null;
          }}
        />
        <audio
          ref={bgAudioElRef}
          playsInline
          preload="auto"
          className="sr-only"
          onLoadedMetadata={(e) => {
            bgAudioFailedRef.current = false;
            const bgEl = e.currentTarget;
            const target = pendingBgSeekRef.current ?? videoRef.current?.currentTime;
            if (target !== undefined && Number.isFinite(target) && target > 0.2) {
              try {
                lastBgSeekAtRef.current = Date.now();
                bgEl.currentTime = target;
              } catch {
                // ignore
              }
            }
            pendingBgSeekRef.current = null;
          }}
          onError={() => {
            if (activeTrack?.bgAudioBase64 && bgAudioUrlRef.current) {
              bgAudioFailedRef.current = true;
            }
          }}
        />
        <video
          key={videoUrl}
          ref={videoRef}
          src={videoUrl}
          autoPlay
          playsInline
          muted={muted || Boolean(activeTrack?.bgAudioBase64)}
          onLoadedMetadata={(e) => {
            const vid = e.currentTarget;
            const d = vid.duration;
            if (Number.isFinite(d)) {
              setDuration(d);
              setCutEnd(Math.min(15, d));
            }
            const muteVideoForCleanBg = Boolean(activeTrack?.bgAudioBase64);
            vid.muted = muted || muteVideoForCleanBg;
            vid.volume =
              muted || muteVideoForCleanBg ? 0 : activeTrack ? volume * 0.01 : volume;
          }}
          onLoadedData={(e) => {
            const vid = e.currentTarget;
            if (
              vid.videoWidth === 0 &&
              vid.readyState >= 2 &&
              /\.(mp3|wav|m4a|ogg|flac|aac|wma)$/i.test(video.fileName) &&
              !autoRepairedVideoIdsRef.current.has(video.id)
            ) {
              triggerAutoUniversalConvert("full");
            }
          }}
          onCanPlay={(e) => {
            const vid = e.currentTarget;
            setIsBuffering(false);
            const muteVideoForCleanBg = Boolean(activeTrack?.bgAudioBase64);
            vid.muted = muted || muteVideoForCleanBg;
            vid.volume =
              muted || muteVideoForCleanBg ? 0 : activeTrack ? volume * 0.01 : volume;
            const d = vid.duration || duration;
            if (
              vid.currentTime < 0.5 &&
              d > 120 &&
              video.lastPositionSec > 5 &&
              video.lastPositionSec < d - 5
            ) {
              try {
                vid.currentTime = video.lastPositionSec;
              } catch {
                // ignore seek on initial frame
              }
            }
            if (vid.paused && !repairingVideo && !repairPromiseRef.current) {
              vid
                .play()
                .then(() => {
                  setIsPlaying(true);
                  setPlayBlockedNotice(false);
                  setVideoErrorMsg(null);
                  if (activeTrack && audioCtxRef.current?.state === "suspended" && !muted) {
                    setAudioBlockedNotice(true);
                  }
                })
                .catch(() => {
                  setIsPlaying(false);
                  setPlayBlockedNotice(true);
                  setControlsVisible(true);
                });
            } else if (activeTrack && audioCtxRef.current?.state === "suspended" && !muted) {
              setAudioBlockedNotice(true);
            }
          }}
          onCanPlayThrough={() => {
            setIsBuffering(false);
          }}
          onWaiting={() => {
            setIsBuffering(true);
            if (bgAudioElRef.current && !bgAudioElRef.current.paused) {
              bgAudioElRef.current.pause();
            }
          }}
          onStalled={() => {
            setIsBuffering(true);
          }}
          onTimeUpdate={(e) => {
            const vid = e.currentTarget;
            const t = vid.currentTime;
            if (Math.abs(t - stallWatchRef.current.lastTime) > 0.04) {
              stallWatchRef.current.lastTime = t;
              stallWatchRef.current.lastAdvanceMs = Date.now();
              setIsBuffering(false);
            }
            const nowMs = Date.now();
            if (!isScrubbingRef.current && nowMs - lastUiTimeRef.current >= 220) {
              lastUiTimeRef.current = nowMs;
              setCurrentTime(t);
            }
            if (Math.abs(t - lastSavedPosRef.current) >= 6) {
              lastSavedPosRef.current = t;
              onUpdatePosition(video.id, t);
            }
            if (abRepeat.a !== null && abRepeat.b !== null && t >= abRepeat.b) {
              vid.currentTime = abRepeat.a;
              playedSegmentIdsRef.current.clear();
              stopAllDubSources();
            }
          }}
          onPlay={(e) => {
            const vid = e.currentTarget;
            if (!activeTrack) {
              vid.muted = muted;
              vid.volume = muted ? 0 : volume;
            }
            setIsPlaying(true);
            setPlayBlockedNotice(false);
            setVideoErrorMsg(null);
          }}
          onPlaying={(e) => {
            const vid = e.currentTarget;
            setIsBuffering(false);
            stallWatchRef.current.lastTime = vid.currentTime;
            stallWatchRef.current.lastAdvanceMs = Date.now();
            if (!activeTrack) {
              vid.muted = muted;
              vid.volume = muted ? 0 : volume;
            }
            setIsPlaying(true);
            setPlayBlockedNotice(false);
            setVideoErrorMsg(null);
          }}
          onPause={() => {
            setIsPlaying(false);
            setIsBuffering(false);
            stopAllDubSources();
            dubAudioElRef.current?.pause();
            bgAudioElRef.current?.pause();
          }}
          onSeeking={() => {
            seekingSinceRef.current = Date.now();
            setIsBuffering(true);
            if (bgAudioElRef.current && !bgAudioElRef.current.paused) {
              bgAudioElRef.current.pause();
            }
          }}
          onSeeked={(e) => {
            const seekPos = e.currentTarget.currentTime;
            seekingSinceRef.current = 0;
            setIsBuffering(false);
            lastTimeRef.current = seekPos;
            stallWatchRef.current.lastTime = seekPos;
            stallWatchRef.current.lastAdvanceMs = Date.now();
            playedSegmentIdsRef.current.clear();
            stopAllDubSources();
            stopBgWebAudio();
            if (dubAudioElRef.current) dubAudioElRef.current.pause();
            if (decoderWakeRef.current) decoderWakeRef.current();
            if (bgAudioElRef.current && !bgAudioFailedRef.current) {
              if (bgAudioElRef.current.readyState >= 1) {
                try {
                  lastBgSeekAtRef.current = Date.now();
                  bgAudioElRef.current.currentTime = seekPos;
                } catch {
                  // ignore
                }
              } else {
                pendingBgSeekRef.current = seekPos;
              }
            }
          }}
          onError={(e) => {
            const err = e.currentTarget.error;
            setIsBuffering(false);
            // Ignore harmless abort errors when closing/switching videos or restarting after repair
            if (err?.code === 1 || repairPromiseRef.current) return;
            // Never auto-upload/convert phone gallery videos over the internet ("Turbo Boost MP4").
            const isNativeGalleryVideo =
              video.id.startsWith("natvid_") || Boolean(video.nativeStreamUrl);
            if (isNativeGalleryVideo) {
              setVideoErrorMsg(
                "یہ ویڈیو اس پلیئر کے اندر لوڈ نہیں ہو سکی۔ 'موبائل پلیئر میں چلائیں' یا 'دوبارہ چلائیں' دبائیں۔"
              );
              return;
            }
            // Automatically convert unsupported web-imported codec into universal MP4!
            triggerAutoUniversalConvert("full");
          }}
          onEnded={handleVideoEnded}
          style={
            brightness !== 1 || hdrEnabled || nightMode
              ? {
                  filter: `${brightness !== 1 ? `brightness(${brightness})` : ""} ${
                    hdrEnabled ? "contrast(1.16) saturate(1.22)" : ""
                  } ${nightMode ? "sepia(0.28) brightness(0.85)" : ""}`.trim(),
                }
              : undefined
          }
          className={`${videoTransformClass} ${mirrorMode ? "scale-x-[-1]" : ""} ${
            vrMode ? "rounded-[48px] scale-110" : ""
          }`}
        />

        {/* Subtle Buffering Spinner on Large 1-2 GB Keyframe Jumps */}
        {isBuffering && !repairingVideo && !videoErrorMsg && (
          <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
            <div className="w-11 h-11 rounded-full bg-black/65 border border-white/15 flex items-center justify-center">
              <div className="w-6 h-6 rounded-full border-2 border-[#00D26A] border-t-transparent animate-spin" />
            </div>
          </div>
        )}

        {/* Automatic Universal Video Compatibility / Resolution Converter Loader */}
        {repairingVideo && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute inset-0 z-40 flex items-center justify-center bg-black/90 p-6"
          >
            <div className="w-full max-w-sm rounded-2xl bg-[#141821] border border-[#00D26A]/40 p-5 text-center space-y-3">
              <div className="w-10 h-10 mx-auto rounded-full border-2 border-[#00D26A] border-t-transparent animate-spin" />
              <p className="text-sm font-semibold text-white rtl-urdu">
                {activeConvertJob && activeConvertJob.targetResolution !== "original"
                  ? `ویڈیو کو ${activeConvertJob.targetResolution.toUpperCase()} کوالٹی میں تبدیل کیا جا رہا ہے...`
                  : "ویڈیو کو ہر فارمیٹ کے مطابق چلانے کے لیے تیار کیا جا رہا ہے..."}
              </p>
              {activeConvertJob && (
                <div className="space-y-1.5 text-left">
                  <div className="flex items-center justify-between text-[11px] font-mono-tabular text-[#00D26A]">
                    <span className="truncate max-w-[230px] text-slate-300 font-sans">
                      {activeConvertJob.detail}
                    </span>
                    <span className="font-bold shrink-0">{activeConvertJob.percent}%</span>
                  </div>
                  <div className="h-2 rounded-full bg-white/10 overflow-hidden">
                    <div
                      className="h-full bg-[#00D26A] transition-all duration-300"
                      style={{ width: `${Math.max(4, activeConvertJob.percent)}%` }}
                    />
                  </div>
                </div>
              )}
              <button
                onClick={onClose}
                className="px-4 py-1.5 rounded-lg bg-white/10 text-xs text-slate-300 cursor-pointer"
              >
                واپس جائیں (Back)
              </button>
            </div>
          </div>
        )}

        {/* Video decode/codec error banner */}
        {videoErrorMsg && !repairingVideo && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute inset-0 z-40 flex items-center justify-center bg-black/85 p-6"
          >
            <div className="max-w-sm rounded-2xl bg-[#141821] border border-red-500/40 p-5 text-center space-y-3">
              <AlertTriangle className="w-8 h-8 text-red-400 mx-auto" />
              <p className="text-sm text-white rtl-urdu leading-relaxed">{videoErrorMsg}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  onClick={() => {
                    autoRepairedVideoIdsRef.current.delete(video.id);
                    setVideoErrorMsg(null);
                    videoRef.current?.load();
                    videoRef.current?.play().catch(() => undefined);
                  }}
                  className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-white font-semibold text-xs cursor-pointer"
                >
                  دوبارہ چلائیں (Retry)
                </button>
                {isNativeAndroidApk() && (video.id.startsWith("natvid_") || video.nativeOriginalPath) && (
                  <button
                    onClick={() => {
                      const bridge = getAndroidBridge();
                      bridge?.playNativeVideo?.(
                        extractNativeMediaStoreId(video.id),
                        video.nativeOriginalPath || "",
                        video.mimeType || "video/*"
                      );
                    }}
                    className="px-4 py-2 rounded-xl bg-[#00D26A] text-[#07140D] font-bold text-xs cursor-pointer"
                  >
                    موبائل پلیئر میں چلائیں
                  </button>
                )}
                <button
                  onClick={() => {
                    if (repairPromiseRef.current) return;
                    setRepairingVideo(true);
                    setVideoErrorMsg(null);
                    const p = onRepairVideo(video, "full")
                      .then(() => {
                        setRepairingVideo(false);
                        setVideoErrorMsg(null);
                      })
                      .catch((e) => {
                        setRepairingVideo(false);
                        setVideoErrorMsg(
                          e instanceof Error ? e.message : "Could not convert video."
                        );
                      })
                      .finally(() => {
                        repairPromiseRef.current = null;
                      });
                    repairPromiseRef.current = p;
                  }}
                  className="px-4 py-2 rounded-xl bg-[#00D26A]/20 border border-[#00D26A]/50 text-[#00D26A] font-semibold text-xs cursor-pointer"
                >
                  MP4 میں تبدیل کر کے چلائیں
                </button>
                <button
                  onClick={onClose}
                  className="px-4 py-2 rounded-xl bg-[#00D26A] text-[#07140D] font-bold text-xs cursor-pointer"
                >
                  واپس جائیں (Back)
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Clear MX Player / PLAYit Center Transport Controls */}
        {(controlsVisible || !isPlaying) && !isLocked && !videoErrorMsg && !repairingVideo && !drawer && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none"
          >
            <div className="pointer-events-auto flex items-center gap-6">
              <button
                onClick={() => seekBy(-10)}
                aria-label="Rewind 10 seconds"
                className="w-12 h-12 rounded-full bg-black/60 backdrop-blur-sm border border-white/15 text-white flex items-center justify-center hover:bg-black/80 cursor-pointer"
              >
                <RotateCcw className="w-5 h-5" />
              </button>
              <button
                onClick={togglePlay}
                aria-label={isPlaying ? "Pause" : "Play"}
                className="w-16 h-16 rounded-full bg-[#00D26A] text-[#07140D] shadow-2xl flex items-center justify-center hover:brightness-110 cursor-pointer"
              >
                {isPlaying ? (
                  <Pause className="w-8 h-8 fill-current" />
                ) : (
                  <Play className="w-8 h-8 fill-current ml-1" />
                )}
              </button>
              <button
                onClick={() => seekBy(10)}
                aria-label="Forward 10 seconds"
                className="w-12 h-12 rounded-full bg-black/60 backdrop-blur-sm border border-white/15 text-white flex items-center justify-center hover:bg-black/80 cursor-pointer"
              >
                <RotateCw className="w-5 h-5" />
              </button>
            </div>
          </div>
        )}

        {playBlockedNotice && !isPlaying && !videoErrorMsg && !repairingVideo && (
          <div className="absolute top-20 left-1/2 -translate-x-1/2 z-30 pointer-events-none">
            <span className="px-3.5 py-1.5 rounded-full bg-black/80 border border-[#00D26A]/40 text-xs text-white rtl-urdu">
              ویڈیو اور آواز چلانے کے لیے ▶ بٹن دبائیں
            </span>
          </div>
        )}

        {/* 1-tap audio unlock if mobile browser blocked dubbed Web Audio / fallback autoplay */}
        {audioBlockedNotice && activeTrack && isPlaying && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            className="absolute top-20 left-1/2 -translate-x-1/2 z-40"
          >
            <button
              onClick={() => {
                unlockDubAudioNow();
                setAudioBlockedNotice(false);
              }}
              className="px-4 py-2 rounded-xl bg-[#00D26A] text-[#07140D] font-bold text-xs shadow-lg flex items-center gap-2 cursor-pointer"
            >
              <Volume2 className="w-4 h-4" />
              <span>ڈبنگ آواز آن کریں (Tap for Voice)</span>
            </button>
          </div>
        )}

        {/* In-Player Corner Banner Ad */}
        <div
          className="absolute top-3 right-3 z-30"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <PlayerCornerBannerAd
            visible={showCornerAd}
            isOffline={Boolean(activeTrack)}
            adminConfig={adminConfig}
            onDismiss={() => setBannerDismissed(true)}
          />
        </div>

        {/* Synchronized Multi-Speaker Subtitles (CC) */}
        {ccEnabled && activeSubtitle && (
          <div
            className={`absolute left-1/2 -translate-x-1/2 z-20 px-4 max-w-2xl text-center pointer-events-none transition-all ${
              controlsVisible ? "bottom-28" : "bottom-10"
            }`}
          >
            <div className="inline-block rounded-xl bg-black/80 backdrop-blur-sm px-4 py-2 border border-white/10">
              {activeSubtitle.spk && (
                <p className="text-[11px] font-semibold text-[#00D26A] mb-0.5">
                  {activeSubtitle.spk.characterLabel} ({activeSubtitle.spk.roleType})
                </p>
              )}
              <p className="text-sm sm:text-base font-medium text-white leading-snug">
                {activeSubtitle.seg.translatedText}
              </p>
            </div>
          </div>
        )}

        {/* Gesture & Resize HUD Overlays */}
        {hud && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-30">
            {hud.type === "brightness" && (
              <div className="flex flex-col items-center gap-2 bg-black/70 backdrop-blur-md px-4 py-4 rounded-2xl border border-white/10">
                <Sun className="w-6 h-6 text-white" />
                <div className="w-1.5 h-24 rounded-full bg-white/20 overflow-hidden flex items-end">
                  <div
                    className="w-full bg-[#00D26A] rounded-full"
                    style={{ height: `${hud.numeric ?? 50}%` }}
                  />
                </div>
                <span className="font-mono-tabular text-sm font-semibold text-white">
                  {hud.value}%
                </span>
              </div>
            )}
            {hud.type === "volume" && (
              <div className="flex flex-col items-center gap-2 bg-black/70 backdrop-blur-md px-4 py-4 rounded-2xl border border-white/10">
                <Volume2 className="w-6 h-6 text-white" />
                <div className="w-1.5 h-24 rounded-full bg-white/20 overflow-hidden flex items-end">
                  <div
                    className="w-full bg-[#00D26A] rounded-full"
                    style={{ height: `${hud.numeric ?? 50}%` }}
                  />
                </div>
                <span className="font-mono-tabular text-sm font-semibold text-white">
                  {hud.value}%
                </span>
              </div>
            )}
            {hud.type === "seek" && (
              <div className="px-5 py-3 rounded-xl bg-black/75 backdrop-blur-md font-mono-tabular text-lg font-semibold text-white">
                {hud.value}
              </div>
            )}
            {hud.type === "skip" && (
              <div className="px-5 py-3 rounded-full bg-black/70 backdrop-blur-md font-mono-tabular text-base font-semibold text-white">
                {hud.value}
              </div>
            )}
            {hud.type === "speed" && (
              <div className="px-4 py-2 rounded-full bg-black/75 backdrop-blur-md font-mono-tabular text-sm font-bold text-[#00D26A] border border-[#00D26A]/40">
                {hud.value}
              </div>
            )}
            {hud.type === "resize" && (
              <div className="px-4 py-2 rounded-lg border border-[#00D26A] bg-black/65 font-mono-tabular text-base font-semibold text-white">
                Resizing · {hud.value}
              </div>
            )}
          </div>
        )}

        {/* Toast feedback */}
        {toastMsg && (
          <div className="absolute top-16 left-1/2 -translate-x-1/2 z-40 px-4 py-2 rounded-xl bg-[#141821]/95 border border-white/15 text-xs font-medium text-white shadow-xl">
            {toastMsg}
          </div>
        )}

        {/* Screen Lock Floating Unlock Button */}
        {isLocked && controlsVisible && (
          <div
            className="absolute left-4 top-1/2 -translate-y-1/2 z-40"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              onClick={() => setIsLocked(false)}
              className="w-12 h-12 rounded-xl bg-black/80 border border-[#00D26A] text-[#00D26A] flex items-center justify-center shadow-lg cursor-pointer"
              title="Unlock player controls"
            >
              <Unlock className="w-5 h-5" />
            </button>
          </div>
        )}

        {/* Controls Overlay (Unlocked) */}
        {!isLocked && controlsVisible && (
          <>
            {/* Top Bar */}
            <div
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              className="absolute top-0 left-0 right-0 z-20 bg-gradient-to-b from-black/85 via-black/45 to-transparent px-4 pt-3 pb-8 flex items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2 min-w-0">
                <button
                  onClick={onClose}
                  aria-label="Back to library"
                  className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-white hover:bg-white/10 cursor-pointer"
                >
                  <ArrowLeft className="w-5 h-5" />
                </button>
                <div className="min-w-0">
                  <p className="text-sm sm:text-base font-medium text-white truncate">
                    {video.fileName}
                  </p>
                  <p className="text-[11px] text-slate-300 truncate">
                    {activeTrack
                      ? `Dubbed: ${activeTrack.languageName} (${activeTrack.speakers.length} voices · Vault Protected)`
                      : `Original Audio · ${hwDecoder ? "HW Decoder" : "SW Decoder"}`}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  onClick={() => setDrawer("quality")}
                  title="Change video quality (480p / 720p / 1080p / 2K / 4K)"
                  className="px-2.5 py-1.5 rounded-lg text-xs font-bold border border-[#00D26A]/60 text-[#00D26A] bg-[#00D26A]/10 hover:bg-[#00D26A]/20 cursor-pointer font-mono-tabular"
                >
                  {video.resolutionLabel || "HD"}
                </button>
                <button
                  onClick={() => {
                    setHdrEnabled((v) => !v);
                    showToast(!hdrEnabled ? "HDR visual boost ON" : "HDR OFF");
                  }}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border cursor-pointer ${
                    hdrEnabled
                      ? "border-[#00D26A] text-[#00D26A] bg-[#00D26A]/10"
                      : "border-white/30 text-white/90"
                  }`}
                >
                  HDR
                </button>
                <button
                  onClick={() => setCcEnabled((v) => !v)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border cursor-pointer ${
                    ccEnabled
                      ? "border-[#00D26A] text-[#00D26A] bg-[#00D26A]/10"
                      : "border-white/30 text-white/90"
                  }`}
                >
                  CC
                </button>
                <button
                  onClick={() => setDrawer("audio")}
                  title="Audio Track / Language"
                  className={`min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl cursor-pointer ${
                    activeTrack ? "text-[#00D26A]" : "text-white hover:bg-white/10"
                  }`}
                >
                  <Headphones className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setDrawer("playlist")}
                  title="Playlist"
                  className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-white hover:bg-white/10 cursor-pointer"
                >
                  <ListVideo className="w-5 h-5" />
                </button>
                <button
                  onClick={() => setDrawer("more")}
                  title="More player settings"
                  className="min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-white hover:bg-white/10 cursor-pointer"
                >
                  <MoreVertical className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Left Floating Buttons (Volume Slider, Brightness Slider, Lock) */}
            <div
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              className="absolute left-3 top-1/2 -translate-y-1/2 z-30 flex items-center gap-2"
            >
              <div className="flex flex-col gap-2.5">
                <button
                  onClick={() =>
                    setQuickPanel((p) => (p === "volume" ? null : "volume"))
                  }
                  aria-label="Volume control"
                  className={`w-11 h-11 rounded-xl backdrop-blur-sm border flex items-center justify-center cursor-pointer ${
                    quickPanel === "volume"
                      ? "bg-[#00D26A] text-[#07140D] border-[#00D26A]"
                      : "bg-black/65 border-white/15 text-white hover:bg-black/80"
                  }`}
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="w-5 h-5 text-red-400" />
                  ) : (
                    <Volume2 className="w-5 h-5" />
                  )}
                </button>
                <button
                  onClick={() =>
                    setQuickPanel((p) => (p === "brightness" ? null : "brightness"))
                  }
                  aria-label="Brightness control"
                  className={`w-11 h-11 rounded-xl backdrop-blur-sm border flex items-center justify-center cursor-pointer ${
                    quickPanel === "brightness"
                      ? "bg-[#00D26A] text-[#07140D] border-[#00D26A]"
                      : "bg-black/65 border-white/15 text-white hover:bg-black/80"
                  }`}
                >
                  <Sun className="w-5 h-5" />
                </button>
                <button
                  onClick={() => {
                    setQuickPanel(null);
                    setIsLocked(true);
                  }}
                  aria-label="Lock screen"
                  className="w-11 h-11 rounded-xl bg-black/65 backdrop-blur-sm border border-white/15 text-white flex items-center justify-center hover:bg-black/80 cursor-pointer"
                >
                  <Lock className="w-5 h-5" />
                </button>
              </div>

              {quickPanel === "volume" && (
                <div className="rounded-2xl bg-[#141821]/95 backdrop-blur-md border border-white/15 p-3 w-48 space-y-2 shadow-2xl">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-white font-semibold">Volume (آواز)</span>
                    <span className="font-mono-tabular text-[#00D26A]">
                      {muted ? "Muted" : `${Math.round(volume * 100)}%`}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.02}
                    value={muted ? 0 : volume}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      setVolume(next);
                      setMuted(next === 0);
                      if (videoRef.current && !activeTrack?.bgAudioBase64) {
                        videoRef.current.muted = next === 0;
                      }
                    }}
                    className="w-full accent-[#00D26A] cursor-pointer"
                  />
                  <button
                    onClick={() => setMuted((m) => !m)}
                    className="w-full py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-white cursor-pointer"
                  >
                    {muted ? "Unmute Audio (آواز کھولیں)" : "Mute Audio (آواز بند کریں)"}
                  </button>
                </div>
              )}

              {quickPanel === "brightness" && (
                <div className="rounded-2xl bg-[#141821]/95 backdrop-blur-md border border-white/15 p-3 w-48 space-y-2 shadow-2xl">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-white font-semibold">Brightness (روشنی)</span>
                    <span className="font-mono-tabular text-[#00D26A]">
                      {Math.round(((brightness - 0.3) / 1.1) * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.3}
                    max={1.4}
                    step={0.02}
                    value={brightness}
                    onChange={(e) => setBrightness(Number(e.target.value))}
                    className="w-full accent-[#00D26A] cursor-pointer"
                  />
                  <button
                    onClick={() => setBrightness(1)}
                    className="w-full py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-medium text-white cursor-pointer"
                  >
                    Reset 100%
                  </button>
                </div>
              )}
            </div>

            {/* Right Floating Buttons (Cut, PiP) */}
            <div
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              className="absolute right-3 top-1/2 -translate-y-1/2 z-30 flex flex-col gap-3"
            >
              <button
                onClick={() => {
                  setQuickPanel(null);
                  setDrawer("cut");
                }}
                aria-label="Cut video"
                className="w-11 h-11 rounded-xl bg-black/65 backdrop-blur-sm border border-white/15 text-white flex items-center justify-center hover:bg-black/80 cursor-pointer"
              >
                <Scissors className="w-5 h-5" />
              </button>
              <button
                onClick={handlePiP}
                aria-label="Floating window"
                className="w-11 h-11 rounded-xl bg-black/65 backdrop-blur-sm border border-white/15 text-white flex items-center justify-center hover:bg-black/80 cursor-pointer"
              >
                <PictureInPicture2 className="w-5 h-5" />
              </button>
            </div>

            {/* Bottom Controls */}
            <div
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              className="absolute bottom-0 left-0 right-0 z-20 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-4 pt-8 pb-4 space-y-3"
            >
              {/* Timeline Scrub */}
              <div className="flex items-center gap-3">
                <span className="font-mono-tabular text-xs text-white w-14 text-right">
                  {formatDuration(scrubPreviewTime ?? currentTime)}
                </span>
                <input
                  type="range"
                  min={0}
                  max={duration || 1}
                  step={0.1}
                  value={scrubPreviewTime ?? currentTime}
                  onPointerDown={() => {
                    isScrubbingRef.current = true;
                  }}
                  onTouchStart={() => {
                    isScrubbingRef.current = true;
                  }}
                  onPointerUp={() => {
                    isScrubbingRef.current = false;
                    if (scrubTimeRef.current !== null) {
                      commitSeek(scrubTimeRef.current);
                    }
                  }}
                  onTouchEnd={() => {
                    isScrubbingRef.current = false;
                    if (scrubTimeRef.current !== null) {
                      commitSeek(scrubTimeRef.current);
                    }
                  }}
                  onPointerCancel={() => {
                    isScrubbingRef.current = false;
                    if (scrubTimeRef.current !== null) {
                      commitSeek(scrubTimeRef.current);
                    }
                  }}
                  onChange={(e) => {
                    const t = Number(e.target.value);
                    scrubTimeRef.current = t;
                    setScrubPreviewTime(t);
                    setCurrentTime(t);
                    if (!isScrubbingRef.current) {
                      commitSeek(t);
                    }
                  }}
                  className="flex-1 accent-[#00D26A] h-1.5 cursor-pointer"
                />
                <span className="font-mono-tabular text-xs text-slate-300 w-14">
                  {formatDuration(duration)}
                </span>
              </div>

              {/* Action Row */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    onClick={togglePlay}
                    aria-label={isPlaying ? "Pause" : "Play"}
                    className="w-11 h-11 rounded-full border-2 border-white text-white flex items-center justify-center hover:bg-white/15 cursor-pointer"
                  >
                    {isPlaying ? (
                      <Pause className="w-5 h-5 fill-current" />
                    ) : (
                      <Play className="w-5 h-5 fill-current ml-0.5" />
                    )}
                  </button>
                  <button
                    onClick={() => {
                      const idx = playlist.findIndex((v) => v.id === video.id);
                      const prev = playlist[(idx - 1 + playlist.length) % playlist.length];
                      if (prev && playlist.length > 1) onSelectVideo(prev);
                      else seekBy(-10);
                    }}
                    className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white hover:bg-white/10 rounded-xl cursor-pointer"
                    title="Previous / -10s"
                  >
                    <SkipBack className="w-5 h-5 fill-current" />
                  </button>
                  <button
                    onClick={() => {
                      const idx = playlist.findIndex((v) => v.id === video.id);
                      const next = playlist[(idx + 1) % playlist.length];
                      if (next && playlist.length > 1) onSelectVideo(next);
                      else seekBy(10);
                    }}
                    className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white hover:bg-white/10 rounded-xl cursor-pointer"
                    title="Next / +10s"
                  >
                    <SkipForward className="w-5 h-5 fill-current" />
                  </button>

                  {activeTrack && (
                    <button
                      onClick={() => setDrawer("voice_focus")}
                      title="Character Voice Focus & Lock Studio"
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#00D26A]/20 border border-[#00D26A]/45 text-xs font-semibold text-[#00D26A] cursor-pointer"
                    >
                      <UserCheck className="w-3.5 h-3.5" />
                      <span>Voice Focus</span>
                    </button>
                  )}

                  {dubbedTracks.length > 0 && (
                    <button
                      onClick={() => setDrawer("audio")}
                      className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/10 border border-white/15 text-xs font-semibold text-white cursor-pointer"
                    >
                      <Headphones className="w-3.5 h-3.5 text-[#00D26A]" />
                      <span>
                        {activeTrack ? activeTrack.languageName : "Original"}
                      </span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setDrawer("speed")}
                    className="px-3 py-2 rounded-xl text-xs font-semibold text-white hover:bg-white/10 font-mono-tabular cursor-pointer"
                  >
                    {playbackRate === 1 ? "Speed" : `${playbackRate.toFixed(2)}X`}
                  </button>
                  <button
                    onClick={cycleResize}
                    title="Resize / Aspect Ratio"
                    className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white hover:bg-white/10 rounded-xl cursor-pointer"
                  >
                    <Maximize className="w-4 h-4" />
                  </button>
                  <button
                    onClick={handleToggleFullscreenOrRotate}
                    title="Fullscreen / Orientation"
                    className="min-w-[40px] min-h-[40px] flex items-center justify-center text-white hover:bg-white/10 rounded-xl cursor-pointer"
                  >
                    {isLandscape ? (
                      <Minimize className="w-4 h-4" />
                    ) : (
                      <RotateCw className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* Speed Ruler Overlay (Screenshot 6) */}
        {drawer === "speed" && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute inset-0 z-40 flex items-center justify-center bg-black/50"
            onClick={() => setDrawer(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-[90%] max-w-md rounded-2xl bg-[#1C2029]/95 backdrop-blur-md border border-white/10 p-5 space-y-4"
            >
              <div className="flex items-center justify-between">
                <button
                  onClick={() => setPlaybackRate((r) => Math.max(0.5, Number((r - 0.25).toFixed(2))))}
                  className="w-9 h-9 rounded-full bg-white/10 text-white text-lg font-bold cursor-pointer"
                >
                  −
                </button>
                <div className="flex items-center gap-2">
                  <span className="font-mono-tabular text-2xl font-bold text-[#00D26A]">
                    {playbackRate.toFixed(2)} X
                  </span>
                  <button
                    onClick={() => setPlaybackRate(1)}
                    title="Reset 1.00x"
                    className="p-1.5 rounded-full bg-white/10 text-slate-300 hover:text-white cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                </div>
                <button
                  onClick={() => setPlaybackRate((r) => Math.min(3.5, Number((r + 0.25).toFixed(2))))}
                  className="w-9 h-9 rounded-full bg-white/10 text-white text-lg font-bold cursor-pointer"
                >
                  +
                </button>
              </div>
              <input
                type="range"
                min={0.5}
                max={3.5}
                step={0.05}
                value={playbackRate}
                onChange={(e) => setPlaybackRate(Number(e.target.value))}
                className="w-full accent-[#00D26A] cursor-pointer"
              />
              <div className="flex justify-between text-xs font-mono-tabular text-slate-400">
                <span>0.5X</span>
                <span>1.0X</span>
                <span>2.0X</span>
                <span>3.0X</span>
              </div>
            </div>
          </div>
        )}

        {/* Right Side Drawers (Audio Track / More / EQ / Cut / Playlist / Info / Timer) */}
        {drawer && drawer !== "speed" && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="absolute inset-0 z-40 flex justify-end bg-black/50"
            onClick={() => setDrawer(null)}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm h-full bg-[#12161F]/95 backdrop-blur-xl border-l border-white/10 overflow-y-auto p-5 space-y-5"
            >
              {/* Audio Track Drawer (Screenshot 17) */}
              {drawer === "audio" && (
                <>
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-white flex items-center gap-2">
                      <Headphones className="w-4 h-4 text-[#00D26A]" />
                      <span>Audio track</span>
                    </h3>
                    <button
                      onClick={() => setDrawer(null)}
                      className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  <div className="space-y-2">
                    <button
                      onClick={() => {
                        setMuted(true);
                        setActiveTrackId(null);
                      }}
                      className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-white/5 text-left cursor-pointer"
                    >
                      <span
                        className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                          muted ? "border-[#00D26A]" : "border-slate-500"
                        }`}
                      >
                        {muted && <span className="w-2 h-2 rounded-full bg-[#00D26A]" />}
                      </span>
                      <span className="text-sm text-slate-200">None (Muted)</span>
                    </button>

                    <button
                      onClick={() => {
                        setMuted(false);
                        setActiveTrackId(null);
                        if (videoRef.current) {
                          videoRef.current.muted = false;
                          videoRef.current.volume = volume;
                        }
                      }}
                      className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-white/5 text-left cursor-pointer"
                    >
                      <span
                        className={`w-4 h-4 rounded-full border-2 flex items-center justify-center ${
                          !muted && !activeTrackId ? "border-[#00D26A]" : "border-slate-500"
                        }`}
                      >
                        {!muted && !activeTrackId && (
                          <span className="w-2 h-2 rounded-full bg-[#00D26A]" />
                        )}
                      </span>
                      <div>
                        <p className="text-sm font-medium text-white">
                          Dubox-Original
                        </p>
                        <p className="text-xs text-slate-400">Source video track</p>
                      </div>
                    </button>

                    {dubbedTracks.map((track) => (
                      <button
                        key={track.id}
                        onClick={() => {
                          unlockDubAudioNow();
                          setMuted(false);
                          setActiveTrackId(track.id);
                          playedSegmentIdsRef.current.clear();
                        }}
                        className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-white/5 text-left cursor-pointer"
                      >
                        <span
                          className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
                            !muted && activeTrackId === track.id
                              ? "border-[#00D26A]"
                              : "border-slate-500"
                          }`}
                        >
                          {!muted && activeTrackId === track.id && (
                            <span className="w-2 h-2 rounded-full bg-[#00D26A]" />
                          )}
                        </span>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-white truncate">
                            Dubox-{track.languageName} ({track.nativeName})
                          </p>
                          <p className="text-xs text-slate-400 truncate">
                            {track.speakers.length} character voices · Ambience preserved
                          </p>
                        </div>
                      </button>
                    ))}
                  </div>

                  {activeTrack && (
                    <div className="pt-3 border-t border-white/10 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="text-sm text-slate-300">Sync adjust</span>
                        <div className="flex items-center gap-2">
                          <button
                            onClick={() =>
                              setSyncOffsetMap((m) => ({
                                ...m,
                                [activeTrack.id]: Number((currentSyncOffset - 0.1).toFixed(1)),
                              }))
                            }
                            className="w-8 h-8 rounded-lg bg-white/10 text-white font-bold cursor-pointer"
                          >
                            −
                          </button>
                          <span className="font-mono-tabular text-xs px-2.5 py-1.5 rounded bg-white/10 text-white min-w-[54px] text-center">
                            {currentSyncOffset.toFixed(1)}s
                          </span>
                          <button
                            onClick={() =>
                              setSyncOffsetMap((m) => ({
                                ...m,
                                [activeTrack.id]: Number((currentSyncOffset + 0.1).toFixed(1)),
                              }))
                            }
                            className="w-8 h-8 rounded-lg bg-white/10 text-white font-bold cursor-pointer"
                          >
                            +
                          </button>
                        </div>
                      </div>

                      <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-3 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <p className="text-xs font-semibold text-white">
                            Cast Voices Assigned ({activeTrack.speakers.length})
                          </p>
                          <button
                            onClick={() => setDrawer("voice_focus")}
                            className="px-2.5 py-1 rounded-lg bg-[#00D26A] text-[#07140D] font-bold text-[11px] cursor-pointer"
                          >
                            فوکس و لاک ٹول کھولیں
                          </button>
                        </div>
                        <p className="text-[11px] text-slate-400">
                          {activeTrack.ambienceSummary}
                        </p>
                        <div className="space-y-1 pt-1 max-h-36 overflow-y-auto">
                          {activeTrack.speakers.map((s) => (
                            <div
                              key={s.speakerId}
                              className="flex items-center justify-between text-[11px] text-slate-300"
                            >
                              <span className="truncate">{s.characterLabel}</span>
                              <span className="text-slate-400 font-mono-tabular">
                                {s.voiceName} ({s.pitchShiftSemitones >= 0 ? "+" : ""}
                                {s.pitchShiftSemitones.toFixed(1)}st)
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}

                  <button
                    onClick={() => {
                      setDrawer(null);
                      onOpenLanguagePicker(video);
                    }}
                    className="w-full py-2.5 rounded-xl bg-[#00D26A] text-[#07140D] font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Sparkles className="w-4 h-4" />
                    <span>Download Another Language</span>
                  </button>
                </>
              )}

              {/* Dedicated Character Voice Focus, Lock & Song/BG Mix Studio */}
              {drawer === "voice_focus" && activeTrack && (
                <>
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-white flex items-center gap-2">
                      <UserCheck className="w-4 h-4 text-[#00D26A]" />
                      <span>بندے فوکس اور آواز اسٹوڈیو</span>
                    </h3>
                    <button
                      onClick={() => setDrawer(null)}
                      className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  {/* Independent Mix Controls */}
                  <div className="rounded-xl bg-[#0B0D12] border border-white/10 p-3.5 space-y-3">
                    <p className="text-xs font-semibold text-[#00D26A]">
                      آواز، گانے اور بیک گراؤنڈ میوزک الگ کنٹرول
                    </p>
                    <div className="space-y-1">
                      <div className="flex justify-between text-xs text-slate-300">
                        <span>ڈبنگ آواز (Dubbed Voice)</span>
                        <span className="font-mono-tabular text-[#00D26A]">
                          {Math.round((activeTrack.dubVolumeScale ?? 1) * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.5}
                        max={1.6}
                        step={0.05}
                        value={activeTrack.dubVolumeScale ?? 1}
                        onChange={(e) =>
                          onUpdateDubbedTrack?.({
                            ...activeTrack,
                            dubVolumeScale: Number(e.target.value),
                          })
                        }
                        className="w-full accent-[#00D26A] cursor-pointer"
                      />
                    </div>

                    <div className="space-y-1">
                      <div className="flex justify-between text-xs text-slate-300">
                        <span>بیک گراؤنڈ میوزک (BG Music)</span>
                        <span className="font-mono-tabular text-[#00D26A]">
                          {Math.round((activeTrack.bgVolumeScale ?? 1) * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={1.2}
                        step={0.05}
                        value={activeTrack.bgVolumeScale ?? 1}
                        onChange={(e) =>
                          onUpdateDubbedTrack?.({
                            ...activeTrack,
                            bgVolumeScale: Number(e.target.value),
                          })
                        }
                        className="w-full accent-[#00D26A] cursor-pointer"
                      />
                    </div>

                    <div className="flex items-center justify-between pt-1">
                      <span className="text-xs text-slate-200">
                        اصل بول چال مکمل بند (Mute Actor Vocals)
                      </span>
                      <button
                        onClick={() =>
                          onUpdateDubbedTrack?.({
                            ...activeTrack,
                            muteOriginalVocals: activeTrack.muteOriginalVocals === false,
                          })
                        }
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                          activeTrack.muteOriginalVocals !== false
                            ? "bg-[#00D26A] text-[#07140D]"
                            : "bg-white/10 text-slate-300"
                        }`}
                      >
                        {activeTrack.muteOriginalVocals !== false ? "ON" : "OFF"}
                      </button>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-xs text-slate-200">
                        گانے اصل آواز میں رکھیں (Keep Genuine Songs)
                      </span>
                      <button
                        onClick={() =>
                          onUpdateDubbedTrack?.({
                            ...activeTrack,
                            keepOriginalSongs: activeTrack.keepOriginalSongs === false,
                          })
                        }
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                          activeTrack.keepOriginalSongs !== false
                            ? "bg-[#00D26A] text-[#07140D]"
                            : "bg-white/10 text-slate-300"
                        }`}
                      >
                        {activeTrack.keepOriginalSongs !== false ? "ON" : "OFF"}
                      </button>
                    </div>
                  </div>

                  {/* Per-Character Voice Focus & Genuine Tone Lock */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-semibold text-white">
                        کردار کی شناخت اور فوکس ({activeTrack.speakers.length})
                      </p>
                      {activeTrack.focusedSpeakerId && (
                        <button
                          onClick={() =>
                            onUpdateDubbedTrack?.({
                              ...activeTrack,
                              focusedSpeakerId: null,
                            })
                          }
                          className="text-[11px] text-[#00D26A] underline cursor-pointer"
                        >
                          سب کردار برابر کریں
                        </button>
                      )}
                    </div>

                    {activeTrack.speakers.map((spk) => {
                      const isFocused = activeTrack.focusedSpeakerId === spk.speakerId;
                      const isLocked = spk.locked !== false;
                      const pitchDelta = spk.userPitchDeltaSemitones ?? 0;
                      const gainBoost = spk.userGainBoost ?? 1;
                      const genderLabel =
                        spk.gender === "female"
                          ? "عورت"
                          : spk.gender === "male"
                          ? "مرد"
                          : "مشترکہ";
                      const ageLabel =
                        spk.ageGroup === "child"
                          ? "بچہ"
                          : spk.ageGroup === "elder"
                          ? "بزرگ"
                          : spk.ageGroup === "young"
                          ? "نوجوان"
                          : "بالغ";

                      return (
                        <div
                          key={spk.speakerId}
                          className={`rounded-xl border p-3 space-y-2.5 ${
                            isFocused
                              ? "bg-[#00D26A]/10 border-[#00D26A]"
                              : "bg-[#0B0D12] border-white/10"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-white truncate">
                                {spk.characterLabel}
                              </p>
                              <p className="text-[11px] text-slate-400">
                                {genderLabel} · {ageLabel} · {spk.voiceName}
                              </p>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                onClick={() =>
                                  onUpdateDubbedTrack?.({
                                    ...activeTrack,
                                    focusedSpeakerId: isFocused ? null : spk.speakerId,
                                  })
                                }
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                                  isFocused
                                    ? "bg-[#00D26A] text-[#07140D]"
                                    : "bg-white/10 text-white hover:bg-white/15"
                                }`}
                              >
                                {isFocused ? "فوکس آن" : "فوکس کریں"}
                              </button>
                              <button
                                onClick={() =>
                                  onUpdateDubbedTrack?.({
                                    ...activeTrack,
                                    speakers: activeTrack.speakers.map((s) =>
                                      s.speakerId === spk.speakerId
                                        ? { ...s, locked: !isLocked }
                                        : s
                                    ),
                                  })
                                }
                                title="Lock voice for whole movie"
                                className={`px-2 py-1 rounded-lg text-[11px] font-semibold cursor-pointer ${
                                  isLocked
                                    ? "bg-[#00D26A]/20 text-[#00D26A] border border-[#00D26A]/40"
                                    : "bg-white/10 text-slate-300"
                                }`}
                              >
                                {isLocked ? "لاک ✓" : "لاک کریں"}
                              </button>
                            </div>
                          </div>

                          {/* Voice Gender Recognition & One-Tap Switch (Male / Female / Child) */}
                          <div className="flex items-center justify-between gap-2 pt-0.5">
                            <span className="text-[11px] text-slate-300">
                              {recastingSpeakerId === spk.speakerId
                                ? "آواز تبدیل ہو رہی ہے..."
                                : "جنس منتخب کریں:"}
                            </span>
                            <div className="flex items-center gap-1">
                              {(
                                [
                                  { id: "male", label: "مرد / لڑکا", g: "male" as const, a: "adult" as const, active: spk.gender === "male" && spk.ageGroup !== "child" },
                                  { id: "female", label: "لڑکی / عورت", g: "female" as const, a: "adult" as const, active: spk.gender === "female" && spk.ageGroup !== "child" },
                                  { id: "child", label: "بچہ", g: (spk.gender === "female" ? "female" : "male") as "male" | "female", a: "child" as const, active: spk.ageGroup === "child" },
                                ]
                              ).map((opt) => (
                                <button
                                  key={opt.id}
                                  disabled={Boolean(recastingSpeakerId)}
                                  onClick={() => handleRecastSpeakerVoice(spk, opt.g, opt.a)}
                                  className={`px-2 py-1 rounded-md text-[10px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                                    opt.active
                                      ? "bg-[#00D26A] text-[#07140D]"
                                      : "bg-white/10 text-slate-300 hover:bg-white/20"
                                  }`}
                                >
                                  {opt.label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="space-y-1">
                            <div className="flex justify-between text-[11px] text-slate-300">
                              <span>آواز ٹون (بھاری ↔ باریک)</span>
                              <span className="font-mono-tabular text-[#00D26A]">
                                {pitchDelta >= 0 ? `+${pitchDelta.toFixed(1)}` : pitchDelta.toFixed(1)} st
                              </span>
                            </div>
                            <input
                              type="range"
                              min={-4}
                              max={4}
                              step={0.5}
                              value={pitchDelta}
                              onChange={(e) =>
                                onUpdateDubbedTrack?.({
                                  ...activeTrack,
                                  speakers: activeTrack.speakers.map((s) =>
                                    s.speakerId === spk.speakerId
                                      ? { ...s, userPitchDeltaSemitones: Number(e.target.value) }
                                      : s
                                  ),
                                })
                              }
                              className="w-full accent-[#00D26A] cursor-pointer"
                            />
                          </div>

                          <div className="space-y-1">
                            <div className="flex justify-between text-[11px] text-slate-300">
                              <span>اس بندے کی آواز والیوم</span>
                              <span className="font-mono-tabular text-[#00D26A]">
                                {Math.round(gainBoost * 100)}%
                              </span>
                            </div>
                            <input
                              type="range"
                              min={0.6}
                              max={1.5}
                              step={0.05}
                              value={gainBoost}
                              onChange={(e) =>
                                onUpdateDubbedTrack?.({
                                  ...activeTrack,
                                  speakers: activeTrack.speakers.map((s) =>
                                    s.speakerId === spk.speakerId
                                      ? { ...s, userGainBoost: Number(e.target.value) }
                                      : s
                                  ),
                                })
                              }
                              className="w-full accent-[#00D26A] cursor-pointer"
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {/* More Settings Drawer (Screenshots 9 & 15) */}
              {drawer === "more" && (
                <>
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-white">Player Controls</h3>
                    <button
                      onClick={() => setDrawer(null)}
                      className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-3 text-center">
                    {[
                      { icon: Headphones, label: "Audio track", action: () => setDrawer("audio"), active: Boolean(activeTrack) },
                      ...(activeTrack
                        ? [{ icon: UserCheck, label: "Voice Focus", action: () => setDrawer("voice_focus"), active: Boolean(activeTrack.focusedSpeakerId) }]
                        : []),
                      { icon: Sparkles, label: "Quality", action: () => setDrawer("quality"), active: false },
                      { icon: Sliders, label: "Equalizer", action: () => setDrawer("eq"), active: eqGains.some((g) => g !== 0) },
                      { icon: Cast, label: "Cast", action: () => showToast("Cast search ready on local Wi-Fi."), active: false },
                      { icon: Share2, label: "Share", action: onShareApp, active: false },
                      { icon: Scissors, label: "Cut", action: () => setDrawer("cut"), active: false },
                      { icon: Heart, label: "Favorite", action: () => onToggleFavorite(video.id), active: video.isFavorite },
                      {
                        icon: Bookmark,
                        label: "Bookmark",
                        action: () => {
                          setBookmarks((b) => [...b, Math.round(currentTime)]);
                          showToast(`Bookmarked ${formatDuration(currentTime)}`);
                        },
                        active: bookmarks.length > 0,
                      },
                      { icon: Eye, label: "VR", action: () => setVrMode((v) => !v), active: vrMode },
                    ].map((item) => (
                      <button
                        key={item.label}
                        onClick={item.action}
                        className="flex flex-col items-center gap-1.5 cursor-pointer group"
                      >
                        <div
                          className={`w-11 h-11 rounded-full flex items-center justify-center border transition-colors ${
                            item.active
                              ? "border-[#00D26A] bg-[#00D26A]/15 text-[#00D26A]"
                              : "border-white/15 bg-white/5 text-white group-hover:bg-white/10"
                          }`}
                        >
                          <item.icon className="w-4 h-4" />
                        </div>
                        <span className="text-[11px] text-slate-300">{item.label}</span>
                      </button>
                    ))}
                  </div>

                  <div className="pt-3 border-t border-white/10 space-y-3">
                    <p className="text-xs font-medium text-slate-400">Play settings</p>
                    <div className="grid grid-cols-4 gap-3 text-center">
                      <button
                        onClick={() => {
                          if (abRepeat.a === null) {
                            setAbRepeat({ a: currentTime, b: null });
                            showToast(`Point A set at ${formatDuration(currentTime)}`);
                          } else if (abRepeat.b === null) {
                            setAbRepeat({ a: abRepeat.a, b: Math.max(abRepeat.a + 1, currentTime) });
                            showToast("AB Repeat active");
                          } else {
                            setAbRepeat({ a: null, b: null });
                            showToast("AB Repeat cleared");
                          }
                        }}
                        className="flex flex-col items-center gap-1.5 cursor-pointer"
                      >
                        <div
                          className={`w-11 h-11 rounded-full flex items-center justify-center border ${
                            abRepeat.a !== null
                              ? "border-[#00D26A] bg-[#00D26A]/15 text-[#00D26A]"
                              : "border-white/15 bg-white/5 text-white"
                          }`}
                        >
                          <Repeat className="w-4 h-4" />
                        </div>
                        <span className="text-[11px] text-slate-300">AB Repeat</span>
                      </button>

                      <button
                        onClick={() => setNightMode((n) => !n)}
                        className="flex flex-col items-center gap-1.5 cursor-pointer"
                      >
                        <div
                          className={`w-11 h-11 rounded-full flex items-center justify-center border ${
                            nightMode
                              ? "border-[#00D26A] bg-[#00D26A]/15 text-[#00D26A]"
                              : "border-white/15 bg-white/5 text-white"
                          }`}
                        >
                          <Moon className="w-4 h-4" />
                        </div>
                        <span className="text-[11px] text-slate-300">Night mode</span>
                      </button>

                      <button
                        onClick={() => setMirrorMode((m) => !m)}
                        className="flex flex-col items-center gap-1.5 cursor-pointer"
                      >
                        <div
                          className={`w-11 h-11 rounded-full flex items-center justify-center border ${
                            mirrorMode
                              ? "border-[#00D26A] bg-[#00D26A]/15 text-[#00D26A]"
                              : "border-white/15 bg-white/5 text-white"
                          }`}
                        >
                          <FlipHorizontal className="w-4 h-4" />
                        </div>
                        <span className="text-[11px] text-slate-300">Mirror mode</span>
                      </button>

                      <button
                        onClick={() => setDrawer("timer")}
                        className="flex flex-col items-center gap-1.5 cursor-pointer"
                      >
                        <div
                          className={`w-11 h-11 rounded-full flex items-center justify-center border ${
                            sleepTimerMin
                              ? "border-[#00D26A] bg-[#00D26A]/15 text-[#00D26A]"
                              : "border-white/15 bg-white/5 text-white"
                          }`}
                        >
                          <Clock className="w-4 h-4" />
                        </div>
                        <span className="text-[11px] text-slate-300">
                          {sleepTimerMin ? `${sleepTimerMin}m` : "Timer"}
                        </span>
                      </button>
                    </div>
                  </div>

                  {/* Loop Modes */}
                  <div className="pt-3 border-t border-white/10 space-y-2">
                    <p className="text-xs font-medium text-slate-400">Loop</p>
                    <div className="grid grid-cols-4 gap-1 p-1 rounded-full bg-white/5">
                      {[
                        { id: "shuffle" as const, icon: Shuffle, label: "Shuffle" },
                        { id: "repeat_one" as const, icon: Repeat1, label: "Repeat 1" },
                        { id: "order" as const, icon: ListVideo, label: "Order" },
                        { id: "single" as const, icon: Gauge, label: "Single" },
                      ].map((m) => (
                        <button
                          key={m.id}
                          onClick={() => setLoopMode(m.id)}
                          title={m.label}
                          className={`py-2 rounded-full flex items-center justify-center cursor-pointer ${
                            loopMode === m.id
                              ? "bg-[#00D26A] text-[#07140D]"
                              : "text-slate-300 hover:text-white"
                          }`}
                        >
                          <m.icon className="w-4 h-4" />
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Touch Swipe Gestures Toggle */}
                  <div className="pt-3 border-t border-white/10 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs font-medium text-white">Touch Swipe Gestures</p>
                      <p className="text-[11px] text-slate-400">
                        Slide on screen for brightness/volume (off prevents accidental taps)
                      </p>
                    </div>
                    <button
                      onClick={() => setGesturesEnabled((v) => !v)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer ${
                        gesturesEnabled
                          ? "bg-[#00D26A] text-[#07140D]"
                          : "bg-white/10 text-slate-300"
                      }`}
                    >
                      {gesturesEnabled ? "ON" : "OFF"}
                    </button>
                  </div>

                  {/* Brightness */}
                  <div className="pt-3 border-t border-white/10 space-y-2">
                    <div className="flex items-center justify-between text-xs text-slate-400">
                      <span>Brightness</span>
                      <span className="font-mono-tabular">
                        {Math.round(((brightness - 0.3) / 1.1) * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.3}
                      max={1.4}
                      step={0.05}
                      value={brightness}
                      onChange={(e) => setBrightness(Number(e.target.value))}
                      className="w-full accent-[#00D26A] cursor-pointer"
                    />
                  </div>

                  {/* Decoder */}
                  <div className="pt-3 border-t border-white/10 space-y-2">
                    <p className="text-xs font-medium text-slate-400">Decoder</p>
                    <div className="flex items-center gap-4">
                      <button
                        onClick={() => setHwDecoder(true)}
                        className={`text-sm font-medium cursor-pointer ${
                          hwDecoder ? "text-[#00D26A]" : "text-slate-300"
                        }`}
                      >
                        HW Decoder
                      </button>
                      <button
                        onClick={() => setHwDecoder(false)}
                        className={`text-sm font-medium cursor-pointer ${
                          !hwDecoder ? "text-[#00D26A]" : "text-slate-300"
                        }`}
                      >
                        SW Decoder
                      </button>
                    </div>
                  </div>

                  {/* Fix Silent Audio / Codec Compatibility & Quality Upscaler */}
                  <div className="pt-3 border-t border-white/10 space-y-2">
                    <p className="text-xs font-medium text-slate-400">Sound, Format & Quality</p>
                    <button
                      onClick={() => setDrawer("quality")}
                      className="w-full py-2.5 px-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white text-xs font-semibold flex items-center justify-between cursor-pointer"
                    >
                      <span>کوالٹی تبدیل کریں (480p / 720p / 1080p / 2K / 4K)</span>
                      <span className="text-[#00D26A] font-mono-tabular">{video.resolutionLabel}</span>
                    </button>
                    <button
                      onClick={() => {
                        setDrawer(null);
                        setRepairingVideo(true);
                        onRepairVideo(video, "audio_fix")
                          .then(() => {
                            setRepairingVideo(false);
                            showToast("آواز اور فارمیٹ درست کر دیا گیا ہے!");
                          })
                          .catch((err) => {
                            setRepairingVideo(false);
                            showToast(
                              err instanceof Error ? err.message : "Audio fix failed."
                            );
                          });
                      }}
                      className="w-full py-2.5 px-3 rounded-xl bg-[#00D26A]/15 border border-[#00D26A]/40 text-[#00D26A] text-xs font-semibold cursor-pointer"
                    >
                      آواز نہ آ رہی ہو تو ٹھیک کریں (Fix Video Sound)
                    </button>
                  </div>

                  {/* More bottom actions */}
                  <div className="pt-3 border-t border-white/10 grid grid-cols-2 gap-2">
                    <button
                      onClick={() => setDrawer("info")}
                      className="flex items-center gap-2 px-3 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-xs text-slate-200 cursor-pointer"
                    >
                      <Info className="w-4 h-4 text-slate-400" />
                      <span>File info</span>
                    </button>
                    <button
                      onClick={() => setDrawer("feedback")}
                      className="flex items-center gap-2 px-3 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-xs text-slate-200 cursor-pointer"
                    >
                      <AlertTriangle className="w-4 h-4 text-amber-400" />
                      <span>Report Issue</span>
                    </button>
                  </div>
                </>
              )}

              {/* Video Quality / Resolution Converter Drawer */}
              {drawer === "quality" && (
                <>
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-semibold text-white">
                        Video Quality ({video.resolutionLabel})
                      </h3>
                      <p className="text-[11px] text-slate-400">
                        480p سے 720p, 1080p, 2K یا 4K میں تبدیل کریں
                      </p>
                    </div>
                    <button
                      onClick={() => setDrawer(null)}
                      className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-2">
                    {(
                      [
                        { id: "480p", title: "480p SD", sub: "تیز اور ہلکی فائل (854×480)" },
                        { id: "720p", title: "720p HD", sub: "1280×720 صاف HD کوالٹی" },
                        { id: "1080p", title: "1080p Full HD", sub: "1920×1080 سنیما فل ایچ ڈی" },
                        { id: "2k", title: "2K QHD", sub: "2560×1440 الٹرا شارپ" },
                        { id: "4k", title: "4K UHD", sub: "3840×2160 سپر کرسپ کوالٹی" },
                      ] as const
                    ).map((q) => {
                      const isCurrent =
                        video.resolutionLabel.toLowerCase() === q.id.toLowerCase();
                      return (
                        <button
                          key={q.id}
                          onClick={() => {
                            setDrawer(null);
                            setRepairingVideo(true);
                            onRepairVideo(video, "full", q.id)
                              .then(() => {
                                setRepairingVideo(false);
                                showToast(`ویڈیو ${q.title} میں تبدیل ہو گئی ہے!`);
                              })
                              .catch((err) => {
                                setRepairingVideo(false);
                                showToast(
                                  err instanceof Error
                                    ? err.message
                                    : "Quality conversion failed."
                                );
                              });
                          }}
                          className={`w-full px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between cursor-pointer transition-colors ${
                            isCurrent
                              ? "border-[#00D26A] bg-[#00D26A]/15"
                              : "border-white/10 bg-white/5 hover:border-[#00D26A]/60"
                          }`}
                        >
                          <div>
                            <p className="text-sm font-semibold text-white">{q.title}</p>
                            <p className="text-[11px] text-slate-400 rtl-urdu">{q.sub}</p>
                          </div>
                          <span className="text-xs font-semibold text-[#00D26A]">
                            {isCurrent ? "Current" : "Convert"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              {/* 5-Band Equalizer */}
              {drawer === "eq" && (
                <>
                  <div className="flex items-center justify-between">
                    <button
                      onClick={() => setDrawer("more")}
                      className="text-sm text-slate-300 hover:text-white flex items-center gap-1 cursor-pointer"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Equalizer</span>
                    </button>
                    <button
                      onClick={() => setEqGains([0, 0, 0, 0, 0])}
                      className="text-xs text-[#00D26A] cursor-pointer"
                    >
                      Reset
                    </button>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {[
                      { name: "Normal", vals: [0, 0, 0, 0, 0] },
                      { name: "Cinema", vals: [5, 3, 0, 2, 4] },
                      { name: "Bass Boost", vals: [8, 5, 1, 0, 0] },
                      { name: "Voice Clear", vals: [-2, 1, 6, 5, 2] },
                    ].map((preset) => (
                      <button
                        key={preset.name}
                        onClick={() => setEqGains(preset.vals)}
                        className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-white cursor-pointer"
                      >
                        {preset.name}
                      </button>
                    ))}
                  </div>

                  <div className="space-y-4 pt-2">
                    {EQ_LABELS.map((lbl, idx) => (
                      <div key={lbl} className="space-y-1">
                        <div className="flex justify-between text-xs text-slate-300 font-mono-tabular">
                          <span>{lbl}</span>
                          <span>{eqGains[idx] > 0 ? `+${eqGains[idx]}` : eqGains[idx]} dB</span>
                        </div>
                        <input
                          type="range"
                          min={-12}
                          max={12}
                          step={1}
                          value={eqGains[idx]}
                          onChange={(e) => {
                            const next = [...eqGains];
                            next[idx] = Number(e.target.value);
                            setEqGains(next);
                          }}
                          className="w-full accent-[#00D26A] cursor-pointer"
                        />
                      </div>
                    ))}
                  </div>
                </>
              )}

              {/* Cut / Trim Clip */}
              {drawer === "cut" && (
                <>
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-white flex items-center gap-2">
                      <Scissors className="w-4 h-4 text-[#00D26A]" />
                      <span>Cut / Trim Video</span>
                    </h3>
                    <button
                      onClick={() => setDrawer(null)}
                      className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>
                  <p className="text-xs text-slate-400">
                    Select start and end timestamps to trim and save a new clip inside Dubox Vault.
                  </p>
                  <div className="space-y-3">
                    <div>
                      <div className="flex justify-between text-xs text-slate-300 mb-1 font-mono-tabular">
                        <span>Start</span>
                        <span>{formatDuration(cutStart)}</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={Math.max(0.5, (duration || 10) - 0.5)}
                        step={0.2}
                        value={cutStart}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setCutStart(v);
                          if (cutEnd <= v) setCutEnd(Math.min(duration || 10, v + 1));
                        }}
                        className="w-full accent-[#00D26A] cursor-pointer"
                      />
                    </div>
                    <div>
                      <div className="flex justify-between text-xs text-slate-300 mb-1 font-mono-tabular">
                        <span>End</span>
                        <span>{formatDuration(cutEnd)}</span>
                      </div>
                      <input
                        type="range"
                        min={0.5}
                        max={duration || 10}
                        step={0.2}
                        value={cutEnd}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setCutEnd(Math.max(cutStart + 0.5, v));
                        }}
                        className="w-full accent-[#00D26A] cursor-pointer"
                      />
                    </div>
                  </div>
                  <button
                    onClick={handleSaveCut}
                    disabled={cutting}
                    className="w-full py-2.5 rounded-xl bg-[#00D26A] text-[#07140D] font-semibold text-sm cursor-pointer disabled:opacity-50"
                  >
                    {cutting
                      ? "Trimming & Saving..."
                      : `Save Cut (${formatDuration(cutEnd - cutStart)})`}
                  </button>
                </>
              )}

              {/* Playlist Queue */}
              {drawer === "playlist" && (
                <>
                  <div className="flex items-center justify-between">
                    <h3 className="text-base font-semibold text-white">Up Next ({playlist.length})</h3>
                    <button
                      onClick={() => setDrawer(null)}
                      className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>
                  <div className="space-y-2">
                    {playlist.map((item) => (
                      <button
                        key={item.id}
                        onClick={() => {
                          onSelectVideo(item);
                          setDrawer(null);
                        }}
                        className={`w-full flex items-center gap-3 p-2.5 rounded-xl text-left cursor-pointer ${
                          item.id === video.id
                            ? "bg-[#00D26A]/15 border border-[#00D26A]/40"
                            : "hover:bg-white/5"
                        }`}
                      >
                        <div className="w-16 h-10 rounded-lg bg-slate-800 overflow-hidden shrink-0">
                          {item.thumbnailDataUrl && (
                            <img
                              src={item.thumbnailDataUrl}
                              alt={item.title}
                              className="w-full h-full object-cover"
                              referrerPolicy="no-referrer"
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-medium text-white truncate">{item.title}</p>
                          <p className="text-[11px] text-slate-400 font-mono-tabular">
                            {formatDuration(item.durationSec)} · {item.resolutionLabel}
                          </p>
                        </div>
                        <ChevronRight className="w-4 h-4 text-slate-500 shrink-0" />
                      </button>
                    ))}
                  </div>
                </>
              )}

              {/* Sleep Timer */}
              {drawer === "timer" && (
                <>
                  <div className="flex items-center justify-between">
                    <button
                      onClick={() => setDrawer("more")}
                      className="text-sm text-slate-300 hover:text-white flex items-center gap-1 cursor-pointer"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Sleep Timer</span>
                    </button>
                  </div>
                  <div className="space-y-2">
                    {[null, 10, 20, 30, 45, 60].map((mins) => (
                      <button
                        key={String(mins)}
                        onClick={() => {
                          setSleepTimerMin(mins);
                          setDrawer("more");
                          showToast(mins ? `Timer set for ${mins} minutes` : "Timer turned off");
                        }}
                        className={`w-full px-4 py-3 rounded-xl text-left text-sm cursor-pointer ${
                          sleepTimerMin === mins
                            ? "bg-[#00D26A]/15 text-[#00D26A] border border-[#00D26A]/40"
                            : "bg-white/5 text-white hover:bg-white/10"
                        }`}
                      >
                        {mins === null ? "Off" : `${mins} minutes`}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {/* File Info */}
              {drawer === "info" && (
                <>
                  <div className="flex items-center justify-between">
                    <button
                      onClick={() => setDrawer("more")}
                      className="text-sm text-slate-300 hover:text-white flex items-center gap-1 cursor-pointer"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>File Info</span>
                    </button>
                  </div>
                  <div className="space-y-2.5 text-xs">
                    <div className="flex justify-between py-1.5 border-b border-white/10">
                      <span className="text-slate-400">Name</span>
                      <span className="text-white text-right truncate max-w-[200px]">{video.fileName}</span>
                    </div>
                    <div className="flex justify-between py-1.5 border-b border-white/10">
                      <span className="text-slate-400">Resolution</span>
                      <span className="text-white font-mono-tabular">{video.width} × {video.height} ({video.resolutionLabel})</span>
                    </div>
                    <div className="flex justify-between py-1.5 border-b border-white/10">
                      <span className="text-slate-400">Duration</span>
                      <span className="text-white font-mono-tabular">{formatDuration(duration)}</span>
                    </div>
                    <div className="flex justify-between py-1.5 border-b border-white/10">
                      <span className="text-slate-400">Vault Storage</span>
                      <span className="text-[#00D26A]">Encrypted App-Only Vault</span>
                    </div>
                    <div className="flex justify-between py-1.5 border-b border-white/10">
                      <span className="text-slate-400">Dubbed Languages</span>
                      <span className="text-white">{dubbedTracks.length}</span>
                    </div>
                  </div>
                </>
              )}

              {/* Report Issue */}
              {drawer === "feedback" && (
                <>
                  <div className="flex items-center justify-between">
                    <button
                      onClick={() => setDrawer("more")}
                      className="text-sm text-slate-300 hover:text-white flex items-center gap-1 cursor-pointer"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      <span>Report Issue to Admin</span>
                    </button>
                  </div>
                  <textarea
                    rows={4}
                    value={issueText}
                    onChange={(e) => setIssueText(e.target.value)}
                    placeholder="Describe any playback, sync, or translation issue..."
                    className="w-full p-3 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
                  />
                  <button
                    onClick={async () => {
                      if (!issueText.trim()) return;
                      await onReportIssue(`Player issue on ${video.title}`, issueText);
                      setIssueText("");
                      setDrawer(null);
                      showToast("Issue sent to Admin diagnostics queue.");
                    }}
                    className="w-full py-2.5 rounded-xl bg-[#00D26A] text-[#07140D] font-semibold text-sm cursor-pointer"
                  >
                    Send Report
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
