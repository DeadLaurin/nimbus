import { useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Flag,
  Link2,
  LoaderCircle,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { UserReport } from '../lib/types';
import { formatDate } from '../lib/utils';
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Label,
  Select,
  SpinnerBlock,
  Textarea,
  useToast,
} from '../components/ui';

const reasons = [
  { value: 'abuse', label: 'Abuse or harassment' },
  { value: 'copyright', label: 'Copyright violation' },
  { value: 'malware', label: 'Malware or phishing' },
  { value: 'privacy', label: 'Private information' },
  { value: 'spam', label: 'Spam' },
  { value: 'other', label: 'Something else' },
];

const statusTone: Record<UserReport['status'], { label: string; variant: 'warning' | 'default' | 'success' | 'secondary' }> = {
  open: { label: 'Open', variant: 'warning' },
  reviewing: { label: 'Reviewing', variant: 'default' },
  resolved: { label: 'Resolved', variant: 'success' },
  dismissed: { label: 'Dismissed', variant: 'secondary' },
};

export function ReportsPage({ embedded = false }: { embedded?: boolean }) {
  const { notify } = useToast();
  const [url, setUrl] = useState('');
  const [reason, setReason] = useState('abuse');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reports, setReports] = useState<UserReport[]>([]);
  const [loading, setLoading] = useState(true);

  async function loadReports() {
    try {
      const result = await api.get<{ reports: UserReport[] }>('/api/reports');
      setReports(result.reports);
    } catch {
      // The form remains usable if the history request fails.
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadReports();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      await api.post('/api/reports', { url: url.trim(), reason, details: details.trim() });
      setUrl('');
      setDetails('');
      setReason('abuse');
      await loadReports();
      notify({ title: 'Report submitted', description: 'The administrator will review it.' });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Could not submit the report');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={embedded ? 'space-y-4' : 'mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6'}>
      <div className="mb-5">
        <div className="flex items-center gap-2">
          <span className="size-1.5 rounded-full bg-warning" />
          <span className="eyebrow">Trust & safety</span>
        </div>
        <h1 className="mt-2 text-xl font-bold tracking-tight sm:text-2xl">Reports</h1>
        <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground sm:text-sm">
          Report a public file, short link, or URL. Reports go directly to the administrator of this
          Nimbus instance.
        </p>
      </div>

      <div className="grid gap-3 sm:gap-4 lg:grid-cols-[minmax(0,.9fr)_minmax(0,1.1fr)]">
        <section className="glass-card h-fit rounded-2xl">
          <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
            <Flag className="size-4 text-primary" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold">Report a link</h2>
              <p className="text-2xs text-muted-foreground">Paste the URL someone shared with you.</p>
            </div>
          </div>
          <form onSubmit={submit} className="space-y-3 p-4">
            <div>
              <Label htmlFor="report-url">File or link URL</Label>
              <div className="relative">
                <Link2
                  className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  id="report-url"
                  type="url"
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://your-nimbus/u/abc123.png"
                  className="pl-9"
                  required
                />
              </div>
            </div>
            <div>
              <Label htmlFor="report-reason">Reason</Label>
              <Select id="report-reason" value={reason} onChange={(event) => setReason(event.target.value)}>
                {reasons.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="report-details" hint="Optional">
                Details
              </Label>
              <Textarea
                id="report-details"
                value={details}
                onChange={(event) => setDetails(event.target.value)}
                placeholder="Anything the administrator should know."
                maxLength={2000}
                className="min-h-24"
              />
            </div>
            {error ? (
              <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </p>
            ) : null}
            <Button type="submit" className="w-full" disabled={busy || !url.trim()}>
              {busy ? (
                <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <ShieldAlert className="size-4" aria-hidden="true" />
              )}
              Submit report
            </Button>
            <p className="text-center text-2xs leading-relaxed text-muted-foreground">
              False or abusive reports may be ignored. You can track the status below.
            </p>
          </form>
        </section>

        <section>
          <div className="mb-3 flex items-end justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold tracking-tight">Your reports</h2>
              <p className="mt-0.5 text-2xs text-muted-foreground">
                {reports.length ? `${reports.length} submitted` : 'Nothing submitted yet'}
              </p>
            </div>
          </div>
          {loading ? (
            <SpinnerBlock label="Loading reports…" />
          ) : !reports.length ? (
            <EmptyState
              icon={<Flag className="size-5" aria-hidden="true" />}
              title="No reports yet"
              description="When you report a file or link, its status will appear here."
            />
          ) : (
            <div className="space-y-2">
              {reports.map((report) => {
                const tone = statusTone[report.status];
                return (
                  <div key={report.id} className="glass-card rounded-xl p-3.5">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={tone.variant}>{tone.label}</Badge>
                          <span className="text-2xs text-muted-foreground">
                            {reasons.find((item) => item.value === report.reason)?.label || report.reason}
                          </span>
                        </div>
                        <p className="mt-2 truncate text-xs font-medium">
                          {report.target.type === 'file'
                            ? report.target.name
                            : report.target.type === 'link'
                              ? `/s/${report.target.code}`
                              : report.target.url}
                        </p>
                        {report.target.url && report.target.type !== 'url' ? (
                          <a
                            href={report.target.url}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-0.5 inline-flex items-center gap-1 truncate text-2xs text-primary hover:underline"
                          >
                            {report.target.url}
                            <ArrowUpRight className="size-3" aria-hidden="true" />
                          </a>
                        ) : null}
                        {report.details ? (
                          <p className="mt-2 line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                            {report.details}
                          </p>
                        ) : null}
                      </div>
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {formatDate(report.createdAt)}
                      </span>
                    </div>
                    {report.resolutionNote ? (
                      <div className="mt-3 flex items-start gap-2 rounded-lg border border-border/40 bg-input/20 px-2.5 py-2">
                        {report.status === 'resolved' ? (
                          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                        ) : report.status === 'dismissed' ? (
                          <XCircle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        ) : (
                          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                        )}
                        <p className="text-2xs leading-relaxed text-muted-foreground">{report.resolutionNote}</p>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
