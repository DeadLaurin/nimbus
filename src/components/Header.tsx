import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  CloudUpload,
  HardDrive,
  House,
  Images,
  Link2,
  LogOut,
  Settings,
  ShieldCheck,
  Upload,
  UserRound,
} from 'lucide-react';
import type { User } from '../lib/types';
import { cn } from '../lib/utils';
import { Badge } from './ui';

export type Route = 'home' | 'library' | 'links' | 'reports' | 'api' | 'settings' | 'admin' | 'status' | 'storage';

const navigation: { route: Route; label: string; icon: typeof Images; adminOnly?: boolean }[] = [
  { route: 'home', label: 'Upload', icon: House },
  { route: 'library', label: 'Library', icon: Images },
  { route: 'links', label: 'Short links', icon: Link2 },
  { route: 'storage', label: 'Storage', icon: HardDrive },
  { route: 'admin', label: 'Admin', icon: ShieldCheck, adminOnly: true },
];

export function Header({
  user,
  route,
  declutter,
  storageEnabled,
  siteName,
  onNavigate,
  onUpload,
  onLogout,
}: {
  user: User;
  route: Route;
  declutter: boolean;
  storageEnabled?: boolean;
  siteName: string;
  onNavigate: (route: Route) => void;
  onUpload: () => void;
  onLogout: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const items = navigation.filter((item) => (item.route !== 'storage' || storageEnabled) && (!item.adminOnly || user.role === 'admin') && (!declutter || ['home', 'library'].includes(item.route)));
  const mobileItems = declutter
    ? [
        { route: 'home' as Route, label: 'Upload', icon: House },
        { route: 'library' as Route, label: 'Library', icon: Images },
        { route: 'settings' as Route, label: 'Account', icon: Settings },
      ]
    : [
        { route: 'home' as Route, label: 'Upload', icon: House },
        { route: 'library' as Route, label: 'Library', icon: Images },
        ...(storageEnabled ? [{ route: 'storage' as Route, label: 'Storage', icon: HardDrive }] : []),
        ...(user.role === 'admin' ? [{ route: 'admin' as Route, label: 'Admin', icon: ShieldCheck }] : []),
        { route: 'settings' as Route, label: 'Account', icon: Settings },
      ];

  useEffect(() => {
    function close(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setMenuOpen(false);
    }
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, []);

  function navigate(route: Route) {
    setMenuOpen(false);
    onNavigate(route);
  }

  const menuBody = (
    <>
      <div className="border-b border-border px-3 py-3">
        <div className="flex items-center gap-2">
          <p className="truncate text-sm font-medium">{user.displayName || user.username}</p>
          {user.role === 'admin' ? <Badge variant="default">Admin</Badge> : null}
        </div>
        <p className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
          <UserRound className="size-3" aria-hidden="true" />
          @{user.username}
        </p>
      </div>
      <div className="py-1.5">
        {!declutter && (
          <div className="md:hidden">
            <MenuButton icon={House} label="Upload home" onClick={() => navigate('home')} />
            <MenuButton icon={Images} label="Library" onClick={() => navigate('library')} />
            {storageEnabled ? <MenuButton icon={HardDrive} label="Storage" onClick={() => navigate('storage')} /> : null}
            {user.role === 'admin' ? <MenuButton icon={ShieldCheck} label="Admin console" onClick={() => navigate('admin')} /> : null}
          </div>
        )}
        <MenuButton icon={Settings} label="Account settings" onClick={() => navigate('settings')} />
      </div>
      <div className="border-t border-border py-1.5">
        <MenuButton icon={LogOut} label="Sign out" destructive onClick={() => { setMenuOpen(false); onLogout(); }} />
      </div>
    </>
  );

  return (
    <div ref={menuRef}>
      <aside className="fixed left-0 top-0 z-50 hidden h-dvh w-[72px] flex-col items-center border-r border-border bg-card py-5 md:flex">
        <button
          type="button"
          onClick={() => navigate('home')}
          title={siteName}
          className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary text-primary-foreground transition-colors hover:bg-[#E06A63] focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          aria-label={`${siteName} home`}
        >
          <CloudUpload className="size-[18px]" aria-hidden="true" />
        </button>

        <nav className="mt-9 flex flex-1 flex-col items-center gap-1.5" aria-label="Primary navigation">
          {items.map((item) => {
            const Icon = item.icon;
            const active = route === item.route;
            return (
              <button
                key={item.route}
                type="button"
                onClick={() => navigate(item.route)}
                title={item.label}
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'grid size-11 place-items-center rounded-xl transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none',
                  active
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
                )}
              >
                <Icon className="size-[18px]" aria-hidden="true" />
                <span className="sr-only">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="flex flex-col items-center gap-2.5">
          <button
            type="button"
            onClick={onUpload}
            title="Upload files"
            aria-label="Upload files"
            className="grid size-11 place-items-center rounded-xl bg-primary text-primary-foreground transition-colors hover:bg-[#E06A63] focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          >
            <Upload className="size-[18px]" aria-hidden="true" />
          </button>
          <div className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              className="grid size-9 place-items-center overflow-hidden rounded-xl border border-border bg-secondary text-xs font-semibold text-foreground transition-colors hover:border-primary/40 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
              aria-label="Account menu"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
            >
              {user.avatarUrl ? (
                <img src={user.avatarUrl} alt="" className="size-full object-cover" />
              ) : (
                (user.displayName || user.username).slice(0, 1).toUpperCase()
              )}
            </button>
            {menuOpen ? (
              <div
                role="menu"
                className="absolute bottom-0 left-[calc(100%+12px)] w-60 overflow-hidden rounded-xl border border-border bg-popover p-1.5 shadow-2xl shadow-black/45 animate-rise"
              >
                {menuBody}
              </div>
            ) : null}
          </div>
        </div>
      </aside>

      <header className="glass sticky top-0 z-50 flex items-center justify-between gap-3 px-4 py-3 backdrop-blur-md md:hidden">
        <button
          type="button"
          onClick={() => navigate('home')}
          className="flex min-w-0 items-center gap-2.5 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          aria-label={`${siteName} home`}
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-primary text-primary-foreground">
            <CloudUpload className="size-4" aria-hidden="true" />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="max-w-40 truncate text-[15px] font-semibold tracking-[-0.02em]">{siteName}</span>
            <span className="text-[10px] text-muted-foreground">Self-hosted</span>
          </span>
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onUpload}
            aria-label="Upload files"
            className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:bg-[#E06A63] focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
          >
            <Upload className="size-3.5" aria-hidden="true" />
            Upload
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              className="flex h-9 items-center gap-1 rounded-[10px] border border-border bg-card px-1.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none"
              aria-label="Account menu"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
            >
              <span className="grid size-6 place-items-center overflow-hidden rounded-md bg-secondary text-[10px] font-semibold text-foreground">
                {user.avatarUrl ? (
                  <img src={user.avatarUrl} alt="" className="size-full object-cover" />
                ) : (
                  (user.displayName || user.username).slice(0, 1).toUpperCase()
                )}
              </span>
              <ChevronDown className={cn('size-3.5 transition-transform', menuOpen && 'rotate-180')} aria-hidden="true" />
            </button>
            {menuOpen ? (
              <div
                role="menu"
                className="absolute right-0 top-[calc(100%+8px)] w-60 overflow-hidden rounded-xl border border-border bg-popover p-1.5 shadow-2xl shadow-black/45 animate-rise"
              >
                {menuBody}
              </div>
            ) : null}
          </div>
        </div>
      </header>

      <nav className="fixed inset-x-0 bottom-0 z-50 border-t border-border bg-background/95 px-2 pb-[max(0.4rem,env(safe-area-inset-bottom))] pt-1.5 backdrop-blur-md md:hidden" aria-label="Mobile navigation">
        <div className="mx-auto flex max-w-md items-stretch justify-around">
          {mobileItems.map((item) => {
            const Icon = item.icon;
            const active = route === item.route;
            return (
              <button
                key={item.route}
                type="button"
                onClick={() => navigate(item.route)}
                className={cn(
                  'flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-xl px-1 py-1.5 text-[10px] font-medium transition-colors focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:outline-none',
                  active ? 'text-primary' : 'text-muted-foreground',
                )}
                aria-current={active ? 'page' : undefined}
              >
                <Icon className="size-[18px]" aria-hidden="true" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

function MenuButton({
  icon: Icon,
  label,
  onClick,
  destructive,
}: {
  icon: typeof Settings;
  label: string;
  onClick: () => void;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors',
        destructive
          ? 'text-destructive hover:bg-destructive/10'
          : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
      )}
    >
      <Icon className="size-3.5" aria-hidden="true" />
      {label}
    </button>
  );
}

export function Footer({ version, declutter, siteName }: { version: string; declutter?: boolean; siteName: string }) {
  return (
    <footer className={cn('mt-auto border-t border-border px-5', declutter ? 'py-3' : 'py-4')}>
      <div className="mx-auto flex w-full max-w-[1120px] flex-col items-center justify-between gap-2 text-[11px] text-muted-foreground sm:flex-row">
        <div className="flex items-center gap-2">
          <span className="font-medium text-foreground/75">{siteName}</span>
          <span className="text-muted-foreground/50">·</span>
          <span>v{version}</span>
        </div>
        {!declutter ? (
          <div className="flex items-center gap-3">
            <span>Your files, your storage</span>
            <span className="text-muted-foreground/50">·</span>
            <a href="#/status" className="font-medium text-primary underline-offset-4 hover:underline">
              System status
            </a>
          </div>
        ) : null}
      </div>
    </footer>
  );
}
