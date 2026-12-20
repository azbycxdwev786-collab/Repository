import type {
  AllLockConfigs,
  AppLockSettings,
  DubbedTrack,
  ExtractedAudioItem,
  LockScope,
  ScopeLockConfig,
  VaultPicture,
  VaultVideo,
} from "../types/app";

const DB_NAME = "dubox_private_vault";
const DB_VERSION = 3;

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("Vault storage timed out."));
      }
    }, 6000);
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("videos")) {
        db.createObjectStore("videos", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("videoBlobs")) {
        db.createObjectStore("videoBlobs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("dubbedTracks")) {
        db.createObjectStore("dubbedTracks", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("audioExports")) {
        db.createObjectStore("audioExports", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("audioBlobs")) {
        db.createObjectStore("audioBlobs", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("galleryHandles")) {
        db.createObjectStore("galleryHandles", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("pictures")) {
        db.createObjectStore("pictures", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("pictureBlobs")) {
        db.createObjectStore("pictureBlobs", { keyPath: "id" });
      }
    };
    req.onsuccess = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(req.error || new Error("Failed to open Vault storage."));
    };
    req.onblocked = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("Vault storage is temporarily busy."));
    };
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function listVaultVideos(): Promise<VaultVideo[]> {
  const db = await openVaultDb();
  const tx = db.transaction("videos", "readonly");
  const all = await idbReq(tx.objectStore("videos").getAll());
  return (all as VaultVideo[]).sort(
    (a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime()
  );
}

const runtimeBlobCache = new Map<string, Blob>();

export async function saveVaultVideo(video: VaultVideo, blob?: Blob): Promise<void> {
  if (blob) {
    runtimeBlobCache.set(video.id, blob);
  }
  const db = await openVaultDb();
  const stores = blob ? ["videos", "videoBlobs"] : ["videos"];
  const tx = db.transaction(stores, "readwrite");
  tx.objectStore("videos").put(video);
  if (blob) {
    tx.objectStore("videoBlobs").put({ id: video.id, blob });
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getVaultVideoBlob(videoId: string): Promise<Blob | null> {
  const cached = runtimeBlobCache.get(videoId);
  if (cached && cached.size > 0) {
    return cached;
  }
  const db = await openVaultDb();
  const tx = db.transaction("videoBlobs", "readonly");
  const rec = await idbReq(tx.objectStore("videoBlobs").get(videoId));
  const blob = rec ? (rec.blob as Blob) : null;
  if (blob && blob.size > 0) {
    runtimeBlobCache.set(videoId, blob);
  }
  return blob;
}

export async function deleteVaultVideo(videoId: string): Promise<void> {
  runtimeBlobCache.delete(videoId);
  const db = await openVaultDb();
  const tx = db.transaction(["videos", "videoBlobs", "dubbedTracks"], "readwrite");
  tx.objectStore("videos").delete(videoId);
  tx.objectStore("videoBlobs").delete(videoId);
  const allTracks = (await idbReq(tx.objectStore("dubbedTracks").getAll())) as DubbedTrack[];
  for (const t of allTracks) {
    if (t.videoId === videoId) {
      tx.objectStore("dubbedTracks").delete(t.id);
    }
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listDubbedTracks(): Promise<DubbedTrack[]> {
  const db = await openVaultDb();
  const tx = db.transaction("dubbedTracks", "readonly");
  const all = await idbReq(tx.objectStore("dubbedTracks").getAll());
  return all as DubbedTrack[];
}

export async function saveDubbedTrack(track: DubbedTrack): Promise<void> {
  const db = await openVaultDb();
  const tx = db.transaction("dubbedTracks", "readwrite");
  tx.objectStore("dubbedTracks").put(track);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteDubbedTrack(trackId: string): Promise<void> {
  const db = await openVaultDb();
  const tx = db.transaction("dubbedTracks", "readwrite");
  tx.objectStore("dubbedTracks").delete(trackId);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listExtractedAudios(): Promise<ExtractedAudioItem[]> {
  const db = await openVaultDb();
  const tx = db.transaction("audioExports", "readonly");
  const all = await idbReq(tx.objectStore("audioExports").getAll());
  return (all as ExtractedAudioItem[]).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

export async function saveExtractedAudio(item: ExtractedAudioItem, blob: Blob): Promise<void> {
  const db = await openVaultDb();
  const tx = db.transaction(["audioExports", "audioBlobs"], "readwrite");
  tx.objectStore("audioExports").put(item);
  tx.objectStore("audioBlobs").put({ id: item.id, blob });
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getExtractedAudioBlob(id: string): Promise<Blob | null> {
  const db = await openVaultDb();
  const tx = db.transaction("audioBlobs", "readonly");
  const rec = await idbReq(tx.objectStore("audioBlobs").get(id));
  return rec ? (rec.blob as Blob) : null;
}

export interface StoredGalleryHandle {
  id: string;
  name: string;
  handle: unknown;
  savedAt: string;
}

export async function saveGalleryHandle(name: string, handle: unknown): Promise<string> {
  const id = `dir_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_") || "gallery"}`;
  const db = await openVaultDb();
  const tx = db.transaction("galleryHandles", "readwrite");
  tx.objectStore("galleryHandles").put({
    id,
    name,
    handle,
    savedAt: new Date().toISOString(),
  } satisfies StoredGalleryHandle);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return id;
}

export async function getGalleryHandleById(
  id: string
): Promise<FileSystemDirectoryHandle | null> {
  try {
    const db = await openVaultDb();
    if (!db.objectStoreNames.contains("galleryHandles")) return null;
    const tx = db.transaction("galleryHandles", "readonly");
    const rec = (await idbReq(tx.objectStore("galleryHandles").get(id))) as
      | StoredGalleryHandle
      | undefined;
    return (rec?.handle as FileSystemDirectoryHandle) || null;
  } catch {
    return null;
  }
}

async function resolveSubDirectory(
  root: FileSystemDirectoryHandle,
  subPath: string[] = [],
  create = false
): Promise<FileSystemDirectoryHandle | null> {
  let cur = root;
  for (const seg of subPath) {
    if (!seg) continue;
    cur = await cur.getDirectoryHandle(seg, { create });
  }
  return cur;
}

async function ensureReadWritePermission(
  handle: FileSystemDirectoryHandle
): Promise<boolean> {
  const h = handle as FileSystemDirectoryHandle & {
    queryPermission?: (opts: { mode: "read" | "readwrite" }) => Promise<PermissionState>;
    requestPermission?: (opts: { mode: "read" | "readwrite" }) => Promise<PermissionState>;
  };
  try {
    if (typeof h.queryPermission === "function") {
      const q = await h.queryPermission({ mode: "readwrite" });
      if (q === "granted") return true;
    }
    if (typeof h.requestPermission === "function") {
      const r = await h.requestPermission({ mode: "readwrite" });
      return r === "granted";
    }
  } catch {
    return false;
  }
  return false;
}

export async function removeSourceFileFromConnectedFolder(
  sourceHandleId?: string,
  sourceSubPath?: string[],
  fileName?: string
): Promise<boolean> {
  if (!sourceHandleId || !fileName) return false;
  try {
    const root = await getGalleryHandleById(sourceHandleId);
    if (!root) return false;
    const ok = await ensureReadWritePermission(root);
    if (!ok) return false;
    const targetDir = await resolveSubDirectory(root, sourceSubPath || [], false);
    if (!targetDir) return false;
    await targetDir.removeEntry(fileName);
    return true;
  } catch {
    return false;
  }
}

export async function restoreSourceFileToConnectedFolder(
  sourceHandleId?: string,
  sourceSubPath?: string[],
  fileName?: string,
  blob?: Blob | null
): Promise<boolean> {
  if (!sourceHandleId || !fileName || !blob) return false;
  try {
    const root = await getGalleryHandleById(sourceHandleId);
    if (!root) return false;
    const ok = await ensureReadWritePermission(root);
    if (!ok) return false;
    const targetDir = await resolveSubDirectory(root, sourceSubPath || [], true);
    if (!targetDir) return false;
    const fileHandle = await targetDir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

export async function listGalleryHandles(): Promise<StoredGalleryHandle[]> {
  const db = await openVaultDb();
  if (!db.objectStoreNames.contains("galleryHandles")) return [];
  const tx = db.transaction("galleryHandles", "readonly");
  const all = await idbReq(tx.objectStore("galleryHandles").getAll());
  return all as StoredGalleryHandle[];
}

export async function extractVideoMetadata(
  file: Blob,
  fileName: string,
  folderName = "Gallery"
): Promise<VaultVideo> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  try {
    const meta = await new Promise<{
      durationSec: number;
      width: number;
      height: number;
      thumbnailDataUrl: string;
    }>((resolve) => {
      video.preload = "metadata";
      video.muted = true;
      video.playsInline = true;
      video.src = url;

      let settled = false;
      let metaDuration = 0;
      let metaWidth = 640;
      let metaHeight = 360;

      const snapshotMeta = () => {
        if (Number.isFinite(video.duration) && video.duration > 0) {
          metaDuration = video.duration;
        }
        if (video.videoWidth > 0) metaWidth = video.videoWidth;
        if (video.videoHeight > 0) metaHeight = video.videoHeight;
      };

      const finish = (thumb: string) => {
        if (settled) return;
        settled = true;
        snapshotMeta();
        resolve({
          durationSec: metaDuration,
          width: metaWidth,
          height: metaHeight,
          thumbnailDataUrl: thumb,
        });
      };

      video.onloadedmetadata = () => {
        snapshotMeta();
      };
      video.onloadeddata = () => {
        snapshotMeta();
        try {
          const seekTarget = Math.min(2, Math.max(0.1, (metaDuration || 2) * 0.08));
          video.currentTime = seekTarget;
        } catch {
          finish("");
        }
      };
      video.onseeked = () => {
        snapshotMeta();
        try {
          const canvas = document.createElement("canvas");
          canvas.width = 320;
          canvas.height = 180;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            finish(canvas.toDataURL("image/jpeg", 0.72));
            return;
          }
        } catch {
          // ignore
        }
        finish("");
      };
      video.onerror = () => finish("");
      setTimeout(() => finish(""), 7000);
    });

    const w = meta.width || 0;
    const h = meta.height || 0;
    const longSide = Math.max(w, h);
    const shortSide = Math.min(w, h);
    const resolutionLabel =
      longSide >= 3800 || shortSide >= 2160
        ? "4K"
        : longSide >= 2500 || shortSide >= 1440
        ? "2K"
        : longSide >= 1900 || shortSide >= 1080
        ? "1080p"
        : longSide >= 1260 || shortSide >= 720
        ? "720p"
        : longSide >= 840 || shortSide >= 480
        ? "480p"
        : h > 0
        ? `${h}p`
        : "HD";

    const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return {
      id,
      title: fileName.replace(/\.[^/.]+$/, "") || fileName,
      fileName,
      folder: folderName,
      durationSec: meta.durationSec,
      sizeBytes: file.size,
      width: meta.width,
      height: meta.height,
      resolutionLabel,
      mimeType: file.type || "video/mp4",
      thumbnailDataUrl: meta.thumbnailDataUrl,
      isFavorite: false,
      isPrivate: false,
      playlistNames: [],
      addedAt: new Date().toISOString(),
      lastPositionSec: 0,
      hasBlob: true,
    };
  } finally {
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      // ignore
    }
    URL.revokeObjectURL(url);
  }
}

export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "00:00";
  const total = Math.floor(sec);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// === PICTURE VAULT (INDEXEDDB) ===
const runtimePictureBlobCache = new Map<string, Blob>();

export async function listVaultPictures(): Promise<VaultPicture[]> {
  const db = await openVaultDb();
  if (!db.objectStoreNames.contains("pictures")) return [];
  const tx = db.transaction("pictures", "readonly");
  const all = await idbReq(tx.objectStore("pictures").getAll());
  return (all as VaultPicture[]).sort(
    (a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime()
  );
}

export async function saveVaultPicture(picture: VaultPicture, blob?: Blob): Promise<void> {
  if (blob) {
    runtimePictureBlobCache.set(picture.id, blob);
  }
  const db = await openVaultDb();
  const stores = blob ? ["pictures", "pictureBlobs"] : ["pictures"];
  const tx = db.transaction(stores, "readwrite");
  tx.objectStore("pictures").put(picture);
  if (blob) {
    tx.objectStore("pictureBlobs").put({ id: picture.id, blob });
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getVaultPictureBlob(pictureId: string): Promise<Blob | null> {
  const cached = runtimePictureBlobCache.get(pictureId);
  if (cached && cached.size > 0) return cached;
  const db = await openVaultDb();
  if (!db.objectStoreNames.contains("pictureBlobs")) return null;
  const tx = db.transaction("pictureBlobs", "readonly");
  const rec = await idbReq(tx.objectStore("pictureBlobs").get(pictureId));
  const blob = rec ? (rec.blob as Blob) : null;
  if (blob && blob.size > 0) {
    runtimePictureBlobCache.set(pictureId, blob);
  }
  return blob;
}

export async function deleteVaultPicture(pictureId: string): Promise<void> {
  runtimePictureBlobCache.delete(pictureId);
  const db = await openVaultDb();
  const tx = db.transaction(["pictures", "pictureBlobs"], "readwrite");
  tx.objectStore("pictures").delete(pictureId);
  tx.objectStore("pictureBlobs").delete(pictureId);
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function extractPictureMetadata(
  file: Blob,
  fileName: string,
  isPrivate = false
): Promise<VaultPicture> {
  const url = URL.createObjectURL(file);
  try {
    const dims = await new Promise<{ width: number; height: number; thumb: string }>((resolve) => {
      const img = new Image();
      img.onload = () => {
        let thumb = "";
        try {
          const maxSide = 360;
          const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round((img.naturalWidth || 320) * scale));
          canvas.height = Math.max(1, Math.round((img.naturalHeight || 240) * scale));
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            thumb = canvas.toDataURL("image/jpeg", 0.78);
          }
        } catch {
          // ignore
        }
        resolve({
          width: img.naturalWidth || 0,
          height: img.naturalHeight || 0,
          thumb,
        });
      };
      img.onerror = () => resolve({ width: 0, height: 0, thumb: "" });
      img.src = url;
      setTimeout(() => resolve({ width: 0, height: 0, thumb: "" }), 4000);
    });

    return {
      id: `pic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      title: fileName.replace(/\.[^/.]+$/, "") || fileName,
      fileName,
      sizeBytes: file.size,
      width: dims.width,
      height: dims.height,
      mimeType: file.type || "image/jpeg",
      thumbnailDataUrl: dims.thumb,
      isPrivate,
      addedAt: new Date().toISOString(),
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// === INDEPENDENT 3-SCOPE LOCK CONFIGS (APP / VIDEO / PICTURE) ===
const LOCK_CONFIGS_KEY = "dubox_scope_locks_v1";
const APP_LOCK_SETTINGS_KEY = "dubox_app_lock_settings_v1";

export const DEFAULT_APP_LOCK_SETTINGS: AppLockSettings = {
  lockAppOnLaunch: false,
  lockAdminTab: false,
  lockMusicTab: false,
  entries: [
    { id: "dubox_launch", name: "Dubox Player App", category: "System App", locked: false, isSystemSection: true },
    { id: "dubox_admin", name: "Admin Console", category: "Dubox Section", locked: false, isSystemSection: true },
    { id: "dubox_music", name: "Music & Audio Vault", category: "Dubox Section", locked: false, isSystemSection: true },
  ],
};

export function loadLockConfigs(): AllLockConfigs {
  try {
    const raw = localStorage.getItem(LOCK_CONFIGS_KEY);
    const parsed: AllLockConfigs = raw ? (JSON.parse(raw) as AllLockConfigs) : {};
    // Preserve legacy single privacy PIN as Video Lock only if Video Lock isn't configured yet
    if (!parsed.video) {
      const legacyPin = localStorage.getItem("dubox_privacy_pin");
      if (legacyPin && legacyPin.length >= 4) {
        parsed.video = {
          method: "pin",
          secret: legacyPin,
          updatedAt: new Date().toISOString(),
        };
      }
    }
    return parsed;
  } catch {
    return {};
  }
}

export function saveScopeLockConfig(
  scope: LockScope,
  config: ScopeLockConfig | null
): AllLockConfigs {
  const current = loadLockConfigs();
  if (config) {
    current[scope] = config;
  } else {
    delete current[scope];
  }
  try {
    localStorage.setItem(LOCK_CONFIGS_KEY, JSON.stringify(current));
    if (scope === "video") {
      if (config && config.method === "pin") {
        localStorage.setItem("dubox_privacy_pin", config.secret);
      } else if (!config) {
        localStorage.removeItem("dubox_privacy_pin");
      }
    }
  } catch {
    // ignore quota errors
  }
  return current;
}

export function loadAppLockSettings(): AppLockSettings {
  try {
    const raw = localStorage.getItem(APP_LOCK_SETTINGS_KEY);
    if (!raw) return DEFAULT_APP_LOCK_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppLockSettings>;
    return {
      lockAppOnLaunch: Boolean(parsed.lockAppOnLaunch),
      lockAdminTab: Boolean(parsed.lockAdminTab),
      lockMusicTab: Boolean(parsed.lockMusicTab),
      entries:
        Array.isArray(parsed.entries) && parsed.entries.length > 0
          ? parsed.entries
          : DEFAULT_APP_LOCK_SETTINGS.entries,
    };
  } catch {
    return DEFAULT_APP_LOCK_SETTINGS;
  }
}

export function saveAppLockSettings(next: AppLockSettings): AppLockSettings {
  try {
    localStorage.setItem(APP_LOCK_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

