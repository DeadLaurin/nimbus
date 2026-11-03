import { useEffect, useState } from 'react';
import {
  CalendarClock,
  Check,
  ExternalLink,
  Eye,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FolderOpen,
  HardDrive,
  Link2,
  LoaderCircle,
  LockKeyhole,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { FileItem, ShortLink } from '../lib/types';
import {
  cn,
  copyText,
  extensionLabel,
  formatBytes,
  formatDate,
  kindLabel,
  likelyDate,
} from '../lib/utils';
import { Badge, Button, buttonStyles, CopyButton, Modal, useToast } from './ui';

export function FileDetail({
  file,
  onClose,
  onDelete,
}: {
  file: FileItem | null;
  onClose: () => void;
  onDelete: (file: FileItem) => void;
}) {
  const [shortLink, setShortLink] = useState<ShortLink | null>(null);
  const [shortBusy, setShortBusy] = useState(false);
  const [copiedShort, setCopiedShort] = useState(false);
  const { notify } = useToast();

  useEffect(() => {
    setShortLink(null);
    setShortBusy(false);
    setCopiedShort(false);
  }, [file?.id]);

  async function shorten() {
    if (!file) return;
    setShortBusy(true);
    try {
      const result = await api.post<{ link: ShortLink }>('/api/short-links', { url: file.url });
      setShortLink(result.link);
      await copyText(result.link.shortUrl);
      setCopiedShort(true);
      notify({ title: 'Short link created', description: result.link.shortUrl });
    } catch (caught) {
      notify({
        title: 'Could not shorten link',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setShortBusy(false);
    }
  }

  return (
    <Modal
      open={Boolean(file)}
      onClose={onClose}
      title={file?.originalName}
      description={
        file ? `${kindLabel(file.kind)} · ${formatBytes(file.size)} · ${formatDate(file.createdAt)}` : ''
      }
      className="max-w-5xl"
      bodyClassName="p-0"
    >
      {file ? (
        <div className="grid lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="checkerboard relative flex min-h-[280px] items-center justify-center overflow-hidden border-b border-border/40 p-4 lg:min-h-[540px] lg:border-b-0 lg:border-r">
            <div className="pointer-events-none absolute inset-0 bg-black/10" />
            {file.kind === 'image' ? (
              <img
                src={file.url}
                alt={file.originalName}
                className="relative max-h-[58vh] w-auto max-w-full rounded-lg object-contain shadow-2xl shadow-black/50"
              />
            ) : file.kind === 'video' ? (
              <video
                src={file.url}
                controls
                className="relative max-h-[58vh] w-full max-w-full rounded-lg bg-black shadow-2xl shadow-black/50"
              />
            ) : file.kind === 'audio' ? (
              <div className="relative w-full max-w-sm rounded-2xl border border-border/50 bg-card/80 p-5 text-center">
                <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-primary/15 text-primary">
                  <FileAudio className="size-6" aria-hidden="true" />
                </div>
                <p className="mt-3 truncate text-sm font-medium">{file.originalName}</p>
                <audio src={file.url} controls className="mt-4 w-full" />
              </div>
            ) : file.mime === 'application/pdf' ? (
              <iframe
                src={file.url}
                title={file.originalName}
                className="relative h-[58vh] w-full rounded-lg border border-border/30 bg-card"
              />
            ) : (
              <div className="relative flex flex-col items-center">
                <div className="grid size-20 place-items-center rounded-3xl border border-border/50 bg-card/80 text-muted-foreground shadow-2xl shadow-black/40">
                  {file.kind === 'file' ? (
                    <FileArchive className="size-8" aria-hidden="true" />
                  ) : (
                    <FileText className="size-8" aria-hidden="true" />
                  )}
                </div>
                <p className="mt-4 text-sm font-medium">{file.originalName}</p>
                <p className="mt-1 text-2xs uppercase tracking-wider text-muted-foreground">
                  {extensionLabel(file)} · Preview unavailable
                </p>
              </div>
            )}
          </div>

          <aside className="flex min-w-0 flex-col">
            <div className="border-b border-border/40 p-4">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="secondary">{kindLabel(file.kind)}</Badge>
                {file.protected ? (
                  <Badge variant="warning">
                    <LockKeyhole className="size-3" aria-hidden="true" />
                    Protected
                  </Badge>
                ) : null}
                {file.expiresAt ? (
                  <Badge variant="outline">
                    <CalendarClock className="size-3" aria-hidden="true" />
                    {likelyDate(file.expiresAt)}
                  </Badge>
                ) : null}
                {file.removedGps ? (
                  <Badge variant="success">
                    <ShieldCheck className="size-3" aria-hidden="true" />
                    GPS stripped
                  </Badge>
                ) : null}
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2">
                <a
                  href={file.url}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonStyles({ variant: 'outline', size: 'sm' })}
                >
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  Open file
                </a>
                <CopyButton
                  value={file.url}
                  label="Copy link"
                  variant="outline"
                  size="sm"
                  className="w-full"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={shorten}
                  disabled={shortBusy}
                >
                  {shortBusy ? (
                    <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Link2 className="size-3.5" aria-hidden="true" />
                  )}
                  Shorten
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                  onClick={() => onDelete(file)}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  Delete
                </Button>
              </div>

              {shortLink ? (
                <button
                  type="button"
                  onClick={async () => {
                    await copyText(shortLink.shortUrl);
                    setCopiedShort(true);
                    notify({ title: 'Copied short link' });
                  }}
                  className="mt-2 flex w-full items-center justify-between gap-2 rounded-lg border border-primary/20 bg-primary/10 px-3 py-2 text-left transition-colors hover:bg-primary/15 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
                >
                  <span className="min-w-0">
                    <span className="block text-2xs font-bold uppercase tracking-wider text-primary">
                      Short link
                    </span>
                    <span className="mt-0.5 block truncate font-mono text-2xs text-foreground/80">
                      {shortLink.shortUrl}
                    </span>
                  </span>
                  {copiedShort ? (
                    <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                  ) : (
                    <Link2 className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                  )}
                </button>
              ) : null}
            </div>

            <div className="p-4">
              <h3 className="text-2xs font-bold uppercase tracking-[0.14em] text-muted-foreground">
                Details
              </h3>
              <dl className="mt-2.5 space-y-2.5 text-xs">
                <DetailRow icon={HardDrive} label="Size" value={formatBytes(file.size)} />
                {file.width && file.height ? (
                  <DetailRow
                    icon={FileImage}
                    label="Dimensions"
                    value={`${file.width} × ${file.height}`}
                  />
                ) : null}
                <DetailRow icon={UserRound} label="Owner" value={file.ownerName || 'Unknown'} />
                <DetailRow icon={FolderOpen} label="Folder" value={file.folderName || 'Unfiled'} />
                <DetailRow icon={Eye} label="Views" value={`${file.views}${file.maxViews ? ` of ${file.maxViews}` : ''}`} />
                <DetailRow
                  icon={CalendarClock}
                  label="Expires"
                  value={file.expiresAt ? formatDate(file.expiresAt) : 'Never'}
                />
                <DetailRow icon={FileText} label="Type" value={file.mime} mono />
                <DetailRow icon={FileImage} label="Stored as" value={file.name} mono />
              </dl>

              {file.maxViews > 0 ? (
                <div className="mt-4">
                  <div className="mb-1.5 flex items-center justify-between text-2xs text-muted-foreground">
                    <span>View limit</span>
                    <span>
                      {Math.min(file.views, file.maxViews)} / {file.maxViews}
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
                    <div
                      className={cn(
                        'h-full rounded-full transition-all',
                        file.views >= file.maxViews ? 'bg-destructive' : 'bg-primary',
                      )}
                      style={{
                        width: `${Math.min(100, (file.views / Math.max(1, file.maxViews)) * 100)}%`,
                      }}
                    />
                  </div>
                </div>
              ) : null}

              {file.protected ? (
                <div className="mt-4 flex items-start gap-2 rounded-lg border border-warning/20 bg-warning/10 px-3 py-2.5">
                  <LockKeyhole className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                  <p className="text-2xs leading-relaxed text-warning">
                    Visitors need the upload password before this file will open.
                  </p>
                </div>
              ) : null}

              <div className="mt-4 flex items-start gap-2 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
                <Sparkles className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
                <p className="break-all font-mono text-[10px] leading-relaxed text-muted-foreground">
                  {file.path}
                </p>
              </div>
            </div>
          </aside>
        </div>
      ) : null}
    </Modal>
  );
}

function DetailRow({
  icon: Icon,
  label,
  value,
  mono,
}: {
  icon: typeof Eye;
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
        <Icon className="size-3.5" aria-hidden="true" />
        {label}
      </dt>
      <dd
        className={cn(
          'min-w-0 break-words text-right text-foreground/90',
          mono && 'font-mono text-2xs',
        )}
      >
        {value}
      </dd>
    </div>
  );
}
