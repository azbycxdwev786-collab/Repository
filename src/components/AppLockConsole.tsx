import { useEffect, useRef, useState } from "react";
import {
  Check,
  Download,
  Film,
  Image as ImageIcon,
  KeyRound,
  Lock,
  LockOpen,
  Play,
  Search,
  Shield,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  buildNativeThumbUrl,
  getAndroidBridge,
  getAndroidPermissionStatus,
  getInstalledAndroidApps,
  healNativeMediaUrl,
  isNativeAndroidApk,
  type NativeAndroidPermissionStatus,
  type NativeInstalledApp,
} from "../lib/androidBridge";
import { formatBytes, formatDuration, getVaultPictureBlob } from "../lib/vault";
import type {
  AllLockConfigs,
  AppLockSettings,
  LockScope,
  VaultPicture,
  VaultVideo,
} from "../types/app";

interface AppLockConsoleProps {
  lockConfigs: AllLockConfigs;
  unlockedScopes: Record<LockScope, boolean>;
  appLockSettings: AppLockSettings;
  videos: VaultVideo[];
  pictures: VaultPicture[];
  onRequestAuth: (scope: LockScope, mode: "setup" | "verify" | "change", subtitle?: string) => void;
  onLockScopeNow: (scope: LockScope) => void;
  onUpdateAppLockSettings: (next: AppLockSettings) => void;
  onPlayVideo: (video: VaultVideo) => void;
  onLockVideoWithConfirm: (video: VaultVideo) => void;
  onUnlockVideo: (videoId: string) => Promise<void>;
  onDeleteVideo: (videoId: string) => Promise<void>;
  onImportVideosToLock: (files: FileList | File[]) => Promise<void>;
  onImportPictures: (files: FileList | File[], lockImmediately: boolean) => Promise<void>;
  onRequestLockPicture: (picture: VaultPicture) => void;
  onUnlockPicture: (pictureId: string) => Promise<void>;
  onDeletePicture: (pictureId: string) => Promise<void>;
  galleryPermissionGranted?: boolean;
  onGrantDirectoryAccess?: () => Promise<void>;
}

const SCOPE_CARDS: Array<{
  id: LockScope;
  title: string;
  icon: typeof ShieldCheck;
  badgeGrad: string;
  activeBorder: string;
}> = [
  {
    id: "app",
    title: "App Lock",
    icon: ShieldCheck,
    badgeGrad: "from-[#00E676] to-[#00BFA5] text-[#04140D]",
    activeBorder: "border-[#00E676] shadow-[0_0_28px_-8px_rgba(0,230,118,0.45)]",
  },
  {
    id: "video",
    title: "Video Lock",
    icon: Film,
    badgeGrad: "from-amber-400 to-orange-500 text-[#1C0E02]",
    activeBorder: "border-amber-400 shadow-[0_0_28px_-8px_rgba(251,191,36,0.4)]",
  },
  {
    id: "picture",
    title: "Picture Lock",
    icon: ImageIcon,
    badgeGrad: "from-sky-400 to-indigo-500 text-[#051024]",
    activeBorder: "border-sky-400 shadow-[0_0_28px_-8px_rgba(56,189,248,0.4)]",
  },
];

export function AppLockConsole({
  lockConfigs,
  unlockedScopes,
  appLockSettings,
  videos,
  pictures,
  onRequestAuth,
  onLockScopeNow,
  onUpdateAppLockSettings,
  onPlayVideo,
  onLockVideoWithConfirm,
  onUnlockVideo,
  onDeleteVideo,
  onImportVideosToLock,
  onImportPictures,
  onRequestLockPicture,
  onUnlockPicture,
  onDeletePicture,
  galleryPermissionGranted = false,
  onGrantDirectoryAccess,
}: AppLockConsoleProps) {
  const [activeScope, setActiveScope] = useState<LockScope>("app");
  const [appSearch, setAppSearch] = useState("");
  const [videoLockTab, setVideoLockTab] = useState<"locked" | "gallery">("gallery");
  const [pictureLockTab, setPictureLockTab] = useState<"locked" | "gallery">("gallery");
  const [brokenThumbIds, setBrokenThumbIds] = useState<Set<string>>(() => new Set());
  const [previewPic, setPreviewPic] = useState<{ pic: VaultPicture; url: string } | null>(null);
  const [picThumbUrls, setPicThumbUrls] = useState<Record<string, string>>({});
  const [nativePerms, setNativePerms] = useState<NativeAndroidPermissionStatus>(() =>
    getAndroidPermissionStatus()
  );
  const [installedApps, setInstalledApps] = useState<NativeInstalledApp[]>(() =>
    getInstalledAndroidApps()
  );

  const hasNativeAndroidLocker = isNativeAndroidApk();
  const canPickDirectory = (() => {
    try {
      return (
        typeof window !== "undefined" &&
        "showDirectoryPicker" in window &&
        window.self === window.top
      );
    } catch {
      return false;
    }
  })();

  useEffect(() => {
    if (!hasNativeAndroidLocker) return;
    const refreshNative = () => {
      setNativePerms(getAndroidPermissionStatus());
      setInstalledApps(getInstalledAndroidApps());
    };
    refreshNative();
    window.addEventListener("focus", refreshNative);
    return () => window.removeEventListener("focus", refreshNative);
  }, [hasNativeAndroidLocker, activeScope]);

  const picLockInputRef = useRef<HTMLInputElement | null>(null);
  const picGalleryInputRef = useRef<HTMLInputElement | null>(null);
  const vidDirectInputRef = useRef<HTMLInputElement | null>(null);

  const lockedVideos = videos.filter((v) => v.isPrivate);
  const unlockedVideos = videos.filter((v) => !v.isPrivate);
  const lockedPictures = pictures.filter((p) => p.isPrivate);
  const unlockedPictures = pictures.filter((p) => !p.isPrivate);

  useEffect(() => {
    let active = true;
    const urls: string[] = [];
    (async () => {
      const next: Record<string, string> = {};
      for (const p of pictures) {
        if (p.thumbnailDataUrl) {
          next[p.id] = p.thumbnailDataUrl.startsWith("data:")
            ? p.thumbnailDataUrl
            : healNativeMediaUrl(p.id, p.thumbnailDataUrl, "image") || p.thumbnailDataUrl;
        } else if (hasNativeAndroidLocker && p.id.startsWith("natpic_")) {
          const fallback = buildNativeThumbUrl(p.id, "image");
          if (fallback) next[p.id] = fallback;
        } else {
          const blob = await getVaultPictureBlob(p.id).catch(() => null);
          if (blob && active) {
            const u = URL.createObjectURL(blob);
            urls.push(u);
            next[p.id] = u;
          }
        }
      }
      if (active) setPicThumbUrls(next);
    })();
    return () => {
      active = false;
      for (const u of urls) URL.revokeObjectURL(u);
    };
  }, [pictures, hasNativeAndroidLocker]);

  const handleSelectScope = (scope: LockScope) => {
    setActiveScope(scope);
    const cfg = lockConfigs[scope];
    const hasPattern = Boolean(cfg && cfg.method === "pattern");
    if (!unlockedScopes[scope]) {
      onRequestAuth(scope, hasPattern ? "verify" : "setup");
    }
  };

  const openFullPicture = async (pic: VaultPicture) => {
    const blob = await getVaultPictureBlob(pic.id);
    if (blob) {
      const url = URL.createObjectURL(blob);
      setPreviewPic({ pic, url });
      return;
    }
    const healed = healNativeMediaUrl(pic.id, pic.nativeStreamUrl, "image");
    if (healed) {
      setPreviewPic({ pic, url: healed });
    }
  };

  const handleDownloadPicture = async (pic: VaultPicture) => {
    const blob = await getVaultPictureBlob(pic.id);
    if (blob) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = pic.fileName || `${pic.title}.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return;
    }
    if (pic.nativeStreamUrl) {
      const a = document.createElement("a");
      a.href = pic.nativeStreamUrl;
      a.download = pic.fileName || `${pic.title}.jpg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  };

  const currentConfig = lockConfigs[activeScope];
  const hasValidPattern = Boolean(currentConfig && currentConfig.method === "pattern");
  const isScopeUnlocked = unlockedScopes[activeScope];

  return (
    <div className="space-y-5">
      {/* Hidden File Pickers */}
      <input
        ref={picLockInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = "";
          if (files.length > 0) void onImportPictures(files, true);
        }}
      />
      <input
        ref={picGalleryInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = "";
          if (files.length > 0) void onImportPictures(files, false);
        }}
      />
      <input
        ref={vidDirectInputRef}
        type="file"
        accept="video/*,.mkv,.avi,.3gp,.mov,.webm"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = "";
          if (files.length > 0) void onImportVideosToLock(files);
        }}
      />

      {/* 3 Clean Flagship HD Lock Buttons Only */}
      <div className="grid grid-cols-3 gap-3">
        {SCOPE_CARDS.map((card) => {
          const Icon = card.icon;
          const cfg = lockConfigs[card.id];
          const hasPat = Boolean(cfg && cfg.method === "pattern");
          const isOpen = unlockedScopes[card.id];
          const isSelected = activeScope === card.id;

          return (
            <button
              key={card.id}
              type="button"
              onClick={() => handleSelectScope(card.id)}
              className={`hd-surface rounded-2xl p-4 sm:p-5 border transition-all cursor-pointer flex flex-col items-center justify-center gap-2.5 text-center ${
                isSelected
                  ? card.activeBorder
                  : "border-white/10 hover:border-white/25"
              }`}
            >
              <div
                className={`w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-gradient-to-br ${card.badgeGrad} flex items-center justify-center shadow-lg`}
              >
                <Icon className="w-6 h-6 sm:w-7 sm:h-7" />
              </div>
              <span className="text-xs sm:text-sm font-bold text-white tracking-tight">
                {card.title}
              </span>
              <span
                className={`w-2 h-2 rounded-full ${
                  !hasPat
                    ? "bg-slate-600"
                    : isOpen
                    ? "bg-[#00E676] shadow-[0_0_8px_#00E676]"
                    : "bg-amber-400"
                }`}
              />
            </button>
          );
        })}
      </div>

      {/* Locked / Setup Gate */}
      {!hasValidPattern ? (
        <div className="hd-surface rounded-3xl border border-white/10 p-10 text-center space-y-5">
          <div
            className={`w-16 h-16 mx-auto rounded-2xl bg-gradient-to-br ${
              SCOPE_CARDS.find((c) => c.id === activeScope)?.badgeGrad
            } flex items-center justify-center shadow-xl`}
          >
            <Lock className="w-7 h-7" />
          </div>
          <button
            type="button"
            onClick={() => onRequestAuth(activeScope, "setup")}
            className="px-6 py-3 rounded-2xl bg-gradient-to-r from-[#00E676] to-[#00BFA5] text-[#04140D] font-bold text-sm cursor-pointer shadow-lg"
          >
            {SCOPE_CARDS.find((c) => c.id === activeScope)?.title} Pattern
          </button>
        </div>
      ) : !isScopeUnlocked ? (
        <div className="hd-surface rounded-3xl border border-white/10 p-10 text-center space-y-5">
          <div
            className={`w-16 h-16 mx-auto rounded-2xl bg-gradient-to-br ${
              SCOPE_CARDS.find((c) => c.id === activeScope)?.badgeGrad
            } flex items-center justify-center shadow-xl`}
          >
            <Lock className="w-7 h-7" />
          </div>
          <button
            type="button"
            onClick={() => onRequestAuth(activeScope, "verify")}
            className="px-6 py-3 rounded-2xl bg-gradient-to-r from-[#00E676] to-[#00BFA5] text-[#04140D] font-bold text-sm cursor-pointer shadow-lg"
          >
            Unlock
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Minimal Action Strip */}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => onRequestAuth(activeScope, "change")}
              className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5 text-[#00E676]" />
              <span>Pattern</span>
            </button>
            <button
              type="button"
              onClick={() => onLockScopeNow(activeScope)}
              className="px-3.5 py-2 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-amber-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Lock</span>
            </button>
          </div>

          {/* 1. APP LOCK SECTION */}
          {activeScope === "app" && (
            <div className="space-y-3">
              {hasNativeAndroidLocker &&
                ((nativePerms.supportsUsageAccess && !nativePerms.usageAccess) ||
                  (nativePerms.supportsOverlay && !nativePerms.overlay) ||
                  (nativePerms.supportsAllFiles && !nativePerms.allFiles)) && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {nativePerms.supportsUsageAccess && !nativePerms.usageAccess && (
                      <button
                        type="button"
                        onClick={() => getAndroidBridge()?.requestUsageAccessPermission()}
                        className="px-3.5 py-2.5 rounded-xl bg-[#00E676]/15 border border-[#00E676]/40 text-[#00E676] text-xs font-bold cursor-pointer"
                      >
                        Usage Access
                      </button>
                    )}
                    {nativePerms.supportsOverlay && !nativePerms.overlay && (
                      <button
                        type="button"
                        onClick={() => getAndroidBridge()?.requestOverlayPermission()}
                        className="px-3.5 py-2.5 rounded-xl bg-[#00E676]/15 border border-[#00E676]/40 text-[#00E676] text-xs font-bold cursor-pointer"
                      >
                        Overlay Lock
                      </button>
                    )}
                    {nativePerms.supportsAllFiles && !nativePerms.allFiles && (
                      <button
                        type="button"
                        onClick={() => getAndroidBridge()?.requestAllFilesPermission()}
                        className="px-3.5 py-2.5 rounded-xl bg-sky-500/15 border border-sky-400/40 text-sky-300 text-xs font-bold cursor-pointer"
                      >
                        Gallery Access
                      </button>
                    )}
                  </div>
                )}

              {hasNativeAndroidLocker && (
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={appSearch}
                    onChange={(e) => setAppSearch(e.target.value)}
                    placeholder="Search apps..."
                    className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-[#0D111A] border border-white/10 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]"
                  />
                </div>
              )}

              {hasNativeAndroidLocker && installedApps.length > 0 && (
                <div className="hd-surface rounded-2xl border border-white/10 overflow-hidden divide-y divide-white/[0.06]">
                  {installedApps
                    .filter((a) =>
                      !appSearch.trim()
                        ? true
                        : a.name.toLowerCase().includes(appSearch.trim().toLowerCase())
                    )
                    .map((app) => (
                      <div
                        key={app.packageName}
                        className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-white/[0.02]"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          {app.iconDataUrl ? (
                            <img
                              src={app.iconDataUrl}
                              alt={app.name}
                              className="w-9 h-9 rounded-xl object-cover shrink-0"
                            />
                          ) : (
                            <div className="w-9 h-9 rounded-xl bg-white/5 text-slate-400 flex items-center justify-center shrink-0">
                              <Shield className="w-4 h-4" />
                            </div>
                          )}
                          <span className="text-sm font-semibold text-white truncate">
                            {app.name}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const nextLocked = !app.locked;
                            getAndroidBridge()?.setAppLocked(app.packageName, nextLocked);
                            setInstalledApps((prev) =>
                              prev.map((it) =>
                                it.packageName === app.packageName
                                  ? { ...it, locked: nextLocked }
                                  : it
                              )
                            );
                          }}
                          aria-label={app.locked ? "Unlock app" : "Lock app"}
                          className={`w-10 h-10 rounded-xl flex items-center justify-center cursor-pointer transition shrink-0 ${
                            app.locked
                              ? "bg-[#00E676] text-[#04140D] shadow-md"
                              : "bg-white/5 text-slate-400 hover:text-white"
                          }`}
                        >
                          {app.locked ? (
                            <Lock className="w-4 h-4" />
                          ) : (
                            <LockOpen className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    ))}
                </div>
              )}

              <div className="hd-surface rounded-2xl border border-white/10 overflow-hidden divide-y divide-white/[0.06]">
                {appLockSettings.entries
                  .filter(
                    (entry) =>
                      entry.isSystemSection &&
                      entry.id !== "dubox_admin" &&
                      entry.id !== "dubox_music"
                  )
                  .map((entry) => (
                    <div
                      key={entry.id}
                      className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-white/[0.02]"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                            entry.locked
                              ? "bg-[#00E676]/15 text-[#00E676]"
                              : "bg-white/5 text-slate-400"
                          }`}
                        >
                          <Shield className="w-4 h-4" />
                        </div>
                        <span className="text-sm font-semibold text-white truncate">
                          {entry.name}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => {
                            const nextEntries = appLockSettings.entries.map((it) =>
                              it.id === entry.id ? { ...it, locked: !it.locked } : it
                            );
                            onUpdateAppLockSettings({
                              ...appLockSettings,
                              entries: nextEntries,
                              lockAppOnLaunch:
                                entry.id === "dubox_launch"
                                  ? !entry.locked
                                  : appLockSettings.lockAppOnLaunch,
                              lockAdminTab:
                                entry.id === "dubox_admin"
                                  ? !entry.locked
                                  : appLockSettings.lockAdminTab,
                              lockMusicTab:
                                entry.id === "dubox_music"
                                  ? !entry.locked
                                  : appLockSettings.lockMusicTab,
                            });
                          }}
                          aria-label={entry.locked ? "Unlock app" : "Lock app"}
                          className={`w-10 h-10 rounded-xl flex items-center justify-center cursor-pointer transition ${
                            entry.locked
                              ? "bg-[#00E676] text-[#04140D] shadow-md"
                              : "bg-white/5 text-slate-400 hover:text-white"
                          }`}
                        >
                          {entry.locked ? (
                            <Lock className="w-4 h-4" />
                          ) : (
                            <LockOpen className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          )}

          {/* 2. VIDEO LOCK SECTION — Two clean tabs: Locked & Gallery */}
          {activeScope === "video" && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2 p-1 rounded-2xl bg-[#0D111A] border border-white/10">
                <button
                  type="button"
                  onClick={() => setVideoLockTab("locked")}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition ${
                    videoLockTab === "locked"
                      ? "bg-amber-500 text-[#1C0E02] shadow-md"
                      : "text-slate-300 hover:text-white"
                  }`}
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Locked ({lockedVideos.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setVideoLockTab("gallery")}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition ${
                    videoLockTab === "gallery"
                      ? "bg-[#00E676] text-[#04140D] shadow-md"
                      : "text-slate-300 hover:text-white"
                  }`}
                >
                  <Film className="w-3.5 h-3.5" />
                  <span>Gallery ({unlockedVideos.length})</span>
                </button>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => vidDirectInputRef.current?.click()}
                  className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5 text-[#00E676]" />
                  <span>Add Video</span>
                </button>
              </div>

              {(() => {
                const list = videoLockTab === "locked" ? lockedVideos : unlockedVideos;
                if (list.length === 0) {
                  return (
                    <div className="hd-surface rounded-3xl border border-white/10 p-10 text-center space-y-2">
                      <Film className="w-8 h-8 text-slate-600 mx-auto" />
                      <p className="text-xs text-slate-400 rtl-urdu">
                        {videoLockTab === "locked"
                          ? "ابھی کوئی ویڈیو لاک نہیں ہے۔ 'Gallery' بٹن سے کسی بھی ویڈیو کو لاک کریں۔"
                          : "گیلری میں مزید ویڈیوز موجود نہیں ہیں۔"}
                      </p>
                    </div>
                  );
                }
                return (
                  <div className="space-y-2.5">
                    {list.map((v) => {
                      const rawThumb =
                        v.thumbnailDataUrl ||
                        (hasNativeAndroidLocker ? buildNativeThumbUrl(v.id, "video") || "" : "");
                      const thumbSrc =
                        rawThumb && !rawThumb.startsWith("data:")
                          ? healNativeMediaUrl(v.id, rawThumb, "video") || rawThumb
                          : rawThumb;
                      return (
                        <div
                          key={v.id}
                          className="hd-surface rounded-2xl border border-white/10 p-3 flex items-center gap-3"
                        >
                          <button
                            type="button"
                            onClick={() => onPlayVideo(v)}
                            className="relative w-28 sm:w-36 aspect-video rounded-xl bg-black overflow-hidden shrink-0 cursor-pointer"
                          >
                            {thumbSrc && !brokenThumbIds.has(v.id) ? (
                              <img
                                src={thumbSrc}
                                alt={v.title}
                                loading="lazy"
                                decoding="async"
                                onError={() => {
                                  setBrokenThumbIds((prev) => {
                                    if (prev.has(v.id)) return prev;
                                    const next = new Set(prev);
                                    next.add(v.id);
                                    return next;
                                  });
                                }}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center bg-slate-900 text-slate-500">
                                <Film className="w-6 h-6" />
                              </div>
                            )}
                            <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/80 text-[10px] font-mono-tabular text-white flex items-center gap-0.5">
                              <Play className="w-2.5 h-2.5 fill-current" />
                              {formatDuration(v.durationSec)}
                            </span>
                          </button>

                          <div className="min-w-0 flex-1 space-y-1">
                            <p className="text-sm font-semibold text-white truncate">
                              {v.fileName}
                            </p>
                            <p className="text-xs text-slate-400 font-mono-tabular truncate">
                              {v.resolutionLabel} | {formatBytes(v.sizeBytes)} · {v.folder}
                            </p>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {v.isPrivate ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void onUnlockVideo(v.id)}
                                  className="px-2.5 py-2 rounded-xl bg-[#00E676]/15 hover:bg-[#00E676]/25 border border-[#00E676]/35 text-[#00E676] text-xs font-bold flex items-center gap-1 cursor-pointer"
                                  title="Unlock"
                                >
                                  <LockOpen className="w-3.5 h-3.5" />
                                  <span className="hidden sm:inline">Unlock</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void onDeleteVideo(v.id)}
                                  className="p-2 rounded-xl text-slate-400 hover:text-red-400 cursor-pointer"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  onLockVideoWithConfirm(v);
                                }}
                                className="px-3 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-300 text-xs font-bold flex items-center gap-1 cursor-pointer"
                                title="Lock Video"
                              >
                                <Lock className="w-3.5 h-3.5" />
                                <span>Lock</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}

          {/* 3. PICTURE LOCK SECTION — Two clean tabs: Locked & Gallery */}
          {activeScope === "picture" && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2 p-1 rounded-2xl bg-[#0D111A] border border-white/10">
                <button
                  type="button"
                  onClick={() => setPictureLockTab("locked")}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition ${
                    pictureLockTab === "locked"
                      ? "bg-sky-400 text-[#051024] shadow-md"
                      : "text-slate-300 hover:text-white"
                  }`}
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Locked ({lockedPictures.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPictureLockTab("gallery")}
                  className={`py-2.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition ${
                    pictureLockTab === "gallery"
                      ? "bg-[#00E676] text-[#04140D] shadow-md"
                      : "text-slate-300 hover:text-white"
                  }`}
                >
                  <ImageIcon className="w-3.5 h-3.5" />
                  <span>Gallery ({unlockedPictures.length})</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                {canPickDirectory && !galleryPermissionGranted && onGrantDirectoryAccess && (
                  <button
                    type="button"
                    onClick={() => void onGrantDirectoryAccess()}
                    className="px-3.5 py-2 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/35 text-sky-300 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                  >
                    <ImageIcon className="w-3.5 h-3.5" />
                    <span>Allow Gallery</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => picGalleryInputRef.current?.click()}
                  className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-white flex items-center gap-1.5 cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5 text-sky-400" />
                  <span>Add Photos</span>
                </button>
                <button
                  type="button"
                  onClick={() => picLockInputRef.current?.click()}
                  className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-[#00E676] to-[#00BFA5] text-[#04140D] text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Lock New</span>
                </button>
              </div>

              {(() => {
                const list = pictureLockTab === "locked" ? lockedPictures : unlockedPictures;
                if (list.length === 0) {
                  return (
                    <div className="hd-surface rounded-3xl border border-white/10 p-10 text-center space-y-2">
                      <ImageIcon className="w-8 h-8 text-slate-600 mx-auto" />
                      <p className="text-xs text-slate-400 rtl-urdu">
                        {pictureLockTab === "locked"
                          ? "ابھی کوئی تصویر لاک نہیں ہے۔ 'Gallery' بٹن سے کسی بھی تصویر کو لاک کریں۔"
                          : "گیلری میں مزید تصاویر موجود نہیں ہیں۔"}
                      </p>
                    </div>
                  );
                }
                return (
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                    {list.map((pic) => (
                      <div
                        key={pic.id}
                        className="hd-surface rounded-2xl border border-white/10 overflow-hidden flex flex-col"
                      >
                        <button
                          type="button"
                          onClick={() => void openFullPicture(pic)}
                          className="relative aspect-square bg-black overflow-hidden cursor-pointer"
                        >
                          {picThumbUrls[pic.id] && !brokenThumbIds.has(pic.id) ? (
                            <img
                              src={picThumbUrls[pic.id]}
                              alt={pic.title}
                              loading="lazy"
                              decoding="async"
                              onError={() => {
                                setBrokenThumbIds((prev) => {
                                  if (prev.has(pic.id)) return prev;
                                  const next = new Set(prev);
                                  next.add(pic.id);
                                  return next;
                                });
                              }}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <div className="w-full h-full flex items-center justify-center bg-slate-900 text-slate-500">
                              <ImageIcon className="w-6 h-6" />
                            </div>
                          )}
                        </button>
                        <div className="p-2 flex items-center justify-between gap-1">
                          <span className="text-[11px] font-medium text-white truncate flex-1">
                            {pic.title}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              pic.isPrivate
                                ? void onUnlockPicture(pic.id)
                                : onRequestLockPicture(pic)
                            }
                            className={`px-2 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 cursor-pointer shrink-0 ${
                              pic.isPrivate
                                ? "bg-[#00E676]/20 text-[#00E676]"
                                : "bg-amber-500/20 text-amber-300"
                            }`}
                          >
                            {pic.isPrivate ? (
                              <LockOpen className="w-3 h-3" />
                            ) : (
                              <Lock className="w-3 h-3" />
                            )}
                          </button>
                          {pic.isPrivate && (
                            <button
                              type="button"
                              onClick={() => void onDeletePicture(pic.id)}
                              className="p-1 text-slate-400 hover:text-red-400 cursor-pointer shrink-0"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {/* Fullscreen HD Picture Viewer */}
      {previewPic && (
        <div
          className="fixed inset-0 z-50 bg-black/95 flex flex-col"
          onClick={() => {
            URL.revokeObjectURL(previewPic.url);
            setPreviewPic(null);
          }}
        >
          <div
            className="flex items-center justify-between gap-3 px-4 py-3"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="text-sm font-semibold text-white truncate">
              {previewPic.pic.fileName}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              {previewPic.pic.isPrivate && (
                <button
                  type="button"
                  onClick={async () => {
                    await onUnlockPicture(previewPic.pic.id);
                    URL.revokeObjectURL(previewPic.url);
                    setPreviewPic(null);
                  }}
                  className="px-3 py-1.5 rounded-xl bg-[#00E676] text-[#04140D] text-xs font-bold flex items-center gap-1 cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Unlock</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleDownloadPicture(previewPic.pic)}
                className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer"
              >
                <Download className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  URL.revokeObjectURL(previewPic.url);
                  setPreviewPic(null);
                }}
                className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 flex items-center justify-center p-4 overflow-hidden">
            <img
              src={previewPic.url}
              alt={previewPic.pic.title}
              className="max-w-full max-h-full object-contain rounded-xl"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        </div>
      )}
    </div>
  );
}
