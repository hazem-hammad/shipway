/**
 * Shipway's mark is a dot, a dash and an arrow: something on its way. These are the two places the
 * product uses it: a line that runs while something is being shipped (`Lane`), and a project's last
 * releases in the order they went out (`ReleaseTrack`).
 */
import { Link } from 'wouter';
import type { Deployment, DeploymentStatus } from '../api';
import { formatDuration, formatRelativeTime } from '../lib/format';
import { DEPLOY_STATUS } from './status';

/** A thin line of dots and dashes ending in the arrow. It moves only when `running`. */
export function Lane({ running, className = '' }: { running: boolean; className?: string }) {
  return (
    <span aria-hidden className={`flex items-center gap-1 ${className}`}>
      <svg className="h-1.5 min-w-0 flex-1" role="presentation">
        <line x1="3" y1="3" x2="100%" y2="3" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeDasharray="0 9 14 9" className={running ? 'lane-run' : ''} style={{ ['--lane-loop' as string]: '-32' }} />
      </svg>
      <svg viewBox="0 0 8 12" className="h-3 w-2 shrink-0" role="presentation">
        <path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      </svg>
    </span>
  );
}

/** How many releases the track shows. */
export const TRACK_LENGTH = 30;
const MIN_BAR = 10;
const MAX_BAR = 44;

const BAR: Record<DeploymentStatus, string> = {
  queued: 'bg-line-strong',
  running: 'bg-primary dot-pulse',
  success: 'bg-bar-ok',
  failed: 'bg-(--dot-danger)',
  rolled_back: 'bg-(--dot-warn)',
  canceled: 'bg-line-strong',
};

/** The last releases, oldest first: the colour is how each ended, the height how long it took. */
export function ReleaseTrack({ deployments, now = Date.now() }: { deployments: Deployment[]; now?: number }) {
  const shown = deployments.slice(0, TRACK_LENGTH).reverse();
  const took = (deployment: Deployment) => (deployment.startedAt === null ? 0 : Math.max(0, (deployment.finishedAt ?? now) - deployment.startedAt));
  const longest = Math.max(1, ...shown.map(took));

  return (
    <ol aria-label="The last deployments, oldest first" className="flex h-11 items-end gap-[3px]">
      {shown.map((deployment) => {
        const time = took(deployment);
        const text = [
          DEPLOY_STATUS[deployment.status].label,
          deployment.startedAt === null ? null : formatRelativeTime(deployment.startedAt),
          time > 0 ? `took ${formatDuration(time)}` : null,
          deployment.commitMessage,
        ].filter(Boolean);
        return (
          <li key={deployment.id} className="flex h-full max-w-10 min-w-1 flex-1">
            <Link
              href={`/deployments/${String(deployment.id)}`}
              title={text.join('\n')}
              aria-label={text.join(', ')}
              className="group flex h-full w-full items-end rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <span
                className={`block w-full rounded-[3px] transition-opacity duration-150 group-hover:opacity-65 ${BAR[deployment.status]}`}
                // The square root keeps one slow build from flattening all the others.
                style={{ height: Math.round(MIN_BAR + (MAX_BAR - MIN_BAR) * Math.sqrt(time / longest)) }}
              />
            </Link>
          </li>
        );
      })}
    </ol>
  );
}
