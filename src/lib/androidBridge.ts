export interface NativeAndroidPermissionStatus {
  usageAccess: boolean;
  overlay: boolean;
  allFiles: boolean;
  mediaAccess?: boolean;
  supportsUsageAccess?: boolean;
  supportsOverlay?: boolean;
  supportsAllFiles?: boolean;
}

export interface NativeInstalledApp {
  packageName: string;
  name: string;
  iconDataUrl: string;
  locked: boolean;
}

export interface NativeMediaItem {
  mediaStoreId: number;
  path: string;
  fileName: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  durationSec?: number;
  mimeType: string;
  streamUrl: string;
  thumbUrl?: string;
}

export function getLocalMediaBaseUrl(): string {
  const b = getAndroidBridge();
  if (b && typeof b.getLocalServerBaseUrl === "function") {
    try {
      const url = b.getLocalServerBaseUrl();
      if (url && url.startsWith("http://127.0.0.1:")) {
        return url.replace(/\/+$/, "");
      }
    } catch {
      // ignore
    }
  }
  return "https://dubox-local.android";
}

export function healNativeMediaUrl(
  id: string,
  currentUrl: string | undefined,
  mediaType: "video" | "image"
): string | undefined {
  if (!isNativeAndroidApk()) return currentUrl;
  const base = getLocalMediaBaseUrl();
  if (currentUrl) {
    const mediaQueryMatch = currentUrl.match(/^https?:\/\/(?:dubox-local\.android|127\.0\.0\.1:\d+)(\/(?:media|thumb)\?.*)$/);
    if (mediaQueryMatch) {
      return `${base}${mediaQueryMatch[1]}`;
    }
    if (currentUrl.startsWith(`${base}/`)) {
      return currentUrl;
    }
  }
  const match = id.match(/^nat(?:vid|pic)_(\d+)_/);
  if (match) {
    return `${base}/media?id=${match[1]}&type=${mediaType}`;
  }
  return currentUrl;
}

export function buildNativeThumbUrl(
  id: string,
  mediaType: "video" | "image"
): string | undefined {
  if (!isNativeAndroidApk()) return undefined;
  const match = id.match(/^nat(?:vid|pic)_(\d+)_/);
  if (match) {
    return `${getLocalMediaBaseUrl()}/thumb?id=${match[1]}&type=${mediaType}`;
  }
  return undefined;
}

export function extractNativeMediaStoreId(id: string): number {
  const match = id.match(/^nat(?:vid|pic)_(\d+)_/);
  return match ? Number(match[1]) : 0;
}

export interface DuboxAndroidLockerBridge {
  getPermissionStatusJson(): string;
  getLocalServerBaseUrl?(): string;
  playNativeVideo?(mediaStoreId: number, path: string, mimeType: string): boolean;
  hasMediaPermission?(): boolean;
  requestMediaPermission?(): void;
  requestUsageAccessPermission(): void;
  requestOverlayPermission(): void;
  requestAllFilesPermission(): void;
  syncPatternHash(sha256Hex: string): void;
  syncRawPattern(patternCode: string): void;
  getInstalledAppsJson(): string;
  setAppLocked(packageName: string, locked: boolean): boolean;
  listGalleryVideosJson(): string;
  listGalleryPicturesJson(): string;
  lockMediaFile(originalPath: string, mediaType: "video" | "picture"): string;
  unlockMediaFile(vaultPath: string, originalPath: string, mediaType: "video" | "picture"): string;
  deleteMediaStoreEntry(mediaStoreId: number, mediaType: "video" | "picture"): boolean;
  hasNotificationListenerAccess?(): boolean;
  requestNotificationListenerPermission?(): void;
  configureMerchantWebhookSync?(webhookUrl: string, webhookSecret: string, enabled: boolean): boolean;
  getMerchantSyncEnabled?(): boolean;
}

export function parseNativeLockResult(
  raw: string
): { ok: boolean; vaultPath?: string; streamUrl?: string; deletedOriginal?: boolean } {
  if (!raw) return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed) as {
        ok: boolean;
        vaultPath?: string;
        streamUrl?: string;
        deletedOriginal?: boolean;
      };
    } catch {
      return { ok: false };
    }
  }
  // Legacy APKs returned the raw vault file path string on success
  if (trimmed.startsWith("/")) {
    return {
      ok: true,
      vaultPath: trimmed,
      streamUrl: `https://dubox-local.android/media?path=${encodeURIComponent(trimmed)}`,
    };
  }
  return { ok: false };
}

export function getAndroidBridge(): DuboxAndroidLockerBridge | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { DuboxAndroidLocker?: DuboxAndroidLockerBridge };
  return w.DuboxAndroidLocker || null;
}

export function isNativeAndroidApk(): boolean {
  return getAndroidBridge() !== null;
}

export function getAndroidPermissionStatus(): NativeAndroidPermissionStatus {
  const b = getAndroidBridge();
  if (!b) return { usageAccess: false, overlay: false, allFiles: false };
  try {
    return JSON.parse(b.getPermissionStatusJson()) as NativeAndroidPermissionStatus;
  } catch {
    return { usageAccess: false, overlay: false, allFiles: false };
  }
}

export function getInstalledAndroidApps(): NativeInstalledApp[] {
  const b = getAndroidBridge();
  if (!b) return [];
  try {
    return JSON.parse(b.getInstalledAppsJson()) as NativeInstalledApp[];
  } catch {
    return [];
  }
}

export function listNativeGalleryVideos(): NativeMediaItem[] {
  const b = getAndroidBridge();
  if (!b) return [];
  try {
    return JSON.parse(b.listGalleryVideosJson()) as NativeMediaItem[];
  } catch {
    return [];
  }
}

export function listNativeGalleryPictures(): NativeMediaItem[] {
  const b = getAndroidBridge();
  if (!b) return [];
  try {
    return JSON.parse(b.listGalleryPicturesJson()) as NativeMediaItem[];
  } catch {
    return [];
  }
}
