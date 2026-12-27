/**
 * The app shell (DESIGN.md, Shell): the side menu is a white card that floats beside the page.
 * It folds to an icon rail (remembered), and under 900px it is a drawer opened from
 * a bar at the top. While something deploys, the menu says so on every page.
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
import { isPendingDeploymentStatus, logout, type Me } from '../api';
import { useGlobalDeployments } from '../hooks';
import { resolvedTheme, setTheme, type ResolvedTheme } from '../lib/theme';
import { Lane } from './Releases';
import { ICON_STROKE } from './ui';

const COLLAPSE_KEY = 'shipway.sidebar';
/** Below this width the menu is a drawer; matches the shell's `min-[900px]` classes. */
const PHONE_QUERY = '(max-width: 899px)';

const SIDE_FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus';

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
      className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg text-soft transition-colors duration-150 ease-out hover:bg-surface-2 hover:text-ink ${SIDE_FOCUS}`}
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
        className={`flex h-11 items-center rounded-xl text-base transition-colors duration-150 ease-out ${SIDE_FOCUS} ${
          collapsed ? 'justify-center' : 'gap-3 px-3.5'
        } ${active ? 'bg-ink font-medium text-page' : 'font-medium text-soft hover:bg-surface-2 hover:text-ink'}`}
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
    <Link href="/" onClick={onNavigate} aria-label="Shipway home" className={`flex items-center gap-2.5 rounded-lg p-1 ${SIDE_FOCUS}`}>
      <img src="/logo.png" alt="" className="h-8 w-8 shrink-0" />
      {!collapsed && <span className="text-[19px] font-semibold tracking-[-0.01em] text-ink">Shipway</span>}
    </Link>
  );
}

/** What is being deployed right now, on every page, and the way to its log. Nothing when nothing is. */
function Deploying({ collapsed, onNavigate }: { collapsed: boolean; onNavigate: () => void }) {
  const running = useGlobalDeployments().data?.filter((deployment) => isPendingDeploymentStatus(deployment.status)) ?? [];
  const first = running.find((deployment) => deployment.status === 'running') ?? running[0];
  if (!first) return null;
  const waiting = first.status === 'queued';
  const label = `${waiting ? 'Queued' : 'Deploying'}: ${first.projectName}`;

  return (
    <span className="group relative mx-3 mb-3 block">
      <Link
        href={`/projects/${String(first.projectId)}/deployments/${String(first.id)}`}
        onClick={onNavigate}
        aria-label={collapsed ? label : undefined}
        className={`block rounded-xl bg-accent-soft text-accent-text transition-opacity duration-150 ease-out hover:opacity-80 ${SIDE_FOCUS} ${collapsed ? 'px-1.5 py-3' : 'p-3'}`}
      >
        {!collapsed && (
          <span className="mb-2 block text-sm">
            <span className="block truncate font-semibold">{first.projectName}</span>
            <span className="block text-xs">
              {waiting ? 'Waiting to deploy' : 'Deploying now'}
              {running.length > 1 && `, and ${String(running.length - 1)} more`}
            </span>
          </span>
        )}
        <Lane running={!waiting} />
      </Link>
      {collapsed && <RailTip label={label} />}
    </span>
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
        <header inert={drawer} className="sticky top-0 z-20 flex h-14 items-center gap-1 bg-page px-2">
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
          className={`flex flex-col bg-surface ${
            phone ? 'fixed inset-y-2 left-2 z-40 w-[280px] rounded-2xl shadow-lg' : `sticky top-3.5 z-20 my-3.5 ml-3.5 h-[calc(100vh-1.75rem)] shrink-0 rounded-[24px] shadow-card transition-[width] duration-200 ease-out ${collapsed ? 'w-[68px]' : 'w-[248px]'}`
          }`}
        >
          <div className={collapsed ? 'flex flex-col items-center gap-1 pt-4 pb-1' : 'flex items-center px-3.5 pt-4 pb-2'}>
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

          <nav aria-label="Primary" className={`flex flex-1 flex-col gap-1 px-3 py-2 ${collapsed ? '' : 'overflow-y-auto'}`}>
            {MAIN_ITEMS.map((item) => (
              <NavLink key={item.href} item={item} active={isActive(item.href)} collapsed={collapsed} onNavigate={closeDrawer} />
            ))}
            {ADMIN_ITEMS.map((item) => (
              <NavLink key={item.href} item={item} active={isActive(item.href)} collapsed={collapsed} onNavigate={closeDrawer} />
            ))}
          </nav>

          {/* Home has a card for it. */}
          {location !== '/' && <Deploying collapsed={collapsed} onNavigate={closeDrawer} />}

          <span className="group relative mx-3 mb-3 block">
            <Link
              href="/projects/new"
              onClick={closeDrawer}
              aria-label={collapsed ? 'New project' : undefined}
              className="flex h-11 items-center justify-center gap-1.5 rounded-full bg-primary text-base font-medium text-primary-fg transition-colors duration-150 ease-out hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
            >
              <Plus size={17} strokeWidth={2.25} aria-hidden />
              {!collapsed && 'New project'}
            </Link>
            {collapsed && <RailTip label="New project" />}
          </span>

          <div className="relative px-3 pb-3">
            {menuOpen && (
              <>
                <button type="button" aria-label="Close the account menu" onClick={() => setMenuOpen(false)} className="fixed inset-0 z-10 cursor-default" tabIndex={-1} />
                <div
                  className={`absolute z-20 rounded-xl bg-surface p-1 shadow-lg ${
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
              className={`flex w-full items-center rounded-xl p-1.5 text-left transition-colors duration-150 ease-out hover:bg-surface-2 ${SIDE_FOCUS} ${collapsed ? 'justify-center' : 'gap-2.5'}`}
            >
              <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-accent-soft text-sm font-semibold text-accent-text">
                {user.name.slice(0, 1).toUpperCase()}
              </span>
              {!collapsed && (
                <>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-ink">{user.name}</span>
                    <span className="block truncate text-xs text-soft">{user.email}</span>
                  </span>
                  <ChevronsUpDown size={15} strokeWidth={ICON_STROKE} className="shrink-0 text-soft" aria-hidden />
                </>
              )}
            </button>
          </div>
        </aside>
      )}

      <main inert={drawer} className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-[1400px] px-4 pt-3 pb-10 sm:px-6 min-[900px]:px-7 min-[900px]:pt-8">{children}</div>
      </main>
    </div>
  );
}
