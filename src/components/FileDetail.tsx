import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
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
  Frame,
  HardDrive,
  Link2,
  LoaderCircle,
  LockKeyhole,
  Pencil,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserRound,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import type { FileItem, Folder, ShortLink } from '../lib/types';
import {
  cn,
  copyText,
  extensionLabel,
  formatBytes,
  formatDate,
  kindLabel,
  likelyDate,
} from '../lib/utils';
import { Badge, Button, buttonStyles, CopyButton, Input, Label, Modal, Segmented, Select, Switch, Textarea, useToast } from './ui';

const PAGE_PRESETS = [
  { label: 'Default', css: '' },
  {
    label: 'Light',
    css: '--bg:#f2eee5;--fg:#1b1916;--muted:#5b554c;--card:#ffffff;--line:#d6cec0;background:var(--bg);color:var(--fg);',
  },
  {
    label: 'Paper',
    css: '--bg:#f7f4ee;--fg:#2a2620;--muted:#6b645a;--card:#fffdf8;--line:#ded6c8;background:radial-gradient(700px 500px at 80% -10%, #efe6d6, transparent 60%), var(--bg);color:var(--fg);',
  },
  {
    label: 'Midnight',
    css: '--bg:#0b0d16;--fg:#e8ecf8;--muted:#93a0bd;--card:#141a2b;--line:#26314a;background:radial-gradient(900px 620px at 22% -10%, #1d2440, #0b0d16);color:var(--fg);',
  },
  {
    label: 'Sunset',
    css: '--bg:#2b1436;--fg:#fff7ef;--muted:#e7c9c2;--card:#3a1b45;--line:#5d3157;background:linear-gradient(140deg, #2b1436, #6d2b3c 55%, #d97742);color:var(--fg);',
  },
];

const FRAME_PRESETS = [
  { label: 'Thin', css: 'border: 2px solid rgba(255,255,255,0.18); border-radius: 10px;' },
  { label: 'Card', css: 'padding: 14px; background: #ffffff; border-radius: 18px; box-shadow: 0 24px 60px rgba(0,0,0,0.45);' },
  { label: 'Polaroid', css: 'padding: 16px 16px 54px; background: #f7f4ee; border-radius: 6px; box-shadow: 0 18px 50px rgba(0,0,0,0.45);' },
  { label: 'Glow', css: 'border: 1px solid rgba(233,162,75,0.6); border-radius: 14px; box-shadow: 0 0 0 6px rgba(233,162,75,0.14), 0 24px 70px rgba(0,0,0,0.5);' },
];

export function FileDetail({
  file,
  folders,
  currentUserId,
  isAdmin = false,
  onClose,
  onDelete,
  onUpdated,
}: {
  file: FileItem | null;
  folders: Folder[];
  currentUserId: string;
  isAdmin?: boolean;
  onClose: () => void;
  onDelete: (file: FileItem) => void;
  onUpdated: (file: FileItem) => void;
}) {
  const [shortLink, setShortLink] = useState<ShortLink | null>(null);
  const [shortBusy, setShortBusy] = useState(false);
  const [copiedShort, setCopiedShort] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editExpiry, setEditExpiry] = useState('keep');
  const [editViews, setEditViews] = useState('0');
  const [editPassword, setEditPassword] = useState('');
  const [editRemovePassword, setEditRemovePassword] = useState(false);
  const [editFolder, setEditFolder] = useState('');
  const [editFrameMode, setEditFrameMode] = useState<'none' | 'css' | 'image'>('none');
  const [editFrameCss, setEditFrameCss] = useState('');
  const [editFrameSlice, setEditFrameSlice] = useState('22');
  const [editFrameWidth, setEditFrameWidth] = useState('18');
  const [editFrameFile, setEditFrameFile] = useState<File | null>(null);
  const [editCaption, setEditCaption] = useState('');
  const [editPageCss, setEditPageCss] = useState('');
  const [frameBusy, setFrameBusy] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');
  const [quarantineOpen, setQuarantineOpen] = useState(false);
  const [quarantineReason, setQuarantineReason] = useState('');
  const [quarantineBusy, setQuarantineBusy] = useState(false);
  const { notify } = useToast();
  const isOwner = Boolean(file && file.ownerId === currentUserId);
  const supportsFrame = Boolean(file && ['image', 'video'].includes(file.kind));
  const frame = file?.frame || null;
  const frameClass = frame?.mode === 'css' ? `nimbus-frame-${file?.id}` : undefined;
  const frameImageStyle: CSSProperties | undefined =
    frame?.mode === 'image' && frame.imageUrl
      ? {
          borderWidth: `${frame.width}px`,
          borderStyle: 'solid',
          borderColor: 'transparent',
          borderImage: `url("${frame.imageUrl}") ${frame.slice}% / ${frame.width}px stretch`,
          backgroundColor: 'transparent',
        }
      : undefined;
  const frameWrapperStyle: CSSProperties | undefined = frame
    ? { ...frameImageStyle, contain: 'layout paint', maxWidth: '100%' }
    : undefined;

  // Draft state for the live preview in the edit dialog.
  const [draftFrameUrl, setDraftFrameUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!editFrameFile) {
      setDraftFrameUrl(null);
      return;
    }
    const url = URL.createObjectURL(editFrameFile);
    setDraftFrameUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [editFrameFile]);

  // Never inject unsaved CSS that the server would reject.
  const unsafeCss = /[{}<>@`]/;
  const pageCssRejected = Boolean(editPageCss.trim()) && unsafeCss.test(editPageCss);
  const frameCssRejected = Boolean(editFrameCss.trim()) && unsafeCss.test(editFrameCss);
  const draftPageCss = pageCssRejected ? '' : editPageCss.trim();
  const draftFrameCss = frameCssRejected ? '' : editFrameCss.trim();
  const draftBorderUrl = draftFrameUrl || file?.frame?.imageUrl || null;
  const draftBorderWidth = Number(editFrameWidth) || 18;
  const draftBorderSlice = Number(editFrameSlice) || 22;
  const draftBorderStyle: CSSProperties | undefined =
    editFrameMode === 'image' && draftBorderUrl
      ? {
          borderWidth: `${draftBorderWidth}px`,
          borderStyle: 'solid',
          borderColor: 'transparent',
          borderImage: `url("${draftBorderUrl}") ${draftBorderSlice}% / ${draftBorderWidth}px stretch`,
        }
      : undefined;

  useEffect(() => {
    setShortLink(null);
    setShortBusy(false);
    setCopiedShort(false);
    setEditOpen(false);
    setEditError('');
    setQuarantineOpen(false);
    setQuarantineReason('');
  }, [file?.id]);

  function openEdit() {
    if (!file) return;
    setEditName(file.originalName);
    setEditExpiry('keep');
    setEditViews(String(file.maxViews || 0));
    setEditPassword('');
    setEditRemovePassword(false);
    setEditFolder(file.folderId || '');
    setEditFrameMode(file.frame?.mode || 'none');
    setEditFrameCss(file.frame?.css || '');
    setEditFrameSlice(String(file.frame?.slice ?? 22));
    setEditFrameWidth(String(file.frame?.width ?? 18));
    setEditFrameFile(null);
    setEditCaption(file.frame?.caption || '');
    setEditPageCss(file.frame?.pageCss || '');
    setEditError('');
    setEditOpen(true);
  }

  async function saveEdit(event: React.FormEvent) {
    event.preventDefault();
    if (!file || editBusy) return;
    setEditBusy(true);
    setEditError('');
    try {
      const body: Record<string, unknown> = {
        originalName: editName.trim(),
        maxViews: Number(editViews) || 0,
      };
      if (editExpiry !== 'keep') body.deletesAt = editExpiry === 'never' ? null : editExpiry;
      if (editRemovePassword) body.password = '';
      else if (editPassword) body.password = editPassword;
      if (isOwner) body.folderId = editFolder;
      const frameMode = supportsFrame ? editFrameMode : 'none';
      if (frameMode === 'image' && !file.frame?.imageUrl && !editFrameFile) {
        setEditError('Choose a border image before saving.');
        setEditBusy(false);
        return;
      }
      body.frame = {
        // Empty custom CSS would save as an invisible frame; treat it as off.
        mode: frameMode === 'css' && !editFrameCss.trim() ? 'none' : frameMode,
        css: supportsFrame ? editFrameCss : '',
        slice: Number(editFrameSlice) || 22,
        width: Number(editFrameWidth) || 18,
        pageCss: editPageCss,
        caption: editCaption,
      };
      let next: FileItem;
      if (frameMode === 'image' && editFrameFile) {
        const form = new FormData();
        form.append('file', editFrameFile);
        const uploaded = await api.postForm<{ file: FileItem }>(`/api/files/${file.id}/frame`, form);
        next = uploaded.file;
      }
      const result = await api.patch<{ file: FileItem }>(`/api/files/${file.id}`, body);
      next = result.file;
      onUpdated(next);
      setEditFrameFile(null);
      setEditOpen(false);
      notify({ title: 'File settings updated' });
    } catch (caught) {
      setEditError(caught instanceof ApiError ? caught.message : 'Could not update file settings');
    } finally {
      setEditBusy(false);
    }
  }

  async function removeFrameImage() {
    if (!file || frameBusy) return;
    setFrameBusy(true);
    setEditError('');
    try {
      const result = await api.delete<{ file: FileItem }>(`/api/files/${file.id}/frame`);
      onUpdated(result.file);
      setEditFrameMode('none');
      setEditFrameFile(null);
      notify({ title: 'Border image removed' });
    } catch (caught) {
      setEditError(caught instanceof ApiError ? caught.message : 'Could not remove the border image');
    } finally {
      setFrameBusy(false);
    }
  }

  async function toggleQuarantine() {
    if (!file || quarantineBusy) return;
    setQuarantineBusy(true);
    try {
      const result = file.quarantined
        ? await api.delete<{ file: FileItem }>(`/api/admin/files/${file.id}/quarantine`)
        : await api.post<{ file: FileItem }>(`/api/admin/files/${file.id}/quarantine`, {
            reason: quarantineReason.trim(),
          });
      onUpdated(result.file);
      setQuarantineOpen(false);
      setQuarantineReason('');
      notify({
        title: file.quarantined ? 'File released' : 'File quarantined',
        description: file.quarantined
          ? 'The owner can see and share this file again.'
          : 'Hidden from the owner and public links until you release it.',
      });
    } catch (caught) {
      notify({
        title: 'Could not update quarantine',
        description: caught instanceof ApiError ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setQuarantineBusy(false);
    }
  }

  async function shorten() {    if (!file) return;
    setShortBusy(true);
    try {
      const result = await api.post<{ link: ShortLink }>('/api/short-links', { url: file.shareUrl || file.url });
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
    <>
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
            {frame?.mode === 'css' ? (
              <style>{`.${frameClass}{${frame.css}}`}</style>
            ) : null}
            {file.kind === 'image' ? (
              <div
                className={cn('relative', frame && 'max-h-[58vh]', frame?.mode === 'css' && frameClass)}
                style={frameWrapperStyle}
              >
                <img
                  src={file.url}
                  alt={file.originalName}
                  className={cn(
                    'relative block max-h-[58vh] w-auto max-w-full object-contain',
                    !frame && 'rounded-lg shadow-2xl shadow-black/50',
                  )}
                />
              </div>
            ) : file.kind === 'video' ? (
              <div
                className={cn('relative w-full max-w-full', frame?.mode === 'css' && frameClass)}
                style={frameWrapperStyle}
              >
                <video
                  src={file.url}
                  poster={file.thumbnailUrl || undefined}
                  controls
                  className={cn(
                    'relative max-h-[58vh] w-full max-w-full object-contain',
                    !frame && 'rounded-lg bg-black shadow-2xl shadow-black/50',
                  )}
                />
              </div>
            ) : file.kind === 'audio' ? (
              <div className="relative w-full max-w-sm rounded-2xl border border-border/50 bg-card/80 p-5 text-center">
                <div className="mx-auto grid size-14 place-items-center rounded-2xl bg-primary/15 text-primary">
                  <FileAudio className="size-6" aria-hidden="true" />
                </div>
                <p className="mt-3 truncate text-sm font-medium">{file.originalName}</p>
                <audio src={file.url} controls className="mt-4 w-full" />
              </div>
            ) : file.mime === 'application/pdf' ? (
              <div className="relative flex h-[62vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-border/50 bg-card/80 shadow-2xl shadow-black/40">
                <div className="flex shrink-0 items-center gap-2 border-b border-border/40 bg-card/90 px-3 py-2">
                  <span className="inline-grid min-w-11 place-items-center rounded-md border border-primary/30 bg-primary/15 px-2 py-1 text-[10px] font-extrabold tracking-[0.12em] text-primary">
                    PDF
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">{file.originalName}</p>
                    <p className="text-2xs text-muted-foreground">
                      {formatBytes(file.size)} · Embedded viewer
                    </p>
                  </div>
                  <a
                    href={file.url}
                    target="_blank"
                    rel="noreferrer"
                    className={buttonStyles({ variant: 'outline', size: 'sm' })}
                  >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    Open
                  </a>
                </div>
                <iframe
                  src={`${file.url}#toolbar=1&navpanes=0&view=FitH`}
                  title={file.originalName}
                  className="min-h-0 w-full flex-1 border-0 bg-white"
                />
              </div>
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
                {file.quarantined ? (
                  <Badge variant="destructive">
                    <ShieldAlert className="size-3" aria-hidden="true" />
                    Quarantined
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
                  href={file.previewUrl || file.url}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonStyles({ variant: 'outline', size: 'sm' })}
                >
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  {file.previewUrl ? 'Open preview' : 'Open file'}
                </a>
                <CopyButton
                  value={file.rawUrl || file.url}
                  label="Copy raw link"
                  variant="outline"
                  size="sm"
                  className="w-full"
                />
                {file.previewUrl ? (
                  <CopyButton
                    value={file.previewUrl}
                    label="Copy preview link"
                    variant="outline"
                    size="sm"
                    className="w-full"
                  />
                ) : null}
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
                <Button type="button" variant="outline" size="sm" onClick={openEdit}>
                  <Pencil className="size-3.5" aria-hidden="true" />
                  Edit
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
                {isAdmin ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setQuarantineOpen((open) => !open)}
                    disabled={quarantineBusy}
                  >
                    {file.quarantined ? (
                      <ShieldCheck className="size-3.5" aria-hidden="true" />
                    ) : (
                      <ShieldAlert className="size-3.5" aria-hidden="true" />
                    )}
                    {file.quarantined ? 'Release' : 'Quarantine'}
                  </Button>
                ) : null}
              </div>

              {isAdmin && quarantineOpen ? (
                <div className="mt-2 rounded-lg border border-warning/25 bg-warning/[0.06] p-2.5">
                  {file.quarantined ? (
                    <p className="text-2xs leading-relaxed text-muted-foreground">
                      Release this file so the owner and public links can reach it again.
                    </p>
                  ) : (
                    <>
                      <Label htmlFor="quarantine-reason">Reason (optional)</Label>
                      <Input
                        id="quarantine-reason"
                        value={quarantineReason}
                        onChange={(event) => setQuarantineReason(event.target.value.slice(0, 500))}
                        placeholder="Why is this file being reviewed?"
                        className="mt-1.5 h-8 text-xs"
                      />
                    </>
                  )}
                  <div className="mt-2 flex justify-end gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setQuarantineOpen(false)}
                      disabled={quarantineBusy}
                    >
                      Cancel
                    </Button>
                    <Button type="button" size="sm" onClick={toggleQuarantine} disabled={quarantineBusy}>
                      {quarantineBusy ? (
                        <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : file.quarantined ? (
                        <ShieldCheck className="size-3.5" aria-hidden="true" />
                      ) : (
                        <ShieldAlert className="size-3.5" aria-hidden="true" />
                      )}
                      {file.quarantined ? 'Release file' : 'Quarantine file'}
                    </Button>
                  </div>
                </div>
              ) : null}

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
                {file.frame ? (
                  <DetailRow
                    icon={Frame}
                    label="Preview page"
                    value={
                      file.frame.mode === 'image'
                        ? 'Border image'
                        : file.frame.mode === 'css'
                          ? 'Custom border'
                          : 'Customized'
                    }
                  />
                ) : null}
                <DetailRow icon={FileImage} label="Stored as" value={file.name} mono />
                {file.uploadIp ? <DetailRow icon={ShieldCheck} label="Upload IP" value={file.uploadIp} mono /> : null}
                {file.viaPublic ? <DetailRow icon={ShieldCheck} label="Source" value="Public upload" /> : null}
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

    <Modal
      open={editOpen}
      onClose={() => setEditOpen(false)}
      title="Edit file"
      description={file ? `${file.originalName} · changes apply immediately` : ''}
      className="max-w-5xl"
      bodyClassName="p-0"
    >
      <form onSubmit={saveEdit} className="grid lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="space-y-6 p-5">
          <EditSection title="File" description="Name shown on previews and downloads.">
            <div>
              <Label htmlFor="edit-original-name">Display / download name</Label>
              <Input id="edit-original-name" value={editName} onChange={(event) => setEditName(event.target.value)} required />
            </div>
            {isOwner ? (
              <div>
                <Label htmlFor="edit-folder">Folder</Label>
                <Select id="edit-folder" value={editFolder} onChange={(event) => setEditFolder(event.target.value)}>
                  <option value="">No folder</option>
                  {folders.map((folder) => (
                    <option key={folder.id} value={folder.id}>{folder.name}</option>
                  ))}
                </Select>
              </div>
            ) : null}
          </EditSection>

          <EditSection title="Access & sharing" description="How long the link lives and who can open it.">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="edit-expiry">Expiration</Label>
                <Select id="edit-expiry" value={editExpiry} onChange={(event) => setEditExpiry(event.target.value)}>
                  <option value="keep">Keep current</option>
                  <option value="never">Never</option>
                  <option value="1h">1 hour</option>
                  <option value="1d">1 day</option>
                  <option value="7d">7 days</option>
                  <option value="30d">30 days</option>
                </Select>
              </div>
              <div>
                <Label htmlFor="edit-max-views" hint="0 = unlimited">Max views</Label>
                <Input id="edit-max-views" type="number" min={0} value={editViews} onChange={(event) => setEditViews(event.target.value)} />
              </div>
            </div>
            <div>
              <Label htmlFor="edit-password" hint={file?.protected ? 'Currently protected' : 'Optional'}>
                {file?.protected ? 'New password' : 'Password'}
              </Label>
              <Input
                id="edit-password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                value={editPassword}
                onChange={(event) => setEditPassword(event.target.value)}
                placeholder={file?.protected ? 'Leave blank to keep current' : 'Optional password'}
                disabled={editRemovePassword}
              />
            </div>
            {file?.protected ? (
              <label className="flex items-center justify-between gap-3 rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
                <span className="text-xs font-medium">Remove password protection</span>
                <Switch checked={editRemovePassword} onCheckedChange={setEditRemovePassword} label="Remove password" />
              </label>
            ) : null}
          </EditSection>

          <EditSection
            title="Preview page"
            description="Customize what visitors see at the preview link."
            action={
              file?.frame || editCaption || editPageCss ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setEditCaption('');
                    setEditPageCss('');
                    setEditFrameMode('none');
                    setEditFrameCss('');
                    setEditFrameFile(null);
                  }}
                >
                  Reset
                </Button>
              ) : null
            }
          >
            <div>
              <Label htmlFor="edit-caption" hint={`${editCaption.length}/500`}>Description</Label>
              <Textarea
                id="edit-caption"
                value={editCaption}
                onChange={(event) => setEditCaption(event.target.value)}
                rows={3}
                maxLength={500}
                className="min-h-16"
                placeholder="A note shown under the file on its preview page."
              />
            </div>

            <div className="rounded-xl border border-border/40 bg-input/15 p-3">
              <Label hint="optional">Page style</Label>
              <div className="flex flex-wrap gap-1.5">
                {PAGE_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setEditPageCss(preset.css)}
                    className={cn(
                      'rounded-full border px-2.5 py-1 text-2xs font-medium transition-colors',
                      editPageCss === preset.css
                        ? 'border-primary/40 bg-primary/15 text-primary'
                        : 'border-border/50 bg-background/40 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                    )}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <Textarea
                value={editPageCss}
                onChange={(event) => setEditPageCss(event.target.value)}
                rows={2}
                className="mt-2 min-h-12 font-mono text-[11px]"
                placeholder="--bg:#0b0d16; background: linear-gradient(...); color: #e8ecf8;"
                aria-label="Custom page CSS"
              />
              <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
                Declarations for the page body. Theme variables <code>--bg</code>, <code>--fg</code>,{' '}
                <code>--muted</code>, <code>--card</code> and <code>--line</code> are respected.
              </p>
              {pageCssRejected ? (
                <p className="mt-1 text-2xs text-warning">Braces, selectors, @-rules and angle brackets are not allowed.</p>
              ) : null}
            </div>

            <div className="rounded-xl border border-border/40 bg-input/15 p-3">
              <div className="flex items-center justify-between gap-2">
                <Label className="mb-0">Border</Label>
                {!supportsFrame ? <span className="text-2xs text-muted-foreground">Images & video</span> : null}
              </div>
              {supportsFrame ? (
                <div className="mt-2 space-y-2">
                  <Segmented
                    value={editFrameMode}
                    onChange={(value) => setEditFrameMode(value as 'none' | 'css' | 'image')}
                    options={[
                      { value: 'none', label: 'None' },
                      { value: 'css', label: 'Custom CSS' },
                      { value: 'image', label: 'Border image' },
                    ]}
                  />
                  {editFrameMode === 'css' ? (
                    <div className="space-y-2">
                      <div className="flex flex-wrap gap-1.5">
                        {FRAME_PRESETS.map((preset) => (
                          <button
                            key={preset.label}
                            type="button"
                            onClick={() => setEditFrameCss(preset.css)}
                            className={cn(
                              'rounded-full border px-2.5 py-1 text-2xs font-medium transition-colors',
                              editFrameCss === preset.css
                                ? 'border-primary/40 bg-primary/15 text-primary'
                                : 'border-border/50 bg-background/40 text-muted-foreground hover:border-primary/40 hover:text-foreground',
                            )}
                          >
                            {preset.label}
                          </button>
                        ))}
                      </div>
                      <Textarea
                        value={editFrameCss}
                        onChange={(event) => setEditFrameCss(event.target.value)}
                        rows={3}
                        className="min-h-16 font-mono text-[11px]"
                        placeholder="border: 2px solid #e9a24b; border-radius: 16px; padding: 10px;"
                        aria-label="Custom frame CSS"
                      />
                      {frameCssRejected ? (
                        <p className="text-2xs text-warning">Braces, selectors, @-rules and angle brackets are not allowed.</p>
                      ) : null}
                    </div>
                  ) : null}
                  {editFrameMode === 'image' ? (
                    <div className="space-y-2">
                      <input
                        type="file"
                        accept="image/png,image/webp,image/jpeg"
                        onChange={(event) => setEditFrameFile(event.target.files?.[0] || null)}
                        className="block w-full cursor-pointer rounded-lg border border-border/50 bg-background/40 px-2.5 py-2 text-2xs text-muted-foreground file:mr-2 file:rounded-md file:border-0 file:bg-secondary file:px-2 file:py-1 file:text-2xs file:font-medium file:text-foreground"
                      />
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <Label htmlFor="edit-frame-slice" hint="%">Corner slice</Label>
                          <Input
                            id="edit-frame-slice"
                            type="number"
                            min={1}
                            max={50}
                            value={editFrameSlice}
                            onChange={(event) => setEditFrameSlice(event.target.value)}
                          />
                        </div>
                        <div>
                          <Label htmlFor="edit-frame-width" hint="px">Border width</Label>
                          <Input
                            id="edit-frame-width"
                            type="number"
                            min={1}
                            max={200}
                            value={editFrameWidth}
                            onChange={(event) => setEditFrameWidth(event.target.value)}
                          />
                        </div>
                      </div>
                      <p className="text-2xs leading-relaxed text-muted-foreground">
                        PNG or WebP with transparency works best. Corners are sliced so the frame keeps its shape.
                      </p>
                      {file?.frame?.imageUrl ? (
                        <div className="flex items-center justify-between gap-2 rounded-lg border border-border/40 bg-background/30 px-2.5 py-2">
                          <span className="truncate text-2xs text-muted-foreground">Current border image is set</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                            onClick={() => void removeFrameImage()}
                            disabled={frameBusy}
                          >
                            Remove
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : (
                <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
                  Borders are available for images and videos. Descriptions and page styling apply to every file.
                </p>
              )}
            </div>
          </EditSection>

          {editError ? <p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{editError}</p> : null}

          <div className="flex justify-end gap-2 border-t border-border/40 pt-4">
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditOpen(false)} disabled={editBusy}>Cancel</Button>
            <Button type="submit" size="sm" disabled={editBusy}>
              {editBusy ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : null}
              Save changes
            </Button>
          </div>
        </div>

        <aside className="hidden border-t border-border/40 bg-background/30 lg:block lg:border-l lg:border-t-0">
          <div className="sticky top-0 space-y-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="eyebrow">Live preview</span>
              {file?.previewUrl ? (
                <a
                  href={file.previewUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-2xs font-medium text-primary hover:underline"
                >
                  <ExternalLink className="size-3" aria-hidden="true" />
                  Open
                </a>
              ) : null}
            </div>
            {file ? (
              <div className="overflow-hidden rounded-xl border border-border/50 bg-background p-4">
                {draftPageCss ? <style>{`.pv-page{${draftPageCss}}`}</style> : null}
                {editFrameMode === 'css' && draftFrameCss ? <style>{`.pv-frame{${draftFrameCss}}`}</style> : null}
                <div className="pv-page rounded-lg bg-background p-2">
                  <div
                    className={cn('pv-frame mx-auto w-fit max-w-full', editFrameMode === 'image' && !draftBorderUrl ? 'opacity-40' : '')}
                    style={draftBorderStyle}
                  >
                    {file.kind === 'image' ? (
                      <img src={file.url} alt="" className="block max-h-56 w-auto max-w-full object-contain" />
                    ) : file.kind === 'video' ? (
                      <video
                        src={file.url}
                        poster={file.thumbnailUrl || undefined}
                        muted
                        playsInline
                        className="block max-h-56 w-full rounded-md bg-black"
                      />
                    ) : (
                      <div className="grid h-40 w-40 place-items-center rounded-md border border-border/40 bg-secondary/40 text-2xs uppercase tracking-wider text-muted-foreground">
                        {kindLabel(file.kind)}
                      </div>
                    )}
                  </div>
                  {editCaption.trim() ? (
                    <p className="mt-3 whitespace-pre-line text-center text-[11px] leading-relaxed text-muted-foreground">
                      {editCaption}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}
            <p className="text-2xs leading-relaxed text-muted-foreground">
              Approximate preview. The saved page also includes the site header, file details, and the
              viewer chrome for PDFs.
            </p>
          </div>
        </aside>
      </form>
    </Modal>
    </>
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

function EditSection({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-xs font-semibold text-foreground">{title}</h3>
          {description ? (
            <p className="mt-0.5 text-2xs leading-relaxed text-muted-foreground">{description}</p>
          ) : null}
        </div>
        {action}
      </div>
      <div className="space-y-3">{children}</div>
    </section>
  );
}
