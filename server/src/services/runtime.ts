/**
 * How each project is doing on this server right now. Read in one `systemctl show` for the whole
 * list, so the Projects page costs one command however many projects there are.
 */
import { and, inArray } from 'drizzle-orm';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../config.js';
import type { ShipwayDb } from '../db/index.js';
import { projectAlerts } from '../db/schema.js';
import type { ProjectRow } from './addresses.js';
import type { SysOps, UnitState } from '../sysops/types.js';
import { unitNames } from '../system/templates.js';

/**
 * - `running`: its process (or, for PHP, the PHP service that answers for it) is up
 * - `stopped`: it is here, and nothing runs it
 * - `crashed`: it failed, it keeps being started again, or its site was found down
 * - `not_here`: this server has no release of it, only its settings
 * - `static`: files served by nginx, with no process to be up or down
 */
export type RuntimeState = 'running' | 'stopped' | 'crashed' | 'not_here' | 'static';

export interface ProjectRuntime {
  state: RuntimeState;
  /** ISO time it has been so. Absent when there is none to give. */
  since?: string;
}

export interface RuntimeDeps {
  db: ShipwayDb;
  cfg: Config;
  sysops: SysOps;
}

/** An app that was started again this many times, and came up less than this long ago, is crashing. */
const LOOP_RESTARTS = 3;
const LOOP_WINDOW_MS = 60_000;

/** Whether this server has a live release of the project. */
export function isHere(cfg: Config, project: Pick<ProjectRow, 'slug'>): boolean {
  return fs.existsSync(path.join(cfg.appsDir, project.slug, 'current'));
}

/** The unit a project's site depends on, or `null` for static files. */
export function mainUnit(project: Pick<ProjectRow, 'slug' | 'type' | 'phpVersion'>): string | null {
  if (project.type === 'static') return null;
  return project.type === 'php' ? `php${project.phpVersion ?? '8.3'}-fpm` : unitNames.app(project.slug);
}

export function isCrashed(state: UnitState, now = Date.now()): boolean {
  if (state.active === 'failed' || state.sub === 'auto-restart') return true;
  return state.active === 'active' && state.restarts >= LOOP_RESTARTS && state.activeSince !== null && now - state.activeSince < LOOP_WINDOW_MS;
}

const at = (time: number | null): { since?: string } => (time === null ? {} : { since: new Date(time).toISOString() });

export function runtimeOf(state: UnitState | undefined, now = Date.now()): ProjectRuntime {
  if (!state) return { state: 'stopped' };
  if (isCrashed(state, now)) return { state: 'crashed', ...at(state.inactiveSince ?? state.activeSince) };
  if (state.active === 'active' || state.active === 'reloading') return { state: 'running', ...at(state.activeSince) };
  return { state: 'stopped', ...at(state.inactiveSince) };
}

export async function readRuntimes(deps: RuntimeDeps, projects: readonly ProjectRow[]): Promise<Map<number, ProjectRuntime>> {
  const here = projects.filter((project) => isHere(deps.cfg, project));
  const units = [...new Set(here.map(mainUnit).filter((unit) => unit !== null))];
  const states = units.length > 0 ? await deps.sysops.unitStates(units) : null;

  const outages = new Map(
    deps.db
      .select()
      .from(projectAlerts)
      .where(and(inArray(projectAlerts.projectId, here.map((project) => project.id)), inArray(projectAlerts.part, ['app', 'site'])))
      .all()
      .map((alert) => [alert.projectId, alert.since]),
  );

  const runtimes = new Map<number, ProjectRuntime>(projects.map((project) => [project.id, { state: 'not_here' }]));
  for (const project of here) {
    const unit = mainUnit(project);
    if (unit === null) {
      runtimes.set(project.id, { state: 'static' });
      continue;
    }
    const runtime = runtimeOf(states?.get(unit));
    const outage = outages.get(project.id);
    runtimes.set(project.id, runtime.state === 'running' && outage !== undefined ? { state: 'crashed', ...at(outage) } : runtime);
  }
  return runtimes;
}
