export type LanguageTier = 'national' | 'regional';

export interface WorldLanguage {
  code: string;
  name: string;
  nativeName: string;
  country: string;
  countryCode: string;
  tier: LanguageTier;
  defaultPaid: boolean;
  defaultPricePkr: number;
  popular?: boolean;
  aliases?: string;
}

export interface AdPlacementConfig {
  enabled: boolean;
  label: string;
  description: string;
  frequency: string;
}

export type LanguagePricingMode = 'free' | 'ads' | 'paid';

export interface LanguagePricingRule {
  mode?: LanguagePricingMode;
  isPaid: boolean;
  pricePkr: number;
  adsRequired?: number;
}

export interface AdminConfig {
  appName: string;
  adsEnabled: boolean;
  adMobAutoServe: boolean;
  adMobAppId: string;
  adPlacements: {
    appOpen: AdPlacementConfig;
    dubbingStart: AdPlacementConfig;
    videoCut: AdPlacementConfig;
    inPlayerBanner: AdPlacementConfig;
    offlineDubbedAd: AdPlacementConfig;
    originalMinimalAds: AdPlacementConfig;
  };
  easypaisa: {
    enabled: boolean;
    number: string;
    accountTitle: string;
  };
  jazzcash: {
    enabled: boolean;
    number: string;
    accountTitle: string;
  };
  bankAccount?: {
    enabled: boolean;
    bankName: string;
    accountNumber: string;
    iban: string;
    accountTitle: string;
    raastId?: string;
  };
  defaultRegionalMode?: LanguagePricingMode;
  defaultRegionalAdsRequired?: number;
  defaultRegionalPricePkr: number;
  defaultNationalPricePkr?: number;
  languageOverrides: Record<string, LanguagePricingRule>;
  offlineAdHeadline: string;
  offlineAdCta: string;
}

export interface LanguageStat {
  languageCode: string;
  languageName: string;
  count: number;
  revenuePkr: number;
  lastDownloadedAt: string;
}

export interface AnalyticsData {
  totalAppSessions: number;
  totalDubDownloads: number;
  totalRevenuePkr: number;
  languageStats: Record<string, LanguageStat>;
}

export interface PaymentSubmission {
  id: string;
  orderRef?: string;
  videoId?: string;
  videoTitle: string;
  languageCode: string;
  languageName: string;
  amountPkr: number;
  method: 'easypaisa' | 'jazzcash' | 'bank';
  senderPhone: string;
  trxId: string;
  status: 'verified' | 'pending' | 'rejected';
  verifiedVia?: 'webhook' | 'gateway' | 'sms_paste' | 'admin';
  verificationNote?: string;
  consumedVideoId?: string;
  consumedAt?: string;
  createdAt: string;
}

export interface VerifiedAccountCredit {
  id: string;
  method: 'easypaisa' | 'jazzcash' | 'bank';
  trxId: string;
  amountPkr: number;
  senderPhone?: string;
  rawSummary: string;
  source: 'webhook' | 'gateway' | 'sms_paste';
  receivedAt: string;
  claimedByPaymentId?: string;
}

export interface IssueReport {
  id: string;
  source: 'user' | 'admin';
  title: string;
  description: string;
  status: 'open' | 'resolved';
  resolutionNote?: string;
  createdAt: string;
}

export interface DubSpeakerProfile {
  speakerId: string;
  characterLabel: string;
  roleType: 'hero' | 'heroine' | 'villain' | 'supporting' | 'crowd' | 'narrator';
  gender: 'male' | 'female' | 'neutral';
  ageGroup: 'child' | 'young' | 'adult' | 'elder';
  estimatedAgeYears?: number;
  voiceName: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';
  voiceStyle: string;
  pitchShiftSemitones: number;
  speakingRate: number;
  userPitchDeltaSemitones?: number;
  userGainBoost?: number;
  locked?: boolean;
}

export interface DubDialogueSegment {
  id: string;
  speakerId: string;
  startSec: number;
  endSec: number;
  originalText: string;
  translatedText: string;
  emotion: string;
  deliveryType?: 'dialogue' | 'singing' | 'crowd';
  audioBase64?: string;
  audioMime?: string;
}

export interface DubbedTrack {
  id: string;
  videoId: string;
  languageCode: string;
  languageName: string;
  nativeName: string;
  detectedSourceLanguage: string;
  ambienceSummary: string;
  speakers: DubSpeakerProfile[];
  segments: DubDialogueSegment[];
  bgAudioBase64?: string;
  voiceBakedOnServer?: boolean;
  syncOffsetSec: number;
  preserveBackgroundAudio: boolean;
  focusedSpeakerId?: string | null;
  bgVolumeScale?: number;
  dubVolumeScale?: number;
  keepOriginalSongs?: boolean;
  muteOriginalVocals?: boolean;
  downloadedAt: string;
  sizeBytes: number;
  vaultProtected: boolean;
}

export interface VaultVideo {
  id: string;
  title: string;
  fileName: string;
  folder: string;
  durationSec: number;
  sizeBytes: number;
  width: number;
  height: number;
  resolutionLabel: string;
  mimeType: string;
  thumbnailDataUrl: string;
  isFavorite: boolean;
  isPrivate: boolean;
  playlistNames: string[];
  addedAt: string;
  lastPositionSec: number;
  hasBlob: boolean;
  sourceHandleId?: string;
  sourceSubPath?: string[];
  nativeOriginalPath?: string;
  nativeVaultPath?: string;
  nativeStreamUrl?: string;
}

export interface ExtractedAudioItem {
  id: string;
  videoId: string;
  title: string;
  durationSec: number;
  sizeBytes: number;
  mimeType: string;
  createdAt: string;
}

export interface ActiveDubJob {
  jobKey: string;
  videoId: string;
  videoTitle: string;
  languageCode: string;
  languageName: string;
  percent: number;
  detail: string;
  paused: boolean;
}

export type VideoResolutionTarget = "original" | "480p" | "720p" | "1080p" | "2k" | "4k";

export interface ActiveConvertJob {
  videoId: string;
  targetResolution: VideoResolutionTarget;
  label: string;
  percent: number;
  detail: string;
}

export type LockScope = "app" | "video" | "picture";

export type LockMethod = "pin" | "pattern" | "password" | "biometric";

export interface ScopeLockConfig {
  method: LockMethod;
  secret: string;
  backupPin?: string;
  credentialId?: string;
  updatedAt: string;
}

export type AllLockConfigs = Partial<Record<LockScope, ScopeLockConfig>>;

export interface VaultPicture {
  id: string;
  title: string;
  fileName: string;
  sizeBytes: number;
  width: number;
  height: number;
  mimeType: string;
  thumbnailDataUrl: string;
  isPrivate: boolean;
  addedAt: string;
  sourceHandleId?: string;
  sourceSubPath?: string[];
  nativeOriginalPath?: string;
  nativeVaultPath?: string;
  nativeStreamUrl?: string;
}

export interface ProtectedAppEntry {
  id: string;
  name: string;
  category: string;
  locked: boolean;
  isSystemSection?: boolean;
}

export interface AppLockSettings {
  lockAppOnLaunch: boolean;
  lockAdminTab: boolean;
  lockMusicTab: boolean;
  entries: ProtectedAppEntry[];
}

