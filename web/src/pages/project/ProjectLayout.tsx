/**
 * A project's page: its name, state and address with the Deploy button, then one tab per group of
 * sections (see sections.tsx). Routed as `/projects/:id` with `nest`, so every address in here is
 * relative to the project.
 */
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, ExternalLink } from 'lucide-react';
import { ApiError, deployProject, type Project } from '../../api';
import { useDeployments, useProject } from '../../hooks';
import { AddressMoveNotice, isTemporaryAddress } from '../../components/AddressMove';
import { RuntimeStatus } from '../../components/status';
import { Badge, BranchLabel, Button, buttonClasses, EmptyState, ICON_STROKE, Skeleton, TAB_STRIP, tabClasses } from '../../components/ui';
import { projectHost } from '../../../../server/src/lib/domain.js';
import { MaintenanceBadge } from './Options';
import { repoOf } from './repo';
import { findSection, GROUPS, sectionsFor, type ProjectSection } from './sections';

export default function ProjectLayout() {
  const { id } = useParams<{ id: string }>();
  const projectId = Number(id);
  const [location, navigate] = useLocation();
  const queryClient = useQueryClient();

  const projectQuery = useProject(projectId);
  const deploymentsQuery = useDeployments(projectId);

  const [deploying, setDeploying] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);

  // A deployment that ends usually changes whether the app is up.
  const lastStatus = deploymentsQuery.data?.[0]?.status;
  useEffect(() => {
    if (lastStatus) void queryClient.invalidateQueries({ queryKey: ['project', projectId] });
  }, [lastStatus, projectId, queryClient]);

  async function handleDeploy() {
    setDeployError(null);
    setDeploying(true);
    try {
      const { deploymentId } = await deployProject(projectId);
      await queryClient.invalidateQueries({ queryKey: ['deployments', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      navigate(`/deployments/${String(deploymentId)}`);
    } catch (err) {
      setDeployError(err instanceof ApiError ? err.message : 'Could not queue the deploy. Try again.');
    } finally {
      setDeploying(false);
    }
  }

  if (projectQuery.isPending) {
    return (
      <div aria-busy="true">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="mt-3 h-7 w-64" />
        <Skeleton className="mt-2 h-4 w-80 max-w-full" />
        <Skeleton className="mt-5 h-10 w-full" />
        <Skeleton className="mt-5 h-48 w-full rounded-2xl" />
      </div>
    );
  }

  if (projectQuery.isError || !projectQuery.data) {
    const missing = projectQuery.error instanceof ApiError && projectQuery.error.status === 404;
    return (
      <EmptyState
        title={missing ? 'No such project' : 'Could not load this project'}
        message={missing ? 'It may have been deleted, or you may not have access to it.' : 'Reload the page to try again.'}
        action={{ label: 'All projects', href: '~/projects' }}
      />
    );
  }

  const project = projectQuery.data;
  const sections = sectionsFor(project);
  const current = findSection(sections, location);

  return (
    <div>
      <nav aria-label="Breadcrumb" className="mb-1.5 flex min-w-0 items-center gap-1 text-sm text-soft">
        <Link href="~/projects" className="rounded hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
          Projects
        </Link>
        <ChevronRight size={14} strokeWidth={ICON_STROKE} aria-hidden className="shrink-0" />
        <span className="truncate" aria-current="page">
          {project.name}
        </span>
      </nav>

      <Header project={project} deploying={deploying} onDeploy={() => void handleDeploy()} />

      {/* The Domains tab says it itself, with the buttons to retry or cancel. */}
      {current?.section.group !== 'domains' && <AddressMoveNotice project={project} />}

      {project.previewOf && (
        <p className="mt-3 text-sm text-soft">
          A preview of a pull request. Its settings are on{' '}
          <Link href={`~/projects/${String(project.previewOf)}/previews`} className="rounded font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            its project
          </Link>
          .
        </p>
      )}

      {deployError && (
        <p role="alert" className="mt-3 text-sm text-danger">
          {deployError}
        </p>
      )}

      <Navigation sections={sections} current={current?.section ?? null} />

      <div className="mt-4">
        {current ? (
          current.section.render(project, current.rest)
        ) : (
          <EmptyState title="Nothing at this address" message="This project has no such section." action={{ label: 'Overview', href: '/' }} />
        )}
      </div>
    </div>
  );
}

function Header({ project, deploying, onDeploy }: { project: Project; deploying: boolean; onDeploy: () => void }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="min-w-0 text-3xl font-semibold break-words text-ink">{project.name}</h1>
          <RuntimeStatus runtime={project.runtime} />
          <MaintenanceBadge project={project} />
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-soft">
          {project.domain ? (
            <span className="inline-flex flex-wrap items-center gap-2">
              <a
                href={`https://${project.domain}`}
                target="_blank"
                rel="noreferrer noopener"
                className="rounded font-medium break-all text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                {project.domain}
              </a>
              {isTemporaryAddress(project) && <Badge>Temporary</Badge>}
            </span>
          ) : (
            <span>{projectHost(project)}</span>
          )}
          <span className="break-all">{repoOf(project).label}</span>
          <BranchLabel branch={project.branch} />
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {project.domain && (
          <a href={`https://${project.domain}`} target="_blank" rel="noreferrer noopener" className={buttonClasses('outline')}>
            Open site
            <ExternalLink size={14} strokeWidth={ICON_STROKE} aria-hidden />
          </a>
        )}
        <Button loading={deploying} onClick={onDeploy}>
          Deploy
        </Button>
      </div>
    </div>
  );
}

function Navigation({ sections, current }: { sections: ProjectSection[]; current: ProjectSection | null }) {
  const stripRef = useRef<HTMLElement>(null);
  const siblings = sections.filter((section) => section.group === current?.group);

  // On a phone the strip scrolls sideways: bring the open tab into view.
  useEffect(() => {
    const strip = stripRef.current;
    const tab = strip?.querySelector<HTMLElement>('[data-active]');
    if (strip && tab) strip.scrollLeft = tab.offsetLeft - strip.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
  }, [current?.group]);

  return (
    <>
      <nav ref={stripRef} aria-label="Project" className={`mt-4 ${TAB_STRIP}`}>
        {GROUPS.map((group) => {
          const first = sections.find((section) => section.group === group.key);
          if (!first) return null;
          const active = group.key === current?.group;
          return (
            <Link key={group.key} href={first.path} data-active={active || undefined} aria-current={active ? 'page' : undefined} className={tabClasses(active)}>
              {group.label}
            </Link>
          );
        })}
      </nav>

      {siblings.length > 1 && (
        <nav aria-label={GROUPS.find((group) => group.key === current?.group)?.label} className="mt-3 flex flex-wrap gap-1">
          {siblings.map((section) => {
            const active = section === current;
            return (
              <Link
                key={section.path}
                href={section.path}
                aria-current={active ? 'page' : undefined}
                className={`inline-flex h-8 items-center rounded-full px-3.5 text-sm font-medium transition-colors duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus ${
                  active ? 'bg-accent-soft text-accent-text' : 'text-soft hover:bg-surface-3 hover:text-ink'
                }`}
              >
                {section.label}
              </Link>
            );
          })}
        </nav>
      )}
    </>
  );
}
