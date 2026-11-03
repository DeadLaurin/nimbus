import { useState } from 'react';
import {
  Braces,
  Check,
  CloudUpload,
  Download,
  ExternalLink,
  KeyRound,
  Layers,
  LoaderCircle,
  Plus,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
  UploadCloud,
  Zap,
} from 'lucide-react';
import { chunkSnippet, curlSnippet, sharexConfig } from '../lib/api';
import type { ApiToken } from '../lib/types';
import { downloadJson, formatBytes, formatDate, timeAgo } from '../lib/utils';
import { Badge, Button, CopyButton, Input, Label } from '../components/ui';

const endpoints = [
  { method: 'POST', path: '/api/upload', note: 'Multipart file upload (ShareX compatible)' },
  { method: 'POST', path: '/api/upload/partial', note: 'Sequential chunked upload with continuation tokens' },
  { method: 'POST', path: '/api/shorten', note: 'Create a short link from any URL' },
  { method: 'GET', path: '/api/stats', note: 'Files, views, storage, and seven-day history' },
];

const uploadHeaders = [
  ['Authorization', 'API token or session cookie'],
  ['x-zipline-deletes-at', 'Relative time (1h, 7d) or date=ISO date'],
  ['x-zipline-max-views', 'Delete after N views'],
  ['x-zipline-password', 'Require a password to open the file'],
  ['x-zipline-folder', 'Destination folder ID'],
  ['x-zipline-format', 'random, date, uuid, name, gfycat'],
  ['x-zipline-original-name', 'Keep the original download name'],
  ['x-zipline-no-json', 'Return newline-separated URLs'],
];

type SnippetTab = 'sharex' | 'curl' | 'chunk';

export function ApiPage({
  baseUrl,
  tokens,
  loading,
  maxUploadBytes,
  chunkSize,
  onCreateToken,
  onDeleteToken,
  embedded = false,
}: {
  baseUrl: string;
  tokens: ApiToken[];
  loading: boolean;
  maxUploadBytes: number;
  chunkSize: number;
  onCreateToken: (name: string) => Promise<ApiToken>;
  onDeleteToken: (token: ApiToken) => void;
  embedded?: boolean;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [freshToken, setFreshToken] = useState<ApiToken | null>(null);
  const [tab, setTab] = useState<SnippetTab>('sharex');

  const activeToken = freshToken?.secret || 'nmb_your_api_token';
  const snippets = {
    sharex: JSON.stringify(sharexConfig(baseUrl, activeToken), null, 2),
    curl: curlSnippet(baseUrl, activeToken),
    chunk: chunkSnippet(baseUrl, activeToken),
  };
  const snippet = snippets[tab];

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const token = await onCreateToken(name.trim());
      setFreshToken(token);
      setName('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create token');
    } finally {
      setBusy(false);
    }
  }

  function downloadSharex() {
    if (!freshToken?.secret) return;
    downloadJson('nimbus-sharex.sxcu', sharexConfig(baseUrl, freshToken.secret));
  }

  return (
    <div className={embedded ? 'space-y-4' : 'mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6'}>
      <div className="mb-5 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="size-1.5 rounded-full bg-primary" />
            <span className="eyebrow">Developer tools</span>
          </div>
          <h1 className="mt-2 text-xl font-bold tracking-tight sm:text-2xl">API & clients</h1>
          <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted-foreground sm:text-sm">
            Connect ShareX, Flameshot, a script, or anything that speaks HTTP. The upload surface is
            compatible with Zipline headers and response shapes.
          </p>
        </div>
        <Badge variant="success">
          <ShieldCheck className="size-3" aria-hidden="true" />
          Token auth
        </Badge>
      </div>

      <section className="glass-card relative overflow-hidden rounded-2xl">
        <div className="grid gap-0 lg:grid-cols-[minmax(0,1fr)_330px]">
          <div className="p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="grid size-9 place-items-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
                  <Terminal className="size-4" aria-hidden="true" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold">Connect a client</h2>
                  <p className="text-2xs text-muted-foreground">Copy, paste, upload.</p>
                </div>
              </div>
              <div className="flex items-center gap-0.5 rounded-lg border border-border/40 bg-input/30 p-0.5">
                {(
                  [
                    ['sharex', 'ShareX'],
                    ['curl', 'cURL'],
                    ['chunk', 'Chunked'],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setTab(value)}
                    className={`h-7 rounded-md px-2.5 text-xs font-medium transition-colors ${
                      tab === value
                        ? 'bg-primary/15 text-primary'
                        : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="relative mt-3 overflow-hidden rounded-xl border border-border/40 bg-[#0b0b0e]">
              <div className="flex items-center justify-between border-b border-border/30 bg-white/[0.02] px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-destructive/70" />
                  <span className="size-2 rounded-full bg-warning/60" />
                  <span className="size-2 rounded-full bg-success/60" />
                  <span className="ml-2 font-mono text-[10px] text-muted-foreground">
                    {tab === 'sharex' ? 'nimbus-sharex.sxcu' : 'terminal'}
                  </span>
                </div>
                <CopyButton
                  value={snippet}
                  label="Copy snippet"
                  className="text-muted-foreground hover:bg-white/5 hover:text-foreground"
                />
              </div>
              <pre className="max-h-[300px] overflow-auto p-4 font-mono text-[10px] leading-relaxed text-foreground/75 sm:text-[11px]">
                <code>{snippet}</code>
              </pre>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={downloadSharex}
                disabled={!freshToken?.secret}
                title={freshToken?.secret ? 'Download .sxcu with this token' : 'Create a token first'}
              >
                <Download className="size-3.5" aria-hidden="true" />
                Download .sxcu
              </Button>
              <span className="text-2xs text-muted-foreground">
                {freshToken?.secret
                  ? 'The downloaded config includes your new token.'
                  : 'Create a token to download a ready-to-import config.'}
              </span>
            </div>
          </div>

          <div className="border-t border-border/40 bg-background/20 p-4 sm:p-5 lg:border-l lg:border-t-0">
            <span className="eyebrow">Server</span>
            <div className="mt-2 flex items-start gap-2 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
              <Server className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <code className="min-w-0 break-all font-mono text-[10px] leading-relaxed text-muted-foreground">
                {baseUrl}
              </code>
              <CopyButton value={baseUrl} label="Copy server URL" className="ml-auto shrink-0" />
            </div>

            <div className="mt-4 grid grid-cols-2 gap-2">
              <MiniSpec icon={UploadCloud} label="Max upload" value={formatBytes(maxUploadBytes)} />
              <MiniSpec icon={Layers} label="Chunk size" value={formatBytes(chunkSize)} />
              <MiniSpec icon={Braces} label="Response" value="JSON" />
              <MiniSpec icon={Zap} label="Auth" value="Bearer" />
            </div>

            <div className="mt-4 rounded-lg border border-primary/15 bg-primary/[0.06] p-3">
              <p className="flex items-center gap-1.5 text-2xs font-bold uppercase tracking-wider text-primary">
                <CloudUpload className="size-3" aria-hidden="true" />
                Compatible drop-in
              </p>
              <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
                Use Zipline upload headers, `/api/upload`, `/api/upload/partial`, and
                `/api/shorten`. Add `x-zipline-no-json` for plain text URLs.
              </p>
            </div>
          </div>
        </div>
      </section>

      <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
        <section className="glass-card rounded-2xl">
          <div className="flex items-center justify-between gap-3 border-b border-border/40 px-4 py-3.5">
            <div className="flex items-center gap-2.5">
              <KeyRound className="size-4 text-primary" aria-hidden="true" />
              <div>
                <h2 className="text-sm font-semibold">API tokens</h2>
                <p className="text-2xs text-muted-foreground">Shown once, stored hashed.</p>
              </div>
            </div>
            <Badge variant="outline">{tokens.length}</Badge>
          </div>

          <div className="p-4">
            {freshToken?.secret ? (
              <div className="mb-3 rounded-xl border border-primary/25 bg-primary/[0.07] p-3">
                <div className="flex items-center gap-1.5 text-2xs font-bold uppercase tracking-wider text-primary">
                  <ShieldCheck className="size-3" aria-hidden="true" />
                  Copy this token now
                </div>
                <div className="mt-2 flex items-center gap-2 rounded-lg border border-border/40 bg-background/60 px-2.5 py-2">
                  <code className="min-w-0 flex-1 break-all font-mono text-[10px] text-foreground/80">
                    {freshToken.secret}
                  </code>
                  <CopyButton value={freshToken.secret} label="Copy token" />
                </div>
                <div className="mt-2 flex items-center justify-between gap-2">
                  <p className="text-2xs text-muted-foreground">
                    This secret will not be shown again after you leave this page.
                  </p>
                  <Button variant="outline" size="sm" onClick={downloadSharex}>
                    <Download className="size-3.5" aria-hidden="true" />
                    .sxcu
                  </Button>
                </div>
              </div>
            ) : null}

            <form onSubmit={create} className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1">
                <Label htmlFor="token-name">New token</Label>
                <Input
                  id="token-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="ShareX on my desktop"
                  className="h-8 text-xs"
                  required
                />
              </div>
              <Button type="submit" size="sm" disabled={busy || !name.trim()}>
                {busy ? (
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Plus className="size-3.5" aria-hidden="true" />
                )}
                Create
              </Button>
            </form>
            {error ? <p className="mt-2 text-2xs text-destructive">{error}</p> : null}

            <div className="mt-3 space-y-1.5">
              {loading ? (
                <div className="flex items-center gap-2 rounded-lg border border-border/40 px-3 py-2.5 text-xs text-muted-foreground">
                  <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  Loading tokens…
                </div>
              ) : tokens.length ? (
                tokens.map((token) => (
                  <div
                    key={token.id}
                    className="flex items-center gap-2 rounded-lg border border-border/40 bg-input/15 px-2.5 py-2"
                  >
                    <div className="grid size-7 shrink-0 place-items-center rounded-md bg-secondary/70 text-muted-foreground">
                      <KeyRound className="size-3.5" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium">{token.name}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-2xs text-muted-foreground">
                        <span className="font-mono">{token.prefix}…</span>
                        <span className="text-muted-foreground/50">·</span>
                        <span>{token.lastUsedAt ? `Used ${timeAgo(token.lastUsedAt)}` : 'Never used'}</span>
                        <span className="hidden text-muted-foreground/50 xs:inline">·</span>
                        <span className="hidden xs:inline">Created {formatDate(token.createdAt)}</span>
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="iconSm"
                      className="hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => onDeleteToken(token)}
                      aria-label={`Delete token ${token.name}`}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                ))
              ) : (
                <div className="rounded-lg border border-dashed border-border/50 px-3 py-4 text-center">
                  <p className="text-xs text-muted-foreground">No tokens yet.</p>
                  <p className="mt-0.5 text-2xs text-muted-foreground/70">
                    Create one above to connect a client.
                  </p>
                </div>
              )}
            </div>
          </div>
        </section>

        <section className="glass-card rounded-2xl">
          <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
            <Braces className="size-4 text-primary" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold">Endpoints</h2>
              <p className="text-2xs text-muted-foreground">A small, predictable surface.</p>
            </div>
          </div>
          <div className="divide-y divide-border/30">
            {endpoints.map((endpoint) => (
              <div key={endpoint.path} className="flex items-start gap-2.5 px-4 py-3">
                <span className="mt-0.5 rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[9px] font-bold text-primary">
                  {endpoint.method}
                </span>
                <div className="min-w-0">
                  <p className="break-all font-mono text-2xs text-foreground/85">{endpoint.path}</p>
                  <p className="mt-0.5 text-2xs leading-relaxed text-muted-foreground">{endpoint.note}</p>
                </div>
              </div>
            ))}
          </div>
          <div className="border-t border-border/40 p-4">
            <a
              href="https://zipline.diced.sh/docs/api/chunked-uploads"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-2xs font-medium text-primary hover:underline"
            >
              Chunked upload reference
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          </div>
        </section>
      </div>

      <section className="glass-card mt-4 overflow-hidden rounded-2xl">
        <div className="flex items-center gap-2.5 border-b border-border/40 px-4 py-3.5">
          <UploadCloud className="size-4 text-primary" aria-hidden="true" />
          <div>
            <h2 className="text-sm font-semibold">Upload headers</h2>
            <p className="text-2xs text-muted-foreground">Zipline-compatible options, applied per request.</p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left">
            <thead>
              <tr className="border-b border-border/30 text-2xs uppercase tracking-wider text-muted-foreground">
                <th className="px-4 py-2.5 font-bold">Header</th>
                <th className="px-4 py-2.5 font-bold">What it does</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/20">
              {uploadHeaders.map(([header, description]) => (
                <tr key={header} className="text-xs">
                  <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[10px] text-primary/90">
                    {header}
                  </td>
                  <td className="px-4 py-2.5 text-muted-foreground">{description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="mt-4 flex items-start gap-2 rounded-xl border border-border/40 bg-card/40 px-4 py-3">
        <Check className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
        <p className="text-2xs leading-relaxed text-muted-foreground">
          Prefer a ready-made app? Download the ShareX config above, double-click it to import, and
          pick Nimbus as your destination. Screenshot uploads will land in this library.
        </p>
      </div>
    </div>
  );
}

function MiniSpec({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Server;
  label: string;
  value: string;
}) {
  return (
    <div className="rounded-lg border border-border/40 bg-input/20 px-2.5 py-2">
      <Icon className="size-3.5 text-muted-foreground" aria-hidden="true" />
      <p className="mt-1.5 text-2xs text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-xs font-medium">{value}</p>
    </div>
  );
}
