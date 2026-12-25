/**
 * The Projects list (route `/projects`): every project in one table, with the folders as a strip of
 * filters above it. A folder is a filter like the others, so nothing is ever hidden inside one.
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
import { ArrowDown, ArrowUp, ExternalLink, Folder as FolderIcon, FolderPlus, Plus, Search } from 'lucide-react';
import {
  ApiError,
  createFolder,
  deleteFolder,
  deployProject,
  patchProject,
  renameFolder,
  type Folder,
  type LastDeployment,
  type ProjectListItem,
  type ProjectType,
} from '../api';
import { useFolders, useIsAdmin, useProjects } from '../hooks';
import { DeployStatus, isDown, RuntimeStatus } from '../components/status';
import { formatRelativeTime } from '../lib/format';
import {
  BranchLabel,
  Button,
  ButtonLink,
  Chip,
  EmptyState,
  ICON_STROKE,
  Input,
  PageHeader,
  Select,
  Skeleton,
  StatusDot,
  TableCard,
  Tabs,
} from '../components/ui';

const PROJECT_TYPE_LABEL: Record<ProjectType, string> = {
  php: 'PHP',
  node: 'Node',
  nextjs: 'Next.js',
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
 * every project lands in exactly one, so the tab counts add up to the total and nothing can be
 * invisible under every tab but All.
 *
 * `canceled` shares 'idle' with never-deployed — both mean the last attempt left nothing new
 * standing. That is not the same as never-deployed (an earlier release may still be serving), but
 * `lastDeployment` is the only history this endpoint returns, so a finer split would be a guess
 * dressed as a fact.
 *
 * The ids are kept from when these tabs were called Live and Idle: they are in links people have.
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

const STATUS_TABS: { id: StatusFilter; label: string }[] = [
  { id: 'all', label: 'All' },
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
  { id: 'folder', label: 'Folder', showFrom: 'lg' },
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
  return STATUS_TABS.some((tab) => tab.id === value);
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

  // Counts describe the whole scope, not the filtered one — a tab has to say how much is behind it,
  // including the tab you are not currently standing on.
  const counts = useMemo(() => {
    const byBucket: Record<StatusBucket, number> = { live: 0, building: 0, failed: 0, idle: 0 };
    for (const project of scope) byBucket[statusBucket(project)] += 1;
    return { all: scope.length, ...byBucket };
  }, [scope]);

  // A rename or a delete that was started belongs to the folder it was started in.
  useEffect(() => {
    setRenamingFolder(false);
    setConfirmingFolderDelete(false);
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
      // Straight into the new folder: it is empty, and the next thing anyone wants is to put
      // something in it.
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

  /** Clearing filters must not also close the folder — see `View.folder`. */
  function clearFilters(): void {
    setView({ ...DEFAULT_VIEW, folder: view.folder });
  }

  // The controls are only worth their space once there is something to narrow.
  const showControls = scope.length > 1 || viewNarrows(view);

  const newProjectButton = (
    <ButtonLink href="/projects/new" variant="primary">
      <Plus size={16} strokeWidth={2.25} aria-hidden />
      New project
    </ButtonLink>
  );

  return (
    <div>
      <PageHeader
        title="Projects"
        subtitle="Everything Shipway deploys from your repositories"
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
        <ProjectsTableShell>
          <ProjectsSkeletonRows />
        </ProjectsTableShell>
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

          {folders.length > 0 && <FolderStrip folders={folders} projects={projects} value={view.folder} hrefOf={(folder) => `/projects${viewToSearch({ ...view, folder }, null)}`} />}

          {activeFolder !== null && isAdmin && (
            <FolderBar
              folder={activeFolder}
              projectCount={scope.length}
              busy={folderBusy}
              renaming={renamingFolder}
              renameDraft={renameDraft}
              confirmingDelete={confirmingFolderDelete}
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
          )}

          {showControls && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="relative block min-w-0 flex-1 basis-full sm:max-w-sm sm:basis-0">
                  <Search
                    size={16}
                    strokeWidth={ICON_STROKE}
                    aria-hidden
                    className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-icon"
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
                    className="pl-9"
                  />
                </span>

                {showState && (
                  <div className="w-44 min-w-0 flex-1 sm:flex-none">
                    <Select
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
                <div className="w-32 min-w-0 flex-1 sm:flex-none">
                  <Select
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
              </div>

              <div className="relative">
                <Tabs
                  label="Last deployment"
                  tabs={STATUS_TABS.map((tab) => ({ id: tab.id, label: tab.label, count: counts[tab.id] }))}
                  value={view.status}
                  onChange={(id) => {
                    setView({ status: id as StatusFilter });
                  }}
                />

                {viewNarrows(view) && (
                  <p role="status" className="mt-2 flex items-center gap-2 text-sm text-soft sm:absolute sm:top-0 sm:right-0 sm:mt-2.5">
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
              </div>
            </>
          )}

          {visible.length === 0 ? (
            viewNarrows(view) ? (
              <EmptyState
                title="No matching projects"
                message="Nothing here matches the current search and filters."
                action={{ label: 'Clear filters', onClick: clearFilters }}
              />
            ) : activeFolder !== null ? (
              <EmptyState
                title={`Nothing in ${activeFolder.name} yet`}
                message="Choose this folder in the Folder column of the projects list to put a project here."
                action={{
                  label: 'All projects',
                  onClick: () => {
                    setView({ folder: '' });
                  },
                }}
              />
            ) : (
              <EmptyState
                title="Every project is in a folder"
                message="Nothing is left outside the folders."
              />
            )
          ) : (
            <ProjectsTableShell showState={showState} sort={view.sort} dir={view.dir} onSort={toggleSort}>
              {visible.map((project) => (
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
              ))}
            </ProjectsTableShell>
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
        <tbody>{children}</tbody>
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

      {/* Filing a project is a one-control job, so the cell is the control. */}
      <td className="hidden lg:table-cell">
        <div className="-ml-2 w-36">
          <Select
            aria-label={`Folder for ${project.name}`}
            value={project.folderId === null ? '' : String(project.folderId)}
            disabled={folderBusy}
            onChange={(event) => {
              const next = event.target.value;
              onMove(next === '' ? null : Number(next));
            }}
            className="h-8! border-transparent! bg-transparent! px-2! pr-8! text-sm! hover:border-line-strong!"
          >
            <option value="">No folder</option>
            {folders.map((folder) => (
              <option key={folder.id} value={String(folder.id)}>
                {folder.name}
              </option>
            ))}
          </Select>
        </div>
      </td>

      <td className="hidden whitespace-nowrap text-soft xl:table-cell">{formatRelativeTime(project.createdAt)}</td>

      <td>
        <div className="flex justify-end">
          <Button variant="outline" size="sm" loading={deploying} aria-label={`Deploy ${project.name}`} onClick={() => onDeploy()}>
            Deploy
          </Button>
        </div>
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Folders
//
// A folder is one product: a backend, a dashboard and a website that belong together. `?folder=<slug>`
// opens one, so it is a link someone can send.
// ---------------------------------------------------------------------------

/** Every folder as a filter with its count. A red dot says a project in it is down or failed. */
function FolderStrip({
  folders,
  projects,
  value,
  hrefOf,
}: {
  folders: Folder[];
  projects: ProjectListItem[];
  value: string;
  hrefOf: (folder: string) => string;
}) {
  const loose = projects.filter((project) => project.folderId === null);
  const items = [
    { key: '', label: 'All projects', rows: projects, folder: false },
    ...folders.map((folder) => ({ key: folder.slug, label: folder.name, rows: projects.filter((project) => project.folderId === folder.id), folder: true })),
    ...(loose.length > 0 ? [{ key: NO_FOLDER, label: 'No folder', rows: loose, folder: false }] : []),
  ];

  return (
    <nav aria-label="Folders" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 py-0.5 [scrollbar-width:none] sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0">
      {items.map(({ key, label, rows, folder }) => {
        const active = key === value;
        const trouble = folder && rows.some((project) => isDown(project.runtime) || project.lastDeployment?.status === 'failed');
        return (
          <Link
            key={key}
            href={hrefOf(key)}
            aria-current={active ? 'true' : undefined}
            className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-sm font-medium whitespace-nowrap transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
              active ? 'border-primary bg-accent-soft text-accent-text' : 'border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-2'
            }`}
          >
            {folder && <FolderIcon size={14} strokeWidth={ICON_STROKE} aria-hidden className={active ? '' : 'text-icon'} />}
            {label}
            <span className={`tabular-nums ${active ? '' : 'text-soft'}`}>{rows.length}</span>
            {trouble && (
              <span title="A project here is down, or its last deployment failed" className="inline-flex">
                <StatusDot status="danger" label="needs attention" />
              </span>
            )}
          </Link>
        );
      })}
    </nav>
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
      className="flex flex-wrap items-center gap-2 rounded-2xl border border-line bg-surface px-4 py-3"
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
 * Renaming and deleting the open folder. Deleting is a two-click confirm rather than a typed one: a
 * folder holds no data of its own and its projects survive it.
 */
function FolderBar({
  folder,
  projectCount,
  busy,
  renaming,
  renameDraft,
  confirmingDelete,
  onRenameStart,
  onRenameDraftChange,
  onRenameCancel,
  onRenameSubmit,
  onDeleteRequest,
  onDeleteCancel,
  onDeleteConfirm,
}: {
  folder: Folder;
  projectCount: number;
  busy: boolean;
  renaming: boolean;
  renameDraft: string;
  confirmingDelete: boolean;
  onRenameStart: () => void;
  onRenameDraftChange: (value: string) => void;
  onRenameCancel: () => void;
  onRenameSubmit: () => void;
  onDeleteRequest: () => void;
  onDeleteCancel: () => void;
  onDeleteConfirm: () => void;
}) {
  if (renaming) {
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onRenameSubmit();
        }}
        className="flex flex-wrap items-center gap-2"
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
    <div className="flex min-h-8 flex-wrap items-center gap-2">
      <h2 className="mr-1 text-xl font-semibold text-ink">{folder.name}</h2>
      {confirmingDelete ? (
        <>
          <p role="status" className="text-sm text-soft">
            Delete this folder? {projectCount === 0 ? 'It is empty.' : `Its ${projectCount === 1 ? 'project stays' : `${String(projectCount)} projects stay`}, in no folder.`}
          </p>
          <Button variant="danger" size="sm" loading={busy} onClick={onDeleteConfirm}>
            Delete folder
          </Button>
          <Button variant="outline" size="sm" onClick={onDeleteCancel}>
            Cancel
          </Button>
        </>
      ) : (
        <>
          <Button variant="outline" size="sm" onClick={onRenameStart}>
            Rename
          </Button>
          <Button variant="outline" size="sm" onClick={onDeleteRequest}>
            Delete
          </Button>
        </>
      )}
    </div>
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
          {['sm:table-cell', 'lg:table-cell', 'md:table-cell', 'lg:table-cell', 'xl:table-cell'].map((visibility, index) => (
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
