import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  CloudUpload,
  FileText,
  FolderOpen,
  LoaderCircle,
  XCircle,
} from 'lucide-react';
import { api, ApiError, uploadFolderDropFile } from '../lib/api';
import { formatBytes, formatDate } from '../lib/utils';
import { SpinnerBlock } from './ui';

interface DropFolder {
  id: string;
  name: string;
  owner: string;
  ownerUsername: string;
  open: boolean;
  reason: string | null;
  message: string | null;
  used: number;
  maxFiles: number;
  closesAt: string | null;
  maxUploadBytes: number;
}

interface QueueItem {
  id: string;
  name: string;
  size: number;
  progress: number;
  status: 'uploading' | 'done' | 'error';
  message?: string;
  url?: string;
}

export function DropPage({ token }: { token: string }) {
  const [folder, setFolder] = useState<DropFolder | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.get<{ folder: DropFolder }>(
        `/api/public/folders/${encodeURIComponent(token)}`,
      );
      setFolder(result.folder);
      setNotFound(false);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) setNotFound(true);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  async function uploadFiles(files: File[]) {
    if (!folder?.open || !files.length || busy) return;
    setBusy(true);
    for (const file of files) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      setQueue((current) => [
        ...current,
        { id, name: file.name, size: file.size, progress: 0, status: 'uploading' },
      ]);
      try {
        const result = await uploadFolderDropFile(token, file, (percent) => {
          setQueue((current) =>
            current.map((item) => (item.id === id ? { ...item, progress: percent } : item)),
          );
        });
        const uploaded = result.files[0];
        setQueue((current) =>
          current.map((item) =>
            item.id === id
              ? { ...item, progress: 100, status: 'done', url: uploaded?.url }
              : item,
          ),
        );
        setFolder((current) =>
          current
            ? {
                ...current,
                used: result.folder.uploadedFiles,
                maxFiles: result.folder.maxFiles,
                closesAt: result.folder.closesAt,
                open: result.folder.open,
                message: result.stopped || current.message,
              }
            : current,
        );
      } catch (caught) {
        const message = caught instanceof ApiError ? caught.message : 'Upload failed';
        setQueue((current) =>
          current.map((item) => (item.id === id ? { ...item, status: 'error', message } : item)),
        );
        if (/not accepting|expired|file limit|disabled/i.test(message)) {
          await load();
          break;
        }
      }
    }
    setBusy(false);
    if (inputRef.current) inputRef.current.value = '';
  }

  function accept(list: FileList | null) {
    if (!list?.length) return;
    void uploadFiles(Array.from(list));
  }

  if (loading) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background">
        <SpinnerBlock label="Loading upload folder…" />
      </div>
    );
  }

  if (notFound || !folder) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-background px-4">
        <div className="glass-card max-w-md rounded-2xl p-6 text-center">
          <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-destructive/25 bg-destructive/10 text-destructive">
            <XCircle className="size-5" aria-hidden="true" />
          </div>
          <h1 className="mt-4 text-xl font-semibold tracking-tight">Upload link unavailable</h1>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            This folder drop link does not exist or was revoked. Ask the folder owner for a new
            link.
          </p>
        </div>
      </div>
    );
  }

  const remaining = folder.maxFiles > 0 ? Math.max(0, folder.maxFiles - folder.used) : null;

  return (
    <div className="min-h-dvh bg-background">
      <div className="mx-auto w-full max-w-2xl px-4 py-8 sm:py-12">
        <div className="flex items-center gap-2.5">
          <span className="grid size-10 place-items-center rounded-xl bg-primary text-primary-foreground shadow-lg shadow-black/30">
            <FolderOpen className="size-5" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold tracking-tight">{folder.name}</p>
            <p className="text-2xs text-muted-foreground">
              Public upload folder · shared by @{folder.ownerUsername}
            </p>
          </div>
        </div>

        <section className="glass-card mt-5 rounded-2xl p-5">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">Drop files here</h1>
          <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {folder.open
              ? 'Anyone with this link can upload. Files are stored by the folder owner.'
              : folder.message || 'This folder is not accepting uploads right now.'}
          </p>

          <div className="mt-3 flex flex-wrap gap-2 text-2xs text-muted-foreground">
            <span className="rounded-full border border-border/50 bg-background/40 px-2.5 py-1">
              {folder.used} uploaded
              {folder.maxFiles > 0 ? ` / ${folder.maxFiles}` : ''}
            </span>
            {folder.maxFiles > 0 ? (
              <span className="rounded-full border border-border/50 bg-background/40 px-2.5 py-1">
                {remaining} slot{remaining === 1 ? '' : 's'} left
              </span>
            ) : null}
            <span className="rounded-full border border-border/50 bg-background/40 px-2.5 py-1">
              Up to {formatBytes(folder.maxUploadBytes)} per file
            </span>
            {folder.closesAt ? (
              <span className="rounded-full border border-border/50 bg-background/40 px-2.5 py-1">
                Closes {formatDate(folder.closesAt)}
              </span>
            ) : null}
          </div>

          {folder.open ? (
            <>
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  accept(event.dataTransfer.files);
                }}
                disabled={busy}
                className={`mt-5 flex w-full flex-col items-center justify-center rounded-2xl border border-dashed px-5 py-10 text-center transition-all ${
                  dragging
                    ? 'border-primary bg-primary/10'
                    : 'border-border/70 bg-background/35 hover:border-primary/45 hover:bg-primary/[0.04]'
                } ${busy ? 'cursor-wait opacity-70' : ''}`}
              >
                <span className="grid size-14 place-items-center rounded-2xl border border-primary/20 bg-primary/10 text-primary">
                  {busy ? (
                    <LoaderCircle className="size-6 animate-spin" aria-hidden="true" />
                  ) : (
                    <CloudUpload className="size-6" aria-hidden="true" />
                  )}
                </span>
                <span className="mt-4 text-sm font-semibold">
                  {busy ? 'Uploading…' : 'Drop files or click to browse'}
                </span>
                <span className="mt-1 text-xs text-muted-foreground">
                  Multiple files are uploaded one at a time
                </span>
              </button>
              <input
                ref={inputRef}
                type="file"
                multiple
                className="sr-only"
                onChange={(event) => accept(event.target.files)}
              />
            </>
          ) : (
            <div className="mt-5 rounded-xl border border-warning/25 bg-warning/[0.06] px-4 py-5 text-center">
              <p className="text-sm font-medium text-warning">Uploads closed</p>
              <p className="mt-1 text-2xs text-muted-foreground">
                {folder.message || 'This folder is not accepting uploads right now.'}
              </p>
            </div>
          )}
        </section>

        {queue.length ? (
          <section className="glass-card mt-4 rounded-2xl">
            <div className="border-b border-border/40 px-4 py-3">
              <h2 className="text-xs font-semibold">This session</h2>
            </div>
            <ul className="divide-y divide-border/30">
              {queue.map((item) => (
                <li key={item.id} className="flex items-center gap-3 px-4 py-2.5">
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-border/40 bg-secondary/40">
                    {item.status === 'done' ? (
                      <Check className="size-3.5 text-success" aria-hidden="true" />
                    ) : item.status === 'error' ? (
                      <XCircle className="size-3.5 text-destructive" aria-hidden="true" />
                    ) : (
                      <FileText className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">{item.name}</p>
                    <p className="text-2xs text-muted-foreground">
                      {item.status === 'error'
                        ? item.message
                        : item.status === 'done'
                          ? 'Uploaded'
                          : `${formatBytes(item.size)} · ${item.progress}%`}
                    </p>
                    {item.status === 'uploading' ? (
                      <div className="mt-1 h-1 overflow-hidden rounded-full bg-secondary/60">
                        <div
                          className="h-full rounded-full bg-primary transition-[width]"
                          style={{ width: `${item.progress}%` }}
                        />
                      </div>
                    ) : null}
                  </div>
                  {item.url ? (
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer"
                      className="grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                      aria-label={`Open ${item.name}`}
                    >
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </a>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <p className="mt-5 text-center text-2xs text-muted-foreground">
          Powered by Nimbus · files may be removed by the administrator
        </p>
      </div>
    </div>
  );
}
