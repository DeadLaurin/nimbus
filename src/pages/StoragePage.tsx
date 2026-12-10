import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, Download, Eye, File, Folder, HardDrive, KeyRound, LayoutGrid, Link2, List, LoaderCircle, Pencil, Plus, Search, Settings, Trash2, Upload, Users, X } from 'lucide-react';
import { Button, ConfirmDialog, Input, Label, Modal, Select, SpinnerBlock, Switch, useToast } from '../components/ui';
import { api } from '../lib/api';
import type { User } from '../lib/types';
import { cn, copyText, formatBytes, formatDate } from '../lib/utils';

interface Vault {
  id: string;
  name: string;
  role: 'owner' | 'editor' | 'viewer';
  encrypted: boolean;
  quotaBytes: number;
  usedBytes: number;
}

interface Entry {
  id: string | null;
  path: string;
  isDirectory: boolean;
  size: number;
  contentType: string;
  updatedAt: string;
  sourceKey: string | null;
  displayName: string | null;
}

interface Connection {
  id: string;
  name: string;
  keyPrefix: string;
  pathPrefix: string;
  read: boolean;
  write: boolean;
  delete: boolean;
  expiresAt: string | null;
}

type Editor =
  | { kind: 'new-vault' }
  | { kind: 'vault'; vault: Vault }
  | { kind: 'folder' }
  | { kind: 'move'; entry: Entry };

const endpoint = '/api/storage/vaults';
const basename = (path: string) => path.split('/').at(-1) || '';
const message = (err: unknown) => err instanceof Error ? err.message : 'The request failed.';
const fileUrl = (vault: Vault, entry: Entry) => `${endpoint}/${vault.id}/entries/${entry.id}/content`;
const supportedImage = (type: string) => ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'].includes(type);
const previewable = (type: string) => supportedImage(type) || ['application/pdf', 'text/plain'].includes(type)
  || type.startsWith('video/') || type.startsWith('audio/');

export default function StoragePage({ user, baseUrl }: { user: User; baseUrl: string }) {
  const { notify } = useToast();
  const [vaults, setVaults] = useState<Vault[]>([]);
  const [selected, setSelected] = useState('');
  const [vaultError, setVaultError] = useState('');
  const [loadingVaults, setLoadingVaults] = useState(true);
  const [folder, setFolder] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loadingEntries, setLoadingEntries] = useState(false);
  const [entryError, setEntryError] = useState('');
  const [revision, setRevision] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [view, setView] = useState<'list' | 'gallery'>(() =>
    typeof window !== 'undefined' && window.localStorage.getItem('nimbus.storage.view') === 'gallery' ? 'gallery' : 'list',
  );
  function changeView(nextView: 'list' | 'gallery') {
    setView(nextView);
    try {
      window.localStorage.setItem('nimbus.storage.view', nextView);
    } catch {}
  }
  const [busy, setBusy] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ current: number; total: number; name: string } | null>(null);
  const working = useRef(false);
  const listing = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [remove, setRemove] = useState<Entry | Vault | null>(null);
  const [preview, setPreview] = useState<Entry | null>(null);
  const [connections, setConnections] = useState(false);
  const [members, setMembers] = useState(false);
  const vault = vaults.find((item) => item.id === selected);
  const writable = Boolean(vault && vault.role !== 'viewer');
  const admin = user.role === 'admin';
  const base = `${endpoint}/${selected}`;
  const breadcrumbs = folder ? folder.split('/') : [];
  const previewableEntries = entries.filter((item) => !item.isDirectory && previewable(item.contentType));
  const previewIndex = preview ? previewableEntries.findIndex((item) => item.path === preview.path) : -1;
  const filesUrl = (cursor?: string) => {
    const query = new URLSearchParams({ recursive: filter ? 'true' : 'false', prefix: folder, search: filter });
    if (cursor) query.set('after', cursor);
    return `${base}/entries?${query}`;
  };

  function showFolder(path: string, force = false) {
    if (!force && path === folder && !filter) return;
    ++listing.current;
    setFolder(path);
    setSearch('');
    setFilter('');
    setEntries([]);
    setNext(null);
    setEntryError('');
    setLoadingEntries(true);
  }

  function selectVault(id: string) {
    if (id === selected) return;
    setSelected(id);
    showFolder('', true);
    setConnections(false);
    setMembers(false);
    setPreview(null);
  }

  useEffect(() => {
    if (!preview || previewIndex < 0) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'ArrowLeft' && previewIndex > 0) {
        setPreview(previewableEntries[previewIndex - 1]);
      } else if (event.key === 'ArrowRight' && previewIndex < previewableEntries.length - 1) {
        setPreview(previewableEntries[previewIndex + 1]);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview, previewIndex, previewableEntries]);

  useEffect(() => {
    let current = true;
    api.get<{ vaults: Vault[] }>(endpoint).then((result) => {
      if (!current) return;
      setVaults(result.vaults);
      setSelected((value) => result.vaults.some((item) => item.id === value) ? value : result.vaults[0]?.id || '');
      setVaultError('');
    }).catch((error: unknown) => {
      if (current) setVaultError(message(error));
    }).finally(() => { if (current) setLoadingVaults(false); });
    return () => { current = false; };
  }, [revision]);

  useEffect(() => {
    const timer = window.setTimeout(() => setFilter(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!selected) return;
    const generation = ++listing.current;
    setLoadingEntries(true);
    setEntryError('');
    api.get<{ entries: Entry[]; next: string | null }>(filesUrl()).then((result) => {
      if (generation !== listing.current) return;
      setEntries(result.entries);
      setNext(result.next);
    }).catch((error: unknown) => {
      if (generation === listing.current) {
        setEntries([]);
        setNext(null);
        setEntryError(message(error));
      }
    }).finally(() => { if (generation === listing.current) setLoadingEntries(false); });
    return () => { ++listing.current; };
  }, [selected, folder, filter, revision]);

  async function more() {
    if (!next || loadingEntries) return;
    const generation = listing.current;
    setLoadingEntries(true);
    try {
      const result = await api.get<{ entries: Entry[]; next: string | null }>(filesUrl(next));
      if (generation !== listing.current) return;
      setEntries((previous) => [...previous, ...result.entries]);
      setNext(result.next);
    } catch (error) {
      if (generation === listing.current) setEntryError(message(error));
    } finally {
      if (generation === listing.current) setLoadingEntries(false);
    }
  }

  async function run(action: () => Promise<void>, refresh = true) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      notify({ title: message(error), tone: 'error' });
    } finally {
      if (refresh) setRevision((value) => value + 1);
      working.current = false;
      setBusy(false);
    }
  }

  function upload(files: File[]) {
    if (!writable || !files.length) return;
    void run(async () => {
      try {
        for (let index = 0; index < files.length; index++) {
          const file = files[index];
          setUploadProgress({ current: index + 1, total: files.length, name: file.name });
          const path = [folder, file.name].filter(Boolean).join('/');
          await api.putFile(`${base}/files?${new URLSearchParams({ path })}`, file);
        }
        notify({ title: files.length === 1 ? 'File uploaded' : `${files.length} files uploaded`, tone: 'success' });
      } finally {
        setUploadProgress(null);
      }
    });
  }

  function copyLink(entry: Entry) {
    void run(async () => {
      const { url } = await api.post<{ url: string }>(`${base}/entries/${entry.id}/share`, { expiresInSeconds: 900 });
      await copyText(url);
      notify({ title: 'Temporary link copied', description: 'Expires in 15 minutes.', tone: 'success' });
    }, false);
  }

  const newVault = !loadingVaults && admin ? (
    <Button size="sm" onClick={() => setEditor({ kind: 'new-vault' })}><Plus className="size-4" />New Vault</Button>
  ) : null;

  return (
    <main className="mx-auto w-full max-w-6xl px-3 py-6 sm:px-6 sm:py-8">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight"><HardDrive className="size-5 text-primary" aria-hidden="true" />Storage</h1>
        {newVault}
      </header>

      {loadingVaults ? <SpinnerBlock label="Loading Vaults…" /> : null}
      {vaultError ? <p role="alert" className="text-sm text-destructive">{vaultError}</p> : null}
      {!loadingVaults && !vaultError && !vaults.length ? (
        <div className="glass-card rounded-2xl p-8 text-center text-sm text-muted-foreground">No Vaults yet.</div>
      ) : null}

      {vault ? (
        <section
          className={cn('glass-card relative overflow-hidden rounded-2xl border border-border/50', dragging && 'ring-2 ring-primary')}
          onDragOver={writable ? (event) => {
            if (event.dataTransfer.types.includes('Files')) {
              event.preventDefault();
              setDragging(true);
            }
          } : undefined}
          onDragLeave={writable ? (event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
          } : undefined}
          onDrop={writable ? (event) => {
            event.preventDefault();
            setDragging(false);
            upload(Array.from(event.dataTransfer.files));
          } : undefined}
        >
          {dragging ? (
            <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center bg-background/80 backdrop-blur-xs">
              <div className="rounded-xl border border-primary/50 bg-card/95 px-5 py-4 text-center shadow-lg">
                <Upload className="mx-auto size-6 text-primary" aria-hidden="true" />
                <p className="mt-2 text-sm font-medium">Drop files to upload</p>
                <p className="text-xs text-muted-foreground">Into {folder ? `${vault.name}/${folder}` : vault.name}</p>
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/40 p-3 sm:p-4">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              {vaults.length <= 6 ? (
                <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Vault">
                  {vaults.map((item) => {
                    const active = item.id === selected;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => selectVault(item.id)}
                        className={cn(
                          'inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors',
                          active
                            ? 'border-primary/40 bg-primary/15 text-primary'
                            : 'border-border/50 bg-input/20 text-muted-foreground hover:bg-secondary hover:text-foreground',
                        )}
                      >
                        <span>{item.name}</span>
                        <span className="font-mono text-[10px] opacity-75">{formatBytes(item.usedBytes)}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="min-w-40">
                  <Select aria-label="Vault" value={selected} onChange={(event) => selectVault(event.target.value)}>
                    {vaults.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </Select>
                </div>
              )}
              {vault.quotaBytes || vault.encrypted ? (
                <span className="text-[11px] text-muted-foreground">
                  {vault.quotaBytes ? `${formatBytes(vault.usedBytes)} / ${formatBytes(vault.quotaBytes)}` : ''}
                  {vault.quotaBytes && vault.encrypted ? ' · ' : ''}
                  {vault.encrypted ? 'Encrypted' : ''}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {vault.role === 'owner' ? <>
                <Button size="sm" variant="outline" onClick={() => setConnections(true)}><KeyRound className="size-3.5" />Connections</Button>
                <Button size="icon" variant="ghost" aria-label="Vault members" onClick={() => setMembers(true)}><Users className="size-4" /></Button>
                <Button size="icon" variant="ghost" aria-label="Vault settings" onClick={() => setEditor({ kind: 'vault', vault })}><Settings className="size-4" /></Button>
              </> : null}
              {writable ? <>
                <Button size="sm" variant="outline" onClick={() => setEditor({ kind: 'folder' })} disabled={busy}><Folder className="size-3.5" />New folder</Button>
                <Button size="sm" onClick={() => fileInput.current?.click()} disabled={busy}>
                  {uploadProgress ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Upload className="size-3.5" />}
                  {uploadProgress ? `${uploadProgress.current}/${uploadProgress.total}` : 'Upload'}
                </Button>
                <input ref={fileInput} type="file" multiple hidden onChange={(event) => {
                  const picked = Array.from(event.target.files || []);
                  event.target.value = '';
                  upload(picked);
                }} />
              </> : null}
            </div>
          </div>

          {uploadProgress ? (
            <div className="flex items-center gap-2 border-b border-border/40 bg-primary/10 px-4 py-2 text-xs text-primary">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
              <span className="truncate">Uploading {uploadProgress.current} of {uploadProgress.total}: {uploadProgress.name}</span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/40 px-3 py-2 sm:px-4">
            <div className="flex min-w-0 items-center gap-1.5">
              {breadcrumbs.length ? (
                <button
                  type="button"
                  onClick={() => showFolder(breadcrumbs.slice(0, -1).join('/'))}
                  className="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                  aria-label="Go up one folder"
                  title="Up one folder"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
              <nav aria-label="Vault path" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
                <button type="button" className={cn('rounded px-1 hover:text-primary', !breadcrumbs.length && 'font-medium text-foreground')} onClick={() => showFolder('')}>{vault.name}</button>
                {breadcrumbs.map((segment, i) => <span className="flex min-w-0 items-center gap-1" key={breadcrumbs.slice(0, i + 1).join('/')}>
                  <ChevronRight className="size-3 text-muted-foreground" aria-hidden="true" />
                  <button
                    type="button"
                    className={cn('max-w-40 truncate rounded px-1 hover:text-primary', i === breadcrumbs.length - 1 && 'font-medium text-foreground')}
                    aria-current={i === breadcrumbs.length - 1 ? 'location' : undefined}
                    onClick={() => showFolder(breadcrumbs.slice(0, i + 1).join('/'))}
                  >{segment}</button>
                </span>)}
              </nav>
            </div>
            <div className="flex items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" aria-hidden="true" />
                <Input aria-label="Search this folder" placeholder="Search files…" value={search} onChange={(event) => setSearch(event.target.value)} className="h-9 w-44 pr-7 pl-8 text-xs sm:w-52" />
                {search ? (
                  <button
                    type="button"
                    onClick={() => { setSearch(''); setFilter(''); }}
                    className="absolute top-2 right-2 grid size-5 place-items-center rounded text-muted-foreground hover:text-foreground"
                    aria-label="Clear search"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <div className="inline-flex rounded-lg border border-border/50 bg-input/30 p-0.5" role="group" aria-label="File view mode">
                <button
                  type="button"
                  onClick={() => changeView('list')}
                  aria-pressed={view === 'list'}
                  aria-label="List view"
                  title="List view"
                  className={cn(
                    'grid size-7 place-items-center rounded-md transition-colors',
                    view === 'list' ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <List className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => changeView('gallery')}
                  aria-pressed={view === 'gallery'}
                  aria-label="Gallery view"
                  title="Gallery view"
                  className={cn(
                    'grid size-7 place-items-center rounded-md transition-colors',
                    view === 'gallery' ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <LayoutGrid className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          {entryError ? <p role="alert" className="p-4 text-sm text-destructive">{entryError}</p> : null}
          {!entries.length && loadingEntries ? <SpinnerBlock label="Loading files…" /> : null}
          {!entries.length && !loadingEntries && !entryError ? (
            <p className="p-8 text-center text-sm text-muted-foreground">{filter ? 'No matching files.' : 'This folder is empty.'}</p>
          ) : null}
          {entries.length && view === 'gallery' ? (
            <div aria-label="Vault files gallery" className="grid grid-cols-2 gap-3 p-3 sm:grid-cols-3 sm:p-4 md:grid-cols-4 lg:grid-cols-5">
              {entries.map((entry) => {
                const isImage = !entry.isDirectory && entry.contentType.startsWith('image/');
                const label = entry.displayName || basename(entry.path);
                return (
                  <div key={entry.path} className="group flex flex-col overflow-hidden rounded-xl border border-border/45 bg-card/60 transition-colors hover:border-primary/40">
                    {entry.isDirectory ? (
                      <button
                        type="button"
                        onClick={() => showFolder(entry.path)}
                        className="grid aspect-[4/3] w-full place-items-center bg-secondary/35 text-primary transition-colors group-hover:bg-secondary/55"
                      >
                        <Folder className="size-9" aria-hidden="true" />
                      </button>
                    ) : isImage ? (
                      <button
                        type="button"
                        onClick={() => setPreview(entry)}
                        className="relative aspect-[4/3] w-full overflow-hidden bg-black/30"
                        title={`Preview ${label}`}
                      >
                        <img
                          src={`${fileUrl(vault, entry)}?inline=true`}
                          alt={label}
                          loading="lazy"
                          className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                        />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => (previewable(entry.contentType) ? setPreview(entry) : window.open(fileUrl(vault, entry), '_blank', 'noopener,noreferrer'))}
                        className="grid aspect-[4/3] w-full place-items-center bg-secondary/30 text-muted-foreground transition-colors group-hover:bg-secondary/50"
                      >
                        <File className="size-8" aria-hidden="true" />
                      </button>
                    )}
                    <div className="flex flex-col gap-1.5 p-2.5">
                      <div className="min-w-0">
                        {entry.isDirectory ? (
                          <button
                            type="button"
                            onClick={() => showFolder(entry.path)}
                            className="block w-full truncate text-left text-xs font-medium hover:text-primary"
                            title={label}
                          >
                            {label}
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => (previewable(entry.contentType) ? setPreview(entry) : window.open(fileUrl(vault, entry), '_blank', 'noopener,noreferrer'))}
                            className="block w-full truncate text-left text-xs font-medium hover:text-primary"
                            title={entry.sourceKey || label}
                          >
                            {label}
                          </button>
                        )}
                        <p className="text-[11px] text-muted-foreground">
                          {entry.isDirectory ? 'Folder' : formatBytes(entry.size)}
                        </p>
                      </div>
                      <div className="flex items-center justify-end gap-0.5 border-t border-border/30 pt-1.5">
                        {!entry.isDirectory && previewable(entry.contentType) ? <IconAction icon={Eye} label={`Preview ${basename(entry.path)}`} onClick={() => setPreview(entry)} /> : null}
                        {!entry.isDirectory ? <IconAction icon={Download} label={`Download ${basename(entry.path)}`} href={fileUrl(vault, entry)} /> : null}
                        {writable && !entry.isDirectory ? <IconAction icon={Link2} label={`Copy temporary link for ${basename(entry.path)}`} onClick={() => copyLink(entry)} disabled={busy} /> : null}
                        {writable ? <IconAction icon={Pencil} label={`Move or rename ${basename(entry.path)}`} onClick={() => setEditor({ kind: 'move', entry })} disabled={busy} /> : null}
                        {writable ? <IconAction icon={Trash2} label={`Delete ${basename(entry.path)}`} onClick={() => setRemove(entry)} disabled={busy} /> : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
          {entries.length && view === 'list' ? (
            <ul aria-label="Vault files" className="divide-y divide-border/35">
              {entries.map((entry) => {
                const isImage = !entry.isDirectory && entry.contentType.startsWith('image/');
                const canPreview = !entry.isDirectory && previewable(entry.contentType);
                const label = entry.displayName || basename(entry.path);
                return (
                  <li key={entry.path} className="flex flex-wrap items-center gap-2 px-3 py-2 transition-colors hover:bg-secondary/25 sm:flex-nowrap sm:px-4">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {entry.isDirectory ? (
                        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
                          <Folder className="size-4" aria-hidden="true" />
                        </span>
                      ) : isImage ? (
                        <button
                          type="button"
                          onClick={() => setPreview(entry)}
                          className="size-8 shrink-0 overflow-hidden rounded-md border border-border/40 bg-black/30"
                          title={`Preview ${label}`}
                        >
                          <img src={`${fileUrl(vault, entry)}?inline=true`} alt="" loading="lazy" className="size-full object-cover" />
                        </button>
                      ) : (
                        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-secondary/60 text-muted-foreground">
                          <File className="size-4" aria-hidden="true" />
                        </span>
                      )}
                      {entry.isDirectory ? (
                        <button type="button" className="min-w-0 truncate text-left text-sm font-medium hover:text-primary" onClick={() => showFolder(entry.path)}>{basename(entry.path)}</button>
                      ) : canPreview ? (
                        <button type="button" className="min-w-0 truncate text-left text-sm font-medium hover:text-primary" onClick={() => setPreview(entry)} title={entry.sourceKey || label}>
                          {label}
                        </button>
                      ) : (
                        <a className="min-w-0 truncate text-sm font-medium hover:text-primary" href={fileUrl(vault, entry)} download title={entry.sourceKey || label}>
                          {label}
                        </a>
                      )}
                    </div>
                    <span className="hidden w-20 shrink-0 text-right text-xs text-muted-foreground sm:block">{entry.isDirectory ? '' : formatBytes(entry.size)}</span>
                    <span className="hidden w-32 shrink-0 text-right text-xs text-muted-foreground lg:block">{formatDate(entry.updatedAt)}</span>
                    <div className="flex shrink-0 gap-0.5">
                      {canPreview ? <IconAction icon={Eye} label={`Preview ${basename(entry.path)}`} onClick={() => setPreview(entry)} /> : null}
                      {!entry.isDirectory ? <IconAction icon={Download} label={`Download ${basename(entry.path)}`} href={fileUrl(vault, entry)} /> : null}
                      {writable && !entry.isDirectory ? <IconAction icon={Link2} label={`Copy temporary link for ${basename(entry.path)}`} onClick={() => copyLink(entry)} disabled={busy} /> : null}
                      {writable ? <IconAction icon={Pencil} label={`Move or rename ${basename(entry.path)}`} onClick={() => setEditor({ kind: 'move', entry })} disabled={busy} /> : null}
                      {writable ? <IconAction icon={Trash2} label={`Delete ${basename(entry.path)}`} onClick={() => setRemove(entry)} disabled={busy} /> : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {next ? <div className="border-t border-border/40 p-3 text-center"><Button type="button" size="sm" variant="outline" onClick={() => void more()} disabled={loadingEntries}>Load more</Button></div> : null}
        </section>
      ) : null}

      {connections && vault ? <Connections key={vault.id} vault={vault} folder={folder} baseUrl={baseUrl} onClose={() => setConnections(false)} /> : null}
      {members && vault ? <Members key={vault.id} vault={vault} onClose={() => setMembers(false)} /> : null}
      {preview && vault ? (
        <Modal
          open
          onClose={() => setPreview(null)}
          title={preview.displayName || basename(preview.path)}
          className="max-w-4xl"
          footer={
            <div className="flex w-full items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {previewableEntries.length > 1 ? (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={previewIndex <= 0}
                      onClick={() => previewIndex > 0 && setPreview(previewableEntries[previewIndex - 1])}
                      aria-label="Previous file"
                    >
                      <ChevronLeft className="size-4" />
                      Prev
                    </Button>
                    <span className="px-1.5 font-mono text-xs text-muted-foreground">
                      {previewIndex + 1} / {previewableEntries.length}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={previewIndex < 0 || previewIndex >= previewableEntries.length - 1}
                      onClick={() => previewIndex < previewableEntries.length - 1 && setPreview(previewableEntries[previewIndex + 1])}
                      aria-label="Next file"
                    >
                      Next
                      <ChevronRight className="size-4" />
                    </Button>
                  </>
                ) : null}
              </div>
              <a href={fileUrl(vault, preview)} download className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs hover:bg-secondary">
                <Download className="size-4" />Download
              </a>
            </div>
          }
        >
          <Preview entry={preview} url={fileUrl(vault, preview) + '?inline=true'} />
        </Modal>
      ) : null}

      {editor ? (
        <EntryEditor editor={editor} busy={busy} admin={admin} onClose={() => !busy && setEditor(null)}
          onRemoveVault={(item) => { setEditor(null); setRemove(item); }}
          onSave={(value, encrypted, quota) => void run(async () => {
            const name = value.trim();
            if (editor.kind === 'new-vault') {
              const result = await api.post<{ vault: Pick<Vault, 'id'> }>(endpoint, { name, encrypted, quotaBytes: quota });
              setSelected(result.vault.id);
              showFolder('');
            } else if (editor.kind === 'vault') {
              await api.patch(base, { name, encrypted, ...(admin ? { quotaBytes: quota } : {}) });
            } else if (editor.kind === 'folder') {
              await api.post(`${base}/entries`, { path: [folder, name].filter(Boolean).join('/') });
            } else {
              await api.post(`${base}/transfer`, { from: editor.entry.path, to: name });
            }
            setEditor(null);
          })} />
      ) : null}

      {remove ? (
        <ConfirmDialog open busy={busy}
          title={`Delete ${'path' in remove ? basename(remove.path) : remove.name}?`}
          description={'path' in remove && remove.isDirectory ? 'This removes the folder and everything in it.' : "This removes the selected item."}
          onClose={() => !busy && setRemove(null)}
          onConfirm={() => void run(async () => {
            if ('path' in remove) await api.delete(`${base}/files?${new URLSearchParams({ path: remove.path })}`);
            else { await api.delete(`${endpoint}/${remove.id}`); showFolder(''); }
            setRemove(null);
          })} />
      ) : null}
    </main>
  );
}

function IconAction({ icon: Icon, label, href, onClick, disabled }: { icon: typeof File; label: string; href?: string; onClick?: () => void; disabled?: boolean }) {
  const content = <Icon className="size-3.5" aria-hidden="true" />;
  if (href) return <a className="inline-flex size-8 items-center justify-center rounded-lg hover:bg-secondary" href={href} download aria-label={label} title={label}>{content}</a>;
  return <Button type="button" size="icon" variant="ghost" className="size-8" aria-label={label} title={label} onClick={onClick} disabled={disabled}>{content}</Button>;
}

function Preview({ entry, url }: { entry: Entry; url: string }) {
  const name = entry.displayName || basename(entry.path);
  if (supportedImage(entry.contentType)) return <img className="mx-auto max-h-[63vh] max-w-full object-contain" src={url} alt={name} />;
  if (entry.contentType.startsWith('video/')) return <video className="mx-auto max-h-[63vh] w-full" src={url} controls playsInline aria-label={name} />;
  if (entry.contentType.startsWith('audio/')) return <audio className="w-full" src={url} controls aria-label={name} />;
  return <iframe className="h-[63vh] w-full rounded-lg border border-border" title={name} src={url} sandbox="" />;
}

function EntryEditor({ editor, busy, admin, onClose, onRemoveVault, onSave }: {
  editor: Editor;
  busy: boolean;
  admin: boolean;
  onClose: () => void;
  onRemoveVault: (vault: Vault) => void;
  onSave: (name: string, encrypted: boolean, quota: number) => void;
}) {
  const [name, setName] = useState(editor.kind === 'move' ? editor.entry.path : editor.kind === 'vault' ? editor.vault.name : '');
  const [encrypted, setEncrypted] = useState(editor.kind === 'vault' && editor.vault.encrypted);
  const [quota, setQuota] = useState(editor.kind === 'vault' && editor.vault.quotaBytes ? String(editor.vault.quotaBytes) : '');
  const editingVault = editor.kind === 'new-vault' || editor.kind === 'vault';
  const title = editor.kind === 'new-vault' ? 'New Vault' : editor.kind === 'vault' ? 'Vault settings' : editor.kind === 'move' ? 'Move or rename' : 'New folder';
  const formId = 'vault-entry-editor';
  return (
    <Modal open title={title} onClose={onClose} className="max-w-md"
      footer={<>
        {editor.kind === 'vault' ? <Button type="button" size="sm" variant="ghost" className="mr-auto text-destructive"
          disabled={busy} onClick={() => onRemoveVault(editor.vault)}>Delete Vault</Button> : null}
        <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button form={formId} type="submit" size="sm" disabled={busy || !name.trim()}>{editor.kind.startsWith('new') || editor.kind === 'folder' ? 'Create' : 'Save'}</Button>
      </>}>
      <form id={formId} className="space-y-4" onSubmit={(event) => { event.preventDefault(); onSave(name, encrypted, Number(quota) || 0); }}>
        <div><Label htmlFor="vault-entry-name">{editor.kind === 'move' ? 'Destination path' : 'Name'}</Label>
          <Input id="vault-entry-name" value={name} onChange={(event) => setName(event.target.value)} required disabled={busy} autoFocus />
        </div>
        {editingVault && admin ? <div><Label htmlFor="vault-quota">Quota in bytes</Label>
          <Input id="vault-quota" type="number" min={0} value={quota} onChange={(event) => setQuota(event.target.value)} placeholder="Unlimited" disabled={busy} />
        </div> : null}
        {editingVault ? <div className="flex items-center justify-between gap-4 text-sm">
          <span>Encrypt new files at rest</span>
          <Switch checked={encrypted} onCheckedChange={setEncrypted} label="Encrypt new Vault files" disabled={busy} />
        </div> : null}
      </form>
    </Modal>
  );
}

function Connections({ vault, folder, baseUrl, onClose }: { vault: Vault; folder: string; baseUrl: string; onClose: () => void }) {
  const { notify } = useToast();
  const base = `${endpoint}/${vault.id}/keys`;
  const [keys, setKeys] = useState<Connection[]>([]);
  const [name, setName] = useState('');
  const [prefix, setPrefix] = useState(folder);
  const [read, setRead] = useState(true);
  const [write, setWrite] = useState(false);
  const [del, setDel] = useState(false);
  const [hours, setHours] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState<(Connection & { secret: string }) | null>(null);
  const [revoking, setRevoking] = useState<Connection | null>(null);
  const davUrl = `${baseUrl.replace(/\/$/, '')}/dav/${encodeURIComponent(vault.id)}/`;

  useEffect(() => {
    let current = true;
    api.get<{ keys: Connection[] }>(base).then((result) => { if (current) setKeys(result.keys); })
      .catch((err: unknown) => { if (current) setError(message(err)); });
    return () => { current = false; };
  }, [base]);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.post<{ key: Connection & { secret: string } }>(base, {
        name, pathPrefix: prefix, read, write, delete: del, expiresInHours: hours ? Number(hours) : null,
      });
      setCreated(result.key);
      const { secret: _secret, ...metadata } = result.key;
      setKeys((previous) => [metadata, ...previous]);
      setName('');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (busy || !revoking) return;
    setBusy(true);
    try {
      await api.delete(`${base}/${revoking.id}`);
      setKeys((previous) => previous.filter((item) => item.id !== revoking.id));
      if (created?.id === revoking.id) setCreated(null);
      setRevoking(null);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string) {
    try {
      await copyText(value);
      notify({ title: 'Copied to clipboard', tone: 'success' });
    } catch {
      setError('Clipboard access is unavailable.');
    }
  }

  const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const target = created?.pathPrefix ? davUrl + created.pathPrefix.split('/').map(encodeURIComponent).join('/') + '/' : davUrl;
  return (
    <>
      <Modal open={!revoking} title="Vault connections" onClose={onClose} className="max-w-xl"
        footer={<Button size="sm" type="button" variant="outline" onClick={onClose}>Done</Button>}>
        <div className="space-y-4">
          <CopyField label="WebDAV URL" value={target} onCopy={() => void copy(target)} />
          {created ? <div className="space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-3">
            <CopyField label="Connection key" value={created.secret} onCopy={() => void copy(created.secret)} />
            <p className="text-xs text-muted-foreground">Use <code>nimbus</code> as the WebDAV username and this key as the password. Save it now; it is shown once.</p>
            <CopyField label="curl command" value={`curl --user nimbus -X PROPFIND -H 'Depth: 1' ${shellQuote(target)}`} onCopy={() => void copy(`curl --user nimbus -X PROPFIND -H 'Depth: 1' ${shellQuote(target)}`)} />
            <p className="text-xs text-muted-foreground">For rclone, run <code>rclone config</code> and choose WebDAV with vendor Other. Use the same URL, username, and key.</p>
          </div> : null}
          <form onSubmit={create} className="grid gap-3 border-t border-border/50 pt-4 sm:grid-cols-2">
            <div><Label htmlFor="connection-name">Connection name</Label><Input id="connection-name" value={name} required onChange={(e) => setName(e.target.value)} /></div>
            <div><Label htmlFor="connection-prefix">Limit to path</Label><Input id="connection-prefix" value={prefix} placeholder="Entire Vault" onChange={(e) => setPrefix(e.target.value)} /></div>
            <div><Label htmlFor="connection-expiry">Expires in hours</Label><Input id="connection-expiry" value={hours} type="number" min={1} max={8760} placeholder="No expiry" onChange={(e) => setHours(e.target.value)} /></div>
            <fieldset className="flex flex-wrap items-center gap-3 self-end pb-2 text-xs">
              <legend className="sr-only">Permissions</legend>
              {([['Read', read, setRead], ['Write', write, setWrite], ['Delete', del, setDel]] as const).map(([label, checked, setter]) => (
                <label key={label} className="flex items-center gap-1.5"><input type="checkbox" checked={checked} onChange={(e) => setter(e.target.checked)} />{label}</label>
              ))}
            </fieldset>
            <Button type="submit" size="sm" disabled={busy || !name.trim() || !(read || write || del)} className="justify-self-start">Create key</Button>
          </form>
          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
          {keys.length ? <ul className="divide-y divide-border/40 rounded-xl border border-border/40">
            {keys.map((item) => <li key={item.id} className="flex items-center justify-between gap-3 p-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{item.name}</p>
                <p className="text-xs text-muted-foreground">{item.keyPrefix}… · {item.pathPrefix || 'Entire Vault'} · {[item.read && 'read', item.write && 'write', item.delete && 'delete'].filter(Boolean).join(', ')}{item.expiresAt ? ` · Expires ${formatDate(item.expiresAt)}` : ''}</p>
              </div>
              <Button type="button" size="sm" variant="ghost" className="text-destructive" onClick={() => setRevoking(item)}>Revoke</Button>
            </li>)}
          </ul> : null}
        </div>
      </Modal>
      {revoking ? <ConfirmDialog open busy={busy} title={`Revoke ${revoking.name}?`} description="Clients using this key will lose access." confirmLabel="Revoke" onClose={() => !busy && setRevoking(null)} onConfirm={() => void revoke()} /> : null}
    </>
  );
}

function CopyField({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  return <label className="block text-xs">
    <span className="mb-1 block font-medium">{label}</span>
    <span className="flex min-w-0 gap-2">
      <Input value={value} readOnly className="min-w-0 font-mono text-xs" onFocus={(event) => event.target.select()} />
      <Button type="button" size="sm" variant="outline" aria-label={`Copy ${label}`} onClick={onCopy}>Copy</Button>
    </span>
  </label>;
}

interface Member {
  id: string;
  username: string;
  displayName: string | null;
  role: Vault['role'];
  vaultOwner: boolean;
}

function Members({ vault, onClose }: { vault: Vault; onClose: () => void }) {
  const base = `${endpoint}/${vault.id}/members`;
  const [members, setMembers] = useState<Member[]>([]);
  const [username, setUsername] = useState('');
  const [role, setRole] = useState<Member['role']>('viewer');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revoking, setRevoking] = useState<Member | null>(null);

  useEffect(() => {
    let current = true;
    api.get<{ members: Member[] }>(base).then((result) => { if (current) setMembers(result.members); })
      .catch((err: unknown) => { if (current) setError(message(err)); });
    return () => { current = false; };
  }, [base]);

  async function assign(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.post<{ member: Member }>(base, { username: username.trim(), role });
      setMembers((previous) => [...previous.filter((item) => item.id !== result.member.id), result.member]);
      setUsername('');
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!revoking || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.delete(`${base}/${revoking.id}`);
      setMembers((previous) => previous.filter((item) => item.id !== revoking.id));
      setRevoking(null);
    } catch (err) {
      setError(message(err));
      setRevoking(null);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Modal open={!revoking} title="Vault members" onClose={onClose} className="max-w-lg"
      footer={<Button size="sm" type="button" variant="outline" onClick={onClose}>Done</Button>}>
      <form className="grid items-end gap-3 sm:grid-cols-[1fr_auto_auto]" onSubmit={assign}>
        <div><Label htmlFor="vault-member-username">Nimbus username</Label>
          <Input id="vault-member-username" value={username} required onChange={(event) => setUsername(event.target.value)} />
        </div>
        <div><Label htmlFor="vault-member-role">Role</Label>
          <Select id="vault-member-role" value={role} onChange={(event) => setRole(event.target.value as Member['role'])}>
            <option value="viewer">Viewer</option><option value="editor">Editor</option><option value="owner">Owner</option>
          </Select>
        </div>
        <Button type="submit" size="sm" disabled={busy || !username.trim()}>Save access</Button>
      </form>
      {error ? <p role="alert" className="mt-3 text-sm text-destructive">{error}</p> : null}
      {members.length ? <ul className="mt-4 divide-y divide-border/40 rounded-xl border border-border/40">
        {members.map((member) => <li key={member.id} className="flex items-center justify-between gap-3 p-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{member.displayName || member.username}</p>
            <p className="text-xs text-muted-foreground">@{member.username} · {member.vaultOwner ? 'Primary owner' : member.role}</p>
          </div>
          {!member.vaultOwner ? <Button type="button" size="sm" variant="ghost" className="text-destructive" onClick={() => setRevoking(member)}>Remove</Button> : null}
        </li>)}
      </ul> : null}
    </Modal>
    {revoking ? <ConfirmDialog open busy={busy} title={`Remove access for ${revoking.username}?`}
      description="This removes the member and revokes their connection keys for this Vault."
      confirmLabel="Remove access" onClose={() => !busy && setRevoking(null)} onConfirm={() => void revoke()} /> : null}
  </>;
}
