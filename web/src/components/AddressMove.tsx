/**
 * An address with a dot (`klk.staging`) waits about a minute for its certificate, and the project is at
 * another one until then. These say so wherever that other address is shown, so it is not taken for the
 * one that was asked for.
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'wouter';
import { CircleCheck, Loader2, TriangleAlert } from 'lucide-react';
import type { Project } from '../api';
import { ICON_STROKE } from './ui';

type Moving = Pick<Project, 'domain' | 'builtInDomain' | 'pendingMove'>;

/** Whether the address shown for this project is one it is about to leave. */
export function isTemporaryAddress(project: Moving): boolean {
  return project.pendingMove !== null && project.domain !== null && project.domain === project.builtInDomain;
}

/** One line under the address in a list. Nothing when the address is there to stay. */
export function AddressMoveLine({ project, className = '' }: { project: Moving; className?: string }) {
  if (!project.pendingMove || !isTemporaryAddress(project)) return null;
  const { host, status } = project.pendingMove;
  return (
    <span className={`block truncate text-xs ${status === 'failed' ? 'text-danger' : 'text-soft'} ${className}`} title={host}>
      {status === 'failed' ? `Temporary. Could not set up ${host}` : `Temporary. Setting up ${host}`}
    </span>
  );
}

/** On the project's page: which address is temporary, which is being made, and then that it is there. */
export function AddressMoveNotice({ project }: { project: Project }) {
  const pending = project.pendingMove;
  const waitedFor = useRef<string | null>(null);
  const [arrived, setArrived] = useState<string | null>(null);

  useEffect(() => {
    if (pending) {
      waitedFor.current = pending.host;
      setArrived(null);
    } else if (waitedFor.current !== null) {
      // Cancelled when it is not there: then there is nothing to say.
      if (project.builtInDomain === waitedFor.current) setArrived(waitedFor.current);
      waitedFor.current = null;
    }
  }, [pending, project.builtInDomain]);

  const box = 'mt-3 flex items-start gap-3 rounded-xl px-4 py-3 text-sm text-soft';
  const icon = 'mt-0.5 shrink-0';
  const host = (name: string) => <span className="font-medium break-all text-ink">{name}</span>;

  if (!pending) {
    if (arrived === null) return null;
    return (
      <div role="status" className={`${box} bg-ok-tint`}>
        <CircleCheck size={18} strokeWidth={ICON_STROKE} aria-hidden className={`${icon} text-ok`} />
        <p>The new address is ready. The project is now at {host(arrived)}.</p>
      </div>
    );
  }

  if (pending.status === 'failed') {
    return (
      <div role="alert" className={`${box} bg-danger-tint`}>
        <TriangleAlert size={18} strokeWidth={ICON_STROKE} aria-hidden className={`${icon} text-danger`} />
        <p>
          {host(pending.host)} could not be set up, so the project is still at its temporary address{project.builtInDomain ? <>, {host(project.builtInDomain)}</> : null}.{' '}
          <Link href="/domains" className="rounded font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            See why and retry
          </Link>
        </p>
      </div>
    );
  }

  return (
    <div role="status" className={`${box} bg-accent-soft`}>
      <Loader2 size={18} strokeWidth={ICON_STROKE} aria-hidden className={`${icon} animate-spin text-link motion-reduce:animate-none`} />
      <div>
        <p className="font-medium text-ink">Setting up {pending.host}</p>
        <p className="mt-0.5">
          {project.builtInDomain ? <>{host(project.builtInDomain)} is temporary. </> : null}
          The project moves to the new address by itself, in about a minute.
        </p>
      </div>
    </div>
  );
}
