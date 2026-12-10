import { useEffect, useRef, useState, type FormEvent } from 'react';
import { startRegistration } from '@simplewebauthn/browser';
import {
  BarChart3,
  Camera,
  Check,
  Copy,
  Flag,
  Database,
  Eye,
  Fingerprint,
  FolderOpen,
  HardDrive,
  KeyRound,
  Layers,
  LoaderCircle,
  LockKeyhole,
  Plus,
  QrCode,
  Settings2,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  UploadCloud,
  UserRound,
} from 'lucide-react';
import type {
  ApiToken,
  Bootstrap,
  Folder,
  PasskeyInfo,
  SecurityStatus,
  Stats,
  TwoFactorSetup,
  User,
  UserPreferences,
} from '../lib/types';
import { api, ApiError } from '../lib/api';
import { ApiPage } from './ApiPage';
import { ReportsPage } from './ReportsPage';
import { StatsChart } from '../components/StatsChart';
import { cn, copyText, formatBytes, formatDate } from '../lib/utils';
import {
  Badge,
  Button,
  ConfirmDialog,
  CopyButton,
  Input,
  Label,
  Modal,
  Select,
  SpinnerBlock,
  Switch,
  Tabs,
  useToast,
} from '../components/ui';


type SettingsTab = 'account' | 'usage' | 'reports' | 'api' | 'defaults' | 'security' | 'folders';

export function SettingsPage({
  user,
  bootstrap,
  folders,
  foldersLoading,
  onUpdateProfile,
  onUploadAvatar,
  onRemoveAvatar,
  onChangePassword,
  onCreateFolder,
  onDeleteFolder,
  onUpdateFolder,
  onUpdatePreferences,
  onOpenAdmin,
  onStorageSettingsChanged,
  apiBaseUrl,
  tokens,
  tokensLoading,
  onCreateToken,
  onDeleteToken,
  maxUploadBytes,
  chunkSize,
}: {
  user: User;
  bootstrap: Bootstrap | null;
  folders: Folder[];
  foldersLoading: boolean;
  onUpdateProfile: (username: string) => Promise<void>;
  onUploadAvatar: (file: File) => Promise<void>;
  onRemoveAvatar: () => Promise<void>;
  onChangePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  onCreateFolder: (name: string, color: string) => Promise<void>;
  onDeleteFolder: (folder: Folder) => void;
  onUpdateFolder: (folder: Folder, changes: Record<string, unknown>) => Promise<Folder>;
  onUpdatePreferences: (preferences: Partial<UserPreferences>) => Promise<UserPreferences>;
  onOpenAdmin: () => void;
  onStorageSettingsChanged: () => Promise<void>;
  apiBaseUrl: string;
  tokens: ApiToken[];
  tokensLoading: boolean;
  onCreateToken: (name: string) => Promise<ApiToken>;
  onDeleteToken: (token: ApiToken) => void;
  maxUploadBytes: number;
  chunkSize: number;
}) {
  const { notify } = useToast();
  const [storageBusy, setStorageBusy] = useState(false);

  async function toggleVaultStorage(enabled: boolean) {
    setStorageBusy(true);
    try {
      await api.put('/api/storage/settings', { enabled });
      await onStorageSettingsChanged();
    } catch (caught) {
      notify({ title: 'Vault settings could not be saved', description: caught instanceof Error ? caught.message : undefined, tone: 'error' });
    } finally {
      setStorageBusy(false);
    }
  }

  const [tab, setTab] = useState<SettingsTab>(() => {
    const requested = new URLSearchParams(window.location.hash.split('?')[1] || '').get('tab');
    return ['account', 'usage', 'reports', 'api', 'defaults', 'security', 'folders'].includes(String(requested))
      ? (requested as SettingsTab)
      : 'account';
  });
  const [username, setUsername] = useState(user.username);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileMessage, setProfileMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(
    null,
  );
  const [stats, setStats] = useState<Stats | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const avatarInput = useRef<HTMLInputElement>(null);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordMessage, setPasswordMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(
    null,
  );

  const [defaultExpiry, setDefaultExpiry] = useState(user.preferences.default_expiry || '');
  const [defaultViews, setDefaultViews] = useState(String(user.preferences.default_max_views || 0));
  const [defaultFolder, setDefaultFolder] = useState(user.preferences.default_folder_id || '');
  const [linkMode, setLinkMode] = useState(user.preferences.default_link_mode || 'raw');
  const [copyAfter, setCopyAfter] = useState(user.preferences.copy_after_upload !== false);
  const [compression, setCompression] = useState(user.preferences.compress_images || 'off');
  const [filenameMode, setFilenameMode] = useState(user.preferences.filename_mode || 'random');
  const [stripMetadata, setStripMetadata] = useState(user.preferences.strip_metadata !== false);
  const [encryptUploads, setEncryptUploads] = useState(user.preferences.encrypt_uploads === true);
  const [defaultsBusy, setDefaultsBusy] = useState(false);
  const [defaultsMessage, setDefaultsMessage] = useState('');
  const [declutterBusy, setDeclutterBusy] = useState(false);

  const [folderName, setFolderName] = useState('');
  const [folderColor, setFolderColor] = useState('amber');
  const [folderBusy, setFolderBusy] = useState(false);
  const [folderError, setFolderError] = useState('');
  const [dropFolder, setDropFolder] = useState<Folder | null>(null);
  const [dropMaxFiles, setDropMaxFiles] = useState('0');
  const [dropClosesAt, setDropClosesAt] = useState('');
  const [dropBusy, setDropBusy] = useState(false);

  const [security, setSecurity] = useState<SecurityStatus | null>(null);
  const [securityBusy, setSecurityBusy] = useState(false);
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [setupCode, setSetupCode] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [disableOpen, setDisableOpen] = useState(false);
  const [disablePassword, setDisablePassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [passkeyName, setPasskeyName] = useState('This device');
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [removePasskey, setRemovePasskey] = useState<PasskeyInfo | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  useEffect(() => {
    api.get<Stats>('/api/stats?scope=mine').then(setStats).catch(() => {});
  }, [user.id, user.avatarUrl]);

  async function changeAvatar(file: File | undefined) {
    if (!file) return;
    setAvatarBusy(true);
    try {
      await onUploadAvatar(file);
    } catch (caught) {
      notify({ title: 'Could not update profile picture', description: caught instanceof Error ? caught.message : 'Try again', tone: 'error' });
    } finally {
      setAvatarBusy(false);
    }
  }

  async function clearAvatar() {
    setAvatarBusy(true);
    try {
      await onRemoveAvatar();
    } catch (caught) {
      notify({ title: 'Could not remove profile picture', description: caught instanceof Error ? caught.message : 'Try again', tone: 'error' });
    } finally {
      setAvatarBusy(false);
    }
  }

  useEffect(() => {
    setUsername(user.username);
    setDefaultExpiry(user.preferences.default_expiry || '');
    setDefaultViews(String(user.preferences.default_max_views || 0));
    setDefaultFolder(user.preferences.default_folder_id || '');
    setLinkMode(user.preferences.default_link_mode || 'raw');
    setCopyAfter(user.preferences.copy_after_upload !== false);
    setCompression(user.preferences.compress_images || 'off');
    setFilenameMode(user.preferences.filename_mode || 'random');
    setStripMetadata(user.preferences.strip_metadata !== false);
    setEncryptUploads(user.preferences.encrypt_uploads === true);
  }, [user]);

  useEffect(() => {
    if (tab !== 'security' || security) return;
    api
      .get<SecurityStatus>('/api/auth/security')
      .then(setSecurity)
      .catch(() => setSecurity(null));
  }, [tab, security]);

  async function refreshSecurity() {
    const next = await api.get<SecurityStatus>('/api/auth/security');
    setSecurity(next);
    return next;
  }

  async function saveProfile(event: FormEvent) {
    event.preventDefault();
    if (username.trim() === user.username) {
      setProfileMessage({ tone: 'ok', text: 'No changes to save.' });
      return;
    }
    setProfileBusy(true);
    setProfileMessage(null);
    try {
      await onUpdateProfile(username.trim());
      setProfileMessage({ tone: 'ok', text: 'Profile updated.' });
    } catch (caught) {
      setProfileMessage({
        tone: 'error',
        text: caught instanceof ApiError ? caught.message : 'Could not update profile',
      });
    } finally {
      setProfileBusy(false);
    }
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    setPasswordMessage(null);
    if (newPassword.length < 8) {
      setPasswordMessage({ tone: 'error', text: 'New password must be at least 8 characters.' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordMessage({ tone: 'error', text: 'The new passwords do not match.' });
      return;
    }
    setPasswordBusy(true);
    try {
      await onChangePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordMessage({ tone: 'ok', text: 'Password updated. Other sessions were signed out.' });
    } catch (caught) {
      setPasswordMessage({
        tone: 'error',
        text: caught instanceof ApiError ? caught.message : 'Could not update password',
      });
    } finally {
      setPasswordBusy(false);
    }
  }

  async function saveDefaults(event: FormEvent) {
    event.preventDefault();
    setDefaultsBusy(true);
    setDefaultsMessage('');
    try {
      await onUpdatePreferences({
        default_expiry: defaultExpiry,
        default_max_views: Number(defaultViews) || 0,
        default_folder_id: defaultFolder,
        default_link_mode: linkMode,
        copy_after_upload: copyAfter,
        compress_images: compression,
        filename_mode: filenameMode,
        strip_metadata: stripMetadata,
        ...(bootstrap?.encryptedUploads ? { encrypt_uploads: encryptUploads } : {}),
      });
      setDefaultsMessage('Upload defaults saved.');
    } catch (caught) {
      setDefaultsMessage(caught instanceof ApiError ? caught.message : 'Could not save defaults.');
    } finally {
      setDefaultsBusy(false);
    }
  }

  async function toggleDeclutter(value: boolean) {
    setDeclutterBusy(true);
    try {
      await onUpdatePreferences({ declutter: value });
      notify({
        title: value ? 'Declutter mode on' : 'Declutter mode off',
        description: value ? 'Advanced navigation is tucked away.' : 'Full navigation is back.',
      });
    } catch (caught) {
      notify({
        title: 'Could not change mode',
        description: caught instanceof Error ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setDeclutterBusy(false);
    }
  }

  function localDateTimeInput(value: string | null) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  }

  function openDropSettings(folder: Folder) {
    setDropFolder(folder);
    setDropMaxFiles(String(folder.uploadMaxFiles || 0));
    setDropClosesAt(localDateTimeInput(folder.uploadClosesAt));
  }

  async function toggleFolderUpload(folder: Folder, enabled: boolean) {
    try {
      const updated = await onUpdateFolder(folder, { publicUpload: enabled });
      notify({
        title: enabled ? 'Upload link enabled' : 'Upload link disabled',
        description: enabled ? updated.uploadUrl || folder.name : folder.name,
      });
      if (enabled) openDropSettings(updated);
    } catch (caught) {
      notify({
        title: 'Could not update upload link',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    }
  }

  async function saveDropSettings(event: FormEvent) {
    event.preventDefault();
    if (!dropFolder || dropBusy) return;
    setDropBusy(true);
    try {
      const closesAt = dropClosesAt ? new Date(dropClosesAt).toISOString() : null;
      const updated = await onUpdateFolder(dropFolder, {
        uploadMaxFiles: Number(dropMaxFiles) || 0,
        uploadClosesAt: closesAt,
      });
      setDropFolder(updated);
      notify({ title: 'Upload link settings saved' });
    } catch (caught) {
      notify({
        title: 'Could not save upload settings',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setDropBusy(false);
    }
  }

  async function rotateDropLink() {
    if (!dropFolder || dropBusy) return;
    setDropBusy(true);
    try {
      const updated = await onUpdateFolder(dropFolder, { rotateUploadToken: true });
      setDropFolder(updated);
      notify({ title: 'Upload link rotated', description: updated.uploadUrl || '' });
    } catch (caught) {
      notify({
        title: 'Could not rotate upload link',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setDropBusy(false);
    }
  }

  async function disableDropLink() {
    if (!dropFolder || dropBusy) return;
    setDropBusy(true);
    try {
      await onUpdateFolder(dropFolder, { publicUpload: false });
      setDropFolder(null);
      notify({ title: 'Upload link disabled' });
    } catch (caught) {
      notify({
        title: 'Could not disable upload link',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setDropBusy(false);
    }
  }

  async function createFolder(event: FormEvent) {
    event.preventDefault();
    if (!folderName.trim() || folderBusy) return;
    setFolderBusy(true);
    setFolderError('');
    try {
      await onCreateFolder(folderName.trim(), folderColor);
      setFolderName('');
    } catch (caught) {
      setFolderError(caught instanceof ApiError ? caught.message : 'Could not create folder');
    } finally {
      setFolderBusy(false);
    }
  }

  async function startTwoFactor() {
    setSecurityBusy(true);
    try {
      const next = await api.post<TwoFactorSetup>('/api/auth/2fa/setup', {});
      setSetup(next);
      setSetupCode('');
    } catch (caught) {
      notify({
        title: 'Could not start two-factor setup',
        description: caught instanceof Error ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setSecurityBusy(false);
    }
  }

  async function enableTwoFactor(event: FormEvent) {
    event.preventDefault();
    setSecurityBusy(true);
    try {
      const result = await api.post<{ recoveryCodes: string[] }>('/api/auth/2fa/enable', {
        code: setupCode,
      });
      setSetup(null);
      setRecoveryCodes(result.recoveryCodes);
      await refreshSecurity();
      notify({ title: 'Two-factor authentication enabled' });
    } catch (caught) {
      notify({
        title: 'Could not enable two-factor',
        description: caught instanceof Error ? caught.message : 'Check the code and try again',
        tone: 'error',
      });
    } finally {
      setSecurityBusy(false);
    }
  }

  async function disableTwoFactor(event: FormEvent) {
    event.preventDefault();
    setSecurityBusy(true);
    try {
      await api.post('/api/auth/2fa/disable', {
        password: disablePassword,
        code: disableCode,
      });
      setDisableOpen(false);
      setDisablePassword('');
      setDisableCode('');
      await refreshSecurity();
      notify({ title: 'Two-factor authentication disabled' });
    } catch (caught) {
      notify({
        title: 'Could not disable two-factor',
        description: caught instanceof Error ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setSecurityBusy(false);
    }
  }

  async function addPasskey() {
    setPasskeyBusy(true);
    try {
      const begin = await api.post<{ options: Parameters<typeof startRegistration>[0]['optionsJSON']; challengeId: string }>(
        '/api/auth/passkeys/options',
        {},
      );
      const registration = await startRegistration({ optionsJSON: begin.options });
      await api.post('/api/auth/passkeys/verify', {
        challengeId: begin.challengeId,
        name: passkeyName.trim() || 'Passkey',
        response: registration,
      });
      await refreshSecurity();
      notify({ title: 'Passkey added' });
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === 'NotAllowedError') {
        notify({ title: 'Passkey prompt was cancelled', tone: 'error' });
      } else {
        notify({
          title: 'Could not add passkey',
          description: caught instanceof Error ? caught.message : 'Try again',
          tone: 'error',
        });
      }
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function removePasskeyNow() {
    if (!removePasskey) return;
    setRemoveBusy(true);
    try {
      await api.delete(`/api/auth/passkeys/${removePasskey.id}`);
      setRemovePasskey(null);
      await refreshSecurity();
      notify({ title: 'Passkey removed' });
    } catch (caught) {
      notify({
        title: 'Could not remove passkey',
        description: caught instanceof Error ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setRemoveBusy(false);
    }
  }

  const folderColors: Record<string, string> = {
    amber: 'bg-primary',
    sky: 'bg-[#6aa9e9]',
    green: 'bg-success',
    rose: 'bg-[#e98a9a]',
    violet: 'bg-[#b694e8]',
  };

  return (
    <main className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6">
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="size-1.5 rounded-full bg-primary" />
            <span className="eyebrow">Your account</span>
          </div>
          <h1 className="mt-2 text-xl font-bold tracking-tight sm:text-2xl">Settings</h1>
          <p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground sm:text-sm">
            Defaults, security, and the small details that make Nimbus yours.
          </p>
        </div>
        {user.role === 'admin' ? (
          <Button variant="outline" size="sm" onClick={onOpenAdmin}>
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            Admin console
          </Button>
        ) : null}
      </div>

      <Tabs
        value={tab}
        onChange={(value) => setTab(value as SettingsTab)}
        className="mb-4 border-b border-border/30 pb-2"
        options={[
          { value: 'account', label: 'Account', icon: <UserRound className="size-3.5" aria-hidden="true" /> },
          { value: 'usage', label: 'Statistics', icon: <BarChart3 className="size-3.5" aria-hidden="true" /> },
          { value: 'reports', label: 'Reports', icon: <Flag className="size-3.5" aria-hidden="true" /> },
          { value: 'api', label: 'API', icon: <Terminal className="size-3.5" aria-hidden="true" /> },
          { value: 'defaults', label: 'Defaults', icon: <Settings2 className="size-3.5" aria-hidden="true" /> },
          { value: 'security', label: 'Security', icon: <ShieldCheck className="size-3.5" aria-hidden="true" /> },
          { value: 'folders', label: 'Folders', icon: <FolderOpen className="size-3.5" aria-hidden="true" /> },
        ]}
      />

      {tab === 'account' && user.role === 'admin' && bootstrap?.vaultStorage ? (
          <div className="glass-card mb-4 flex items-center justify-between gap-4 rounded-2xl p-4">
            <div>
              <p className="text-sm font-semibold">Vault storage</p>
              <p className="text-xs text-muted-foreground">Allow members with Vault access to browse files and connect WebDAV clients.</p>
            </div>
            <Switch checked={Boolean(bootstrap.storageEnabled)} disabled={storageBusy} label="Enable Vault storage" onCheckedChange={(enabled) => void toggleVaultStorage(enabled)} />
          </div>
        ) : null}

        {tab === 'account' ? (
        <div className="grid gap-3 sm:gap-4 lg:grid-cols-2">
          <section className="glass-card rounded-2xl">
            <SectionHeader icon={UserRound} title="Profile" subtitle="How you appear inside Nimbus." />
            <form onSubmit={saveProfile} className="space-y-3 p-4">
              <div className="flex items-center gap-3 rounded-xl border border-border/40 bg-input/20 p-3">
                <span className="relative grid size-12 shrink-0 place-items-center overflow-hidden rounded-xl bg-secondary text-sm font-semibold">
                  {user.avatarUrl ? <img src={user.avatarUrl} alt="" className="size-full object-cover" /> : user.username.slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{user.displayName || user.username}</p>
                  <p className="text-2xs text-muted-foreground">
                    @{user.username} · joined {formatDate(user.createdAt)}
                  </p>
                </div>
                <Badge variant={user.role === 'admin' ? 'default' : 'outline'}>
                  {user.role === 'admin' ? 'Admin' : 'Member'}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={avatarInput}
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={(event) => {
                    void changeAvatar(event.target.files?.[0]);
                    event.target.value = '';
                  }}
                />
                <Button type="button" variant="outline" size="sm" onClick={() => avatarInput.current?.click()} disabled={avatarBusy}>
                  {avatarBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Camera className="size-3.5" aria-hidden="true" />}
                  Change photo
                </Button>
                {user.avatarUrl ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => void clearAvatar()} disabled={avatarBusy}>
                    <Trash2 className="size-3.5" aria-hidden="true" /> Remove
                  </Button>
                ) : null}
              </div>
              <div>
                <Label htmlFor="profile-username">Username</Label>
                <Input
                  id="profile-username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  minLength={3}
                  maxLength={32}
                  required
                />
              </div>
              {profileMessage ? <Message tone={profileMessage.tone} text={profileMessage.text} /> : null}
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={profileBusy}>
                  {profileBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  Save profile
                </Button>
              </div>
            </form>
          </section>

          <section className="glass-card rounded-2xl">
            <SectionHeader icon={Database} title="Account" subtitle="Server-managed limits and identity." />
            <dl className="space-y-2.5 p-4 text-xs">
              <InfoRow icon={Database} label="Version" value={`${bootstrap?.name || 'Nimbus'} ${bootstrap?.version || ''}`} />
              <InfoRow icon={HardDrive} label="Storage quota" value={user.quotaBytes ? formatBytes(user.quotaBytes) : 'Unlimited'} />
              <InfoRow icon={UploadCloud} label="Max upload" value={user.maxUploadBytes ? formatBytes(user.maxUploadBytes) : 'Server limit'} />
              <InfoRow icon={Layers} label="File limit" value={user.fileLimit ? `${user.fileLimit} files` : 'Unlimited'} />
              <InfoRow icon={LockKeyhole} label="Password" value="Change below" />
              <InfoRow icon={ShieldCheck} label="Two-factor" value={user.twoFactorEnabled ? 'Enabled' : 'Not enabled'} />
            </dl>
          </section>

          <section className="glass-card rounded-2xl lg:col-span-2">
            <SectionHeader icon={KeyRound} title="Change password" subtitle="Signs out your other sessions." />
            <form onSubmit={savePassword} className="space-y-3 p-4">
              <div className="grid gap-3 lg:grid-cols-[1fr_1fr_1fr]">
                <div>
                  <Label htmlFor="current-password">Current password</Label>
                  <Input
                    id="current-password"
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="new-password" hint="8+ characters">
                    New password
                  </Label>
                  <Input
                    id="new-password"
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    minLength={8}
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="confirm-password">Confirm</Label>
                  <Input
                    id="confirm-password"
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    minLength={8}
                    required
                  />
                </div>
              </div>
              {passwordMessage ? <Message tone={passwordMessage.tone} text={passwordMessage.text} /> : null}
              <div className="flex justify-end">
                <Button type="submit" size="sm" variant="outline" disabled={passwordBusy}>
                  {passwordBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  Update password
                </Button>
              </div>
            </form>
          </section>
        </div>
      ) : null}

      {tab === 'usage' ? (
        <div className="space-y-4">
          <section className="glass-card rounded-2xl">
            <SectionHeader icon={BarChart3} title="Your statistics" subtitle="Private to your account and the administrator." />
            <div className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
              <UsageStat icon={HardDrive} label="Files" value={stats ? String(stats.files) : '—'} />
              <UsageStat icon={Eye} label="Views" value={stats ? String(stats.views) : '—'} />
              <UsageStat icon={UploadCloud} label="Stored" value={stats ? formatBytes(stats.bytes) : '—'} />
              <UsageStat icon={Database} label="Uploaded today" value={stats ? `${stats.today.files} · ${formatBytes(stats.today.bytes)}` : '—'} />
            </div>
            <div className="border-t border-border/40 px-4 py-3">
              <div className="flex items-center justify-between text-2xs text-muted-foreground">
                <span>Storage quota</span>
                <span>{stats ? `${formatBytes(stats.bytes)} of ${stats.quotaBytes ? formatBytes(stats.quotaBytes) : 'unlimited'}` : 'Loading…'}</span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-secondary">
                <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.min(100, stats?.quotaPercent || 0)}%` }} />
              </div>
            </div>
          </section>
          <section className="glass-card rounded-2xl">
            <SectionHeader icon={BarChart3} title="Last seven days" subtitle="Uploads, views, and volume at a glance." />
            <div className="p-4">
              <StatsChart series={stats?.series || []} />
            </div>
          </section>
        </div>
      ) : null}

      {tab === 'reports' ? <ReportsPage embedded /> : null}

      {tab === 'api' ? (
        <ApiPage
          embedded
          baseUrl={apiBaseUrl}
          tokens={tokens}
          loading={tokensLoading}
          maxUploadBytes={maxUploadBytes}
          chunkSize={chunkSize}
          onCreateToken={onCreateToken}
          onDeleteToken={onDeleteToken}
        />
      ) : null}

      {tab === 'defaults' ? (
        <div className="grid gap-3 sm:gap-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,.8fr)]">
          <section className="glass-card rounded-2xl">
            <SectionHeader
              icon={UploadCloud}
              title="Upload defaults"
              subtitle="Applied whenever the upload dialog opens."
            />
            <form onSubmit={saveDefaults} className="space-y-3 p-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="default-expiry">Expires after</Label>
                  <Select
                    id="default-expiry"
                    value={defaultExpiry}
                    onChange={(event) => setDefaultExpiry(event.target.value)}
                  >
                    <option value="">Never</option>
                    <option value="1h">1 hour</option>
                    <option value="1d">1 day</option>
                    <option value="7d">7 days</option>
                    <option value="30d">30 days</option>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="default-views" hint="0 = unlimited">
                    Max views
                  </Label>
                  <Input
                    id="default-views"
                    type="number"
                    min={0}
                    value={defaultViews}
                    onChange={(event) => setDefaultViews(event.target.value)}
                  />
                </div>
              </div>
              <div>
                <Label htmlFor="default-folder">Default folder</Label>
                <Select
                  id="default-folder"
                  value={defaultFolder}
                  onChange={(event) => setDefaultFolder(event.target.value)}
                >
                  <option value="">No folder</option>
                  {folders.map((folder) => (
                    <option key={folder.id} value={folder.id}>
                      {folder.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor="default-link-mode">Default share link</Label>
                  <Select id="default-link-mode" value={linkMode} onChange={(event) => setLinkMode(event.target.value as 'raw' | 'preview')}>
                    <option value="raw">Raw file URL</option>
                    <option value="preview">Embedded preview page</option>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="default-compression">Image compression</Label>
                  <Select id="default-compression" value={compression} onChange={(event) => setCompression(event.target.value as 'off' | 'balanced' | 'small')}>
                    <option value="off">Off — original quality</option>
                    <option value="balanced">Balanced — WebP 82%</option>
                    <option value="small">Small — WebP 65%</option>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="default-filename">Stored filename</Label>
                  <Select id="default-filename" value={filenameMode} onChange={(event) => setFilenameMode(event.target.value as 'random' | 'original')}>
                    <option value="random">Random name</option>
                    <option value="original">Original filename</option>
                  </Select>
                </div>
                <label className="flex items-center justify-between gap-3 self-end rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
                  <span className="text-xs font-medium">Copy link after upload</span>
                  <Switch checked={copyAfter} onCheckedChange={setCopyAfter} label="Copy link after upload" />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5 sm:col-span-2">
                  <span>
                    <span className="block text-xs font-medium">Strip metadata by default</span>
                    <span className="mt-0.5 block text-2xs text-muted-foreground">Removes EXIF, GPS, and camera information from uploaded images.</span>
                  </span>
                  <Switch checked={stripMetadata} onCheckedChange={setStripMetadata} label="Strip metadata by default" />
                </label>
                {bootstrap?.encryptedUploads ? (
                  <label className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5 sm:col-span-2">
                    <span className="text-xs font-medium">Encrypt new uploads at rest</span>
                    <Switch checked={encryptUploads} onCheckedChange={setEncryptUploads} label="Encrypt new uploads at rest" />
                  </label>
                ) : null}
              </div>
              {defaultsMessage ? (
                <p className="rounded-md border border-border/40 bg-input/20 px-3 py-2 text-xs text-muted-foreground">
                  {defaultsMessage}
                </p>
              ) : null}
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={defaultsBusy}>
                  {defaultsBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  Save defaults
                </Button>
              </div>
            </form>
          </section>

          <section className="glass-card rounded-2xl">
            <SectionHeader icon={Sparkles} title="Declutter mode" subtitle="A quieter, simpler Nimbus." />
            <div className="p-4">
              <div className="flex items-start justify-between gap-4 rounded-xl border border-primary/15 bg-primary/[0.05] p-3.5">
                <div>
                  <p className="text-sm font-medium">Minimal interface</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    Hides advanced navigation, stats, filters, and secondary actions. Everything
                    moves into menus so the library stays front and center.
                  </p>
                </div>
                <Switch
                  checked={user.preferences.declutter}
                  onCheckedChange={toggleDeclutter}
                  disabled={declutterBusy}
                  label="Declutter mode"
                />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <div className="rounded-lg border border-border/40 bg-input/20 p-2.5">
                  <p className="text-2xs font-bold uppercase tracking-wider text-muted-foreground">Full</p>
                  <div className="mt-2 space-y-1">
                    {[78, 62, 44].map((width) => (
                      <div key={width} className="h-1.5 rounded-full bg-secondary" style={{ width: `${width}%` }} />
                    ))}
                  </div>
                </div>
                <div className="rounded-lg border border-primary/20 bg-primary/[0.05] p-2.5">
                  <p className="text-2xs font-bold uppercase tracking-wider text-primary">Declutter</p>
                  <div className="mt-2 space-y-1">
                    {[92, 54, 30].map((width) => (
                      <div key={width} className="h-1.5 rounded-full bg-primary/25" style={{ width: `${width}%` }} />
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>
      ) : null}

      {tab === 'security' ? (
        <div className="grid gap-3 sm:gap-4 lg:grid-cols-2">
          <section className="glass-card rounded-2xl">
            <SectionHeader
              icon={QrCode}
              title="Two-factor authentication"
              subtitle="Time-based codes from any authenticator app."
            />
            <div className="p-4">
              {!security ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  Loading security settings…
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-border/40 bg-input/20 p-3">
                    <div className="flex items-center gap-2.5">
                      <div
                        className={cn(
                          'grid size-9 place-items-center rounded-lg',
                          security.twoFactorEnabled
                            ? 'bg-success/15 text-success'
                            : 'bg-secondary/70 text-muted-foreground',
                        )}
                      >
                        <ShieldCheck className="size-4" aria-hidden="true" />
                      </div>
                      <div>
                        <p className="text-sm font-medium">
                          {security.twoFactorEnabled ? 'Enabled' : 'Not enabled'}
                        </p>
                        <p className="text-2xs text-muted-foreground">
                          {security.twoFactorEnabled
                            ? `${security.recoveryCodesRemaining} recovery codes remaining`
                            : 'Add a second factor to your password login.'}
                        </p>
                      </div>
                    </div>
                    {security.twoFactorEnabled ? (
                      <Button variant="outline" size="sm" onClick={() => setDisableOpen(true)}>
                        Disable
                      </Button>
                    ) : (
                      <Button size="sm" onClick={startTwoFactor} disabled={securityBusy}>
                        {securityBusy ? (
                          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <QrCode className="size-3.5" aria-hidden="true" />
                        )}
                        Set up
                      </Button>
                    )}
                  </div>
                  <p className="mt-3 text-2xs leading-relaxed text-muted-foreground">
                    Store recovery codes somewhere safe. If you lose both your authenticator and
                    recovery codes, an administrator must reset your factors.
                  </p>
                </>
              )}
            </div>
          </section>

          <section className="glass-card rounded-2xl">
            <SectionHeader
              icon={Fingerprint}
              title="Passkeys"
              subtitle="Sign in with Face ID, Touch ID, or a security key."
            />
            <div className="p-4">
              {!security ? (
                <SpinnerBlock label="Loading passkeys…" />
              ) : security.passkeys.length ? (
                <div className="space-y-1.5">
                  {security.passkeys.map((passkey) => (
                    <div
                      key={passkey.id}
                      className="flex items-center gap-2 rounded-lg border border-border/40 bg-input/15 px-2.5 py-2"
                    >
                      <div className="grid size-7 place-items-center rounded-md bg-secondary/70 text-muted-foreground">
                        <Fingerprint className="size-3.5" aria-hidden="true" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium">{passkey.name}</p>
                        <p className="text-2xs text-muted-foreground">
                          Added {formatDate(passkey.createdAt)}
                          {passkey.lastUsedAt ? ` · used ${formatDate(passkey.lastUsedAt)}` : ''}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="iconSm"
                        className="hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => setRemovePasskey(passkey)}
                        aria-label={`Remove passkey ${passkey.name}`}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-border/50 px-3 py-4 text-center">
                  <p className="text-xs text-muted-foreground">No passkeys yet.</p>
                  <p className="mt-0.5 text-2xs text-muted-foreground/70">
                    Add one below to sign in without a password.
                  </p>
                </div>
              )}
              <div className="mt-3 flex flex-col gap-2 sm:flex-row">
                <Input
                  value={passkeyName}
                  onChange={(event) => setPasskeyName(event.target.value)}
                  placeholder="Passkey name"
                  className="h-8 text-xs"
                  aria-label="Passkey name"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={addPasskey}
                  disabled={passkeyBusy}
                  className="shrink-0"
                >
                  {passkeyBusy ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Plus className="size-3.5" aria-hidden="true" />
                  )}
                  Add passkey
                </Button>
              </div>
              <p className="mt-2 text-2xs leading-relaxed text-muted-foreground">
                Passkeys require HTTPS or localhost. They use the origin configured in your site URL.
              </p>
            </div>
          </section>
        </div>
      ) : null}

      {tab === 'folders' ? (
        <section className="glass-card rounded-2xl">
          <div className="flex items-center justify-between gap-3 border-b border-border/40 px-4 py-3.5">
            <div className="flex items-center gap-2.5">
              <FolderOpen className="size-4 text-primary" aria-hidden="true" />
              <div>
                <h2 className="text-sm font-semibold">Folders</h2>
                <p className="text-2xs text-muted-foreground">Keep the library tidy.</p>
              </div>
            </div>
            <Badge variant="outline">{folders.length}</Badge>
          </div>
          <div className="p-4">
            <form onSubmit={createFolder} className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Label htmlFor="folder-name">New folder</Label>
                <Input
                  id="folder-name"
                  value={folderName}
                  onChange={(event) => setFolderName(event.target.value)}
                  placeholder="Screenshots"
                  className="h-8 text-xs"
                  maxLength={48}
                />
              </div>
              <div className="w-28">
                <Label htmlFor="folder-color">Color</Label>
                <Select
                  id="folder-color"
                  value={folderColor}
                  onChange={(event) => setFolderColor(event.target.value)}
                  className="h-8 text-xs"
                >
                  <option value="amber">Amber</option>
                  <option value="sky">Sky</option>
                  <option value="green">Green</option>
                  <option value="rose">Rose</option>
                  <option value="violet">Violet</option>
                </Select>
              </div>
              <Button type="submit" size="sm" disabled={folderBusy || !folderName.trim()}>
                {folderBusy ? (
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Plus className="size-3.5" aria-hidden="true" />
                )}
                Add
              </Button>
            </form>
            {folderError ? <p className="mt-2 text-2xs text-destructive">{folderError}</p> : null}

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {foldersLoading ? (
                <div className="sm:col-span-2">
                  <SpinnerBlock label="Loading folders…" />
                </div>
              ) : folders.length ? (
                folders.map((folder) => {
                  const status =
                    folder.uploadClosedReason === 'disabled'
                      ? 'Disabled by the administrator'
                      : folder.uploadClosedReason === 'full'
                        ? 'File limit reached'
                        : folder.uploadClosedReason === 'expired'
                          ? 'Upload window closed'
                          : folder.uploadOpen
                            ? 'Accepting uploads'
                            : null;
                  return (
                    <div
                      key={folder.id}
                      className="rounded-xl border border-border/40 bg-input/15 p-2.5"
                    >
                      <div className="flex items-center gap-2">
                        <span className={cn('size-2 shrink-0 rounded-full', folderColors[folder.color] || folderColors.amber)} />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium">{folder.name}</p>
                          <p className="text-2xs text-muted-foreground">
                            {folder.files} file{folder.files === 1 ? '' : 's'} · {formatBytes(folder.bytes)}
                          </p>
                        </div>
                        {folder.publicUpload ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="iconSm"
                            onClick={() => openDropSettings(folder)}
                            aria-label={`Upload link settings for ${folder.name}`}
                          >
                            <Settings2 className="size-3.5" aria-hidden="true" />
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="iconSm"
                          className="hover:bg-destructive/10 hover:text-destructive"
                          onClick={() => onDeleteFolder(folder)}
                          aria-label={`Delete folder ${folder.name}`}
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </Button>
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                        <label className="flex items-center gap-1 text-[10px] text-muted-foreground">
                          <Switch
                            checked={folder.isPublic}
                            onCheckedChange={(value) => {
                              void onUpdateFolder(folder, { isPublic: value })
                                .then(() =>
                                  notify({
                                    title: value ? 'Folder is public' : 'Folder is private',
                                    description: folder.name,
                                  }),
                                )
                                .catch((caught) =>
                                  notify({
                                    title: 'Could not update folder',
                                    description: caught instanceof ApiError ? caught.message : 'Try again',
                                    tone: 'error',
                                  }),
                                );
                            }}
                            label={`Make ${folder.name} gallery public`}
                          />
                          Gallery
                        </label>
                        <label className="flex items-center gap-1 text-[10px] text-muted-foreground">
                          <Switch
                            checked={folder.publicUpload}
                            onCheckedChange={(value) => void toggleFolderUpload(folder, value)}
                            label={`Allow public uploads to ${folder.name}`}
                          />
                          Uploads
                        </label>
                        {folder.publicUrl ? (
                          <CopyButton value={folder.publicUrl} label="Copy public folder link" />
                        ) : null}
                        {folder.uploadUrl ? (
                          <CopyButton value={folder.uploadUrl} label="Copy upload link" />
                        ) : null}
                      </div>

                      {folder.publicUpload ? (
                        <p
                          className={cn(
                            'mt-1.5 text-2xs',
                            folder.uploadOpen ? 'text-muted-foreground' : 'text-warning',
                          )}
                        >
                          {status}
                          {folder.uploadOpen
                            ? ` · ${folder.uploadFiles}${folder.uploadMaxFiles > 0 ? `/${folder.uploadMaxFiles}` : ''} uploaded`
                            : ''}
                          {folder.uploadClosesAt ? ` · closes ${formatDate(folder.uploadClosesAt)}` : ''}
                        </p>
                      ) : null}
                    </div>
                  );
                })
              ) : (
                <div className="rounded-lg border border-dashed border-border/50 px-3 py-4 text-center sm:col-span-2">
                  <p className="text-xs text-muted-foreground">No folders yet.</p>
                </div>
              )}
            </div>
          </div>
        </section>
      ) : null}

      <Modal
        open={Boolean(dropFolder)}
        onClose={() => {
          if (!dropBusy) setDropFolder(null);
        }}
        title={dropFolder ? `Upload link · ${dropFolder.name}` : 'Upload link'}
        description="Anyone with this link can upload files into this folder without an account."
        className="max-w-md"
      >
        {dropFolder ? (
          <form onSubmit={saveDropSettings} className="space-y-4">
            {dropFolder.uploadUrl ? (
              <div>
                <Label hint="share this">Link</Label>
                <div className="flex items-center gap-2 rounded-lg border border-border/40 bg-input/20 px-2.5 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[10px]">
                    {dropFolder.uploadUrl}
                  </code>
                  <CopyButton value={dropFolder.uploadUrl} label="Copy upload link" />
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="drop-max-files" hint="0 = unlimited">
                  Max files
                </Label>
                <Input
                  id="drop-max-files"
                  type="number"
                  min={0}
                  value={dropMaxFiles}
                  onChange={(event) => setDropMaxFiles(event.target.value)}
                  className="h-8 text-xs"
                />
              </div>
              <div>
                <Label htmlFor="drop-closes" hint="optional">
                  Closes at
                </Label>
                <Input
                  id="drop-closes"
                  type="datetime-local"
                  value={dropClosesAt}
                  onChange={(event) => setDropClosesAt(event.target.value)}
                  className="h-8 text-xs"
                />
              </div>
            </div>

            <div className="rounded-lg border border-border/40 bg-input/15 px-3 py-2 text-2xs text-muted-foreground">
              <p>
                {dropFolder.uploadFiles} uploaded
                {dropFolder.uploadMaxFiles > 0 ? ` of ${dropFolder.uploadMaxFiles}` : ''}
                {dropFolder.uploadClosesAt ? ` · closes ${formatDate(dropFolder.uploadClosesAt)}` : ''}
              </p>
              <p className={cn('mt-0.5', dropFolder.uploadOpen ? 'text-success' : 'text-warning')}>
                {dropFolder.uploadClosedReason === 'disabled'
                  ? 'Public folder uploads are disabled by the administrator.'
                  : dropFolder.uploadClosedReason === 'full'
                    ? 'The file limit is reached.'
                    : dropFolder.uploadClosedReason === 'expired'
                      ? 'The upload window is closed.'
                      : 'The link is active.'}
              </p>
            </div>

            <div className="flex flex-wrap justify-between gap-2">
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void rotateDropLink()}
                  disabled={dropBusy}
                >
                  Rotate link
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => void disableDropLink()}
                  disabled={dropBusy}
                >
                  Disable
                </Button>
              </div>
              <Button type="submit" size="sm" disabled={dropBusy}>
                {dropBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                Save
              </Button>
            </div>
          </form>
        ) : null}
      </Modal>

      <Modal
        open={Boolean(setup)}
        onClose={() => setSetup(null)}
        title="Set up two-factor authentication"
        description="Scan the code with your authenticator, then confirm."
        className="max-w-md"
      >
        {setup ? (
          <form onSubmit={enableTwoFactor} className="space-y-4">
            <div className="flex justify-center rounded-xl border border-border/40 bg-background/40 p-3">
              <img src={setup.qrDataUrl} alt="Two-factor QR code" className="size-48 rounded-lg" />
            </div>
            <div>
              <Label hint="Manual entry">Secret</Label>
              <div className="flex items-center gap-2 rounded-lg border border-border/40 bg-input/20 px-2.5 py-2">
                <code className="min-w-0 flex-1 break-all font-mono text-[10px]">{setup.secret}</code>
                <CopyButton value={setup.secret} label="Copy secret" />
              </div>
            </div>
            <div>
              <Label htmlFor="setup-totp">Six-digit code</Label>
              <Input
                id="setup-totp"
                value={setupCode}
                onChange={(event) => setSetupCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                className="text-center font-mono text-lg tracking-[0.3em]"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                autoFocus
                required
              />
            </div>
            <Button type="submit" className="w-full" disabled={securityBusy || setupCode.length !== 6}>
              {securityBusy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
              Enable two-factor
            </Button>
          </form>
        ) : null}
      </Modal>

      <Modal
        open={Boolean(recoveryCodes)}
        onClose={() => setRecoveryCodes(null)}
        title="Save your recovery codes"
        description="Each code works once. This is the only time they are shown."
        className="max-w-md"
      >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-warning/25 bg-warning/[0.06] p-3">
            {recoveryCodes?.map((recovery) => (
              <code key={recovery} className="rounded bg-background/40 px-2 py-1 text-center font-mono text-[10px] text-warning">
                {recovery}
              </code>
            ))}
          </div>
          <div className="flex gap-2">
            <Button
              variant="outline"
              className="flex-1"
              onClick={async () => {
                await copyText((recoveryCodes || []).join('\n'));
                notify({ title: 'Recovery codes copied' });
              }}
            >
              <Copy className="size-4" aria-hidden="true" />
              Copy all
            </Button>
            <Button className="flex-1" onClick={() => setRecoveryCodes(null)}>
              <Check className="size-4" aria-hidden="true" />
              I saved them
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={disableOpen}
        onClose={() => setDisableOpen(false)}
        title="Disable two-factor authentication"
        description="Confirm with your password and a current code."
        className="max-w-md"
      >
        <form onSubmit={disableTwoFactor} className="space-y-3">
          <div>
            <Label htmlFor="disable-password">Password</Label>
            <Input
              id="disable-password"
              type="password"
              autoComplete="current-password"
              value={disablePassword}
              onChange={(event) => setDisablePassword(event.target.value)}
              required
            />
          </div>
          <div>
            <Label htmlFor="disable-code">Authenticator code</Label>
            <Input
              id="disable-code"
              value={disableCode}
              onChange={(event) => setDisableCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
              className="text-center font-mono tracking-[0.3em]"
              inputMode="numeric"
              maxLength={6}
              required
            />
          </div>
          <Button type="submit" variant="destructive" className="w-full" disabled={securityBusy}>
            {securityBusy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : null}
            Disable two-factor
          </Button>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(removePasskey)}
        title={`Remove “${removePasskey?.name || 'passkey'}”?`}
        description="This passkey will no longer be able to sign in to your account."
        confirmLabel="Remove passkey"
        busy={removeBusy}
        onClose={() => setRemovePasskey(null)}
        onConfirm={removePasskeyNow}
      />
    </main>
  );
}

function SectionHeader({
  icon: Icon,
  title,
  subtitle,
}: {
  icon: typeof UserRound;
  title: string;
  subtitle: string;
}) {
  return (
    <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
      <Icon className="size-4 text-primary" aria-hidden="true" />
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        <p className="text-2xs text-muted-foreground">{subtitle}</p>
      </div>
    </div>
  );
}

function UsageStat({ icon: Icon, label, value }: { icon: typeof HardDrive; label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border/40 bg-input/20 p-3">
      <Icon className="size-3.5 text-primary" aria-hidden="true" />
      <p className="mt-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm font-semibold tabular-nums">{value}</p>
    </div>
  );
}

function InfoRow({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Database;
  label: string;
  value: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="flex items-center gap-1.5 text-muted-foreground">
        <Icon className="size-3.5" aria-hidden="true" />
        {label}
      </dt>
      <dd className="text-right text-foreground/90">{value}</dd>
    </div>
  );
}

function Message({ tone, text }: { tone: 'ok' | 'error'; text: string }) {
  return (
    <p
      className={cn(
        'rounded-md border px-3 py-2 text-xs',
        tone === 'ok'
          ? 'border-success/25 bg-success/10 text-success'
          : 'border-destructive/30 bg-destructive/10 text-destructive',
      )}
    >
      {text}
    </p>
  );
}
