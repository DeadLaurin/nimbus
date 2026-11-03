import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { CloudUpload, KeyRound } from 'lucide-react';
import { api, ApiError } from './lib/api';
import type {
  AdminUser,
  ApiToken,
  Bootstrap,
  FileItem,
  FilesResult,
  Folder,
  ShortLink,
  Stats,
  User,
  UserPreferences,
} from './lib/types';
import { Footer, Header, type Route } from './components/Header';
import { Login } from './components/Login';
import { SetupWizard } from './components/SetupWizard';
import { UploadDialog } from './components/UploadDialog';
import { FileDetail } from './components/FileDetail';
import { UploadSuccessDialog } from './components/UploadSuccessDialog';
import { LibraryPage, type LibraryView } from './pages/LibraryPage';
import { HomePage } from './pages/HomePage';
import { RegisterPage } from './pages/RegisterPage';
import { StatusPage } from './pages/StatusPage';
import { LinksPage } from './pages/LinksPage';
import { ReportsPage } from './pages/ReportsPage';
import { ApiPage } from './pages/ApiPage';
import { SettingsPage } from './pages/SettingsPage';
import { Button, ConfirmDialog, Spinner, SpinnerBlock, ToastProvider, useToast } from './components/ui';
import { copyText } from './lib/utils';

const AdminPage = lazy(() => import('./pages/AdminPage').then((module) => ({ default: module.AdminPage })));

const BLANK_PREFS: UserPreferences = {
  declutter: false,
  default_expiry: '',
  default_max_views: 0,
  default_folder_id: '',
  default_private: false,
  default_link_mode: 'raw',
  copy_after_upload: true,
  compress_images: 'off',
  filename_mode: 'random',
  strip_metadata: true,
};

type ConfirmTarget =
  | { kind: 'file'; item: FileItem }
  | { kind: 'folder'; item: Folder }
  | { kind: 'link'; item: ShortLink }
  | { kind: 'token'; item: ApiToken };

function readRoute(): Route {
  const raw = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  if (['home', 'library', 'links', 'reports', 'api', 'settings', 'admin', 'status'].includes(raw)) return raw as Route;
  return 'home';
}

function readRegisterCode() {
  const match = window.location.pathname.match(/^\/register\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

export function App() {
  return (
    <ToastProvider>
      <NimbusApp />
    </ToastProvider>
  );
}

function NimbusApp() {
  const { notify } = useToast();
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [checking, setChecking] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupLoaded, setSetupLoaded] = useState(false);
  const [route, setRoute] = useState<Route>(readRoute);
  const [registerCode] = useState<string | null>(readRegisterCode);
  const [showLogin, setShowLogin] = useState(false);
  const [uploadResult, setUploadResult] = useState<FileItem[]>([]);
  const [copiedAutomatically, setCopiedAutomatically] = useState(false);

  const [stats, setStats] = useState<Stats | null>(null);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryLoadingMore, setLibraryLoadingMore] = useState(false);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [kind, setKind] = useState('all');
  const [folder, setFolder] = useState('');
  const [sort, setSort] = useState('newest');
  const [ownerFilter, setOwnerFilter] = useState('me');
  const [view, setView] = useState<LibraryView>(() => {
    const saved = localStorage.getItem('nimbus_view');
    return saved === 'list' ? 'list' : 'grid';
  });

  const [folders, setFolders] = useState<Folder[]>([]);
  const [foldersLoading, setFoldersLoading] = useState(true);
  const [links, setLinks] = useState<ShortLink[]>([]);
  const [linksLoading, setLinksLoading] = useState(true);
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [tokensLoading, setTokensLoading] = useState(true);
  const [adminUsers, setAdminUsers] = useState<AdminUser[]>([]);
  const [dataRev, setDataRev] = useState(0);

  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [detailFile, setDetailFile] = useState<FileItem | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const refreshBootstrap = useCallback(async () => {
    try {
      const next = await api.get<Bootstrap>('/api/bootstrap');
      setBootstrap(next);
      setSetupRequired(next.setupRequired);
    } catch {
      // The current UI can continue with the data it already has.
    }
  }, []);

  useEffect(() => {
    function onHashChange() {
      setRoute(readRoute());
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      try {
        const bootInfo = await api.get<Bootstrap>('/api/bootstrap');
        if (cancelled) return;
        setBootstrap(bootInfo);
        setSetupRequired(bootInfo.setupRequired);
        setSetupLoaded(true);
        if (bootInfo.setupRequired) {
          setChecking(false);
          return;
        }
      } catch {
        if (!cancelled) setSetupLoaded(true);
      }
      try {
        const me = await api.get<{ user: User }>('/api/auth/me');
        if (!cancelled) setUser(me.user);
      } catch {
        // Not signed in.
      } finally {
        if (!cancelled) setChecking(false);
      }
    }
    boot();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    setLinksLoading(true);
    setTokensLoading(true);
    Promise.allSettled([
      api.get<{ links: ShortLink[] }>('/api/short-links'),
      api.get<{ tokens: ApiToken[] }>('/api/tokens'),
    ]).then(([linkResult, tokenResult]) => {
      if (cancelled) return;
      if (linkResult.status === 'fulfilled') setLinks(linkResult.value.links);
      if (tokenResult.status === 'fulfilled') setTokens(tokenResult.value.tokens);
      setLinksLoading(false);
      setTokensLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [user]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    setFoldersLoading(true);
    Promise.allSettled([
      api.get<Stats>('/api/stats'),
      api.get<{ folders: Folder[] }>('/api/folders'),
    ]).then(([statsResult, folderResult]) => {
      if (cancelled) return;
      if (statsResult.status === 'fulfilled') setStats(statsResult.value);
      if (folderResult.status === 'fulfilled') {
        setFolders(folderResult.value.folders);
        setFoldersLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, dataRev]);

  useEffect(() => {
    if (user?.role !== 'admin') {
      setAdminUsers([]);
      return;
    }
    let cancelled = false;
    api
      .get<{ users: AdminUser[] }>('/api/admin/users?limit=100')
      .then((result) => {
        if (!cancelled) setAdminUsers(result.users);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user, dataRev]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 260);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    setLibraryLoading(true);
    const params = new URLSearchParams({ limit: '24', page: '1', kind, sort });
    if (debouncedQuery) params.set('q', debouncedQuery);
    if (folder) params.set('folder', folder);
    if (user.role === 'admin' && ownerFilter !== 'all') params.set('owner', ownerFilter);

    api
      .get<FilesResult>(`/api/files?${params.toString()}`)
      .then((result) => {
        if (cancelled) return;
        setFiles(result.files);
        setTotal(result.total);
        setPage(result.page);
        setHasMore(result.hasMore);
      })
      .catch((caught) => {
        if (cancelled) return;
        if (caught instanceof ApiError && caught.status === 401) setUser(null);
      })
      .finally(() => {
        if (!cancelled) setLibraryLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [user, debouncedQuery, kind, folder, sort, ownerFilter, dataRev]);

  useEffect(() => {
    function onPaste(event: ClipboardEvent) {
      if (uploadOpen || detailFile || confirmTarget) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      const pasted = Array.from(event.clipboardData?.files || []);
      if (!pasted.length) return;
      event.preventDefault();
      openUpload(pasted);
    }
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [uploadOpen, detailFile, confirmTarget]);

  const navigate = useCallback((next: Route) => {
    window.location.hash = `/${next}`;
    setRoute(next);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const openUpload = useCallback((incoming: File[]) => {
    if (!incoming.length) return;
    setUploadFiles(incoming);
    setUploadOpen(true);
  }, []);

  const loadMore = useCallback(async () => {
    if (!hasMore || libraryLoadingMore) return;
    setLibraryLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: '24', page: String(page + 1), kind, sort });
      if (debouncedQuery) params.set('q', debouncedQuery);
      if (folder) params.set('folder', folder);
      if (user?.role === 'admin' && ownerFilter !== 'all') params.set('owner', ownerFilter);
      const result = await api.get<FilesResult>(`/api/files?${params.toString()}`);
      setFiles((current) => [...current, ...result.files]);
      setPage(result.page);
      setTotal(result.total);
      setHasMore(result.hasMore);
    } catch (caught) {
      notify({
        title: 'Could not load more files',
        description: caught instanceof Error ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setLibraryLoadingMore(false);
    }
  }, [hasMore, libraryLoadingMore, page, kind, sort, debouncedQuery, folder, ownerFilter, user, notify]);

  async function logout() {
    try {
      await api.post('/api/auth/logout', {});
    } catch {
      // Clear locally even if the request fails.
    }
    setUser(null);
    setDetailFile(null);
    setUploadOpen(false);
    setShowLogin(false);
    navigate('home');
  }

  function handleLogin(nextUser: User) {
    setUser(nextUser);
    setShowLogin(false);
    setChecking(false);
    setDataRev((value) => value + 1);
    navigate('home');
  }

  function handleSetupComplete(nextUser: User) {
    setUser(nextUser);
    setSetupRequired(false);
    setSetupLoaded(true);
    setShowLogin(false);
    setDataRev((value) => value + 1);
    refreshBootstrap();
    navigate('home');
  }

  function deleteTarget(target: ConfirmTarget) {
    setDetailFile(null);
    setConfirmTarget(target);
  }

  async function confirmAction() {
    if (!confirmTarget || confirmBusy) return;
    setConfirmBusy(true);
    try {
      if (confirmTarget.kind === 'file') {
        await api.delete(`/api/files/${confirmTarget.item.id}`);
        notify({ title: 'File deleted', description: confirmTarget.item.originalName });
      } else if (confirmTarget.kind === 'folder') {
        await api.delete(`/api/folders/${confirmTarget.item.id}`);
        setFolder((current) => (current === confirmTarget.item.id ? '' : current));
        notify({ title: 'Folder removed', description: 'Any files inside were moved to Unfiled.' });
      } else if (confirmTarget.kind === 'link') {
        await api.delete(`/api/short-links/${confirmTarget.item.id}`);
        setLinks((current) => current.filter((link) => link.id !== confirmTarget.item.id));
        notify({ title: 'Short link deleted' });
      } else {
        await api.delete(`/api/tokens/${confirmTarget.item.id}`);
        setTokens((current) => current.filter((token) => token.id !== confirmTarget.item.id));
        notify({ title: 'API token revoked', description: confirmTarget.item.name });
      }
      setDataRev((value) => value + 1);
      setConfirmTarget(null);
    } catch (caught) {
      notify({
        title: 'Could not complete that action',
        description: caught instanceof Error ? caught.message : 'Try again',
        tone: 'error',
      });
    } finally {
      setConfirmBusy(false);
    }
  }

  async function createToken(name: string) {
    const result = await api.post<{ token: ApiToken }>('/api/tokens', { name });
    setTokens((current) => [result.token, ...current]);
    notify({ title: 'API token created', description: 'Copy the secret before leaving this page.' });
    return result.token;
  }

  async function createLink(url: string) {
    const result = await api.post<{ link: ShortLink }>('/api/short-links', { url });
    setLinks((current) => [result.link, ...current]);
    notify({ title: 'Short link created', description: result.link.shortUrl });
  }

  async function openAdminFile(fileId: string) {
    try {
      const result = await api.get<{ file: FileItem }>(`/api/files/${encodeURIComponent(fileId)}`);
      setDetailFile(result.file);
    } catch (caught) {
      notify({ title: 'Could not open file', description: caught instanceof Error ? caught.message : 'Try again', tone: 'error' });
    }
  }

  async function updateLink(link: ShortLink, changes: Record<string, unknown>) {
    const result = await api.patch<{ link: ShortLink }>(`/api/short-links/${link.id}`, changes);
    setLinks((current) => current.map((item) => (item.id === link.id ? result.link : item)));
    notify({ title: 'Short link updated', description: result.link.shortUrl });
    return result.link;
  }

  async function updateFolderVisibility(folder: Folder, isPublic: boolean) {
    const result = await api.patch<{ folder: Folder }>(`/api/folders/${folder.id}`, { isPublic });
    setFolders((current) => current.map((item) => (item.id === folder.id ? result.folder : item)));
    notify({ title: isPublic ? 'Folder is public' : 'Folder is private', description: folder.name });
  }

  async function createFolder(name: string, color: string) {
    const result = await api.post<{ folder: Folder }>('/api/folders', { name, color });
    setFolders((current) => [...current, result.folder]);
    setDataRev((value) => value + 1);
    notify({ title: 'Folder created', description: result.folder.name });
  }

  async function uploadAvatar(file: File) {
    const form = new FormData();
    form.append('avatar', file);
    const result = await api.postForm<{ user: User }>('/api/profile/avatar', form);
    setUser(result.user);
    notify({ title: 'Profile picture updated' });
  }

  async function removeAvatar() {
    const result = await api.postForm<{ user: User }>('/api/profile/avatar', new FormData(), 'DELETE');
    setUser(result.user);
    notify({ title: 'Profile picture removed' });
  }

  async function updateProfile(username: string) {
    const result = await api.patch<{ user: User }>('/api/profile', { username });
    setUser(result.user);
    notify({ title: 'Profile updated' });
  }

  async function changePassword(currentPassword: string, newPassword: string) {
    await api.post('/api/auth/password', { currentPassword, newPassword });
    setUser((current) => (current ? { ...current, mustChangePassword: false } : current));
    notify({ title: 'Password updated', description: 'Other sessions were signed out.' });
  }

  async function updatePreferences(changes: Partial<UserPreferences>) {
    const result = await api.patch<{ preferences: UserPreferences }>('/api/auth/preferences', changes);
    setUser((current) => (current ? { ...current, preferences: result.preferences } : current));
    return result.preferences;
  }

  async function onUploaded(uploaded: FileItem[]) {
    setDataRev((value) => value + 1);
    let copied = false;
    const shouldCopy = user ? user.preferences.copy_after_upload !== false : true;
    if (shouldCopy && uploaded[0]?.url) {
      try {
        await copyText(uploaded[0].shareUrl || uploaded[0].url);
        copied = true;
      } catch {
        copied = false;
      }
    }
    setUploadResult(uploaded);
    setCopiedAutomatically(copied);
    notify({
      title: `${uploaded.length} file${uploaded.length === 1 ? '' : 's'} uploaded`,
      description: copied
        ? 'The first share link is in your clipboard.'
        : !shouldCopy
          ? 'Your links are ready in the upload dialog.'
        : uploaded.length === 1
          ? uploaded[0].shareUrl || uploaded[0].url
          : `${uploaded[0].shareUrl || uploaded[0].url} and ${uploaded.length - 1} more`,
      tone: 'success',
    });
  }

  function selectView(next: LibraryView) {
    setView(next);
    localStorage.setItem('nimbus_view', next);
  }

  if (!setupLoaded && checking) return <BootScreen />;

  if (setupRequired) {
    return <SetupWizard bootstrap={bootstrap} onComplete={handleSetupComplete} />;
  }

  if (checking) return <BootScreen />;

  if (!user) {
    if (route === 'status') return <StatusPage bootstrap={bootstrap} standalone />;
    if (registerCode) {
      return (
        <RegisterPage
          code={registerCode}
          bootstrap={bootstrap}
          onRegistered={(nextUser) => {
            window.history.replaceState({}, '', '/');
            handleLogin(nextUser);
          }}
          onHome={() => {
            window.history.replaceState({}, '', '/');
            setShowLogin(false);
            window.location.reload();
          }}
        />
      );
    }
    if (bootstrap?.lockdown && !showLogin) {
      return (
        <div className="flex min-h-dvh items-center justify-center bg-background px-4">
          <div className="glass-card max-w-md rounded-2xl p-6 text-center">
            <div className="mx-auto grid size-12 place-items-center rounded-2xl border border-warning/25 bg-warning/10 text-warning">!</div>
            <h1 className="mt-4 text-xl font-semibold tracking-tight">Lockdown active</h1>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              This instance is temporarily restricting access. Administrators can sign in and review the server.
            </p>
            <Button className="mt-5" variant="outline" onClick={() => setShowLogin(true)}>Administrator sign in</Button>
          </div>
        </div>
      );
    }
    if (bootstrap?.publicUploads && !showLogin) {
      return (
        <div className="min-h-dvh bg-background">
          <HomePage
            user={null}
            bootstrap={bootstrap}
            onFiles={(files) => openUpload(Array.from(files))}
            onLogin={() => setShowLogin(true)}
            onNavigate={() => setShowLogin(true)}
          />
          <UploadDialog
            open={uploadOpen}
            initialFiles={uploadFiles}
            folders={[]}
            chunkSize={bootstrap?.chunkSize || 4 * 1024 * 1024}
            maxUploadBytes={bootstrap?.publicUploadLimits?.maxUploadBytes || bootstrap?.maxUploadBytes || 100 * 1024 * 1024}
            defaults={BLANK_PREFS}
            onClose={() => {
              setUploadOpen(false);
              setUploadFiles([]);
            }}
            onComplete={onUploaded}
          />
          <UploadSuccessDialog
            files={uploadResult}
            copiedAutomatically={copiedAutomatically}
            canManage={false}
            onClose={() => setUploadResult([])}
          />
        </div>
      );
    }
    return (
      <div className="relative">
        <Login bootstrap={bootstrap} onLogin={handleLogin} />
        {bootstrap?.publicUploads ? (
          <button
            type="button"
            className="fixed right-4 top-4 rounded-full border border-border/60 bg-card/80 px-3 py-1.5 text-2xs font-medium text-muted-foreground backdrop-blur hover:text-foreground"
            onClick={() => setShowLogin(false)}
          >
            Public upload
          </button>
        ) : null}
      </div>
    );
  }

  const declutter = Boolean(user.preferences.declutter);
  const confirmCopy = getConfirmCopy(confirmTarget);

  return (
    <div className="flex min-h-dvh flex-col pb-16 md:pb-0">
      <Header
        user={user}
        route={route}
        declutter={declutter}
        siteName={bootstrap?.name || 'Nimbus'}
        onNavigate={navigate}
        onUpload={() => {
          const input = document.createElement('input');
          input.type = 'file';
          input.multiple = true;
          input.onchange = () => {
            if (input.files) openUpload(Array.from(input.files));
          };
          input.click();
        }}
        onLogout={logout}
      />

      <div className="flex-1">
        {bootstrap?.lockdown ? (
          <div className="border-b border-destructive/30 bg-destructive/10 px-4 py-2">
            <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2">
              <p className="text-2xs font-semibold text-destructive">Lockdown mode is active: non-admin access, public uploads, registration, and public file links are disabled.</p>
              <Button variant="outline" size="sm" onClick={() => navigate('admin')}>Review in admin</Button>
            </div>
          </div>
        ) : null}
        {user.mustChangePassword && route !== 'settings' ? (
          <div className="border-b border-warning/20 bg-warning/10 px-4 py-2">
            <div className="mx-auto flex max-w-6xl items-center justify-between gap-3">
              <p className="flex items-center gap-1.5 text-2xs text-warning">
                <KeyRound className="size-3.5" aria-hidden="true" />
                Your password was reset by an administrator. Change it now.
              </p>
              <Button variant="outline" size="sm" onClick={() => navigate('settings')}>Change password</Button>
            </div>
          </div>
        ) : null}
        {route === 'status' ? <StatusPage bootstrap={bootstrap} /> : null}

        {route === 'home' ? (
          <HomePage
            user={user}
            bootstrap={bootstrap}
            onFiles={(incoming) => openUpload(Array.from(incoming))}
            onLogin={() => setShowLogin(true)}
            onNavigate={navigate}
          />
        ) : null}

        {route === 'library' ? (
          <LibraryPage
            stats={stats}
            files={files}
            total={total}
            hasMore={hasMore}
            loading={libraryLoading}
            loadingMore={libraryLoadingMore}
            query={query}
            onQuery={setQuery}
            kind={kind}
            onKind={(next) => {
              setKind(next);
              setPage(1);
            }}
            folder={folder}
            onFolder={(next) => {
              setFolder(next);
              setPage(1);
            }}
            sort={sort}
            onSort={(next) => {
              setSort(next);
              setPage(1);
            }}
            view={view}
            onView={selectView}
            folders={folders}
            chunkSize={bootstrap?.chunkSize || 4 * 1024 * 1024}
            maxUploadBytes={user.maxUploadBytes || bootstrap?.maxUploadBytes || 100 * 1024 * 1024}
            onFiles={openUpload}
            onOpen={setDetailFile}
            onDelete={(file) => deleteTarget({ kind: 'file', item: file })}
            onLoadMore={loadMore}
            onNavigate={navigate}
            galleryOnly
            declutter={declutter}
            isAdmin={user.role === 'admin'}
            owners={adminUsers}
            ownerFilter={ownerFilter}
            onOwner={(next) => {
              setOwnerFilter(next);
              setPage(1);
            }}
          />
        ) : null}

        {route === 'links' ? (
          <LinksPage
            links={links}
            loading={linksLoading}
            isAdmin={user.role === 'admin'}
            onCreate={createLink}
            onUpdate={updateLink}
            onDelete={(link) => setConfirmTarget({ kind: 'link', item: link })}
          />
        ) : null}

        {route === 'reports' ? <ReportsPage /> : null}

        {route === 'api' ? (
          <ApiPage
            baseUrl={bootstrap?.siteUrl || window.location.origin}
            tokens={tokens}
            loading={tokensLoading}
            maxUploadBytes={user.maxUploadBytes || bootstrap?.maxUploadBytes || 100 * 1024 * 1024}
            chunkSize={bootstrap?.chunkSize || 4 * 1024 * 1024}
            onCreateToken={createToken}
            onDeleteToken={(token) => setConfirmTarget({ kind: 'token', item: token })}
          />
        ) : null}

        {route === 'settings' ? (
          <SettingsPage
            user={user}
            bootstrap={bootstrap}
            folders={folders}
            foldersLoading={foldersLoading}
            onUpdateProfile={updateProfile}
            onUploadAvatar={uploadAvatar}
            onRemoveAvatar={removeAvatar}
            onChangePassword={changePassword}
            onCreateFolder={createFolder}
            onDeleteFolder={(folderItem) => setConfirmTarget({ kind: 'folder', item: folderItem })}
            onUpdateFolder={updateFolderVisibility}
            onUpdatePreferences={updatePreferences}
            onOpenAdmin={() => navigate('admin')}
            apiBaseUrl={bootstrap?.siteUrl || window.location.origin}
            tokens={tokens}
            tokensLoading={tokensLoading}
            onCreateToken={createToken}
            onDeleteToken={(token) => setConfirmTarget({ kind: 'token', item: token })}
            maxUploadBytes={user.maxUploadBytes || bootstrap?.maxUploadBytes || 100 * 1024 * 1024}
            chunkSize={bootstrap?.chunkSize || 4 * 1024 * 1024}
          />
        ) : null}

        {route === 'admin' && user.role === 'admin' ? (
          <Suspense fallback={<div className="mx-auto w-full max-w-6xl px-4 py-6"><SpinnerBlock label="Loading admin console…" /></div>}>
            <AdminPage
              user={user}
              bootstrap={bootstrap}
              onDataChanged={() => setDataRev((value) => value + 1)}
              onSettingsChanged={refreshBootstrap}
              onNavigate={navigate}
              onViewUserFiles={(ownerId) => {
                setOwnerFilter(ownerId);
                navigate('library');
              }}
              onOpenFile={openAdminFile}
            />
          </Suspense>
        ) : null}
      </div>

      <Footer version={bootstrap?.version || '1.0.2'} declutter={declutter} siteName={bootstrap?.name || 'Nimbus'} />

      <UploadDialog
        open={uploadOpen}
        initialFiles={uploadFiles}
        folders={folders}
        chunkSize={bootstrap?.chunkSize || 4 * 1024 * 1024}
        maxUploadBytes={user.maxUploadBytes || bootstrap?.maxUploadBytes || 100 * 1024 * 1024}
        defaults={user.preferences}
        onClose={() => {
          setUploadOpen(false);
          setUploadFiles([]);
        }}
        onComplete={onUploaded}
      />

      <FileDetail
        file={detailFile}
        folders={folders}
        currentUserId={user.id}
        onClose={() => setDetailFile(null)}
        onDelete={(file) => deleteTarget({ kind: 'file', item: file })}
        onUpdated={(file) => {
          setDetailFile(file);
          setDataRev((value) => value + 1);
        }}
      />

      <UploadSuccessDialog
        files={uploadResult}
        copiedAutomatically={copiedAutomatically}
        onClose={() => setUploadResult([])}
      />

      <ConfirmDialog
        open={Boolean(confirmTarget)}
        title={confirmCopy.title}
        description={confirmCopy.description}
        confirmLabel={confirmCopy.label}
        busy={confirmBusy}
        onClose={() => {
          if (!confirmBusy) setConfirmTarget(null);
        }}
        onConfirm={confirmAction}
      />
    </div>
  );
}

function BootScreen() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-background">
      <div className="grid size-12 place-items-center rounded-2xl bg-primary text-primary-foreground shadow-xl shadow-black/30">
        <CloudUpload className="size-6" aria-hidden="true" />
      </div>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner />
        <span role="status" aria-live="polite">
          Opening Nimbus…
        </span>
      </div>
    </div>
  );
}

function getConfirmCopy(target: ConfirmTarget | null) {
  if (!target) return { title: '', description: '', label: 'Delete' };
  if (target.kind === 'file') {
    return {
      title: `Delete “${target.item.originalName}”?`,
      description: 'The file and its thumbnail will be removed from disk.',
      label: 'Delete file',
    };
  }
  if (target.kind === 'folder') {
    return {
      title: `Delete “${target.item.name}”?`,
      description: 'Files inside this folder will move to Unfiled. No files will be deleted.',
      label: 'Delete folder',
    };
  }
  if (target.kind === 'link') {
    return {
      title: `Delete /s/${target.item.code}?`,
      description: 'The short link will stop redirecting immediately.',
      label: 'Delete link',
    };
  }
  return {
    title: `Revoke “${target.item.name}”?`,
    description: 'Any client using this token will lose access immediately.',
    label: 'Revoke token',
  };
}
