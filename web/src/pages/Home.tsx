/**
 * Home (route `/`): the state of everything at a glance, read from top to bottom. One sentence that
 * says how things are, what needs someone, every project as a tile, then the latest deployments. What is up comes from
 * each project's runtime and never from its last deployment (see components/status.tsx); a server that
 * does not report runtimes leaves those parts out.
 */
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { TriangleAlert } from 'lucide-react';
import { isPendingDeploymentStatus, type ProjectListItem } from '../api';
import { useFolders, useGlobalDeployments, useOverview, useProjects } from '../hooks';
import { Lane } from '../components/Releases';
import { DEPLOY_STATUS, DeployStatus, isDown, RuntimeStatus } from '../components/status';
import { formatRelativeTime } from '../lib/format';
import { ButtonLink, EmptyState, ICON_STROKE, PageHeader, Skeleton, TableCard } from '../components/ui';
import { DeploymentRow, DeploymentsSkeletonRows, DeploymentsTableShell } from './Deployments';

const RECENT_DEPLOYMENTS = 8;
const SIDE_ROWS = 8;
const LINK = 'rounded font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

export default function HomePage() {
  const projectsQuery = useProjects();
  const deploymentsQuery = useGlobalDeployments();
  const overviewQuery = useOverview();

  if (projectsQuery.isPending) return <HomeSkeleton />;
  if (projectsQuery.isError) {
    return (
      <div>
        <PageHeader title="Home" />
        <p role="alert" className="text-sm text-danger">
          Could not load your projects. Reload the page to try again.
        </p>
      </div>
    );
  }

  const projects = projectsQuery.data;
  if (projects.length === 0) {
    return (
      <div>
        <PageHeader title="Home" />
        <EmptyState
          title="No projects yet"
          message="Connect a repository. Shipway builds it, puts it online and gives you its address."
          action={{ label: 'New project', href: '/projects/new' }}
        />
      </div>
    );
  }

  const servicesDown = overviewQuery.data?.servicesDown ?? [];
  const deployments = deploymentsQuery.data?.slice(0, RECENT_DEPLOYMENTS);

  return (
    <>
      <div className="flex flex-col gap-8">
        <Summary projects={projects} />

      {servicesDown.length > 0 && (
        <p role="alert" className="flex items-start gap-2 rounded-2xl border border-danger/40 bg-danger-tint px-4 py-3 text-sm font-medium text-danger">
          <TriangleAlert size={16} strokeWidth={ICON_STROKE} aria-hidden className="mt-px shrink-0" />
          <span>
            {servicesDown.join(', ')} {servicesDown.length === 1 ? 'is' : 'are'} down on the server.{' '}
            <Link href="/settings/instance" className="rounded underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
              See the server
            </Link>
          </span>
        </p>
      )}

      <NeedsAttention projects={projects} />
      <Wall projects={projects} />

        <Section title="Recent deployments" action={<Link href="/deployments" className={`text-sm ${LINK}`}>All deployments</Link>}>
          {deploymentsQuery.isError ? (
            <p role="alert" className="text-sm text-danger">
              Could not load the deployments. Reload the page to try again.
            </p>
          ) : deployments?.length === 0 ? (
            <EmptyState message="Nothing has been deployed yet. Open a project and press Deploy." />
          ) : (
            <DeploymentsTableShell short>
              {deployments ? deployments.map((deployment) => <DeploymentRow key={deployment.id} deployment={deployment} short />) : <DeploymentsSkeletonRows short />}
            </DeploymentsTableShell>
          )}
        </Section>
      </div>
    </>
  );
}

function Section({ title, action, children }: { title: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <div className="mb-2 flex min-h-6 items-center justify-between gap-3">
        <h2 className="text-xl font-semibold text-ink">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------
// How things are, in one sentence, and the lists behind it.
// ---------------------------------------------------------------------------

const plural = (count: number, one: string, many: string) => `${String(count)} ${count === 1 ? one : many}`;

function Summary({ projects }: { projects: ProjectListItem[] }) {
  const count = (test: (project: ProjectListItem) => boolean) => projects.filter(test).length;
  const reportsRuntime = projects.some((project) => project.runtime !== undefined);
  const down = count((project) => isDown(project.runtime));
  const here = count((project) => project.runtime !== undefined && project.runtime.state !== 'not_here');
  const failed = count((project) => project.lastDeployment?.status === 'failed');
  const deploying = count((project) => isPendingDeploymentStatus(project.lastDeployment?.status));

  const title = !reportsRuntime
    ? plural(projects.length, 'project', 'projects')
    : here === 0
      ? 'Nothing is deployed on this server yet'
      : down === 0
        ? here === 1
          ? 'Your project is up'
          : `All ${String(here)} projects are up`
        : `${String(here - down)} of ${String(here)} projects are up`;

  const links = [
    ...(down > 0 ? [{ text: plural(down, 'is down', 'are down'), href: '/projects?runtime=down', tone: 'text-danger' }] : []),
    ...(failed > 0 ? [{ text: plural(failed, 'failed its last deployment', 'failed their last deployment'), href: '/projects?status=failed', tone: 'text-danger' }] : []),
    ...(deploying > 0 ? [{ text: plural(deploying, 'is deploying now', 'are deploying now'), href: '/projects?status=building', tone: 'text-link' }] : []),
  ];

  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div>
        <h1 className="text-[32px] leading-[1.15] font-semibold tracking-[-0.03em] text-ink">{title}</h1>
        <p className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-base">
          {links.length === 0 ? (
            <span className="text-soft">Nothing needs attention.</span>
          ) : (
            links.map((link) => (
              <Link key={link.href} href={link.href} className={`rounded font-medium underline decoration-current/30 underline-offset-4 hover:decoration-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${link.tone}`}>
                {link.text}
              </Link>
            ))
          )}
        </p>
      </div>
      <ButtonLink href="/projects" variant="outline">
        All projects
      </ButtonLink>
    </header>
  );
}

// ---------------------------------------------------------------------------
// What needs someone: down, or its last deployment failed.
// ---------------------------------------------------------------------------

function NeedsAttention({ projects }: { projects: ProjectListItem[] }) {
  const rows = projects
    .filter((project) => isDown(project.runtime) || project.lastDeployment?.status === 'failed')
    // Down first: people are waiting on those.
    .sort((a, b) => Number(isDown(b.runtime)) - Number(isDown(a.runtime)) || (b.lastDeployment?.finishedAt ?? 0) - (a.lastDeployment?.finishedAt ?? 0));
  const shown = rows.slice(0, SIDE_ROWS);

  if (rows.length === 0) return null;

  return (
    <Section title="Needs attention">
      <TableCard>
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col">Problem</th>
              <th scope="col" className="hidden sm:table-cell">
                Last deployment
              </th>
              <th scope="col" className="hidden sm:table-cell">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((project) => {
              const down = isDown(project.runtime);
              const last = project.lastDeployment;
              return (
                <tr key={project.id}>
                  <td>
                    <ProjectLink project={project} />
                  </td>
                  <td>{down ? <><span className="sm:hidden"><RuntimeStatus runtime={project.runtime} /></span><span className="hidden sm:inline"><RuntimeStatus runtime={project.runtime} since /></span></> : <span className="text-sm font-medium text-danger"><span className="max-sm:hidden">Last deployment failed</span><span className="sm:hidden">Failed to deploy</span></span>}</td>
                  <td className="hidden whitespace-nowrap text-soft sm:table-cell">
                    {last ? `${DEPLOY_STATUS[last.status].label}${last.finishedAt === null ? '' : ` ${formatRelativeTime(last.finishedAt)}`}` : 'Never deployed'}
                  </td>
                  <td className="hidden sm:table-cell">
                    <div className="flex justify-end">
                      <ButtonLink href={`/projects/${String(project.id)}/${down ? 'logs' : 'deployments'}`} variant="outline" size="sm">
                        {down ? 'Open logs' : 'See deployments'}
                      </ButtonLink>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableCard>
      {rows.length > shown.length && <p className="mt-2 text-sm text-soft">And {rows.length - shown.length} more. The links above open the full lists.</p>}
    </Section>
  );
}

function ProjectLink({ project }: { project: ProjectListItem }) {
  return (
    <Link
      href={`/projects/${String(project.id)}`}
      className="block max-w-[9.5rem] truncate rounded text-base font-semibold text-ink transition-colors duration-150 ease-out hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus sm:max-w-[16rem]"
    >
      {project.name}
    </Link>
  );
}

// ---------------------------------------------------------------------------
// The wall: every project, by folder. Its colour is whether it is up, and it is the way in.
// ---------------------------------------------------------------------------

function Wall({ projects }: { projects: ProjectListItem[] }) {
  const folders = useFolders().data ?? [];
  const byName = [...projects].sort((a, b) => a.name.localeCompare(b.name));
  const groups = [
    ...folders.map((folder) => ({ key: folder.slug, name: folder.name, rows: byName.filter((project) => project.folderId === folder.id) })),
    { key: '-', name: folders.length > 0 ? 'No folder' : '', rows: byName.filter((project) => !folders.some((folder) => folder.id === project.folderId)) },
  ].filter((group) => group.rows.length > 0);

  return (
    <Section title="Every project">
      <div className="flex flex-wrap gap-x-5 gap-y-4">
        {groups.map((group) => (
          <div key={group.key} className="min-w-0 max-sm:w-full">
            {group.name && (
              <Link href={`/projects?folder=${encodeURIComponent(group.key)}`} className="mb-1.5 inline-block rounded text-sm font-medium text-soft hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                {group.name}
              </Link>
            )}
            <ul className="flex flex-wrap gap-1.5">
              {group.rows.map((project) => (
                <li key={project.id} className="min-w-0 max-sm:w-[calc(50%-3px)]">
                  <Tile project={project} />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Section>
  );
}

function Tile({ project }: { project: ProjectListItem }) {
  const deploying = isPendingDeploymentStatus(project.lastDeployment?.status);
  const down = isDown(project.runtime);
  const away = project.runtime?.state === 'not_here';
  const look = down
    ? 'border-danger bg-danger-tint text-danger'
    : deploying
      ? 'border-primary bg-accent-soft text-accent-text'
      : away
        ? 'border-dashed border-line-strong text-soft hover:bg-surface-2'
        : 'border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-2';

  return (
    <Link
      href={`/projects/${String(project.id)}`}
      title={project.name}
      className={`flex h-[58px] w-full flex-col justify-center rounded-xl border px-3 transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus sm:w-[158px] ${look}`}
    >
      <span className="truncate text-sm font-semibold">{project.name}</span>
      <span className="mt-1 flex h-4 items-center text-xs">
        {deploying ? <><span className="sr-only">Deploying</span><Lane running className="w-full" /></> : project.runtime ? <RuntimeStatus runtime={project.runtime} small /> : project.lastDeployment ? <DeployStatus status={project.lastDeployment.status} /> : 'Never deployed'}
      </span>
    </Link>
  );
}

function HomeSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-8">
      <div>
        <Skeleton className="h-9 w-80 max-w-full" />
        <Skeleton className="mt-2.5 h-5 w-56" />
      </div>
      <div className="flex flex-wrap gap-1.5">
        {Array.from({ length: 14 }, (_, index) => (
          <Skeleton key={index} className="h-[58px] w-[158px] rounded-xl" />
        ))}
      </div>
      <DeploymentsTableShell short>
        <DeploymentsSkeletonRows short />
      </DeploymentsTableShell>
    </div>
  );
}
