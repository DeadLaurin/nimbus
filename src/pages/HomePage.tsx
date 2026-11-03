import { useRef, useState, type DragEvent } from 'react';
import {
  ArrowRight,
  CloudUpload,
  FolderOpen,
  Gauge,
  ImageIcon,
  Link2,
  LockKeyhole,
  Settings2,
  ShieldCheck,
  Sparkles,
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

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-7 sm:px-6 sm:py-10">
      {!user ? (
        <div className="mb-8 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-black/30">
              <CloudUpload className="size-5" aria-hidden="true" />
            </span>
            <div>
              <p className="text-sm font-semibold tracking-tight">{bootstrap?.name || 'Nimbus'}</p>
              <p className="text-[10px] font-bold uppercase tracking-[0.16em] text-muted-foreground">Public upload</p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={onLogin}>
            Sign in
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      ) : null}

      <section className="relative overflow-hidden rounded-3xl border border-border/50 bg-gradient-to-br from-card/80 via-card/40 to-background px-5 py-8 shadow-2xl shadow-black/10 sm:px-10 sm:py-12">
        <div className="pointer-events-none absolute -right-24 -top-32 size-80 rounded-full bg-primary/10 blur-3xl" aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0 opacity-[0.14] hairline-grid" aria-hidden="true" />
        <div className="relative grid items-center gap-8 lg:grid-cols-[1.05fr_0.95fr]">
          <div>
            <div className="inline-flex items-center gap-2 rounded-full border border-primary/20 bg-primary/[0.07] px-3 py-1 text-2xs font-bold uppercase tracking-[0.14em] text-primary">
              <Sparkles className="size-3" aria-hidden="true" />
              {user ? `Welcome back, ${user.displayName || user.username}` : 'No account needed'}
            </div>
            <h1 className="mt-4 max-w-xl text-4xl font-semibold leading-[0.98] tracking-[-0.055em] sm:text-6xl">
              Upload it.
              <br />
              <span className="text-muted-foreground">Share it anywhere.</span>
            </h1>
            <p className="mt-4 max-w-md text-sm leading-relaxed text-muted-foreground">
              Screenshots, files and documents — instantly hosted with short links, previews, expiry and optional passwords.
            </p>
            <div className="mt-5 flex flex-wrap gap-2 text-2xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-background/40 px-2.5 py-1">
                <LockKeyhole className="size-3" aria-hidden="true" /> Private by default
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-background/40 px-2.5 py-1">
                <Link2 className="size-3" aria-hidden="true" /> Instant share links
              </span>
              {!user && publicUploads ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/20 bg-primary/[0.06] px-2.5 py-1 text-primary">
                  <ShieldCheck className="size-3" aria-hidden="true" /> Public upload enabled
                </span>
              ) : null}
            </div>
          </div>

          <div>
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
                'group relative flex w-full flex-col items-center justify-center rounded-2xl border border-dashed px-5 py-10 text-center transition-all sm:py-12',
                dragging
                  ? 'border-primary bg-primary/10 shadow-lg shadow-primary/10'
                  : 'border-border/70 bg-background/35 hover:border-primary/45 hover:bg-primary/[0.04]',
                !canUpload && 'cursor-not-allowed opacity-60',
              )}
            >
              <div className="grid size-14 place-items-center rounded-2xl border border-primary/20 bg-primary/10 text-primary shadow-lg shadow-primary/10 transition-transform group-hover:-translate-y-0.5">
                <Upload className="size-6" aria-hidden="true" />
              </div>
              <p className="mt-4 text-sm font-semibold">Drop files here</p>
              <p className="mt-1 text-xs text-muted-foreground">or click to browse</p>
              <span className={cn(buttonStyles({ variant: 'default', size: 'sm' }), 'mt-4 pointer-events-none')}>
                <CloudUpload className="size-3.5" aria-hidden="true" />
                Choose files
              </span>
              {!user && limits ? (
                <p className="mt-4 max-w-xs text-[10px] leading-relaxed text-muted-foreground">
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
          </div>
        </div>
      </section>

      <div className="mt-5 grid gap-3 sm:grid-cols-3">
        {(user
          ? [
              { icon: FolderOpen, title: 'Library', body: 'Browse every upload in gallery or list view.', action: () => onNavigate('library') },
              { icon: Link2, title: 'API & ShareX', body: 'Copy the API endpoint or grab the ShareX config.', action: () => { window.location.hash = '#/settings?tab=api'; } },
              { icon: Settings2, title: 'Account', body: 'Defaults, security, folders and personal usage.', action: () => onNavigate('settings') },
            ]
          : [
              { icon: Gauge, title: 'Admin-managed limits', body: 'Upload sizes and total public storage are controlled by the owner.', action: null },
              { icon: ImageIcon, title: 'Instant previews', body: 'Images and documents get clean public links and previews.', action: null },
              { icon: ShieldCheck, title: 'Optional passwords', body: 'The uploader can set a password right before sharing.', action: null },
            ]
        ).map((card) => (
          <button
            key={card.title}
            type="button"
            onClick={card.action || undefined}
            className={cn(
              'rounded-2xl border border-border/50 bg-card/50 p-4 text-left transition-colors',
              card.action ? 'hover:border-primary/30 hover:bg-card/80' : 'cursor-default',
            )}
          >
            <card.icon className="size-4 text-primary" aria-hidden="true" />
            <p className="mt-3 text-xs font-semibold">{card.title}</p>
            <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">{card.body}</p>
          </button>
        ))}
      </div>

      {!user && publicUploads ? (
        <p className="mt-6 text-center text-2xs text-muted-foreground">
          Uploads made without an account are public and managed by this instance's administrator.
        </p>
      ) : null}
    </div>
  );
}
