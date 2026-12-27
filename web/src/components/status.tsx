/**
 * The two states a project has, kept apart on every page:
 *
 *  - its last DEPLOYMENT: what happened to the last attempt to ship it (`DeployStatus`);
 *  - its RUNTIME: whether it is up right now (`RuntimeStatus`).
 *
 * A deployment that succeeded says nothing about the app being up, so no deployment is ever called
 * "live" or "running", and a project with no known runtime shows nothing for it.
 */
import { isPendingDeploymentStatus, type DeploymentStatus, type ProjectListItem, type ProjectRuntime, type RuntimeState } from '../api';
import { formatSince, formatTimestamp } from '../lib/format';
import { Badge, type BadgeTone, StatusDot, type StatusDotStatus } from './ui';

export const DEPLOY_STATUS: Record<DeploymentStatus, { label: string; dot: StatusDotStatus; text: string }> = {
  queued: { label: 'Queued', dot: 'busy', text: 'text-accent-text' },
  running: { label: 'Deploying', dot: 'busy', text: 'text-accent-text' },
  success: { label: 'Succeeded', dot: 'ok', text: 'text-ink' },
  failed: { label: 'Failed', dot: 'danger', text: 'text-danger' },
  rolled_back: { label: 'Rolled back', dot: 'warn', text: 'text-warn' },
  canceled: { label: 'Canceled', dot: 'idle', text: 'text-soft' },
};

export function DeployStatus({ status }: { status: DeploymentStatus }) {
  const { label, dot, text } = DEPLOY_STATUS[status];
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm font-medium whitespace-nowrap ${text}`}>
      <StatusDot status={dot} decorative />
      {label}
    </span>
  );
}

export const TRIGGER_LABEL: Record<'push' | 'manual' | 'rollback', string> = {
  push: 'Push',
  manual: 'Manual',
  rollback: 'Rollback',
};

const RUNTIME: Record<RuntimeState, { label: string; dot: StatusDotStatus | null; text: string; title: string }> = {
  running: { label: 'Running', dot: 'ok', text: 'text-ok', title: 'The app is up on this server.' },
  stopped: { label: 'Stopped', dot: 'idle', text: 'text-soft', title: 'The app is installed on this server but not running.' },
  crashed: { label: 'Crashed', dot: 'danger', text: 'text-danger', title: 'The app stopped by itself with an error.' },
  not_here: { label: 'Not on this server', dot: 'idle', text: 'text-soft', title: 'Nothing has been deployed on this server for this project.' },
  static: { label: 'On the web server', dot: null, text: 'text-soft', title: 'The web server answers for this project. It has no process of its own to run or stop.' },
};

/** Down: it should be up on this server, and is not. */
export function isDown(runtime: ProjectRuntime | undefined): boolean {
  return runtime?.state === 'crashed' || runtime?.state === 'stopped';
}

/** Renders nothing when the runtime is not known. `small` is for a tile. */
export function RuntimeStatus({ runtime, since = false, small = false }: { runtime: ProjectRuntime | undefined; since?: boolean; small?: boolean }) {
  if (!runtime) return null;
  const { label, dot, text, title } = RUNTIME[runtime.state];
  const at = since && dot && runtime.state !== 'not_here' && runtime.since ? Date.parse(runtime.since) : NaN;
  return (
    <span className={`inline-flex items-center gap-1.5 ${small ? 'text-xs' : 'text-sm'} font-medium whitespace-nowrap ${text}`} title={title}>
      {dot && <StatusDot status={dot} decorative />}
      {label}
      {!Number.isNaN(at) && (
        <span className="font-normal text-soft" title={formatTimestamp(at)}>
          since {formatSince(at)}
        </span>
      )}
    </span>
  );
}

const PILL: Record<RuntimeState, BadgeTone> = { running: 'ok', stopped: 'warn', crashed: 'danger', not_here: 'neutral', static: 'neutral' };

/** On a card: what is happening to a project now, a deployment under way before anything else. */
export function StatePill({ project }: { project: ProjectListItem }) {
  if (isPendingDeploymentStatus(project.lastDeployment?.status)) return <Badge tone="accent">{DEPLOY_STATUS[project.lastDeployment!.status].label}</Badge>;
  if (!project.runtime) return null;
  const { label, title } = RUNTIME[project.runtime.state];
  return (
    <span title={title}>
      <Badge tone={PILL[project.runtime.state]}>{label}</Badge>
    </span>
  );
}
