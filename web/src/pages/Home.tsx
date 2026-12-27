/**
 * Home (route `/`): how everything is, in one look. A greeting that says how many projects are up, the
 * month's deployments, what is going out now, then the projects that need someone and the latest ones.
 * What is up comes from each project's runtime and never from its last deployment (see
 * components/status.tsx); a server that does not report runtimes leaves that out.
 */
import { type ReactNode, useEffect, useState } from 'react';
import { Link } from 'wouter';
import { TriangleAlert } from 'lucide-react';
import { isPendingDeploymentStatus, type DeploymentHistoryItem, type GlobalDeployment, type ProjectListItem } from '../api';
import { useDeploymentHistory, useGlobalDeployments, useOverview, useProjects } from '../hooks';
import { CARD_GRID, CardsSkeleton, ProjectCard } from '../components/ProjectCard';
import { Lane } from '../components/Releases';
import { isDown } from '../components/status';
import { formatDuration, formatRelativeTime } from '../lib/format';
import { EmptyState, ICON_STROKE, PageHeader, Skeleton } from '../components/ui';

const DAYS = 30;
const CARDS = 6;
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const LINK = `rounded font-medium text-link hover:underline ${FOCUS}`;

const failedToDeploy = (project: ProjectListItem) => project.lastDeployment?.status === 'failed';
const lastOut = (project: ProjectListItem) => (isPendingDeploymentStatus(project.lastDeployment?.status) ? Infinity : (project.lastDeployment?.finishedAt ?? 0));
const plural = (count: number, one: string, many: string) => `${String(count)} ${count === 1 ? one : many}`;

export default function HomePage() {
  const projectsQuery = useProjects();
  const deploymentsQuery = useGlobalDeployments();
  const overviewQuery = useOverview();
  const history = useDeploymentHistory().data;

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
  const name = overviewQuery.data?.user.name.split(' ')[0];
  if (projects.length === 0) {
    return (
      <div>
        <PageHeader title={greeting(name)} />
        <EmptyState
          title="No projects yet"
          message="Connect a repository. Shipway builds it, puts it online and gives you its address."
          action={{ label: 'New project', href: '/projects/new' }}
        />
      </div>
    );
  }

  const servicesDown = overviewQuery.data?.servicesDown ?? [];
  // Down first: people are waiting on those.
  const needs = projects.filter((project) => isDown(project.runtime) || failedToDeploy(project)).sort((a, b) => Number(isDown(b.runtime)) - Number(isDown(a.runtime)) || lastOut(b) - lastOut(a));
  const latest = projects.filter((project) => !needs.includes(project)).sort((a, b) => lastOut(b) - lastOut(a));
  const shownNeeds = needs.slice(0, CARDS);

  return (
    <div className="flex flex-col gap-4.5">
      <header>
        <h1 className="text-3xl font-semibold text-ink">{greeting(name)}</h1>
        <Summary projects={projects} />
      </header>

      {servicesDown.length > 0 && (
        <p role="alert" className="flex items-start gap-2 rounded-2xl bg-danger-tint px-5 py-3.5 text-sm font-medium text-danger">
          <TriangleAlert size={16} strokeWidth={ICON_STROKE} aria-hidden className="mt-0.5 shrink-0" />
          <span>
            {servicesDown.join(', ')} {servicesDown.length === 1 ? 'is' : 'are'} down on the server.{' '}
            <Link href="/settings/instance" className={`rounded underline ${FOCUS}`}>
              See the server
            </Link>
          </span>
        </p>
      )}

      <div className="grid grid-cols-1 gap-4.5 min-[1100px]:grid-cols-[minmax(0,1fr)_372px]">
        <Month history={history} />
        <GoingOut deployments={deploymentsQuery.data} />
      </div>

      {needs.length > 0 && (
        <Cards title="Need a look" more={needs.length > shownNeeds.length ? `And ${String(needs.length - shownNeeds.length)} more. The links at the top open the full lists.` : undefined}>
          {shownNeeds.map((project) => (
            <ProjectCard key={project.id} project={project} history={history} />
          ))}
        </Cards>
      )}
      {latest.length > 0 && (
        <Cards title={needs.length > 0 ? 'Latest' : 'Latest projects'} action={<Link href="/projects" className={`text-sm ${LINK}`}>All projects</Link>}>
          {latest.slice(0, CARDS).map((project) => (
            <ProjectCard key={project.id} project={project} history={history} />
          ))}
        </Cards>
      )}
    </div>
  );
}

function greeting(name: string | undefined): string {
  const hour = new Date().getHours();
  const part = hour < 5 ? 'Good evening' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  return name ? `${part}, ${name}` : part;
}

/** How things are, in one line, each part of it leading to its list. */
function Summary({ projects }: { projects: ProjectListItem[] }) {
  const here = projects.filter((project) => project.runtime !== undefined && project.runtime.state !== 'not_here').length;
  const down = projects.filter((project) => isDown(project.runtime)).length;
  const failed = projects.filter(failedToDeploy).length;

  const up = here === 0 ? plural(projects.length, 'project', 'projects') : down === 0 ? (here === 1 ? 'Your project is up' : `All ${String(here)} projects are up`) : `${String(here - down)} of ${String(here)} projects are up`;
  const links = [
    ...(down > 0 ? [{ text: plural(down, 'is down', 'are down'), href: '/projects?runtime=down' }] : []),
    ...(failed > 0 ? [{ text: plural(failed, 'failed to deploy', 'failed to deploy'), href: '/projects?status=failed' }] : []),
  ];

  return (
    <p className="mt-1 text-lg text-soft">
      {up}.{' '}
      {links.map((link, index) => (
        <span key={link.href}>
          {index > 0 && ', '}
          <Link href={link.href} className={`rounded font-medium text-danger underline decoration-current/30 underline-offset-4 hover:decoration-current ${FOCUS}`}>
            {link.text}
          </Link>
        </span>
      ))}
      {links.length > 0 && '.'}
    </p>
  );
}

function Cards({ title, action, more, children }: { title: string; action?: ReactNode; more?: string; children: ReactNode }) {
  return (
    <section className="mt-3">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-xl font-semibold text-ink">{title}</h2>
        {action}
      </div>
      <div className={CARD_GRID}>{children}</div>
      {more && <p className="mt-3 text-sm text-soft">{more}</p>}
    </section>
  );
}

// ---------------------------------------------------------------------------
// The last 30 days: one bar a day, what went out in blue with what failed on top of it in red.
// ---------------------------------------------------------------------------

function Month({ history }: { history: DeploymentHistoryItem[] | undefined }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const days = Array.from({ length: DAYS }, (_, index) => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - (DAYS - 1 - index));
    return { start, out: 0, failed: 0 };
  });
  for (const item of history ?? []) {
    if (item.startedAt === null) continue;
    const at = item.startedAt;
    const day = days.filter((candidate) => candidate.start.getTime() <= at).at(-1);
    if (!day) continue;
    if (item.status === 'success') day.out += 1;
    else if (item.status === 'failed' || item.status === 'rolled_back') day.failed += 1;
  }
  const out = days.reduce((sum, day) => sum + day.out, 0);
  const failed = days.reduce((sum, day) => sum + day.failed, 0);
  const most = Math.max(1, ...days.map((day) => day.out + day.failed));
  const label = (day: (typeof days)[number]) => day.start.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  const said = (day: (typeof days)[number]) => (day.out + day.failed === 0 ? 'nothing deployed' : `${String(day.out)} went out${day.failed > 0 ? `, ${String(day.failed)} failed` : ''}`);
  const shown = hovered === null ? null : days[hovered]!;

  return (
    <section className="flex min-w-0 flex-col rounded-2xl bg-surface p-5 shadow-card sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <h2 className="text-xl font-semibold text-ink">Deployments, last {DAYS} days</h2>
        <Link href="/deployments" className={`text-sm ${LINK}`}>
          All deployments
        </Link>
      </div>
      {history ? (
        <p className="mt-1 flex flex-wrap items-center gap-x-4 text-sm text-soft" aria-live="off">
          {shown ? (
            <span className="text-ink">
              {label(shown)}: {said(shown)}
            </span>
          ) : (
            <>
              <span className="inline-flex items-center gap-1.5">
                <i aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-primary" />
                {out} went out
              </span>
              <span className="inline-flex items-center gap-1.5">
                <i aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-bar-bad" />
                {failed} failed
              </span>
            </>
          )}
        </p>
      ) : (
        <Skeleton className="mt-1.5 h-4 w-40" />
      )}
      <ol aria-label="Deployments a day" className="mt-5 flex h-28 items-end" onMouseLeave={() => setHovered(null)}>
        {days.map((day, index) => (
          <li key={day.start.getTime()} aria-label={`${label(day)}: ${said(day)}`} onMouseEnter={() => setHovered(index)} className="flex h-full min-w-0 flex-1 flex-col justify-end gap-0.5 px-[2px] sm:px-[3px]">
            {day.out + day.failed === 0 && <span className="h-1.5 rounded-full bg-surface-3" />}
            {day.failed > 0 && <span className="min-h-1.5 rounded-[5px] bg-bar-bad" style={{ height: `${String((day.failed / most) * 100)}%` }} />}
            {day.out > 0 && <span className={`min-h-1.5 rounded-[5px] ${index === hovered || (hovered === null && index === DAYS - 1) ? 'bg-primary' : 'bg-bar-day'}`} style={{ height: `${String((day.out / most) * 100)}%` }} />}
          </li>
        ))}
      </ol>
      <p aria-hidden className="mt-2 flex justify-between text-xs text-soft">
        <span>{label(days[0]!)}</span>
        <span>Today</span>
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// The blue card: what is going out now, or else the last thing that went out.
// ---------------------------------------------------------------------------

function GoingOut({ deployments }: { deployments: GlobalDeployment[] | undefined }) {
  const running = deployments?.filter((deployment) => isPendingDeploymentStatus(deployment.status)) ?? [];
  const now = running.find((deployment) => deployment.status === 'running') ?? running[0];
  const shown = now ?? deployments?.find((deployment) => deployment.status === 'success');

  if (!shown) {
    return (
      <section className="flex min-h-48 flex-col justify-end rounded-2xl bg-brand p-6 text-white">
        <h2 className="text-2xl font-semibold">{deployments ? 'Nothing has gone out yet' : ''}</h2>
        {deployments && <p className="mt-1 text-sm text-brand-tint">Open a project and press Deploy.</p>}
      </section>
    );
  }

  const waiting = shown.status === 'queued';
  return (
    <Link
      href={`/projects/${String(shown.projectId)}/deployments/${String(shown.id)}`}
      className="flex min-h-48 min-w-0 flex-col rounded-2xl bg-brand p-6 text-white transition-opacity duration-150 ease-out hover:opacity-93 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-offset-2 focus-visible:ring-offset-page"
    >
      <span className="text-sm text-brand-tint">
        {now ? (waiting ? 'Waiting to go out' : 'Going out now') : 'Last to go out'}
        {running.length > 1 && `, and ${String(running.length - 1)} more`}
      </span>
      <span className="mt-0.5 truncate text-2xl font-semibold">{shown.projectName}</span>
      <span className="mt-1 line-clamp-2 text-sm text-brand-tint">{shown.commitMessage ?? (shown.branch ? `From ${shown.branch}` : '')}</span>
      <span className="mt-auto pt-5">
        <Lane running={shown.status === 'running'} className={now ? '' : 'text-white/45'} />
        <span className="mt-3 flex justify-between gap-3 text-sm">
          <span>{now ? waiting || shown.startedAt === null ? 'In the queue' : <Elapsed since={shown.startedAt} /> : shown.finishedAt !== null && formatRelativeTime(shown.finishedAt)}</span>
          <span className="text-brand-tint">
            {now ? shown.branch : shown.startedAt !== null && shown.finishedAt !== null && `took ${formatDuration(shown.finishedAt - shown.startedAt)}`}
          </span>
        </span>
      </span>
    </Link>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <span className="tabular-nums">{formatDuration(Math.max(0, now - since))}</span>;
}

function HomeSkeleton() {
  return (
    <div aria-busy="true" className="flex flex-col gap-4.5">
      <div>
        <Skeleton className="h-9 w-80 max-w-full" />
        <Skeleton className="mt-2.5 h-5 w-56" />
      </div>
      <div className="grid grid-cols-1 gap-4.5 min-[1100px]:grid-cols-[minmax(0,1fr)_372px]">
        <Skeleton className="h-56 rounded-2xl" />
        <Skeleton className="h-56 rounded-2xl" />
      </div>
      <CardsSkeleton />
    </div>
  );
}
