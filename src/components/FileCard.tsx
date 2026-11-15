import { useState } from 'react';
import {
  CalendarClock,
  ExternalLink,
  Eye,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  LockKeyhole,
  MoreHorizontal,
  Play,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type { FileItem } from '../lib/types';
import { cn, extensionLabel, filePreviewUrl, formatBytes, kindLabel, timeAgo } from '../lib/utils';
import { Badge, Button, CopyButton } from './ui';

function KindIcon({ kind, className }: { kind: FileItem['kind']; className?: string }) {
  const Icon =
    kind === 'image'
      ? FileImage
      : kind === 'video'
        ? FileVideo
        : kind === 'audio'
          ? FileAudio
          : kind === 'document'
            ? FileText
            : FileArchive;
  return <Icon className={className} aria-hidden="true" />;
}

function Preview({
  file,
  className,
  iconClassName,
}: {
  file: FileItem;
  className?: string;
  iconClassName?: string;
}) {
  const [failed, setFailed] = useState(false);
  const src = filePreviewUrl(file);

  if (src && !failed) {
    return (
      <img
        src={src}
        alt={file.originalName}
        loading="lazy"
        onError={() => setFailed(true)}
        className={cn('h-full w-full object-cover', className)}
      />
    );
  }

  return (
    <div
      className={cn(
        'relative flex h-full w-full flex-col items-center justify-center overflow-hidden bg-secondary/40',
        className,
      )}
    >
      <div className="pointer-events-none absolute inset-0 opacity-60 hairline-grid" aria-hidden="true" />
      <div className="relative grid size-12 place-items-center rounded-2xl border border-border/50 bg-card/80 text-muted-foreground shadow-sm">
        <KindIcon kind={file.kind} className={cn('size-5', iconClassName)} />
      </div>
      <span className="relative mt-2 text-2xs font-bold uppercase tracking-[0.16em] text-muted-foreground">
        {extensionLabel(file)}
      </span>
    </div>
  );
}

export function FileCard({
  file,
  showOwner,
  onOpen,
  onDelete,
}: {
  file: FileItem;
  showOwner?: boolean;
  onOpen: (file: FileItem) => void;
  onDelete: (file: FileItem) => void;
}) {
  return (
    <article className="glass-card group overflow-hidden rounded-2xl transition-colors duration-200 hover:border-primary/30">
      <div className="relative aspect-[16/10] overflow-hidden bg-secondary/30">
        <button
          type="button"
          className="absolute inset-0 z-0 block h-full w-full cursor-pointer text-left focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50 focus-visible:outline-none"
          onClick={() => onOpen(file)}
          aria-label={`Open ${file.originalName}`}
        >
          <Preview
            file={file}
            className="transition-transform duration-500 group-hover:scale-[1.025]"
          />
          <span className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/55 via-transparent to-transparent opacity-80" />
          {file.kind === 'video' && file.thumbnailUrl ? (
            <span className="pointer-events-none absolute inset-0 z-[5] grid place-items-center">
              <span className="grid size-11 place-items-center rounded-full border border-white/25 bg-black/45 text-white shadow-lg shadow-black/40 backdrop-blur-md transition-transform duration-200 group-hover:scale-105">
                <Play className="ml-0.5 size-4 fill-current" aria-hidden="true" />
              </span>
            </span>
          ) : null}
        </button>

        <div className="pointer-events-none absolute left-2 top-2 z-10 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-black/45 px-2 py-0.5 text-2xs font-bold uppercase tracking-wider text-white/85 backdrop-blur-md">
            <KindIcon kind={file.kind} className="size-3" />
            {kindLabel(file.kind)}
          </span>
          {file.protected ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-warning/20 bg-black/45 px-2 py-0.5 text-2xs font-bold uppercase tracking-wider text-warning backdrop-blur-md">
              <LockKeyhole className="size-3" aria-hidden="true" />
              Locked
            </span>
          ) : null}
          {file.expiresAt ? (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-black/45 px-2 py-0.5 text-2xs font-bold uppercase tracking-wider text-white/80 backdrop-blur-md"
              title={`Expires ${file.expiresAt}`}
            >
              <CalendarClock className="size-3" aria-hidden="true" />
              Temporary
            </span>
          ) : null}
          {file.quarantined ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-destructive/30 bg-black/45 px-2 py-0.5 text-2xs font-bold uppercase tracking-wider text-destructive backdrop-blur-md">
              <ShieldAlert className="size-3" aria-hidden="true" />
              Quarantined
            </span>
          ) : null}
          {showOwner && file.ownerName ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-white/10 bg-black/45 px-2 py-0.5 text-2xs font-bold uppercase tracking-wider text-white/75 backdrop-blur-md">
              @{file.ownerName}
            </span>
          ) : null}
        </div>

        <div className="absolute right-2 top-2 z-10 flex translate-y-[-4px] items-center gap-1 rounded-lg border border-white/10 bg-black/45 p-0.5 opacity-0 backdrop-blur-md transition-all duration-200 group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:translate-y-0 group-focus-within:opacity-100">
          <CopyButton
            value={file.shareUrl || file.url}
            label="Copy URL"
            className="text-white/80 hover:bg-white/10 hover:text-white"
          />
          <a
            href={file.shareUrl || file.url}
            target="_blank"
            rel="noreferrer"
            className="grid size-8 place-items-center rounded-md text-white/80 transition-colors hover:bg-white/10 hover:text-white focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            aria-label={`Open ${file.originalName} in a new tab`}
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
          <button
            type="button"
            onClick={() => onDelete(file)}
            className="grid size-8 place-items-center rounded-md text-white/80 transition-colors hover:bg-destructive/20 hover:text-destructive-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
            aria-label={`Delete ${file.originalName}`}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="pointer-events-none absolute inset-x-2 bottom-2 z-10 flex items-end justify-between gap-2">
          <span className="truncate rounded-md bg-black/35 px-1.5 py-0.5 font-mono text-[9px] text-white/60 backdrop-blur-sm">
            {file.name}
          </span>
        </div>
      </div>

      <div className="p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => onOpen(file)}
              className="block max-w-full truncate text-left text-sm font-semibold text-foreground transition-colors hover:text-primary focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
              title={file.originalName}
            >
              {file.originalName}
            </button>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-2xs text-muted-foreground">
              <span>{extensionLabel(file)}</span>
              <span className="text-muted-foreground/50">·</span>
              <span>{formatBytes(file.size)}</span>
              {file.width && file.height ? (
                <>
                  <span className="text-muted-foreground/50">·</span>
                  <span>
                    {file.width}×{file.height}
                  </span>
                </>
              ) : null}
            </p>
          </div>
          <CopyButton value={file.shareUrl || file.url} label="Copy URL" />
        </div>

        <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/30 pt-2.5">
          <span className="text-2xs text-muted-foreground">{timeAgo(file.createdAt)}</span>
          <div className="flex items-center gap-2.5 text-2xs text-muted-foreground">
            {file.folderName ? (
              <span className="hidden max-w-24 truncate rounded-full bg-secondary/70 px-1.5 py-0.5 xs:inline">
                {file.folderName}
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1">
              <Eye className="size-3" aria-hidden="true" />
              {file.views}
              {file.maxViews ? `/${file.maxViews}` : ''}
            </span>
            <button
              type="button"
              onClick={() => onOpen(file)}
              className="grid size-6 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
              aria-label={`More about ${file.originalName}`}
            >
              <MoreHorizontal className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}

export function FileRow({
  file,
  showOwner,
  onOpen,
  onDelete,
}: {
  file: FileItem;
  showOwner?: boolean;
  onOpen: (file: FileItem) => void;
  onDelete: (file: FileItem) => void;
}) {
  return (
    <div className="group flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-secondary/30 sm:px-4">
      <button
        type="button"
        onClick={() => onOpen(file)}
        className="relative size-11 shrink-0 overflow-hidden rounded-lg border border-border/40 bg-secondary/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
        aria-label={`Open ${file.originalName}`}
      >
        <Preview file={file} iconClassName="size-4" />
      </button>
      <button
        type="button"
        onClick={() => onOpen(file)}
        className="min-w-0 flex-1 text-left focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <p className="truncate text-xs font-medium sm:text-sm">{file.originalName}</p>
        <p className="mt-0.5 flex items-center gap-1.5 text-2xs text-muted-foreground">
          <span>{extensionLabel(file)}</span>
          <span className="text-muted-foreground/50">·</span>
          <span>{formatBytes(file.size)}</span>
          {file.protected ? (
            <>
              <span className="text-muted-foreground/50">·</span>
              <LockKeyhole className="size-3" aria-hidden="true" />
              <span>Locked</span>
            </>
          ) : null}
          {file.quarantined ? (
            <>
              <span className="text-muted-foreground/50">·</span>
              <ShieldAlert className="size-3 text-destructive" aria-hidden="true" />
              <span className="text-destructive">Quarantined</span>
            </>
          ) : null}
        </p>
      </button>
      {showOwner && file.ownerName ? (
        <Badge variant="outline" className="hidden md:inline-flex">
          @{file.ownerName}
        </Badge>
      ) : null}
      {file.folderName ? (
        <Badge variant="outline" className="hidden lg:inline-flex">
          {file.folderName}
        </Badge>
      ) : null}
      <span className="hidden w-20 text-right text-2xs text-muted-foreground sm:block">
        {timeAgo(file.createdAt)}
      </span>
      <span className="hidden w-14 items-center justify-end gap-1 text-2xs text-muted-foreground xs:flex">
        <Eye className="size-3" aria-hidden="true" />
        {file.views}
      </span>
      <div className="flex items-center gap-0.5">
        <CopyButton value={file.shareUrl || file.url} label="Copy URL" />
        <Button
          type="button"
          variant="ghost"
          size="iconSm"
          className="hover:bg-destructive/10 hover:text-destructive"
          onClick={() => onDelete(file)}
          aria-label={`Delete ${file.originalName}`}
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
