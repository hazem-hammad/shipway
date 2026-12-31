import type { projects } from '../db/schema.js';

export type ProjectType = (typeof projects.$inferSelect)['type'];

/** Runs on Node: needs a Node version, and `npm`. */
export function isNode(type: ProjectType): type is 'node' | 'nextjs' {
  return type === 'node' || type === 'nextjs';
}

/** Runs as a process of its own, in `shipway-app-<slug>.service`, on a port that nginx passes requests to. */
export function hasProcess(type: ProjectType): type is 'node' | 'nextjs' | 'python' {
  return isNode(type) || type === 'python';
}
