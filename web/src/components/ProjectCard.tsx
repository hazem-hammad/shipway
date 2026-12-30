/**
 * Projects as cards. `ProjectCard` is one project: its address, whether it is up, its last deployments
 * as bars and when the last one was. `FolderCard` is one product, with its projects listed inside.
 */
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { Folder as FolderIcon } from 'lucide-react';
import { isPendingDeploymentStatus, type DeploymentHistoryItem, type DeploymentStatus, type ProjectListItem } from '../api';
import { formatRelativeTime } from '../lib/format';
import { AddressMoveLine } from './AddressMove';
import { isDown, StatePill } from './status';
import { BranchLabel, ICON_STROKE, Skeleton, StatusDot, type StatusDotStatus } from './ui';

export const CARD_GRID = 'grid grid-cols-1 gap-4.5 sm:grid-cols-2 xl:grid-cols-3';

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';
const BARS = 20;

const BAR: Record<DeploymentStatus, string> = {
  queued: 'bg-primary/40',
  running: 'bg-primary dot-pulse',
  success: 'bg-bar',
  failed: 'bg-bar-bad',
  rolled_back: 'bg-bar-bad',
  canceled: 'bg-surface-3',
};

/** The project's last deployments, oldest first. A taller bar took longer. */
function Bars({ history }: { history: DeploymentHistoryItem[] }) {
  const shown = history.slice(0, BARS).reverse();
  const took = (item: DeploymentHistoryItem) => (item.startedAt === null ? 0 : (item.finishedAt ?? Date.now()) - item.startedAt);
  const longest = Math.max(1, ...shown.map(took));
  const failed = shown.filter((item) => item.status === 'failed' || item.status === 'rolled_back').length;
  const text = shown.length === 0 ? 'Never deployed' : `The last ${String(shown.length)} deployments, ${failed === 0 ? 'none' : String(failed)} failed`;

  return (
    <div role="img" aria-label={text} title={text} className="flex h-9 items-end gap-1">
      {Array.from({ length: BARS - shown.length }, (_, index) => (
        <span key={index} className="h-1.5 flex-1 rounded-full bg-surface-3" />
      ))}
      {shown.map((item) => (
        // The square root keeps one slow build from flattening all the others.
        <span key={item.id} className={`flex-1 rounded-[4px] ${BAR[item.status]}`} style={{ height: Math.round(9 + 27 * Math.sqrt(Math.max(0, took(item)) / longest)) }} />
      ))}
    </div>
  );
}

function LastOut({ project }: { project: ProjectListItem }) {
  const last = project.lastDeployment;
  if (!last) return <span>Never deployed</span>;
  if (isPendingDeploymentStatus(last.status)) return <span>Now</span>;
  const when = last.finishedAt === null ? '' : formatRelativeTime(last.finishedAt);
  return last.status === 'failed' ? <span className="font-medium text-danger">Failed {when}</span> : <span>{when}</span>;
}

/** The whole card opens the project; `actions` and the address stay links of their own. */
export function ProjectCard({ project, history, actions }: { project: ProjectListItem; history: DeploymentHistoryItem[] | undefined; actions?: ReactNode }) {
  return (
    <article className="relative flex min-w-0 flex-col rounded-2xl bg-surface p-5 shadow-card transition-transform duration-200 ease-out hover:-translate-y-0.5 motion-reduce:transform-none">
      <div className="flex items-start gap-3">
        <span aria-hidden className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-surface-3 text-lg font-semibold text-ink">
          {project.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-base font-semibold text-ink">
            <Link href={`/projects/${String(project.id)}`} title={project.name} className={`after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-focus`}>
              {project.name}
            </Link>
          </h3>
          {project.domain ? (
            <a href={`https://${project.domain}`} target="_blank" rel="noreferrer noopener" className={`relative z-[1] block w-fit max-w-full truncate rounded text-sm text-soft hover:text-link hover:underline ${FOCUS}`}>
              {project.domain}
            </a>
          ) : (
            <span className="block truncate text-sm text-soft">{project.slug}</span>
          )}
        </div>
        <StatePill project={project} />
      </div>
      <AddressMoveLine project={project} className="mt-2" />
      <div className="mt-4.5">{history ? <Bars history={history.filter((item) => item.projectId === project.id)} /> : <div className="h-9" />}</div>
      <div className="mt-3.5 flex min-h-8 items-center justify-between gap-3 text-sm text-soft">
        <BranchLabel branch={project.branch} className="min-w-0" />
        <span className="flex shrink-0 items-center gap-2.5 whitespace-nowrap">
          <LastOut project={project} />
          {actions && <span className="relative z-[1] flex items-center gap-1">{actions}</span>}
        </span>
      </div>
    </article>
  );
}

const FOLDER_ROWS = 5;

/** What one row of a folder says, the most urgent thing first. */
function rowState(project: ProjectListItem): { dot: StatusDotStatus; text: string; tone: string } {
  const last = project.lastDeployment;
  if (isPendingDeploymentStatus(last?.status)) return { dot: 'busy', text: 'Deploying', tone: 'text-accent-text' };
  if (isDown(project.runtime)) return { dot: 'danger', text: project.runtime?.state === 'crashed' ? 'Crashed' : 'Stopped', tone: 'text-danger' };
  if (last?.status === 'failed') return { dot: 'warn', text: 'Failed to deploy', tone: 'text-warn' };
  const up = project.runtime?.state === 'running' || project.runtime?.state === 'static';
  return { dot: up ? 'ok' : 'idle', text: last?.finishedAt ? formatRelativeTime(last.finishedAt) : 'Never deployed', tone: 'text-soft' };
}

export function FolderCard({ name, href, projects }: { name: string; href: string; projects: ProjectListItem[] }) {
  const down = projects.filter((project) => isDown(project.runtime)).length;
  const failed = projects.filter((project) => !isDown(project.runtime) && project.lastDeployment?.status === 'failed').length;
  const allUp = projects.length > 0 && projects.every((project) => project.runtime?.state === 'running' || project.runtime?.state === 'static');
  // Those that need someone first, so they are never among the ones left out.
  const urgency = (project: ProjectListItem) => ({ danger: 0, warn: 1, busy: 2, ok: 3, idle: 3 })[rowState(project).dot];
  const rows = [...projects].sort((a, b) => urgency(a) - urgency(b)).slice(0, projects.length > FOLDER_ROWS ? FOLDER_ROWS - 1 : FOLDER_ROWS);
  const more = projects.length - rows.length;

  return (
    <article className="flex min-w-0 flex-col rounded-2xl bg-surface px-5 pt-4.5 pb-2.5 shadow-card">
      <div className="flex items-center gap-3 pb-3">
        <span aria-hidden className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-soft text-accent-text">
          <FolderIcon size={19} strokeWidth={ICON_STROKE} />
        </span>
        <h2 className="min-w-0 flex-1 truncate text-xl font-semibold text-ink">
          <Link href={href} title={name} className={`rounded hover:text-link ${FOCUS}`}>
            {name}
          </Link>
        </h2>
        <span className={`shrink-0 text-sm font-medium ${down > 0 ? 'text-danger' : failed > 0 ? 'text-warn' : allUp ? 'text-ok' : 'text-soft'}`}>
          {down > 0 ? `${String(down)} down` : failed > 0 ? `${String(failed)} failed` : allUp ? 'All up' : projects.length > 0 ? projects.length : ''}
        </span>
      </div>
      {projects.length === 0 && (
        <p className="border-t border-line py-3.5 text-sm text-soft">
          Empty.{' '}
          <Link href={href} className={`rounded font-medium text-link hover:underline ${FOCUS}`}>
            Add projects
          </Link>
        </p>
      )}
      <ul>
        {rows.map((project) => {
          const { dot, text, tone } = rowState(project);
          return (
            <li key={project.id} className="border-t border-line py-1">
              <Link href={`/projects/${String(project.id)}`} className={`-mx-2 flex h-10 items-center gap-3 rounded-lg px-2 hover:bg-surface-2 ${FOCUS}`}>
                <StatusDot status={dot} decorative />
                <span className="min-w-0 flex-1 truncate text-base font-medium text-ink">{project.name}</span>
                <span className={`shrink-0 text-sm ${tone}`}>{text}</span>
              </Link>
            </li>
          );
        })}
        {more > 0 && (
          <li className="border-t border-line py-1">
            <Link href={href} className={`-mx-2 flex h-10 items-center rounded-lg px-2 text-sm font-medium text-link hover:bg-surface-2 ${FOCUS}`}>
              See {more} more
            </Link>
          </li>
        )}
      </ul>
    </article>
  );
}

export function CardsSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div aria-busy="true" className={CARD_GRID}>
      {Array.from({ length: count }, (_, index) => (
        <Skeleton key={index} className="h-[172px] rounded-2xl" />
      ))}
    </div>
  );
}
