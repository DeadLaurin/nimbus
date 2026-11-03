import { useRef, useState, type DragEvent } from 'react';
import {
  CalendarClock,
  ChevronRight,
  CloudUpload,
  Eye,
  FileAudio,
  FileImage,
  FileText,
  FileVideo,
  Filter,
  FolderOpen,
  Grid2X2,
  HardDrive,
  Layers,
  List,
  LockKeyhole,
  Search,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Upload,
  Users,
  Zap,
} from 'lucide-react';
import type { AdminUser, FileItem, Folder, Stats } from '../lib/types';
import {
  cn,
  formatBytes,
  formatNumber,
  plural,
} from '../lib/utils';
import { Badge, Button, EmptyState, Input, Segmented, Select, Spinner, Switch } from '../components/ui';
import { FileCard, FileRow } from '../components/FileCard';

export type LibraryView = 'grid' | 'list';

export function LibraryPage({
  stats,
  files,
  total,
  hasMore,
  loading,
  loadingMore,
  query,
  onQuery,
  kind,
  onKind,
  folder,
  onFolder,
  sort,
  onSort,
  view,
  onView,
  folders,
  chunkSize,
  maxUploadBytes,
  onFiles,
  onOpen,
  onDelete,
  onLoadMore,
  onNavigate,
  declutter,
  isAdmin,
  owners,
  ownerFilter,
  onOwner,
  galleryOnly = false,
}: {
  stats: Stats | null;
  files: FileItem[];
  total: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  query: string;
  onQuery: (value: string) => void;
  kind: string;
  onKind: (value: string) => void;
  folder: string;
  onFolder: (value: string) => void;
  sort: string;
  onSort: (value: string) => void;
  view: LibraryView;
  onView: (value: LibraryView) => void;
  folders: Folder[];
  chunkSize: number;
  maxUploadBytes: number;
  onFiles: (files: File[]) => void;
  onOpen: (file: FileItem) => void;
  onDelete: (file: FileItem) => void;
  onLoadMore: () => void;
  onNavigate: (route: 'home' | 'links' | 'api' | 'settings' | 'reports' | 'admin' | 'library') => void;
  declutter: boolean;
  isAdmin: boolean;
  owners: AdminUser[];
  ownerFilter: string;
  onOwner: (value: string) => void;
  galleryOnly?: boolean;
}) {
  const [dragging, setDragging] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);

  function acceptFiles(list: FileList | null) {
    if (!list?.length) return;
    onFiles(Array.from(list));
  }

  function onDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current -= 1;
    if (dragDepth.current <= 0) {
      dragDepth.current = 0;
      setDragging(false);
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    acceptFiles(event.dataTransfer.files);
  }

  const filtering = Boolean(query) || kind !== 'all' || Boolean(folder) || sort !== 'newest' || Boolean(ownerFilter && ownerFilter !== 'all' && ownerFilter !== 'me');
  const showAdvanced = !declutter || advancedOpen;

  return (
    <main className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6">
      <div className={declutter ? 'mb-4 flex items-center justify-between gap-3' : 'mb-5 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between'}>
        <div>
          {!declutter ? (
            <div className="flex items-center gap-2">
              <span className="size-1.5 rounded-full bg-success" />
              <span className="eyebrow">Workspace online</span>
            </div>
          ) : null}
          <h1 className={declutter ? 'text-lg font-bold tracking-tight sm:text-xl' : 'mt-2 text-xl font-bold tracking-tight sm:text-2xl'}>Library</h1>
          {!declutter ? (
            <p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground sm:text-sm">
              Screenshots, clips, and files — stored on your server, shared with a link.
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {!declutter ? (
            <Button variant="outline" size="sm" onClick={() => { window.location.hash = '#/settings?tab=api'; }}>
              <Terminal className="size-3.5" aria-hidden="true" />
              ShareX setup
            </Button>
          ) : null}
          <Button size="sm" onClick={() => (galleryOnly ? onNavigate('home') : inputRef.current?.click())}>
            <Upload className="size-3.5" aria-hidden="true" />
            {galleryOnly ? 'New upload' : 'Upload files'}
          </Button>
        </div>
      </div>

      {!galleryOnly ? (declutter ? (
        <div
          className={cn(
            'glass-card rounded-2xl p-3 transition-colors sm:p-4',
            dragging && 'border-primary/50 bg-primary/[0.04]',
          )}
          onDragEnter={onDragEnter}
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div className={cn('grid size-10 shrink-0 place-items-center rounded-xl border', dragging ? 'border-primary/30 bg-primary/15 text-primary' : 'border-border/50 bg-card/70 text-muted-foreground')}>
                <CloudUpload className="size-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-medium">Drop a file or paste a screenshot</p>
                <p className="mt-0.5 text-2xs text-muted-foreground">
                  Up to {formatBytes(maxUploadBytes)} per file · chunked automatically
                </p>
              </div>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()}>
              <Upload className="size-3.5" aria-hidden="true" />
              Choose files
            </Button>
          </div>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              acceptFiles(event.target.files);
              event.target.value = '';
            }}
          />
        </div>
      ) : (
      <div className="grid gap-3 sm:gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(290px,0.8fr)]">
        <div className="glass-card relative flex min-h-[360px] flex-col overflow-hidden rounded-2xl p-4 sm:p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <span className="eyebrow text-primary">Quick upload</span>
              <h2 className="mt-1 text-base font-semibold tracking-tight">Drop it. Share it.</h2>
              <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
                Add a screenshot, a clip, or any file. Nimbus gives you a direct link the moment
                it lands.
              </p>
            </div>
            <Badge variant="success" className="hidden xs:inline-flex">
              <span className="size-1.5 rounded-full bg-success" />
              Ready
            </Badge>
          </div>

          <div
            onDragEnter={onDragEnter}
            onDragOver={(event) => event.preventDefault()}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            onClick={() => inputRef.current?.click()}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click();
            }}
            role="button"
            tabIndex={0}
            className={cn(
              'group relative mt-4 flex flex-1 cursor-pointer flex-col items-center justify-center overflow-hidden rounded-xl border border-dashed px-4 py-8 text-center transition-colors duration-200 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
              dragging
                ? 'border-primary bg-primary/10'
                : 'border-border/80 bg-input/15 hover:border-primary/50 hover:bg-primary/[0.04]',
            )}
            aria-label="Drop files or browse to upload"
          >
            <div className="pointer-events-none absolute inset-0 opacity-40 hairline-grid" aria-hidden="true" />
            <div
              className={cn(
                'relative grid size-12 place-items-center rounded-2xl border transition-all duration-200',
                dragging
                  ? 'pulse-ring border-primary/30 bg-primary/15 text-primary'
                  : 'border-border/50 bg-card/80 text-muted-foreground shadow-sm group-hover:border-primary/25 group-hover:text-primary',
              )}
            >
              <CloudUpload className="size-5" aria-hidden="true" />
            </div>
            <p className="relative mt-3 text-sm font-medium">
              {dragging ? 'Release to add files' : 'Drag and drop, or browse'}
            </p>
            <p className="relative mt-1 text-2xs text-muted-foreground">
              Up to {formatBytes(maxUploadBytes)} per file · Screenshots and clipboard supported
            </p>
            <div className="relative mt-3 flex flex-wrap justify-center gap-1.5">
              {['PNG', 'JPG', 'WEBP', 'MP4', 'ZIP', 'MD'].map((type) => (
                <span
                  key={type}
                  className="rounded-md border border-border/40 bg-background/35 px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground"
                >
                  {type}
                </span>
              ))}
            </div>
          </div>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              acceptFiles(event.target.files);
              event.target.value = '';
            }}
          />

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Feature icon={Layers} label={`Chunked over ${formatBytes(chunkSize)}`} />
            <Feature icon={LockKeyhole} label="Password + expiry" />
            <Feature icon={Zap} label="Instant direct link" />
          </div>
        </div>

        <WorkspaceCard
          stats={stats}
          isAdmin={isAdmin}
          onNavigate={onNavigate}
          onUpload={() => inputRef.current?.click()}
        />
      </div>
      )) : null}

      <section className={declutter ? 'mt-4' : 'mt-5'}>
        <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 className="text-base font-semibold tracking-tight">{galleryOnly ? 'All uploads' : 'Recent uploads'}</h2>
            <p className="mt-0.5 text-2xs text-muted-foreground">
              {stats ? `${plural(stats.files, 'file')} ${isAdmin ? 'in workspace' : 'in your library'}` : 'Loading library…'}
              {filtering ? ` · ${plural(total, 'result')}` : ''}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative w-full sm:w-64">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                value={query}
                onChange={(event) => onQuery(event.target.value)}
                placeholder="Search files…"
                className="h-8 pl-8 text-xs"
                aria-label="Search files"
              />
            </div>
            <CopyServerButton />
            {declutter ? (
              <Button
                type="button"
                variant="outline"
                size="iconSm"
                onClick={() => setAdvancedOpen((open) => !open)}
                aria-label="Toggle filters"
                title="Filters"
                className={advancedOpen ? 'text-primary' : ''}
              >
                <Filter className="size-3.5" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>

        {showAdvanced ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="no-scrollbar -mx-1 max-w-full overflow-x-auto px-1">
            <Segmented
              value={kind}
              onChange={onKind}
              options={[
                { value: 'all', label: 'All' },
                { value: 'image', label: 'Images', icon: <FileImage className="size-3" aria-hidden="true" /> },
                { value: 'video', label: 'Clips', icon: <FileVideo className="size-3" aria-hidden="true" /> },
                { value: 'audio', label: 'Audio', icon: <FileAudio className="size-3" aria-hidden="true" /> },
                { value: 'file', label: 'Files', icon: <FileText className="size-3" aria-hidden="true" /> },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isAdmin ? (
              <>
              <div className="relative">
                <Users
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Select
                  value={ownerFilter}
                  onChange={(event) => onOwner(event.target.value)}
                  className="h-8 min-w-32 pl-7 text-xs"
                  aria-label="Filter by owner"
                >
                  <option value="me">My files</option>
                  <option value="all">All users</option>
                  {owners.map((owner) => (
                    <option key={owner.id} value={owner.id}>
                      {owner.username}
                    </option>
                  ))}
                </Select>
              </div>
              <label className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border/40 bg-input/20 px-2.5 text-2xs font-medium text-muted-foreground">
                <Switch
                  checked={ownerFilter === 'all'}
                  onCheckedChange={(value) => onOwner(value ? 'all' : 'me')}
                  label="Show all users"
                />
                All users
              </label>
              </>
            ) : null}
            <div className="relative">
              <FolderOpen
                className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Select
                value={folder}
                onChange={(event) => onFolder(event.target.value)}
                className="h-8 min-w-32 pl-7 text-xs"
                aria-label="Filter by folder"
              >
                <option value="">All folders</option>
                <option value="unfiled">Unfiled</option>
                {folders.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="relative">
              <SlidersHorizontal
                className="pointer-events-none absolute left-2.5 top-1/2 size-3 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Select
                value={sort}
                onChange={(event) => onSort(event.target.value)}
                className="h-8 min-w-32 pl-7 text-xs"
                aria-label="Sort files"
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="largest">Largest first</option>
                <option value="views">Most viewed</option>
                <option value="name">Name A–Z</option>
              </Select>
            </div>
            <div className="flex items-center gap-0.5 rounded-lg border border-border/40 bg-input/30 p-0.5">
              <button
                type="button"
                onClick={() => onView('grid')}
                className={cn(
                  'grid size-7 place-items-center rounded-md transition-colors',
                  view === 'grid'
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground',
                )}
                aria-label="Grid view"
                aria-pressed={view === 'grid'}
              >
                <Grid2X2 className="size-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => onView('list')}
                className={cn(
                  'grid size-7 place-items-center rounded-md transition-colors',
                  view === 'list'
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-secondary/70 hover:text-foreground',
                )}
                aria-label="List view"
                aria-pressed={view === 'list'}
              >
                <List className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
        ) : null}

        {loading && !files.length ? (
          <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
            {Array.from({ length: 6 }).map((_, index) => (
              <div key={index} className="glass-card overflow-hidden rounded-2xl">
                <div className="skeleton aspect-[16/10]" />
                <div className="space-y-2 p-3.5">
                  <div className="skeleton h-3 w-2/3 rounded" />
                  <div className="skeleton h-2.5 w-1/2 rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : !files.length ? (
          <EmptyState
            icon={filtering ? <Search className="size-5" aria-hidden="true" /> : <CloudUpload className="size-5" aria-hidden="true" />}
            title={filtering ? 'No files match those filters' : 'Your library is quiet'}
            description={
              filtering
                ? 'Try a different search, file type, or folder.'
                : galleryOnly
                  ? 'Head to the upload page to add your first file.'
                  : 'Drop a screenshot above, paste one from your clipboard, or connect ShareX. Your first upload will show up here.'
            }
            action={
              filtering ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onQuery('');
                    onKind('all');
                    onFolder('');
                    onSort('newest');
                  }}
                >
                  Clear filters
                </Button>
              ) : (
                <Button size="sm" onClick={() => onNavigate('home')}>
                  <Upload className="size-3.5" aria-hidden="true" />
                  Upload your first file
                </Button>
              )
            }
          />
        ) : view === 'grid' ? (
          <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
            {files.map((file) => (
              <FileCard key={file.id} file={file} showOwner={isAdmin} onOpen={onOpen} onDelete={onDelete} />
            ))}
          </div>
        ) : (
          <div className="glass-card divide-y divide-border/30 overflow-hidden rounded-2xl">
            {files.map((file) => (
              <FileRow key={file.id} file={file} showOwner={isAdmin} onOpen={onOpen} onDelete={onDelete} />
            ))}
          </div>
        )}

        {hasMore ? (
          <div className="mt-4 flex justify-center">
            <Button variant="outline" size="sm" onClick={onLoadMore} disabled={loadingMore}>
              {loadingMore ? <Spinner /> : null}
              {loadingMore ? 'Loading…' : 'Load more files'}
            </Button>
          </div>
        ) : null}
      </section>
    </main>
  );
}

function Feature({ icon: Icon, label }: { icon: typeof Layers; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/40 bg-background/30 px-2 py-1 text-2xs text-muted-foreground">
      <Icon className="size-3 text-primary/80" aria-hidden="true" />
      {label}
    </span>
  );
}

function WorkspaceCard({
  stats,
  isAdmin,
  onNavigate,
  onUpload,
}: {
  stats: Stats | null;
  isAdmin: boolean;
  onNavigate: (route: 'settings' | 'api' | 'links' | 'reports' | 'admin' | 'library') => void;
  onUpload: () => void;
}) {
  const percent = stats?.quotaBytes ? stats.quotaPercent || 0 : 0;
  const unlimited = !stats?.quotaBytes;
  const uploadsWeek = stats?.series.reduce((sum, point) => sum + point.count, 0) || 0;
  const maxWeek = Math.max(1, ...(stats?.series.map((point) => point.count) || [1]));

  return (
    <div className="glass-card flex flex-col rounded-2xl p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <span className="eyebrow">Workspace</span>
          <h2 className="mt-1 text-sm font-semibold">At a glance</h2>
        </div>
        <Badge variant="success">
          <span className="size-1.5 rounded-full bg-success" />
          Healthy
        </Badge>
      </div>

      <div className="mt-5 flex items-center gap-4">
        <StorageRing percent={percent} />
        <div className="min-w-0">
          <p className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
            {formatBytes(stats?.bytes || 0)}
          </p>
          <p className="mt-0.5 text-2xs text-muted-foreground">
            {unlimited ? (isAdmin ? 'across all users' : 'no storage cap set') : `of ${formatBytes(stats?.quotaBytes || 0)} used`}
          </p>
          <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2 py-0.5 text-2xs font-medium text-success">
            <HardDrive className="size-3" aria-hidden="true" />
            {unlimited ? 'Unlimited' : `${percent < 0.1 ? '<0.1' : percent.toFixed(1)}%`} {unlimited ? 'quota' : 'of quota'}
          </div>
        </div>
      </div>

      <div className="mt-5 grid grid-cols-3 divide-x divide-border/40 rounded-xl border border-border/40 bg-input/20 px-1 py-2.5">
        <MiniStat icon={Layers} value={formatNumber(stats?.files || 0)} label="Files" />
        <MiniStat icon={Eye} value={formatNumber(stats?.views || 0)} label="Views" />
        <MiniStat icon={CalendarClock} value={formatNumber(stats?.expiring || 0)} label="Expiring" />
      </div>

      <div className="mt-3 rounded-xl border border-border/40 bg-background/25 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
            Last 7 days
          </span>
          <span className="text-2xs text-primary">{plural(uploadsWeek, 'upload')}</span>
        </div>
        <div className="mt-2.5 flex h-12 items-end gap-1.5">
          {(stats?.series || []).map((point, index) => (
            <div key={point.day} className="group flex h-full flex-1 items-end">
              <div
                className={cn(
                  'w-full rounded-sm transition-colors',
                  point.count === 0
                    ? 'bg-muted-foreground/20'
                    : index === (stats?.series.length || 0) - 1
                      ? 'bg-primary'
                      : 'bg-primary/35 group-hover:bg-primary/60',
                )}
                style={{
                  height: point.count === 0 ? '3px' : `${Math.max(10, (point.count / maxWeek) * 100)}%`,
                }}
                title={`${point.label}: ${point.count} upload${point.count === 1 ? '' : 's'}`}
              />
            </div>
          ))}
        </div>
        <div className="mt-1.5 flex justify-between text-[9px] uppercase tracking-wider text-muted-foreground/70">
          {(stats?.series || []).map((point) => (
            <span key={point.day}>{point.label.slice(0, 1)}</span>
          ))}
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2 rounded-lg border border-dashed border-border/50 bg-background/20 px-2.5 py-2">
        <Sparkles className="size-3.5 shrink-0 text-primary/80" aria-hidden="true" />
        <p className="text-2xs leading-relaxed text-muted-foreground">
          Paste a screenshot with{' '}
          <kbd className="whitespace-nowrap rounded border border-border/60 bg-secondary/80 px-1 py-0.5 font-mono text-[9px] text-foreground/80">
            Ctrl+V
          </kbd>
        </p>
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 pt-4">
        <button
          type="button"
          onClick={() => onNavigate('settings')}
          className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          Manage workspace
          <ChevronRight className="size-3" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onUpload}
          className="inline-flex items-center gap-1 text-2xs font-medium text-primary hover:underline"
        >
          <Sparkles className="size-3" aria-hidden="true" />
          New upload
        </button>
      </div>
    </div>
  );
}

function StorageRing({ percent }: { percent: number }) {
  const clamped = Math.min(100, Math.max(0, percent));
  const radius = 32;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;
  return (
    <div className="relative grid size-[84px] shrink-0 place-items-center">
      <svg viewBox="0 0 80 80" className="absolute inset-0 size-full -rotate-90" aria-hidden="true">
        <circle cx="40" cy="40" r={radius} fill="none" stroke="var(--secondary)" strokeWidth="7" />
        <circle
          cx="40"
          cy="40"
          r={radius}
          fill="none"
          stroke="var(--primary)"
          strokeWidth="7"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          className="transition-[stroke-dashoffset] duration-700"
        />
      </svg>
      <span className="text-sm font-bold text-primary">
        {clamped < 0.1 ? '<1' : Math.round(clamped)}
        <span className="text-[10px] font-medium text-muted-foreground">%</span>
      </span>
    </div>
  );
}

function MiniStat({
  icon: Icon,
  value,
  label,
}: {
  icon: typeof Eye;
  value: string;
  label: string;
}) {
  return (
    <div className="px-2 text-center">
      <Icon className="mx-auto size-3.5 text-muted-foreground" aria-hidden="true" />
      <p className="mt-1 text-sm font-semibold">{value}</p>
      <p className="text-[9px] uppercase tracking-wider text-muted-foreground">{label}</p>
    </div>
  );
}

function CopyServerButton() {
  return (
    <Button
      type="button"
      variant="outline"
      size="iconSm"
      className="hidden shrink-0 sm:inline-flex"
      onClick={() => { window.location.hash = '#/settings?tab=api'; }}
      aria-label="Open API and ShareX setup"
      title="API and ShareX setup"
    >
      <Terminal className="size-3.5" aria-hidden="true" />
    </Button>
  );
}
