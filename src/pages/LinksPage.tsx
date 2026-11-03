import { useState, type FormEvent } from 'react';
import {
  ArrowUpRight,
  Globe2,
  Link2,
  LoaderCircle,
  MousePointerClick,
  Plus,
  Trash2,
} from 'lucide-react';
import type { ShortLink } from '../lib/types';
import { formatNumber, plural, timeAgo } from '../lib/utils';
import { Button, CopyButton, EmptyState, Input, SpinnerBlock } from '../components/ui';

export function LinksPage({
  links,
  loading,
  isAdmin,
  onCreate,
  onDelete,
}: {
  links: ShortLink[];
  loading: boolean;
  isAdmin: boolean;
  onCreate: (url: string) => Promise<void>;
  onDelete: (link: ShortLink) => void;
}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!url.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await onCreate(url.trim());
      setUrl('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not create short link');
    } finally {
      setBusy(false);
    }
  }

  const totalClicks = links.reduce((sum, link) => sum + link.clicks, 0);

  return (
    <main className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6">
      <div className="mb-5 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <span className="size-1.5 rounded-full bg-primary" />
            <span className="eyebrow">Link utility</span>
          </div>
          <h1 className="mt-2 text-xl font-bold tracking-tight sm:text-2xl">Short links</h1>
          <p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground sm:text-sm">
            Turn any URL into a compact Nimbus link. Clicks are counted on your server.
          </p>
        </div>
        <div className="flex items-center gap-2 text-2xs text-muted-foreground">
          <Globe2 className="size-3.5 text-primary" aria-hidden="true" />
          {plural(links.length, 'link')}
          <span className="text-muted-foreground/50">·</span>
          <MousePointerClick className="size-3.5" aria-hidden="true" />
          {plural(totalClicks, 'click')}
        </div>
      </div>

      <section className="glass-card relative overflow-hidden rounded-2xl p-4 sm:p-5">
        <div className="pointer-events-none absolute -right-16 -top-20 size-56 rounded-full bg-primary/[0.04] blur-2xl" aria-hidden="true" />
        <div className="relative grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] lg:items-center">
          <div>
            <div className="flex items-center gap-2">
              <div className="grid size-9 place-items-center rounded-xl border border-primary/20 bg-primary/10 text-primary">
                <Link2 className="size-4" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-sm font-semibold">Create a short link</h2>
                <p className="text-2xs text-muted-foreground">Works with any http(s) destination.</p>
              </div>
            </div>
            <p className="mt-3 max-w-md text-xs leading-relaxed text-muted-foreground">
              Share a file, a folder, or something entirely different. Links are served from your
              own domain and never leave this instance.
            </p>
          </div>

          <form onSubmit={submit} className="relative">
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Globe2
                  className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://example.com/a/very/long/link"
                  className="pl-9"
                  type="url"
                  aria-label="Destination URL"
                  required
                />
              </div>
              <Button type="submit" disabled={busy || !url.trim()} className="sm:w-auto">
                {busy ? (
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Plus className="size-4" aria-hidden="true" />
                )}
                Shorten
              </Button>
            </div>
            {error ? (
              <p className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </p>
            ) : null}
            <p className="mt-2 text-2xs text-muted-foreground">
              The destination must be publicly reachable from a browser. Short links never expire.
            </p>
          </form>
        </div>
      </section>

      <section className="mt-5">
        <div className="mb-3 flex items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">{isAdmin ? 'All links' : 'Your links'}</h2>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              {links.length ? `${plural(links.length, 'active short link')}` : 'No links yet'}
            </p>
          </div>
        </div>

        {loading ? (
          <SpinnerBlock label="Loading links…" />
        ) : !links.length ? (
          <EmptyState
            icon={<Link2 className="size-5" aria-hidden="true" />}
            title="No short links yet"
            description="Paste a long URL above and Nimbus will give you a compact link with click tracking."
          />
        ) : (
          <div className="glass-card overflow-hidden rounded-2xl">
            <div className="hidden grid-cols-[minmax(0,1.2fr)_minmax(0,1.8fr)_90px_100px_92px] gap-3 border-b border-border/40 px-4 py-2.5 text-2xs font-bold uppercase tracking-wider text-muted-foreground md:grid">
              <span>Short link</span>
              <span>Destination</span>
              <span className="text-right">Clicks</span>
              <span className="text-right">Created</span>
              <span className="text-right">Actions</span>
            </div>
            <div className="divide-y divide-border/30">
              {links.map((link) => (
                <div
                  key={link.id}
                  className="group grid gap-2 px-4 py-3 transition-colors hover:bg-secondary/25 md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.8fr)_90px_100px_92px] md:items-center md:gap-3"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="grid size-7 shrink-0 place-items-center rounded-md border border-primary/20 bg-primary/10 text-primary">
                      <Link2 className="size-3.5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs text-foreground">/s/{link.code}</p>
                      {isAdmin && link.ownerName ? (
                        <p className="truncate text-2xs text-muted-foreground">@{link.ownerName}</p>
                      ) : null}
                      <p className="truncate text-2xs text-muted-foreground md:hidden">
                        {isAdmin && link.ownerName ? `@${link.ownerName} · ` : ''}{link.url}
                      </p>
                    </div>
                  </div>
                  <a
                    href={link.url}
                    target="_blank"
                    rel="noreferrer"
                    className="hidden min-w-0 items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-primary md:flex"
                    title={link.url}
                  >
                    <span className="truncate">{link.url}</span>
                    <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
                  </a>
                  <div className="flex items-center gap-1.5 text-2xs text-muted-foreground md:justify-end">
                    <MousePointerClick className="size-3 md:hidden" aria-hidden="true" />
                    <span className="font-medium text-foreground md:text-inherit">{formatNumber(link.clicks)}</span>
                    <span>{link.clicks === 1 ? 'click' : 'clicks'}</span>
                  </div>
                  <span className="hidden text-right text-2xs text-muted-foreground md:block">
                    {timeAgo(link.createdAt)}
                  </span>
                  <div className="flex items-center justify-end gap-0.5">
                    <CopyButton value={link.shortUrl} label="Copy short link" />
                    <a
                      href={link.shortUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                      aria-label="Open short link"
                    >
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </a>
                    <Button
                      type="button"
                      variant="ghost"
                      size="iconSm"
                      className="hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => onDelete(link)}
                      aria-label="Delete short link"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
