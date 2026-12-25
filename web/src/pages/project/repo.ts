import type { Project } from '../../api';

/** A project's repository as people read it, and its address. A Git URL can carry a password, which
 * is in neither. */
export function repoOf(project: Pick<Project, 'repo' | 'repoUrl'>): { label: string; href: string | null } {
  if (!project.repoUrl) return { label: project.repo, href: `https://github.com/${project.repo}` };
  try {
    const url = new URL(project.repoUrl);
    const path = url.pathname.replace(/\.git\/?$/, '');
    return { label: `${url.host}${path}`, href: /^https?:$/.test(url.protocol) ? `${url.protocol}//${url.host}${path}` : null };
  } catch {
    return { label: 'A Git repository', href: null };
  }
}
