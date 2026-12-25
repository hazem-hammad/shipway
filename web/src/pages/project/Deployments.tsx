/**
 * A project's deploy history (`/projects/:id/deployments`). The Deploy button is in ProjectLayout's
 * header. Rolling back asks first in the row itself, never in a modal.
 */
import { useState } from 'react';
import { Link } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import {
  ApiError,
  cancelDeployment,
  isPendingDeploymentStatus,
  rollbackProject,
  type Deployment,
} from '../../api';
import { useDeployments } from '../../hooks';
import { DurationText } from '../../components/Duration';
import { DeployStatus, TRIGGER_LABEL } from '../../components/status';
import { BranchLabel, Button, Chip, EmptyState, ICON_STROKE, Skeleton, TableCard } from '../../components/ui';
import { formatRelativeTime, shortSha } from '../../lib/format';

export default function DeploymentsTab({ projectId }: { projectId: number }) {
  const deploymentsQuery = useDeployments(projectId);
  const [confirmingId, setConfirmingId] = useState<number | null>(null);

  return (
    <div>
      {deploymentsQuery.isPending ? (
        <TableCard>
          <DeploymentsSkeletonRows />
        </TableCard>
      ) : deploymentsQuery.isError ? (
        <p role="alert" className="text-sm text-danger">
          Could not load deployments.
        </p>
      ) : deploymentsQuery.data.length === 0 ? (
        <EmptyState title="No deployments yet" message="Press Deploy above and its log streams here." />
      ) : (
        <TableCard>
          <div className="flex flex-col divide-y divide-line">
            {deploymentsQuery.data.map((deployment) => (
              <DeploymentRow
                key={deployment.id}
                projectId={projectId}
                deployment={deployment}
                confirmingRollback={confirmingId === deployment.id}
                onToggleRollback={() => setConfirmingId((current) => (current === deployment.id ? null : deployment.id))}
                onRolledBack={() => setConfirmingId(null)}
              />
            ))}
          </div>
        </TableCard>
      )}
    </div>
  );
}

function DeploymentRow({
  projectId,
  deployment,
  confirmingRollback,
  onToggleRollback,
  onRolledBack,
}: {
  projectId: number;
  deployment: Deployment;
  confirmingRollback: boolean;
  onToggleRollback: () => void;
  onRolledBack: () => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  // Optimistic: flips true the instant Cancel is clicked, before the request even lands, so the
  // button/hint never sit idle waiting on the network. Stays true until either the server confirms
  // it (deployment.cancelRequested) or the row goes terminal (pending becomes false, hiding this
  // whole block) — reset only on a failed request, so the user can retry.
  const [cancelClicked, setCancelClicked] = useState(false);

  const pending = isPendingDeploymentStatus(deployment.status);
  // Gated on `pending` too: once the row goes terminal, `cancelClicked` may not have been reset yet
  // (nothing resets it on success) — without this it would show a stuck "canceling…" hint forever.
  const canceling = pending && (cancelClicked || deployment.cancelRequested);
  const canRollback = deployment.status === 'success' && deployment.releasePath !== null;

  const started = deployment.startedAt !== null ? formatRelativeTime(deployment.startedAt) : 'Not started';

  async function handleCancel() {
    setRowError(null);
    setCancelClicked(true);
    setBusy(true);
    try {
      await cancelDeployment(deployment.id);
      await queryClient.invalidateQueries({ queryKey: ['deployments', projectId] });
    } catch (err) {
      setRowError(err instanceof ApiError ? err.message : 'Could not cancel the deploy.');
      setCancelClicked(false);
    } finally {
      setBusy(false);
    }
  }

  async function handleRollback() {
    if (!deployment.releasePath) return;
    setRowError(null);
    setBusy(true);
    try {
      await rollbackProject(projectId, deployment.releasePath);
      await queryClient.invalidateQueries({ queryKey: ['deployments', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      onRolledBack();
    } catch (err) {
      setRowError(err instanceof ApiError ? err.message : 'Could not roll back. Try again.');
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2 transition-colors duration-150 ease-out hover:bg-surface-2 sm:px-4">
        <div className="flex w-28 shrink-0 flex-col justify-center gap-0.5">
          <DeployStatus status={deployment.status} />
          {canceling && <span className="pl-3.5 text-xs text-soft">Canceling…</span>}
        </div>

        <span className="w-14 shrink-0 text-sm text-soft">{TRIGGER_LABEL[deployment.trigger]}</span>
        <span className="text-sm text-soft md:hidden">{started}</span>

        {/* Hidden on narrow screens for the same reason as Duration/Started below it: the commit
            message is what this row is really about, and it needs the width. */}
        <div className="hidden w-32 shrink-0 md:block">
          <BranchLabel branch={deployment.branch} />
        </div>

        <div className="flex min-w-0 basis-full items-center gap-2 sm:flex-1 sm:basis-0">
          {deployment.commitSha && <Chip>{shortSha(deployment.commitSha)}</Chip>}
          <span className="min-w-0 flex-1 truncate text-sm text-soft" title={deployment.commitMessage ?? undefined}>
            {deployment.commitMessage ?? 'No commit message'}
          </span>
        </div>

        <div className="hidden w-16 shrink-0 text-right sm:block">
          <DurationText deployment={deployment} />
        </div>

        <div className="hidden w-28 shrink-0 text-right text-xs text-soft md:block">
          {started}
        </div>

        <div className="flex shrink-0 basis-full items-center gap-1.5 sm:ml-auto sm:w-44 sm:basis-auto sm:justify-start">
          <Link
            href={`/deployments/${String(deployment.id)}`}
            className="inline-flex items-center gap-1 rounded-lg py-1.5 pr-2 text-sm font-medium text-link transition-colors duration-150 ease-out hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            View log
            <ArrowRight size={14} strokeWidth={ICON_STROKE} aria-hidden />
          </Link>
          {pending && (
            <Button variant="danger" size="sm" loading={canceling} disabled={canceling} onClick={() => void handleCancel()}>
              {canceling ? 'Canceling…' : 'Cancel'}
            </Button>
          )}
          {canRollback && (
            <Button variant="outline" size="sm" onClick={onToggleRollback} disabled={busy}>
              Roll back
            </Button>
          )}
        </div>
      </div>

      {confirmingRollback && (
        <div className="mx-3 mb-3 flex flex-col sm:mx-4 gap-2 rounded-xl bg-surface-2 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-ink">
              Roll back to release <Chip>{releaseBasename(deployment.releasePath)}</Chip>? This restarts the app on that release.
            </p>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="outline" size="sm" onClick={onToggleRollback} disabled={busy}>
                Cancel
              </Button>
              <Button size="sm" loading={busy} onClick={() => void handleRollback()}>
                Confirm
              </Button>
            </div>
          </div>
        </div>
      )}
      {rowError && (
        <p role="alert" className="mx-3 mb-3 text-sm text-danger sm:mx-4">
          {rowError}
        </p>
      )}
    </div>
  );
}

function releaseBasename(releasePath: string | null): string {
  if (!releasePath) return 'unknown';
  const segments = releasePath.split('/');
  return segments[segments.length - 1] || releasePath;
}

function DeploymentsSkeletonRows() {
  return (
    <div className="flex flex-col divide-y divide-line">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex h-12 items-center gap-4 px-4">
          <div className="flex w-28 shrink-0 items-center gap-2">
            <Skeleton className="h-2 w-2" />
            <Skeleton className="h-4 w-14" />
          </div>
          <Skeleton className="h-5 w-14" />
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="hidden h-4 w-12 sm:block" />
        </div>
      ))}
    </div>
  );
}
