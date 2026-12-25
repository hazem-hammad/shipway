/**
 * What a project's page is made of. The navigation, the routes and the second row of tabs are all
 * read from this list, so a new section is one entry here and nothing in ProjectLayout.
 *
 * A group is one tab. It opens its first section, and shows a second row only when it has more than
 * one. A new part of the Overview (usage, for example) goes in `OVERVIEW_PANELS` instead.
 */
import type { ReactNode } from 'react';
import type { Project, ProjectType } from '../../api';
import BackupsTab from './Backups';
import CronTab from './Cron';
import DangerTab from './Danger';
import DatabaseTab from './Database';
import DeploymentLogPage from './DeploymentLog';
import DeploymentsTab from './Deployments';
import DomainsTab from './Domains';
import EnvEditorTab from './EnvEditor';
import LogsTab from './Logs';
import Overview from './Overview';
import PreviewsTab from './Previews';
import ScriptsTab from './Scripts';
import SettingsTab from './Settings';
import SmtpTab from './Smtp';
import TerminalTab from './Terminal';
import UsagePanel from './Usage';
import WorkersTab from './Workers';

export type SectionGroup = 'overview' | 'deployments' | 'domains' | 'logs' | 'environment' | 'data' | 'automation' | 'settings';

/** The tabs, in order. A group none of whose sections suit the project is left out. */
export const GROUPS: { key: SectionGroup; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'deployments', label: 'Deployments' },
  { key: 'domains', label: 'Domains' },
  { key: 'logs', label: 'Logs' },
  { key: 'environment', label: 'Environment' },
  { key: 'data', label: 'Data' },
  { key: 'automation', label: 'Automation' },
  { key: 'settings', label: 'Settings' },
];

export interface ProjectSection {
  /** Under `/projects/:id`. These are in links people have: add paths, never change one. */
  path: string;
  group: SectionGroup;
  /** Its name in the second row of tabs. */
  label: string;
  /** Project types that have no use for it. */
  hiddenFor?: readonly ProjectType[];
  /** `rest` is what follows `path` in the address, such as a deployment's id. */
  render: (project: Project, rest: string) => ReactNode;
}

const NOT_NEXT: readonly ProjectType[] = ['nextjs'];

export const SECTIONS: ProjectSection[] = [
  { path: '/', group: 'overview', label: 'Overview', render: (project) => <Overview project={project} panels={OVERVIEW_PANELS} /> },
  {
    path: '/deployments',
    group: 'deployments',
    label: 'History',
    render: (project, rest) => (rest === '' ? <DeploymentsTab projectId={project.id} /> : <DeploymentLogPage key={rest} deploymentId={Number(rest)} />),
  },
  { path: '/previews', group: 'deployments', label: 'Previews', render: (project) => <PreviewsTab projectId={project.id} /> },
  { path: '/domains', group: 'domains', label: 'Domains', render: (project) => <DomainsTab projectId={project.id} /> },
  { path: '/logs', group: 'logs', label: 'Logs', render: (project) => <LogsTab projectId={project.id} /> },
  { path: '/terminal', group: 'logs', label: 'Terminal', render: (project) => <TerminalTab projectId={project.id} /> },
  { path: '/environment', group: 'environment', label: 'Environment', render: (project) => <EnvEditorTab projectId={project.id} /> },
  { path: '/database', group: 'data', label: 'Databases', hiddenFor: NOT_NEXT, render: (project) => <DatabaseTab projectId={project.id} /> },
  { path: '/backups', group: 'data', label: 'Backups', hiddenFor: NOT_NEXT, render: (project) => <BackupsTab projectId={project.id} /> },
  { path: '/scripts', group: 'automation', label: 'Deploy scripts', render: (project) => <ScriptsTab projectId={project.id} /> },
  { path: '/workers', group: 'automation', label: 'Workers', hiddenFor: NOT_NEXT, render: (project) => <WorkersTab projectId={project.id} /> },
  { path: '/cron', group: 'automation', label: 'Cron jobs', hiddenFor: NOT_NEXT, render: (project) => <CronTab projectId={project.id} /> },
  { path: '/settings', group: 'settings', label: 'General', render: (project) => <SettingsTab key="settings" projectId={project.id} group="general" /> },
  { path: '/settings/deploys', group: 'settings', label: 'Deploys', render: (project) => <SettingsTab key="settings" projectId={project.id} group="deploys" /> },
  { path: '/settings/website', group: 'settings', label: 'Website', render: (project) => <SettingsTab key="settings" projectId={project.id} group="website" /> },
  { path: '/smtp', group: 'settings', label: 'Mail', hiddenFor: NOT_NEXT, render: (project) => <SmtpTab projectId={project.id} /> },
  { path: '/danger', group: 'settings', label: 'Delete project', render: (project) => <DangerTab projectId={project.id} /> },
];

/** Extra parts of the Overview, under the last deployment. Each one draws its own card. */
export const OVERVIEW_PANELS: { key: string; render: (project: Project) => ReactNode }[] = [{ key: 'usage', render: (project) => <UsagePanel project={project} /> }];

/** A preview of a pull request is set up on its project: its own page only shows how it is doing. */
const PREVIEW_PATHS = ['/', '/deployments', '/logs', '/terminal'];

export function sectionsFor(project: Pick<Project, 'type' | 'previewOf'>): ProjectSection[] {
  return SECTIONS.filter((section) => !section.hiddenFor?.includes(project.type) && (!project.previewOf || PREVIEW_PATHS.includes(section.path)));
}

/** The section at an address, and what follows its path there (a deployment's id). */
export function findSection(sections: ProjectSection[], location: string): { section: ProjectSection; rest: string } | null {
  const path = location.replace(/(.)\/$/, '$1');
  const [, base = path, rest = ''] = /^(\/deployments)\/(\d+)$/.exec(path) ?? [];
  const section = sections.find((item) => item.path === base);
  return section ? { section, rest } : null;
}
