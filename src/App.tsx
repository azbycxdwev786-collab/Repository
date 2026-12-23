import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Film,
  Lock,
  Music,
  Pause,
  Play,
  Share2,
  Sparkles,
  X,
} from "lucide-react";
import { AdminPortalGate } from "./components/AdminPortalGate";
import { InterstitialAdModal } from "./components/AdOverlay";
import { AppLockConsole } from "./components/AppLockConsole";
import { CinemaPlayer } from "./components/CinemaPlayer";
import { LanguageDownloadModal } from "./components/LanguageDownloadModal";
import { LockAuthModal } from "./components/LockAuthModal";
import { PWAInstallButton } from "./components/PWAInstallButton";
import { ShareModal } from "./components/ShareModal";
import { UrlDownloadModal } from "./components/UrlDownloadModal";
import { VideoLibrary } from "./components/VideoLibrary";
import { unlockAudioOnUserGesture } from "./lib/audioUnlock";
import {
  extractAudioToWavBlob,
  startDubbingTask,
  type DubbingController,
} from "./lib/dubbingEngine";
import {
  buildNativeThumbUrl,
  getAndroidBridge,
  healNativeMediaUrl,
  isNativeAndroidApk,
  listNativeGalleryPictures,
  listNativeGalleryVideos,
  parseNativeLockResult,
} from "./lib/androidBridge";
import {
  deleteVaultPicture,
  deleteVaultVideo,
  extractPictureMetadata,
  extractVideoMetadata,
  getVaultPictureBlob,
  getVaultVideoBlob,
  listDubbedTracks,
  listGalleryHandles,
  listVaultPictures,
  listVaultVideos,
  loadAppLockSettings,
  loadLockConfigs,
  removeSourceFileFromConnectedFolder,
  restoreSourceFileToConnectedFolder,
  saveAppLockSettings,
  saveDubbedTrack,
  saveExtractedAudio,
  saveGalleryHandle,
  saveScopeLockConfig,
  saveVaultPicture,
  saveVaultVideo,
} from "./lib/vault";
import type {
  ActiveConvertJob,
  ActiveDubJob,
  AdminConfig,
  AllLockConfigs,
  AppLockSettings,
  DubbedTrack,
  ExtractedAudioItem,
  LockScope,
  ScopeLockConfig,
  VaultPicture,
  VaultVideo,
  VideoResolutionTarget,
  WorldLanguage,
} from "./types/app";

const DEFAULT_ADMIN_CONFIG: AdminConfig = {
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
      description: "Keeps original un-dubbed gallery playback light.",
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
};

export default function App() {
  const isAdminPortal =
    typeof window !== "undefined" &&
    (window.location.pathname.replace(/\/+$/, "") === "/admin-portal" ||
      new URLSearchParams(window.location.search).get("admin") === "1" ||
      window.location.hash === "#admin-portal");

  const [navTab, setNavTab] = useState<"videos" | "applock">("videos");
  const [videos, setVideos] = useState<VaultVideo[]>([]);
  const [pictures, setPictures] = useState<VaultPicture[]>([]);
  const [dubbedTracks, setDubbedTracks] = useState<DubbedTrack[]>([]);
  const [adminConfig, setAdminConfig] = useState<AdminConfig>(DEFAULT_ADMIN_CONFIG);
  const [adminToken, setAdminTokenState] = useState<string | null>(null);
  const adminTokenRef = useRef<string | null>(null);
  const setAdminToken = useCallback((tok: string | null) => {
    adminTokenRef.current = tok;
    setAdminTokenState(tok);
  }, []);
  const [appUrl, setAppUrl] = useState("");

  // Player state
  const [playingVideo, setPlayingVideo] = useState<VaultVideo | null>(null);
  const [playingUrl, setPlayingUrl] = useState<string>("");
  const [playingTrackId, setPlayingTrackId] = useState<string | null>(null);

  // Language Picker & Concurrent Multi-Dubbing Manager
  const [pickerVideo, setPickerVideo] = useState<VaultVideo | null>(null);
  const dubControllersRef = useRef<Map<string, DubbingController>>(new Map());
  const [activeDubJobs, setActiveDubJobs] = useState<ActiveDubJob[]>([]);
  const [activeConvertJobs, setActiveConvertJobs] = useState<ActiveConvertJob[]>([]);

  // Background audio mini-player
  const bgAudioRef = useRef<HTMLAudioElement | null>(null);
  const [bgAudioItem, setBgAudioItem] = useState<{
    id: string;
    title: string;
    playing: boolean;
  } | null>(null);

  // Independent 3-Scope Lock State (App Lock / Video Lock / Picture Lock)
  const [lockConfigs, setLockConfigs] = useState<AllLockConfigs>(() => loadLockConfigs());
  const [appLockSettings, setAppLockSettings] = useState<AppLockSettings>(() =>
    loadAppLockSettings()
  );
  const [unlockedScopes, setUnlockedScopes] = useState<Record<LockScope, boolean>>({
    app: false,
    video: false,
    picture: false,
  });
  const [lockModal, setLockModal] = useState<{
    open: boolean;
    scope: LockScope;
    mode: "setup" | "verify" | "change";
    actionTitle?: string;
    actionSubtitle?: string;
    onSuccess?: () => void;
  }>({ open: false, scope: "app", mode: "verify" });

  // Modals & Ads
  const [shareOpen, setShareOpen] = useState(false);
  const [urlDownloadOpen, setUrlDownloadOpen] = useState(false);
  const [interstitialAd, setInterstitialAd] = useState<{
    open: boolean;
    label: string;
    offline?: boolean;
    onDone?: () => void;
  }>({ open: false, label: "" });
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [importingFiles, setImportingFiles] = useState(false);
  const [galleryPermissionGranted, setGalleryPermissionGranted] = useState(false);
  const [galleryNeedsSyncPrompt, setGalleryNeedsSyncPrompt] = useState(false);

  // Cache admin config locally for offline ad playback
  useEffect(() => {
    try {
      const cached = localStorage.getItem("dubox_cached_admin_config");
      if (cached) {
        setAdminConfig(JSON.parse(cached) as AdminConfig);
      }
    } catch {
      // ignore
    }

    (async () => {
      try {
        const res = await fetch("/api/config");
        if (res.ok) {
          const json = await res.json();
          if (json.adminConfig) {
            setAdminConfig(json.adminConfig);
            localStorage.setItem(
              "dubox_cached_admin_config",
              JSON.stringify(json.adminConfig)
            );
          }
          if (json.appUrl) setAppUrl(json.appUrl);
        }
      } catch {
        // Offline fallback uses cached config
      }
      fetch("/api/analytics/session", { method: "POST" }).catch(() => undefined);
    })();
  }, []);

  // Load Vault data from IndexedDB
  const refreshVault = useCallback(async () => {
    try {
      const [vids, pics, tracks] = await Promise.all([
        listVaultVideos().catch(() => []),
        listVaultPictures().catch(() => []),
        listDubbedTracks().catch(() => []),
      ]);
      setVideos(vids);
      setPictures(pics);
      setDubbedTracks(tracks);
    } catch {
      // Keep UI interactive even if IndexedDB is temporarily unavailable
    }
  }, []);

  useEffect(() => {
    void refreshVault();
  }, [refreshVault]);

  const showNotice = useCallback((msg: string) => {
    setStatusNotice(msg);
    setTimeout(() => setStatusNotice((p) => (p === msg ? null : p)), 3200);
  }, []);

  const handleSaveScopeLock = useCallback((scope: LockScope, config: ScopeLockConfig) => {
    const updated = saveScopeLockConfig(scope, config);
    setLockConfigs({ ...updated });
    setUnlockedScopes((prev) => ({ ...prev, [scope]: true }));
    if (scope === "app" && config.method === "pattern") {
      getAndroidBridge()?.syncRawPattern(config.secret);
    }
  }, []);

  const openScopeAuth = useCallback(
    (
      scope: LockScope,
      mode: "setup" | "verify" | "change",
      opts?: { actionTitle?: string; actionSubtitle?: string; onSuccess?: () => void }
    ) => {
      setLockModal({
        open: true,
        scope,
        mode,
        actionTitle: opts?.actionTitle,
        actionSubtitle: opts?.actionSubtitle,
        onSuccess: opts?.onSuccess,
      });
    },
    []
  );

  const handleNavigateTab = useCallback(
    (nextTab: "videos" | "applock") => {
      setNavTab(nextTab);
    },
    []
  );

  const lockVideoSafely = useCallback(
    async (video: VaultVideo) => {
      const bridge = getAndroidBridge();
      if (bridge && video.nativeOriginalPath) {
        const res = parseNativeLockResult(
          bridge.lockMediaFile(video.nativeOriginalPath, "video")
        );
        if (res.ok && res.vaultPath) {
          await saveVaultVideo({
            ...video,
            isPrivate: true,
            nativeVaultPath: res.vaultPath,
            nativeStreamUrl: res.streamUrl || video.nativeStreamUrl,
          });
          await refreshVault();
          showNotice(
            res.deletedOriginal === false
              ? `"${video.title}" ویڈیو لاک میں محفوظ ہو گئی!`
              : `"${video.title}" گیلری سے ہٹا کر ویڈیو لاک میں محفوظ کر دی گئی!`
          );
          return;
        }
      }

      const existingBlob = await getVaultVideoBlob(video.id);
      let standaloneBlob: Blob | undefined = existingBlob || undefined;
      if (existingBlob && existingBlob.size <= 350 * 1024 * 1024) {
        try {
          const buf = await existingBlob.arrayBuffer();
          standaloneBlob = new Blob([buf], { type: video.mimeType || "video/mp4" });
        } catch {
          standaloneBlob = existingBlob;
        }
      }
      await saveVaultVideo({ ...video, isPrivate: true }, standaloneBlob);
      const removedFromDevice = standaloneBlob
        ? await removeSourceFileFromConnectedFolder(
            video.sourceHandleId,
            video.sourceSubPath,
            video.fileName
          )
        : false;
      await refreshVault();
      showNotice(
        removedFromDevice
          ? `"${video.title}" گیلری سے ہٹا کر ویڈیو لاک میں محفوظ کر دی گئی!`
          : `"${video.title}" ویڈیو لاک میں محفوظ ہو گئی!`
      );
    },
    [refreshVault, showNotice]
  );

  const unlockVideoSafely = useCallback(
    async (vidId: string) => {
      const target = videos.find((v) => v.id === vidId);
      if (!target) return;

      const bridge = getAndroidBridge();
      if (bridge && target.nativeVaultPath && target.nativeOriginalPath) {
        const res = parseNativeLockResult(
          bridge.unlockMediaFile(target.nativeVaultPath, target.nativeOriginalPath, "video")
        );
        if (res.ok) {
          await saveVaultVideo({
            ...target,
            isPrivate: false,
            nativeVaultPath: undefined,
            nativeStreamUrl: `https://dubox-local.android/media?path=${encodeURIComponent(
              target.nativeOriginalPath
            )}`,
          });
          await refreshVault();
          showNotice(`"${target.title}" ان لاک ہو کر واپس گیلری میں چلی گئی!`);
          return;
        }
      }

      const blob = await getVaultVideoBlob(target.id);
      const restored = await restoreSourceFileToConnectedFolder(
        target.sourceHandleId,
        target.sourceSubPath,
        target.fileName,
        blob
      );
      await saveVaultVideo({ ...target, isPrivate: false });
      await refreshVault();
      showNotice(
        restored
          ? `"${target.title}" ان لاک ہو کر واپس گیلری میں چلی گئی!`
          : `"${target.title}" ان لاک ہو کر واپس ویڈیو لسٹ میں آ گئی!`
      );
    },
    [videos, refreshVault, showNotice]
  );

  const lockPictureSafely = useCallback(
    async (picture: VaultPicture) => {
      const bridge = getAndroidBridge();
      if (bridge && picture.nativeOriginalPath) {
        const res = parseNativeLockResult(
          bridge.lockMediaFile(picture.nativeOriginalPath, "picture")
        );
        if (res.ok && res.vaultPath) {
          await saveVaultPicture({
            ...picture,
            isPrivate: true,
            nativeVaultPath: res.vaultPath,
            nativeStreamUrl: res.streamUrl || picture.nativeStreamUrl,
          });
          await refreshVault();
          showNotice(
            res.deletedOriginal === false
              ? `"${picture.title}" پکچر لاک میں محفوظ ہو گئی!`
              : `"${picture.title}" گیلری سے ہٹا کر پکچر لاک میں محفوظ کر دی گئی!`
          );
          return;
        }
      }

      const existingBlob = await getVaultPictureBlob(picture.id);
      let standaloneBlob: Blob | undefined = existingBlob || undefined;
      if (existingBlob) {
        try {
          const buf = await existingBlob.arrayBuffer();
          standaloneBlob = new Blob([buf], { type: picture.mimeType || "image/jpeg" });
        } catch {
          standaloneBlob = existingBlob;
        }
      }
      await saveVaultPicture({ ...picture, isPrivate: true }, standaloneBlob);
      const removedFromDevice = standaloneBlob
        ? await removeSourceFileFromConnectedFolder(
            picture.sourceHandleId,
            picture.sourceSubPath,
            picture.fileName
          )
        : false;
      await refreshVault();
      showNotice(
        removedFromDevice
          ? `"${picture.title}" گیلری سے ہٹا کر پکچر لاک میں محفوظ کر دی گئی!`
          : `"${picture.title}" پکچر لاک میں محفوظ ہو گئی!`
      );
    },
    [refreshVault, showNotice]
  );

  const unlockPictureSafely = useCallback(
    async (picId: string) => {
      const target = pictures.find((p) => p.id === picId);
      if (!target) return;

      const bridge = getAndroidBridge();
      if (bridge && target.nativeVaultPath && target.nativeOriginalPath) {
        const res = parseNativeLockResult(
          bridge.unlockMediaFile(target.nativeVaultPath, target.nativeOriginalPath, "picture")
        );
        if (res.ok) {
          await saveVaultPicture({
            ...target,
            isPrivate: false,
            nativeVaultPath: undefined,
            nativeStreamUrl: `https://dubox-local.android/media?path=${encodeURIComponent(
              target.nativeOriginalPath
            )}`,
          });
          await refreshVault();
          showNotice(`"${target.title}" ان لاک ہو کر واپس گیلری میں چلی گئی!`);
          return;
        }
      }

      const blob = await getVaultPictureBlob(target.id);
      const restored = await restoreSourceFileToConnectedFolder(
        target.sourceHandleId,
        target.sourceSubPath,
        target.fileName,
        blob
      );
      await saveVaultPicture({ ...target, isPrivate: false });
      await refreshVault();
      showNotice(
        restored
          ? `"${target.title}" ان لاک ہو کر واپس گیلری میں چلی گئی!`
          : `"${target.title}" ان لاک ہو گئی!`
      );
    },
    [pictures, refreshVault, showNotice]
  );

  const handleRequestLockVideo = useCallback(
    (video: VaultVideo) => {
      const hasVideoLock = lockConfigs.video?.method === "pattern";
      openScopeAuth("video", hasVideoLock ? "verify" : "setup", {
        actionTitle: hasVideoLock ? "Video Lock" : "Set Video Pattern",
        onSuccess: async () => {
          await lockVideoSafely(video);
        },
      });
    },
    [lockConfigs.video, openScopeAuth, lockVideoSafely]
  );

  const handleRequestLockPicture = useCallback(
    (picture: VaultPicture) => {
      const hasPicLock = lockConfigs.picture?.method === "pattern";
      openScopeAuth("picture", hasPicLock ? "verify" : "setup", {
        actionTitle: hasPicLock ? "Picture Lock" : "Set Picture Pattern",
        onSuccess: async () => {
          await lockPictureSafely(picture);
        },
      });
    },
    [lockConfigs.picture, openScopeAuth, lockPictureSafely]
  );

  const isSupportedImageFile = (f: File) =>
    f.type.startsWith("image/") ||
    /\.(jpg|jpeg|png|webp|gif|bmp|heic|heif|avif)$/i.test(f.name || "");

  const handleImportPictures = useCallback(
    async (
      files: FileList | File[],
      lockImmediately: boolean,
      sourceMeta?: Array<{ handleId?: string; subPath?: string[] }>
    ) => {
      const raw = Array.from(files);
      const imgs: Array<{ file: File; meta?: { handleId?: string; subPath?: string[] } }> = [];
      for (let i = 0; i < raw.length; i++) {
        if (isSupportedImageFile(raw[i])) {
          imgs.push({ file: raw[i], meta: sourceMeta?.[i] });
        }
      }
      if (imgs.length === 0) return 0;

      const existing = await listVaultPictures();
      const existingKeys = new Set(
        existing.map((p) => `${p.fileName.toLowerCase()}__${p.sizeBytes}`)
      );

      let added = 0;
      for (const { file, meta } of imgs) {
        const safeName = file.name || `Photo_${Date.now()}.jpg`;
        const dedupeKey = `${safeName.toLowerCase()}__${file.size}`;
        if (existingKeys.has(dedupeKey)) continue;
        existingKeys.add(dedupeKey);

        let blobToStore: Blob = file;
        try {
          const buf = await file.arrayBuffer();
          blobToStore = new Blob([buf], { type: file.type || "image/jpeg" });
        } catch {
          blobToStore = file;
        }
        const picMeta = await extractPictureMetadata(blobToStore, safeName, lockImmediately);
        if (meta?.handleId) {
          picMeta.sourceHandleId = meta.handleId;
          picMeta.sourceSubPath = meta.subPath || [];
        }
        await saveVaultPicture(picMeta, blobToStore);
        added += 1;
      }
      await refreshVault();
      if (added > 0 && lockImmediately) {
        showNotice(`${added} تصویر لاک ہو کر والٹ میں محفوظ ہو گئی!`);
      }
      return added;
    },
    [refreshVault, showNotice]
  );

  const isSupportedMediaFile = (f: File, directPick = false) => {
    const lower = (f.name || "").toLowerCase();
    const extBlocked = /\.(jpg|jpeg|png|webp|gif|bmp|svg|heic|heif|avif|raw|dng|pdf|txt|json|xml|html|apk|zip|rar|7z|doc|docx|nomedia|srt|vtt)$/i.test(
      lower
    );
    if (extBlocked) return false;
    if (
      f.type.startsWith("video/") ||
      f.type.startsWith("audio/") ||
      f.type === "application/mp4" ||
      f.type === "application/x-matroska" ||
      f.type === "application/ogg" ||
      f.type === "application/octet-stream" ||
      /\.(mp4|webm|mov|mkv|avi|m4v|3gp|3g2|flv|f4v|ts|mts|m2ts|wmv|mpg|mpeg|vob|dat|ogv|rm|rmvb|divx|asf|hevc|h264|h265|mp3|m4a|wav|aac|ogg|opus|flac|wma|amr|mka)$/i.test(
        lower
      )
    ) {
      return true;
    }
    // On Android Chrome, direct gallery picks from File Manager / WhatsApp / Downloads can arrive without MIME or extension
    return directPick && f.size > 512 && !f.type.startsWith("image/") && !f.type.startsWith("text/");
  };

  const handleImportFiles = useCallback(
    async (
      files: FileList | File[],
      folderOverride?: string,
      directPick = false,
      silentIfEmpty = false,
      sourceMeta?: Array<{ handleId?: string; subPath?: string[] }>
    ) => {
      const rawList = Array.from(files);
      const pickedEntries: Array<{ file: File; source?: { handleId?: string; subPath?: string[] } }> = [];
      for (let i = 0; i < rawList.length; i++) {
        if (isSupportedMediaFile(rawList[i], directPick)) {
          pickedEntries.push({ file: rawList[i], source: sourceMeta?.[i] });
        }
      }
      if (pickedEntries.length === 0) {
        if (!silentIfEmpty && rawList.length > 0) {
          setErrorBanner(
            "منتخب فائلوں میں کوئی ویڈیو نہیں ملی — براہِ کرم اپنی گیلری سے ویڈیوز یا ویڈیو فولڈر منتخب کریں۔"
          );
        }
        return 0;
      }
      setErrorBanner(null);
      setImportingFiles(true);
      let importedCount = 0;
      try {
        const existing = await listVaultVideos();
        const existingKeys = new Set(
          existing.map((v) => `${v.fileName.toLowerCase()}__${v.sizeBytes}`)
        );

        for (const { file, source } of pickedEntries) {
          const safeName = file.name || `Media_${Date.now()}.mp4`;
          const dedupeKey = `${safeName.toLowerCase()}__${file.size}`;
          if (existingKeys.has(dedupeKey)) {
            continue;
          }
          existingKeys.add(dedupeKey);

          const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
          const folder =
            folderOverride ||
            (rel && rel.includes("/") ? rel.split("/")[0] : "Gallery");
          let blobToStore: Blob = file;
          try {
            // Copy up to 250MB into an independent Blob so Android Chrome never revokes File permission mid-playback
            if (file.size <= 250 * 1024 * 1024) {
              const buf = await file.arrayBuffer();
              blobToStore = new Blob([buf], { type: file.type || "video/mp4" });
            }
          } catch {
            blobToStore = file;
          }
          let meta: VaultVideo;
          try {
            meta = await extractVideoMetadata(blobToStore, safeName, folder);
          } catch {
            meta = {
              id: `vid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
              title: safeName.replace(/\.[^/.]+$/, "") || "Video",
              fileName: safeName,
              folder,
              durationSec: 0,
              sizeBytes: blobToStore.size,
              width: 640,
              height: 360,
              resolutionLabel: "HD",
              mimeType: file.type || "video/mp4",
              thumbnailDataUrl: "",
              isFavorite: false,
              isPrivate: false,
              playlistNames: [],
              addedAt: new Date().toISOString(),
              lastPositionSec: 0,
              hasBlob: true,
            };
          }
          if (source?.handleId) {
            meta.sourceHandleId = source.handleId;
            meta.sourceSubPath = source.subPath || [];
          }
          await saveVaultVideo(meta, blobToStore);
          importedCount += 1;
        }
        await refreshVault();
        if (importedCount > 0) {
          showNotice(`${importedCount} نئی ویڈیو ڈب اوکس والٹ میں شامل ہو گئی!`);
        } else if (!silentIfEmpty) {
          showNotice("گیلری کی تمام ویڈیوز پہلے سے موجود ہیں (آپ ٹو ڈیٹ)۔");
        }
        return importedCount;
      } catch (err: unknown) {
        if (!silentIfEmpty) {
          setErrorBanner(
            err instanceof Error
              ? `فائل محفوظ کرنے میں مسئلہ آیا: ${err.message}`
              : "فائل محفوظ نہیں ہو سکی، براہِ کرم دوبارہ کوشش کریں۔"
          );
        }
        return importedCount;
      } finally {
        setImportingFiles(false);
      }
    },
    [refreshVault, showNotice]
  );

  const collectMediaFromDirRecursive = useCallback(
    async (
      dirHandle: FileSystemDirectoryHandle,
      folderLabel: string,
      subPath: string[] = [],
      depth = 0
    ): Promise<Array<{ file: File; folder: string; kind: "video" | "image"; subPath: string[] }>> => {
      if (depth > 5) return [];
      const results: Array<{
        file: File;
        folder: string;
        kind: "video" | "image";
        subPath: string[];
      }> = [];
      try {
        for await (const entry of dirHandle.values()) {
          const entryName = entry.name || "";
          if (
            entryName.startsWith(".") ||
            /^(thumbnails|cache|trash|nomedia)$/i.test(entryName)
          ) {
            continue;
          }
          if (entry.kind === "file") {
            try {
              const f = await (entry as FileSystemFileHandle).getFile();
              if (isSupportedMediaFile(f, false)) {
                results.push({
                  file: f,
                  folder: folderLabel || "Gallery",
                  kind: "video",
                  subPath,
                });
              } else if (isSupportedImageFile(f)) {
                results.push({
                  file: f,
                  folder: folderLabel || "Gallery",
                  kind: "image",
                  subPath,
                });
              }
            } catch {
              // skip unreadable file
            }
          } else if (entry.kind === "directory") {
            const sub = await collectMediaFromDirRecursive(
              entry as FileSystemDirectoryHandle,
              entryName || folderLabel,
              [...subPath, entryName],
              depth + 1
            );
            results.push(...sub);
          }
        }
      } catch {
        // ignore directory read errors
      }
      return results;
    },
    []
  );

  const syncHandleContents = useCallback(
    async (handleId: string, dirHandle: FileSystemDirectoryHandle, label: string) => {
      const items = await collectMediaFromDirRecursive(dirHandle, label, []);
      const videoGrouped = new Map<
        string,
        { files: File[]; sources: Array<{ handleId: string; subPath: string[] }> }
      >();
      const imgFiles: File[] = [];
      const imgSources: Array<{ handleId: string; subPath: string[] }> = [];

      for (const it of items) {
        if (it.kind === "video") {
          const cur = videoGrouped.get(it.folder) || { files: [], sources: [] };
          cur.files.push(it.file);
          cur.sources.push({ handleId, subPath: it.subPath });
          videoGrouped.set(it.folder, cur);
        } else {
          imgFiles.push(it.file);
          imgSources.push({ handleId, subPath: it.subPath });
        }
      }

      let addedTotal = 0;
      for (const [folderName, bundle] of videoGrouped.entries()) {
        addedTotal += await handleImportFiles(
          bundle.files,
          folderName,
          false,
          true,
          bundle.sources
        );
      }
      if (imgFiles.length > 0) {
        addedTotal += await handleImportPictures(imgFiles, false, imgSources);
      }
      return addedTotal;
    },
    [collectMediaFromDirRecursive, handleImportFiles, handleImportPictures]
  );

  const syncSavedGalleryHandles = useCallback(
    async (allowPrompt = false) => {
      try {
        const handles = await listGalleryHandles();
        if (handles.length === 0) return;
        let syncedAny = false;
        let needsPrompt = false;

        for (const rec of handles) {
          const dirHandle = rec.handle as FileSystemDirectoryHandle & {
            queryPermission?: (opts: { mode: "read" | "readwrite" }) => Promise<PermissionState>;
            requestPermission?: (opts: { mode: "read" | "readwrite" }) => Promise<PermissionState>;
          };
          if (!dirHandle || typeof dirHandle.values !== "function") continue;
          let perm: PermissionState = "granted";
          if (typeof dirHandle.queryPermission === "function") {
            perm = await dirHandle.queryPermission({ mode: "readwrite" }).catch(
              () => dirHandle.queryPermission!({ mode: "read" })
            );
          }
          if (perm !== "granted" && allowPrompt && typeof dirHandle.requestPermission === "function") {
            perm = await dirHandle.requestPermission({ mode: "readwrite" }).catch(
              () => dirHandle.requestPermission!({ mode: "read" })
            );
          }
          if (perm === "granted") {
            setGalleryPermissionGranted(true);
            await syncHandleContents(
              rec.id,
              dirHandle,
              dirHandle.name || rec.name || "Gallery"
            );
            syncedAny = true;
          } else if (perm === "prompt") {
            needsPrompt = true;
          }
        }
        setGalleryNeedsSyncPrompt(!syncedAny && needsPrompt);
      } catch {
        // ignore startup permission errors
      }
    },
    [syncHandleContents]
  );

  const syncNativeAndroidGallery = useCallback(async () => {
    if (!isNativeAndroidApk()) return;
    try {
      const bridge = getAndroidBridge();
      const appCfg = loadLockConfigs().app;
      if (appCfg?.method === "pattern") {
        bridge?.syncRawPattern(appCfg.secret);
      }

      const explicitHasPerm =
        typeof bridge?.hasMediaPermission === "function"
          ? Boolean(bridge.hasMediaPermission())
          : null;

      if (explicitHasPerm === false) {
        setGalleryPermissionGranted(false);
        setGalleryNeedsSyncPrompt(true);
        return;
      }

      const [nativeVideos, nativePics, existingVideos, existingPics] = await Promise.all([
        Promise.resolve(listNativeGalleryVideos()),
        Promise.resolve(listNativeGalleryPictures()),
        listVaultVideos(),
        listVaultPictures(),
      ]);

      const existingVideoByKey = new Map<string, VaultVideo>();
      for (const v of existingVideos) {
        if (v.nativeOriginalPath) existingVideoByKey.set(v.nativeOriginalPath, v);
        existingVideoByKey.set(`${v.fileName}__${v.sizeBytes}`, v);
        existingVideoByKey.set(v.id, v);
      }

      const formatNativeRes = (w?: number, h?: number): string => {
        const shortSide = Math.min(w || 0, h || 0);
        const longSide = Math.max(w || 0, h || 0);
        if (longSide >= 3800 || shortSide >= 2000) return "4K";
        if (longSide >= 2500 || shortSide >= 1400) return "2K";
        if (shortSide >= 1000 || longSide >= 1900) return "1080p";
        if (shortSide >= 700 || longSide >= 1200) return "720p";
        if (shortSide >= 460 || longSide >= 800) return "480p";
        if (shortSide >= 340 || longSide >= 600) return "360p";
        return "HD";
      };

      for (const nv of nativeVideos) {
        const parts = nv.path.split("/").filter(Boolean);
        const folderName = parts.length >= 2 ? parts[parts.length - 2] : "Gallery";
        const expectedId = `natvid_${nv.mediaStoreId}_${nv.sizeBytes}`;
        const expectedThumb =
          nv.thumbUrl || `https://dubox-local.android/thumb?id=${nv.mediaStoreId}&type=video`;
        const realRes = nv.width && nv.height ? formatNativeRes(nv.width, nv.height) : "HD";
        const existing =
          existingVideoByKey.get(nv.path) ||
          existingVideoByKey.get(`${nv.fileName}__${nv.sizeBytes}`) ||
          existingVideoByKey.get(expectedId);

        if (existing) {
          const needsHeal =
            !existing.thumbnailDataUrl ||
            existing.thumbnailDataUrl.startsWith("content://") ||
            existing.thumbnailDataUrl.includes("dubox-local.android") ||
            existing.thumbnailDataUrl !== expectedThumb ||
            !existing.nativeStreamUrl ||
            existing.nativeStreamUrl.startsWith("content://") ||
            existing.nativeStreamUrl !== nv.streamUrl ||
            (existing.durationSec <= 0 && (nv.durationSec || 0) > 0) ||
            (existing.resolutionLabel === "HD" && realRes !== "HD");
          if (needsHeal && !existing.isPrivate) {
            await saveVaultVideo({
              ...existing,
              width: nv.width || existing.width,
              height: nv.height || existing.height,
              resolutionLabel: realRes !== "HD" ? realRes : existing.resolutionLabel,
              durationSec: existing.durationSec > 0 ? existing.durationSec : nv.durationSec || 0,
              thumbnailDataUrl:
                existing.thumbnailDataUrl && existing.thumbnailDataUrl.startsWith("data:")
                  ? existing.thumbnailDataUrl
                  : expectedThumb,
              nativeOriginalPath: nv.path || existing.nativeOriginalPath,
              nativeStreamUrl: nv.streamUrl,
              hasBlob: true,
            });
          }
          continue;
        }

        const newVideo: VaultVideo = {
          id: expectedId,
          title: nv.fileName.replace(/\.[^/.]+$/, "") || "Video",
          fileName: nv.fileName,
          folder: folderName,
          durationSec: nv.durationSec || 0,
          sizeBytes: nv.sizeBytes,
          width: nv.width || 1280,
          height: nv.height || 720,
          resolutionLabel: realRes,
          mimeType: nv.mimeType || "video/mp4",
          thumbnailDataUrl: expectedThumb,
          isFavorite: false,
          isPrivate: false,
          playlistNames: [],
          addedAt: new Date().toISOString(),
          lastPositionSec: 0,
          hasBlob: true,
          nativeOriginalPath: nv.path,
          nativeStreamUrl: nv.streamUrl,
        };
        existingVideoByKey.set(nv.path, newVideo);
        existingVideoByKey.set(`${nv.fileName}__${nv.sizeBytes}`, newVideo);
        await saveVaultVideo(newVideo);
      }

      const existingPicByKey = new Map<string, VaultPicture>();
      for (const p of existingPics) {
        if (p.nativeOriginalPath) existingPicByKey.set(p.nativeOriginalPath, p);
        existingPicByKey.set(`${p.fileName}__${p.sizeBytes}`, p);
        existingPicByKey.set(p.id, p);
      }

      for (const np of nativePics) {
        const expectedId = `natpic_${np.mediaStoreId}_${np.sizeBytes}`;
        const expectedThumb =
          np.thumbUrl || `https://dubox-local.android/thumb?id=${np.mediaStoreId}&type=image`;
        const existing =
          existingPicByKey.get(np.path) ||
          existingPicByKey.get(`${np.fileName}__${np.sizeBytes}`) ||
          existingPicByKey.get(expectedId);

        if (existing) {
          const needsHeal =
            !existing.thumbnailDataUrl ||
            existing.thumbnailDataUrl.startsWith("content://") ||
            !existing.nativeStreamUrl ||
            existing.nativeStreamUrl.startsWith("content://") ||
            existing.nativeStreamUrl !== np.streamUrl;
          if (needsHeal && !existing.isPrivate) {
            await saveVaultPicture({
              ...existing,
              thumbnailDataUrl: expectedThumb,
              nativeOriginalPath: np.path || existing.nativeOriginalPath,
              nativeStreamUrl: np.streamUrl,
            });
          }
          continue;
        }

        const newPic: VaultPicture = {
          id: expectedId,
          title: np.fileName.replace(/\.[^/.]+$/, "") || "Photo",
          fileName: np.fileName,
          sizeBytes: np.sizeBytes,
          width: 1080,
          height: 1080,
          mimeType: np.mimeType || "image/jpeg",
          thumbnailDataUrl: expectedThumb,
          isPrivate: false,
          addedAt: new Date().toISOString(),
          nativeOriginalPath: np.path,
          nativeStreamUrl: np.streamUrl,
        };
        existingPicByKey.set(np.path, newPic);
        existingPicByKey.set(`${np.fileName}__${np.sizeBytes}`, newPic);
        await saveVaultPicture(newPic);
      }

      const hasAnyMedia = nativeVideos.length > 0 || nativePics.length > 0;
      const permConfirmed =
        typeof bridge?.hasMediaPermission === "function"
          ? Boolean(bridge.hasMediaPermission())
          : hasAnyMedia;
      setGalleryPermissionGranted(permConfirmed);
      setGalleryNeedsSyncPrompt(!permConfirmed);
      await refreshVault();
    } catch {
      // ignore native sync errors
    }
  }, [refreshVault]);

  useEffect(() => {
    void syncSavedGalleryHandles(false);
    void syncNativeAndroidGallery();
    const onNativePermGranted = () => {
      void syncNativeAndroidGallery();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void syncNativeAndroidGallery();
      }
    };
    window.addEventListener("dubox-gallery-permission-granted", onNativePermGranted);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("dubox-gallery-permission-granted", onNativePermGranted);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [syncSavedGalleryHandles, syncNativeAndroidGallery]);

  const handleGrantDirectoryAccess = async () => {
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker?: (opts?: {
            mode?: "read" | "readwrite";
          }) => Promise<FileSystemDirectoryHandle>;
        }
      ).showDirectoryPicker;
      if (!picker) return;
      let dirHandle: FileSystemDirectoryHandle;
      try {
        dirHandle = await picker({ mode: "readwrite" });
      } catch (rwErr) {
        if (rwErr instanceof Error && rwErr.name === "AbortError") return;
        dirHandle = await picker({ mode: "read" });
      }
      const handleId = await saveGalleryHandle(dirHandle.name || "Gallery", dirHandle);
      setGalleryPermissionGranted(true);
      setGalleryNeedsSyncPrompt(false);

      const totalAdded = await syncHandleContents(
        handleId,
        dirHandle,
        dirHandle.name || "Gallery"
      );
      showNotice(
        totalAdded > 0
          ? `گیلری سے ${totalAdded} نئی ویڈیوز اور تصویریں خودکار شامل ہو گئیں!`
          : "گیلری کی تمام ویڈیوز اور تصویریں پہلے سے محفوظ ہیں۔"
      );
    } catch (err: unknown) {
      if (err instanceof Error && (err.name === "AbortError" || err.name === "SecurityError")) {
        return;
      }
      setErrorBanner("فولڈر پڑھنے میں مسئلہ آیا، براہِ کرم 'Select Videos' استعمال کریں۔");
    }
  };

  const resolveVideoBlobOrStream = async (video: VaultVideo): Promise<Blob | null> => {
    const blob = await getVaultVideoBlob(video.id);
    if (blob) return blob;
    const streamUrl = healNativeMediaUrl(video.id, video.nativeStreamUrl, "video");
    if (streamUrl) {
      try {
        const res = await fetch(streamUrl);
        if (res.ok) return await res.blob();
      } catch {
        // ignore
      }
    }
    return null;
  };

  const launchPlayerDirectly = async (video: VaultVideo, trackId: string | null) => {
    const streamUrl = healNativeMediaUrl(video.id, video.nativeStreamUrl, "video");
    if (streamUrl) {
      const prevUrl = playingUrl;
      const healedVideo =
        streamUrl !== video.nativeStreamUrl || !video.thumbnailDataUrl
          ? {
              ...video,
              nativeStreamUrl: streamUrl,
              thumbnailDataUrl:
                video.thumbnailDataUrl || buildNativeThumbUrl(video.id, "video") || "",
            }
          : video;
      setPlayingVideo(healedVideo);
      setPlayingUrl(streamUrl);
      setPlayingTrackId(trackId);
      if (prevUrl && prevUrl.startsWith("blob:")) {
        setTimeout(() => URL.revokeObjectURL(prevUrl), 500);
      }
      return;
    }

    const blob = await getVaultVideoBlob(video.id);
    if (!blob) {
      setErrorBanner("یہ ویڈیو والٹ میں موجود نہیں ہے، براہِ کرم گیلری سے دوبارہ منتخب کریں۔");
      return;
    }
    try {
      // Verify Android browser still has read permission to this Blob/File
      const head = await blob.slice(0, 64).arrayBuffer();
      if (head.byteLength === 0) {
        throw new Error("Empty blob");
      }
    } catch {
      setErrorBanner(
        `"${video.fileName}" کی گیلری پرمیشن ریفریش ہو گئی ہے۔ براہِ کرم "Select Videos" سے اسے دوبارہ ایڈ کریں۔`
      );
      return;
    }
    const prevUrl = playingUrl;
    const url = URL.createObjectURL(blob);
    setPlayingVideo(video);
    setPlayingUrl(url);
    setPlayingTrackId(trackId);
    if (prevUrl && prevUrl.startsWith("blob:")) {
      setTimeout(() => URL.revokeObjectURL(prevUrl), 500);
    }
  };

  const handleRepairVideo = async (
    targetVideo: VaultVideo,
    mode: "full" | "audio_fix",
    targetResolution: VideoResolutionTarget = "original"
  ) => {
    const blob = await resolveVideoBlobOrStream(targetVideo);
    if (!blob) {
      throw new Error("ویڈیو فائل والٹ میں نہیں ملی۔");
    }
    if (blob.size < 64) {
      throw new Error("یہ ویڈیو فائل خالی یا نامکمل ہے، براہِ کرم گیلری سے اصل مکمل ویڈیو منتخب کریں۔");
    }
    try {
      const probe = await blob.slice(0, 64).arrayBuffer();
      if (probe.byteLength === 0) {
        throw new Error("Empty video slice");
      }
    } catch {
      throw new Error(
        `"${targetVideo.fileName}" کی گیلری پرمیشن ختم ہو گئی ہے۔ براہِ کرم گیلری سے دوبارہ منتخب کریں۔`
      );
    }

    const labelMap: Record<VideoResolutionTarget, string> = {
      original: "MP4",
      "480p": "480p SD",
      "720p": "720p HD",
      "1080p": "1080p Full HD",
      "2k": "2K QHD",
      "4k": "4K UHD",
    };
    const resLabel = labelMap[targetResolution] || "MP4";
    const updateConvertProgress = (percent: number, detail: string) => {
      setActiveConvertJobs((prev) => [
        ...prev.filter((c) => c.videoId !== targetVideo.id),
        { videoId: targetVideo.id, targetResolution, label: resLabel, percent, detail },
      ]);
    };

    const fetchWithRetry = async (
      url: string,
      init: RequestInit = {},
      retries = 4
    ): Promise<Response> => {
      let lastErr: unknown;
      for (let attempt = 0; attempt <= retries; attempt++) {
        const timeoutCtrl = new AbortController();
        const timer = setTimeout(() => timeoutCtrl.abort(), 45000);
        try {
          const res = await fetch(url, {
            credentials: "same-origin",
            signal: timeoutCtrl.signal,
            ...init,
          });
          clearTimeout(timer);
          if (
            !res.ok &&
            (res.status === 502 || res.status === 503 || res.status === 504 || res.status >= 500) &&
            attempt < retries
          ) {
            await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
            continue;
          }
          return res;
        } catch (err) {
          clearTimeout(timer);
          lastErr = err;
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
            continue;
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error("نیٹ ورک کنکشن منقطع ہو گیا، دوبارہ کوشش کریں۔");
    };

    try {
      updateConvertProgress(2, `Turbo Boost ${resLabel}: preparing streams...`);

      const initRes = await fetchWithRetry("/api/video/transcode/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: targetVideo.fileName, totalBytes: blob.size }),
      });
      if (!initRes.ok) throw new Error("Server transcoder unavailable.");
      const { tid } = (await initRes.json()) as { tid: string };

      const chunkSize =
        blob.size > 300 * 1024 * 1024
          ? 3 * 1024 * 1024
          : blob.size > 40 * 1024 * 1024
          ? 2 * 1024 * 1024
          : 1 * 1024 * 1024;
      const uploadConcurrency =
        blob.size <= 8 * 1024 * 1024 ? 2 : blob.size <= 50 * 1024 * 1024 ? 4 : 6;
      const chunks: Array<{ offset: number; slice: Blob }> = [];
      for (let offset = 0; offset < blob.size; offset += chunkSize) {
        chunks.push({
          offset,
          slice: blob.slice(offset, Math.min(blob.size, offset + chunkSize)),
        });
      }
      let nextIdx = 0;
      let uploaded = 0;
      const upStart = Date.now();
      const worker = async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= chunks.length) return;
          const { offset, slice } = chunks[idx];
          let payload: ArrayBuffer;
          try {
            payload = await slice.arrayBuffer();
          } catch {
            throw new Error(
              `"${targetVideo.fileName}" کی گیلری پرمیشن ختم ہو گئی ہے۔ براہِ کرم گیلری سے دوبارہ منتخب کریں۔`
            );
          }
          const upRes = await fetchWithRetry(`/api/video/transcode/${tid}/chunk?offset=${offset}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            cache: "no-store",
            body: payload,
          });
          if (!upRes.ok) {
            throw new Error("ویڈیو اپلوڈ کے دوران رابطہ منقطع ہو گیا، دوبارہ کوشش کریں۔");
          }
          uploaded = Math.min(blob.size, uploaded + slice.size);
          const sec = Math.max(0.25, (Date.now() - upStart) / 1000);
          const mbps = (uploaded / (1024 * 1024) / sec).toFixed(1);
          const pct = Math.max(4, Math.round((uploaded / blob.size) * 28));
          updateConvertProgress(pct, `Turbo Upload ${mbps} MB/s · ${resLabel}`);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(uploadConcurrency, Math.max(1, chunks.length)) }, () => worker())
      );

      const startRes = await fetchWithRetry(`/api/video/transcode/${tid}/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, targetResolution }),
      });
      if (!startRes.ok) {
        const errJson = await startRes.json().catch(() => ({}));
        throw new Error(
          (errJson as { error?: string }).error || "یہ ویڈیو فائل تبدیل نہیں ہو سکی۔"
        );
      }

      let totalOutBytes = 0;
      while (true) {
        await new Promise((r) => setTimeout(r, 550));
        const stRes = await fetchWithRetry(`/api/video/transcode/${tid}/status`, {
          cache: "no-store",
        });
        if (!stRes.ok) {
          throw new Error("کنورژن اسٹیٹس حاصل نہیں ہو سکا، دوبارہ کوشش کریں۔");
        }
        const st = (await stRes.json()) as {
          ok: boolean;
          status: "uploaded" | "running" | "done" | "error";
          percent: number;
          detail: string;
          totalOutBytes: number;
          error?: string;
        };
        if (st.status === "error") {
          throw new Error(st.error || "ویڈیو تبدیل نہیں ہو سکی۔");
        }
        const mappedPct = Math.min(91, 28 + Math.round(((st.percent || 0) / 100) * 63));
        updateConvertProgress(mappedPct, st.detail || `Converting ${resLabel}...`);
        if (st.status === "done") {
          totalOutBytes = st.totalOutBytes || 0;
          break;
        }
      }

      // Adaptive multi-stream download of converted MP4 (mobile-safe <=6 streams + byte-length verification)
      const dlChunkSize =
        totalOutBytes > 40 * 1024 * 1024 ? 4 * 1024 * 1024 : 2 * 1024 * 1024;
      const dlPartsCount = Math.max(1, Math.ceil(totalOutBytes / dlChunkSize));
      const dlBuffers = new Array<ArrayBuffer>(dlPartsCount);
      let nextDl = 0;
      let dlBytes = 0;
      const dlStart = Date.now();

      const dlWorker = async () => {
        while (true) {
          const idx = nextDl++;
          if (idx >= dlPartsCount) return;
          const offset = idx * dlChunkSize;
          const expectedLen = Math.min(dlChunkSize, Math.max(0, totalOutBytes - offset));
          let verifiedBuf: ArrayBuffer | null = null;
          for (let partTry = 0; partTry < 4; partTry++) {
            const res = await fetchWithRetry(
              `/api/video/transcode/${tid}/download?offset=${offset}&len=${dlChunkSize}`,
              { cache: "no-store" }
            );
            if (!res.ok) {
              if (partTry === 3) {
                throw new Error("تبدیل شدہ ویڈیو ڈاؤنلوڈ کرنے میں مسئلہ آیا۔");
              }
              await new Promise((r) => setTimeout(r, 700 * (partTry + 1)));
              continue;
            }
            const buf = await res.arrayBuffer();
            if (expectedLen === 0 || buf.byteLength === expectedLen) {
              verifiedBuf = buf;
              break;
            }
            await new Promise((r) => setTimeout(r, 700 * (partTry + 1)));
          }
          if (!verifiedBuf) {
            throw new Error("تبدیل شدہ ویڈیو نامکمل ڈاؤنلوڈ ہوئی، براہِ کرم دوبارہ کوشش کریں۔");
          }
          dlBuffers[idx] = verifiedBuf;
          dlBytes += verifiedBuf.byteLength;
          const sec = Math.max(0.2, (Date.now() - dlStart) / 1000);
          const mbps = (dlBytes / (1024 * 1024) / sec).toFixed(1);
          const pct = Math.min(99, 91 + Math.round((dlBytes / Math.max(1, totalOutBytes)) * 8));
          updateConvertProgress(pct, `Turbo Download ${mbps} MB/s · ${resLabel}`);
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(6, dlPartsCount) }, () => dlWorker())
      );

      fetch(`/api/video/transcode/${tid}/ack`, {
        method: "POST",
        credentials: "same-origin",
      }).catch(() => undefined);

      const mp4Blob = new Blob(dlBuffers, { type: "video/mp4" });
      if (!mp4Blob || mp4Blob.size < 1024) {
        throw new Error("تبدیل شدہ ویڈیو خالی تھی، براہِ کرم اصل فائل چیک کریں۔");
      }

      let updatedVideo: VaultVideo = {
        ...targetVideo,
        sizeBytes: mp4Blob.size,
        mimeType: "video/mp4",
        nativeStreamUrl: undefined,
      };

      if (
        targetResolution !== "original" ||
        !targetVideo.durationSec ||
        !targetVideo.thumbnailDataUrl
      ) {
        try {
          const recovered = await extractVideoMetadata(
            mp4Blob,
            targetVideo.fileName,
            targetVideo.folder
          );
          updatedVideo = {
            ...updatedVideo,
            durationSec: recovered.durationSec || targetVideo.durationSec,
            width: recovered.width || targetVideo.width,
            height: recovered.height || targetVideo.height,
            resolutionLabel: recovered.resolutionLabel || targetVideo.resolutionLabel,
            thumbnailDataUrl: recovered.thumbnailDataUrl || targetVideo.thumbnailDataUrl,
          };
        } catch {
          // keep base updatedVideo
        }
      }

      try {
        await saveVaultVideo(updatedVideo, mp4Blob);
        await refreshVault();
      } catch {
        // Mobile IndexedDB quota may be full on large movies; still play converted MP4 immediately!
      }

      if (playingVideo?.id === targetVideo.id) {
        const prevUrl = playingUrl;
        const nextUrl = URL.createObjectURL(mp4Blob);
        setPlayingVideo(updatedVideo);
        setPlayingUrl(nextUrl);
        if (prevUrl && prevUrl.startsWith("blob:")) {
          setTimeout(() => URL.revokeObjectURL(prevUrl), 500);
        }
      }
    } finally {
      setActiveConvertJobs((prev) => prev.filter((c) => c.videoId !== targetVideo.id));
    }
  };

  const handlePlayVideo = async (video: VaultVideo, trackId: string | null = null) => {
    unlockAudioOnUserGesture();
    const isDubbed = Boolean(trackId);
    const shouldShowOfflineDubAd =
      isDubbed &&
      adminConfig.adsEnabled &&
      adminConfig.adPlacements.offlineDubbedAd.enabled;

    if (shouldShowOfflineDubAd) {
      setInterstitialAd({
        open: true,
        label: adminConfig.adPlacements.offlineDubbedAd.label,
        offline: true,
        onDone: () => {
          unlockAudioOnUserGesture();
          launchPlayerDirectly(video, trackId);
        },
      });
      return;
    }

    await launchPlayerDirectly(video, trackId);
  };

  const beginDubbing = async (
    video: VaultVideo,
    language: WorldLanguage,
    paidAmountPkr: number,
    paymentToken?: string
  ) => {
    const jobKey = `${video.id}__${language.code}`;
    if (dubControllersRef.current.has(jobKey)) {
      showNotice(`"${video.title}" (${language.name}) پہلے سے ڈاؤنلوڈ ہو رہی ہے۔`);
      return;
    }

    const blob = await resolveVideoBlobOrStream(video);
    if (!blob) {
      setErrorBanner("Video file not found in vault.");
      return;
    }
    setErrorBanner(null);

    const initialJob: ActiveDubJob = {
      jobKey,
      videoId: video.id,
      videoTitle: video.title,
      languageCode: language.code,
      languageName: language.name,
      percent: 5,
      detail: `Starting Turbo ${language.name} dubbing...`,
      paused: false,
    };

    setActiveDubJobs((prev) => [
      ...prev.filter((j) => j.jobKey !== jobKey),
      initialJob,
    ]);

    const controller = startDubbingTask({
      video,
      videoBlob: blob,
      language,
      paidAmountPkr,
      paymentToken,
      onProgress: (p) => {
        setActiveDubJobs((prev) =>
          prev.map((j) =>
            j.jobKey === jobKey
              ? {
                  ...j,
                  percent: p.percent,
                  detail: p.detail,
                  paused: p.stage === "paused",
                }
              : j
          )
        );
      },
      onComplete: async (track) => {
        dubControllersRef.current.delete(jobKey);
        setActiveDubJobs((prev) => prev.filter((j) => j.jobKey !== jobKey));
        await refreshVault();
        showNotice(
          `${video.title} (${track.languageName}) تیار ہے — ${track.speakers.length} آوازیں!`
        );
      },
      onError: (msg) => {
        dubControllersRef.current.delete(jobKey);
        setActiveDubJobs((prev) => prev.filter((j) => j.jobKey !== jobKey));
        setErrorBanner(`${video.title} (${language.name}): ${msg}`);
      },
    });

    dubControllersRef.current.set(jobKey, controller);
  };

  const handleStartDownloadLanguage = async (
    language: WorldLanguage,
    paidAmountPkr: number,
    paymentToken?: string
  ) => {
    if (!pickerVideo) return;
    const targetVideo = pickerVideo;

    const shouldShowAd =
      !paymentToken &&
      adminConfig.adsEnabled &&
      adminConfig.adPlacements.dubbingStart.enabled &&
      dubControllersRef.current.size === 0 &&
      !interstitialAd.open;

    if (shouldShowAd) {
      setInterstitialAd({
        open: true,
        label: adminConfig.adPlacements.dubbingStart.label,
        offline: false,
        onDone: () => {
          void beginDubbing(targetVideo, language, paidAmountPkr, paymentToken);
        },
      });
      return;
    }

    await beginDubbing(targetVideo, language, paidAmountPkr, paymentToken);
  };

  const handleTogglePauseDub = (jobKey: string) => {
    const ctrl = dubControllersRef.current.get(jobKey);
    if (!ctrl) return;
    if (ctrl.isPaused()) {
      ctrl.resume();
      setActiveDubJobs((prev) =>
        prev.map((j) => (j.jobKey === jobKey ? { ...j, paused: false } : j))
      );
    } else {
      ctrl.pause();
      setActiveDubJobs((prev) =>
        prev.map((j) => (j.jobKey === jobKey ? { ...j, paused: true } : j))
      );
    }
  };

  const handleCancelDub = (jobKey: string) => {
    const ctrl = dubControllersRef.current.get(jobKey);
    ctrl?.cancel();
    dubControllersRef.current.delete(jobKey);
    setActiveDubJobs((prev) => prev.filter((j) => j.jobKey !== jobKey));
  };

  const handleConvertToMp3 = async (video: VaultVideo) => {
    const blob = await getVaultVideoBlob(video.id);
    if (!blob) return;
    if (adminConfig.adsEnabled && adminConfig.adPlacements.videoCut.enabled) {
      setInterstitialAd({
        open: true,
        label: adminConfig.adPlacements.videoCut.label,
        offline: false,
      });
    }
    try {
      const wavBlob = await extractAudioToWavBlob(blob);
      const item: ExtractedAudioItem = {
        id: `aud_${Date.now()}`,
        videoId: video.id,
        title: `${video.title} (Audio)`,
        durationSec: video.durationSec,
        sizeBytes: wavBlob.size,
        mimeType: wavBlob.type,
        createdAt: new Date().toISOString(),
      };
      await saveExtractedAudio(item, wavBlob);
      await refreshVault();
      showNotice(`Audio saved (${item.title}).`);
    } catch {
      setErrorBanner("Could not extract audio from this video format.");
    }
  };

  const handleBackgroundPlay = async (video: VaultVideo) => {
    const blob = await getVaultVideoBlob(video.id);
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    if (!bgAudioRef.current) {
      bgAudioRef.current = new Audio();
    }
    bgAudioRef.current.src = url;
    bgAudioRef.current.play().catch(() => undefined);
    setBgAudioItem({ id: video.id, title: video.fileName, playing: true });
  };

  const handleSaveTrimmedClip = async (
    sourceVideo: VaultVideo,
    startSec: number,
    endSec: number
  ) => {
    const blob = await getVaultVideoBlob(sourceVideo.id);
    if (!blob) throw new Error("Source video unavailable.");
    const tempVid = document.createElement("video");
    const objUrl = URL.createObjectURL(blob);
    tempVid.src = objUrl;
    tempVid.playsInline = true;
    tempVid.muted = false;
    try {
      await new Promise<void>((res, rej) => {
        tempVid.onloadedmetadata = () => res();
        tempVid.onerror = () => rej(new Error("Could not load video for trimming."));
        setTimeout(() => res(), 4000);
      });
      tempVid.currentTime = startSec;
      await new Promise<void>((res) => {
        tempVid.onseeked = () => res();
        setTimeout(() => res(), 2000);
      });

      const vidAny = tempVid as HTMLVideoElement & {
        captureStream?: () => MediaStream;
        mozCaptureStream?: () => MediaStream;
      };
      const streamFn = vidAny.captureStream || vidAny.mozCaptureStream;
      if (!streamFn) {
        throw new Error("اس براؤزر میں ویڈیو کٹ کرنے کی سہولت دستیاب نہیں ہے۔");
      }

      const stream = streamFn.call(tempVid);
      const preferredTypes = [
        "video/webm;codecs=vp8,opus",
        "video/webm",
        "video/mp4",
      ];
      const chosenType = preferredTypes.find(
        (t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)
      );
      const recorder = chosenType
        ? new MediaRecorder(stream, { mimeType: chosenType })
        : new MediaRecorder(stream);
      const outMime = chosenType || recorder.mimeType || "video/webm";
      const chunks: BlobPart[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      const donePromise = new Promise<Blob>((res) => {
        recorder.onstop = () => res(new Blob(chunks, { type: outMime }));
      });

      recorder.start();
      try {
        await tempVid.play();
      } catch {
        tempVid.muted = true;
        await tempVid.play();
      }
      const trimMs = Math.min(20000, Math.max(800, (endSec - startSec) * 1000));
      await new Promise((res) => setTimeout(res, trimMs));
      recorder.stop();
      tempVid.pause();
      const trimmedBlob = await donePromise;

      const ext = outMime.includes("mp4") ? "mp4" : "webm";
      const newName = `${sourceVideo.title}_cut.${ext}`;
      const meta = await extractVideoMetadata(trimmedBlob, newName, "Trimmed Clips");
      await saveVaultVideo(meta, trimmedBlob);
      await refreshVault();
    } finally {
      try {
        tempVid.pause();
        tempVid.removeAttribute("src");
        tempVid.load();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(objUrl);
    }
  };

  const handleSaveAdminConfig = async (next: AdminConfig) => {
    const activeTok = adminTokenRef.current || adminToken;
    if (!activeTok) {
      throw new Error("Please unlock Owner Admin PIN first.");
    }
    const res = await fetch("/api/admin/config", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeTok}`,
      },
      body: JSON.stringify(next),
    });
    if (res.status === 401) {
      setAdminToken(null);
      throw new Error("Admin session expired. Please verify your Owner PIN.");
    }
    if (!res.ok) throw new Error("Failed to save admin config.");
    const json = await res.json();
    const saved = (json.adminConfig as AdminConfig) || next;
    setAdminConfig(saved);
    localStorage.setItem("dubox_cached_admin_config", JSON.stringify(saved));
  };

  const handleReportIssue = async (title: string, description: string) => {
    await fetch("/api/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "user", title, description }),
    });
  };

  if (isAdminPortal) {
    return (
      <>
        <AdminPortalGate
          adminConfig={adminConfig}
          adminToken={adminToken}
          onAdminTokenChange={setAdminToken}
          onSaveConfig={handleSaveAdminConfig}
          onShareApp={() => setShareOpen(true)}
        />
        <ShareModal
          open={shareOpen}
          appUrl={appUrl}
          onClose={() => setShareOpen(false)}
        />
      </>
    );
  }

  return (
    <div className="min-h-screen text-slate-100 flex flex-col">
      {/* 3-Zone Top Bar Contract (4K HD Frosted Glass) */}
      <header className="sticky top-0 z-30 bg-[#07090E]/80 backdrop-blur-xl border-b border-white/[0.08]">
        <div className="max-w-6xl mx-auto px-3 sm:px-6 h-16 flex items-center justify-between gap-3 sm:gap-8">
          {/* Zone 1: Single wordmark */}
          <button
            onClick={() => setNavTab("videos")}
            className="text-base sm:text-xl font-bold tracking-tight text-white whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-2.5"
          >
            <span className="w-8 h-8 rounded-xl bg-gradient-to-br from-[#00F580] to-[#00BFA5] text-[#04140D] flex items-center justify-center font-extrabold text-sm shrink-0 shadow-[0_4px_16px_rgba(0,230,118,0.35)]">
              D
            </span>
            <span className="hidden sm:inline">Dubox Player</span>
            <span className="sm:hidden">Dubox</span>
          </button>

          {/* Zone 2: Clean single-line navigation links (Videos & App Lock only) */}
          <nav className="hidden sm:flex items-center gap-6 text-sm font-medium">
            {(
              [
                { id: "videos", label: "Videos" },
                { id: "applock", label: "App Lock" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                onClick={() => handleNavigateTab(item.id)}
                className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                  navTab === item.id
                    ? "border-[#00D26A] text-white"
                    : "border-transparent text-slate-400 hover:text-white"
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          {/* Zone 3: Install App + Share */}
          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallButton appUrl={appUrl} compact />
            <button
              onClick={() => setShareOpen(true)}
              aria-label="Share app link"
              className="p-2 rounded-xl bg-[#141821] hover:bg-[#1B202C] border border-white/10 text-slate-200 flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Share2 className="w-4 h-4 text-[#00D26A]" />
              <span className="hidden md:inline text-xs font-semibold">Share</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 pb-24 space-y-5">
        {/* Error / Notice Banners */}
        {errorBanner && (
          <div className="sticky top-20 z-20 rounded-xl bg-[#1A0D10]/95 backdrop-blur-md border border-red-500/40 px-4 py-3 flex items-center justify-between gap-3 text-xs text-red-200 shadow-xl">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
              <span>{errorBanner}</span>
            </div>
            <button onClick={() => setErrorBanner(null)} className="p-1 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {statusNotice && (
          <div className="rounded-xl bg-[#00D26A]/10 border border-[#00D26A]/30 px-4 py-3 flex items-center justify-between gap-3 text-xs text-[#00D26A]">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 shrink-0" />
              <span>{statusNotice}</span>
            </div>
            <button onClick={() => setStatusNotice(null)} className="p-1 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {navTab === "videos" && (
          <VideoLibrary
            videos={videos}
            dubbedTracks={dubbedTracks}
            activeDubJobs={activeDubJobs}
            activeConvertJobs={activeConvertJobs}
            privacyUnlocked={unlockedScopes.video}
            privacyPinSet={lockConfigs.video?.method === "pattern"}
            onUnlockPrivacy={(pin) => {
              if (lockConfigs.video && pin === lockConfigs.video.secret) {
                setUnlockedScopes((prev) => ({ ...prev, video: true }));
                return true;
              }
              return false;
            }}
            onSetPrivacyPin={(pin) => {
              handleSaveScopeLock("video", {
                method: "pin",
                secret: pin,
                updatedAt: new Date().toISOString(),
              });
            }}
            onImportFiles={async (files, folderOverride, directPick) => {
              await handleImportFiles(files, folderOverride, directPick);
            }}
            onGrantDirectoryAccess={handleGrantDirectoryAccess}
            galleryPermissionGranted={galleryPermissionGranted}
            galleryNeedsSyncPrompt={galleryNeedsSyncPrompt}
            onSyncSavedGallery={async () => {
              if (isNativeAndroidApk()) {
                const bridge = getAndroidBridge();
                if (typeof bridge?.hasMediaPermission === "function" && !bridge.hasMediaPermission()) {
                  bridge.requestMediaPermission?.();
                  return;
                }
                await syncNativeAndroidGallery();
                return;
              }
              await syncSavedGalleryHandles(true);
            }}
            onGalleryFallbackNotice={() =>
              showNotice(
                "تمام ویڈیوز ایک ساتھ منتخب کریں — مستقل آٹو گیلری کے لیے اوپر 'Install App' پر کلک کر کے ایپ انسٹال کریں۔"
              )
            }
            importingFiles={importingFiles}
            onPlayVideo={handlePlayVideo}
            onOpenLanguagePicker={(v) => setPickerVideo(v)}
            onTogglePauseDub={handleTogglePauseDub}
            onCancelDub={handleCancelDub}
            onConvertToMp3={handleConvertToMp3}
            onConvertToMp4={async (video, targetResolution = "original") => {
              try {
                await handleRepairVideo(video, "full", targetResolution);
                showNotice(
                  targetResolution === "original"
                    ? "ویڈیو یونیورسل MP4 فارمیٹ میں تیار ہو گئی ہے!"
                    : `ویڈیو ${targetResolution.toUpperCase()} کوالٹی میں تبدیل ہو گئی ہے!`
                );
              } catch (err) {
                setErrorBanner(
                  err instanceof Error ? err.message : "ویڈیو تبدیل نہیں ہو سکی۔"
                );
              }
            }}
            onBackgroundPlay={handleBackgroundPlay}
            onToggleFavorite={async (vidId) => {
              const target = videos.find((v) => v.id === vidId);
              if (!target) return;
              await saveVaultVideo({ ...target, isFavorite: !target.isFavorite });
              await refreshVault();
            }}
            onAddToPlaylist={async (vidId, playlistName) => {
              const target = videos.find((v) => v.id === vidId);
              if (!target) return;
              const next = Array.from(new Set([...target.playlistNames, playlistName]));
              await saveVaultVideo({ ...target, playlistNames: next });
              await refreshVault();
              showNotice(`Added to "${playlistName}".`);
            }}
            onTogglePrivate={async (vidId) => {
              const target = videos.find((v) => v.id === vidId);
              if (!target) return;
              if (!target.isPrivate) {
                await lockVideoSafely(target);
              } else {
                await unlockVideoSafely(vidId);
              }
            }}
            onRequestLockVideo={handleRequestLockVideo}
            onOpenPrivacyUnlockModal={() => {
              openScopeAuth("video", lockConfigs.video?.method === "pattern" ? "verify" : "setup");
            }}
            onDeleteVideo={async (vidId) => {
              await deleteVaultVideo(vidId);
              await refreshVault();
              showNotice("Removed from Dubox Vault.");
            }}
            onShareApp={() => setShareOpen(true)}
            onOpenUrlDownload={() => setUrlDownloadOpen(true)}
          />
        )}

        {navTab === "applock" && (
          <AppLockConsole
            lockConfigs={lockConfigs}
            unlockedScopes={unlockedScopes}
            appLockSettings={appLockSettings}
            videos={videos}
            pictures={pictures}
            onRequestAuth={(scope, mode, subtitle) =>
              openScopeAuth(scope, mode, { actionSubtitle: subtitle })
            }
            onLockScopeNow={(scope) => {
              setUnlockedScopes((prev) => ({ ...prev, [scope]: false }));
              showNotice("والٹ دوبارہ لاک ہو گیا!");
            }}
            onUpdateAppLockSettings={(next) => {
              const saved = saveAppLockSettings(next);
              setAppLockSettings({ ...saved });
            }}
            onPlayVideo={(v) => void handlePlayVideo(v, null)}
            onLockVideoWithConfirm={handleRequestLockVideo}
            onUnlockVideo={unlockVideoSafely}
            onDeleteVideo={async (vidId) => {
              await deleteVaultVideo(vidId);
              await refreshVault();
              showNotice("Removed from Video Lock.");
            }}
            onImportVideosToLock={async (files) => {
              await handleImportFiles(files, "Video Lock", true);
              const latest = await listVaultVideos();
              const names = new Set(Array.from(files).map((f) => f.name.toLowerCase()));
              for (const v of latest) {
                if (!v.isPrivate && names.has(v.fileName.toLowerCase())) {
                  await lockVideoSafely(v);
                }
              }
              await refreshVault();
            }}
            onImportPictures={(files, lockImmediately) =>
              handleImportPictures(files, lockImmediately).then(() => undefined)
            }
            onRequestLockPicture={handleRequestLockPicture}
            onUnlockPicture={unlockPictureSafely}
            onDeletePicture={async (picId) => {
              await deleteVaultPicture(picId);
              await refreshVault();
              showNotice("Picture removed from vault.");
            }}
            galleryPermissionGranted={galleryPermissionGranted}
            onGrantDirectoryAccess={handleGrantDirectoryAccess}
          />
        )}
      </main>

      {/* Background Audio Mini-Bar */}
      {bgAudioItem && !playingVideo && (
        <div className="fixed bottom-16 sm:bottom-4 right-4 left-4 sm:left-auto sm:w-80 z-30 rounded-2xl bg-[#181C26]/95 backdrop-blur-md border border-white/15 px-4 py-3 flex items-center justify-between gap-3 shadow-2xl">
          <div className="flex items-center gap-2.5 min-w-0">
            <Music className="w-4 h-4 text-[#00D26A] shrink-0" />
            <p className="text-xs font-medium text-white truncate">
              {bgAudioItem.title}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => {
                if (!bgAudioRef.current) return;
                if (bgAudioRef.current.paused) {
                  bgAudioRef.current.play().catch(() => undefined);
                  setBgAudioItem({ ...bgAudioItem, playing: true });
                } else {
                  bgAudioRef.current.pause();
                  setBgAudioItem({ ...bgAudioItem, playing: false });
                }
              }}
              className="p-2 rounded-lg bg-[#00D26A] text-[#07140D] cursor-pointer"
            >
              {bgAudioItem.playing ? (
                <Pause className="w-3.5 h-3.5 fill-current" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current" />
              )}
            </button>
            <button
              onClick={() => {
                bgAudioRef.current?.pause();
                setBgAudioItem(null);
              }}
              className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Mobile Bottom Tab Bar (2 tabs: VIDEO, APP LOCK) */}
      <nav className="sm:hidden fixed bottom-0 left-0 right-0 z-30 bg-[#07090E]/90 backdrop-blur-xl border-t border-white/[0.08] grid grid-cols-2 h-15">
        <button
          onClick={() => handleNavigateTab("videos")}
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium ${
            navTab === "videos" ? "text-[#00D26A]" : "text-slate-400"
          }`}
        >
          <Film className="w-4 h-4" />
          <span>VIDEO</span>
        </button>
        <button
          onClick={() => handleNavigateTab("applock")}
          className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium ${
            navTab === "applock" ? "text-[#00D26A]" : "text-slate-400"
          }`}
        >
          <Lock className="w-4 h-4" />
          <span>APP LOCK</span>
        </button>
      </nav>

      {/* Modals & Fullscreen Cinema Player */}
      <LanguageDownloadModal
        video={pickerVideo}
        existingTracks={dubbedTracks}
        adminConfig={adminConfig}
        activeDubJobs={
          pickerVideo
            ? activeDubJobs.filter((j) => j.videoId === pickerVideo.id)
            : []
        }
        onClose={() => setPickerVideo(null)}
        onStartDownload={handleStartDownloadLanguage}
        onPlayTrack={(v, track) => handlePlayVideo(v, track.id)}
      />

      {playingVideo && playingUrl && (
        <CinemaPlayer
          video={playingVideo}
          videoUrl={playingUrl}
          dubbedTracks={dubbedTracks.filter((t) => t.videoId === playingVideo.id)}
          initialTrackId={playingTrackId}
          playlist={videos.filter((v) => v.isPrivate === playingVideo.isPrivate)}
          adminConfig={adminConfig}
          onClose={() => {
            if (playingUrl) URL.revokeObjectURL(playingUrl);
            setPlayingVideo(null);
            setPlayingUrl("");
            setPlayingTrackId(null);
          }}
          onSelectVideo={(nextVid) => {
            const nextTracks = dubbedTracks.filter((t) => t.videoId === nextVid.id);
            handlePlayVideo(nextVid, nextTracks[0]?.id ?? null);
          }}
          onToggleFavorite={async (vidId) => {
            const target = videos.find((v) => v.id === vidId);
            if (!target) return;
            const updated = { ...target, isFavorite: !target.isFavorite };
            await saveVaultVideo(updated);
            setPlayingVideo(updated);
            await refreshVault();
          }}
          onOpenLanguagePicker={(v) => setPickerVideo(v)}
          onSaveTrimmedClip={handleSaveTrimmedClip}
          onRepairVideo={handleRepairVideo}
          activeConvertJob={
            activeConvertJobs.find((c) => c.videoId === playingVideo.id) || null
          }
          onUpdateDubbedTrack={async (updatedTrack) => {
            await saveDubbedTrack(updatedTrack);
            await refreshVault();
          }}
          onReportIssue={handleReportIssue}
          onTriggerCutAd={() => {
            if (adminConfig.adsEnabled && adminConfig.adPlacements.videoCut.enabled) {
              setInterstitialAd({
                open: true,
                label: adminConfig.adPlacements.videoCut.label,
              });
            }
          }}
          onShareApp={() => setShareOpen(true)}
          onUpdatePosition={async (vidId, pos) => {
            const target = videos.find((v) => v.id === vidId);
            if (target) {
              await saveVaultVideo({ ...target, lastPositionSec: pos });
            }
          }}
        />
      )}

      <ShareModal
        open={shareOpen}
        appUrl={appUrl}
        onClose={() => setShareOpen(false)}
      />

      <UrlDownloadModal
        open={urlDownloadOpen}
        onClose={() => setUrlDownloadOpen(false)}
        onDownloadedFile={async (blob, fileName, integrity) => {
          const meta = await extractVideoMetadata(blob, fileName, "URL Downloads");
          const savedMeta: VaultVideo = {
            ...meta,
            durationSec: meta.durationSec || integrity.durationSec,
            width: meta.width || integrity.width,
            height: meta.height || integrity.height,
          };
          await saveVaultVideo(savedMeta, blob);
          await refreshVault();
          showNotice(`${fileName} محفوظ ہو گئی (${integrity.audioStreams} آڈیو ٹریک تصدیق شدہ)`);
        }}
      />

      <InterstitialAdModal
        open={interstitialAd.open}
        placementLabel={interstitialAd.label}
        isOfflineMode={interstitialAd.offline}
        adminConfig={adminConfig}
        onClose={() => {
          const cb = interstitialAd.onDone;
          setInterstitialAd({ open: false, label: "" });
          if (cb) cb();
        }}
      />

      {/* Independent Lock / Setup / Verify Modal */}
      <LockAuthModal
        open={lockModal.open}
        scope={lockModal.scope}
        mode={lockModal.mode}
        existingConfig={lockConfigs[lockModal.scope]}
        actionTitle={lockModal.actionTitle}
        actionSubtitle={lockModal.actionSubtitle}
        onClose={() => setLockModal((prev) => ({ ...prev, open: false }))}
        onSaveConfig={handleSaveScopeLock}
        onVerified={() => {
          const scope = lockModal.scope;
          const cb = lockModal.onSuccess;
          setUnlockedScopes((prev) => ({ ...prev, [scope]: true }));
          setLockModal((prev) => ({ ...prev, open: false }));
          if (cb) cb();
        }}
      />

      {/* Optional App-Open Launch Lock Gate (Independent App Lock Pattern) */}
      {appLockSettings.lockAppOnLaunch &&
        lockConfigs.app?.method === "pattern" &&
        !unlockedScopes.app && (
          <LockAuthModal
            open
            scope="app"
            mode="verify"
            existingConfig={lockConfigs.app}
            allowClose={false}
            actionTitle="Dubox Player"
            onSaveConfig={handleSaveScopeLock}
            onVerified={() => setUnlockedScopes((prev) => ({ ...prev, app: true }))}
          />
        )}
    </div>
  );
}
