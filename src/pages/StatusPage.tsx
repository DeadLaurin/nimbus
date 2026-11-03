import { useEffect, useState } from 'react';
import { Activity, ArrowLeft, CheckCircle2, CloudUpload, Database, HardDrive, RefreshCw, Server, ShieldCheck, XCircle } from 'lucide-react';
import type { Bootstrap } from '../lib/types';
import { api } from '../lib/api';
import { formatBytes, formatDate, timeAgo } from '../lib/utils';
import { Badge, Button, SpinnerBlock } from '../components/ui';

interface StatusInfo {
  ok: boolean;
  version: string;
  siteName: string;
  siteUrl: string;
  startedAt: string;
  uptimeSeconds: number;
  database: { ok: boolean; latencyMs: number };
  storage: { ok: boolean; freeBytes: number | null; totalBytes: number | null };
  counts: { files: number; activeUsers: number };
  caddy: { mode: string; enabled: boolean };
  lastBackupAt: string | null;
  now: string;
}

function uptime(seconds: number) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return [days ? `${days}d` : '', hours ? `${hours}h` : '', `${minutes}m`].filter(Boolean).join(' ');
}

export function StatusPage({ bootstrap, standalone = false }: { bootstrap: Bootstrap | null; standalone?: boolean }) {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);

  async function load() {
    try {
      const result = await api.get<StatusInfo>('/api/status');
      setStatus(result);
      setError('');
      setUpdatedAt(new Date().toISOString());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not reach the server');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const healthy = Boolean(status?.ok);
  const checks = status
    ? [
        { label: 'API', ok: true, detail: 'Responding', icon: Server },
        { label: 'Database', ok: status.database.ok, detail: status.database.ok ? `${status.database.latencyMs} ms` : 'Unavailable', icon: Database },
        { label: 'Storage', ok: status.storage.ok, detail: status.storage.freeBytes != null ? `${formatBytes(status.storage.freeBytes)} free` : 'Unavailable', icon: HardDrive },
        { label: 'Caddy', ok: status.caddy.enabled || status.caddy.mode === 'external', detail: status.caddy.enabled ? 'Managed' : status.caddy.mode === 'external' ? 'External proxy' : 'Not configured', icon: ShieldCheck },
      ]
    : [];

  return (
    <main className={standalone ? 'min-h-dvh bg-background px-3 py-5 sm:px-6' : 'mx-auto w-full max-w-5xl px-3 py-5 sm:px-4 sm:py-7'}>
      {standalone ? (
        <div className="mx-auto mb-8 flex max-w-5xl items-center justify-between gap-3">
          <a href="/" className="flex items-center gap-2.5 text-sm font-semibold">
            <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground"><CloudUpload className="size-5" aria-hidden="true" /></span>
            {bootstrap?.name || 'Nimbus'}
          </a>
          <Button variant="outline" size="sm" onClick={() => { window.location.href = '/'; }}>Sign in</Button>
        </div>
      ) : null}
      <div className="mx-auto max-w-5xl">
        <a href="#/home" className="mb-5 inline-flex items-center gap-1.5 text-2xs font-medium text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-3" aria-hidden="true" /> Back to Nimbus
        </a>
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Activity className="size-3.5 text-primary" aria-hidden="true" />
              <span className="eyebrow">System health</span>
            </div>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">Nimbus status</h1>
            <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground">Live health for the API, database, storage, and configured proxy.</p>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="size-3.5" aria-hidden="true" /> Refresh
          </Button>
        </div>

        {loading && !status ? (
          <div className="mt-6"><SpinnerBlock label="Checking system health…" /></div>
        ) : (
          <>
            <section className={`relative mt-6 overflow-hidden rounded-2xl border p-5 sm:p-6 ${healthy ? 'border-success/25 bg-success/[0.06]' : 'border-warning/30 bg-warning/[0.07]'}`}>
              <div className="flex items-start gap-3">
                <span className={`grid size-11 shrink-0 place-items-center rounded-xl ${healthy ? 'bg-success/10 text-success' : 'bg-warning/10 text-warning'}`}>
                  {healthy ? <CheckCircle2 className="size-6" aria-hidden="true" /> : <XCircle className="size-6" aria-hidden="true" />}
                </span>
                <div>
                  <h2 className="text-lg font-semibold tracking-tight">{healthy ? 'All systems operational' : 'Degraded service'}</h2>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {error || (status ? `Checked ${updatedAt ? timeAgo(updatedAt) : 'just now'} · Nimbus ${status.version}` : 'The server did not respond.')}
                  </p>
                </div>
              </div>
            </section>

            {status ? (
              <>
                <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {checks.map((check) => (
                    <div key={check.label} className="glass-card rounded-2xl p-4">
                      <div className="flex items-center justify-between">
                        <check.icon className="size-4 text-primary" aria-hidden="true" />
                        <Badge variant={check.ok ? 'success' : 'warning'}>{check.ok ? 'Up' : 'Down'}</Badge>
                      </div>
                      <p className="mt-3 text-xs font-semibold">{check.label}</p>
                      <p className="mt-0.5 text-2xs text-muted-foreground">{check.detail}</p>
                    </div>
                  ))}
                </div>
                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <section className="glass-card rounded-2xl p-4">
                    <h2 className="text-sm font-semibold">Instance</h2>
                    <dl className="mt-3 space-y-2 text-xs">
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Version</dt><dd className="font-medium">v{status.version}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Uptime</dt><dd className="font-medium">{uptime(status.uptimeSeconds)}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Started</dt><dd className="text-right font-medium">{formatDate(status.startedAt)}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Active users</dt><dd className="font-medium">{status.counts.activeUsers}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Files</dt><dd className="font-medium">{status.counts.files}</dd></div>
                    </dl>
                  </section>
                  <section className="glass-card rounded-2xl p-4">
                    <h2 className="text-sm font-semibold">Storage & backups</h2>
                    <dl className="mt-3 space-y-2 text-xs">
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Free space</dt><dd className="font-medium">{status.storage.freeBytes != null ? formatBytes(status.storage.freeBytes) : 'Unknown'}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Total space</dt><dd className="font-medium">{status.storage.totalBytes != null ? formatBytes(status.storage.totalBytes) : 'Unknown'}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Last backup</dt><dd className="font-medium">{status.lastBackupAt ? timeAgo(status.lastBackupAt) : 'None yet'}</dd></div>
                      <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Health check</dt><dd className="font-medium">Every 15 seconds</dd></div>
                    </dl>
                  </section>
                </div>
                <p className="mt-6 text-center text-[10px] text-muted-foreground">The status endpoint exposes no account, file, or credential data.</p>
              </>
            ) : null}
          </>
        )}
      </div>
    </main>
  );
}
