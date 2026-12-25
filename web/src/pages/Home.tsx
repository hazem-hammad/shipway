/**
 * Home (route `/`): the state of everything at a glance, read from top to bottom. The counts, then
 * what needs someone, then the latest deployments beside what is up right now. What is up comes from
 * each project's runtime and never from its last deployment (see components/status.tsx); a server that
 * does not report runtimes leaves those parts out.
 */
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { ArrowRight, CircleCheck, ExternalLink, TriangleAlert } from 'lucide-react';
import { isPendingDeploymentStatus, type ProjectListItem } from '../api';
import { useGlobalDeployments, useOverview, useProjects } from '../hooks';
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
      <PageHeader title="Home" subtitle="What is up, what is down, and what was deployed last" />
      <div className="flex flex-col gap-5">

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

      <Counts projects={projects} />
      <NeedsAttention projects={projects} />

      <div className="grid grid-cols-1 items-start gap-5 min-[1200px]:grid-cols-[minmax(0,1fr)_340px]">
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

        <SideList projects={projects} />
      </div>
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
// The counts: each one opens the projects it counted.
// ---------------------------------------------------------------------------

function Counts({ projects }: { projects: ProjectListItem[] }) {
  const reportsRuntime = projects.some((project) => project.runtime !== undefined);
  const count = (test: (project: ProjectListItem) => boolean) => projects.filter(test).length;

  const cells = [
    { label: 'Projects', value: projects.length, href: '/projects' },
    ...(reportsRuntime
      ? [
          { label: 'Running', value: count((project) => project.runtime?.state === 'running'), href: '/projects?runtime=running' },
          { label: 'Down', value: count((project) => isDown(project.runtime)), href: '/projects?runtime=down', bad: true },
        ]
      : []),
    { label: 'Last deployment failed', value: count((project) => project.lastDeployment?.status === 'failed'), href: '/projects?status=failed', bad: true },
    { label: 'Deploying now', value: count((project) => isPendingDeploymentStatus(project.lastDeployment?.status)), href: '/projects?status=building' },
  ];

  return (
    <nav
      aria-label="Projects by state"
      className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-line bg-line sm:auto-cols-fr sm:grid-flow-col sm:grid-cols-none"
    >
      {cells.map((cell, index) => (
        <Link
          key={cell.label}
          href={cell.href}
          className={`flex flex-col justify-between bg-surface px-4 py-3 transition-colors duration-150 ease-out hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus ${
            index === 0 && cells.length % 2 === 1 ? 'col-span-2 sm:col-span-1' : ''
          }`}
        >
          <span className="text-sm text-soft">{cell.label}</span>
          <span className={`mt-0.5 text-3xl font-semibold tabular-nums ${'bad' in cell && cell.value > 0 ? 'text-danger' : 'text-ink'}`}>{cell.value}</span>
        </Link>
      ))}
    </nav>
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

  if (rows.length === 0) {
    return (
      <p className="flex items-center gap-2 text-sm text-soft">
        <CircleCheck size={16} strokeWidth={ICON_STROKE} aria-hidden className="text-ok" />
        Nothing needs attention.
      </p>
    );
  }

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
                  <td>{down ? <RuntimeStatus runtime={project.runtime} since /> : <span className="text-sm font-medium text-danger">Last deployment failed</span>}</td>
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
      {rows.length > shown.length && <p className="mt-2 text-sm text-soft">And {rows.length - shown.length} more. The counts above open the full lists.</p>}
    </Section>
  );
}

function ProjectLink({ project }: { project: ProjectListItem }) {
  return (
    <Link
      href={`/projects/${String(project.id)}`}
      className="block max-w-[11rem] truncate rounded text-base font-semibold text-ink transition-colors duration-150 ease-out hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus sm:max-w-[16rem]"
    >
      {project.name}
    </Link>
  );
}

// ---------------------------------------------------------------------------
// The side list: what is running, or just the projects when runtimes are not reported.
// ---------------------------------------------------------------------------

function SideList({ projects }: { projects: ProjectListItem[] }) {
  const reportsRuntime = projects.some((project) => project.runtime !== undefined);
  const byLastDeployment = [...projects].sort((a, b) => (b.lastDeployment?.finishedAt ?? 0) - (a.lastDeployment?.finishedAt ?? 0));
  const rows = reportsRuntime ? byLastDeployment.filter((project) => project.runtime?.state === 'running') : byLastDeployment;
  const shown = rows.slice(0, SIDE_ROWS);

  return (
    <Section
      title={reportsRuntime ? 'Running now' : 'Projects'}
      action={
        <Link href={reportsRuntime ? '/projects?runtime=running' : '/projects'} className={`text-sm ${LINK}`}>
          {rows.length > shown.length ? `All ${String(rows.length)}` : 'All projects'}
        </Link>
      }
    >
      {shown.length === 0 ? (
        <EmptyState message="No project is running." />
      ) : (
        <TableCard className="divide-y divide-line">
          {shown.map((project) => (
            <div key={project.id} className="flex min-h-12 items-center gap-3 px-4 py-2 transition-colors duration-150 ease-out hover:bg-surface-2">
              <div className="min-w-0 flex-1">
                <ProjectLink project={project} />
                {project.domain && (
                  <a
                    href={`https://${project.domain}`}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex max-w-full items-center gap-1 rounded text-xs text-soft hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    <span className="truncate">{project.domain}</span>
                    <ExternalLink size={11} strokeWidth={ICON_STROKE} aria-hidden className="shrink-0" />
                  </a>
                )}
              </div>
              {reportsRuntime ? (
                <RuntimeStatus runtime={project.runtime} />
              ) : project.lastDeployment ? (
                <DeployStatus status={project.lastDeployment.status} />
              ) : (
                <ArrowRight size={16} strokeWidth={ICON_STROKE} aria-hidden className="text-icon" />
              )}
            </div>
          ))}
        </TableCard>
      )}
    </Section>
  );
}

function HomeSkeleton() {
  return (
    <div aria-busy="true">
      <PageHeader title="Home" subtitle="What is up, what is down, and what was deployed last" />
      <Skeleton className="h-[74px] w-full rounded-2xl" />
      <div className="mt-5 grid grid-cols-1 items-start gap-5 min-[1200px]:grid-cols-[minmax(0,1fr)_340px]">
        <DeploymentsTableShell short>
          <DeploymentsSkeletonRows short />
        </DeploymentsTableShell>
        <Skeleton className="h-72 w-full rounded-2xl" />
      </div>
    </div>
  );
}
