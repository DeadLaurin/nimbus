export interface UserPreferences {
  declutter: boolean;
  default_expiry: string;
  default_max_views: number;
  default_folder_id: string;
  default_private: boolean;
  default_link_mode: 'raw' | 'preview';
  copy_after_upload: boolean;
  compress_images: 'off' | 'balanced' | 'small';
  filename_mode: 'random' | 'original';
  strip_metadata: boolean;
  encrypt_uploads?: boolean;
}

export interface User {
  id: string;
  username: string;
  displayName: string | null;
  email: string | null;
  role: 'admin' | 'user';
  status: 'active' | 'locked' | 'disabled';
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
  mustChangePassword: boolean;
  twoFactorEnabled: boolean;
  quotaBytes: number;
  maxUploadBytes: number;
  fileLimit: number;
  lockedReason: string | null;
  avatarUrl: string | null;
  preferences: UserPreferences;
}

export interface Bootstrap {
  storageEnabled?: boolean;
  vaultStorage?: boolean;
  encryptedUploads?: boolean;
  name: string;
  version: string;
  setupRequired: boolean;
  container: boolean;
  siteUrl: string;
  publicUploads: boolean;
  publicUploadLimits: { maxUploadBytes: number; quotaBytes: number; fileLimit: number };
  lockdown: boolean;
  snowfall: boolean;
  snowfallIntensity: number;
  dune: boolean;
  duneIntensity: number;
  fireworks: boolean;
  invitesEnabled: boolean;
  previewPages: boolean;
  maxUploadBytes: number;
  storageQuotaBytes: number;
  chunkSize: number;
  passkeysAvailable: boolean;
  auth: { session: boolean; apiTokens: boolean; passkeys: boolean; totp: boolean };
}

export interface SetupStatus {
  setupRequired: boolean;
  version: string;
  siteName: string;
  siteUrl: string;
  caddy: { mode: string; enabled: boolean; domain: string };
}

export interface StatsPoint {
  day: string;
  label: string;
  count: number;
  bytes: number;
  views: number;
}

export interface AdminStatsPoint {
  day: string;
  label: string;
  count: number;
  bytes: number;
  views: number;
  bandwidth: number;
}

export interface AdminServerStats {
  totals: {
    users: number;
    activeUsers: number;
    admins: number;
    files: number;
    bytes: number;
    views: number;
    todayFiles: number;
    todayBytes: number;
    bandwidthBytes: number;
    bandwidth7d: number;
    range: string;
    rangeDays: number;
    bucketDays: number;
  };
  series: AdminStatsPoint[];
  users: {
    id: string;
    username: string;
    displayName: string | null;
    role: string;
    status: string;
    quotaBytes: number;
    files: number;
    bytes: number;
    views: number;
    bandwidth: number;
    avatarUrl: string | null;
  }[];
  topFiles: {
    id: string;
    name: string;
    originalName: string;
    mime: string;
    ext: string;
    size: number;
    views: number;
    ownerId: string;
    ownerName: string;
  }[];
}

export interface Stats {
  files: number;
  bytes: number;
  views: number;
  expiring: number;
  today: { files: number; bytes: number };
  quotaBytes: number;
  quotaPercent: number;
  scope: 'all' | 'mine';
  series: StatsPoint[];
}

export type FileKind = 'image' | 'video' | 'audio' | 'document' | 'file';

export interface FileFrame {
  mode: 'css' | 'image' | null;
  css: string;
  slice: number;
  width: number;
  imageUrl: string | null;
  pageCss: string;
  caption: string;
}

export interface FileItem {
  id: string;
  name: string;
  originalName: string;
  ext: string;
  mime: string;
  type?: string;
  size: number;
  width: number | null;
  height: number | null;
  kind: FileKind;
  url: string;
  rawUrl?: string;
  previewUrl?: string | null;
  shareUrl?: string;
  path: string;
  thumbnailUrl: string | null;
  createdAt: string;
  expiresAt: string | null;
  maxViews: number;
  views: number;
  protected: boolean;
  removedGps: boolean;
  ownerId: string | null;
  ownerName: string | null;
  uploadIp?: string | null;
  uploadUserAgent?: string | null;
  viaPublic?: boolean;
  quarantined: boolean;
  quarantinedAt?: string | null;
  quarantineReason?: string | null;
  folderId: string | null;
  folderName: string | null;
  frame: FileFrame | null;
}

export interface Folder {
  id: string;
  name: string;
  color: string;
  files: number;
  bytes: number;
  isPublic: boolean;
  publicUrl: string | null;
  publicUpload: boolean;
  uploadUrl: string | null;
  uploadClosesAt: string | null;
  uploadMaxFiles: number;
  uploadFiles: number;
  uploadOpen: boolean;
  uploadClosedReason: string | null;
  uploadMaxUploadBytes: number;
  createdAt: string;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  secret?: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ShortLink {
  id: string;
  code: string;
  url: string;
  title?: string | null;
  shortUrl: string;
  clicks: number;
  maxClicks?: number;
  active?: boolean;
  locked?: boolean;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt?: string;
  ownerId?: string | null;
  ownerName?: string | null;
}

export interface FilesResult {
  files: FileItem[];
  total: number;
  page: number;
  pages: number;
  hasMore: boolean;
  scope?: string;
}

export interface UploadOptions {
  deletesAt?: string;
  maxViews?: number;
  password?: string;
  folderId?: string | null;
  filenameMode?: 'random' | 'original';
  stripMetadata?: boolean;
  encrypt?: boolean;
  compress?: 'off' | 'balanced' | 'small';
}

export interface UploadResult {
  files: FileItem[];
  urls: string[];
  expiresAt: string | null;
  partialSuccess: boolean;
}

export interface AdminUser extends User {
  files: number;
  storageBytes: number;
  usagePercent: number;
  passkeyCount: number;
}

export interface AdminOverview {
  users: { total: number; active: number; locked: number; admins: number };
  files: { total: number; bytes: number; views: number };
  reports: { open: number };
  quarantine?: { count: number };
  ipBans?: { active: number };
  recentUsers: AdminUser[];
  recentFiles: FileItem[];
  version: string;
  caddy: { enabled: boolean; domain: string };
}

export interface IpBan {
  id: string;
  target: string;
  reason: string | null;
  createdBy: { id: string; username: string | null } | null;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  active: boolean;
}

export interface AdminReport {
  id: string;
  reporter: { id: string; username: string };
  file: { id: string; name: string; originalName: string; mime: string; size: number; ownerId: string } | null;
  shortLink: { id: string; code: string; url: string } | null;
  targetUrl: string | null;
  reason: string;
  details: string | null;
  status: 'open' | 'reviewing' | 'resolved' | 'dismissed';
  resolutionNote: string | null;
  reviewedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserReport {
  id: string;
  target: { type: 'file' | 'link' | 'url'; name?: string; code?: string; url?: string; id?: string };
  reason: string;
  details: string | null;
  status: 'open' | 'reviewing' | 'resolved' | 'dismissed';
  resolutionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PasskeyInfo {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SecurityStatus {
  twoFactorEnabled: boolean;
  recoveryCodesRemaining: number;
  passkeys: PasskeyInfo[];
}

export interface TwoFactorSetup {
  secret: string;
  otpauth: string;
  qrDataUrl: string;
}

export interface BackupInfo {
  name: string;
  size: number;
  createdAt: string;
}

export interface BackupSettings {
  enabled: boolean;
  intervalHours: number;
  retention: number;
  lastBackupAt: string | null;
}

export interface CaddyStatus {
  mode: string;
  enabled: boolean;
  domain: string;
  email: string;
  binaryPresent: boolean;
  binaryPath: string;
  version: string | null;
  running: boolean;
  pid: number | null;
  configPath: string;
  configPresent: boolean;
  logPath: string;
  platform: string;
  arch: string;
}

export interface UpdateJob {
  id: string;
  status: 'queued' | 'running' | 'restarting' | 'success' | 'failed' | 'idle';
  step: string;
  startedAt: string;
  finishedAt: string | null;
  fromVersion: string;
  toVersion: string | null;
  behind: number;
  ahead: number;
  latest: string;
  checkedAt: string;
  logFile: string;
  backup: string;
  error: string | null;
}

export interface UpdateStatus {
  supported: boolean;
  enabled: boolean;
  autoUpdate: boolean;
  branch: string;
  remote: string;
  version: string;
  commit: string | null;
  branchName: string | null;
  dirty: boolean;
  behind: number | null;
  ahead: number | null;
  available: boolean | null;
  latest: string | null;
  checkedAt: string | null;
  job: UpdateJob | null;
  restartMode: string;
  supervisedRestart: boolean;
  container: boolean;
  error?: string;
  remoteUrl?: string | null;
}

export interface AdminSettings {
  settings: Record<string, string>;
  version: string;
  environment: {
    publicUrl: string;
    dataDir: string;
    maxUploadBytes: number;
    storageQuotaBytes: number;
    publicUploads: boolean;
    secureCookies: boolean;
    gitRemote: string;
    gitBranch: string;
    restartCommandConfigured: boolean;
    githubTokenConfigured: boolean;
  };
}

export interface Invite {
  id: string;
  code: string;
  note: string | null;
  uses: number;
  maxUses: number;
  remaining: number | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  valid: boolean;
  reason: string | null;
  link: string;
}

export interface AuditEntry {
  id: string;
  userId: string | null;
  username: string | null;
  action: string;
  method: string | null;
  path: string | null;
  status: number | null;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  userAgent: string | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
}

export type ToastTone = 'success' | 'error' | 'info';

export interface Toast {
  id: number;
  title: string;
  description?: string;
  tone: ToastTone;
}
