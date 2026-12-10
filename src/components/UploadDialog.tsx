import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock,
  Eye,
  FileArchive,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  FolderOpen,
  Layers,
  LoaderCircle,
  LockKeyhole,
  ShieldCheck,
  Tag,
  UploadCloud,
  Wand2,
  X,
} from 'lucide-react';
import { compressImageFile, uploadFile, ApiError } from '../lib/api';
import type { FileItem, Folder, UploadOptions, UserPreferences } from '../lib/types';
import { cn, formatBytes } from '../lib/utils';
import { Badge, Button, Input, Label, Modal, Select } from './ui';

type UploadState = {
  key: string;
  file: File;
  progress: number;
  status: 'queued' | 'uploading' | 'done' | 'error';
  error?: string;
  compressed?: { before: number; after: number };
};

function fileIcon(type: string) {
  if (type.startsWith('image/')) return FileImage;
  if (type.startsWith('video/')) return FileVideo;
  if (type.startsWith('audio/')) return FileAudio;
  if (type.includes('zip') || type.includes('rar') || type.includes('tar')) return FileArchive;
  return FileText;
}

function keyFor(file: File, index: number) {
  return `${file.name}:${file.size}:${file.lastModified}:${index}`;
}

export function UploadDialog({
  open,
  initialFiles,
  folders,
  chunkSize,
  maxUploadBytes,
  defaults,
  supportsEncryption,
  onClose,
  onComplete,
}: {
  open: boolean;
  initialFiles: File[];
  folders: Folder[];
  chunkSize: number;
  maxUploadBytes: number;
  defaults: UserPreferences;
  supportsEncryption?: boolean;
  onClose: () => void;
  onComplete: (files: FileItem[]) => void;
}) {
  const [items, setItems] = useState<UploadState[]>([]);
  const [expiry, setExpiry] = useState('');
  const [maxViews, setMaxViews] = useState('');
  const [password, setPassword] = useState('');
  const [folderId, setFolderId] = useState('');
  const [filenameMode, setFilenameMode] = useState<'random' | 'original'>('random');
  const [stripMetadata, setStripMetadata] = useState(true);
  const [encrypt, setEncrypt] = useState(false);
  const [compress, setCompress] = useState<'off' | 'balanced' | 'small'>('off');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setItems(
      initialFiles.map((file, index) => ({
        key: keyFor(file, index),
        file,
        progress: 0,
        status: 'queued',
      })),
    );
    setError('');
    setBusy(false);
    setExpiry(defaults.default_expiry || '');
    setMaxViews(defaults.default_max_views ? String(defaults.default_max_views) : '');
    setPassword('');
    setFolderId(defaults.default_folder_id || '');
    setFilenameMode(defaults.filename_mode === 'original' ? 'original' : 'random');
    setStripMetadata(defaults.strip_metadata !== false);
    setEncrypt(defaults.encrypt_uploads === true);
    setCompress(['balanced', 'small'].includes(defaults.compress_images) ? defaults.compress_images : 'off');
  }, [open, initialFiles, defaults]);

  const totalBytes = useMemo(
    () => items.reduce((sum, item) => sum + item.file.size, 0),
    [items],
  );
  const tooLarge = items.filter((item) => item.file.size > maxUploadBytes);
  const overall = items.length
    ? Math.round(
        items.reduce((sum, item) => {
          if (item.status === 'done') return sum + 100;
          if (item.status === 'uploading') return sum + item.progress;
          return sum;
        }, 0) / items.length,
      )
    : 0;

  function addFiles(files: FileList | null) {
    if (!files) return;
    const additions = Array.from(files).map((file, index) => ({
      key: keyFor(file, items.length + index + 1),
      file,
      progress: 0,
      status: 'queued' as const,
    }));
    setItems((current) => [...current, ...additions]);
  }

  async function startUpload() {
    if (!items.length || busy) return;
    if (tooLarge.length) {
      setError(`Some files are larger than the ${formatBytes(maxUploadBytes)} server limit.`);
      return;
    }
    setError('');
    setBusy(true);
    const options: UploadOptions = {
      deletesAt: expiry || undefined,
      maxViews: Number(maxViews) || 0,
      password: password || undefined,
      folderId: folderId || null,
      filenameMode,
      stripMetadata,
      encrypt: supportsEncryption ? encrypt : undefined,
      compress,
    };
    const uploaded: FileItem[] = [];
    let failed = 0;

    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item.status === 'done') {
        continue;
      }
      setItems((current) =>
        current.map((entry, entryIndex) =>
          entryIndex === index ? { ...entry, status: 'uploading', progress: 0, error: undefined } : entry,
        ),
      );
      try {
        let file = item.file;
        let compressed: { before: number; after: number } | undefined;
        if (compress !== 'off' && file.type.startsWith('image/')) {
          const optimized = await compressImageFile(file, compress);
          if (optimized.compressed) {
            file = optimized.file;
            compressed = { before: optimized.before, after: optimized.after };
            setItems((current) =>
              current.map((entry, entryIndex) =>
                entryIndex === index ? { ...entry, compressed } : entry,
              ),
            );
          }
        }
        const result = await uploadFile(
          file,
          options,
          (progress) => {
            setItems((current) =>
              current.map((entry, entryIndex) =>
                entryIndex === index ? { ...entry, progress } : entry,
              ),
            );
          },
          chunkSize,
        );
        uploaded.push(...result.files);
        setItems((current) =>
          current.map((entry, entryIndex) =>
            entryIndex === index ? { ...entry, status: 'done', progress: 100 } : entry,
          ),
        );
      } catch (caught) {
        failed += 1;
        const message = caught instanceof ApiError ? caught.message : 'Upload failed';
        setItems((current) =>
          current.map((entry, entryIndex) =>
            entryIndex === index ? { ...entry, status: 'error', error: message } : entry,
          ),
        );
      }
    }

    setBusy(false);
    if (uploaded.length) {
      onComplete(uploaded);
    }
    if (failed) {
      setError(`${failed} file${failed === 1 ? '' : 's'} could not be uploaded.`);
    } else {
      onClose();
    }
  }

  const doneCount = items.filter((item) => item.status === 'done').length;
  const canClose = !busy;

  return (
    <Modal
      open={open}
      onClose={() => {
        if (canClose) onClose();
      }}
      title="Upload files"
      description={`${items.length} file${items.length === 1 ? '' : 's'} · ${formatBytes(totalBytes)}`}
      className="max-w-2xl"
      bodyClassName="p-0"
      footer={
        <>
          <span className="mr-auto hidden items-center gap-1.5 text-2xs text-muted-foreground sm:flex">
            <Layers className="size-3.5" aria-hidden="true" />
            Files over {formatBytes(chunkSize)} upload in chunks
          </span>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={startUpload}
            disabled={busy || !items.length || tooLarge.length > 0}
          >
            {busy ? (
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <UploadCloud className="size-3.5" aria-hidden="true" />
            )}
            {busy ? `Uploading ${doneCount}/${items.length}` : `Upload ${items.length || ''}`.trim()}
          </Button>
        </>
      }
    >
      <div className="border-b border-border/40 p-4">
        {busy ? (
          <div className="mb-3">
            <div className="mb-1.5 flex items-center justify-between text-2xs text-muted-foreground">
              <span>Overall progress</span>
              <span>{overall}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-300"
                style={{ width: `${overall}%` }}
              />
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          {items.map((item, index) => {
            const Icon = fileIcon(item.file.type);
            const chunked = item.file.size > chunkSize;
            return (
              <div
                key={item.key}
                className={cn(
                  'flex items-center gap-3 rounded-lg border px-2.5 py-2',
                  item.status === 'error'
                    ? 'border-destructive/30 bg-destructive/5'
                    : 'border-border/40 bg-input/20',
                )}
              >
                <div className="grid size-8 shrink-0 place-items-center rounded-md border border-border/40 bg-secondary/70 text-muted-foreground">
                  <Icon className="size-4" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-xs font-medium">{item.file.name}</p>
                    {chunked ? (
                      <Badge variant="outline" className="hidden xs:inline-flex">
                        Chunked
                      </Badge>
                    ) : null}
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-2xs text-muted-foreground">
                    <span>{formatBytes(item.file.size)}</span>
                    {item.status === 'uploading' ? (
                      <>
                        <span className="text-muted-foreground/50">·</span>
                        <span>{item.progress}%</span>
                      </>
                    ) : null}
                    {item.status === 'done' ? (
                      <span className="text-success">Uploaded</span>
                    ) : null}
                    {item.compressed ? (
                      <span className="text-success">
                        {formatBytes(item.compressed.before)} → {formatBytes(item.compressed.after)}
                      </span>
                    ) : null}
                    {item.error ? <span className="truncate text-destructive">{item.error}</span> : null}
                  </div>
                  {item.status === 'uploading' ? (
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-secondary">
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-200"
                        style={{ width: `${item.progress}%` }}
                      />
                    </div>
                  ) : null}
                </div>
                {!busy && item.status === 'queued' ? (
                  <button
                    type="button"
                    onClick={() => setItems((current) => current.filter((_, i) => i !== index))}
                    className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                    aria-label={`Remove ${item.file.name}`}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
                {item.status === 'done' ? (
                  <span className="grid size-7 shrink-0 place-items-center rounded-full bg-success/10 text-success">
                    <UploadCloud className="size-3.5" aria-hidden="true" />
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>

        {!busy ? (
          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              className="text-2xs font-medium text-primary hover:underline"
            >
              Add more files
            </button>
            <span className="text-2xs text-muted-foreground">Max {formatBytes(maxUploadBytes)} each</span>
            <input
              ref={inputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                addFiles(event.target.files);
                event.target.value = '';
              }}
            />
          </div>
        ) : null}

        {error ? (
          <p className="mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>

      <div className="grid gap-4 p-4 sm:grid-cols-2">
        <div>
          <Label htmlFor="upload-expiry" hint="Optional">
            <span className="flex items-center gap-1.5">
              <CalendarClock className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Expires after
            </span>
          </Label>
          <Select
            id="upload-expiry"
            value={expiry}
            onChange={(event) => setExpiry(event.target.value)}
            disabled={busy}
          >
            <option value="">Never</option>
            <option value="1h">1 hour</option>
            <option value="1d">1 day</option>
            <option value="7d">7 days</option>
            <option value="30d">30 days</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="upload-views" hint="0 = unlimited">
            <span className="flex items-center gap-1.5">
              <Eye className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Max views
            </span>
          </Label>
          <Input
            id="upload-views"
            type="number"
            min={0}
            max={1000000}
            placeholder="Unlimited"
            value={maxViews}
            onChange={(event) => setMaxViews(event.target.value)}
            disabled={busy}
          />
        </div>
        <div>
          <Label htmlFor="upload-folder" hint="Optional">
            <span className="flex items-center gap-1.5">
              <FolderOpen className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Folder
            </span>
          </Label>
          <Select
            id="upload-folder"
            value={folderId}
            onChange={(event) => setFolderId(event.target.value)}
            disabled={busy}
          >
            <option value="">No folder</option>
            {folders.map((folder) => (
              <option key={folder.id} value={folder.id}>
                {folder.name}
              </option>
            ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="upload-password" hint="Optional">
            <span className="flex items-center gap-1.5">
              <LockKeyhole className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Password
            </span>
          </Label>
          <Input
            id="upload-password"
            type="password"
            autoComplete="new-password"
            minLength={8}
            placeholder="At least 8 characters"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={busy}
          />
        </div>
      </div>

      <div className="grid gap-3 border-t border-border/40 p-4 sm:grid-cols-3">
        <div>
          <Label htmlFor="upload-name-mode" hint="Storage name">
            <span className="flex items-center gap-1.5">
              <Tag className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Filename
            </span>
          </Label>
          <Select id="upload-name-mode" value={filenameMode} onChange={(event) => setFilenameMode(event.target.value as 'random' | 'original')} disabled={busy}>
            <option value="random">Random name</option>
            <option value="original">Original filename</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="upload-compress" hint="Images only">
            <span className="flex items-center gap-1.5">
              <Wand2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Compress images
            </span>
          </Label>
          <Select id="upload-compress" value={compress} onChange={(event) => setCompress(event.target.value as 'off' | 'balanced' | 'small')} disabled={busy}>
            <option value="off">Off — original quality</option>
            <option value="balanced">Balanced — WebP 82%</option>
            <option value="small">Small — WebP 65%</option>
          </Select>
        </div>
        <label className="flex items-center justify-between gap-3 self-end rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
          <span>
            <span className="flex items-center gap-1.5 text-xs font-medium">
              <ShieldCheck className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Strip metadata
            </span>
            <span className="mt-0.5 block text-[10px] text-muted-foreground">Remove EXIF, GPS, and camera info.</span>
          </span>
          <input
            type="checkbox"
            checked={stripMetadata}
            onChange={(event) => setStripMetadata(event.target.checked)}
            disabled={busy}
            className="size-4 accent-[var(--primary)]"
            aria-label="Strip metadata from uploaded images"
          />
        </label>
        {supportsEncryption ? (
          <label className="flex items-center justify-between gap-3 self-end rounded-lg border border-border/40 bg-input/20 px-3 py-2.5">
            <span className="text-xs font-medium">Encrypt files at rest</span>
            <input
              type="checkbox"
              checked={encrypt}
              onChange={(event) => setEncrypt(event.target.checked)}
              disabled={busy}
              className="size-4 accent-[var(--primary)]"
            />
          </label>
        ) : null}
      </div>
    </Modal>
  );
}
