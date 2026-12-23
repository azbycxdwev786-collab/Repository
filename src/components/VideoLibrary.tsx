import { useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpDown,
  Check,
  Film,
  Folder,
  FolderPlus,
  Heart,
  LayoutGrid,
  LayoutList,
  ListMusic,
  Lock,
  LockOpen,
  MoreVertical,
  Music,
  Pause,
  Play,
  Plus,
  Search,
  Share2,
  Shield,
  SlidersHorizontal,
  Star,
  Trash2,
  Upload,
} from "lucide-react";
import { formatBytes, formatDuration } from "../lib/vault";
import { buildNativeThumbUrl, healNativeMediaUrl, isNativeAndroidApk } from "../lib/androidBridge";
import type {
  ActiveConvertJob,
  ActiveDubJob,
  DubbedTrack,
  VaultVideo,
  VideoResolutionTarget,
} from "../types/app";

interface VideoLibraryProps {
  videos: VaultVideo[];
  dubbedTracks: DubbedTrack[];
  activeDubJobs: ActiveDubJob[];
  activeConvertJobs: ActiveConvertJob[];
  privacyUnlocked: boolean;
  privacyPinSet: boolean;
  onUnlockPrivacy: (pin: string) => boolean;
  onSetPrivacyPin: (pin: string) => void;
  onImportFiles: (
    files: FileList | File[],
    folderOverride?: string,
    directPick?: boolean
  ) => Promise<void>;
  onGrantDirectoryAccess: () => Promise<void>;
  galleryPermissionGranted: boolean;
  galleryNeedsSyncPrompt: boolean;
  onSyncSavedGallery: () => Promise<void>;
  onGalleryFallbackNotice: () => void;
  importingFiles: boolean;
  onPlayVideo: (video: VaultVideo, trackId?: string | null) => void;
  onOpenLanguagePicker: (video: VaultVideo) => void;
  onTogglePauseDub: (jobKey: string) => void;
  onCancelDub: (jobKey: string) => void;
  onConvertToMp3: (video: VaultVideo) => Promise<void>;
  onConvertToMp4: (
    video: VaultVideo,
    targetResolution?: VideoResolutionTarget
  ) => Promise<void>;
  onBackgroundPlay: (video: VaultVideo) => void;
  onToggleFavorite: (videoId: string) => void;
  onAddToPlaylist: (videoId: string, playlistName: string) => void;
  onTogglePrivate: (videoId: string) => void;
  onRequestLockVideo: (video: VaultVideo) => void;
  onOpenPrivacyUnlockModal: () => void;
  onDeleteVideo: (videoId: string) => void;
  onShareApp: () => void;
  onOpenUrlDownload?: () => void;
}

export function VideoLibrary({
  videos,
  dubbedTracks,
  activeDubJobs,
  activeConvertJobs,
  privacyUnlocked,
  privacyPinSet,
  onUnlockPrivacy,
  onSetPrivacyPin,
  onImportFiles,
  onGrantDirectoryAccess,
  galleryPermissionGranted,
  galleryNeedsSyncPrompt,
  onSyncSavedGallery,
  onGalleryFallbackNotice,
  importingFiles,
  onPlayVideo,
  onOpenLanguagePicker,
  onTogglePauseDub,
  onCancelDub,
  onConvertToMp3,
  onConvertToMp4,
  onBackgroundPlay,
  onToggleFavorite,
  onAddToPlaylist,
  onTogglePrivate,
  onRequestLockVideo,
  onOpenPrivacyUnlockModal,
  onDeleteVideo,
  onShareApp,
  onOpenUrlDownload,
}: VideoLibraryProps) {
  const [subTab, setSubTab] = useState<"video" | "folder" | "playlist" | "privacy">("video");
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [selectedPlaylist, setSelectedPlaylist] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<"newest" | "name" | "size" | "duration">("newest");
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [menuVideo, setMenuVideo] = useState<VaultVideo | null>(null);
  const [playlistInput, setPlaylistInput] = useState("");
  const [showPlaylistPrompt, setShowPlaylistPrompt] = useState(false);
  const [showQualityPicker, setShowQualityPicker] = useState(false);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState("");
  const [convertingId, setConvertingId] = useState<string | null>(null);
  const [convertingMp4Id, setConvertingMp4Id] = useState<string | null>(null);
  const [brokenThumbIds, setBrokenThumbIds] = useState<Set<string>>(() => new Set());

  const [dismissedGalleryBanner, setDismissedGalleryBanner] = useState<boolean>(() => {
    try {
      return localStorage.getItem("dubox_gallery_banner_dismissed") === "1";
    } catch {
      return false;
    }
  });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const allFilesInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  const dismissGalleryOnboarding = () => {
    setDismissedGalleryBanner(true);
    try {
      localStorage.setItem("dubox_gallery_banner_dismissed", "1");
    } catch {
      // ignore
    }
  };

  const triggerAllowGallery = async () => {
    dismissGalleryOnboarding();
    if (isNativeAndroidApk()) {
      await onSyncSavedGallery();
      return;
    }
    const inTopFrame = (() => {
      try {
        return window.self === window.top;
      } catch {
        return false;
      }
    })();
    if (inTopFrame && "showDirectoryPicker" in window) {
      await onGrantDirectoryAccess();
      return;
    }
    const isAndroid =
      typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
    if (!isAndroid && folderInputRef.current) {
      folderInputRef.current.click();
      return;
    }
    onGalleryFallbackNotice();
    fileInputRef.current?.click();
  };

  const inNativeApk = isNativeAndroidApk();

  const tracksByVideo = useMemo(() => {
    const map = new Map<string, DubbedTrack[]>();
    for (const t of dubbedTracks) {
      const arr = map.get(t.videoId) || [];
      arr.push(t);
      map.set(t.videoId, arr);
    }
    return map;
  }, [dubbedTracks]);

  const folders = useMemo(() => {
    const map = new Map<string, { name: string; count: number; totalBytes: number }>();
    for (const v of videos) {
      if (v.isPrivate) continue;
      const cur = map.get(v.folder) || { name: v.folder, count: 0, totalBytes: 0 };
      cur.count += 1;
      cur.totalBytes += v.sizeBytes;
      map.set(v.folder, cur);
    }
    return Array.from(map.values());
  }, [videos]);

  const playlists = useMemo(() => {
    const map = new Map<string, number>();
    const favCount = videos.filter((v) => !v.isPrivate && v.isFavorite).length;
    map.set("Favorites", favCount);
    for (const v of videos) {
      if (v.isPrivate) continue;
      for (const p of v.playlistNames) {
        map.set(p, (map.get(p) || 0) + 1);
      }
    }
    return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
  }, [videos]);

  const displayedVideos = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = videos.filter((v) => {
      if (subTab === "privacy") return v.isPrivate;
      if (v.isPrivate) return false;
      if (subTab === "folder" && selectedFolder && v.folder !== selectedFolder) return false;
      if (subTab === "playlist" && selectedPlaylist) {
        if (selectedPlaylist === "Favorites") return v.isFavorite;
        return v.playlistNames.includes(selectedPlaylist);
      }
      return true;
    });

    if (q) {
      list = list.filter(
        (v) =>
          v.title.toLowerCase().includes(q) ||
          v.fileName.toLowerCase().includes(q) ||
          v.folder.toLowerCase().includes(q)
      );
    }

    return [...list].sort((a, b) => {
      if (sortBy === "name") return a.title.localeCompare(b.title);
      if (sortBy === "size") return b.sizeBytes - a.sizeBytes;
      if (sortBy === "duration") return b.durationSec - a.durationSec;
      return new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime();
    });
  }, [videos, subTab, selectedFolder, selectedPlaylist, searchQuery, sortBy]);

  const handleSortCycle = () => {
    const order: Array<typeof sortBy> = ["newest", "name", "size", "duration"];
    setSortBy(order[(order.indexOf(sortBy) + 1) % order.length]);
  };

  return (
    <div className="space-y-5">
      {/* Hidden inputs for gallery / all formats / folder permission */}
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,audio/*,.mkv,.avi,.3gp,.mov,.webm,.flv,.wmv,.ts,.m4v"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = "";
          if (picked.length > 0) {
            void onImportFiles(picked, "Gallery", true);
          }
        }}
      />
      <input
        ref={allFilesInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = "";
          if (picked.length > 0) {
            void onImportFiles(picked, "Gallery", true);
          }
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = "";
          if (picked.length > 0) {
            void onImportFiles(picked, undefined, false);
          }
        }}
      />

      {/* Sub-navigation & Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/10">
        <div className="flex items-center gap-5 overflow-x-auto">
          {(
            [
              { id: "video", label: "Video" },
              { id: "folder", label: "Folder" },
              { id: "playlist", label: "Playlist" },
              { id: "privacy", label: "Privacy Folder" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              onClick={() => {
                setSubTab(t.id);
                setSelectedFolder(null);
                setSelectedPlaylist(null);
              }}
              className={`relative py-2 text-sm font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                subTab === t.id ? "text-[#00D26A]" : "text-slate-400 hover:text-white"
              }`}
            >
              {t.label}
              {subTab === t.id && (
                <span className="absolute left-0 right-0 bottom-0 h-0.5 bg-[#00D26A] rounded-full" />
              )}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={handleSortCycle}
            title={`Sort: ${sortBy}`}
            className="min-w-[40px] min-h-[40px] px-2.5 flex items-center gap-1.5 rounded-xl bg-[#141821] border border-white/10 text-xs text-slate-300 hover:text-white cursor-pointer"
          >
            <ArrowUpDown className="w-3.5 h-3.5" />
            <span className="capitalize hidden sm:inline">{sortBy}</span>
          </button>
          <button
            onClick={() => setViewMode((v) => (v === "list" ? "grid" : "list"))}
            aria-label="Toggle grid or list view"
            className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl bg-[#141821] border border-white/10 text-slate-300 hover:text-white cursor-pointer"
          >
            {viewMode === "list" ? (
              <LayoutGrid className="w-4 h-4" />
            ) : (
              <LayoutList className="w-4 h-4" />
            )}
          </button>
        </div>
      </div>

      {/* Search + Gallery Permission Action Strip */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search your gallery videos, movies, or folders..."
            className="w-full pl-10 pr-9 py-2.5 rounded-xl bg-[#141821] border border-white/10 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00D26A]"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery("")}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-white cursor-pointer"
            >
              ×
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            disabled={importingFiles}
            onClick={() => fileInputRef.current?.click()}
            className="px-3.5 py-2.5 rounded-xl bg-[#00D26A] hover:bg-[#00e072] disabled:opacity-60 text-[#07140D] font-semibold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Upload className="w-4 h-4" />
            <span>{importingFiles ? "لوڈ ہو رہا ہے..." : "Select Videos"}</span>
          </button>
          <button
            disabled={importingFiles}
            onClick={() => allFilesInputRef.current?.click()}
            title="Pick MKV, AVI, 3GP, HEVC, 3D, MP3 or any file"
            className="px-3.5 py-2.5 rounded-xl bg-[#141821] hover:bg-[#1B202C] disabled:opacity-60 border border-[#00D26A]/35 text-[#00D26A] font-semibold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <Film className="w-4 h-4" />
            <span>All Formats</span>
          </button>
          <button
            disabled={importingFiles}
            onClick={triggerAllowGallery}
            className="px-3.5 py-2.5 rounded-xl bg-[#141821] hover:bg-[#1B202C] disabled:opacity-60 border border-white/10 text-white font-medium text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <FolderPlus className="w-4 h-4 text-[#00D26A]" />
            <span>{galleryPermissionGranted ? "Gallery Connected ✓" : "Allow Gallery"}</span>
          </button>
          {onOpenUrlDownload && (
            <button
              type="button"
              onClick={onOpenUrlDownload}
              title="Download Direct HTTP/HTTPS (ARIA2) or HLS/DASH Video URL"
              className="px-3.5 py-2.5 rounded-xl bg-[#141821] hover:bg-[#1B202C] border border-[#00D26A]/35 text-[#00D26A] font-semibold text-xs flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <ArrowDownToLine className="w-4 h-4" />
              <span>URL Download</span>
            </button>
          )}
        </div>
      </div>

      {/* One-Time Gallery Auto-Sync Card */}
      {(galleryNeedsSyncPrompt ||
        (!galleryPermissionGranted && !dismissedGalleryBanner && videos.length < 3)) && (
        <div className="rounded-2xl bg-[#141821] border border-[#00D26A]/35 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="text-xs font-semibold text-white">
              {galleryNeedsSyncPrompt
                ? "گیلری آٹو سنک تیار ہے (One-Tap Sync)"
                : "ایک دفعہ گیلری الاؤ کریں — تمام ویڈیوز خودکار آجائیں گی"}
            </p>
            <p className="text-[11px] text-slate-400 rtl-urdu">
              {galleryNeedsSyncPrompt
                ? "اپنی گیلری کی تمام نئی ویڈیوز اور ریلز فوراً لانے کے لیے بٹن دبائیں۔"
                : "گیلری یا موویز فولڈر کی اجازت دینے کے بعد آپ کو بار بار ویڈیوز ایڈ نہیں کرنی پڑیں گی۔"}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              disabled={importingFiles}
              onClick={() =>
                galleryNeedsSyncPrompt ? void onSyncSavedGallery() : void triggerAllowGallery()
              }
              className="px-4 py-2 rounded-xl bg-[#00D26A] hover:bg-[#00e072] disabled:opacity-60 text-[#07140D] font-bold text-xs cursor-pointer whitespace-nowrap"
            >
              {galleryNeedsSyncPrompt ? "Sync Gallery" : "Allow Gallery Once"}
            </button>
            {!galleryNeedsSyncPrompt && (
              <button
                onClick={dismissGalleryOnboarding}
                className="px-2.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-slate-400 text-xs cursor-pointer"
              >
                ×
              </button>
            )}
          </div>
        </div>
      )}

      {/* Global Concurrent Turbo Download Queue Strip */}
      {activeDubJobs.length > 0 && (
        <div className="rounded-2xl bg-[#141821] border border-[#00D26A]/35 p-3.5 space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[#00D26A]">
              Turbo Multi-Download ({activeDubJobs.length} بیک وقت جاری)
            </span>
            <span className="text-[11px] text-slate-400">
              آپ مزید ویڈیوز یا زبانیں بھی ایک ساتھ ڈاؤنلوڈ کر سکتے ہیں
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {activeDubJobs.map((job) => (
              <div
                key={job.jobKey}
                className="rounded-xl bg-[#0B0D12] border border-white/10 px-3 py-2 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-white font-medium truncate">
                    {job.videoTitle} ·{" "}
                    <span className="text-[#00D26A]">{job.languageName}</span>
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="font-mono-tabular text-[#00D26A] font-semibold">
                      {job.percent}%
                    </span>
                    <button
                      onClick={() => onTogglePauseDub(job.jobKey)}
                      aria-label={job.paused ? "Resume download" : "Pause download"}
                      className="p-1 rounded-md bg-white/10 text-white hover:bg-white/20 cursor-pointer"
                    >
                      {job.paused ? (
                        <Play className="w-3 h-3 fill-current" />
                      ) : (
                        <Pause className="w-3 h-3 fill-current" />
                      )}
                    </button>
                    <button
                      onClick={() => onCancelDub(job.jobKey)}
                      className="text-[11px] text-slate-400 hover:text-red-400 px-1 cursor-pointer"
                    >
                      ×
                    </button>
                  </div>
                </div>
                <div className="w-full h-1 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-[#00D26A] transition-all duration-300"
                    style={{ width: `${job.percent}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Privacy Folder Lock Gate */}
      {subTab === "privacy" && !privacyUnlocked ? (
        <div className="max-w-sm mx-auto hd-surface rounded-3xl border border-white/10 p-8 text-center space-y-5">
          <div className="w-16 h-16 mx-auto rounded-2xl bg-gradient-to-br from-amber-400 to-orange-500 flex items-center justify-center text-[#1C0E02] shadow-lg">
            <Lock className="w-7 h-7" />
          </div>
          <button
            type="button"
            onClick={() => {
              setPinInput("");
              setPinError("");
              onOpenPrivacyUnlockModal();
            }}
            className="w-full py-3 rounded-2xl bg-gradient-to-r from-[#00E676] to-[#00BFA5] text-[#04140D] font-bold text-sm cursor-pointer shadow-lg"
          >
            {privacyPinSet ? "Unlock" : "Set Pattern"}
          </button>
          {false && pinInput && pinError && onUnlockPrivacy("") && onSetPrivacyPin("")}
        </div>
      ) : subTab === "folder" && !selectedFolder ? (
        /* Folder View */
        folders.length === 0 ? (
          <EmptyGalleryPrompt
            onPickFiles={() => fileInputRef.current?.click()}
            onGrantFolder={() =>
              "showDirectoryPicker" in window
                ? onGrantDirectoryAccess()
                : folderInputRef.current?.click()
            }
          />
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {folders.map((f) => (
              <button
                key={f.name}
                onClick={() => setSelectedFolder(f.name)}
                className="flex items-center gap-3.5 p-4 rounded-2xl bg-[#141821] border border-white/10 hover:border-[#00D26A]/40 text-left transition-colors cursor-pointer"
              >
                <div className="w-11 h-11 rounded-xl bg-[#00D26A]/15 text-[#00D26A] flex items-center justify-center shrink-0">
                  <Folder className="w-5 h-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-white truncate">{f.name}</p>
                  <p className="text-xs text-slate-400 font-mono-tabular">
                    {f.count} videos · {formatBytes(f.totalBytes)}
                  </p>
                </div>
              </button>
            ))}
          </div>
        )
      ) : subTab === "playlist" && !selectedPlaylist ? (
        /* Playlist View */
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {playlists.map((p) => (
            <button
              key={p.name}
              onClick={() => setSelectedPlaylist(p.name)}
              className="flex items-center gap-3.5 p-4 rounded-2xl bg-[#141821] border border-white/10 hover:border-[#00D26A]/40 text-left transition-colors cursor-pointer"
            >
              <div className="w-11 h-11 rounded-xl bg-white/5 text-[#00D26A] flex items-center justify-center shrink-0">
                <ListMusic className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-white truncate">{p.name}</p>
                <p className="text-xs text-slate-400 font-mono-tabular">
                  {p.count} videos
                </p>
              </div>
            </button>
          ))}
        </div>
      ) : displayedVideos.length === 0 ? (
        searchQuery.trim() ? (
          <div className="rounded-2xl bg-[#141821] border border-white/10 p-8 text-center space-y-3">
            <p className="text-sm text-white font-medium">
              No videos matched "{searchQuery}"
            </p>
            <button
              onClick={() => setSearchQuery("")}
              className="px-4 py-2 rounded-xl bg-[#00D26A] text-[#07140D] text-xs font-semibold cursor-pointer"
            >
              Clear Search
            </button>
          </div>
        ) : (
          <EmptyGalleryPrompt
            isPrivacy={subTab === "privacy"}
            inNativeApk={inNativeApk}
            galleryPermissionGranted={galleryPermissionGranted}
            onPickFiles={() => fileInputRef.current?.click()}
            onPickAllFormats={() => allFilesInputRef.current?.click()}
            onGrantFolder={triggerAllowGallery}
          />
        )
      ) : (
        /* Video List / Grid */
        <div className="space-y-3">
          {(selectedFolder || selectedPlaylist) && (
            <div className="flex items-center justify-between">
              <button
                onClick={() => {
                  setSelectedFolder(null);
                  setSelectedPlaylist(null);
                }}
                className="text-xs font-semibold text-[#00D26A] hover:underline cursor-pointer"
              >
                ← Back to {subTab === "folder" ? "All Folders" : "All Playlists"} ({selectedFolder || selectedPlaylist})
              </button>
            </div>
          )}

          <div
            className={
              viewMode === "grid"
                ? "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
                : "space-y-2.5"
            }
          >
            {displayedVideos.map((video) => {
              const tracks = tracksByVideo.get(video.id) || [];
              const videoJobs = activeDubJobs.filter((j) => j.videoId === video.id);
              const convertJob = activeConvertJobs.find((c) => c.videoId === video.id);

              return (
                <div
                  key={video.id}
                  className={`group hd-surface rounded-2xl border border-white/[0.08] hover:border-[#00E676]/35 transition-all overflow-hidden ${
                    viewMode === "grid"
                      ? "flex flex-col"
                      : "flex items-center gap-3.5 p-3"
                  }`}
                >
                  {/* Thumbnail */}
                  <button
                    onClick={() => onPlayVideo(video, tracks[0]?.id ?? null)}
                    className={`relative bg-black overflow-hidden shrink-0 cursor-pointer ${
                      viewMode === "grid"
                        ? "w-full aspect-video"
                        : "w-36 sm:w-44 aspect-video rounded-xl"
                    }`}
                  >
                    {(() => {
                      const rawThumb =
                        video.thumbnailDataUrl ||
                        (inNativeApk ? buildNativeThumbUrl(video.id, "video") || "" : "");
                      const thumbSrc =
                        rawThumb && !rawThumb.startsWith("data:")
                          ? healNativeMediaUrl(video.id, rawThumb, "video") || rawThumb
                          : rawThumb;
                      if (thumbSrc && !brokenThumbIds.has(video.id)) {
                        return (
                          <img
                            src={thumbSrc}
                            alt={video.title}
                            loading="lazy"
                            decoding="async"
                            onError={() => {
                              setBrokenThumbIds((prev) => {
                                if (prev.has(video.id)) return prev;
                                const next = new Set(prev);
                                next.add(video.id);
                                return next;
                              });
                            }}
                            className="w-full h-full object-cover"
                            referrerPolicy="no-referrer"
                          />
                        );
                      }
                      return (
                        <div className="w-full h-full flex items-center justify-center bg-slate-900 text-slate-500">
                          <Film className="w-7 h-7" />
                        </div>
                      );
                    })()}
                    <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/80 text-[11px] font-mono-tabular text-white flex items-center gap-1">
                      <Play className="w-2.5 h-2.5 fill-current" />
                      {formatDuration(video.durationSec)}
                    </span>
                  </button>

                  {/* Metadata & Actions */}
                  <div
                    className={`min-w-0 flex-1 ${
                      viewMode === "grid" ? "p-3.5 space-y-2.5" : "space-y-1.5"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        onClick={() => onPlayVideo(video, tracks[0]?.id ?? null)}
                        className="text-left min-w-0 flex-1 cursor-pointer"
                      >
                        <h3 className="text-sm font-semibold text-white truncate group-hover:text-[#00D26A] transition-colors">
                          {video.fileName}
                        </h3>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-400 mt-1 font-mono-tabular">
                          <span>{video.resolutionLabel}</span>
                          <span aria-hidden="true">|</span>
                          <span>{formatBytes(video.sizeBytes)}</span>
                        </div>
                        <div className="mt-1 flex items-center">
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.06] text-[11px] font-sans ${
                              /whatsapp/i.test(video.folder)
                                ? "text-[#00E676]"
                                : /download/i.test(video.folder)
                                ? "text-sky-300"
                                : /camera|dcim/i.test(video.folder)
                                ? "text-amber-300"
                                : "text-slate-300"
                            }`}
                          >
                            <Folder className="w-3 h-3 shrink-0" />
                            <span className="truncate max-w-[140px]">{video.folder}</span>
                          </span>
                        </div>
                      </button>

                      {/* Always-enabled Multi-Language Download, 3-Dot Menu & Corner Lock Button */}
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <div className="flex items-center gap-1">
                          <button
                            onClick={() => onOpenLanguagePicker(video)}
                            title="Download in any language (multiple languages supported simultaneously)"
                            className="relative min-w-[40px] min-h-[38px] rounded-xl bg-[#00D26A]/15 hover:bg-[#00D26A]/25 border border-[#00D26A]/30 text-[#00D26A] flex items-center justify-center transition-colors cursor-pointer"
                          >
                            <ArrowDownToLine className="w-4 h-4" />
                            {videoJobs.length > 0 && (
                              <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-[#00D26A] text-[#07140D] text-[10px] font-bold flex items-center justify-center font-mono-tabular">
                                {videoJobs.length}
                              </span>
                            )}
                          </button>

                          <button
                            onClick={() => {
                              setMenuVideo(video);
                              setShowPlaylistPrompt(false);
                              setShowQualityPicker(false);
                            }}
                            aria-label="More options"
                            className="min-w-[36px] min-h-[38px] flex items-center justify-center rounded-xl text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer"
                          >
                            <MoreVertical className="w-4 h-4" />
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            video.isPrivate
                              ? onTogglePrivate(video.id)
                              : onRequestLockVideo(video)
                          }
                          title={
                            video.isPrivate
                              ? "Unlock & return video to main gallery"
                              : "Lock video into Video Lock vault"
                          }
                          aria-label={video.isPrivate ? "Unlock video" : "Lock video"}
                          className={`px-2 py-1 rounded-lg border text-[10px] font-semibold flex items-center gap-1 transition-colors cursor-pointer ${
                            video.isPrivate
                              ? "bg-[#00D26A]/15 border-[#00D26A]/35 text-[#00D26A] hover:bg-[#00D26A]/25"
                              : "bg-[#0B0D12] border-white/10 text-amber-400 hover:bg-amber-500/15 hover:border-amber-500/40"
                          }`}
                        >
                          {video.isPrivate ? (
                            <>
                              <LockOpen className="w-3 h-3" />
                              <span>Unlock</span>
                            </>
                          ) : (
                            <Lock className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Active Video Resolution Conversion Progress */}
                    {convertJob && (
                      <div className="space-y-1 pt-0.5">
                        <div className="text-[11px] text-[#00D26A] flex items-center justify-between gap-2">
                          <span className="truncate">
                            [{convertJob.label}] {convertJob.detail}
                          </span>
                          <span className="font-mono-tabular shrink-0">{convertJob.percent}%</span>
                        </div>
                        <div className="w-full h-1 rounded-full bg-white/10 overflow-hidden">
                          <div
                            className="h-full bg-[#00D26A] transition-all duration-300"
                            style={{ width: `${convertJob.percent}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Active Dubbing Progress Lines (supports multiple languages concurrently per video) */}
                    {videoJobs.length > 0 && (
                      <div className="space-y-1.5 pt-0.5">
                        {videoJobs.map((job) => (
                          <div key={job.jobKey} className="space-y-1">
                            <div className="text-[11px] text-[#00D26A] flex items-center justify-between gap-2">
                              <span className="truncate">
                                [{job.languageName}] {job.detail}
                              </span>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className="font-mono-tabular">{job.percent}%</span>
                                <button
                                  onClick={() => onTogglePauseDub(job.jobKey)}
                                  className="text-slate-200 hover:text-white underline cursor-pointer"
                                >
                                  {job.paused ? "Resume" : "Pause"}
                                </button>
                                <button
                                  onClick={() => onCancelDub(job.jobKey)}
                                  className="text-slate-400 hover:text-red-400 underline cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                            <div className="w-full h-1 rounded-full bg-white/10 overflow-hidden">
                              <div
                                className="h-full bg-[#00D26A] transition-all duration-300"
                                style={{ width: `${job.percent}%` }}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Downloaded Language Quick-Play Buttons */}
                    {tracks.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {tracks.map((t) => (
                          <button
                            key={t.id}
                            onClick={() => onPlayVideo(video, t.id)}
                            className="px-2.5 py-1 rounded-lg bg-[#0B0D12] border border-[#00D26A]/30 hover:border-[#00D26A] text-[11px] font-medium text-[#00D26A] flex items-center gap-1 cursor-pointer"
                          >
                            <Check className="w-3 h-3" />
                            <span>{t.languageName}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* PLAYit-Style 3-Dot Bottom Action Sheet (Screenshot 3) */}
      {menuVideo && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 backdrop-blur-sm"
          onClick={() => setMenuVideo(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-[#181C26] border border-white/10 p-4 space-y-1 shadow-2xl"
          >
            <div className="w-10 h-1 bg-slate-600 rounded-full mx-auto mb-3 sm:hidden" />
            <div className="px-3 pb-3 border-b border-white/10 flex items-center justify-between gap-2">
              <p className="text-sm font-semibold text-white truncate">{menuVideo.fileName}</p>
              <span className="text-xs text-slate-400 font-mono-tabular shrink-0">
                {formatDuration(menuVideo.durationSec)}
              </span>
            </div>

            {showQualityPicker ? (
              <div className="p-3 space-y-2.5">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold text-white">
                    ویڈیو کوالٹی منتخب کریں ({menuVideo.resolutionLabel} → HD/2K/4K)
                  </p>
                  <button
                    onClick={() => setShowQualityPicker(false)}
                    className="text-xs text-slate-400 hover:text-white cursor-pointer"
                  >
                    Back
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      { id: "480p", title: "480p SD", sub: "تیز اور ہلکی فائل" },
                      { id: "720p", title: "720p HD", sub: "1280×720 صاف کوالٹی" },
                      { id: "1080p", title: "1080p Full HD", sub: "1920×1080 سنیما HD" },
                      { id: "2k", title: "2K QHD", sub: "2560×1440 الٹرا شارپ" },
                      { id: "4k", title: "4K UHD", sub: "3840×2160 سپر کرسپ" },
                    ] as const
                  ).map((q) => (
                    <button
                      key={q.id}
                      onClick={async () => {
                        const targetVid = menuVideo;
                        setShowQualityPicker(false);
                        setMenuVideo(null);
                        setConvertingMp4Id(targetVid.id);
                        await onConvertToMp4(targetVid, q.id);
                        setConvertingMp4Id(null);
                      }}
                      className="text-left p-2.5 rounded-xl bg-[#0B0D12] hover:bg-[#00D26A]/15 border border-white/10 hover:border-[#00D26A]/50 transition-colors cursor-pointer"
                    >
                      <p className="text-xs font-bold text-[#00D26A] font-mono-tabular">
                        {q.title}
                      </p>
                      <p className="text-[11px] text-slate-300 mt-0.5">{q.sub}</p>
                    </button>
                  ))}
                </div>
              </div>
            ) : showPlaylistPrompt ? (
              <div className="p-3 space-y-3">
                <p className="text-xs text-slate-300">Enter playlist name:</p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={playlistInput}
                    onChange={(e) => setPlaylistInput(e.target.value)}
                    placeholder="e.g. Action Movies"
                    className="flex-1 px-3 py-2 rounded-xl bg-[#0B0D12] border border-white/10 text-sm text-white focus:outline-none focus:border-[#00D26A]"
                  />
                  <button
                    onClick={() => {
                      if (!playlistInput.trim()) return;
                      onAddToPlaylist(menuVideo.id, playlistInput.trim());
                      setPlaylistInput("");
                      setMenuVideo(null);
                    }}
                    className="px-4 py-2 rounded-xl bg-[#00D26A] text-[#07140D] font-semibold text-xs cursor-pointer"
                  >
                    Add
                  </button>
                </div>
              </div>
            ) : (
              <div className="pt-1">
                <button
                  onClick={async () => {
                    setConvertingId(menuVideo.id);
                    await onConvertToMp3(menuVideo);
                    setConvertingId(null);
                    setMenuVideo(null);
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <Music className="w-4 h-4 text-slate-300" />
                  <span>
                    {convertingId === menuVideo.id ? "Converting to Audio..." : "Convert to MP3 / Audio"}
                  </span>
                </button>
                <button
                  onClick={() => setShowQualityPicker(true)}
                  className="w-full flex items-center justify-between gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <div className="flex items-center gap-3.5">
                    <SlidersHorizontal className="w-4 h-4 text-[#00D26A]" />
                    <span>کوالٹی تبدیل کریں (480p / 720p / 1080p / 2K / 4K)</span>
                  </div>
                  <span className="text-[11px] font-mono-tabular text-[#00D26A]">
                    {menuVideo.resolutionLabel}
                  </span>
                </button>
                <button
                  onClick={async () => {
                    const targetVid = menuVideo;
                    setMenuVideo(null);
                    setConvertingMp4Id(targetVid.id);
                    await onConvertToMp4(targetVid, "original");
                    setConvertingMp4Id(null);
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <Film className="w-4 h-4 text-[#00D26A]" />
                  <span>
                    {convertingMp4Id === menuVideo.id
                      ? "تبدیل ہو رہی ہے..."
                      : "Universal MP4 میں تبدیل کریں (Fix Play Error)"}
                  </span>
                </button>
                <button
                  onClick={() => {
                    onBackgroundPlay(menuVideo);
                    setMenuVideo(null);
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <Play className="w-4 h-4 text-slate-300" />
                  <span>Background play</span>
                </button>
                <button
                  onClick={() => {
                    onToggleFavorite(menuVideo.id);
                    setMenuVideo(null);
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <Star
                    className={`w-4 h-4 ${
                      menuVideo.isFavorite ? "text-[#00D26A] fill-current" : "text-slate-300"
                    }`}
                  />
                  <span>{menuVideo.isFavorite ? "Remove from Favorite" : "Favorite"}</span>
                </button>
                <button
                  onClick={() => setShowPlaylistPrompt(true)}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <Plus className="w-4 h-4 text-slate-300" />
                  <span>Add to playlist</span>
                </button>
                <button
                  onClick={() => {
                    const target = menuVideo;
                    setMenuVideo(null);
                    if (target.isPrivate) {
                      onTogglePrivate(target.id);
                    } else {
                      onRequestLockVideo(target);
                    }
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <Shield className="w-4 h-4 text-slate-300" />
                  <span>
                    {menuVideo.isPrivate ? "Restore to Main Gallery" : "Move into Video Lock"}
                  </span>
                </button>
                <button
                  onClick={() => {
                    setMenuVideo(null);
                    onShareApp();
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-white/5 text-sm text-white cursor-pointer"
                >
                  <Share2 className="w-4 h-4 text-slate-300" />
                  <span>Share Dubox Player Link</span>
                </button>
                <button
                  onClick={() => {
                    onDeleteVideo(menuVideo.id);
                    setMenuVideo(null);
                  }}
                  className="w-full flex items-center gap-3.5 px-3 py-3 rounded-xl hover:bg-red-500/10 text-sm text-red-400 cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Delete from Vault</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function EmptyGalleryPrompt({
  isPrivacy = false,
  inNativeApk = false,
  galleryPermissionGranted = false,
  onPickFiles,
  onPickAllFormats,
  onGrantFolder,
}: {
  isPrivacy?: boolean;
  inNativeApk?: boolean;
  galleryPermissionGranted?: boolean;
  onPickFiles: () => void;
  onPickAllFormats?: () => void;
  onGrantFolder: () => void;
}) {
  return (
    <div className="rounded-2xl bg-[#141821] border border-white/10 p-8 sm:p-12 text-center space-y-5">
      <div className="w-16 h-16 mx-auto rounded-2xl bg-[#00D26A]/15 border border-[#00D26A]/30 flex items-center justify-center text-[#00D26A]">
        {isPrivacy ? <Heart className="w-7 h-7" /> : <Film className="w-7 h-7" />}
      </div>
      <div className="max-w-lg mx-auto space-y-2.5">
        <h3 className="text-lg font-semibold text-white rtl-urdu">
          {isPrivacy
            ? "پرائیویسی فولڈر ابھی خالی ہے"
            : inNativeApk && galleryPermissionGranted
            ? "گیلری ریفریش کریں"
            : "اپنی گیلری کی ویڈیوز لوڈ کرنے کی اجازت دیں"}
        </h3>
        <p className="text-sm text-slate-300 leading-loose rtl-urdu">
          {isPrivacy
            ? "کسی بھی ویڈیو کے 3 نقطوں (⋮) والے مینو سے اسے پن لاک پرائیویسی فولڈر میں محفوظ کریں۔"
            : inNativeApk && galleryPermissionGranted
            ? "گیلری کی تمام ویڈیوز دوبارہ لوڈ کرنے کے لیے نیچے Refresh Gallery بٹن دبائیں۔ اگر آپ نے پہلے 'Select photos' چنا تھا تو سیٹنگز سے 'Allow all' کریں۔"
            : inNativeApk
            ? "نیچے سبز بٹن دبا کر گیلری کی اجازت (Allow all) دیں تاکہ موبائل کی ساری ویڈیوز خودکار لوڈ ہو جائیں۔"
            : "سبز بٹن دبا کر گیلری سے کوئی بھی ویڈیو (MP4, MKV, HEVC, 3GP, MP3 وغیرہ) چنیں۔ اگر کوئی خاص فارمیٹ گیلری میں نظر نہ آئے تو 'All Formats' دبائیں۔"}
        </p>
      </div>
      {!isPrivacy && (
        <div className="flex flex-wrap items-center justify-center gap-3">
          {inNativeApk ? (
            <>
              <button
                onClick={onGrantFolder}
                className="px-5 py-2.5 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold text-sm flex items-center gap-2 cursor-pointer"
              >
                <FolderPlus className="w-4 h-4" />
                <span>
                  {galleryPermissionGranted
                    ? "Refresh Gallery (گیلری ریفریش)"
                    : "Allow Gallery (گیلری اجازت)"}
                </span>
              </button>
              <button
                onClick={onPickFiles}
                className="px-5 py-2.5 rounded-xl bg-[#0B0D12] hover:bg-white/5 border border-white/15 text-white font-medium text-sm flex items-center gap-2 cursor-pointer"
              >
                <Upload className="w-4 h-4 text-[#00D26A]" />
                <span>Select Videos (ویڈیوز چنیں)</span>
              </button>
            </>
          ) : (
            <>
              <button
                onClick={onPickFiles}
                className="px-5 py-2.5 rounded-xl bg-[#00D26A] hover:bg-[#00e072] text-[#07140D] font-semibold text-sm flex items-center gap-2 cursor-pointer"
              >
                <Upload className="w-4 h-4" />
                <span>Select Videos (ویڈیوز چنیں)</span>
              </button>
              {onPickAllFormats && (
                <button
                  onClick={onPickAllFormats}
                  className="px-5 py-2.5 rounded-xl bg-[#0B0D12] hover:bg-white/5 border border-[#00D26A]/40 text-[#00D26A] font-semibold text-sm flex items-center gap-2 cursor-pointer"
                >
                  <Film className="w-4 h-4" />
                  <span>All Formats (ہر فارمیٹ)</span>
                </button>
              )}
              <button
                onClick={onGrantFolder}
                className="px-5 py-2.5 rounded-xl bg-[#0B0D12] hover:bg-white/5 border border-white/15 text-white font-medium text-sm flex items-center gap-2 cursor-pointer"
              >
                <FolderPlus className="w-4 h-4 text-[#00D26A]" />
                <span>Allow Gallery (گیلری اجازت)</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
