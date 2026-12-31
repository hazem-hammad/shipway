/**
 * Watches the projects that are on this server: tells their people once when the app, a queue worker
 * or the site goes down or keeps restarting, and once when it is back; and keeps a week of what each
 * project used.
 *
 * What counts:
 *  - A process that somebody stopped is not an outage. systemd calls it `inactive`; one that broke is
 *    `failed`, or keeps being started again.
 *  - Nothing is judged while the project is being deployed: its processes restart on purpose then.
 *  - The site is asked over this machine's own HTTPS, not over the internet, so an address whose DNS
 *    points somewhere else says nothing about this server.
 *  - An open outage is a row in `project_alerts`, so restarting Shipway repeats no alert.
 */
import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import { execa } from 'execa';
import * as https from 'node:https';
import * as path from 'node:path';
import type { Config } from '../config.js';
import { deployments, projectAlerts, projectUsage, projects, workers } from '../db/schema.js';
import { projectOptions } from '../lib/projectoptions.js';
import type { SysOps, UnitState } from '../sysops/types.js';
import { unitNames } from '../system/templates.js';
import { mainHost, type ProjectRow } from './addresses.js';
import { sendProjectAlert, type AlertDeps } from './projectalert.js';
import { hasProcess } from '../lib/projecttype.js';
import { isHere } from './runtime.js';
import { workerInstances } from './workers.js';

/** Looks before something that is failing is called down. */
const FAILING_TICKS = 2;
/** This many new starts by systemd within the last `RESTART_WINDOW` looks is a crash loop. */
const RESTARTS = 3;
const RESTART_WINDOW = 5;
/** Looks without a new start before a crash loop is over. */
const QUIET_TICKS = 3;
const SITE_FAILS = 3;
const SITE_PASSES = 2;
const SITE_CONCURRENCY = 5;
const SITE_TIMEOUT_MS = 10_000;

const USAGE_EVERY_TICKS = 5;
const DISK_EVERY_MS = 60 * 60_000;
export const USAGE_KEPT_MS = 7 * 86_400_000;

/** What a site answered: an HTTP status, or why there was no answer. */
export type SiteAnswer = { status: number } | { error: string };

export interface ProjectWatchDeps extends AlertDeps {
  cfg: Config;
  sysops: SysOps;
  intervalMs: number;
  /** Asks this server for a site. `null` where there is no web server to ask (dev mode). */
  checkSite: ((host: string, path: string) => Promise<SiteAnswer>) | null;
  /** Bytes a folder takes, or `null` when it cannot be read. */
  diskUsage: (dir: string) => Promise<number | null>;
  now?: () => number;
}

export interface ProjectWatchHandle {
  stop: () => void;
  tick: () => Promise<void>;
}

type AlertKind = 'down' | 'restarting';
type Verdict = 'ok' | 'stopped' | AlertKind;

interface PartMemory {
  failing: number;
  passing: number;
  /** The last readings of how often systemd started it again. */
  restarts: number[];
}

/** Asks nginx on this machine for `https://<host><path>`, whatever DNS says and whatever its certificate. */
export function checkLocalSite(host: string, path: string): Promise<SiteAnswer> {
  return new Promise((resolve) => {
    const request = https.get(
      { host: '127.0.0.1', port: 443, servername: host, path, headers: { host, 'user-agent': 'Shipway' }, rejectUnauthorized: false, agent: false, timeout: SITE_TIMEOUT_MS },
      (response) => {
        response.destroy();
        resolve({ status: response.statusCode ?? 0 });
      },
    );
    request.on('timeout', () => request.destroy(new Error(`no answer in ${String(SITE_TIMEOUT_MS / 1000)} seconds`)));
    request.on('error', (err) => {
      resolve({ error: err.message });
    });
  });
}

export async function folderBytes(dir: string): Promise<number | null> {
  try {
    // A file it may not read makes `du` fail and still print the rest.
    const { stdout } = await execa('nice', ['-n', '19', 'du', '-sk', dir], { reject: false, timeout: 120_000 });
    const kb = /^(\d+)\s/.exec(stdout)?.[1];
    return kb === undefined ? null : Number(kb) * 1024;
  } catch {
    return null;
  }
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${String(hours)} h ${String(minutes % 60)} min` : `${String(Math.round(hours / 24))} days`;
}

export function partName(part: string): string {
  if (part === 'app') return 'The app';
  if (part === 'site') return 'The site';
  return `The queue worker "${part.slice('worker:'.length)}"`;
}

async function eachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
    }),
  );
}

export function startProjectWatch(deps: ProjectWatchDeps): ProjectWatchHandle {
  const now = deps.now ?? Date.now;
  const memory = new Map<string, PartMemory>();
  const cpuSeen = new Map<string, { nanos: number; at: number }>();
  const disk = new Map<number, { bytes: number | null; at: number }>();
  let ticks = 0;
  let running: Promise<void> | null = null;

  const remember = (key: string): PartMemory => {
    const found = memory.get(key) ?? { failing: 0, passing: 0, restarts: [] };
    memory.set(key, found);
    return found;
  };

  const openAlert = (projectId: number, part: string) =>
    deps.db.select().from(projectAlerts).where(and(eq(projectAlerts.projectId, projectId), eq(projectAlerts.part, part))).get();

  const closeAlert = (id: number): void => {
    deps.db.delete(projectAlerts).where(eq(projectAlerts.id, id)).run();
  };

  /** Turns what was seen into at most one message. `detail` says what was seen, for an outage. */
  async function settle(project: ProjectRow, part: string, verdict: Verdict, detail: string): Promise<void> {
    const open = openAlert(project.id, part);
    const name = partName(part);
    const page = part.startsWith('worker:') ? 'workers' : 'logs';

    if (verdict === 'down' || verdict === 'restarting') {
      if (open) {
        // The same outage, seen another way.
        if (open.kind !== verdict) deps.db.update(projectAlerts).set({ kind: verdict }).where(eq(projectAlerts.id, open.id)).run();
        return;
      }
      // Saved before it is sent: better one alert lost in a crash than one sent every minute.
      deps.db.insert(projectAlerts).values({ projectId: project.id, part, kind: verdict, since: now() }).run();
      await sendProjectAlert(deps, project.id, {
        event: 'project_down',
        title: verdict === 'down' ? `${name} is down` : `${name} keeps restarting`,
        detail,
        page,
        audit: { action: 'project.down', meta: { part, kind: verdict } },
      });
      return;
    }

    if (!open) return;
    closeAlert(open.id);
    if (verdict === 'stopped') return; // somebody stopped it: over, and nothing to celebrate
    const lasted = duration(now() - open.since);
    await sendProjectAlert(deps, project.id, {
      event: 'project_recovered',
      title: `${name} is back`,
      detail: `It was ${open.kind === 'down' ? 'down' : 'restarting'} for ${lasted}.`,
      good: true,
      page,
      audit: { action: 'project.recovered', meta: { part, lasted } },
    });
  }

  /** Judges a part by its units; `null` when it is too early to say. */
  function judgeUnits(key: string, states: readonly UnitState[]): { verdict: Verdict; detail: string } | null {
    const seen = remember(key);
    if (states.every((state) => state.active === 'inactive')) {
      memory.delete(key);
      return { verdict: 'stopped', detail: '' };
    }

    const total = states.reduce((sum, state) => sum + state.restarts, 0);
    // The count starts over when somebody restarts it.
    if (total < (seen.restarts.at(-1) ?? 0)) seen.restarts = [];
    seen.restarts = [...seen.restarts, total].slice(-RESTART_WINDOW - 1);
    const added = total - seen.restarts[0]!;

    const failed = states.some((state) => state.active === 'failed');
    const failing = failed || states.some((state) => state.sub === 'auto-restart');
    seen.failing = failing ? seen.failing + 1 : 0;

    if (failed && seen.failing >= FAILING_TICKS) {
      return { verdict: 'down', detail: 'It failed and systemd stopped trying to start it. Its log says why.' };
    }
    if (added >= RESTARTS) {
      return { verdict: 'restarting', detail: `It stops soon after it starts: it was started again ${String(added)} times in the last few minutes. Its log says why.` };
    }
    if (seen.failing >= FAILING_TICKS) {
      return { verdict: 'restarting', detail: 'It stops soon after it starts, and is started again each time. Its log says why.' };
    }
    const quiet = seen.restarts.slice(-QUIET_TICKS);
    return !failing && quiet.length === QUIET_TICKS && quiet[0] === total ? { verdict: 'ok', detail: '' } : null;
  }

  async function watchSite(project: ProjectRow): Promise<void> {
    const host = mainHost(deps.db, project);
    if (deps.checkSite === null || host === null || projectOptions(project).maintenance) return;
    const answer = await deps.checkSite(host, project.healthCheckPath?.startsWith('/') ? project.healthCheckPath : '/');
    const up = 'status' in answer && answer.status > 0 && answer.status < 500;
    const seen = remember(`${String(project.id)} site`);
    seen.failing = up ? 0 : seen.failing + 1;
    seen.passing = up ? seen.passing + 1 : 0;
    if (seen.failing >= SITE_FAILS) {
      const what = 'status' in answer ? `it answers with an error (${String(answer.status)})` : `it does not answer (${answer.error})`;
      await settle(project, 'site', 'down', `https://${host} is not working: ${what}.`);
    } else if (seen.passing >= SITE_PASSES) {
      await settle(project, 'site', 'ok', '');
    }
  }

  async function sampleUsage(here: readonly ProjectRow[], unitsOf: ReadonlyMap<number, string[]>, states: ReadonlyMap<string, UnitState>): Promise<void> {
    const at = now();
    for (const project of here) {
      let cpuPct: number | null = null;
      let memBytes: number | null = null;
      for (const unit of unitsOf.get(project.id) ?? []) {
        const state = states.get(unit);
        if (state?.active !== 'active') {
          cpuSeen.delete(unit);
          continue;
        }
        if (state.memBytes !== null) memBytes = (memBytes ?? 0) + state.memBytes;
        if (state.cpuNanos === null) continue;
        const before = cpuSeen.get(unit);
        cpuSeen.set(unit, { nanos: state.cpuNanos, at });
        if (!before || at <= before.at) continue;
        // A smaller count is a process started since: all of it is new.
        const used = state.cpuNanos >= before.nanos ? state.cpuNanos - before.nanos : state.cpuNanos;
        cpuPct = (cpuPct ?? 0) + (used / 1e6 / (at - before.at)) * 100;
      }

      const last = disk.get(project.id);
      if (!last || at - last.at >= DISK_EVERY_MS) {
        disk.set(project.id, { bytes: await deps.diskUsage(path.join(deps.cfg.appsDir, project.slug)), at });
      }
      // It may have been deleted while its folder was measured.
      if (!deps.db.select({ id: projects.id }).from(projects).where(eq(projects.id, project.id)).get()) continue;
      deps.db
        .insert(projectUsage)
        .values({ projectId: project.id, at, cpuPct: cpuPct === null ? null : Math.round(cpuPct * 10) / 10, memBytes, diskBytes: disk.get(project.id)?.bytes ?? null })
        .run();
    }
    deps.db.delete(projectUsage).where(lt(projectUsage.at, at - USAGE_KEPT_MS)).run();
  }

  async function pass(): Promise<void> {
    // Not the previews: a pull request that does not run is not an outage.
    const here = deps.db.select().from(projects).where(isNull(projects.previewOf)).all().filter((project) => isHere(deps.cfg, project));
    const workerRows = deps.db.select().from(workers).all();

    /** Which units make up each part of each project. */
    const parts = new Map<number, Map<string, string[]>>();
    for (const project of here) {
      const own = new Map<string, string[]>();
      if (hasProcess(project.type)) own.set('app', [unitNames.app(project.slug)]);
      for (const worker of workerRows.filter((row) => row.projectId === project.id)) {
        own.set(`worker:${worker.name}`, workerInstances(project.slug, worker.name, worker.processes));
      }
      parts.set(project.id, own);
    }

    // An outage of a project or a worker that is no longer here has nobody left to recover for.
    for (const alert of deps.db.select().from(projectAlerts).all()) {
      const own = parts.get(alert.projectId);
      if (!own || (alert.part !== 'site' && !own.has(alert.part))) closeAlert(alert.id);
    }

    const unitsOf = new Map([...parts].map(([id, own]) => [id, [...own.values()].flat()]));
    const states = await deps.sysops.unitStates([...unitsOf.values()].flat());

    const deploying = new Set(
      deps.db.select({ id: deployments.projectId }).from(deployments).where(inArray(deployments.status, ['queued', 'running'])).all().map((row) => row.id),
    );
    const appOff = new Set<number>();
    for (const project of here) {
      if (deploying.has(project.id)) {
        for (const key of [...memory.keys()]) if (key.startsWith(`${String(project.id)} `)) memory.delete(key);
        continue;
      }
      if (!states) continue;
      for (const [part, units] of parts.get(project.id)!) {
        const own = units.map((unit) => states.get(unit)).filter((state) => state !== undefined);
        if (own.length === 0) continue;
        const judged = judgeUnits(`${String(project.id)} ${part}`, own);
        if (part === 'app' && (own[0]!.active !== 'active' || judged?.verdict === 'restarting')) appOff.add(project.id);
        if (judged) await settle(project, part, judged.verdict, judged.detail);
      }
    }

    // A site whose app is off is not a second outage.
    const sites = here.filter((project) => !deploying.has(project.id) && !appOff.has(project.id));
    await eachLimited(sites, SITE_CONCURRENCY, watchSite);

    if (ticks % USAGE_EVERY_TICKS === 0 && states) await sampleUsage(here, unitsOf, states);
    ticks += 1;
  }

  const tick = (): Promise<void> => {
    running ??= pass()
      .catch((err: unknown) => {
        console.error('shipway: watching the projects failed', err);
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  const timer = setInterval(() => void tick(), deps.intervalMs);
  return { tick, stop: () => { clearInterval(timer); } };
}
