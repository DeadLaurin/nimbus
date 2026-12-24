import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Archive,
  Ban,
  BarChart3,
  Check,
  ChevronRight,
  Clock,
  Cpu,
  Database,
  Download,
  ExternalLink,
  FileText,
  Flag,
  Globe2,
  HardDrive,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  MemoryStick,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  ScrollText,
  Search,
  Server,
  ShieldCheck,
  ShieldAlert,
  ShieldOff,
  Snowflake,
  Sparkles,
  Terminal,
  Wind,
  Trash2,
  UserRound,
  Users,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type {
  AdminOverview,
  AdminReport,
  AdminServerStats,
  AdminSettings,
  AdminUser,
  AuditEntry,
  Invite,
  BackupInfo,
  BackupSettings,
  Bootstrap,
  CaddyStatus,
  FileItem,
  IpBan,
  UpdateStatus,
  User,
} from '../lib/types';
import { cn, formatBytes, formatDate, timeAgo } from '../lib/utils';
import { StatsChart } from '../components/StatsChart';
import {
  Badge,
  Button,
  buttonStyles,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  Input,
  Label,
  Modal,
  ProgressBar,
  Select,
  Spinner,
  SpinnerBlock,
  Switch,
  Tabs,
  Textarea,
  useToast,
} from '../components/ui';

type AdminTab = 'statistics' | 'users' | 'moderation' | 'backups' | 'logs' | 'server' | 'settings';
type UsersSubTab = 'accounts' | 'invites';
type ModerationSubTab = 'reports' | 'quarantine' | 'bans';
type LogsSubTab = 'live' | 'audit';

export function AdminPage({
  user,
  bootstrap,
  onDataChanged,
  onSettingsChanged,
  onNavigate,
  onViewUserFiles,
  onOpenFile,
}: {
  user: User;
  bootstrap: Bootstrap | null;
  onDataChanged: () => void;
  onSettingsChanged: () => Promise<void>;
  onNavigate: (route: 'library' | 'reports' | 'settings' | 'admin') => void;
  onViewUserFiles: (ownerId: string) => void;
  onOpenFile: (fileId: string) => void;
}) {
  const [tab, setTab] = useState<AdminTab>('statistics');
  const [usersSub, setUsersSub] = useState<UsersSubTab>('accounts');
  const [modSub, setModSub] = useState<ModerationSubTab>('reports');
  const [logsSub, setLogsSub] = useState<LogsSubTab>('live');

  function openSection(target: 'users' | 'reports' | 'quarantine' | 'bans' | 'backups' | 'server') {
    if (target === 'reports' || target === 'quarantine' || target === 'bans') {
      setModSub(target);
      setTab('moderation');
    } else {
      setTab(target);
    }
  }

  return (
    <main className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6">
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="size-1.5 rounded-full bg-primary" />
            <span className="eyebrow">Server control</span>
          </div>
          <h1 className="mt-2 text-xl font-bold tracking-tight sm:text-2xl">Admin console</h1>
          <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground sm:text-sm">
            Live server usage, accounts, moderation, backups, logs, and site settings.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">v{bootstrap?.version || '2.0.0'}</Badge>
          <Badge variant="success">
            <ShieldCheck className="size-3" aria-hidden="true" />
            Owner
          </Badge>
          <Button variant="outline" size="sm" onClick={() => onNavigate('settings')}>
            <UserRound className="size-3.5" aria-hidden="true" />
            My settings
          </Button>
        </div>
      </div>

      <Tabs
        value={tab}
        onChange={(value) => setTab(value as AdminTab)}
        className="mb-4 border-b border-border/30 pb-2"
        options={[
          { value: 'statistics', label: 'Statistics', icon: <BarChart3 className="size-3.5" aria-hidden="true" /> },
          { value: 'users', label: 'Users & invites', icon: <Users className="size-3.5" aria-hidden="true" /> },
          { value: 'moderation', label: 'Moderation', icon: <ShieldAlert className="size-3.5" aria-hidden="true" /> },
          { value: 'backups', label: 'Backups', icon: <Archive className="size-3.5" aria-hidden="true" /> },
          { value: 'logs', label: 'Logs & audit', icon: <Terminal className="size-3.5" aria-hidden="true" /> },
          { value: 'server', label: 'Server', icon: <Server className="size-3.5" aria-hidden="true" /> },
          { value: 'settings', label: 'Settings', icon: <Database className="size-3.5" aria-hidden="true" /> },
        ]}
      />

      {tab === 'statistics' ? (
        <div className="space-y-6">
          <SystemUsagePanel />
          <OverviewTab onTab={openSection} onNavigate={onNavigate} />
          <StatisticsTab onViewUserFiles={onViewUserFiles} onOpenFile={onOpenFile} />
        </div>
      ) : null}

      {tab === 'users' ? (
        <div className="space-y-4">
          <Tabs
            value={usersSub}
            onChange={(value) => setUsersSub(value as UsersSubTab)}
            options={[
              { value: 'accounts', label: 'Accounts', icon: <Users className="size-3.5" aria-hidden="true" /> },
              { value: 'invites', label: 'Invite links', icon: <KeyRound className="size-3.5" aria-hidden="true" /> },
            ]}
          />
          {usersSub === 'accounts' ? <UsersTab currentUser={user} onChanged={onDataChanged} onViewUserFiles={onViewUserFiles} /> : null}
          {usersSub === 'invites' ? <InvitesTab /> : null}
        </div>
      ) : null}

      {tab === 'moderation' ? (
        <div className="space-y-4">
          <Tabs
            value={modSub}
            onChange={(value) => setModSub(value as ModerationSubTab)}
            options={[
              { value: 'reports', label: 'Reports', icon: <Flag className="size-3.5" aria-hidden="true" /> },
              { value: 'quarantine', label: 'Quarantine', icon: <ShieldAlert className="size-3.5" aria-hidden="true" /> },
              { value: 'bans', label: 'IP bans', icon: <Ban className="size-3.5" aria-hidden="true" /> },
            ]}
          />
          {modSub === 'reports' ? <ReportsTab onChanged={onDataChanged} /> : null}
          {modSub === 'quarantine' ? <QuarantineTab onChanged={onDataChanged} /> : null}
          {modSub === 'bans' ? <IpBansTab onChanged={onDataChanged} /> : null}
        </div>
      ) : null}

      {tab === 'backups' ? <BackupsTab /> : null}

      {tab === 'logs' ? (
        <div className="space-y-4">
          <Tabs
            value={logsSub}
            onChange={(value) => setLogsSub(value as LogsSubTab)}
            options={[
              { value: 'live', label: 'Live logs', icon: <Terminal className="size-3.5" aria-hidden="true" /> },
              { value: 'audit', label: 'Audit trail', icon: <ScrollText className="size-3.5" aria-hidden="true" /> },
            ]}
          />
          {logsSub === 'live' ? <LogsTab /> : null}
          {logsSub === 'audit' ? <AuditTab /> : null}
        </div>
      ) : null}

      {tab === 'server' ? (
        <ServerTab onSettingsChanged={onSettingsChanged} onDataChanged={onDataChanged} />
      ) : null}

      {tab === 'settings' ? (
        <SiteSettingsTab onSettingsChanged={onSettingsChanged} onDataChanged={onDataChanged} />
      ) : null}
    </main>
  );
}

// ---- Live System Usage ---------------------------------------------------

interface SystemMetrics {
  cpu: { cores: number; percent: number | null; loadAvg: [number, number, number] | null };
  memory: { totalBytes: number | null; usedBytes: number | null; availableBytes: number | null; processRssBytes: number | null };
  storage: {
    totalBytes: number | null;
    usedBytes: number | null;
    freeBytes: number | null;
    nimbusFiles: number;
    nimbusBytes: number;
    vaults: number;
    vaultFiles: number;
    vaultBytes: number;
    dbBytes: number;
  };
  uptime: { nimbusSeconds: number; hostSeconds: number | null; startedAt: string };
  version: string;
  now: string;
}

function formatDuration(seconds: number | null | undefined) {
  if (seconds == null || seconds < 0) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function SystemUsagePanel() {
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  async function load(manual = false) {
    if (manual) setRefreshing(true);
    try {
      const result = await api.get<SystemMetrics>('/api/admin/system');
      setMetrics(result);
    } catch {
      // ignore transient polling errors
    } finally {
      if (manual) setRefreshing(false);
    }
  }

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 5_000);
    return () => window.clearInterval(timer);
  }, []);

  if (!metrics) return <SpinnerBlock label="Loading live server usage…" />;

  const cpuPct = metrics.cpu.percent ?? 0;
  const memPct =
    metrics.memory.totalBytes && metrics.memory.usedBytes != null
      ? Math.min(100, Math.round((metrics.memory.usedBytes / metrics.memory.totalBytes) * 1000) / 10)
      : 0;
  const diskPct =
    metrics.storage.totalBytes && metrics.storage.usedBytes != null
      ? Math.min(100, Math.round((metrics.storage.usedBytes / metrics.storage.totalBytes) * 1000) / 10)
      : 0;

  return (
    <section className="glass-card rounded-2xl p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Live server usage</h2>
          <p className="text-2xs text-muted-foreground">Auto-refreshes every 5 seconds</p>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void load(true)} disabled={refreshing}>
          <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} aria-hidden="true" />
          Refresh
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border/40 bg-input/15 p-3">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
              <Cpu className="size-3.5 text-primary" aria-hidden="true" />
              CPU
            </span>
            <span className="font-mono font-semibold">{metrics.cpu.percent != null ? `${cpuPct.toFixed(1)}%` : 'Sampling…'}</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.min(100, cpuPct)}%` }} />
          </div>
          <p className="mt-2 text-2xs text-muted-foreground">
            {metrics.cpu.cores} cores
            {metrics.cpu.loadAvg ? ` · load ${metrics.cpu.loadAvg.map((v) => v.toFixed(2)).join(' / ')}` : ''}
          </p>
        </div>

        <div className="rounded-xl border border-border/40 bg-input/15 p-3">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
              <MemoryStick className="size-3.5 text-primary" aria-hidden="true" />
              Memory
            </span>
            <span className="font-mono font-semibold">{memPct.toFixed(1)}%</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${memPct}%` }} />
          </div>
          <p className="mt-2 text-2xs text-muted-foreground">
            {metrics.memory.usedBytes != null && metrics.memory.totalBytes != null
              ? `${formatBytes(metrics.memory.usedBytes)} / ${formatBytes(metrics.memory.totalBytes)}`
              : 'Unavailable'}
            {metrics.memory.processRssBytes != null ? ` · Nimbus ${formatBytes(metrics.memory.processRssBytes)}` : ''}
          </p>
        </div>

        <div className="rounded-xl border border-border/40 bg-input/15 p-3">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
              <HardDrive className="size-3.5 text-primary" aria-hidden="true" />
              Storage
            </span>
            <span className="font-mono font-semibold">{diskPct.toFixed(1)}%</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
            <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${diskPct}%` }} />
          </div>
          <p className="mt-2 text-2xs text-muted-foreground">
            {metrics.storage.freeBytes != null ? `${formatBytes(metrics.storage.freeBytes)} free` : 'Disk unavailable'}
            {` · Uploads ${formatBytes(metrics.storage.nimbusBytes)} · Vaults ${formatBytes(metrics.storage.vaultBytes)}`}
          </p>
        </div>

        <div className="rounded-xl border border-border/40 bg-input/15 p-3">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
              <Clock className="size-3.5 text-primary" aria-hidden="true" />
              Uptime
            </span>
            <span className="font-mono font-semibold">{formatDuration(metrics.uptime.nimbusSeconds)}</span>
          </div>
          <p className="mt-2 text-2xs text-muted-foreground">
            Host up {formatDuration(metrics.uptime.hostSeconds)}
          </p>
          <p className="mt-1 text-2xs text-muted-foreground">
            DB {formatBytes(metrics.storage.dbBytes)} · {metrics.storage.vaults} vaults ({metrics.storage.vaultFiles} files)
          </p>
        </div>
      </div>
    </section>
  );
}

// ---- Overview ------------------------------------------------------------

function OverviewTab({
  onTab,
  onNavigate,
}: {
  onTab: (tab: 'users' | 'reports' | 'quarantine' | 'bans' | 'backups' | 'server') => void;
  onNavigate: (route: 'library' | 'reports') => void;
}) {
  const [data, setData] = useState<AdminOverview | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get<AdminOverview>('/api/admin/overview')
      .then(setData)
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <SpinnerBlock label="Loading overview…" />;
  if (!data) return <p className="text-sm text-muted-foreground">Could not load the overview.</p>;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-6">
        <StatCard icon={Users} label="Users" value={String(data.users.total)} note={`${data.users.active} active · ${data.users.locked} locked`} onClick={() => onTab('users')} />
        <StatCard icon={HardDrive} label="Storage" value={formatBytes(data.files.bytes)} note={`${data.files.total} file${data.files.total === 1 ? '' : 's'}`} />
        <StatCard icon={FileText} label="Views" value={String(data.files.views)} note="Across all files" />
        <StatCard icon={Flag} label="Open reports" value={String(data.reports.open)} note="Awaiting review" warning={data.reports.open > 0} onClick={() => onTab('reports')} />
        <StatCard icon={ShieldAlert} label="Quarantined" value={String(data.quarantine?.count || 0)} note="Files held for review" warning={(data.quarantine?.count || 0) > 0} onClick={() => onTab('quarantine')} />
        <StatCard icon={Ban} label="IP bans" value={String(data.ipBans?.active || 0)} note="Blocked addresses" warning={(data.ipBans?.active || 0) > 0} onClick={() => onTab('bans')} />
      </div>

      <div className="grid gap-3 sm:gap-4 lg:grid-cols-2">
        <section className="glass-card rounded-2xl">
          <div className="flex items-center justify-between border-b border-border/40 px-4 py-3.5">
            <div className="flex items-center gap-2.5">
              <Users className="size-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-semibold">Recent accounts</h2>
            </div>
            <button type="button" onClick={() => onTab('users')} className="text-2xs font-medium text-primary hover:underline">
              Manage users
            </button>
          </div>
          <div className="divide-y divide-border/30">
            {data.recentUsers.map((account) => (
              <div key={account.id} className="flex items-center gap-2.5 px-4 py-2.5">
                <span className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary text-2xs font-semibold">
                  {account.username.slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium">{account.username}</p>
                  <p className="text-2xs text-muted-foreground">
                    {account.files} files · {formatBytes(account.storageBytes)}
                  </p>
                </div>
                <Badge variant={account.role === 'admin' ? 'default' : 'outline'}>{account.role}</Badge>
                <Badge variant={account.status === 'active' ? 'success' : 'warning'}>{account.status}</Badge>
              </div>
            ))}
          </div>
        </section>

        <section className="glass-card rounded-2xl">
          <div className="flex items-center justify-between border-b border-border/40 px-4 py-3.5">
            <div className="flex items-center gap-2.5">
              <FileText className="size-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-semibold">Recent files</h2>
            </div>
            <button type="button" onClick={() => onNavigate('library')} className="text-2xs font-medium text-primary hover:underline">
              Open library
            </button>
          </div>
          <div className="divide-y divide-border/30">
            {data.recentFiles.length ? (
              data.recentFiles.map((file) => (
                <div key={file.id} className="flex items-center gap-2.5 px-4 py-2.5">
                  <div className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary/70 text-muted-foreground">
                    <FileText className="size-3.5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">{file.originalName}</p>
                    <p className="text-2xs text-muted-foreground">
                      @{file.ownerName || 'unknown'} · {formatBytes(file.size)} · {timeAgo(file.createdAt)}
                    </p>
                  </div>
                  <a href={file.url} target="_blank" rel="noreferrer" className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground" aria-label="Open file">
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                  </a>
                </div>
              ))
            ) : (
              <p className="px-4 py-6 text-center text-xs text-muted-foreground">No files yet.</p>
            )}
          </div>
        </section>
      </div>

      <div className="grid gap-3 sm:gap-4 lg:grid-cols-2">
        <button type="button" onClick={() => onTab('server')} className="glass-card card-hover rounded-2xl p-4 text-left">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Server className="size-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-semibold">Managed serving</h2>
            </div>
            <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Caddy is {data.caddy.enabled ? 'enabled' : 'not enabled'}
            {data.caddy.domain ? ` for ${data.caddy.domain}` : ''}. Configure HTTPS, inspect the binary, or change serving mode.
          </p>
        </button>
        <button type="button" onClick={() => onTab('backups')} className="glass-card card-hover rounded-2xl p-4 text-left">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <Archive className="size-4 text-primary" aria-hidden="true" />
              <h2 className="text-sm font-semibold">Backups</h2>
            </div>
            <ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            Create a snapshot of the database, uploads, and thumbnails. Download it or keep a
            rotation on the server.
          </p>
        </button>
      </div>
    </div>
  );
}

function StatCard({
  icon: Icon,
  label,
  value,
  note,
  warning,
  onClick,
}: {
  icon: typeof Users;
  label: string;
  value: string;
  note: string;
  warning?: boolean;
  onClick?: () => void;
}) {
  const content = (
    <>
      <div className="flex items-center justify-between">
        <Icon className={cn('size-4', warning ? 'text-warning' : 'text-primary')} aria-hidden="true" />
        {onClick ? <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" /> : null}
      </div>
      <p className="mt-3 text-lg font-bold tracking-tight sm:text-2xl">{value}</p>
      <p className="text-2xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xs text-muted-foreground/80">{note}</p>
    </>
  );
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className="glass-card card-hover rounded-2xl p-3 text-left sm:p-4">
        {content}
      </button>
    );
  }
  return <div className="glass-card rounded-2xl p-3 sm:p-4">{content}</div>;
}

// ---- Users ---------------------------------------------------------------

interface CreateUserForm {
  username: string;
  displayName: string;
  email: string;
  password: string;
  role: 'admin' | 'user';
  quotaMb: string;
  maxUploadMb: string;
  fileLimit: string;
}

interface EditUserForm {
  displayName: string;
  email: string;
  role: 'admin' | 'user';
  status: 'active' | 'locked' | 'disabled';
  lockedReason: string;
  quotaMb: string;
  maxUploadMb: string;
  fileLimit: string;
  mustChangePassword: boolean;
}

function StatisticsTab({ onViewUserFiles, onOpenFile }: { onViewUserFiles: (ownerId: string) => void; onOpenFile: (fileId: string) => void }) {
  const [stats, setStats] = useState<AdminServerStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [range, setRange] = useState('7d');

  useEffect(() => {
    setLoading(true);
    setError('');
    api
      .get<AdminServerStats>(`/api/admin/stats?range=${range}`)
      .then(setStats)
      .catch((caught) => setError(message(caught)))
      .finally(() => setLoading(false));
  }, [range]);

  if (loading) return <SpinnerBlock label="Loading server statistics…" />;
  if (!stats) return <p className="glass-card rounded-2xl p-8 text-center text-xs text-destructive">{error || 'Could not load statistics.'}</p>;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <ServerStatCard label="Users" value={String(stats.totals.users)} detail={`${stats.totals.activeUsers} active · ${stats.totals.admins} admins`} />
        <ServerStatCard label="Files" value={String(stats.totals.files)} detail={`${formatBytes(stats.totals.bytes)} stored`} />
        <ServerStatCard label="Views" value={String(stats.totals.views)} detail="All time" />
        <ServerStatCard label="Bandwidth served" value={formatBytes(stats.totals.bandwidthBytes)} detail={`${formatBytes(stats.totals.bandwidth7d)} last 7 days`} />
        <ServerStatCard label="Today" value={String(stats.totals.todayFiles)} detail={`${formatBytes(stats.totals.todayBytes)} uploaded`} />
      </div>

      <section className="glass-card rounded-2xl">
        <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
          <BarChart3 className="size-4 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold">Server activity</h2>
            <p className="text-2xs text-muted-foreground">Uploads, views, volume, and delivered bandwidth.</p>
          </div>
          <Select value={range} onChange={(event) => setRange(event.target.value)} className="h-8 w-auto text-xs" aria-label="Statistics range">
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
            <option value="90d">Last 90 days</option>
            <option value="365d">Last year</option>
            <option value="all">All time</option>
          </Select>
        </div>
        <div className="p-4">
          <StatsChart series={stats.series} bandwidth />
        </div>
      </section>

      <section className="glass-card rounded-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-border/40 px-4 py-3.5">
          <div>
            <h2 className="text-sm font-semibold">Every account</h2>
            <p className="text-2xs text-muted-foreground">Files, views, storage, quota, and logged bandwidth by user.</p>
          </div>
          <Badge variant="outline">{stats.users.length} users</Badge>
        </div>
        <div className="divide-y divide-border/30">
          {stats.users.map((user) => (
            <div key={user.id} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg bg-secondary text-xs font-semibold">
                  {user.avatarUrl ? <img src={user.avatarUrl} alt="" className="size-full object-cover" /> : user.username.slice(0, 1).toUpperCase()}
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="truncate text-xs font-semibold">{user.username}</p>
                    <Badge variant={user.role === 'admin' ? 'default' : 'outline'}>{user.role}</Badge>
                    {user.status !== 'active' ? <Badge variant="warning">{user.status}</Badge> : null}
                  </div>
                  <p className="text-[10px] text-muted-foreground">{user.files} files · {user.views} views</p>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3 text-2xs sm:w-[330px]">
                <div>
                  <p className="text-muted-foreground">Stored</p>
                  <p className="mt-0.5 font-medium">{formatBytes(user.bytes)}</p>
                  <ProgressBar value={user.quotaBytes ? (user.bytes / user.quotaBytes) * 100 : 0} className="mt-1" />
                </div>
                <div>
                  <p className="text-muted-foreground">Bandwidth</p>
                  <p className="mt-0.5 font-medium">{formatBytes(user.bandwidth)}</p>
                </div>
                <div className="flex items-end justify-end">
                  <Button variant="ghost" size="sm" onClick={() => onViewUserFiles(user.id)}>
                    View files <ChevronRight className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="glass-card rounded-2xl">
        <div className="border-b border-border/40 px-4 py-3.5">
          <h2 className="text-sm font-semibold">Most viewed files</h2>
          <p className="text-2xs text-muted-foreground">Across every account, ordered by views.</p>
        </div>
        {stats.topFiles.length ? (
          <div className="divide-y divide-border/30">
            {stats.topFiles.map((file) => (
              <button
                key={file.id}
                type="button"
                onClick={() => {
                  onViewUserFiles(file.ownerId);
                  onOpenFile(file.id);
                }}
                className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs transition-colors hover:bg-secondary/25"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{file.originalName || file.name}</p>
                  <p className="text-[10px] text-muted-foreground">@{file.ownerName} · {formatBytes(file.size)}</p>
                </div>
                <span className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">{file.views} views <ChevronRight className="size-3.5" aria-hidden="true" /></span>
              </button>
            ))}
          </div>
        ) : <p className="px-4 py-8 text-center text-xs text-muted-foreground">No files yet.</p>}
      </section>
    </div>
  );
}

function ServerStatCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="glass-card rounded-2xl p-4">
      <p className="text-2xs font-bold text-muted-foreground">{label}</p>
      <p className="mt-1.5 text-xl font-semibold tracking-tight tabular-nums">{value}</p>
      <p className="mt-0.5 text-[10px] text-muted-foreground">{detail}</p>
    </div>
  );
}

function InvitesTab() {
  const { notify } = useToast();
  const [invites, setInvites] = useState<Invite[]>([]);
  const [loading, setLoading] = useState(true);
  const [maxUses, setMaxUses] = useState('1');
  const [expiresInHours, setExpiresInHours] = useState('168');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [revoke, setRevoke] = useState<Invite | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const result = await api.get<{ invites: Invite[] }>('/api/admin/invites');
      setInvites(result.invites);
    } catch (caught) {
      notify({ title: 'Could not load invites', description: message(caught), tone: 'error' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await api.post<{ invite: Invite }>('/api/admin/invites', {
        maxUses: Number(maxUses) || 0,
        expiresInHours: Number(expiresInHours) || 168,
        note: note.trim(),
      });
      setInvites((current) => [result.invite, ...current]);
      setNote('');
      notify({ title: 'Invite created', description: 'The link is ready to copy.' });
    } catch (caught) {
      notify({ title: 'Could not create invite', description: message(caught), tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function revokeInvite() {
    if (!revoke) return;
    setRevokeBusy(true);
    try {
      await api.delete(`/api/admin/invites/${revoke.id}`);
      setInvites((current) => current.map((item) => (item.id === revoke.id ? { ...item, revokedAt: new Date().toISOString(), valid: false, reason: 'Invite was revoked' } : item)));
      notify({ title: 'Invite revoked' });
      setRevoke(null);
    } catch (caught) {
      notify({ title: 'Could not revoke invite', description: message(caught), tone: 'error' });
    } finally {
      setRevokeBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="glass-card rounded-2xl">
        <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
          <KeyRound className="size-4 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold">Create an invite</h2>
            <p className="text-2xs text-muted-foreground">Share a link so someone can create their own account.</p>
          </div>
        </div>
        <form onSubmit={create} className="grid gap-3 p-4 sm:grid-cols-[110px_130px_minmax(0,1fr)_auto] sm:items-end">
          <Field label="Uses" id="invite-uses" hint="0 = unlimited">
            <Input id="invite-uses" type="number" min={0} value={maxUses} onChange={(event) => setMaxUses(event.target.value)} />
          </Field>
          <Field label="Expires (hours)" id="invite-expiry">
            <Input id="invite-expiry" type="number" min={1} value={expiresInHours} onChange={(event) => setExpiresInHours(event.target.value)} />
          </Field>
          <Field label="Note" id="invite-note" optional>
            <Input id="invite-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="Who is this for?" maxLength={160} />
          </Field>
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Plus className="size-3.5" aria-hidden="true" />}
            Create
          </Button>
        </form>
      </section>

      <section className="glass-card rounded-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-border/40 px-4 py-3.5">
          <h2 className="text-sm font-semibold">Invite links</h2>
          <Button type="button" variant="ghost" size="sm" onClick={() => void load()}>
            <RefreshCw className="size-3.5" aria-hidden="true" /> Refresh
          </Button>
        </div>
        {loading ? (
          <SpinnerBlock label="Loading invites…" />
        ) : invites.length ? (
          <div className="divide-y divide-border/30">
            {invites.map((invite) => (
              <div key={invite.id} className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Badge variant={invite.valid ? 'success' : 'outline'}>{invite.valid ? 'Active' : invite.reason || 'Inactive'}</Badge>
                      {invite.note ? <p className="truncate text-xs font-medium">{invite.note}</p> : null}
                    </div>
                    <p className="mt-1 text-2xs text-muted-foreground">
                      {invite.uses} used{invite.maxUses ? ` of ${invite.maxUses}` : ' · unlimited'} · {invite.expiresAt ? `expires ${formatDate(invite.expiresAt)}` : 'no expiry'}
                    </p>
                    <p className="mt-1 break-all font-mono text-[10px] text-primary/90">{invite.link}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <CopyButton value={invite.link} label="Copy link" />
                    <a href={invite.link} target="_blank" rel="noreferrer" className={cn(buttonStyles({ variant: 'ghost', size: 'iconSm' }))} aria-label="Open registration page">
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                    </a>
                    {!invite.revokedAt ? (
                      <Button type="button" variant="ghost" size="iconSm" onClick={() => setRevoke(invite)} aria-label="Revoke invite">
                        <Ban className="size-3.5 text-destructive" aria-hidden="true" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="px-4 py-10 text-center text-xs text-muted-foreground">No invites yet. Create one to open self-registration.</p>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(revoke)}
        title="Revoke this invite?"
        description="The registration link will stop working immediately. Existing accounts are unaffected."
        confirmLabel="Revoke invite"
        busy={revokeBusy}
        onClose={() => !revokeBusy && setRevoke(null)}
        onConfirm={revokeInvite}
      />
    </div>
  );
}

function AuditTab() {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [username, setUsername] = useState('');
  const [error, setError] = useState('');
  const [banning, setBanning] = useState('');
  const [bannedIps, setBannedIps] = useState<string[]>([]);
  const { notify } = useToast();

  function isLoopback(ip: string) {
    const normalized = ip.replace(/^::ffff:/i, '').toLowerCase();
    return normalized === '127.0.0.1' || normalized === '::1';
  }

  async function banIp(entry: AuditEntry) {
    if (!entry.ip || banning) return;
    setBanning(entry.id);
    try {
      await api.post('/api/admin/ip-bans', {
        target: entry.ip,
        reason: `Banned from audit log: ${entry.action}`.slice(0, 300),
      });
      setBannedIps((current) => (current.includes(entry.ip as string) ? current : [...current, entry.ip as string]));
      notify({ title: 'IP banned', description: entry.ip });
    } catch (caught) {
      notify({
        title: 'Could not ban IP',
        description: message(caught),
        tone: 'error',
      });
    } finally {
      setBanning('');
    }
  }

  async function load() {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ limit: '100' });
      if (q.trim()) params.set('q', q.trim());
      if (username.trim()) params.set('username', username.trim());
      const result = await api.get<{ entries: AuditEntry[]; total: number }>(`/api/admin/audit?${params.toString()}`);
      setEntries(result.entries);
      setTotal(result.total);
    } catch (caught) {
      setError(message(caught));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  return (
    <section className="glass-card rounded-2xl">
      <div className="flex flex-col gap-3 border-b border-border/40 px-4 py-3.5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-sm font-semibold">Audit trail</h2>
          <p className="mt-0.5 text-2xs text-muted-foreground">Every mutating API action, with actor, IP, status, and time.</p>
        </div>
        <form onSubmit={(event) => { event.preventDefault(); void load(); }} className="flex flex-wrap items-end gap-2">
          <Input value={q} onChange={(event) => setQ(event.target.value)} placeholder="Search action or path" className="h-8 w-44 text-xs" />
          <Input value={username} onChange={(event) => setUsername(event.target.value)} placeholder="Username" className="h-8 w-32 text-xs" />
          <Button type="submit" size="sm" variant="outline"><Search className="size-3.5" aria-hidden="true" /> Search</Button>
        </form>
      </div>
      {error ? <p className="p-4 text-xs text-destructive">{error}</p> : null}
      {loading ? <SpinnerBlock label="Loading audit trail…" /> : entries.length ? (
        <div className="divide-y divide-border/30">
          {entries.map((entry) => (
            <div key={entry.id} className="grid gap-1 px-4 py-2.5 text-2xs sm:grid-cols-[130px_110px_minmax(0,1fr)_140px_44px_62px] sm:items-center">
              <span className="text-muted-foreground">{formatDate(entry.createdAt)}</span>
              <span className="truncate font-medium">{entry.username || 'anonymous'}</span>
              <span className="min-w-0">
                <span className="block truncate font-mono text-[10px] text-foreground/90">{entry.action}</span>
                {entry.meta ? <span className="block truncate text-[10px] text-muted-foreground">{JSON.stringify(entry.meta)}</span> : null}
              </span>
              <span className="truncate font-mono text-[10px] text-muted-foreground">{entry.ip || '—'}</span>
              <Badge variant={entry.status && entry.status < 400 ? 'success' : 'outline'}>{entry.status || '—'}</Badge>
              <span>
                {entry.ip && !isLoopback(entry.ip) ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[10px] text-warning hover:bg-warning/10 hover:text-warning"
                    onClick={() => void banIp(entry)}
                    disabled={banning === entry.id || bannedIps.includes(entry.ip)}
                    title={`Ban ${entry.ip}`}
                  >
                    {banning === entry.id ? (
                      <LoaderCircle className="size-3 animate-spin" aria-hidden="true" />
                    ) : (
                      <Ban className="size-3" aria-hidden="true" />
                    )}
                    {bannedIps.includes(entry.ip) ? 'Banned' : 'Ban'}
                  </Button>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p className="px-4 py-10 text-center text-xs text-muted-foreground">No audit entries match.</p>
      )}
      <div className="border-t border-border/30 px-4 py-2.5 text-[10px] text-muted-foreground">Showing {entries.length} of {total} actions</div>
    </section>
  );
}

function UsersTab({
  currentUser,
  onChanged,
  onViewUserFiles,
}: {
  currentUser: User;
  onChanged: () => void;
  onViewUserFiles: (ownerId: string) => void;
}) {
  const { notify } = useToast();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [role, setRole] = useState('');
  const [status, setStatus] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [editUser, setEditUser] = useState<AdminUser | null>(null);
  const [secret, setSecret] = useState<{ title: string; username: string; password: string } | null>(null);
  const [confirm, setConfirm] = useState<{ action: 'security' | 'delete'; user: AdminUser } | null>(null);
  const [busy, setBusy] = useState(false);
  const [accountDefaults, setAccountDefaults] = useState({ quotaMb: '10240', maxUploadMb: '100', fileLimit: '500' });

  async function load() {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: '100' });
      if (q) params.set('q', q);
      if (role) params.set('role', role);
      if (status) params.set('status', status);
      const result = await api.get<{ users: AdminUser[] }>(`/api/admin/users?${params}`);
      setUsers(result.users);
    } catch {
      // Keep the previous list on transient failures.
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(load, q ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [q, role, status]);

  useEffect(() => {
    api.get<AdminSettings>('/api/admin/settings').then((result) => {
      setAccountDefaults({
        quotaMb: String(Math.round(Number(result.settings.default_quota_bytes || 0) / 1024 / 1024)),
        maxUploadMb: String(Math.round(Number(result.settings.default_max_upload_bytes || 0) / 1024 / 1024)),
        fileLimit: result.settings.default_file_limit || '500',
      });
    }).catch(() => {});
  }, []);

  async function quickStatus(account: AdminUser) {
    const nextStatus = account.status === 'active' ? 'locked' : 'active';
    try {
      await api.patch(`/api/admin/users/${account.id}`, {
        status: nextStatus,
        lockedReason: nextStatus === 'locked' ? 'Locked by administrator' : undefined,
      });
      notify({ title: nextStatus === 'locked' ? 'Account locked' : 'Account unlocked', description: account.username });
      await load();
      onChanged();
    } catch (caught) {
      notify({ title: 'Could not update account', description: message(caught), tone: 'error' });
    }
  }

  async function resetPassword(account: AdminUser) {
    try {
      const result = await api.post<{ password?: string }>(`/api/admin/users/${account.id}/password`, {});
      if (result.password) {
        setSecret({ title: 'Password reset', username: account.username, password: result.password });
      }
      await load();
    } catch (caught) {
      notify({ title: 'Could not reset password', description: message(caught), tone: 'error' });
    }
  }

  async function confirmAction() {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.action === 'security') {
        await api.post(`/api/admin/users/${confirm.user.id}/security/reset`, {});
        notify({ title: 'Security factors reset', description: confirm.user.username });
      } else {
        await api.delete(`/api/admin/users/${confirm.user.id}`, {
          confirmUsername: confirm.user.username,
        });
        notify({ title: 'Account deleted', description: confirm.user.username });
      }
      setConfirm(null);
      await load();
      onChanged();
    } catch (caught) {
      notify({ title: 'Could not complete action', description: message(caught), tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-60">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input value={q} onChange={(event) => setQ(event.target.value)} placeholder="Search users…" className="h-8 pl-8 text-xs" aria-label="Search users" />
          </div>
          <Select value={role} onChange={(event) => setRole(event.target.value)} className="h-8 w-auto text-xs" aria-label="Filter by role">
            <option value="">All roles</option>
            <option value="admin">Admins</option>
            <option value="user">Members</option>
          </Select>
          <Select value={status} onChange={(event) => setStatus(event.target.value)} className="h-8 w-auto text-xs" aria-label="Filter by status">
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="locked">Locked</option>
            <option value="disabled">Disabled</option>
          </Select>
        </div>
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <Plus className="size-3.5" aria-hidden="true" />
          Create user
        </Button>
      </div>

      {loading ? (
        <SpinnerBlock label="Loading accounts…" />
      ) : !users.length ? (
        <p className="glass-card rounded-2xl p-8 text-center text-sm text-muted-foreground">No accounts match those filters.</p>
      ) : (
        <div className="space-y-2">
          {users.map((account) => (
            <div key={account.id} className="glass-card rounded-2xl p-3.5">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <span className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-xl bg-secondary text-sm font-semibold">
                    {account.avatarUrl ? <img src={account.avatarUrl} alt="" className="size-full object-cover" /> : account.username.slice(0, 1).toUpperCase()}
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate text-sm font-semibold">{account.username}</p>
                      <Badge variant={account.role === 'admin' ? 'default' : 'outline'}>{account.role}</Badge>
                      <Badge variant={account.status === 'active' ? 'success' : account.status === 'locked' ? 'warning' : 'destructive'}>
                        {account.status}
                      </Badge>
                      {account.twoFactorEnabled ? <Badge variant="outline"><ShieldCheck className="size-3" aria-hidden="true" />2FA</Badge> : null}
                      {account.passkeyCount ? <Badge variant="outline"><KeyRound className="size-3" aria-hidden="true" />{account.passkeyCount}</Badge> : null}
                    </div>
                    <p className="mt-1 truncate text-2xs text-muted-foreground">
                      {account.displayName || 'No display name'}
                      {account.email ? ` · ${account.email}` : ''} · joined {formatDate(account.createdAt)}
                    </p>
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-3 text-2xs lg:w-[300px]">
                  <div>
                    <p className="text-muted-foreground">Storage</p>
                    <p className="mt-0.5 font-medium">{formatBytes(account.storageBytes)}</p>
                    <ProgressBar value={account.quotaBytes ? (account.storageBytes / account.quotaBytes) * 100 : 0} className="mt-1" />
                  </div>
                  <div>
                    <p className="text-muted-foreground">Files</p>
                    <p className="mt-0.5 font-medium">{account.files}{account.fileLimit ? ` / ${account.fileLimit}` : ''}</p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Max upload</p>
                    <p className="mt-0.5 font-medium">{formatBytes(account.maxUploadBytes)}</p>
                  </div>
                </div>
                <div className="flex items-center justify-end gap-0.5">
                  <Button variant="ghost" size="iconSm" onClick={() => onViewUserFiles(account.id)} aria-label={`View files for ${account.username}`} title="View files">
                    <FileText className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setEditUser(account)}>Edit</Button>
                  <Button variant="outline" size="sm" onClick={() => quickStatus(account)} disabled={account.id === currentUser.id}>
                    {account.status === 'active' ? <LockKeyhole className="size-3.5" aria-hidden="true" /> : <ShieldCheck className="size-3.5" aria-hidden="true" />}
                    {account.status === 'active' ? 'Lock' : 'Unlock'}
                  </Button>
                  <Button variant="ghost" size="iconSm" onClick={() => resetPassword(account)} aria-label="Reset password" title="Reset password">
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button variant="ghost" size="iconSm" onClick={() => setConfirm({ action: 'security', user: account })} aria-label="Reset security factors" title="Reset 2FA and passkeys" disabled={account.id === currentUser.id}>
                    <ShieldOff className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button variant="ghost" size="iconSm" className="hover:bg-destructive/10 hover:text-destructive" onClick={() => setConfirm({ action: 'delete', user: account })} aria-label="Delete account" title="Delete account" disabled={account.id === currentUser.id}>
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <CreateUserModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        defaults={accountDefaults}
        onCreated={async (account, password) => {
          setCreateOpen(false);
          setSecret({ title: 'Account created', username: account.username, password });
          await load();
          onChanged();
        }}
      />
      {editUser ? (
        <EditUserModal
          user={editUser}
          currentUser={currentUser}
          onClose={() => setEditUser(null)}
          onSaved={async () => {
            setEditUser(null);
            await load();
            onChanged();
          }}
        />
      ) : null}

      <SecretModal secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={Boolean(confirm)}
        title={
          confirm?.action === 'delete'
            ? `Delete “${confirm.user.username}”?`
            : `Reset security for “${confirm?.user.username || ''}”?`
        }
        description={
          confirm?.action === 'delete'
            ? 'Their files, links, and account will be removed. This cannot be undone.'
            : 'This disables two-factor authentication, removes all passkeys, and signs the account out.'
        }
        confirmLabel={confirm?.action === 'delete' ? 'Delete account' : 'Reset security'}
        busy={busy}
        onClose={() => setConfirm(null)}
        onConfirm={confirmAction}
      />
    </div>
  );
}

function CreateUserModal({
  open,
  defaults,
  onClose,
  onCreated,
}: {
  open: boolean;
  defaults: { quotaMb: string; maxUploadMb: string; fileLimit: string };
  onClose: () => void;
  onCreated: (user: AdminUser, password: string) => void;
}) {
  const { notify } = useToast();
  const [form, setForm] = useState<CreateUserForm>({
    username: '',
    displayName: '',
    email: '',
    password: '',
    role: 'user',
    quotaMb: defaults.quotaMb,
    maxUploadMb: defaults.maxUploadMb,
    fileLimit: defaults.fileLimit,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setForm({ username: '', displayName: '', email: '', password: '', role: 'user', quotaMb: defaults.quotaMb, maxUploadMb: defaults.maxUploadMb, fileLimit: defaults.fileLimit });
    setError('');
  }, [open, defaults]);

  function set<K extends keyof CreateUserForm>(key: K, value: CreateUserForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await api.post<{ user: AdminUser; initialPassword?: string }>('/api/admin/users', {
        username: form.username,
        displayName: form.displayName,
        email: form.email,
        password: form.password || undefined,
        role: form.role,
        quotaBytes: Math.round(Number(form.quotaMb) * 1024 * 1024),
        maxUploadBytes: Math.round(Number(form.maxUploadMb) * 1024 * 1024),
        fileLimit: Number(form.fileLimit) || 0,
      });
      notify({ title: 'Account created', description: form.username });
      onCreated(result.user, result.initialPassword || '');
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Create an account" description="At least one administrator always remains." className="max-w-xl">
      <form onSubmit={submit} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Username" id="new-username">
            <Input id="new-username" value={form.username} onChange={(event) => set('username', event.target.value)} placeholder="sam" required />
          </Field>
          <Field label="Display name" id="new-display" optional>
            <Input id="new-display" value={form.displayName} onChange={(event) => set('displayName', event.target.value)} placeholder="Sam" />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Email" id="new-email" optional>
            <Input id="new-email" type="email" value={form.email} onChange={(event) => set('email', event.target.value)} placeholder="sam@example.com" />
          </Field>
          <Field label="Password" id="new-password" hint="Blank to generate">
            <Input id="new-password" type="password" value={form.password} onChange={(event) => set('password', event.target.value)} autoComplete="new-password" />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Role" id="new-role">
            <Select id="new-role" value={form.role} onChange={(event) => set('role', event.target.value as 'admin' | 'user')}>
              <option value="user">Member</option>
              <option value="admin">Admin</option>
            </Select>
          </Field>
          <Field label="Quota (MB)" id="new-quota" hint="0 = ∞">
            <Input id="new-quota" type="number" min={0} value={form.quotaMb} onChange={(event) => set('quotaMb', event.target.value)} />
          </Field>
          <Field label="Upload (MB)" id="new-upload" hint="0 = server">
            <Input id="new-upload" type="number" min={0} value={form.maxUploadMb} onChange={(event) => set('maxUploadMb', event.target.value)} />
          </Field>
          <Field label="File limit" id="new-files" hint="0 = ∞">
            <Input id="new-files" type="number" min={0} value={form.fileLimit} onChange={(event) => set('fileLimit', event.target.value)} />
          </Field>
        </div>
        {error ? <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            Create account
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function EditUserModal({
  user,
  currentUser,
  onClose,
  onSaved,
}: {
  user: AdminUser;
  currentUser: User;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { notify } = useToast();
  const self = user.id === currentUser.id;
  const [form, setForm] = useState<EditUserForm>({
    displayName: user.displayName || '',
    email: user.email || '',
    role: user.role,
    status: user.status,
    lockedReason: user.lockedReason || '',
    quotaMb: String(Math.round(user.quotaBytes / 1024 / 1024)),
    maxUploadMb: String(Math.round(user.maxUploadBytes / 1024 / 1024)),
    fileLimit: String(user.fileLimit || 0),
    mustChangePassword: user.mustChangePassword,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function set<K extends keyof EditUserForm>(key: K, value: EditUserForm[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.patch(`/api/admin/users/${user.id}`, {
        displayName: form.displayName,
        email: form.email,
        role: form.role,
        status: form.status,
        lockedReason: form.lockedReason,
        quotaBytes: Math.round(Number(form.quotaMb) * 1024 * 1024),
        maxUploadBytes: Math.round(Number(form.maxUploadMb) * 1024 * 1024),
        fileLimit: Number(form.fileLimit) || 0,
        mustChangePassword: form.mustChangePassword,
      });
      notify({ title: 'Account updated', description: user.username });
      onSaved();
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={`Edit ${user.username}`} description="Limits apply immediately to the next upload." className="max-w-xl">
      <form onSubmit={submit} className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Display name" id="edit-display" optional>
            <Input id="edit-display" value={form.displayName} onChange={(event) => set('displayName', event.target.value)} />
          </Field>
          <Field label="Email" id="edit-email" optional>
            <Input id="edit-email" type="email" value={form.email} onChange={(event) => set('email', event.target.value)} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Role" id="edit-role">
            <Select id="edit-role" value={form.role} onChange={(event) => set('role', event.target.value as 'admin' | 'user')} disabled={self}>
              <option value="user">Member</option>
              <option value="admin">Admin</option>
            </Select>
          </Field>
          <Field label="Status" id="edit-status">
            <Select id="edit-status" value={form.status} onChange={(event) => set('status', event.target.value as EditUserForm['status'])} disabled={self}>
              <option value="active">Active</option>
              <option value="locked">Locked</option>
              <option value="disabled">Disabled</option>
            </Select>
          </Field>
          <Field label="Locked reason" id="edit-reason" optional>
            <Input id="edit-reason" value={form.lockedReason} onChange={(event) => set('lockedReason', event.target.value)} placeholder="Why is this account restricted?" disabled={form.status === 'active'} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Quota (MB)" id="edit-quota" hint="0 = unlimited">
            <Input id="edit-quota" type="number" min={0} value={form.quotaMb} onChange={(event) => set('quotaMb', event.target.value)} />
          </Field>
          <Field label="Max upload (MB)" id="edit-upload" hint="0 = server">
            <Input id="edit-upload" type="number" min={0} value={form.maxUploadMb} onChange={(event) => set('maxUploadMb', event.target.value)} />
          </Field>
          <Field label="File limit" id="edit-files" hint="0 = unlimited">
            <Input id="edit-files" type="number" min={0} value={form.fileLimit} onChange={(event) => set('fileLimit', event.target.value)} />
          </Field>
        </div>
        <label className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
          <span>
            <span className="block text-xs font-medium">Require password change</span>
            <span className="text-2xs text-muted-foreground">Asked again at next sign-in.</span>
          </span>
          <Switch checked={form.mustChangePassword} onCheckedChange={(value) => set('mustChangePassword', value)} label="Require password change" />
        </label>
        {error ? <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p> : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="submit" size="sm" disabled={busy}>
            {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            Save changes
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function SecretModal({
  secret,
  onClose,
}: {
  secret: { title: string; username: string; password: string } | null;
  onClose: () => void;
}) {
  return (
    <Modal open={Boolean(secret)} onClose={onClose} title={secret?.title} description={secret ? `For ${secret.username}. Shown once.` : ''} className="max-w-md">
      {secret ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2 rounded-xl border border-primary/25 bg-primary/[0.07] p-3">
            <code className="min-w-0 flex-1 break-all font-mono text-xs">{secret.password}</code>
            <CopyButton value={secret.password} label="Copy password" />
          </div>
          <p className="text-2xs leading-relaxed text-muted-foreground">
            Share this password through a secure channel. The user will be asked to change it if
            the account requires it.
          </p>
          <Button className="w-full" onClick={onClose}>Done</Button>
        </div>
      ) : null}
    </Modal>
  );
}

// ---- Reports -------------------------------------------------------------

function QuarantineTab({ onChanged }: { onChanged: () => void }) {
  const [files, setFiles] = useState<FileItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [deleting, setDeleting] = useState<FileItem | null>(null);
  const { notify } = useToast();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const params = new URLSearchParams();
    if (query.trim()) params.set('q', query.trim());
    api
      .get<{ files: FileItem[] }>(`/api/admin/quarantine?${params.toString()}`)
      .then((result) => {
        if (!cancelled) setFiles(result.files);
      })
      .catch(() => {
        if (!cancelled) setFiles([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [query]);

  async function release(file: FileItem) {
    setBusyId(file.id);
    try {
      await api.delete(`/api/admin/files/${file.id}/quarantine`);
      setFiles((current) => current.filter((item) => item.id !== file.id));
      notify({ title: 'File released', description: file.originalName });
      onChanged();
    } catch (caught) {
      notify({
        title: 'Could not release file',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setBusyId('');
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusyId(deleting.id);
    try {
      await api.delete(`/api/files/${deleting.id}`);
      setFiles((current) => current.filter((item) => item.id !== deleting.id));
      notify({ title: 'File deleted', description: deleting.originalName });
      setDeleting(null);
      onChanged();
    } catch (caught) {
      notify({
        title: 'Could not delete file',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setBusyId('');
    }
  }

  return (
    <div className="space-y-4">
      <section className="glass-card rounded-2xl p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold tracking-tight">Quarantine</h2>
            <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
              Held files are hidden from their owner, public links, and folder galleries until you
              release or delete them.
            </p>
          </div>
          <div className="relative w-full sm:max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search quarantined files…"
              className="h-8 pl-8 text-xs"
              aria-label="Search quarantined files"
            />
          </div>
        </div>
      </section>

      <section className="glass-card overflow-hidden rounded-2xl">
        {loading ? (
          <SpinnerBlock label="Loading quarantine…" />
        ) : !files.length ? (
          <EmptyState
            icon={<ShieldCheck className="size-5" aria-hidden="true" />}
            title="Quarantine is empty"
            description="Flag a file as sketchy from its details panel to review it here later."
          />
        ) : (
          <ul className="divide-y divide-border/30">
            {files.map((file) => (
              <li key={file.id} className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <div className="grid size-11 shrink-0 place-items-center overflow-hidden rounded-lg border border-border/40 bg-secondary/40">
                    {file.thumbnailUrl ? (
                      <img src={file.thumbnailUrl} alt="" className="h-full w-full object-cover" loading="lazy" />
                    ) : (
                      <FileText className="size-4 text-muted-foreground" aria-hidden="true" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium sm:text-sm">{file.originalName}</p>
                    <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                      @{file.ownerName || 'unknown'} · {formatBytes(file.size)} · {formatDate(file.createdAt)}
                    </p>
                    {file.quarantineReason ? (
                      <p className="mt-1 rounded-md bg-warning/10 px-2 py-1 text-2xs text-warning">
                        {file.quarantineReason}
                      </p>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2 sm:justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => release(file)}
                    disabled={busyId === file.id}
                  >
                    {busyId === file.id ? (
                      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <ShieldCheck className="size-3.5" aria-hidden="true" />
                    )}
                    Release
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    onClick={() => setDeleting(file)}
                    disabled={busyId === file.id}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    Delete
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(deleting)}
        title="Delete quarantined file?"
        description={`${deleting?.originalName || 'This file'} and its thumbnail will be removed permanently.`}
        confirmLabel="Delete file"
        busy={busyId === deleting?.id}
        onClose={() => {
          if (busyId !== deleting?.id) setDeleting(null);
        }}
        onConfirm={remove}
      />
    </div>
  );
}

function IpBansTab({ onChanged }: { onChanged: () => void }) {
  const [bans, setBans] = useState<IpBan[]>([]);
  const [loading, setLoading] = useState(true);
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('');
  const [duration, setDuration] = useState('0');
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState('');
  const [error, setError] = useState('');
  const { notify } = useToast();

  async function load() {
    setLoading(true);
    try {
      const result = await api.get<{ bans: IpBan[] }>('/api/admin/ip-bans');
      setBans(result.bans);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not load IP bans');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function addBan(event: FormEvent) {
    event.preventDefault();
    if (!target.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.post<{ ban: IpBan }>('/api/admin/ip-bans', {
        target: target.trim(),
        reason: reason.trim(),
        expiresInHours: Number(duration) || 0,
      });
      setTarget('');
      setReason('');
      setDuration('0');
      await load();
      onChanged();
      notify({ title: 'IP banned', description: result.ban.target });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not ban that address');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(ban: IpBan) {
    setRevoking(ban.id);
    try {
      await api.delete(`/api/admin/ip-bans/${ban.id}`);
      await load();
      onChanged();
      notify({ title: 'IP ban revoked', description: ban.target });
    } catch (caught) {
      notify({
        title: 'Could not revoke ban',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setRevoking('');
    }
  }

  return (
    <div className="space-y-4">
      <section className="glass-card rounded-2xl p-4">
        <div className="flex items-center gap-2.5">
          <Ban className="size-4 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold">Ban an IP address</h2>
            <p className="mt-0.5 text-2xs leading-relaxed text-muted-foreground">
              Blocks matching IPv4, IPv6, or CIDR ranges on every request, including administrator
              sessions. Your current address cannot be banned, and loopback addresses are rejected.
            </p>
          </div>
        </div>
        <form onSubmit={addBan} className="mt-3 grid gap-3 sm:grid-cols-[1fr_1.2fr_160px_auto] sm:items-end">
          <Field label="IP or CIDR" id="ban-target">
            <Input
              id="ban-target"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
              placeholder="203.0.113.9 or 198.51.100.0/24"
              className="h-8 font-mono text-xs"
              required
            />
          </Field>
          <Field label="Reason" id="ban-reason" hint="optional">
            <Input
              id="ban-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Abuse, scraping, spam…"
              className="h-8 text-xs"
            />
          </Field>
          <Field label="Duration" id="ban-duration">
            <Select
              id="ban-duration"
              value={duration}
              onChange={(event) => setDuration(event.target.value)}
              className="h-8 text-xs"
            >
              <option value="0">Permanent</option>
              <option value="1">1 hour</option>
              <option value="24">24 hours</option>
              <option value="168">7 days</option>
              <option value="720">30 days</option>
            </Select>
          </Field>
          <Button type="submit" size="sm" disabled={busy || !target.trim()}>
            {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Ban className="size-3.5" aria-hidden="true" />}
            Ban IP
          </Button>
        </form>
        {error ? <p className="mt-2 text-2xs text-destructive">{error}</p> : null}
      </section>

      <section className="glass-card overflow-hidden rounded-2xl">
        <div className="flex items-center justify-between border-b border-border/40 px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <ShieldOff className="size-4 text-primary" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold">Banned addresses</h2>
              <p className="text-2xs text-muted-foreground">Active and expired bans that were not revoked.</p>
            </div>
          </div>
          <Badge variant="outline">{bans.filter((ban) => ban.active).length} active</Badge>
        </div>
        {loading ? (
          <SpinnerBlock label="Loading IP bans…" />
        ) : !bans.length ? (
          <EmptyState
            icon={<Ban className="size-5" aria-hidden="true" />}
            title="No IP bans"
            description="Addresses you ban from here will be blocked until you revoke them or their duration ends."
          />
        ) : (
          <ul className="divide-y divide-border/30">
            {bans.map((ban) => (
              <li key={ban.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="rounded-md border border-border/40 bg-input/30 px-2 py-0.5 font-mono text-xs">{ban.target}</code>
                    <Badge variant={ban.active ? 'success' : 'outline'}>{ban.active ? 'Active' : 'Expired'}</Badge>
                  </div>
                  <p className="mt-1 text-2xs text-muted-foreground">
                    {ban.reason || 'No reason given'}
                    {' · by '}
                    {ban.createdBy?.username ? `@${ban.createdBy.username}` : 'an administrator'}
                    {' · '}
                    {formatDate(ban.createdAt)}
                    {ban.expiresAt ? ` · expires ${formatDate(ban.expiresAt)}` : ' · permanent'}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void revoke(ban)}
                  disabled={revoking === ban.id}
                >
                  {revoking === ban.id ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <ShieldCheck className="size-3.5" aria-hidden="true" />
                  )}
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ReportsTab({ onChanged }: { onChanged: () => void }) {
  const { notify } = useToast();
  const [reports, setReports] = useState<AdminReport[]>([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState('open');
  const [editing, setEditing] = useState<AdminReport | null>(null);
  const [confirm, setConfirm] = useState<AdminReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [nextStatus, setNextStatus] = useState<AdminReport['status']>('reviewing');

  async function load() {
    setLoading(true);
    try {
      const result = await api.get<{ reports: AdminReport[] }>(
        `/api/admin/reports${status ? `?status=${status}` : ''}`,
      );
      setReports(result.reports);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, [status]);

  async function saveReport(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    setBusy(true);
    try {
      await api.patch(`/api/admin/reports/${editing.id}`, {
        status: nextStatus,
        resolutionNote: note,
      });
      setEditing(null);
      await load();
      onChanged();
      notify({ title: 'Report updated' });
    } catch (caught) {
      notify({ title: 'Could not update report', description: message(caught), tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function deleteTarget() {
    if (!confirm) return;
    setBusy(true);
    try {
      await api.post(`/api/admin/reports/${confirm.id}/delete-target`, {});
      setConfirm(null);
      await load();
      onChanged();
      notify({ title: 'Reported target deleted' });
    } catch (caught) {
      notify({ title: 'Could not delete target', description: message(caught), tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Select value={status} onChange={(event) => setStatus(event.target.value)} className="h-8 w-auto text-xs">
            <option value="">All reports</option>
            <option value="open">Open</option>
            <option value="reviewing">Reviewing</option>
            <option value="resolved">Resolved</option>
            <option value="dismissed">Dismissed</option>
          </Select>
          <span className="text-2xs text-muted-foreground">{reports.length} shown</span>
        </div>
        <Button variant="outline" size="sm" onClick={load}>
          <RefreshCw className="size-3.5" aria-hidden="true" />
          Refresh
        </Button>
      </div>

      {loading ? (
        <SpinnerBlock label="Loading reports…" />
      ) : !reports.length ? (
        <p className="glass-card rounded-2xl p-8 text-center text-sm text-muted-foreground">No reports in this view.</p>
      ) : (
        <div className="space-y-2">
          {reports.map((report) => (
            <div key={report.id} className="glass-card rounded-2xl p-3.5">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={report.status === 'open' ? 'warning' : report.status === 'reviewing' ? 'default' : report.status === 'resolved' ? 'success' : 'secondary'}>
                      {report.status}
                    </Badge>
                    <span className="text-2xs text-muted-foreground">by @{report.reporter.username}</span>
                    <span className="text-2xs text-muted-foreground/60">·</span>
                    <span className="text-2xs text-muted-foreground">{timeAgo(report.createdAt)}</span>
                  </div>
                  <p className="mt-2 text-sm font-medium">
                    {report.file
                      ? report.file.originalName
                      : report.shortLink
                        ? `/s/${report.shortLink.code}`
                        : report.targetUrl}
                  </p>
                  <p className="mt-0.5 text-2xs text-muted-foreground">
                    Reason: {report.reason}
                    {report.file ? ` · ${formatBytes(report.file.size)} · ${report.file.mime}` : ''}
                  </p>
                  {report.details ? (
                    <p className="mt-2 rounded-lg border border-border/40 bg-input/20 px-2.5 py-2 text-2xs leading-relaxed text-muted-foreground">
                      {report.details}
                    </p>
                  ) : null}
                  {report.resolutionNote ? (
                    <p className="mt-2 text-2xs text-muted-foreground">
                      <span className="font-medium text-foreground/80">Resolution:</span> {report.resolutionNote}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 lg:justify-end">
                  {report.file ? (
                    <a href={`/u/${report.file.name}`} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-md border border-input px-2.5 text-2xs font-medium text-muted-foreground hover:bg-input/50 hover:text-foreground">
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                      View
                    </a>
                  ) : report.shortLink ? (
                    <a href={`/s/${report.shortLink.code}`} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-md border border-input px-2.5 text-2xs font-medium text-muted-foreground hover:bg-input/50 hover:text-foreground">
                      <ExternalLink className="size-3.5" aria-hidden="true" />
                      Visit
                    </a>
                  ) : null}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setEditing(report);
                      setNextStatus(report.status === 'open' ? 'reviewing' : report.status);
                      setNote(report.resolutionNote || '');
                    }}
                  >
                    Review
                  </Button>
                  {(report.file || report.shortLink) && report.status !== 'resolved' ? (
                    <Button variant="ghost" size="sm" className="text-destructive hover:bg-destructive/10 hover:text-destructive" onClick={() => setConfirm(report)}>
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      Delete target
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal open={Boolean(editing)} onClose={() => setEditing(null)} title="Review report" description={editing ? `Report from @${editing.reporter.username}` : ''} className="max-w-md">
        {editing ? (
          <form onSubmit={saveReport} className="space-y-3">
            <div>
              <Label htmlFor="report-status">Status</Label>
              <Select id="report-status" value={nextStatus} onChange={(event) => setNextStatus(event.target.value as AdminReport['status'])}>
                <option value="open">Open</option>
                <option value="reviewing">Reviewing</option>
                <option value="resolved">Resolved</option>
                <option value="dismissed">Dismissed</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="report-note" hint="Visible to reporter">
                Resolution note
              </Label>
              <Textarea id="report-note" value={note} onChange={(event) => setNote(event.target.value)} placeholder="What did you decide, and why?" maxLength={2000} />
            </div>
            <Button type="submit" className="w-full" disabled={busy}>
              {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Check className="size-4" aria-hidden="true" />}
              Save review
            </Button>
          </form>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(confirm)}
        title="Delete the reported target?"
        description="The file or short link will be removed immediately. The report will be marked resolved."
        confirmLabel="Delete target"
        busy={busy}
        onClose={() => setConfirm(null)}
        onConfirm={deleteTarget}
      />
    </div>
  );
}

// ---- Backups -------------------------------------------------------------

function BackupsTab() {
  const { notify } = useToast();
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [settings, setSettings] = useState<BackupSettings | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [backupUserId, setBackupUserId] = useState('');
  const [userBusy, setUserBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [scope, setScope] = useState<'core' | 'full'>('core');
  const [encrypt, setEncrypt] = useState(false);
  const [verifying, setVerifying] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<BackupInfo | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const [result, userResult] = await Promise.all([
        api.get<{ backups: BackupInfo[]; settings: BackupSettings }>('/api/admin/backups'),
        api.get<{ users: AdminUser[] }>('/api/admin/users?limit=200').catch(() => ({ users: [] })),
      ]);
      setBackups(result.backups);
      setSettings(result.settings);
      setUsers(userResult.users);
      setBackupUserId((current) => current || userResult.users[0]?.id || '');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function create() {
    setBusy(true);
    try {
      await api.post('/api/admin/backups', { label: 'manual', scope, encrypt });
      await load();
      notify({ title: encrypt ? 'Encrypted backup created' : 'Backup created' });
    } catch (caught) {
      notify({ title: 'Backup failed', description: message(caught), tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function verifyBackup(name: string) {
    setVerifying(name);
    try {
      const result = await api.post<{ ok: boolean; files?: number; integrity?: string }>(`/api/admin/backups/${encodeURIComponent(name)}/verify`, {});
      notify({
        title: 'Backup verified',
        description: result.files !== undefined ? `${result.files} files checked · SQLite ${result.integrity || 'ok'}` : 'Archive checksums and SQLite integrity verified.',
      });
    } catch (caught) {
      notify({ title: 'Verification failed', description: message(caught), tone: 'error' });
    } finally {
      setVerifying(null);
    }
  }

  async function createUserBackup() {
    if (!backupUserId) return;
    setUserBusy(true);
    try {
      await api.post(`/api/admin/backups/user/${backupUserId}`, { label: users.find((user) => user.id === backupUserId)?.username || 'user' });
      await load();
      notify({ title: 'User backup created' });
    } catch (caught) {
      notify({ title: 'User backup failed', description: message(caught), tone: 'error' });
    } finally {
      setUserBusy(false);
    }
  }

  async function saveSettings(patch: Record<string, string | number | boolean>) {
    try {
      await api.patch('/api/admin/settings', patch);
      await load();
      notify({ title: 'Backup settings saved' });
    } catch (caught) {
      notify({ title: 'Could not save settings', description: message(caught), tone: 'error' });
    }
  }

  async function deleteBackup() {
    if (!confirmDelete) return;
    setDeleteBusy(true);
    try {
      await api.delete(`/api/admin/backups/${encodeURIComponent(confirmDelete.name)}`);
      setConfirmDelete(null);
      await load();
      notify({ title: 'Backup deleted' });
    } catch (caught) {
      notify({ title: 'Could not delete backup', description: message(caught), tone: 'error' });
    } finally {
      setDeleteBusy(false);
    }
  }

  if (loading && !settings) return <SpinnerBlock label="Loading backups…" />;

  return (
    <div className="space-y-4">
      <section className="glass-card rounded-2xl">
        <div className="flex flex-col gap-3 border-b border-border/40 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2.5">
            <Archive className="size-4 text-primary" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold">Backups</h2>
              <p className="text-2xs text-muted-foreground">
                Full server or single-user snapshots of the database, uploads, thumbnails, and avatars.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="Backup scope"
              value={scope}
              onChange={(event) => setScope(event.target.value as 'core' | 'full')}
              className="h-8 w-auto text-xs"
            >
              <option value="core">Core (Nimbus)</option>
              <option value="full">Full (incl. Vaults)</option>
            </Select>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Switch checked={encrypt} onCheckedChange={setEncrypt} label="Encrypt backup archive" />
              <span>Encrypt</span>
            </label>
            <Button size="sm" onClick={create} disabled={busy}>
              {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Plus className="size-3.5" aria-hidden="true" />}
              Create backup
            </Button>
          </div>
        </div>
        <div className="p-4">
          {settings ? (
            <div className="mb-4 grid gap-3 rounded-xl border border-border/40 bg-input/15 p-3 sm:grid-cols-4">
              <label className="flex items-center justify-between gap-2 sm:col-span-2">
                <span>
                  <span className="block text-xs font-medium">Automatic backups</span>
                  <span className="text-2xs text-muted-foreground">Runs in the background while Nimbus is up.</span>
                </span>
                <Switch
                  checked={settings.enabled}
                  onCheckedChange={(value) => saveSettings({ backups_enabled: value })}
                  label="Automatic backups"
                />
              </label>
              <Field label="Every (hours)" id="backup-interval">
                <Input
                  id="backup-interval"
                  type="number"
                  min={1}
                  value={settings.intervalHours}
                  onChange={(event) =>
                    setSettings((current) => (current ? { ...current, intervalHours: Number(event.target.value) } : current))
                  }
                  onBlur={() => saveSettings({ backups_interval_hours: settings.intervalHours })}
                  className="h-8 text-xs"
                />
              </Field>
              <Field label="Keep" id="backup-retention" hint="newest">
                <Input
                  id="backup-retention"
                  type="number"
                  min={1}
                  value={settings.retention}
                  onChange={(event) =>
                    setSettings((current) => (current ? { ...current, retention: Number(event.target.value) } : current))
                  }
                  onBlur={() => saveSettings({ backups_retention: settings.retention })}
                  className="h-8 text-xs"
                />
              </Field>
            </div>
          ) : null}
          <div className="mb-4 flex flex-col gap-2 rounded-xl border border-border/40 bg-input/15 p-3 sm:flex-row sm:items-end">
            <div className="min-w-0 flex-1">
              <Label htmlFor="backup-user">Back up a single user</Label>
              <Select id="backup-user" value={backupUserId} onChange={(event) => setBackupUserId(event.target.value)} className="mt-1 h-8 text-xs">
                <option value="">Choose an account</option>
                {users.map((user) => (
                  <option key={user.id} value={user.id}>{user.username} · {user.files} files</option>
                ))}
              </Select>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={createUserBackup} disabled={userBusy || !backupUserId}>
              {userBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Archive className="size-3.5" aria-hidden="true" />}
              User backup
            </Button>
          </div>

          {!backups.length ? (
            <p className="rounded-lg border border-dashed border-border/50 px-3 py-6 text-center text-xs text-muted-foreground">
              No backups yet. Create one before making changes.
            </p>
          ) : (
            <div className="divide-y divide-border/30 overflow-hidden rounded-xl border border-border/40">
              {backups.map((backup) => (
                <div key={backup.name} className="flex items-center gap-2 px-3 py-2.5">
                  <div className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary/70 text-muted-foreground">
                    <Archive className="size-3.5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-2xs text-foreground/85">{backup.name}</p>
                    <p className="text-2xs text-muted-foreground">{formatBytes(backup.size)} · {formatDate(backup.createdAt)}</p>
                  </div>
                  <Button
                    variant="ghost"
                    size="iconSm"
                    onClick={() => verifyBackup(backup.name)}
                    disabled={verifying === backup.name}
                    aria-label="Verify backup"
                    title="Verify archive integrity"
                  >
                    {verifying === backup.name ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <ShieldCheck className="size-3.5" aria-hidden="true" />}
                  </Button>
                  <a
                    href={`/api/admin/backups/${encodeURIComponent(backup.name)}/download`}
                    className="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                    aria-label="Download backup"
                    title="Download"
                  >
                    <Download className="size-3.5" aria-hidden="true" />
                  </a>
                  <Button variant="ghost" size="iconSm" className="hover:bg-destructive/10 hover:text-destructive" onClick={() => setConfirmDelete(backup)} aria-label="Delete backup">
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>
          )}
          <p className="mt-3 text-2xs leading-relaxed text-muted-foreground">
            Restore is intentionally manual: stop Nimbus, extract the archive into{' '}
            <code className="font-mono text-foreground/80">data/</code>, and start it again. Sessions
            are omitted from backups so live logins never come back.
          </p>
        </div>
      </section>

      <ConfirmDialog
        open={Boolean(confirmDelete)}
        title="Delete this backup?"
        description={confirmDelete?.name || ''}
        confirmLabel="Delete backup"
        busy={deleteBusy}
        onClose={() => setConfirmDelete(null)}
        onConfirm={deleteBackup}
      />
    </div>
  );
}

// ---- Server --------------------------------------------------------------

function ServerTab({
  onSettingsChanged,
  onDataChanged,
}: {
  onSettingsChanged: () => Promise<void>;
  onDataChanged: () => void;
}) {
  const { notify } = useToast();
  const [caddy, setCaddy] = useState<CaddyStatus | null>(null);
  const [update, setUpdate] = useState<UpdateStatus | null>(null);
  const [settings, setSettings] = useState<AdminSettings | null>(null);
  const [jobLog, setJobLog] = useState('');
  const [domain, setDomain] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState<'caddy' | 'update' | 'install' | null>(null);
  const [caddyLog, setCaddyLog] = useState<string | null>(null);
  const [confirmUpdate, setConfirmUpdate] = useState(false);

  async function load() {
    const [caddyResult, updateResult, settingsResult, jobResult] = await Promise.allSettled([
      api.get<{ caddy: CaddyStatus }>('/api/admin/caddy'),
      api.get<UpdateStatus>('/api/admin/update'),
      api.get<AdminSettings>('/api/admin/settings'),
      api.get<{ job: unknown; log: string }>('/api/admin/update/job'),
    ]);
    if (caddyResult.status === 'fulfilled') {
      setCaddy(caddyResult.value.caddy);
      setDomain((current) => current || caddyResult.value.caddy.domain || '');
      setEmail((current) => current || caddyResult.value.caddy.email || '');
    }
    if (updateResult.status === 'fulfilled') setUpdate(updateResult.value);
    if (settingsResult.status === 'fulfilled') setSettings(settingsResult.value);
    if (jobResult.status === 'fulfilled') setJobLog(jobResult.value.log);
  }

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!update?.job || !['queued', 'running', 'restarting'].includes(update.job.status)) return;
    const timer = setInterval(load, 2500);
    return () => clearInterval(timer);
  }, [update?.job?.status]);

  async function configureCaddy() {
    setBusy('caddy');
    try {
      await api.post('/api/admin/caddy/configure', { enabled: true, domain, email });
      await load();
      await onSettingsChanged();
      notify({ title: 'Managed Caddy configured' });
    } catch (caught) {
      notify({ title: 'Caddy could not be configured', description: message(caught), tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  async function installCaddy() {
    setBusy('install');
    try {
      await api.post('/api/admin/caddy/install', {});
      await load();
      notify({ title: 'Caddy binary installed' });
    } catch (caught) {
      notify({ title: 'Caddy install failed', description: message(caught), tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  async function stopCaddy() {
    setBusy('caddy');
    try {
      await api.post('/api/admin/caddy/stop', {});
      await load();
      notify({ title: 'Caddy stopped' });
    } catch (caught) {
      notify({ title: 'Caddy stop failed', description: message(caught), tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  async function loadCaddyLog() {
    try {
      const result = await api.get<{ log: string }>('/api/admin/caddy/logs?lines=300');
      setCaddyLog(result.log || 'No Caddy output yet.');
    } catch (caught) {
      notify({ title: 'Could not read Caddy log', description: message(caught), tone: 'error' });
    }
  }

  async function checkUpdates() {
    setBusy('update');
    try {
      await api.post('/api/admin/update/check', {});
      await load();
      notify({ title: 'Update check complete' });
    } catch (caught) {
      notify({ title: 'Update check failed', description: message(caught), tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  async function applyUpdate() {
    setBusy('update');
    try {
      await api.post('/api/admin/update/apply', {});
      setConfirmUpdate(false);
      await load();
      onDataChanged();
      notify({ title: 'Update started', description: 'The server will restart after the build.' });
    } catch (caught) {
      notify({ title: 'Update could not start', description: message(caught), tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  async function toggleUpdateSetting(key: 'updates_enabled' | 'auto_update', value: boolean) {
    try {
      await api.patch('/api/admin/settings', { [key]: value });
      await load();
    } catch (caught) {
      notify({ title: 'Could not change update setting', description: message(caught), tone: 'error' });
    }
  }

  const runningJob = update?.job && ['queued', 'running', 'restarting'].includes(update.job.status);

  return (
    <div className="space-y-4">
      <section className="glass-card rounded-2xl">
        <div className="flex flex-col gap-3 border-b border-border/40 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2.5">
            <Globe2 className="size-4 text-primary" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold">Managed Caddy</h2>
              <p className="text-2xs text-muted-foreground">Download, configure, and supervise the embedded reverse proxy.</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <Badge variant={caddy?.running ? 'success' : caddy?.binaryPresent ? 'warning' : 'outline'}>
              {caddy?.running ? 'Running' : caddy?.binaryPresent ? 'Installed' : 'Not installed'}
            </Badge>
            {caddy?.version ? <Badge variant="outline">{caddy.version.replace('Caddy ', '')}</Badge> : null}
          </div>
        </div>
        <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_260px]">
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Domain" id="caddy-domain">
                <Input id="caddy-domain" value={domain} onChange={(event) => setDomain(event.target.value.toLowerCase())} placeholder="share.example.com" />
              </Field>
              <Field label="ACME email" id="caddy-email" optional>
                <Input id="caddy-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="admin@example.com" />
              </Field>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={configureCaddy} disabled={Boolean(busy) || !domain || Boolean(update?.container)}>
                {busy === 'caddy' ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
                {caddy?.running ? 'Apply & reload' : 'Start Caddy'}
              </Button>
              <Button size="sm" variant="outline" onClick={installCaddy} disabled={Boolean(busy) || Boolean(update?.container)}>
                {busy === 'install' ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Download className="size-3.5" aria-hidden="true" />}
                Install binary
              </Button>
              {caddy?.running ? (
                <Button size="sm" variant="outline" onClick={stopCaddy} disabled={Boolean(busy)}>
                  <Pause className="size-3.5" aria-hidden="true" />
                  Stop
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onClick={loadCaddyLog}>
                <FileText className="size-3.5" aria-hidden="true" />
                Logs
              </Button>
            </div>
            {update?.container ? (
              <p className="rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-2xs text-warning">
                Managed Caddy is host-only. In Docker, terminate TLS with an external reverse proxy.
              </p>
            ) : null}
            <p className="text-2xs leading-relaxed text-muted-foreground">
              Caddy listens on ports 80/443, obtains HTTPS certificates automatically, and proxies
              to Nimbus on port {settings?.environment ? new URL(settings.environment.publicUrl || 'http://localhost').port || '3000' : '3000'}.
              DNS and firewall rules must allow both ports.
            </p>
          </div>
          <div className="rounded-xl border border-border/40 bg-input/20 p-3">
            <dl className="space-y-2 text-2xs">
              <ServerRow label="Mode" value={caddy?.mode || 'external'} />
              <ServerRow label="Binary" value={caddy?.binaryPresent ? 'present' : 'missing'} />
              <ServerRow label="PID" value={caddy?.pid ? String(caddy.pid) : '—'} />
              <ServerRow label="Platform" value={`${caddy?.platform || '—'}/${caddy?.arch || '—'}`} />
            </dl>
          </div>
        </div>
      </section>

      <section className="glass-card rounded-2xl">
        <div className="flex flex-col gap-3 border-b border-border/40 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2.5">
            <Rocket className="size-4 text-primary" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold">Application updates</h2>
              <p className="text-2xs text-muted-foreground">Pull, rebuild, and restart from this checkout.</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={update?.enabled ? 'success' : 'outline'}>{update?.enabled ? 'Enabled' : 'Disabled'}</Badge>
            <Badge variant={update?.autoUpdate ? 'default' : 'outline'}>{update?.autoUpdate ? 'Auto' : 'Manual'}</Badge>
            {update?.available ? <Badge variant="warning">{update.behind} behind</Badge> : null}
          </div>
        </div>
        <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_260px]">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={checkUpdates} disabled={Boolean(busy) || !update?.supported}>
                {busy === 'update' ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
                Check now
              </Button>
              <Button size="sm" onClick={() => setConfirmUpdate(true)} disabled={Boolean(busy) || !update?.enabled || !update?.available || !update?.supported || Boolean(runningJob)}>
                <Rocket className="size-3.5" aria-hidden="true" />
                Update & restart
              </Button>
              <label className="ml-1 flex items-center gap-2 text-2xs text-muted-foreground">
                <Switch checked={Boolean(update?.enabled)} onCheckedChange={(value) => toggleUpdateSetting('updates_enabled', value)} label="Enable web updates" />
                Web updates
              </label>
              <label className="flex items-center gap-2 text-2xs text-muted-foreground">
                <Switch checked={Boolean(update?.autoUpdate)} onCheckedChange={(value) => toggleUpdateSetting('auto_update', value)} label="Automatic updates" />
                Auto
              </label>
            </div>
            <dl className="mt-4 grid gap-2 rounded-xl border border-border/40 bg-input/20 p-3 text-2xs sm:grid-cols-2">
              <ServerRow label="Version" value={update?.version || '—'} />
              <ServerRow label="Commit" value={update?.commit || '—'} />
              <ServerRow label="Branch" value={`${update?.remote || 'origin'}/${update?.branch || 'main'}`} />
              <ServerRow label="Restart" value={update?.supervisedRestart ? 'restart command' : 'self-managed'} />
              <ServerRow label="Latest" value={update?.latest || 'not checked'} />
              <ServerRow label="Working tree" value={update?.dirty ? 'dirty' : 'clean'} />
            </dl>
            {update?.container ? (
              <p className="mt-3 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-2xs text-warning">
                Web updates are disabled inside containers. Rebuild the image or update the host checkout.
              </p>
            ) : null}
          </div>
          <div className="rounded-xl border border-border/40 bg-input/20 p-3">
            <div className="flex items-center justify-between">
              <p className="text-2xs font-bold text-muted-foreground">Last job</p>
              {runningJob ? <Spinner className="size-3" /> : null}
            </div>
            {update?.job ? (
              <>
                <Badge variant={update.job.status === 'success' ? 'success' : update.job.status === 'failed' ? 'destructive' : 'warning'} className="mt-2">
                  {update.job.status}
                </Badge>
                <p className="mt-2 text-2xs text-muted-foreground">{update.job.step}</p>
                <p className="mt-1 text-2xs text-muted-foreground/70">{timeAgo(update.job.startedAt)}</p>
                {update.job.backup ? (
                  <p className="mt-2 truncate font-mono text-[9px] text-muted-foreground">backup: {update.job.backup}</p>
                ) : null}
              </>
            ) : (
              <p className="mt-2 text-2xs text-muted-foreground">No update job yet.</p>
            )}
            {jobLog ? (
              <pre className="mt-2 max-h-32 overflow-auto rounded-md border border-border/30 bg-background/50 p-2 font-mono text-[9px] leading-relaxed text-muted-foreground">
                {jobLog.split('\n').slice(-14).join('\n')}
              </pre>
            ) : null}
          </div>
        </div>
      </section>

      <section className="glass-card rounded-2xl p-4">
        <div className="flex items-center gap-2.5">
          <Server className="size-4 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-semibold">Runtime</h2>
        </div>
        <dl className="mt-3 grid gap-2 text-2xs sm:grid-cols-2 lg:grid-cols-3">
          <ServerRow label="Data directory" value={settings?.environment.dataDir || '—'} />
          <ServerRow label="Public URL" value={settings?.environment.publicUrl || 'inferred'} />
          <ServerRow label="Max upload" value={settings ? formatBytes(settings.environment.maxUploadBytes) : '—'} />
          <ServerRow label="Public uploads" value={settings?.environment.publicUploads ? 'enabled' : 'off'} />
          <ServerRow label="Secure cookies" value={settings?.environment.secureCookies ? 'yes' : 'no'} />
          <ServerRow label="Restart command" value={settings?.environment.restartCommandConfigured ? 'configured' : 'not set'} />
          <ServerRow label="Git token" value={settings?.environment.githubTokenConfigured ? 'configured' : 'ambient credentials'} />
        </dl>
      </section>

      <Modal open={Boolean(caddyLog)} onClose={() => setCaddyLog(null)} title="Caddy log" description="The last 300 lines." className="max-w-3xl">
        <pre className="max-h-[60vh] overflow-auto rounded-lg border border-border/40 bg-background/60 p-3 font-mono text-[10px] leading-relaxed text-muted-foreground">
          {caddyLog}
        </pre>
      </Modal>

      <ConfirmDialog
        open={confirmUpdate}
        title="Update Nimbus now?"
        description="A backup is created, then the checkout is pulled, dependencies installed, the frontend rebuilt, and the server restarted. Expect a short interruption."
        confirmLabel="Update & restart"
        busy={busy === 'update'}
        onClose={() => setConfirmUpdate(false)}
        onConfirm={applyUpdate}
      />
    </div>
  );
}

function ServerRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-2">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all text-right text-foreground/85">{value}</dd>
    </div>
  );
}

// ---- Logs ----------------------------------------------------------------

interface LogEntry {
  id: string;
  at: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  message: string;
  meta: Record<string, unknown>;
}

function LogsTab() {
  const { notify } = useToast();
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [level, setLevel] = useState('');
  const [q, setQ] = useState('');
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  async function load() {
    try {
      const result = await api.get<{ entries: LogEntry[] }>('/api/admin/logs?limit=500');
      setEntries(result.entries);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    const source = new EventSource('/api/admin/logs/stream');
    source.onmessage = (event) => {
      if (pausedRef.current) return;
      try {
        const entry = JSON.parse(event.data) as LogEntry;
        setEntries((current) => [entry, ...current].slice(0, 800));
      } catch {
        // Ignore malformed stream events.
      }
    };
    source.onerror = () => {
      // EventSource reconnects automatically.
    };
    return () => source.close();
  }, []);

  const thresholds = { debug: 10, info: 20, warn: 30, error: 40 };
  const filtered = entries
    .filter((entry) => !level || thresholds[entry.level] >= thresholds[level as keyof typeof thresholds])
    .filter(
      (entry) =>
        !q ||
        `${entry.message} ${entry.scope} ${JSON.stringify(entry.meta)}`
          .toLowerCase()
          .includes(q.toLowerCase()),
    );

  async function clearMemory() {
    try {
      await api.delete('/api/admin/logs/memory');
      setEntries([]);
      notify({ title: 'In-memory log buffer cleared' });
    } catch (caught) {
      notify({ title: 'Could not clear logs', description: message(caught), tone: 'error' });
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-40 flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input value={q} onChange={(event) => setQ(event.target.value)} placeholder="Filter logs…" className="h-8 pl-8 text-xs" aria-label="Filter logs" />
        </div>
        <Select value={level} onChange={(event) => setLevel(event.target.value)} className="h-8 w-auto text-xs" aria-label="Log level">
          <option value="">All levels</option>
          <option value="debug">Debug+</option>
          <option value="info">Info+</option>
          <option value="warn">Warnings+</option>
          <option value="error">Errors</option>
        </Select>
        <Button variant={paused ? 'secondary' : 'outline'} size="sm" onClick={() => setPaused((value) => !value)}>
          {paused ? <Play className="size-3.5" aria-hidden="true" /> : <Pause className="size-3.5" aria-hidden="true" />}
          {paused ? 'Resume' : 'Pause'}
        </Button>
        <Button variant="ghost" size="sm" onClick={clearMemory}>
          Clear memory
        </Button>
        <a
          href={`/api/admin/logs/download?date=${new Date().toISOString().slice(0, 10)}`}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-input px-2.5 text-xs font-medium text-muted-foreground hover:bg-input/50 hover:text-foreground"
        >
          <Download className="size-3.5" aria-hidden="true" />
          Today
        </a>
      </div>

      <div className="glass-card overflow-hidden rounded-2xl">
        <div className="flex items-center justify-between gap-2 border-b border-border/40 bg-background/30 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-destructive/70" />
            <span className="size-2 rounded-full bg-warning/60" />
            <span className="size-2 rounded-full bg-success/60" />
            <span className="ml-2 font-mono text-[10px] text-muted-foreground">nimbus · live</span>
          </div>
          <div className="flex items-center gap-2">
            {!paused ? <span className="flex items-center gap-1 text-2xs text-success"><span className="size-1.5 animate-pulse rounded-full bg-success" />live</span> : <span className="text-2xs text-warning">paused</span>}
            <span className="text-2xs text-muted-foreground">{filtered.length}</span>
          </div>
        </div>
        {loading ? (
          <div className="flex items-center gap-2 p-6 text-xs text-muted-foreground"><Spinner /> Loading logs…</div>
        ) : filtered.length ? (
          <div className="max-h-[60vh] overflow-auto font-mono text-[10px]">
            {filtered.map((entry) => (
              <div key={entry.id} className="flex gap-2 border-b border-border/20 px-3 py-1.5 hover:bg-secondary/20">
                <span className="hidden shrink-0 text-muted-foreground/60 sm:block">{entry.at.slice(11, 19)}</span>
                <span className={cn('w-10 shrink-0 font-bold', levelClass(entry.level))}>{entry.level}</span>
                <span className="w-16 shrink-0 truncate text-primary/80">[{entry.scope}]</span>
                <div className="min-w-0 flex-1">
                  <span className="break-words text-foreground/85">{entry.message}</span>
                  {Object.keys(entry.meta || {}).length ? (
                    <span className="ml-2 break-all text-muted-foreground/70">{JSON.stringify(entry.meta)}</span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="p-6 text-center text-xs text-muted-foreground">No matching log entries.</p>
        )}
      </div>
      <p className="text-2xs text-muted-foreground">JSONL history is written to the instance log directory. The in-memory view holds 1,500 recent entries.</p>
    </div>
  );
}

function levelClass(level: string) {
  return level === 'error'
    ? 'text-destructive'
    : level === 'warn'
      ? 'text-warning'
      : level === 'debug'
        ? 'text-muted-foreground'
        : 'text-primary';
}

// ---- Site settings -------------------------------------------------------

function SiteSettingsTab({
  onSettingsChanged,
  onDataChanged,
}: {
  onSettingsChanged: () => Promise<void>;
  onDataChanged: () => void;
}) {
  const { notify } = useToast();
  const [data, setData] = useState<AdminSettings | null>(null);
  const [form, setForm] = useState({
    siteName: '',
    siteUrl: '',
    maxUsers: '100',
    defaultQuotaMb: '10240',
    defaultUploadMb: '100',
    defaultFileLimit: '500',
    backupsEnabled: true,
    backupsInterval: '24',
    backupsRetention: '7',
    updatesEnabled: false,
    autoUpdate: false,
    updateBranch: 'main',
    updateRemote: 'origin',
    chunkSizeMb: '4',
    blockedFileTypes: '',
    publicUploads: false,
    publicUploadMb: '100',
    publicQuotaMb: '10240',
    publicFileLimit: '500',
    folderPublicUploads: true,
    folderUploadMb: '0',
    folderUploadFiles: '0',
    folderUploadDays: '0',
    invitesEnabled: true,
    previewPages: true,
    lockdown: false,
    snowfall: false,
    snowfallIntensity: 100,
    dune: false,
    duneIntensity: 100,
    fireworks: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api
      .get<AdminSettings>('/api/admin/settings')
      .then((result) => {
        setData(result);
        const s = result.settings;
        setForm({
          siteName: s.site_name || 'Nimbus',
          siteUrl: s.site_url || '',
          maxUsers: s.max_users || '100',
          defaultQuotaMb: String(Math.round(Number(s.default_quota_bytes || 0) / 1024 / 1024)),
          defaultUploadMb: String(Math.round(Number(s.default_max_upload_bytes || 0) / 1024 / 1024)),
          defaultFileLimit: s.default_file_limit || '500',
          backupsEnabled: s.backups_enabled === '1',
          backupsInterval: s.backups_interval_hours || '24',
          backupsRetention: s.backups_retention || '7',
          updatesEnabled: s.updates_enabled === '1',
          autoUpdate: s.auto_update === '1',
          updateBranch: s.update_branch || 'main',
          updateRemote: s.update_remote || 'origin',
          chunkSizeMb: String(Math.max(1, Math.round(Number(s.chunk_size_bytes || 4194304) / 1024 / 1024))),
          blockedFileTypes: s.blocked_file_types || '',
          publicUploads: s.public_uploads === '1',
          publicUploadMb: String(Math.round(Number(s.public_max_upload_bytes || result.environment.maxUploadBytes || 0) / 1024 / 1024)),
          publicQuotaMb: String(Math.round(Number(s.public_quota_bytes || result.environment.storageQuotaBytes || 0) / 1024 / 1024)),
          publicFileLimit: s.public_file_limit || '500',
          folderPublicUploads: s.folder_public_uploads !== '0',
          folderUploadMb: String(Math.round(Number(s.folder_public_upload_max_bytes || 0) / 1024 / 1024)),
          folderUploadFiles: s.folder_public_upload_max_files || '0',
          folderUploadDays: s.folder_public_upload_max_days || '0',
          invitesEnabled: s.invites_enabled !== '0',
          previewPages: s.preview_pages !== '0',
          lockdown: s.lockdown === '1',
          snowfall: s.snowfall === '1',
          snowfallIntensity: Number(s.snowfall_intensity ?? 100),
          dune: s.dune === '1',
          duneIntensity: Number(s.dune_intensity ?? 100),
          fireworks: s.fireworks === '1',
        });
      })
      .catch((caught) => setError(message(caught)));
  }, []);

  function set<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.patch('/api/admin/settings', {
        site_name: form.siteName,
        site_url: form.siteUrl,
        max_users: Number(form.maxUsers) || 0,
        default_quota_bytes: Math.round(Number(form.defaultQuotaMb) * 1024 * 1024),
        default_max_upload_bytes: Math.round(Number(form.defaultUploadMb) * 1024 * 1024),
        default_file_limit: Number(form.defaultFileLimit) || 0,
        backups_enabled: form.backupsEnabled,
        backups_interval_hours: Number(form.backupsInterval) || 24,
        backups_retention: Number(form.backupsRetention) || 7,
        updates_enabled: form.updatesEnabled,
        auto_update: form.autoUpdate,
        update_branch: form.updateBranch,
        update_remote: form.updateRemote,
        chunk_size_bytes: Math.round(Number(form.chunkSizeMb) * 1024 * 1024),
        blocked_file_types: form.blockedFileTypes,
        public_uploads: form.publicUploads,
        public_max_upload_bytes: Math.round(Number(form.publicUploadMb) * 1024 * 1024),
        public_quota_bytes: Math.round(Number(form.publicQuotaMb) * 1024 * 1024),
        public_file_limit: Number(form.publicFileLimit) || 0,
        folder_public_uploads: form.folderPublicUploads,
        folder_public_upload_max_bytes: Math.round(Number(form.folderUploadMb) * 1024 * 1024),
        folder_public_upload_max_files: Number(form.folderUploadFiles) || 0,
        folder_public_upload_max_days: Number(form.folderUploadDays) || 0,
        invites_enabled: form.invitesEnabled,
        preview_pages: form.previewPages,
        lockdown: form.lockdown,
        snowfall: form.snowfall,
        snowfall_intensity: form.snowfallIntensity,
        dune: form.dune,
        dune_intensity: form.duneIntensity,
        fireworks: form.fireworks,
      });
      await onSettingsChanged();
      onDataChanged();
      notify({ title: 'Site settings saved' });
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(false);
    }
  }

  if (!data) return <SpinnerBlock label="Loading site settings…" />;

  return (
    <form onSubmit={save} className="space-y-4">
      <section className="glass-card rounded-2xl">
        <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
          <Globe2 className="size-4 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold">Instance</h2>
            <p className="text-2xs text-muted-foreground">Name, canonical origin, and account ceiling.</p>
          </div>
        </div>
        <div className="grid gap-3 p-4 sm:grid-cols-2">
          <Field label="Site name" id="site-name">
            <Input id="site-name" value={form.siteName} onChange={(event) => set('siteName', event.target.value)} required />
          </Field>
          <Field label="Site URL" id="site-url" hint="used for links and passkeys">
            <Input id="site-url" type="url" value={form.siteUrl} onChange={(event) => set('siteUrl', event.target.value)} placeholder="https://share.example.com" />
          </Field>
          <Field label="Max users" id="max-users" hint="0 = unlimited">
            <Input id="max-users" type="number" min={0} value={form.maxUsers} onChange={(event) => set('maxUsers', event.target.value)} />
          </Field>
          <Field label="Default file limit" id="default-files" hint="0 = unlimited">
            <Input id="default-files" type="number" min={0} value={form.defaultFileLimit} onChange={(event) => set('defaultFileLimit', event.target.value)} />
          </Field>
          <Field label="Default quota (MB)" id="default-quota" hint="0 = unlimited">
            <Input id="default-quota" type="number" min={0} value={form.defaultQuotaMb} onChange={(event) => set('defaultQuotaMb', event.target.value)} />
          </Field>
          <Field label="Default max upload (MB)" id="default-upload" hint="0 = server limit">
            <Input id="default-upload" type="number" min={0} value={form.defaultUploadMb} onChange={(event) => set('defaultUploadMb', event.target.value)} />
          </Field>
          <Field label="Chunk size (MB)" id="chunk-size" hint="1–64 MB">
            <Input id="chunk-size" type="number" min={1} max={64} value={form.chunkSizeMb} onChange={(event) => set('chunkSizeMb', event.target.value)} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Blocked file types" id="blocked-types" hint="comma-separated extensions or MIME types">
              <Input id="blocked-types" value={form.blockedFileTypes} onChange={(event) => set('blockedFileTypes', event.target.value)} placeholder="exe, bat, sh, application/x-msdownload" />
            </Field>
            <p className="mt-1 text-[10px] text-muted-foreground">Extensions match case-insensitively; MIME entries can use exact values or prefixes such as image/*. Existing files are unaffected.</p>
          </div>
        </div>
      </section>

      <section className="glass-card rounded-2xl p-4">
        <label className="flex items-center gap-3">
          <Snowflake className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold">Snowfall <Badge variant="outline">Experimental</Badge></span>
            <span className="mt-1 block text-2xs text-muted-foreground">Show falling snow and a snowman clearing the bottom of every page for everyone. Visitors who prefer reduced motion see a still scene.</span>
          </span>
          <Switch checked={form.snowfall} onCheckedChange={(value) => set('snowfall', value)} label="Site-wide snowfall" />
        </label>
        {form.snowfall && (
          <div className="mt-4 border-t border-border/40 pt-3">
            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="snow-intensity" className="font-medium">Snowfall intensity</label>
              <output htmlFor="snow-intensity" className="tabular-nums text-primary">{form.snowfallIntensity}%</output>
              <button type="button" className="ml-auto text-muted-foreground hover:text-foreground disabled:opacity-50"
                disabled={form.snowfallIntensity === 100} onClick={() => set('snowfallIntensity', 100)}>Reset to 100%</button>
            </div>
            <input id="snow-intensity" type="range" min={5} max={800} step={5}
              className="mt-2 w-full cursor-pointer accent-primary" value={form.snowfallIntensity}
              aria-valuetext={form.snowfallIntensity + '%'} onChange={(event) => set('snowfallIntensity', event.target.valueAsNumber)} />
            <div className="flex justify-between text-2xs text-muted-foreground"><span>Subtle</span><span>Blizzard</span></div>
          </div>
        )}
      </section>

      <section className="glass-card rounded-2xl p-4">
        <label className="flex items-center gap-3">
          <Sparkles className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold">Fireworks <Badge variant="outline">Experimental</Badge></span>
            <span className="mt-1 block text-2xs text-muted-foreground">Set off fireworks over every page for everyone. Visitors who prefer reduced motion see a still scene.</span>
          </span>
          <Switch checked={form.fireworks} onCheckedChange={(value) => set('fireworks', value)} label="Site-wide fireworks" />
        </label>
      </section>

      <section className="glass-card rounded-2xl p-4">
        <label className="flex items-center gap-3">
          <Wind className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="flex-1">
            <span className="flex items-center gap-2 text-sm font-semibold">Dune <Badge variant="outline">Experimental</Badge></span>
            <span className="mt-1 block text-2xs text-muted-foreground">Bring Arrakis to every page: twin moons, blowing sand, shifting dunes, and Shai-Hulud rising from the desert. Visitors who prefer reduced motion see a still desert scene.</span>
          </span>
          <Switch checked={form.dune} onCheckedChange={(value) => set('dune', value)} label="Site-wide Dune theme" />
        </label>
        {form.dune && (
          <div className="mt-4 border-t border-border/40 pt-3">
            <div className="flex items-center gap-2 text-xs">
              <label htmlFor="dune-intensity" className="font-medium">Sandstorm intensity</label>
              <output htmlFor="dune-intensity" className="tabular-nums text-primary">{form.duneIntensity}%</output>
              <button type="button" className="ml-auto text-muted-foreground hover:text-foreground disabled:opacity-50"
                disabled={form.duneIntensity === 100} onClick={() => set('duneIntensity', 100)}>Reset to 100%</button>
            </div>
            <input id="dune-intensity" type="range" min={5} max={800} step={5}
              className="mt-2 w-full cursor-pointer accent-primary" value={form.duneIntensity}
              aria-valuetext={form.duneIntensity + '%'} onChange={(event) => set('duneIntensity', event.target.valueAsNumber)} />
            <div className="flex justify-between text-2xs text-muted-foreground"><span>Calm</span><span>Haboob</span></div>
          </div>
        )}
      </section>

      <section className={cn('glass-card rounded-2xl', form.lockdown && 'border-destructive/40')}>
        <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
          <ShieldCheck className="size-4 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold">Access, invites & public uploads</h2>
            <p className="text-2xs text-muted-foreground">Registration and anonymous upload controls.</p>
          </div>
        </div>
        <div className="space-y-3 p-4">
          <label className="flex items-center justify-between gap-3">
            <span>
              <span className="block text-xs font-medium">Use embedded file preview pages</span>
              <span className="mt-0.5 block text-2xs text-muted-foreground">Share links open a Nimbus preview; turn off to always serve the raw file.</span>
            </span>
            <Switch checked={form.previewPages} onCheckedChange={(value) => set('previewPages', value)} label="Embedded preview pages" />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium">Allow invite-based self registration</span>
            <Switch checked={form.invitesEnabled} onCheckedChange={(value) => set('invitesEnabled', value)} label="Enable invites" />
          </label>
          <label className="flex items-center justify-between gap-3">
            <span>
              <span className="block text-xs font-medium">Allow public uploads without an account</span>
              <span className="mt-0.5 block text-2xs text-muted-foreground">Uploads are stored under the owner account and use the limits below.</span>
            </span>
            <Switch checked={form.publicUploads} onCheckedChange={(value) => set('publicUploads', value)} label="Public uploads" />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Public max upload (MB)" id="public-upload">
              <Input id="public-upload" type="number" min={1} value={form.publicUploadMb} onChange={(event) => set('publicUploadMb', event.target.value)} />
            </Field>
            <Field label="Public quota (MB)" id="public-quota">
              <Input id="public-quota" type="number" min={0} value={form.publicQuotaMb} onChange={(event) => set('publicQuotaMb', event.target.value)} />
            </Field>
            <Field label="Public file limit" id="public-files" hint="0 = unlimited">
              <Input id="public-files" type="number" min={0} value={form.publicFileLimit} onChange={(event) => set('publicFileLimit', event.target.value)} />
            </Field>
          </div>
          <div className="rounded-xl border border-border/40 bg-input/15 p-3">
            <label className="flex items-start justify-between gap-3">
              <span>
                <span className="block text-xs font-medium">Allow public upload folders</span>
                <span className="mt-0.5 block text-2xs leading-relaxed text-muted-foreground">
                  Members can create capability links that let anyone drop files into one folder.
                  Uploads count against the folder owner's quota.
                </span>
              </span>
              <Switch
                checked={form.folderPublicUploads}
                onCheckedChange={(value) => set('folderPublicUploads', value)}
                label="Public folder uploads"
              />
            </label>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label="Max file size (MB)" id="folder-upload-mb" hint="0 = member limit">
                <Input id="folder-upload-mb" type="number" min={0} value={form.folderUploadMb} onChange={(event) => set('folderUploadMb', event.target.value)} />
              </Field>
              <Field label="Max files per folder" id="folder-upload-files" hint="0 = unlimited">
                <Input id="folder-upload-files" type="number" min={0} value={form.folderUploadFiles} onChange={(event) => set('folderUploadFiles', event.target.value)} />
              </Field>
              <Field label="Max link lifetime (days)" id="folder-upload-days" hint="0 = unlimited">
                <Input id="folder-upload-days" type="number" min={0} value={form.folderUploadDays} onChange={(event) => set('folderUploadDays', event.target.value)} />
              </Field>
            </div>
          </div>

          <div className={cn('rounded-xl border p-3', form.lockdown ? 'border-destructive/40 bg-destructive/10' : 'border-warning/25 bg-warning/[0.06]')}>
            <label className="flex items-start justify-between gap-3">
              <span>
                <span className="flex items-center gap-1.5 text-xs font-semibold">
                  <ShieldOff className={cn('size-3.5', form.lockdown ? 'text-destructive' : 'text-warning')} aria-hidden="true" />
                  Lockdown mode
                </span>
                <span className="mt-1 block text-2xs leading-relaxed text-muted-foreground">
                  Blocks non-admin sign-in and API access, disables public uploads and registration, and stops public file links. Admin access stays available.
                </span>
              </span>
              <Switch
                checked={form.lockdown}
                onCheckedChange={(value) => {
                  set('lockdown', value);
                  if (value) {
                    set('publicUploads', false);
                    set('folderPublicUploads', false);
                  }
                }}
                label="Lockdown mode"
              />
            </label>
            {form.lockdown ? <p className="mt-2 text-2xs font-semibold text-destructive">Lockdown is staged. Save settings to activate it.</p> : null}
          </div>
        </div>
      </section>

      {error ? <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p> : null}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border/40 bg-card/40 px-4 py-3">
        <p className="text-2xs text-muted-foreground">
          Version {data.version} · data at <code className="font-mono text-foreground/80">{data.environment.dataDir}</code>
        </p>
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Save className="size-3.5" aria-hidden="true" />}
          Save settings
        </Button>
      </div>
    </form>
  );
}

function Field({
  label,
  id,
  hint,
  optional,
  children,
}: {
  label: string;
  id: string;
  hint?: string;
  optional?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <Label htmlFor={id} hint={optional ? 'Optional' : hint}>
        {label}
      </Label>
      {children}
    </div>
  );
}

function message(caught: unknown) {
  return caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : 'Try again';
}
