/**
 * The Projects list (route `/projects`): every project in one table, in the folder it belongs to.
 * `?folder=<slug>` opens one folder as a page of its own, where projects are added to it.
 *
 * A real `<table>`: this page answers questions across projects (what is down, which deployed last,
 * which are not on main), and that means comparing values down a column. "State" is the runtime and
 * "Last deployment" is the deployment, always two columns (see components/status.tsx). "State" is left
 * out when the server does not report it.
 *
 * Everything is filtered here and not by the server, since `GET /api/projects` returns the whole list.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ChevronRight, ExternalLink, Folder as FolderIcon, FolderInput, FolderPlus, LayoutGrid, Plus, Rows3, Search } from 'lucide-react';
import {
  ApiError,
  createFolder,
  deleteFolder,
  deployProject,
  patchProject,
  renameFolder,
  type DeploymentHistoryItem,
  type Folder,
  type LastDeployment,
  type ProjectListItem,
  type ProjectType,
} from '../api';
import { useDeploymentHistory, useFolders, useIsAdmin, useProjects } from '../hooks';
import { AddressMoveLine } from '../components/AddressMove';
import { CARD_GRID, CardsSkeleton, FolderCard, ProjectCard } from '../components/ProjectCard';
import { DeployStatus, isDown, RuntimeStatus } from '../components/status';
import { formatRelativeTime } from '../lib/format';
import {
  BranchLabel,
  Button,
  ButtonLink,
  Checkbox,
  Chip,
  EmptyState,
  ICON_STROKE,
  Input,
  PageHeader,
  Select,
  Skeleton,
  TableCard,
} from '../components/ui';

const PROJECT_TYPE_LABEL: Record<ProjectType, string> = {
  php: 'PHP',
  node: 'Node',
  nextjs: 'Next.js',
  python: 'Python',
  static: 'Static',
};

// ---------------------------------------------------------------------------
// View state
//
// Filters and sort live in the query string, not in component state: a narrowed list is then a link
// someone can send ("the failing ones"), it survives a reload and the Back button, and there is one
// source of truth to render from instead of two that can disagree.
// ---------------------------------------------------------------------------

/**
 * Which bucket a project falls in, by the outcome of its most recent deploy. Exhaustive on purpose:
 * every project lands in exactly one, so nothing can be invisible under every choice but
 * "Any result".
 *
 * `canceled` shares 'idle' with never-deployed — both mean the last attempt left nothing new
 * standing. That is not the same as never-deployed (an earlier release may still be serving), but
 * `lastDeployment` is the only history this endpoint returns, so a finer split would be a guess
 * dressed as a fact.
 *
 * The ids are kept from when these were called Live and Idle: they are in links people have.
 */
type StatusBucket = 'live' | 'building' | 'failed' | 'idle';
type StatusFilter = StatusBucket | 'all';
type RuntimeFilter = 'all' | 'running' | 'down' | 'not_here' | 'static';
type TypeFilter = ProjectType | 'all';
type SortKey = 'name' | 'type' | 'deployed' | 'created';
type SortDir = 'asc' | 'desc';

interface View {
  q: string;
  status: StatusFilter;
  runtime: RuntimeFilter;
  type: TypeFilter;
  sort: SortKey;
  dir: SortDir;
  /**
   * The open folder's slug, `''` for every project, or `NO_FOLDER`. It doesn't count toward
   * `viewNarrows` and Clear leaves it alone: clearing the filters inside a folder should not also
   * throw you out of the folder.
   */
  folder: string;
}

/** The projects in no folder. Never a real slug: those cannot start with a hyphen. */
const NO_FOLDER = '-';

const DEFAULT_VIEW: View = { q: '', status: 'all', runtime: 'all', type: 'all', sort: 'deployed', dir: 'desc', folder: '' };

const STATUS_OPTIONS: { id: StatusFilter; label: string }[] = [
  { id: 'all', label: 'Any result' },
  { id: 'live', label: 'Deployed' },
  { id: 'building', label: 'Deploying' },
  { id: 'failed', label: 'Failed' },
  { id: 'idle', label: 'Not deployed' },
];

const RUNTIME_OPTIONS: { id: RuntimeFilter; label: string }[] = [
  { id: 'all', label: 'Any state' },
  { id: 'running', label: 'Running' },
  { id: 'down', label: 'Down' },
  { id: 'not_here', label: 'Not on this server' },
  { id: 'static', label: 'On the web server' },
];

const TYPE_OPTIONS: { id: TypeFilter; label: string }[] = [
  { id: 'all', label: 'Any type' },
  { id: 'php', label: 'PHP' },
  { id: 'node', label: 'Node' },
  { id: 'nextjs', label: 'Next.js' },
  { id: 'python', label: 'Python' },
  { id: 'static', label: 'Static' },
];

/**
 * The table's columns, in render order. `sort` marks a column as clickable to sort by, and
 * `defaultDir` is the direction that column opens in — newest-first for dates, A-to-Z for text,
 * because that is the answer each one is usually being asked for.
 *
 * `hideBelow` drops a column on narrow viewports rather than letting the table scroll sideways:
 * project and last-deploy are the two that always earn their width.
 */
interface Column {
  id: string;
  label: string;
  sort?: SortKey;
  defaultDir?: SortDir;
  /** Tailwind responsive prefix at which this column appears; absent means always. */
  showFrom?: 'sm' | 'md' | 'lg' | 'xl';
  align?: 'right';
}

const COLUMNS: Column[] = [
  { id: 'project', label: 'Project', sort: 'name', defaultDir: 'asc' },
  { id: 'state', label: 'State', showFrom: 'sm' },
  { id: 'deploy', label: 'Last deployment', sort: 'deployed', defaultDir: 'desc', showFrom: 'sm' },
  { id: 'branch', label: 'Branch', showFrom: 'lg' },
  { id: 'type', label: 'Type', sort: 'type', defaultDir: 'asc', showFrom: 'md' },
  { id: 'created', label: 'Created', sort: 'created', defaultDir: 'desc', showFrom: 'xl' },
  { id: 'actions', label: '', align: 'right' },
];

/** `hidden md:table-cell` and friends — kept here so the header and body cells can never disagree
 * about which column is visible at which width. */
function columnVisibility(column: Column): string {
  if (!column.showFrom) return '';
  return { sm: 'hidden sm:table-cell', md: 'hidden md:table-cell', lg: 'hidden lg:table-cell', xl: 'hidden xl:table-cell' }[column.showFrom];
}

function isStatusFilter(value: string): value is StatusFilter {
  return STATUS_OPTIONS.some((tab) => tab.id === value);
}

function isRuntimeFilter(value: string): value is RuntimeFilter {
  return RUNTIME_OPTIONS.some((option) => option.id === value);
}

function isTypeFilter(value: string): value is TypeFilter {
  return TYPE_OPTIONS.some((option) => option.id === value);
}

function isSortKey(value: string): value is SortKey {
  return COLUMNS.some((column) => column.sort === value);
}

/** Reads the view out of the query string, falling back to the default for anything absent or
 * unrecognized — a hand-edited or stale URL sorts oddly at worst, never breaks the page. */
function parseView(search: string): View {
  const params = new URLSearchParams(search);
  const status = params.get('status') ?? '';
  const runtime = params.get('runtime') ?? '';
  const type = params.get('type') ?? '';
  const sort = params.get('sort') ?? '';
  const dir = params.get('dir') ?? '';
  return {
    q: params.get('q') ?? '',
    folder: params.get('folder') ?? '',
    status: isStatusFilter(status) ? status : DEFAULT_VIEW.status,
    runtime: isRuntimeFilter(runtime) ? runtime : DEFAULT_VIEW.runtime,
    type: isTypeFilter(type) ? type : DEFAULT_VIEW.type,
    sort: isSortKey(sort) ? sort : DEFAULT_VIEW.sort,
    dir: dir === 'asc' || dir === 'desc' ? dir : DEFAULT_VIEW.dir,
  };
}

/**
 * The query string for `view`, omitting anything at its default so an untouched page keeps a clean
 * `/projects` URL. `deleted` (the post-delete confirmation) rides along because it belongs to the
 * navigation that landed here, not to the view.
 */
function viewToSearch(view: View, deletedSlug: string | null): string {
  const params = new URLSearchParams();
  if (deletedSlug !== null) params.set('deleted', deletedSlug);
  if (view.folder !== '') params.set('folder', view.folder);
  if (view.q !== '') params.set('q', view.q);
  if (view.status !== DEFAULT_VIEW.status) params.set('status', view.status);
  if (view.runtime !== DEFAULT_VIEW.runtime) params.set('runtime', view.runtime);
  if (view.type !== DEFAULT_VIEW.type) params.set('type', view.type);
  if (view.sort !== DEFAULT_VIEW.sort || view.dir !== DEFAULT_VIEW.dir) {
    params.set('sort', view.sort);
    params.set('dir', view.dir);
  }
  const query = params.toString();
  return query === '' ? '' : `?${query}`;
}

/** True when rows are being *hidden* — sorting reorders without hiding anything, so it doesn't
 * count toward "n of m" or arm the Clear button. */
function viewNarrows(view: View): boolean {
  return view.q !== DEFAULT_VIEW.q || view.status !== DEFAULT_VIEW.status || view.runtime !== DEFAULT_VIEW.runtime || view.type !== DEFAULT_VIEW.type;
}

function statusBucket(project: ProjectListItem): StatusBucket {
  const last = project.lastDeployment;
  if (!last) return 'idle';
  switch (last.status) {
    case 'queued':
    case 'running':
      return 'building';
    case 'failed':
      return 'failed';
    // A rolled-back deploy left a release in place.
    case 'success':
    case 'rolled_back':
      return 'live';
    case 'canceled':
      return 'idle';
  }
}

function matchesRuntime(project: ProjectListItem, filter: RuntimeFilter): boolean {
  if (filter === 'all') return true;
  return filter === 'down' ? isDown(project.runtime) : project.runtime?.state === filter;
}

/** Everything a project can be found by: what it is called, where it is served, which branch ships,
 * and where the code comes from. */
function searchHaystack(project: ProjectListItem): string {
  return [project.name, project.slug, project.domain ?? '', project.branch, project.repo, project.repoUrl ?? ''].join(' ').toLowerCase();
}

function sortProjects(rows: ProjectListItem[], sort: SortKey, dir: SortDir): ProjectListItem[] {
  const sign = dir === 'asc' ? 1 : -1;
  // A copy, because the array handed in belongs to the query cache.
  return [...rows].sort((a, b) => {
    switch (sort) {
      case 'name':
        return sign * a.name.localeCompare(b.name);
      case 'type':
        return sign * PROJECT_TYPE_LABEL[a.type].localeCompare(PROJECT_TYPE_LABEL[b.type]) || a.name.localeCompare(b.name);
      case 'created':
        return sign * (a.createdAt - b.createdAt);
      case 'deployed': {
        const at = a.lastDeployment?.finishedAt ?? null;
        const bt = b.lastDeployment?.finishedAt ?? null;
        // Never-deployed rows have no date to be ordered by, so they sit at the bottom in *both*
        // directions rather than flooding the top the moment the sort is flipped.
        if (at === null && bt === null) return a.name.localeCompare(b.name);
        if (at === null) return 1;
        if (bt === null) return -1;
        return sign * (at - bt);
      }
    }
  });
}

function applyView(projects: ProjectListItem[], view: View): ProjectListItem[] {
  const needle = view.q.trim().toLowerCase();
  const matched = projects.filter((project) => {
    if (view.status !== 'all' && statusBucket(project) !== view.status) return false;
    if (!matchesRuntime(project, view.runtime)) return false;
    if (view.type !== 'all' && project.type !== view.type) return false;
    if (needle !== '' && !searchHaystack(project).includes(needle)) return false;
    return true;
  });
  return sortProjects(matched, view.sort, view.dir);
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ProjectsPage() {
  const projectsQuery = useProjects();
  const foldersQuery = useFolders();
  const isAdmin = useIsAdmin();
  const queryClient = useQueryClient();
  const [, navigate] = useLocation();
  const search = useSearch();
  const [deployingId, setDeployingId] = useState<number | null>(null);
  const [deployError, setDeployError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Folder editing state. All of it is transient UI — the folders themselves live in the query
  // cache — so it is plain `useState` rather than anything in the URL.
  const [folderError, setFolderError] = useState<string | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingFolder, setRenamingFolder] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmingFolderDelete, setConfirmingFolderDelete] = useState(false);

  const [addingProjects, setAddingProjects] = useState(false);
  /** The folder that was just made: it opens with the list to fill it from. */
  const justCreated = useRef<string | null>(null);
  const [closedFolders, setClosedFolders] = useState(readClosedFolders);
  const [layout, setLayout] = useState(readLayout);
  const history = useDeploymentHistory().data;

  const deletedSlug = new URLSearchParams(search).get('deleted');
  const view = parseView(search);

  const projects = useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);
  const folders = useMemo(() => foldersQuery.data ?? [], [foldersQuery.data]);

  const activeFolder = folders.find((folder) => folder.slug === view.folder) ?? null;
  /** `?folder=` names something that isn't there — deleted, or a bad link. Only once the list has
   * actually loaded, so the real folder view doesn't flash "not found" on the way in. */
  const folderMissing = view.folder !== '' && view.folder !== NO_FOLDER && activeFolder === null && foldersQuery.isSuccess;

  /** Which projects this page is about right now: all of them, one folder's, or those in none. */
  const scope = useMemo(() => {
    if (view.folder === '') return projects;
    if (view.folder === NO_FOLDER) return projects.filter((project) => project.folderId === null);
    return projects.filter((project) => project.folderId === activeFolder?.id);
  }, [projects, activeFolder, view.folder]);

  const showState = projects.some((project) => project.runtime !== undefined);

  const visible = useMemo(
    () => applyView(scope, view),
    [scope, view.q, view.status, view.runtime, view.type, view.sort, view.dir],
  );

  // A rename or a delete that was started belongs to the folder it was started in.
  useEffect(() => {
    setRenamingFolder(false);
    setConfirmingFolderDelete(false);
    setAddingProjects(justCreated.current === view.folder && view.folder !== '');
    justCreated.current = null;
  }, [view.folder]);

  function setView(next: Partial<View>): void {
    // `replace` so typing in the search box doesn't bury the previous page under one history entry
    // per keystroke; Back still leaves the list rather than undoing a search one letter at a time.
    navigate(`/projects${viewToSearch({ ...view, ...next }, deletedSlug)}`, { replace: true });
  }

  /** Clicking the column already sorted by flips its direction; any other column opens in the
   * direction that column is usually wanted in. */
  function toggleSort(column: Column): void {
    if (!column.sort) return;
    const sameColumn = view.sort === column.sort;
    setView({
      sort: column.sort,
      dir: sameColumn ? (view.dir === 'asc' ? 'desc' : 'asc') : (column.defaultDir ?? 'asc'),
    });
  }

  // `/` focuses search from anywhere on the page, the convention every list-with-a-search-box uses.
  // Ignored while typing elsewhere or while a modifier is held, so it never eats a keystroke meant
  // for something else.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const active = document.activeElement;
      const typing =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        (active instanceof HTMLElement && active.isContentEditable);
      if (typing) return;
      event.preventDefault();
      searchRef.current?.focus();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  async function handleDeploy(project: ProjectListItem) {
    setDeployError(null);
    setDeployingId(project.id);
    try {
      const { deploymentId } = await deployProject(project.id);
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      navigate(`/projects/${String(project.id)}/deployments/${String(deploymentId)}`);
    } catch (err) {
      setDeployError(err instanceof ApiError ? err.message : 'Could not queue the deploy. Try again.');
    } finally {
      setDeployingId(null);
    }
  }

  /** Every folder mutation ends the same way: both lists are stale (a project's `folderId` and a
   * folder's `projectCount` are two views of one fact), so both are refetched together. */
  async function refreshFolders(): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['projects'] }),
      queryClient.invalidateQueries({ queryKey: ['folders'] }),
    ]);
  }

  function folderErrorMessage(err: unknown, fallback: string): string {
    return err instanceof ApiError ? err.message : fallback;
  }

  async function handleCreateFolder(): Promise<void> {
    const name = newFolderName.trim();
    if (name === '') return;
    setFolderError(null);
    setFolderBusy(true);
    try {
      const created = await createFolder(name);
      await refreshFolders();
      setCreatingFolder(false);
      setNewFolderName('');
      justCreated.current = created.slug;
      setView({ folder: created.slug });
    } catch (err) {
      setFolderError(folderErrorMessage(err, 'Could not create the folder.'));
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleRenameFolder(folder: Folder): Promise<void> {
    const name = renameDraft.trim();
    if (name === '' || name === folder.name) {
      setRenamingFolder(false);
      return;
    }
    setFolderError(null);
    setFolderBusy(true);
    try {
      await renameFolder(folder.id, name);
      await refreshFolders();
      setRenamingFolder(false);
    } catch (err) {
      setFolderError(folderErrorMessage(err, 'Could not rename the folder.'));
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleDeleteFolder(folder: Folder): Promise<void> {
    setFolderError(null);
    setFolderBusy(true);
    try {
      await deleteFolder(folder.id);
      await refreshFolders();
      setConfirmingFolderDelete(false);
      setView({ folder: '' });
    } catch (err) {
      setFolderError(folderErrorMessage(err, 'Could not delete the folder.'));
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleMoveProject(project: ProjectListItem, folderId: number | null): Promise<void> {
    setFolderError(null);
    setFolderBusy(true);
    try {
      await patchProject(project.id, { folderId });
      await refreshFolders();
    } catch (err) {
      setFolderError(folderErrorMessage(err, `Could not move ${project.name}.`));
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleAddProjects(folder: Folder, ids: number[]): Promise<void> {
    setFolderError(null);
    setFolderBusy(true);
    try {
      for (const id of ids) await patchProject(id, { folderId: folder.id });
      setAddingProjects(false);
    } catch (err) {
      setFolderError(folderErrorMessage(err, `Could not add every project to ${folder.name}.`));
    } finally {
      // Also after a failure: some may have been moved by then.
      await refreshFolders();
      setFolderBusy(false);
    }
  }

  function toggleFolder(key: string): void {
    const next = closedFolders.includes(key) ? closedFolders.filter((item) => item !== key) : [...closedFolders, key];
    setClosedFolders(next);
    try {
      localStorage.setItem(CLOSED_FOLDERS_KEY, JSON.stringify(next));
    } catch {
      // Storage unavailable: the choice still holds for this page load.
    }
  }

  const folderHref = (folder: string): string => `/projects${viewToSearch({ ...view, folder }, null)}`;

  /** The table's sections. Without folders, or inside one, it is one plain list. */
  const groups =
    view.folder !== '' || folders.length === 0
      ? null
      : [
          ...folders.map((folder) => ({ key: folder.slug, name: folder.name, all: projects.filter((project) => project.folderId === folder.id), rows: visible.filter((project) => project.folderId === folder.id) })),
          { key: NO_FOLDER, name: 'No folder', all: projects.filter((project) => project.folderId === null), rows: visible.filter((project) => project.folderId === null) },
        ].filter((group) => (viewNarrows(view) || group.key === NO_FOLDER ? group.rows.length > 0 : true));

  const row = (project: ProjectListItem) => (
    <ProjectRow
      key={project.id}
      project={project}
      showState={showState}
      folders={folders}
      folderBusy={folderBusy}
      deploying={deployingId === project.id}
      onDeploy={() => void handleDeploy(project)}
      onMove={(folderId) => void handleMoveProject(project, folderId)}
    />
  );

  /** Clearing filters must not also close the folder — see `View.folder`. */
  function clearFilters(): void {
    setView({ ...DEFAULT_VIEW, folder: view.folder });
  }

  // The controls are only worth their space once there is something to narrow.
  const showControls = scope.length > 1 || viewNarrows(view);

  // The side menu has this button too, so the page only needs it where the menu is folded away.
  const newProjectButton = (
    <ButtonLink href="/projects/new" variant={activeFolder !== null && isAdmin ? 'outline' : 'primary'} className="min-[900px]:hidden">
      <Plus size={16} strokeWidth={2.25} aria-hidden />
      New project
    </ButtonLink>
  );

  return (
    <div>
      {view.folder === '' || folderMissing ? (
        <PageHeader
          title="Projects"
          subtitle={projects.length > 0 ? healthLine(projects) : undefined}
          actions={
            <>
              {isAdmin && (
                <Button
                  variant="outline"
                  onClick={() => {
                    setNewFolderName('');
                    setCreatingFolder(true);
                  }}
                >
                  <FolderPlus size={16} strokeWidth={ICON_STROKE} aria-hidden />
                  New folder
                </Button>
              )}
              {newProjectButton}
            </>
          }
        />
      ) : (
        <>
          <nav aria-label="Breadcrumb" className="mb-1.5 flex min-w-0 items-center gap-1 text-sm text-soft">
            <Link href={folderHref('')} className="rounded hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
              Projects
            </Link>
            <ChevronRight size={14} strokeWidth={ICON_STROKE} aria-hidden className="shrink-0" />
            <span className="truncate" aria-current="page">
              {activeFolder?.name ?? 'No folder'}
            </span>
          </nav>
          {activeFolder !== null && isAdmin ? (
            <FolderHeader
              folder={activeFolder}
              projects={scope}
              busy={folderBusy}
              renaming={renamingFolder}
              renameDraft={renameDraft}
              confirmingDelete={confirmingFolderDelete}
              newProject={newProjectButton}
              onAdd={() => {
                setAddingProjects(true);
              }}
              onRenameStart={() => {
                setRenameDraft(activeFolder.name);
                setRenamingFolder(true);
              }}
              onRenameDraftChange={setRenameDraft}
              onRenameCancel={() => {
                setRenamingFolder(false);
              }}
              onRenameSubmit={() => void handleRenameFolder(activeFolder)}
              onDeleteRequest={() => {
                setConfirmingFolderDelete(true);
              }}
              onDeleteCancel={() => {
                setConfirmingFolderDelete(false);
              }}
              onDeleteConfirm={() => void handleDeleteFolder(activeFolder)}
            />
          ) : (
            <PageHeader title={activeFolder?.name ?? 'No folder'} subtitle={healthLine(scope)} actions={newProjectButton} />
          )}
        </>
      )}

      {deletedSlug && (
        <p role="status" className="mb-4 flex items-center gap-2 text-sm text-ok">
          Project <Chip>{deletedSlug}</Chip> deleted.
        </p>
      )}

      {deployError && (
        <p role="alert" className="mb-4 text-sm text-danger">
          {deployError}
        </p>
      )}

      {folderError && (
        <p role="alert" className="mb-4 text-sm text-danger">
          {folderError}
        </p>
      )}

      {projectsQuery.isPending ? (
        layout === 'cards' ? (
          <CardsSkeleton />
        ) : (
          <ProjectsTableShell>
            <tbody>
              <ProjectsSkeletonRows />
            </tbody>
          </ProjectsTableShell>
        )
      ) : projectsQuery.isError ? (
        <p role="alert" className="text-sm text-danger">
          Could not load your projects. Reload the page to try again.
        </p>
      ) : folderMissing ? (
        <EmptyState
          title="That folder is gone"
          message="It may have been deleted. The projects that were in it are safe — they are back in the ungrouped list."
          action={{
            label: 'All projects',
            onClick: () => {
              setView({ folder: '' });
            },
          }}
        />
      ) : projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          message="Connect a repository. Shipway builds it, puts it online and gives you its address."
          action={{ label: 'New project', href: '/projects/new' }}
        />
      ) : (
        <div className="flex flex-col gap-3">
          {creatingFolder && (
            <NewFolderForm
              draft={newFolderName}
              busy={folderBusy}
              onDraftChange={setNewFolderName}
              onSubmit={() => void handleCreateFolder()}
              onCancel={() => {
                setCreatingFolder(false);
                setNewFolderName('');
              }}
            />
          )}

          {addingProjects && activeFolder !== null && (
            <AddProjects
              folder={activeFolder}
              folders={folders}
              projects={projects.filter((project) => project.folderId !== activeFolder.id)}
              busy={folderBusy}
              onAdd={(ids) => void handleAddProjects(activeFolder, ids)}
              onCancel={() => {
                setAddingProjects(false);
              }}
            />
          )}

          {showControls && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="relative block min-w-0 flex-1 basis-full sm:max-w-sm sm:basis-0">
                  <Search
                    size={16}
                    strokeWidth={ICON_STROKE}
                    aria-hidden
                    className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-icon"
                  />
                  <Input
                    ref={searchRef}
                    type="search"
                    placeholder="Search projects, domains, branches"
                    aria-label="Search projects by name, subdomain, branch, or repository"
                    value={view.q}
                    onChange={(event) => {
                      setView({ q: event.target.value });
                    }}
                    onKeyDown={(event) => {
                      // Escape clears rather than merely blurring, which is what an empty box is for.
                      if (event.key === 'Escape' && view.q !== '') {
                        event.preventDefault();
                        setView({ q: '' });
                      }
                    }}
                    className="bg-surface! pl-10"
                  />
                </span>

                {showState && (
                  <div className="w-36 min-w-0 grow basis-[40%] sm:flex-none sm:basis-auto">
                    <Select
                      className="bg-surface!"
                      aria-label="Filter by state"
                      value={view.runtime}
                      onChange={(event) => {
                        setView({ runtime: event.target.value as RuntimeFilter });
                      }}
                    >
                      {RUNTIME_OPTIONS.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
                <div className="w-36 min-w-0 grow basis-[40%] sm:flex-none sm:basis-auto">
                  <Select
                    className="bg-surface!"
                    aria-label="Filter by the last deployment"
                    value={view.status}
                    onChange={(event) => {
                      setView({ status: event.target.value as StatusFilter });
                    }}
                  >
                    {STATUS_OPTIONS.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="w-32 min-w-0 grow basis-[40%] sm:flex-none sm:basis-auto">
                  <Select
                    className="bg-surface!"
                    aria-label="Filter by type"
                    value={view.type}
                    onChange={(event) => {
                      setView({ type: event.target.value as TypeFilter });
                    }}
                  >
                    {TYPE_OPTIONS.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </div>
                {viewNarrows(view) && (
                  <p role="status" className="flex items-center gap-2 text-sm text-soft">
                    {visible.length} of {scope.length}
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="rounded font-medium text-link transition-colors duration-150 ease-out hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      Clear
                    </button>
                  </p>
                )}
                <LayoutSwitch
                  value={layout}
                  onChange={(next) => {
                    setLayout(next);
                    try {
                      localStorage.setItem(LAYOUT_KEY, next);
                    } catch {
                      // Storage unavailable: the choice still holds for this page load.
                    }
                  }}
                />
              </div>
          )}

          {visible.length === 0 ? (
            viewNarrows(view) ? (
              <EmptyState
                title="No matching projects"
                message="Nothing here matches the current search and filters."
                action={{ label: 'Clear filters', onClick: clearFilters }}
              />
            ) : activeFolder !== null ? (
              addingProjects ? null : (
                <EmptyState
                  title={`Nothing in ${activeFolder.name} yet`}
                  message="Put the projects of one product together here."
                  action={
                    isAdmin
                      ? {
                          label: 'Add projects',
                          onClick: () => {
                            setAddingProjects(true);
                          },
                        }
                      : { label: 'All projects', href: '/projects' }
                  }
                />
              )
            ) : (
              <EmptyState
                title="Every project is in a folder"
                message="Nothing is left outside the folders."
              />
            )
          ) : (
            layout === 'cards' ? (
              <ProjectCards
                folders={groups === null || viewNarrows(view) ? [] : folders.map((folder) => ({ folder, projects: projects.filter((project) => project.folderId === folder.id) }))}
                projects={groups === null || viewNarrows(view) ? visible : visible.filter((project) => project.folderId === null)}
                folderHref={folderHref}
                history={history}
                actions={(project) => <RowActions project={project} folders={folders} folderBusy={folderBusy} deploying={deployingId === project.id} onDeploy={() => void handleDeploy(project)} onMove={(folderId) => void handleMoveProject(project, folderId)} />}
              />
            ) : (
            <ProjectsTableShell showState={showState} sort={view.sort} dir={view.dir} onSort={toggleSort}>
              {groups === null ? (
                <tbody>{visible.map(row)}</tbody>
              ) : (
                groups.map((group) => {
                  // A search shows what it found, also in a folder that was closed.
                  const open = viewNarrows(view) || !closedFolders.includes(group.key);
                  return (
                    <tbody key={group.key} className="[&+tbody_th]:border-t">
                      <FolderRow name={group.name} loose={group.key === NO_FOLDER} projects={group.all} href={folderHref(group.key)} open={open} onToggle={viewNarrows(view) ? null : () => toggleFolder(group.key)} />
                      {open && group.rows.map(row)}
                    </tbody>
                  );
                })
              )}
            </ProjectsTableShell>
            )
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Table
// ---------------------------------------------------------------------------

/**
 * The card, the `<table>`, and its header row — shared by the real list and the loading skeleton so
 * the two can't drift into different column sets. `onSort` absent (the skeleton) renders the
 * headers as plain labels rather than dead buttons.
 *
 * `showState` leaves the State column out when no project reports one.
 */
function ProjectsTableShell({
  showState = false,
  sort,
  dir,
  onSort,
  children,
}: {
  showState?: boolean;
  sort?: SortKey;
  dir?: SortDir;
  onSort?: (column: Column) => void;
  children: ReactNode;
}) {
  return (
    <TableCard>
      <table className="data-table">
        <thead>
          <tr>
            {COLUMNS.filter((column) => showState || column.id !== 'state').map((column) => {
              const active = onSort !== undefined && column.sort !== undefined && column.sort === sort;
              return (
                <th
                  key={column.id}
                  scope="col"
                  // `aria-sort` on the header is how a screen reader announces which column the
                  // table is ordered by, and which way.
                  aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  className={columnVisibility(column)}
                >
                  {column.sort && onSort ? (
                    <button
                      type="button"
                      onClick={() => onSort(column)}
                      className="inline-flex items-center gap-1 rounded text-xs font-semibold transition-colors duration-150 ease-out hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      {column.label}
                      {active ? (
                        dir === 'asc' ? (
                          <ArrowUp size={12} strokeWidth={2} aria-hidden />
                        ) : (
                          <ArrowDown size={12} strokeWidth={2} aria-hidden />
                        )
                      ) : (
                        // A placeholder of the arrow's own width, so the label doesn't shift
                        // sideways the moment a column becomes the sorted one.
                        <span className="w-3" aria-hidden />
                      )}
                    </button>
                  ) : (
                    <span className={column.align === 'right' ? 'sr-only' : undefined}>{column.label || 'Actions'}</span>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        {children}
      </table>
    </TableCard>
  );
}

/** One project. The name is the link rather than the whole row: a `<tr>` is not a dependable
 * positioning container, and a real link keeps cmd-click, middle-click and Enter working. */
function ProjectRow({
  project,
  showState,
  folders,
  folderBusy,
  deploying,
  onDeploy,
  onMove,
}: {
  project: ProjectListItem;
  showState: boolean;
  folders: Folder[];
  folderBusy: boolean;
  deploying: boolean;
  onDeploy: () => void;
  onMove: (folderId: number | null) => void;
}) {
  return (
    <tr>
      <td className="w-full max-w-0">
        <Link
          href={`/projects/${String(project.id)}`}
          className="block w-fit max-w-full truncate rounded text-base font-semibold text-ink transition-colors duration-150 ease-out hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          {project.name}
        </Link>
        {project.domain ? (
          <a
            href={`https://${project.domain}`}
            target="_blank"
            rel="noreferrer noopener"
            className="flex w-fit max-w-full items-center gap-1 rounded text-xs text-soft transition-colors duration-150 ease-out hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            <span className="truncate">{project.domain}</span>
            <ExternalLink size={11} strokeWidth={ICON_STROKE} aria-hidden className="shrink-0" />
          </a>
        ) : (
          <span className="block truncate text-xs text-soft">{project.slug}</span>
        )}
        <AddressMoveLine project={project} />
        {/* Both columns are hidden on a phone, so what they say is here. */}
        <span className="mt-1 flex flex-col gap-0.5 sm:hidden">
          <RuntimeStatus runtime={project.runtime} />
          <span className="flex flex-wrap items-center gap-x-1 text-xs text-soft">
            Last deployment: <LastDeployCell lastDeployment={project.lastDeployment} />
          </span>
        </span>
      </td>

      {showState && <td className="hidden sm:table-cell">{project.runtime ? <RuntimeStatus runtime={project.runtime} /> : <span className="text-sm text-soft">Unknown</span>}</td>}

      <td className="hidden sm:table-cell">
        <LastDeployCell lastDeployment={project.lastDeployment} />
      </td>

      <td className="hidden lg:table-cell">
        <BranchLabel branch={project.branch} className="max-w-[9rem]" />
      </td>

      <td className="hidden whitespace-nowrap text-soft md:table-cell">{PROJECT_TYPE_LABEL[project.type]}</td>

      <td className="hidden whitespace-nowrap text-soft xl:table-cell">{formatRelativeTime(project.createdAt)}</td>

      <td>
        <div className="flex items-center justify-end gap-1.5">
          <RowActions project={project} folders={folders} folderBusy={folderBusy} deploying={deploying} onDeploy={onDeploy} onMove={onMove} />
        </div>
      </td>
    </tr>
  );
}

/** What can be done with a project from a list: file it in a folder, and deploy it. */
function RowActions({ project, folders, folderBusy, deploying, onDeploy, onMove }: { project: ProjectListItem; folders: Folder[]; folderBusy: boolean; deploying: boolean; onDeploy: () => void; onMove: (folderId: number | null) => void }) {
  return (
    <>
      {folders.length > 0 && (
        // The list itself is the browser's; only the icon that opens it is ours.
        <span className="relative hidden h-8 w-8 place-items-center rounded-lg text-icon hover:bg-surface-3 hover:text-ink has-focus-visible:ring-2 has-focus-visible:ring-focus sm:grid">
          <FolderInput size={16} strokeWidth={ICON_STROKE} aria-hidden />
          <select
            aria-label={`Folder for ${project.name}`}
            title="Move to a folder"
            value={project.folderId === null ? '' : String(project.folderId)}
            disabled={folderBusy}
            onChange={(event) => {
              const next = event.target.value;
              onMove(next === '' ? null : Number(next));
            }}
            className="absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0"
          >
            <option value="">No folder</option>
            {folders.map((folder) => (
              <option key={folder.id} value={String(folder.id)}>
                {folder.name}
              </option>
            ))}
          </select>
        </span>
      )}
      <Button variant="outline" size="sm" loading={deploying} aria-label={`Deploy ${project.name}`} onClick={() => onDeploy()}>
        Deploy
      </Button>
    </>
  );
}

// ---------------------------------------------------------------------------
// Cards, the way this page opens; the table is for comparing many at once.
// ---------------------------------------------------------------------------

type Layout = 'cards' | 'list';
const LAYOUT_KEY = 'shipway.projects.layout';

function readLayout(): Layout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'cards';
  } catch {
    return 'cards';
  }
}

function LayoutSwitch({ value, onChange }: { value: Layout; onChange: (layout: Layout) => void }) {
  return (
    <div role="group" aria-label="Show as" className="ml-auto flex rounded-full bg-surface p-1 shadow-card">
      {(
        [
          { id: 'cards', label: 'Cards', Icon: LayoutGrid },
          { id: 'list', label: 'List', Icon: Rows3 },
        ] as const
      ).map(({ id, label, Icon }) => (
        <button
          key={id}
          type="button"
          aria-label={label}
          title={label}
          aria-pressed={value === id}
          onClick={() => onChange(id)}
          className={`grid h-8 w-10 place-items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${value === id ? 'bg-ink text-page' : 'text-icon hover:text-ink'}`}
        >
          <Icon size={16} strokeWidth={ICON_STROKE} aria-hidden />
        </button>
      ))}
    </div>
  );
}

function ProjectCards({
  folders,
  projects,
  folderHref,
  history,
  actions,
}: {
  folders: { folder: Folder; projects: ProjectListItem[] }[];
  projects: ProjectListItem[];
  folderHref: (folder: string) => string;
  history: DeploymentHistoryItem[] | undefined;
  actions: (project: ProjectListItem) => ReactNode;
}) {
  return (
    <>
      {folders.length > 0 && (
        <div className={`mt-1.5 ${CARD_GRID}`}>
          {folders.map(({ folder, projects: inside }) => (
            <FolderCard key={folder.id} name={folder.name} href={folderHref(folder.slug)} projects={inside} />
          ))}
        </div>
      )}
      {projects.length > 0 && (
        <section className={folders.length > 0 ? 'mt-5' : 'mt-1.5'}>
          {folders.length > 0 && <h2 className="mb-3 text-xl font-semibold text-ink">In no folder</h2>}
          <div className={CARD_GRID}>
            {projects.map((project) => (
              <ProjectCard key={project.id} project={project} history={history} actions={actions(project)} />
            ))}
          </div>
        </section>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Folders
//
// A folder is one product: a backend, a dashboard and a website that belong together. `?folder=<slug>`
// opens one, so it is a link someone can send.
// ---------------------------------------------------------------------------

const CLOSED_FOLDERS_KEY = 'shipway.folders.closed';

function readClosedFolders(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(CLOSED_FOLDERS_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function countOf(projects: ProjectListItem[]) {
  const down = projects.filter((project) => isDown(project.runtime)).length;
  const failed = projects.filter((project) => project.lastDeployment?.status === 'failed').length;
  const deploying = projects.filter((project) => statusBucket(project) === 'building').length;
  return { down, failed, deploying };
}

/** "31 projects, 2 down, 1 failed to deploy": how a list of projects is doing, in words. */
function healthLine(projects: ProjectListItem[]): string {
  const { down, failed, deploying } = countOf(projects);
  return [
    `${String(projects.length)} ${projects.length === 1 ? 'project' : 'projects'}`,
    down > 0 && `${String(down)} down`,
    failed > 0 && `${String(failed)} failed to deploy`,
    deploying > 0 && `${String(deploying)} deploying`,
  ]
    .filter(Boolean)
    .join(', ');
}

/** The head of one folder in the table: it opens and closes it, and its name leads to its own page. */
function FolderRow({ name, loose, projects, href, open, onToggle }: { name: string; loose: boolean; projects: ProjectListItem[]; href: string; open: boolean; onToggle: (() => void) | null }) {
  const { down, failed, deploying } = countOf(projects);
  return (
    <tr>
      <th scope="rowgroup" colSpan={COLUMNS.length} className="border-line bg-surface-2 p-0 text-left font-normal">
        <div className="flex min-h-11 items-center gap-1 pr-4 pl-2">
          <button
            type="button"
            aria-expanded={open}
            aria-label={`${open ? 'Close' : 'Open'} ${name}`}
            disabled={onToggle === null}
            onClick={() => onToggle?.()}
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-icon hover:bg-surface-3 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:invisible"
          >
            <ChevronRight size={16} strokeWidth={2} aria-hidden className={`transition-transform duration-150 ease-out ${open ? 'rotate-90' : ''}`} />
          </button>
          <Link href={href} className="flex min-w-0 items-center gap-2 rounded text-base font-semibold text-ink hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            {!loose && <FolderIcon size={16} strokeWidth={ICON_STROKE} aria-hidden className="shrink-0 text-icon" />}
            <span className="truncate">{name}</span>
          </Link>
          <span className="ml-1.5 text-sm whitespace-nowrap text-soft">{projects.length === 0 ? 'Empty' : projects.length}</span>
          <span className="ml-auto flex shrink-0 items-center gap-3 text-sm font-medium max-sm:gap-2 max-sm:text-xs">
            {deploying > 0 && <span className="text-accent-text">{deploying} deploying</span>}
            {failed > 0 && <span className="text-danger">{failed} failed</span>}
            {down > 0 && <span className="text-danger">{down} down</span>}
          </span>
        </div>
      </th>
    </tr>
  );
}

/** Picks the projects that go into the open folder, as many at once as it takes. */
function AddProjects({
  folder,
  folders,
  projects,
  busy,
  onAdd,
  onCancel,
}: {
  folder: Folder;
  folders: Folder[];
  projects: ProjectListItem[];
  busy: boolean;
  onAdd: (ids: number[]) => void;
  onCancel: () => void;
}) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<number[]>([]);
  const needle = query.trim().toLowerCase();
  // Those in no folder first: they are the ones waiting for one.
  const rows = projects
    .filter((project) => needle === '' || searchHaystack(project).includes(needle))
    .sort((a, b) => Number(a.folderId !== null) - Number(b.folderId !== null) || a.name.localeCompare(b.name));

  return (
    <section
      aria-label={`Add projects to ${folder.name}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
      className="overflow-hidden rounded-2xl bg-surface-2 shadow-card"
    >
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <h2 className="mr-auto text-xl font-semibold text-ink">Add projects to {folder.name}</h2>
        <Input type="search" autoFocus value={query} placeholder="Find a project" aria-label="Find a project" onChange={(event) => setQuery(event.target.value)} className="sm:max-w-60" />
      </div>
      {rows.length === 0 ? (
        <p className="border-t border-line bg-surface px-4 py-6 text-sm text-soft">{projects.length === 0 ? 'Every project is already in this folder.' : 'No project matches that.'}</p>
      ) : (
        <ul className="grid max-h-80 grid-cols-1 gap-x-4 overflow-y-auto border-y border-line bg-surface px-2 py-2 sm:grid-cols-2 xl:grid-cols-3">
          {rows.map((project) => (
            <li key={project.id} className="flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-surface-2">
              <Checkbox checked={picked.includes(project.id)} onChange={(on) => setPicked(on ? [...picked, project.id] : picked.filter((id) => id !== project.id))} label={project.name} className="min-w-0 flex-1" />
              {project.folderId !== null && <span className="max-w-28 shrink-0 truncate text-xs text-soft">in {folders.find((item) => item.id === project.folderId)?.name}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-center gap-2 px-4 py-3">
        <Button loading={busy} disabled={picked.length === 0} onClick={() => onAdd(picked)}>
          {picked.length === 0 ? 'Add projects' : `Add ${String(picked.length)} ${picked.length === 1 ? 'project' : 'projects'}`}
        </Button>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </section>
  );
}

/** Enter makes the folder and Escape cancels, because it is one field. */
function NewFolderForm({
  draft,
  busy,
  onDraftChange,
  onSubmit,
  onCancel,
}: {
  draft: string;
  busy: boolean;
  onDraftChange: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      className="flex flex-wrap items-center gap-2 rounded-2xl bg-surface px-5 py-4 shadow-card"
    >
      <label className="text-sm font-medium text-ink" htmlFor="new-folder-name">
        New folder
      </label>
      <Input
        id="new-folder-name"
        autoFocus
        required
        maxLength={60}
        value={draft}
        placeholder="The product these projects belong to"
        onChange={(event) => {
          onDraftChange(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onCancel();
          }
        }}
        className="max-w-xs"
      />
      <Button type="submit" loading={busy} disabled={draft.trim() === ''}>
        Create
      </Button>
      <Button variant="outline" onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

/**
 * The head of an open folder: its name, how it is doing, and what can be done with it. Deleting is a two-click confirm rather than a typed one: a
 * folder holds no data of its own and its projects survive it.
 */
function FolderHeader({
  folder,
  projects,
  busy,
  renaming,
  renameDraft,
  confirmingDelete,
  newProject,
  onAdd,
  onRenameStart,
  onRenameDraftChange,
  onRenameCancel,
  onRenameSubmit,
  onDeleteRequest,
  onDeleteCancel,
  onDeleteConfirm,
}: {
  folder: Folder;
  projects: ProjectListItem[];
  busy: boolean;
  renaming: boolean;
  renameDraft: string;
  confirmingDelete: boolean;
  newProject: ReactNode;
  onAdd: () => void;
  onRenameStart: () => void;
  onRenameDraftChange: (value: string) => void;
  onRenameCancel: () => void;
  onRenameSubmit: () => void;
  onDeleteRequest: () => void;
  onDeleteCancel: () => void;
  onDeleteConfirm: () => void;
}) {
  const projectCount = projects.length;
  if (renaming) {
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onRenameSubmit();
        }}
        className="mb-5 flex flex-wrap items-center gap-2"
      >
        <Input
          autoFocus
          required
          maxLength={60}
          aria-label="Folder name"
          value={renameDraft}
          onChange={(event) => {
            onRenameDraftChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              onRenameCancel();
            }
          }}
          className="max-w-xs"
        />
        <Button type="submit" loading={busy}>
          Save
        </Button>
        <Button variant="outline" onClick={onRenameCancel}>
          Cancel
        </Button>
      </form>
    );
  }

  return (
    <>
      <PageHeader
        title={folder.name}
        subtitle={projectCount === 0 ? 'Empty' : healthLine(projects)}
        actions={
          <>
            <Button variant="outline" onClick={onDeleteRequest}>
              Delete folder
            </Button>
            <Button variant="outline" onClick={onRenameStart}>
              Rename
            </Button>
            {newProject}
            <Button onClick={onAdd}>
              <Plus size={16} strokeWidth={2.25} aria-hidden />
              Add projects
            </Button>
          </>
        }
      />
      {confirmingDelete && (
        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-2xl bg-surface px-5 py-4 shadow-card">
          <p role="status" className="mr-auto text-sm text-ink">
            Delete {folder.name}? {projectCount === 0 ? 'It is empty.' : `Its ${projectCount === 1 ? 'project stays' : `${String(projectCount)} projects stay`}, in no folder.`}
          </p>
          <Button variant="danger" size="sm" loading={busy} onClick={onDeleteConfirm}>
            Delete folder
          </Button>
          <Button variant="outline" size="sm" onClick={onDeleteCancel}>
            Cancel
          </Button>
        </div>
      )}
    </>
  );
}

function LastDeployCell({ lastDeployment }: { lastDeployment: LastDeployment | null }) {
  if (!lastDeployment) return <span className="text-sm whitespace-nowrap text-soft">Never deployed</span>;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2">
      <DeployStatus status={lastDeployment.status} />
      {lastDeployment.finishedAt !== null && <span className="text-xs whitespace-nowrap text-soft">{formatRelativeTime(lastDeployment.finishedAt)}</span>}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Loading skeleton — the same columns as the real table, so the layout doesn't jump when it fills.
// ---------------------------------------------------------------------------

function ProjectsSkeletonRows() {
  return (
    <>
      {[0, 1, 2, 3, 4, 5].map((row) => (
        <tr key={row}>
          <td className="w-full">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="mt-1.5 h-3 w-28" />
          </td>
          {['sm:table-cell', 'lg:table-cell', 'md:table-cell', 'xl:table-cell'].map((visibility, index) => (
            <td key={index} className={`hidden ${visibility}`}>
              <Skeleton className="h-4 w-20" />
            </td>
          ))}
          <td>
            <Skeleton className="ml-auto h-8 w-16" />
          </td>
        </tr>
      ))}
    </>
  );
}
