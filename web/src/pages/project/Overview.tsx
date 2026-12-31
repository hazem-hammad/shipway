/**
 * A project's first page: where it answers, whether it is up, what was deployed last, and where its
 * code comes from. Its addresses come first, with the button that adds one.
 */
import { type ReactNode, useState } from 'react';
import { Link } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Plus } from 'lucide-react';
import type { DomainState, Project, ProjectDomains, ProjectType } from '../../api';
import { useDeployments, useFolders, useIsAdmin, useProjectDomains } from '../../hooks';
import { DomainStatusBadge } from '../../components/DomainStatus';
import { DurationText } from '../../components/Duration';
import { ReleaseTrack, TRACK_LENGTH } from '../../components/Releases';
import { DeployStatus, RuntimeStatus, TRIGGER_LABEL } from '../../components/status';
import { Badge, BranchLabel, Button, Card, Chip, CopyIconButton, ICON_STROKE, Skeleton, TableCard } from '../../components/ui';
import { formatRelativeTime, formatTimestamp, shortSha } from '../../lib/format';
import { AddDomainForm, refreshDomains } from './Domains';
import { ProcessControls } from './Logs';
import { repoOf } from './repo';

const LINK = 'rounded text-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus';

export default function Overview({ project, panels }: { project: Project; panels: { key: string; render: (project: Project) => ReactNode }[] }) {
  return (
    <div className="grid grid-cols-1 items-start gap-4 min-[1100px]:grid-cols-[minmax(0,1fr)_340px]">
      <div className="flex min-w-0 flex-col gap-4">
        <DomainsPanel project={project} />
        <LastDeployment projectId={project.id} />
        {panels.map((panel) => (
          <div key={panel.key}>{panel.render(project)}</div>
        ))}
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        {project.runtime && (
          <Card className="pt-3! sm:pt-3!">
            <PanelHeader title="State">
              <Link href="/logs" className={LINK}>
                Open logs
              </Link>
            </PanelHeader>
            <div className="mt-1 flex flex-col gap-3">
              <RuntimeStatus runtime={project.runtime} since />
              {project.runtime.state !== 'not_here' && <ProcessControls projectId={project.id} />}
            </div>
          </Card>
        )}
        <Details project={project} />
      </div>
    </div>
  );
}

function PanelHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
      <h2 className="text-xl font-semibold text-ink">{title}</h2>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

function DomainsPanel({ project }: { project: Project }) {
  const query = useProjectDomains(project.id);
  const queryClient = useQueryClient();
  const canEdit = useIsAdmin();
  const [adding, setAdding] = useState(false);

  return (
    <TableCard>
      <div className="px-4 py-2.5 sm:px-5">
        <PanelHeader title="Domains">
          <div className="flex items-center gap-3">
            {!project.previewOf && (
              <Link href="/domains" className={LINK}>
                Manage
              </Link>
            )}
            {canEdit && !project.previewOf && !adding && (
              <Button size="sm" onClick={() => setAdding(true)}>
                <Plus size={15} strokeWidth={2.25} aria-hidden />
                Add domain
              </Button>
            )}
          </div>
        </PanelHeader>
      </div>

      {adding && (
        <div className="border-t border-line bg-surface-2 px-4 py-4 sm:px-5">
          <AddDomainForm
            projectId={project.id}
            autoFocus
            onAdded={(added) => {
              refreshDomains(queryClient, project.id);
              if (added) setAdding(false);
            }}
            onCancel={() => setAdding(false)}
          />
        </div>
      )}

      {query.isPending ? (
        <div className="border-t border-line px-4 py-3.5 sm:px-5">
          <Skeleton className="h-5 w-64" />
        </div>
      ) : query.isError ? (
        <p role="alert" className="border-t border-line px-4 py-3 text-sm text-danger sm:px-5">
          Could not load the domains. Reload the page to try again.
        </p>
      ) : (
        <Addresses data={query.data} />
      )}
    </TableCard>
  );
}

function Addresses({ data }: { data: ProjectDomains }) {
  const rows: { host: string; status: DomainState; main: boolean; redirects: boolean; builtIn: boolean }[] = [
    ...(data.builtIn.host
      ? [{ host: data.builtIn.host, status: 'active' as const, main: data.main === data.builtIn.host, redirects: data.builtIn.mode === 'redirect', builtIn: true }]
      : []),
    ...data.domains.map((domain) => ({ host: domain.host, status: domain.status, main: domain.isMain, redirects: domain.mode === 'redirect', builtIn: false })),
  ].sort((a, b) => Number(b.main) - Number(a.main));

  if (rows.length === 0) {
    return <p className="border-t border-line px-4 py-3 text-sm text-soft sm:px-5">No address yet. Set a base domain in Settings, or add a domain here.</p>;
  }

  return (
    <ul>
      {rows.map((row) => (
        <li key={row.host} className="flex min-h-11 items-center gap-2 border-t border-line py-1.5 pr-2 pl-4 sm:pl-5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1">
            <a
              href={`https://${row.host}`}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex max-w-full items-center gap-1.5 rounded text-base font-medium break-all text-ink hover:text-link focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              {row.host}
              <ExternalLink size={13} strokeWidth={ICON_STROKE} aria-hidden className="shrink-0 text-icon" />
            </a>
            {row.main && <Badge tone="accent">Main</Badge>}
            {!row.main && row.redirects && <Badge>Redirects to main</Badge>}
            {row.builtIn && <span className="text-sm text-soft">Built-in</span>}
            {row.status !== 'active' && <DomainStatusBadge status={row.status} />}
          </div>
          <CopyIconButton value={`https://${row.host}`} label={`Copy ${row.host}`} />
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// The last deployment. It says nothing about the app being up: that is State.
// ---------------------------------------------------------------------------

function LastDeployment({ projectId }: { projectId: number }) {
  const query = useDeployments(projectId);
  const last = query.data?.[0];

  return (
    <Card className="pt-3! sm:pt-3!">
      <PanelHeader title="Last deployment">
        {last && (
          <Link href="/deployments" className={LINK}>
            All deployments
          </Link>
        )}
      </PanelHeader>
      <div className="mt-1">
        {query.isPending ? (
          <Skeleton className="h-10 w-full" />
        ) : query.isError ? (
          <p role="alert" className="text-sm text-danger">
            Could not load the deployments. Reload the page to try again.
          </p>
        ) : !last ? (
          <p className="text-sm text-soft">This project has not been deployed yet. Press Deploy to build it.</p>
        ) : (
          <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 flex-1 basis-64">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <DeployStatus status={last.status} />
                {last.startedAt !== null && (
                  <span className="text-sm text-soft" title={formatTimestamp(last.startedAt)}>
                    {formatRelativeTime(last.startedAt)}
                  </span>
                )}
                {last.startedAt !== null && <DurationText deployment={last} />}
                <span className="text-sm text-soft">{TRIGGER_LABEL[last.trigger]}</span>
              </div>
              <div className="mt-1.5 flex min-w-0 items-center gap-2">
                {last.commitSha && <Chip>{shortSha(last.commitSha)}</Chip>}
                <span className="min-w-0 truncate text-base text-ink" title={last.commitMessage ?? undefined}>
                  {last.commitMessage ?? 'No commit message'}
                </span>
              </div>
            </div>
            <Link href={`/deployments/${String(last.id)}`} className={LINK}>
              Open its log
            </Link>
          </div>
          {query.data.length > 1 && (
            <div className="mt-4 border-t border-line pt-4">
              <ReleaseTrack deployments={query.data} />
              <p className="mt-2 flex flex-wrap justify-between gap-x-4 text-xs text-soft">
                <span>The last {Math.min(query.data.length, TRACK_LENGTH)} deployments. A taller bar took longer.</span>
                <span>Newest on the right</span>
              </p>
            </div>
          )}
          </>
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Details
// ---------------------------------------------------------------------------

const TYPE_LABEL: Record<ProjectType, string> = { php: 'PHP', node: 'Node', nextjs: 'Next.js', python: 'Python', static: 'Static' };

function Details({ project }: { project: Project }) {
  const folders = useFolders().data;
  const repo = repoOf(project);
  const version = project.type === 'php' ? project.phpVersion : project.type === 'static' ? null : project.nodeVersion && `Node ${project.nodeVersion}`;
  const folder = folders?.find((item) => item.id === project.folderId);

  const rows: { label: string; value: ReactNode }[] = [
    {
      label: 'Repository',
      value: repo.href ? (
        <a href={repo.href} target="_blank" rel="noreferrer noopener" className={`${LINK} break-all`}>
          {repo.label}
        </a>
      ) : (
        <span className="break-all">{repo.label}</span>
      ),
    },
    { label: 'Branch', value: <BranchLabel branch={project.branch} className="max-w-full" /> },
    { label: 'Deploys', value: project.autoDeploy ? 'On every push' : 'By hand' },
    { label: 'Type', value: [TYPE_LABEL[project.type], version].filter(Boolean).join(', ') },
    ...(project.port === null ? [] : [{ label: 'Port', value: project.port }]),
    ...(folder ? [{ label: 'Folder', value: <Link href={`~/projects?folder=${encodeURIComponent(folder.slug)}`} className={LINK}>{folder.name}</Link> }] : []),
    { label: 'Created', value: <span title={formatTimestamp(project.createdAt)}>{formatRelativeTime(project.createdAt)}</span> },
  ];

  return (
    <Card className="pt-3! sm:pt-3!">
      <PanelHeader title="Details">
        {!project.previewOf && (
          <Link href="/settings" className={LINK}>
            Edit
          </Link>
        )}
      </PanelHeader>
      <dl className="mt-1 grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 text-sm">
        {rows.map((row) => (
          <div key={row.label} className="contents">
            <dt className="py-1.5 text-soft">{row.label}</dt>
            <dd className="py-1.5 text-ink">{row.value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
