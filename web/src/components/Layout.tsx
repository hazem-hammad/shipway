/**
 * The app shell (DESIGN.md, Shell): the blue side menu beside the page. It folds to a 56px icon rail
 * (remembered), and under 900px it is a drawer opened from a bar at the top.
 */
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import {
  ChevronsUpDown,
  ClipboardList,
  Database,
  FolderGit2,
  LayoutGrid,
  LogOut,
  Menu,
  MoonStar,
  PanelLeft,
  PanelLeftClose,
  Plus,
  Rocket,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { logout, type Me } from '../api';
import { resolvedTheme, setTheme, type ResolvedTheme } from '../lib/theme';
import { ICON_STROKE } from './ui';

const COLLAPSE_KEY = 'shipway.sidebar';
/** Below this width the menu is a drawer; matches the shell's `min-[900px]` classes. */
const PHONE_QUERY = '(max-width: 899px)';

const SIDE_FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white';

interface NavItem {
  href: string;
  label: string;
  icon: ComponentType<{ size?: number | string; strokeWidth?: number | string; className?: string }>;
}

const MAIN_ITEMS: NavItem[] = [
  { href: '/', label: 'Home', icon: LayoutGrid },
  { href: '/projects', label: 'Projects', icon: FolderGit2 },
  { href: '/deployments', label: 'Deployments', icon: Rocket },
  { href: '/databases', label: 'Databases', icon: Database },
];

const ADMIN_ITEMS: NavItem[] = [
  { href: '/settings', label: 'Settings', icon: Settings },
  { href: '/audit', label: 'Audit log', icon: ClipboardList },
];

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === 'collapsed';
  } catch {
    return false;
  }
}

function usePhone(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE_QUERY).matches);
  useEffect(() => {
    const query = window.matchMedia(PHONE_QUERY);
    const update = () => setPhone(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return phone;
}

/** Names an icon in the folded rail. */
function RailTip({ label }: { label: string }) {
  return (
    <span
      role="tooltip"
      className="pointer-events-none absolute top-1/2 left-full z-30 ml-2 -translate-y-1/2 rounded-md bg-ink px-2 py-1 text-xs font-medium whitespace-nowrap text-page opacity-0 transition-opacity delay-100 duration-150 group-focus-within:opacity-100 group-hover:opacity-100"
    >
      {label}
    </span>
  );
}

function SideIconButton({ label, onClick, children, ...rest }: { label: string; onClick: () => void; children: ReactNode; 'aria-expanded'?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      {...rest}
      className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg text-side-ink-2 transition-colors duration-150 ease-out hover:bg-side-hover hover:text-side-ink ${SIDE_FOCUS}`}
    >
      {children}
    </button>
  );
}

function NavLink({ item, active, collapsed, onNavigate }: { item: NavItem; active: boolean; collapsed: boolean; onNavigate: () => void }) {
  const Icon = item.icon;
  return (
    <span className="group relative block">
      <Link
        href={item.href}
        onClick={onNavigate}
        aria-current={active ? 'page' : undefined}
        aria-label={collapsed ? item.label : undefined}
        className={`flex h-9 items-center rounded-lg text-base transition-colors duration-150 ease-out ${SIDE_FOCUS} ${
          collapsed ? 'justify-center' : 'gap-2.5 px-2.5'
        } ${active ? 'bg-side-on font-semibold text-side-ink' : 'font-medium text-side-ink-2 hover:bg-side-hover hover:text-side-ink'}`}
      >
        <Icon size={18} strokeWidth={ICON_STROKE} className="shrink-0" />
        {!collapsed && <span className="truncate">{item.label}</span>}
      </Link>
      {collapsed && <RailTip label={item.label} />}
    </span>
  );
}

function Brand({ collapsed = false, onNavigate }: { collapsed?: boolean; onNavigate?: () => void }) {
  return (
    <Link href="/" onClick={onNavigate} aria-label="Shipway home" className={`flex items-center gap-2 rounded-lg p-1 ${SIDE_FOCUS}`}>
      <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-white">
        <img src="/logo-sidebar.png" alt="" className="h-5 w-5" />
      </span>
      {!collapsed && <span className="text-[16px] font-semibold text-side-ink">Shipway</span>}
    </Link>
  );
}

export default function Layout({ user, children }: { user: Me; children: ReactNode }) {
  const [location] = useLocation();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const [folded, setFolded] = useState(readCollapsed);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setThemeState] = useState<ResolvedTheme>(resolvedTheme);
  const [menuOpen, setMenuOpen] = useState(false);
  const drawerRef = useRef<HTMLElement>(null);
  const collapsed = folded && !phone;
  const drawer = phone && drawerOpen;

  // The open drawer takes the focus, keeps the page behind it still, and gives both back on closing.
  useEffect(() => {
    if (!drawer) return;
    const before = document.activeElement;
    drawerRef.current?.querySelector<HTMLElement>('a, button')?.focus();
    document.body.style.overflow = 'hidden';
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setDrawerOpen(false);
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = '';
      if (before instanceof HTMLElement) before.focus();
    };
  }, [drawer]);

  function toggleFolded() {
    const next = !folded;
    setFolded(next);
    try {
      if (next) localStorage.setItem(COLLAPSE_KEY, 'collapsed');
      else localStorage.removeItem(COLLAPSE_KEY);
    } catch {
      // Storage unavailable: the choice still holds for this page load.
    }
  }

  function toggleTheme() {
    const next: ResolvedTheme = resolvedTheme() === 'dark' ? 'light' : 'dark';
    setTheme(next);
    setThemeState(next);
  }

  async function handleSignOut() {
    setMenuOpen(false);
    await logout();
    queryClient.setQueryData(['me'], undefined);
    await queryClient.invalidateQueries({ queryKey: ['me'] });
  }

  function isActive(href: string): boolean {
    if (href === '/') return location === '/';
    return location === href || location.startsWith(`${href}/`);
  }

  const closeDrawer = () => setDrawerOpen(false);
  const themeButton = (
    <SideIconButton label={theme === 'dark' ? 'Use the light theme' : 'Use the dark theme'} onClick={toggleTheme}>
      {theme === 'dark' ? <MoonStar size={17} strokeWidth={ICON_STROKE} /> : <Sun size={17} strokeWidth={ICON_STROKE} />}
    </SideIconButton>
  );

  return (
    <div className="min-h-screen bg-page min-[900px]:flex">
      {phone && (
        <header inert={drawer} className="side-surface sticky top-0 z-20 flex h-12 items-center gap-1 px-2">
          <SideIconButton label="Open the menu" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}>
            <Menu size={20} strokeWidth={ICON_STROKE} />
          </SideIconButton>
          <Brand />
          <span className="flex-1" />
          {themeButton}
        </header>
      )}

      {drawer && <div aria-hidden onClick={closeDrawer} className="fixed inset-0 z-30 bg-black/45" />}

      {(!phone || drawerOpen) && (
        <aside
          ref={drawerRef}
          {...(drawer ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Menu' } : {})}
          className={`side-surface flex flex-col ${
            phone ? 'fixed inset-y-0 left-0 z-40 w-[272px] shadow-lg' : `sticky top-0 z-20 h-screen shrink-0 transition-[width] duration-200 ease-out ${collapsed ? 'w-14' : 'w-[228px]'}`
          }`}
        >
          <div className={collapsed ? 'flex flex-col items-center gap-1 pt-2.5 pb-1' : 'flex items-center px-2.5 pt-2.5 pb-1'}>
            <Brand collapsed={collapsed} onNavigate={closeDrawer} />
            {!collapsed && <span className="flex-1" />}
            {!phone && themeButton}
            {phone ? (
              <SideIconButton label="Close the menu" onClick={closeDrawer}>
                <X size={19} strokeWidth={ICON_STROKE} />
              </SideIconButton>
            ) : (
              <SideIconButton label={collapsed ? 'Expand the menu' : 'Fold the menu'} onClick={toggleFolded}>
                {collapsed ? <PanelLeft size={17} strokeWidth={ICON_STROKE} /> : <PanelLeftClose size={17} strokeWidth={ICON_STROKE} />}
              </SideIconButton>
            )}
          </div>

          <nav aria-label="Primary" className={`flex flex-1 flex-col gap-0.5 px-2.5 py-2 ${collapsed ? '' : 'overflow-y-auto'}`}>
            <span className="group relative mb-2.5 block">
              <Link
                href="/projects/new"
                onClick={closeDrawer}
                aria-label={collapsed ? 'New project' : undefined}
                className="flex h-9 items-center justify-center gap-1.5 rounded-lg bg-white text-base font-semibold text-[#1558bc] transition-colors duration-150 ease-out hover:bg-[#e9f2fe] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-side"
              >
                <Plus size={17} strokeWidth={2.25} aria-hidden />
                {!collapsed && 'New project'}
              </Link>
              {collapsed && <RailTip label="New project" />}
            </span>

            {MAIN_ITEMS.map((item) => (
              <NavLink key={item.href} item={item} active={isActive(item.href)} collapsed={collapsed} onNavigate={closeDrawer} />
            ))}
            <div className="my-2 border-t border-side-line" />
            {ADMIN_ITEMS.map((item) => (
              <NavLink key={item.href} item={item} active={isActive(item.href)} collapsed={collapsed} onNavigate={closeDrawer} />
            ))}
          </nav>

          <div className="relative border-t border-side-line p-2">
            {menuOpen && (
              <>
                <button type="button" aria-label="Close the account menu" onClick={() => setMenuOpen(false)} className="fixed inset-0 z-10 cursor-default" tabIndex={-1} />
                <div
                  className={`absolute z-20 rounded-xl border border-line bg-surface p-1 shadow-lg ${
                    collapsed ? 'bottom-2 left-full ml-2 w-max' : 'right-2 bottom-full left-2 mb-1'
                  }`}
                >
                  <button
                    type="button"
                    autoFocus
                    onClick={() => void handleSignOut()}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.stopPropagation();
                        setMenuOpen(false);
                      }
                    }}
                    className="flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-base whitespace-nowrap text-ink transition-colors duration-150 ease-out hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    <LogOut size={16} strokeWidth={ICON_STROKE} className="text-icon" aria-hidden />
                    Sign out
                  </button>
                </div>
              </>
            )}
            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              aria-expanded={menuOpen}
              aria-label={collapsed ? `Account: ${user.name}` : undefined}
              title={collapsed ? user.name : undefined}
              className={`flex w-full items-center rounded-lg p-1.5 text-left transition-colors duration-150 ease-out hover:bg-side-hover ${SIDE_FOCUS} ${collapsed ? 'justify-center' : 'gap-2.5'}`}
            >
              <span aria-hidden className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-side-on text-xs font-semibold text-side-ink">
                {user.name.slice(0, 1).toUpperCase()}
              </span>
              {!collapsed && (
                <>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-side-ink">{user.name}</span>
                    <span className="block truncate text-xs text-side-ink-3">{user.email}</span>
                  </span>
                  <ChevronsUpDown size={15} strokeWidth={ICON_STROKE} className="shrink-0 text-side-ink-3" aria-hidden />
                </>
              )}
            </button>
          </div>
        </aside>
      )}

      <main inert={drawer} className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-[1360px] px-4 py-5 sm:px-6 min-[900px]:px-8 min-[900px]:py-6">{children}</div>
      </main>
    </div>
  );
}
