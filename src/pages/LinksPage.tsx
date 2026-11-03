import { useState, type FormEvent } from 'react';
import {
  ArrowUpRight,
  Check,
  Clock3,
  Edit3,
  Globe2,
  Link2,
  LoaderCircle,
  Lock,
  LockOpen,
  MousePointerClick,
  Plus,
  Power,
  PowerOff,
  Trash2,
} from 'lucide-react';
import type { ShortLink } from '../lib/types';
import { formatNumber, plural } from '../lib/utils';
import { Badge, Button, CopyButton, EmptyState, Input, Label, Modal, SpinnerBlock, Switch } from '../components/ui';

function statusFor(link: ShortLink) {
  if (!link.active) return { label: 'Disabled', variant: 'secondary' as const };
  if (link.locked) return { label: 'Locked', variant: 'warning' as const };
  if (link.expiresAt && new Date(link.expiresAt).getTime() <= Date.now()) return { label: 'Expired', variant: 'destructive' as const };
  if (link.maxClicks && link.clicks >= link.maxClicks) return { label: 'Limit reached', variant: 'warning' as const };
  return { label: 'Active', variant: 'success' as const };
}

function localDate(value?: string | null) {
  if (!value) return '';
  const date = new Date(value);
  const offset = date.getTimezoneOffset();
  return new Date(date.getTime() - offset * 60_000).toISOString().slice(0, 16);
}

export function LinksPage({
  links,
  loading,
  isAdmin,
  onCreate,
  onUpdate,
  onDelete,
}: {
  links: ShortLink[];
  loading: boolean;
  isAdmin: boolean;
  onCreate: (url: string) => Promise<void>;
  onUpdate: (link: ShortLink, changes: Record<string, unknown>) => Promise<ShortLink>;
  onDelete: (link: ShortLink) => void;
}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<ShortLink | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editCode, setEditCode] = useState('');
  const [editExpiry, setEditExpiry] = useState('');
  const [editMaxClicks, setEditMaxClicks] = useState('0');
  const [editActive, setEditActive] = useState(true);
  const [editLocked, setEditLocked] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');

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

  async function quickUpdate(link: ShortLink, changes: Record<string, unknown>) {
    setError('');
    try {
      await onUpdate(link, changes);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not update short link');
    }
  }

  function openEdit(link: ShortLink) {
    setEditing(link);
    setEditTitle(link.title || '');
    setEditUrl(link.url);
    setEditCode(link.code);
    setEditExpiry(localDate(link.expiresAt));
    setEditMaxClicks(String(link.maxClicks || 0));
    setEditActive(link.active !== false);
    setEditLocked(Boolean(link.locked));
    setEditError('');
  }

  async function saveEdit(event: FormEvent) {
    event.preventDefault();
    if (!editing || editBusy) return;
    setEditBusy(true);
    setEditError('');
    try {
      const updated = await onUpdate(editing, {
        title: editTitle,
        url: editUrl,
        code: editCode,
        expiresAt: editExpiry ? new Date(editExpiry).toISOString() : null,
        maxClicks: Number(editMaxClicks) || 0,
        active: editActive,
        locked: editLocked,
      });
      setEditing(updated);
      setEditing(null);
    } catch (caught) {
      setEditError(caught instanceof Error ? caught.message : 'Could not update short link');
    } finally {
      setEditBusy(false);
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
            Create, edit, lock, disable, and expire links without leaving Nimbus.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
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
              Share a file, folder, or anything else. Edit, lock, disable, or delete it later from this page.
            </p>
          </div>

          <form onSubmit={submit} className="relative">
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative flex-1">
                <Globe2 className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://example.com/a/very/long/link" className="pl-9" type="url" aria-label="Destination URL" required />
              </div>
              <Button type="submit" disabled={busy || !url.trim()} className="sm:w-auto">
                {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <Plus className="size-4" aria-hidden="true" />}
                Shorten
              </Button>
            </div>
            {error ? <p className="mt-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p> : null}
            <p className="mt-2 text-2xs text-muted-foreground">The destination must be publicly reachable from a browser.</p>
          </form>
        </div>
      </section>

      <section className="mt-5">
        <div className="mb-3 flex items-end justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold tracking-tight">{isAdmin ? 'All links' : 'Your links'}</h2>
            <p className="mt-0.5 text-2xs text-muted-foreground">{links.length ? plural(links.length, 'short link') : 'No links yet'}</p>
          </div>
        </div>

        {loading ? <SpinnerBlock label="Loading links…" /> : !links.length ? (
          <EmptyState icon={<Link2 className="size-5" aria-hidden="true" />} title="No short links yet" description="Paste a long URL above and Nimbus will give you a compact link with click tracking." />
        ) : (
          <div className="glass-card overflow-hidden rounded-2xl">
            <div className="hidden grid-cols-[minmax(0,1.2fr)_minmax(0,1.65fr)_110px_105px_145px] gap-3 border-b border-border/40 px-4 py-2.5 text-2xs font-bold uppercase tracking-wider text-muted-foreground lg:grid">
              <span>Short link</span><span>Destination</span><span>Status</span><span className="text-right">Clicks</span><span className="text-right">Actions</span>
            </div>
            <div className="divide-y divide-border/30">
              {links.map((link) => {
                const status = statusFor(link);
                return (
                  <div key={link.id} className="grid gap-2 px-3 py-3 transition-colors hover:bg-secondary/25 sm:px-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1.65fr)_110px_105px_145px] lg:items-center lg:gap-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="grid size-7 shrink-0 place-items-center rounded-md border border-primary/20 bg-primary/10 text-primary"><Link2 className="size-3.5" aria-hidden="true" /></span>
                      <div className="min-w-0">
                        <p className="truncate font-mono text-xs text-foreground">/s/{link.code}</p>
                        <p className="truncate text-2xs text-muted-foreground">{link.title || (isAdmin && link.ownerName ? `@${link.ownerName}` : link.url)}</p>
                      </div>
                    </div>
                    <a href={link.url} target="_blank" rel="noreferrer" className="hidden min-w-0 items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-primary lg:flex" title={link.url}>
                      <span className="truncate">{link.url}</span><ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
                    </a>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={status.variant}>{status.label}</Badge>
                      {link.expiresAt ? <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground"><Clock3 className="size-3" aria-hidden="true" />{new Date(link.expiresAt).toLocaleDateString()}</span> : null}
                    </div>
                    <div className="flex items-center gap-1.5 text-2xs text-muted-foreground lg:justify-end">
                      <MousePointerClick className="size-3" aria-hidden="true" />
                      <span className="font-medium text-foreground lg:text-inherit">{formatNumber(link.clicks)}</span>
                      <span>{link.maxClicks ? `/ ${link.maxClicks}` : ''}</span>
                    </div>
                    <div className="flex items-center justify-end gap-0.5">
                      <CopyButton value={link.shortUrl} label="Copy short link" />
                      <Button type="button" variant="ghost" size="iconSm" onClick={() => openEdit(link)} aria-label="Edit short link" title="Edit"><Edit3 className="size-3.5" aria-hidden="true" /></Button>
                      <Button type="button" variant="ghost" size="iconSm" onClick={() => void quickUpdate(link, { locked: !link.locked })} aria-label={link.locked ? 'Unlock short link' : 'Lock short link'} title={link.locked ? 'Unlock' : 'Lock'}>
                        {link.locked ? <LockOpen className="size-3.5 text-warning" aria-hidden="true" /> : <Lock className="size-3.5" aria-hidden="true" />}
                      </Button>
                      <Button type="button" variant="ghost" size="iconSm" onClick={() => void quickUpdate(link, { active: link.active === false })} aria-label={link.active === false ? 'Enable short link' : 'Disable short link'} title={link.active === false ? 'Enable' : 'Disable'}>
                        {link.active === false ? <Power className="size-3.5 text-success" aria-hidden="true" /> : <PowerOff className="size-3.5" aria-hidden="true" />}
                      </Button>
                      <Button type="button" variant="ghost" size="iconSm" className="hover:bg-destructive/10 hover:text-destructive" onClick={() => onDelete(link)} aria-label="Delete short link"><Trash2 className="size-3.5" aria-hidden="true" /></Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>

      <Modal open={Boolean(editing)} onClose={() => !editBusy && setEditing(null)} title="Edit short link" description={editing ? `/s/${editing.code}` : ''} className="max-w-lg">
        <form onSubmit={saveEdit} className="space-y-3">
          <div>
            <Label htmlFor="link-title" hint="Optional">Label</Label>
            <Input id="link-title" value={editTitle} onChange={(event) => setEditTitle(event.target.value)} placeholder="Campaign, project, note…" disabled={editLocked || editBusy} />
          </div>
          <div>
            <Label htmlFor="link-url">Destination URL</Label>
            <Input id="link-url" type="url" value={editUrl} onChange={(event) => setEditUrl(event.target.value)} required disabled={editLocked || editBusy} />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="link-code" hint="3–32 characters">Short code</Label>
              <Input id="link-code" value={editCode} onChange={(event) => setEditCode(event.target.value)} disabled={editLocked || editBusy} />
            </div>
            <div>
              <Label htmlFor="link-max" hint="0 = unlimited">Max clicks</Label>
              <Input id="link-max" type="number" min={0} value={editMaxClicks} onChange={(event) => setEditMaxClicks(event.target.value)} disabled={editLocked || editBusy} />
            </div>
          </div>
          <div>
            <Label htmlFor="link-expiry" hint="Optional">Expires at</Label>
            <Input id="link-expiry" type="datetime-local" value={editExpiry} onChange={(event) => setEditExpiry(event.target.value)} disabled={editLocked || editBusy} />
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
              <span className="text-xs font-medium">Enabled</span>
              <Switch checked={editActive} onCheckedChange={setEditActive} label="Enabled" />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
              <span className="text-xs font-medium">Locked</span>
              <Switch checked={editLocked} onCheckedChange={setEditLocked} label="Locked" />
            </label>
          </div>
          {editing?.locked ? <p className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-2xs text-warning">This link is locked. Unlock it first to change the destination, code, or limits.</p> : null}
          {editError ? <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{editError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(null)} disabled={editBusy}>Cancel</Button>
            {editing?.locked ? (
              <Button type="button" size="sm" onClick={() => { setEditLocked(false); void quickUpdate(editing, { locked: false }); }} disabled={editBusy}>
                <LockOpen className="size-3.5" aria-hidden="true" /> Unlock link
              </Button>
            ) : (
              <Button type="submit" size="sm" disabled={editBusy}>
                {editBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Check className="size-3.5" aria-hidden="true" />}
                Save changes
              </Button>
            )}
          </div>
        </form>
      </Modal>
    </main>
  );
}
