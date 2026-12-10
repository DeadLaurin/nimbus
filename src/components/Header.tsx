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
import { Badge, Button } from './ui';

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

  return (
    <>
    <header className="glass sticky top-0 z-50 px-2 py-2.5 sm:px-4 sm:py-3">
      <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => onNavigate('home')}
          className="group flex min-w-0 items-center gap-2.5 rounded-xl pr-1 text-left focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          aria-label="Nimbus home"
        >
          <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-primary text-primary-foreground shadow-sm shadow-black/20 transition-transform group-hover:scale-[1.03]">
            <CloudUpload className="size-4 sm:size-[18px]" aria-hidden="true" />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="max-w-32 truncate text-base font-semibold tracking-tight sm:max-w-48 sm:text-lg">{siteName}</span>
            <span className="hidden text-2xs font-semibold uppercase tracking-[0.15em] text-muted-foreground sm:block">
              Self-hosted
            </span>
          </span>
        </button>

        <nav className="no-scrollbar hidden items-center gap-0.5 md:flex" aria-label="Primary navigation">
          {items.map((item) => {
            const Icon = item.icon;
            const active = route === item.route;
            return (
              <button
                key={item.route}
                type="button"
                onClick={() => onNavigate(item.route)}
                className={cn(
                  'flex h-9 items-center gap-2 rounded-lg px-2 text-xs font-medium transition-colors sm:h-10 sm:px-3 sm:text-sm',
                  active
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
                  item.route === 'admin' && 'hidden sm:flex',
                )}
                aria-current={active ? 'page' : undefined}
                aria-label={item.label}
              >
                <Icon className="size-4" aria-hidden="true" />
                <span className="hidden lg:inline">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <Button type="button" size="sm" onClick={onUpload} className="h-8 gap-1.5 px-2 xs:px-3">
            <Upload className="size-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Upload</span>
            <span className="sr-only sm:hidden">Upload files</span>
          </Button>

          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              className="flex h-8 items-center gap-1.5 rounded-lg border border-transparent pl-0.5 pr-1 text-muted-foreground transition-colors hover:border-border/50 hover:bg-secondary/70 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
              aria-label="Account menu"
              aria-expanded={menuOpen}
              aria-haspopup="menu"
            >
              <span className="grid size-7 place-items-center overflow-hidden rounded-md bg-secondary text-xs font-semibold text-foreground">
                {user.avatarUrl ? <img src={user.avatarUrl} alt="" className="size-full object-cover" /> : (user.displayName || user.username).slice(0, 1).toUpperCase()}
              </span>
              <ChevronDown className={cn('hidden size-3.5 transition-transform sm:block', menuOpen && 'rotate-180')} aria-hidden="true" />
            </button>

            {menuOpen ? (
              <div
                role="menu"
                className="absolute right-0 top-[calc(100%+8px)] w-60 overflow-hidden rounded-xl border border-border/60 bg-popover/95 p-1 shadow-2xl shadow-black/40 backdrop-blur-xl animate-rise"
              >
                <div className="border-b border-border/40 px-2.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-medium">{user.displayName || user.username}</p>
                    {user.role === 'admin' ? <Badge variant="default">Admin</Badge> : null}
                  </div>
                  <p className="mt-0.5 flex items-center gap-1 text-2xs text-muted-foreground">
                    <UserRound className="size-3" aria-hidden="true" />
                    @{user.username}
                  </p>
                </div>
                <div className="py-1">
                  <div className={declutter ? '' : 'md:hidden'}>
                    <MenuButton icon={House} label="Upload home" onClick={() => { setMenuOpen(false); onNavigate('home'); }} />
                    <MenuButton icon={Images} label="Library" onClick={() => { setMenuOpen(false); onNavigate('library'); }} />
                    {storageEnabled ? (
                      <MenuButton icon={HardDrive} label="Storage" onClick={() => { setMenuOpen(false); onNavigate('storage'); }} />
                    ) : null}
                    {user.role === 'admin' ? (
                      <MenuButton icon={ShieldCheck} label="Admin console" onClick={() => { setMenuOpen(false); onNavigate('admin'); }} />
                    ) : null}
                  </div>
                  <MenuButton icon={Settings} label="Account settings" onClick={() => { setMenuOpen(false); onNavigate('settings'); }} />
                </div>
                <div className="border-t border-border/40 py-1">
                  <MenuButton icon={LogOut} label="Sign out" destructive onClick={onLogout} />
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </header>
    <nav className="fixed inset-x-0 bottom-0 z-50 border-t border-border/50 bg-background/90 px-2 pb-[max(0.4rem,env(safe-area-inset-bottom))] pt-1.5 backdrop-blur-xl md:hidden" aria-label="Mobile navigation">
      <div className="mx-auto flex max-w-md items-stretch justify-around">
        {(declutter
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
            ]
        ).map((item) => {
          const Icon = item.icon;
          const active = route === item.route;
          return (
            <button
              key={item.route}
              type="button"
              onClick={() => onNavigate(item.route)}
              className={cn(
                'flex min-w-0 flex-1 flex-col items-center gap-0.5 rounded-lg px-1 py-1.5 text-[9px] font-semibold transition-colors',
                active ? 'text-primary' : 'text-muted-foreground',
              )}
              aria-current={active ? 'page' : undefined}
            >
              <Icon className={cn('size-[18px]', active && 'drop-shadow-[0_0_6px_rgba(215,255,99,0.35)]')} aria-hidden="true" />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
    </>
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
        'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-medium transition-colors',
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
    <footer className={cn('mt-auto border-t border-border/30 bg-muted/20 px-4', declutter ? 'py-3' : 'py-4')}>
      <div className="mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-2 text-[10px] text-muted-foreground sm:flex-row">
        <div className="flex items-center gap-2">
          <span className="font-medium text-foreground/80">{siteName}</span>
          <span className="text-muted-foreground/60">·</span>
          <span>v{version}</span>
        </div>
        {!declutter ? (
          <div className="flex items-center gap-3">
            <span>Your files, your storage</span>
            <span className="text-muted-foreground/60">·</span>
            <a href="#/status" className="font-medium text-primary hover:underline">
              System status
            </a>
          </div>
        ) : null}
      </div>
    </footer>
  );
}
