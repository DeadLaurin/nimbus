import { useRef, useState, type DragEvent } from 'react';
import {
  ArrowUpRight,
  CloudUpload,
  FolderOpen,
  Gauge,
  ImageIcon,
  Layers,
  Link2,
  LockKeyhole,
  Settings2,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import type { Bootstrap, User } from '../lib/types';
import { Button, buttonStyles } from '../components/ui';
import { cn, formatBytes } from '../lib/utils';

export function HomePage({
  user,
  bootstrap,
  onFiles,
  onLogin,
  onNavigate,
}: {
  user: User | null;
  bootstrap: Bootstrap | null;
  onFiles: (files: FileList | File[]) => void;
  onLogin: () => void;
  onNavigate: (route: 'library' | 'api' | 'settings') => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const publicUploads = Boolean(bootstrap?.publicUploads);
  const limits = bootstrap?.publicUploadLimits;
  const canUpload = Boolean(user) || publicUploads;

  function drop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files?.length) onFiles(event.dataTransfer.files);
  }

  const cards = user
    ? [
        { icon: FolderOpen, title: 'Library', body: 'Browse every upload in gallery or list view.', action: () => onNavigate('library') },
        { icon: Link2, title: 'API & ShareX', body: 'Copy the API endpoint or grab the ShareX config.', action: () => { window.location.hash = '#/settings?tab=api'; } },
        { icon: Settings2, title: 'Account', body: 'Defaults, security, folders and personal usage.', action: () => onNavigate('settings') },
      ]
    : [
        { icon: Gauge, title: 'Admin-managed limits', body: 'Upload sizes and total public storage are controlled by the owner.', action: null },
        { icon: ImageIcon, title: 'Instant previews', body: 'Images and documents get clean public links and previews.', action: null },
        { icon: ShieldCheck, title: 'Optional passwords', body: 'The uploader can set a password right before sharing.', action: null },
      ];

  return (
    <div className="mx-auto w-full max-w-[1120px] px-5 py-8 sm:px-8 sm:py-12">
      {!user ? (
        <div className="mb-9 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-[10px] border border-border bg-card text-primary">
              <CloudUpload className="size-4" aria-hidden="true" />
            </span>
            <div>
              <p className="text-sm font-semibold tracking-[-0.02em]">{bootstrap?.name || 'Nimbus'}</p>
              <p className="text-[11px] text-muted-foreground">Public upload</p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={onLogin}>
            Sign in
          </Button>
        </div>
      ) : null}

      <header className="max-w-[680px]">
        <h1 className="text-[38px] font-medium leading-[1.02] tracking-[-0.045em] sm:text-[52px]">
          Drop a capture
          <span className="block text-muted-foreground">Keep the link yours</span>
        </h1>
        <p className="mt-4 max-w-[58ch] text-sm leading-relaxed text-muted-foreground">
          Screenshots, files and documents — instantly hosted with short links, previews, expiry and optional passwords.
        </p>
      </header>

      <div className="mt-8 grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start">
        <section className="rounded-2xl border border-border bg-card p-2">
          <button
            type="button"
            disabled={!canUpload}
            onClick={() => inputRef.current?.click()}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={drop}
            className={cn(
              'group relative flex min-h-[320px] w-full flex-col items-center justify-center rounded-xl border border-dashed px-5 py-10 text-center transition-colors sm:min-h-[360px]',
              dragging
                ? 'border-primary/70 bg-primary/[0.07]'
                : 'border-border bg-background/35 hover:border-primary/45 hover:bg-primary/[0.03]',
              !canUpload && 'cursor-not-allowed opacity-55',
            )}
          >
            <div className="grid size-14 place-items-center rounded-2xl border border-border bg-background text-primary">
              <Upload className="size-5" aria-hidden="true" />
            </div>
            <p className="mt-5 text-base font-medium tracking-[-0.015em]">Drop files to upload</p>
            <p className="mt-1.5 text-xs text-muted-foreground">or choose files from your device</p>
            <span className={cn(buttonStyles({ variant: 'default', size: 'default' }), 'mt-5 pointer-events-none')}>
              <CloudUpload className="size-4" aria-hidden="true" />
              Choose files
            </span>
            {!user && limits ? (
              <p className="mt-5 max-w-sm text-[11px] leading-relaxed text-muted-foreground">
                Public uploads: up to {formatBytes(limits.maxUploadBytes)} per file
                {limits.fileLimit ? ` · ${limits.fileLimit} files total` : ''}
                {limits.quotaBytes ? ` · ${formatBytes(limits.quotaBytes)} shared` : ''}
              </p>
            ) : null}
          </button>
          <input
            ref={inputRef}
            type="file"
            multiple
            className="sr-only"
            onChange={(event) => {
              if (event.target.files?.length) onFiles(event.target.files);
              event.target.value = '';
            }}
          />

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-3 pb-1 pt-3 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <LockKeyhole className="size-3.5 text-muted-foreground" aria-hidden="true" /> Private by default
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Link2 className="size-3.5 text-muted-foreground" aria-hidden="true" /> Instant share links
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Layers className="size-3.5 text-muted-foreground" aria-hidden="true" /> Chunked uploads
            </span>
            {!user && publicUploads ? (
              <span className="ml-auto inline-flex items-center gap-1.5 text-primary">
                <ShieldCheck className="size-3.5" aria-hidden="true" /> Public upload enabled
              </span>
            ) : null}
          </div>
        </section>

        <aside className="rounded-2xl border border-border bg-card p-2">
          <p className="px-3 pb-1.5 pt-2 text-[11px] font-medium text-muted-foreground">
            {user ? 'Quick access' : 'About uploads'}
          </p>
          <div className="space-y-0.5">
            {cards.map((card) => (
              <button
                key={card.title}
                type="button"
                onClick={card.action || undefined}
                className={cn(
                  'flex w-full items-start gap-3 rounded-xl px-3 py-3 text-left transition-colors',
                  card.action ? 'hover:bg-secondary focus-visible:ring-2 focus-visible:ring-primary/35 focus-visible:outline-none' : 'cursor-default',
                )}
              >
                <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg border border-border bg-background text-muted-foreground">
                  <card.icon className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-xs font-medium">{card.title}</span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">{card.body}</span>
                </span>
                {card.action ? <ArrowUpRight className="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        </aside>
      </div>

      {!user && publicUploads ? (
        <p className="mt-6 text-[11px] leading-relaxed text-muted-foreground">
          Uploads made without an account are public and managed by this instance's administrator.
        </p>
      ) : null}
    </div>
  );
}
