export interface NativeAndroidPermissionStatus {
  usageAccess: boolean;
  overlay: boolean;
  allFiles: boolean;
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
  durationSec?: number;
  mimeType: string;
  streamUrl: string;
  thumbUrl?: string;
}

export function healNativeMediaUrl(
  id: string,
  currentUrl: string | undefined,
  mediaType: "video" | "image"
): string | undefined {
  if (!isNativeAndroidApk()) return currentUrl;
  if (currentUrl && currentUrl.startsWith("https://dubox-local.android/")) {
    return currentUrl;
  }
  const match = id.match(/^nat(?:vid|pic)_(\d+)_/);
  if (match) {
    return `https://dubox-local.android/media?id=${match[1]}&type=${mediaType}`;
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
    return `https://dubox-local.android/thumb?id=${match[1]}&type=${mediaType}`;
  }
  return undefined;
}

export interface DuboxAndroidLockerBridge {
  getPermissionStatusJson(): string;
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
