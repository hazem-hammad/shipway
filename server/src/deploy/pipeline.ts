/**
 * The deploy pipeline: resolve a commit, export it into a fresh release, wire up shared
 * paths/`.env`, run the project's scripts, atomically activate the release, restart the runtime,
 * health-check it, run the post-deploy script, and prune old releases.
 *
 * `runDeploy` never throws — every failure path (pre-activate, post-activate, cancellation, or a
 * genuinely unexpected error) is caught, logged, persisted to the `deployments` row, and turned
 * into a `'success' | 'failed' | 'canceled'` return value. Each pipeline stage is a small named
 * function below; `runDeploy` and its two phase functions (`runBuildPhase`, `runPostActivate`)
 * just sequence them and decide what happens on failure.
 *
 * Trigger `'rollback'`: the deployment row already has `releasePath` set (picked by the caller) —
 * `resolve`/`export`/`shared`/`env`/`pre_deploy`/`build` are all skipped entirely and the pipeline
 * jumps straight to `activate`, then runs `restart`/`health`/`post_deploy` as normal against that
 * existing release directory.
 */
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { connect } from 'node:net';
import * as path from 'node:path';
import type { Config } from '../config.js';
import type { ShipwayDb } from '../db/index.js';
import { deployments, projects, workers } from '../db/schema.js';
import { getSetting } from '../db/settings.js';
import { AbortedError } from '../lib/aborted-error.js';
import { projectOptions, type ProjectOptions } from '../lib/projectoptions.js';
import { mainHost } from '../services/addresses.js';
import type { SecretBox } from '../lib/secretbox.js';
import type { GitOps } from '../services/git.js';
import { restartRuntime, restartWorkers, writeSharedEnv } from '../services/envapply.js';
import { parseEnvContent, shellQuote, withEnv } from '../lib/shellenv.js';
import { hasProcess, isNode } from '../lib/projecttype.js';
import { VENV_BIN } from './python.js';
import { nodeBinDir, phpBinDir } from '../services/provisioner.js';
import type { SysOps } from '../sysops/types.js';
import { unitNames } from '../system/templates.js';
import type { DeployLogger } from './logger.js';

type DeploymentRow = typeof deployments.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;
type WorkerRow = typeof workers.$inferSelect;

export interface PipelineDeps {
  cfg: Config;
  db: ShipwayDb;
  sysops: SysOps;
  gitOps: GitOps;
  secretBox: SecretBox;
  /** Resolves a project's clone URL: `repoUrl` (Task 8's Git-URL source) verbatim when set, else
   * `repo` (`"owner/name"`) to an authenticated GitHub App clone URL. */
  getCloneUrl: (repo: string, repoUrl: string | null) => Promise<string>;
  runShell: (
    cmd: string,
    opts: { cwd: string; env: Record<string, string>; signal: AbortSignal; onOutput: (s: string) => void },
  ) => Promise<{ exitCode: number }>;
  /** Health-check GET (injectable so tests avoid the network). `signal`, when given, aborts the
   * in-flight request immediately instead of waiting out its own timeout/response. */
  fetchHttp: (url: string, signal?: AbortSignal) => Promise<{ status: number }>;
  notify: (p: {
    project: string;
    status: 'success' | 'failed';
    deploymentId: number;
    message: string;
    /** Set on a post-activate failure whose rollback attempt succeeded (see
     * `handlePostActivateFailure`) — lets the caller (app.ts's notify wiring) emit `deploy_rolled_back`
     * instead of `deploy_failed` on the notification bus. Unset for a plain failure or a pre-activate
     * one, where nothing was ever rolled back. */
    rolledBack?: boolean;
    /** A one-line summary of what the notification did, written into the deploy log by
     * `notifySafe`. `void` is still accepted so a test double can stay a bare stub. */
  }) => Promise<string | void>;
  /** Injectable delay, used between health-check retries. `signal`, when given and aborted,
   * resolves the sleep immediately instead of waiting out the full `ms`. Tests pass an instant
   * stub. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Tries a node-like app's port once: whether it accepts a connection now. Defaults to a real TCP
   * connect that also ends at once if `signal` aborts. */
  probePort?: (port: number, signal: AbortSignal) => Promise<boolean>;
  /** The clock the wait for a release is measured with, in ms. Defaults to `Date.now`; tests move it
   * with their `sleep` stub, so no test waits for real. */
  now?: () => number;
}

/** Thrown by a script stage (`pre_deploy`/`install`/`build`/`post_deploy`) on a non-zero exit. */
class StageError extends Error {
  constructor(
    public readonly stage: string,
    message: string,
  ) {
    super(message);
    this.name = 'StageError';
  }
}

/** Thrown internally when the health check exhausts its retries. */
class HealthCheckFailedError extends Error {
  constructor() {
    super('health check failed');
    this.name = 'HealthCheckFailedError';
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new AbortedError('deploy canceled');
  }
}

/**
 * Writes a `==> cancel requested` section (plus a one-line note) to the live log the instant
 * `signal` aborts — independent of when the pipeline itself next reaches a `checkAborted()` or an
 * abort-aware await, so a canceled deploy's log shows *something* immediately rather than going
 * quiet until whatever step is in flight unwinds. A no-op subscription if the signal never aborts.
 */
function watchForCancelRequest(signal: AbortSignal, logger: DeployLogger): void {
  const announce = (): void => {
    try {
      logger.section('cancel requested');
      logger.line('stopping after the current step');
    } catch {
      // The run may have already settled (and closed the logger's file) in the narrow race where
      // `abort()` fires right as it does — nothing left to announce to.
    }
  };
  if (signal.aborted) {
    announce();
    return;
  }
  signal.addEventListener('abort', announce, { once: true });
}

// ---------------------------------------------------------------------------
// db helpers
// ---------------------------------------------------------------------------

function getDeploymentOrThrow(db: ShipwayDb, id: number): DeploymentRow {
  const row = db.select().from(deployments).where(eq(deployments.id, id)).get();
  if (!row) {
    throw new Error(`deployment ${String(id)} not found`);
  }
  return row;
}

function getProjectOrThrow(db: ShipwayDb, id: number): ProjectRow {
  const row = db.select().from(projects).where(eq(projects.id, id)).get();
  if (!row) {
    throw new Error(`project ${String(id)} not found`);
  }
  return row;
}

function patchDeployment(db: ShipwayDb, id: number, patch: Partial<DeploymentRow>): void {
  db.update(deployments).set(patch).where(eq(deployments.id, id)).run();
}

// ---------------------------------------------------------------------------
// small pure/fs helpers
// ---------------------------------------------------------------------------

/** `YYYYMMDD_HHMMSS`, UTC, of `now` — lexicographically sortable in release/creation order. */
function releaseTimestamp(now: Date): string {
  const iso = now.toISOString(); // e.g. 2026-08-23T14:05:09.123Z
  const date = iso.slice(0, 10).replace(/-/g, '');
  const time = iso.slice(11, 19).replace(/:/g, '');
  return `${date}_${time}`;
}

/**
 * (Re)creates the symlink `<linkPath>` -> `target`, removing anything already at `linkPath` first
 * (dir or file) and creating `linkPath`'s parent directory if needed.
 */
function replaceSymlink(linkPath: string, target: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.rmSync(linkPath, { recursive: true, force: true });
  fs.symlinkSync(target, linkPath);
}

/** Symlinks each `sharedPaths` entry from `<projectDir>/shared/<entry>` into `releaseDir/<entry>`. */
function linkSharedPaths(projectDir: string, project: ProjectRow, releaseDir: string): void {
  const sharedDir = path.join(projectDir, 'shared');
  const liveDir = path.join(projectDir, 'current');
  for (const entry of project.sharedPaths) {
    const target = path.join(sharedDir, entry);
    fs.mkdirSync(target, { recursive: true }); // mkdir -p, no-op if it already exists

    // Seed the shared directory from whatever the repo actually committed at this path, before the
    // symlink below discards it. Without this, sharing `storage` on a Laravel project throws away
    // the tracked `storage/framework/{cache,sessions,views}/.gitignore` placeholders that create
    // those directories, and `artisan package:discover` — run by composer's post-autoload-dump —
    // dies with "Please provide a valid cache path." before the deploy can finish.
    //
    // `force: false` makes this strictly additive: anything already in shared (the real uploads,
    // logs, and other data that shared paths exist to preserve) is never overwritten, so this is
    // safe on every deploy and not just the first one — a subdirectory added to the repo later gets
    // created too.
    const releasePath = path.join(releaseDir, entry);
    if (fs.existsSync(releasePath) && fs.lstatSync(releasePath).isDirectory()) {
      fs.cpSync(releasePath, target, { recursive: true, force: false, errorOnExist: false });
    }

    // A real directory here in the live release (rather than our symlink) means this path has only
    // just been made shared: whatever the app has written there so far exists nowhere else, and
    // would vanish with this deploy — the very loss sharing the path is meant to stop.
    const livePath = path.join(liveDir, entry);
    if (fs.lstatSync(livePath, { throwIfNoEntry: false })?.isDirectory()) {
      fs.cpSync(livePath, target, { recursive: true, force: false, errorOnExist: false });
    }

    replaceSymlink(releasePath, target);
  }
}

/**
 * Writes `shared/.env` (decrypted user env + managed block) and symlinks it into the release.
 *
 * The write itself is `services/envapply.ts`'s, shared with the Environment tab's save — and this
 * symlink is precisely what lets a later env change reach an already-live release without building
 * a new one. It is (re)created on every deploy because a fresh release directory has no `.env` yet.
 */
function writeReleaseEnv(deps: PipelineDeps, project: ProjectRow, _projectDir: string, releaseDir: string): void {
  const envPath = writeSharedEnv(deps, project);
  replaceSymlink(path.join(releaseDir, '.env'), envPath);
}

/**
 * Builds the environment for `runShell`: `process.env` (minus `NODE_ENV`, see below), with `PATH`
 * prefixed by the project's node bin dir for node-like projects or its php version's shim dir for
 * php projects (see `services/provisioner.ts`'s `nodeBinDir`/`phpBinDir`), then every `KEY=value`
 * pair parsed from the release's final `.env` content, then (node-like only) `PORT` set from the
 * project's assigned port.
 */
function buildShellEnv(cfg: Config, project: ProjectRow, envFileContent: string, releaseDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  // Shipway's own systemd unit sets `NODE_ENV=production` (it is a production node service), and
  // every deploy script would otherwise inherit it from this process — a detail of how the
  // dashboard happens to be run, silently reshaping how the user's app builds. It is not harmless:
  // under `NODE_ENV=production` npm omits `devDependencies`, and a Next.js app keeps its entire
  // build toolchain there (typescript, the postcss/tailwind plugins), so the install "succeeds" and
  // the build then fails on a module the repo clearly declares. The project's own `.env` is applied
  // below and can still set `NODE_ENV` deliberately.
  delete env.NODE_ENV;

  if (project.type === 'python') {
    // The release being built, not the live one. It is empty until the install command fills it.
    const prefix = path.join(releaseDir, VENV_BIN);
    env.PATH = env.PATH ? `${prefix}:${env.PATH}` : prefix;
  } else if (isNode(project.type)) {
    const prefix = nodeBinDir(cfg, project.nodeVersion ?? '22');
    env.PATH = env.PATH ? `${prefix}:${env.PATH}` : prefix;
  } else if (project.type === 'php' && project.phpVersion) {
    const prefix = phpBinDir(project.phpVersion);
    env.PATH = env.PATH ? `${prefix}:${env.PATH}` : prefix;
  }

  for (const [key, value] of Object.entries(parseEnvContent(envFileContent))) {
    env[key] = value;
  }

  if (hasProcess(project.type) && project.port !== null) {
    env.PORT = String(project.port);
  }

  return env;
}

/** Reads `releaseDir/.env` (following the symlink `writeReleaseEnv` set up) or `''` if absent. */
function readReleaseEnvContent(releaseDir: string): string {
  const envPath = path.join(releaseDir, '.env');
  if (!fs.existsSync(envPath)) {
    return '';
  }
  return fs.readFileSync(envPath, 'utf8');
}

function buildShellEnvFromRelease(cfg: Config, project: ProjectRow, releaseDir: string): Record<string, string> {
  return buildShellEnv(cfg, project, readReleaseEnvContent(releaseDir), releaseDir);
}

/**
 * Runs a preview's script where it can reach nothing but its own release: a pull request's code was
 * not merged by anybody yet, and `runShell` runs beside every other project's settings. It gets the
 * preview's own settings, and nothing of this process's environment.
 */
async function runClosedOff(
  deps: PipelineDeps,
  project: ProjectRow,
  script: string,
  releaseDir: string,
  signal: AbortSignal,
  onLine: (line: string) => void,
): Promise<{ exitCode: number }> {
  const env = parseEnvContent(readReleaseEnvContent(releaseDir));
  if (project.port !== null) env.PORT = String(project.port);
  let rest = '';
  const result = await deps.sysops.projectRun(
    {
      slug: project.slug,
      runtime: project.nodeVersion ? `node:${project.nodeVersion}` : 'none',
      id: `build${randomBytes(4).toString('hex')}`,
      release: `releases/${path.basename(releaseDir)}`,
      sharedWritable: false,
      command: withEnv(script, env),
      appDir: path.join(deps.cfg.appsDir, project.slug),
    },
    {
      signal,
      onOutput: (text) => {
        const lines = (rest + text).split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) onLine(line);
      },
    },
  );
  if (rest !== '') onLine(rest);
  return result;
}

/** A link in a preview's release that leads out of it, or `null`. nginx would follow it. */
export function linkLeavingRelease(releaseDir: string): string | null {
  const root = fs.realpathSync(releaseDir);
  const inside = (target: string): boolean => target === root || target.startsWith(root + path.sep);
  const folders = [root];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) folders.push(full);
      if (!entry.isSymbolicLink() || full === path.join(root, '.env')) continue;
      let target: string;
      try {
        target = fs.realpathSync(full);
      } catch {
        target = path.resolve(folder, fs.readlinkSync(full)); // leads nowhere yet
      }
      if (!inside(target)) return path.relative(root, full);
    }
  }
  return null;
}

/** Runs `script` (a no-op if empty/null) via `deps.runShell`; throws `StageError(stage, ...)` on a non-zero exit. */
async function runScript(
  deps: PipelineDeps,
  project: ProjectRow,
  stage: string,
  script: string | null,
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal,
  logger: DeployLogger,
): Promise<void> {
  if (!script) {
    return;
  }
  const onOutput = (line: string): void => { logger.line(line); };
  const { exitCode } =
    project.previewOf === null
      ? await deps.runShell(script, { cwd, env, signal, onOutput })
      : await runClosedOff(deps, project, script, cwd, signal, onOutput);
  if (exitCode !== 0) {
    throw new StageError(stage, `${stage} script exited with code ${String(exitCode)}`);
  }
}

/**
 * The user php-fpm runs as. Every PHP project on the host is served by the distribution's own
 * `php<version>-fpm` pool (`system/templates.ts` points each vhost at `/run/php/php<v>-fpm.sock`),
 * which on Debian/Ubuntu — the only platform install.sh targets — runs as `www-data`.
 */
const WEB_USER = 'www-data';

/**
 * The user everything Shipway runs runs as: the deploy itself, and — via the `User=deployer` in
 * every unit `system/templates.ts` renders — each app process and each queue worker. So for a PHP
 * project it is the *second* user writing into `shared/`, alongside php-fpm's `www-data`: an
 * `artisan queue:work` worker appends to the same `storage/logs/laravel.log` a web request does.
 */
const DEPLOY_USER = 'deployer';

/** Laravel compiles its package/service manifests here, and writes them at runtime if a deploy
 * didn't. Relative to the release, not shared: it is per-release build output. */
const PHP_RUNTIME_WRITE_PATHS = ['bootstrap/cache'];

/**
 * Gives both users that write into a PHP app at runtime — php-fpm's `www-data` and Shipway's own
 * `deployer` — write access to the paths it writes to while it is *running*.
 *
 * The deploy runs as `deployer` and everything it creates is `deployer:deployer` 0755, but the
 * requests that follow are served as `www-data` — so without the `www-data` half a Laravel app
 * comes up and dies on its first page render with "Failed to open stream: Permission denied"
 * trying to compile a Blade view. The build itself never hits this, which is what makes the
 * failure so easy to ship: a fully green deploy, and a 500 on the first request.
 *
 * The `deployer` half is the mirror image, and it is not redundant even though `deployer` owns
 * these directories: a file php-fpm creates inside them at runtime is owned `www-data:www-data`
 * with php-fpm's 022 umask, i.e. group- and other-readable but writable by nobody else. Directory
 * ownership grants nothing over a file inside it. So `storage/logs/laravel.log`, first written by
 * a web request, is a file the project's own queue workers (`User=deployer`) then cannot append
 * to: `artisan queue:work` dies on its first log line, restarts, and dies again.
 *
 * POSIX ACLs rather than `chown`/`chgrp`: the `default:` entries make everything *later* created
 * inside these directories carry the same access, so a file written by `www-data` at runtime and a
 * file written by `deployer` on the next deploy are both readable and writable by the other. Group
 * ownership alone can't express that — a file's group is inherited, but its group-write bit is
 * whatever the creating process's umask says, and php-fpm's is 022. `deployer` owns these paths, so
 * no privilege is needed to set this; `X` (capital) grants directory traversal without marking
 * every plain file executable.
 *
 * The one thing this cannot repair by itself is a file that already exists, is owned by `www-data`,
 * and lacks the entries: changing an ACL takes ownership, not write access, so `setfacl` reports
 * "Operation not permitted" for it and the warning below fires. That is a host provisioned before
 * this grant existed; `setup/repair-app-acls.sh` repairs those once, as root. Files created *after* the
 * default entries are in place inherit them, and `setfacl` skips a file whose ACL already says
 * what it is being asked to say — so the recursive pass here stays quiet once a tree is healthy.
 *
 * Failure is logged, not fatal: a PHP project that never writes anything at runtime deploys fine
 * without this, and refusing to release working code over it would be the wrong trade. The log line
 * is what points at this when an app does need it.
 */
async function grantRuntimeWriteAccess(
  deps: PipelineDeps,
  project: ProjectRow,
  projectDir: string,
  releaseDir: string,
  env: Record<string, string>,
  signal: AbortSignal,
  logger: DeployLogger,
): Promise<void> {
  // node/nextjs run as `deployer` under their own systemd unit, and a static site is only ever read
  // by nginx — php is the one runtime whose writes happen as another user.
  if (project.type !== 'php') {
    return;
  }

  // Shared paths are exactly the directories that exist to hold data written after the deploy
  // (`storage`, `uploads`), so all of them get this — not just Laravel's.
  const targets = [
    ...project.sharedPaths.map((entry) => path.join(projectDir, 'shared', entry)),
    ...PHP_RUNTIME_WRITE_PATHS.map((entry) => path.join(releaseDir, entry)),
  ].filter((target) => fs.existsSync(target));

  if (targets.length === 0) {
    return;
  }

  const users = [WEB_USER, DEPLOY_USER];
  const entries = users.map((user) => `-m u:${user}:rwX -m d:u:${user}:rwX`).join(' ');
  const quoted = targets.map(shellQuote).join(' ');
  const { exitCode } = await deps.runShell(
    `setfacl -R ${entries} -- ${quoted}`,
    { cwd: releaseDir, env, signal, onOutput: (line) => { logger.line(line); } },
  );

  if (exitCode !== 0) {
    logger.line(
      `WARNING: could not grant ${users.join(' and ')} write access to ${targets.join(', ')} (setfacl exited ${String(exitCode)}). ` +
        'A PHP app that writes at runtime (Laravel\'s storage/, for one) will fail with "Permission denied" on its first request, ' +
        'and its queue workers will fail on their first log line.',
    );
    return;
  }

  logger.line(`granted ${users.join(' and ')} write access to ${targets.join(', ')}`);
}

/**
 * Atomically points `<projectDir>/current` at `releaseDir` (`ln -sfn` + `mv -T` via a temp symlink
 * + rename). Returns the path `current` pointed at before the switch, or `null` if it didn't exist.
 */
function activateRelease(projectDir: string, releaseDir: string): string | null {
  const currentPath = path.join(projectDir, 'current');
  const tmpPath = path.join(projectDir, 'current.tmp');

  let previous: string | null;
  try {
    previous = fs.readlinkSync(currentPath);
  } catch {
    previous = null;
  }

  fs.rmSync(tmpPath, { force: true });
  fs.symlinkSync(releaseDir, tmpPath);
  fs.renameSync(tmpPath, currentPath);

  return previous;
}

function getProjectWorkers(db: ShipwayDb, projectId: number): WorkerRow[] {
  return db.select().from(workers).where(eq(workers.projectId, projectId)).all();
}

/** Whether an answer means the site is up. php and static sites are checked through nginx, where a
 * password or an IP list of the project's own turns this server away too. */
function isHealthyStatus(status: number, project: ProjectRow, options: ProjectOptions): boolean {
  if (status >= 200 && status < 400) return true;
  if (hasProcess(project.type)) return false;
  return (status === 401 && project.authEnabled) || (status === 403 && options.allowedIps.length > 0);
}

/** How many journal lines to copy into the deploy log when a post-activate stage fails. Enough to
 * cover a crash-looping unit's last few boot attempts (a Nest/Next stack trace plus systemd's
 * `Main process exited` lines run ~15 lines per attempt) without burying the deploy log. */
const FAILURE_JOURNAL_LINES = 60;

/** How often an app's port is tried. Short, so a normal deploy goes on as soon as the app is up. */
const PORT_INTERVAL_MS = 500;
/** How long one connection to the port may take. */
const PORT_CONNECT_TIMEOUT_MS = 5000;
/** How long one request to a node-like app's health check path may take. An app that is still busy
 * starting can accept a connection and not answer it, which must not use up the whole wait. */
const HEALTH_REQUEST_TIMEOUT_MS = 30_000;
/** How often systemd is asked whether the app keeps crashing. */
const CRASH_CHECK_INTERVAL_MS = 3000;
/** How many times systemd may start the app again during the wait before the release is given up. A
 * unit rests 3s (`RestartSec`) before each start, so this is never sooner than 15s: an app that exits
 * a few times until its database answers still gets its chance. */
const CRASH_RESTARTS = 5;

function defaultProbePort(port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const socket = connect({ port, host: '127.0.0.1' });
    const finish = (open: boolean): void => {
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(open);
    };
    const onAbort = (): void => {
      finish(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(PORT_CONNECT_TIMEOUT_MS, onAbort);
    socket.once('connect', () => {
      finish(true);
    });
    socket.on('error', onAbort);
  });
}

/** Says why waiting longer for the app is useless, or `null` while there is still hope. */
function watchForCrash(deps: PipelineDeps, project: ProjectRow, now: () => number): () => Promise<string | null> {
  const unit = unitNames.app(project.slug);
  let nextCheck = 0;
  let restartsBefore: number | null = null;
  return async () => {
    if (now() < nextCheck) return null;
    nextCheck = now() + CRASH_CHECK_INTERVAL_MS;
    const health = await deps.sysops.unitHealth(unit);
    if (!health) return null;
    if (health.failed) return 'the app stopped and systemd gave up starting it';
    restartsBefore ??= health.restarts;
    const restarts = health.restarts - restartsBefore;
    return restarts >= CRASH_RESTARTS ? `the app keeps crashing: it was started again ${String(restarts)} times` : null;
  };
}

/**
 * Whether the release that was just activated came up. Any 2xx/3xx answer is healthy (see
 * `isHealthyStatus` for the others).
 *
 * node-like: tries until the app is up or the project's "Time to start" (`startTimeoutSec`, 180s by
 * default) runs out. With a `healthCheckPath` it asks `http://127.0.0.1:<port><path>` every
 * `healthIntervalSec`, and `healthTries` is the least number of tries: a project that asked for more
 * tries than fit in its time to start still gets them all. Without a path it tries the port. Either
 * way the wait ends as soon as the app is up, and ends early when the app keeps crashing.
 *
 * php/static: nothing has to start, so `https://<main address><path>` is asked `healthTries` times,
 * `healthIntervalSec` apart. Without a path there is nothing to check.
 *
 * `signal` ends all of it at once: the request, the connection and the pause between tries. That
 * throws `AbortedError` right where it is noticed instead of returning `false`, which is kept for a
 * genuine health failure, so the caller can classify by error type instead of re-checking the
 * ambient flag later, once other unrelated stages may have run too.
 */
async function runHealthCheck(deps: PipelineDeps, project: ProjectRow, signal: AbortSignal, logger: DeployLogger): Promise<boolean> {
  const options = projectOptions(project);
  const nodeLike = hasProcess(project.type);
  const { port, healthCheckPath } = project;
  if (healthCheckPath && options.maintenance && !nodeLike) {
    logger.line('skipped: the maintenance page is on, so the site cannot be checked from outside');
    return true;
  }
  if (nodeLike ? port === null : !healthCheckPath) {
    return !nodeLike;
  }

  let probe: () => Promise<boolean>;
  if (healthCheckPath) {
    const url = nodeLike
      ? `http://127.0.0.1:${String(port)}${healthCheckPath}`
      : `https://${mainHost(deps.db, project) ?? ''}${healthCheckPath}`;
    probe = async () => {
      try {
        const requestSignal = nodeLike ? AbortSignal.any([signal, AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS)]) : signal;
        const res = await deps.fetchHttp(url, requestSignal);
        return isHealthyStatus(res.status, project, options);
      } catch {
        return false; // network error, or the request took too long or was canceled
      }
    };
  } else {
    probe = () => (deps.probePort ?? defaultProbePort)(port as number, signal);
  }

  const now = deps.now ?? Date.now;
  const intervalMs = healthCheckPath ? options.healthIntervalSec * 1000 : PORT_INTERVAL_MS;
  const minTries = healthCheckPath ? options.healthTries : 1;
  const deadline = now() + (nodeLike ? options.startTimeoutSec * 1000 : 0);
  const crashReason = nodeLike ? watchForCrash(deps, project, now) : null;
  if (nodeLike) {
    logger.line(`waiting up to ${String(options.startTimeoutSec)}s for ${healthCheckPath ?? `port ${String(port)}`}`);
  }

  for (let tries = 1; ; tries++) {
    if (signal.aborted) {
      throw new AbortedError('health check canceled');
    }
    if (await probe()) {
      return true;
    }
    if (signal.aborted) {
      throw new AbortedError('health check canceled');
    }
    const reason = await crashReason?.();
    if (reason) {
      logger.line(reason);
      return false;
    }
    const left = deadline - now();
    if (tries >= minTries && left <= 0) {
      return false;
    }
    // The last pause is cut short, so the last try is made when the time runs out and not before.
    await deps.sleep(tries >= minTries ? Math.min(intervalMs, left) : intervalMs, signal);
  }
}

/**
 * Copies the tail of the project's app-unit journal into the deploy log, so the reason a release
 * failed to come up is visible in the deployment view instead of only via `journalctl` on the host.
 *
 * Why this exists: the health check can only report *that* the port never opened. When the cause is
 * the app exiting on boot — a missing env var, a bad migration, a port clash — systemd's restart
 * loop swallows the stack trace into the journal and the deploy log showed a bare
 * `ERROR: health check failed`, which is not enough to act on.
 *
 * Only node-like projects have a `shipway-app-<slug>.service` unit (see `provisioner.writeAppUnit`),
 * so php/static projects are skipped. Never throws: this runs on a path that is *already* failing,
 * and losing the diagnostics must not also cost the rollback below it.
 */
async function logFailureJournal(deps: PipelineDeps, logger: DeployLogger, project: ProjectRow): Promise<void> {
  if (!hasProcess(project.type)) {
    return;
  }

  try {
    const unit = unitNames.app(project.slug);
    const tail = await deps.sysops.journalTail(unit, FAILURE_JOURNAL_LINES);
    const lines = tail.split('\n').filter((l) => l.trim() !== '');
    if (lines.length === 0) {
      return;
    }
    logger.section(`journal (${unit}, last ${String(lines.length)} lines)`);
    for (const line of lines) {
      logger.line(line);
    }
  } catch (err) {
    logger.line(`could not read unit journal: ${errMessage(err)}`);
  }
}

/** Keeps the `count` newest release directories, deleting the rest — never the one `current` points at. */
function pruneReleases(projectDir: string, count: number): void {
  const releasesDir = path.join(projectDir, 'releases');
  if (!fs.existsSync(releasesDir)) {
    return;
  }

  let currentTarget: string | null;
  try {
    currentTarget = fs.readlinkSync(path.join(projectDir, 'current'));
  } catch {
    currentTarget = null;
  }
  const currentResolved = currentTarget ? path.resolve(currentTarget) : null;

  const names = fs.readdirSync(releasesDir).sort().reverse(); // timestamp names sort chronologically
  const keep = new Set(names.slice(0, count));

  for (const name of names) {
    if (keep.has(name)) {
      continue;
    }
    const full = path.join(releasesDir, name);
    if (currentResolved !== null && path.resolve(full) === currentResolved) {
      continue;
    }
    fs.rmSync(full, { recursive: true, force: true });
  }
}

/**
 * Runs the notify hook and records what it did in the deploy log — including on success.
 *
 * Logging only failures (the previous behavior) made "did this deploy email anyone?" unanswerable
 * after the fact: a deploy that notified nobody and a deploy that emailed the whole team produced
 * byte-identical logs. Every deploy now ends with one line saying which it was, so the next question
 * about a missing notification is answered by reading the log instead of re-deriving it from the
 * database and the source.
 */
async function notifySafe(
  deps: PipelineDeps,
  logger: DeployLogger,
  payload: { project: string; status: 'success' | 'failed'; deploymentId: number; message: string; rolledBack?: boolean },
): Promise<void> {
  try {
    const summary = await deps.notify(payload);
    if (typeof summary === 'string' && summary !== '') {
      logger.line(summary);
    }
  } catch (err) {
    logger.line(`notify failed: ${errMessage(err)}`);
  }
}

// ---------------------------------------------------------------------------
// phases
// ---------------------------------------------------------------------------

/**
 * `resolve` -> `export` -> `shared` -> `env` -> `pre_deploy` -> `build` (install + build) ->
 * `permissions`. On any failure (including cancellation), deletes the release directory if one was
 * created, then rethrows for the caller to classify (failed vs. canceled).
 */
async function runBuildPhase(
  deps: PipelineDeps,
  logger: DeployLogger,
  signal: AbortSignal,
  project: ProjectRow,
  projectDir: string,
  deploymentId: number,
): Promise<{ releaseDir: string; commitMessage: string }> {
  let releaseDir: string | null = null;

  try {
    logger.section('resolve');
    checkAborted(signal);
    const url = await deps.getCloneUrl(project.repo, project.repoUrl);
    const { sha, message } = await deps.gitOps.fetchBranchTip(projectDir, url, project.branch, signal);
    patchDeployment(deps.db, deploymentId, { commitSha: sha, commitMessage: message });

    logger.section('export');
    checkAborted(signal);
    releaseDir = path.join(projectDir, 'releases', releaseTimestamp(new Date()));
    const { rootDir } = projectOptions(project);
    if (rootDir) {
      logger.line(`using the folder ${rootDir} of the repository`);
      await deps.gitOps.exportRelease(projectDir, sha, releaseDir, signal, rootDir);
    } else {
      await deps.gitOps.exportRelease(projectDir, sha, releaseDir, signal);
    }
    patchDeployment(deps.db, deploymentId, { releasePath: releaseDir });

    logger.section('shared');
    checkAborted(signal);
    linkSharedPaths(projectDir, project, releaseDir);

    logger.section('env');
    checkAborted(signal);
    writeReleaseEnv(deps, project, projectDir, releaseDir);

    const shellEnv = buildShellEnvFromRelease(deps.cfg, project, releaseDir);

    logger.section('pre_deploy');
    checkAborted(signal);
    await runScript(deps, project, 'pre_deploy', project.preDeployScript, releaseDir, shellEnv, signal, logger);

    logger.section('build');
    checkAborted(signal);
    await runScript(deps, project, 'install', project.installCmd, releaseDir, shellEnv, signal, logger);
    await runScript(deps, project, 'build', project.buildCmd, releaseDir, shellEnv, signal, logger);

    if (project.previewOf !== null) {
      const link = linkLeavingRelease(releaseDir);
      if (link !== null) throw new StageError('build', `the link ${link} leads out of the release, which a preview may not have`);
    }

    // After the build, so it covers everything the build just wrote, and before activate, so the
    // first request to reach the new release already has somewhere to write.
    logger.section('permissions');
    checkAborted(signal);
    await grantRuntimeWriteAccess(deps, project, projectDir, releaseDir, shellEnv, signal, logger);

    return { releaseDir, commitMessage: message };
  } catch (err) {
    if (releaseDir) {
      fs.rmSync(releaseDir, { recursive: true, force: true });
    }
    throw err;
  }
}

/** Pre-activate failure/cancellation: status `canceled` if aborted, else `failed`; notify (unless canceled); close the logger. */
async function handlePreActivateFailure(
  deps: PipelineDeps,
  logger: DeployLogger,
  signal: AbortSignal,
  project: ProjectRow,
  deploymentId: number,
  err: unknown,
): Promise<'failed' | 'canceled'> {
  const message = errMessage(err);
  logger.line(`ERROR: ${message}`);
  const finishedAt = Date.now();

  if (signal.aborted) {
    patchDeployment(deps.db, deploymentId, { status: 'canceled', finishedAt });
    logger.close();
    return 'canceled';
  }

  patchDeployment(deps.db, deploymentId, { status: 'failed', finishedAt });
  await notifySafe(deps, logger, { project: project.slug, status: 'failed', deploymentId, message });
  logger.close();
  return 'failed';
}

/**
 * Any failure from `activate` onward through the health check (thrown error, or the health check
 * itself failing): attempts to roll the `current` symlink back to `previousReleasePath` (if any)
 * and restart the runtime — code may already be live, so this rollback attempt happens regardless
 * of *why* the stage stopped, and deliberately WITHOUT `signal` (an already-aborted `cancelSignal`
 * would immediately kill this restart too — the rollback must complete even during a cancel). The
 * reported status reflects `canceled`'s caller-supplied value, which by the time this is called has
 * already been determined by error TYPE (`err instanceof AbortedError`, not the ambient
 * `signal.aborted` flag — see `runPostActivate`'s catch) so a genuine restart/health failure that
 * merely coincides with a cancel click is never mislabeled as a calm cancellation. `canceled: true`
 * skips notify entirely (same as every other cancellation path); `false` notifies same as any other
 * failure, with `rolledBack` reflecting whether the rollback below actually succeeded.
 */
async function handlePostActivateFailure(
  deps: PipelineDeps,
  logger: DeployLogger,
  project: ProjectRow,
  projectDir: string,
  deploymentId: number,
  previousReleasePath: string | null,
  err: unknown,
  canceled = false,
): Promise<'failed' | 'canceled'> {
  const message = errMessage(err);
  logger.line(`ERROR: ${message}`);

  // Before the rollback below, which restarts the unit and pushes the failing release's own boot
  // output out of the tail — the journal here must still be the one that just failed.
  if (!canceled) {
    await logFailureJournal(deps, logger, project);
  }

  let rolledBack = false;
  if (previousReleasePath) {
    try {
      logger.section('rollback');
      activateRelease(projectDir, previousReleasePath);
      await restartRuntime(deps, project); // no `signal` — see doc comment above
      logger.line('rolled back to previous release');
      rolledBack = true;
    } catch (rollbackErr) {
      logger.line(`rollback failed: ${errMessage(rollbackErr)}`);
    }
  }

  const finishedAt = Date.now();
  if (canceled) {
    patchDeployment(deps.db, deploymentId, { status: 'canceled', finishedAt });
    logger.close();
    return 'canceled';
  }

  patchDeployment(deps.db, deploymentId, { status: 'failed', finishedAt });
  await notifySafe(deps, logger, { project: project.slug, status: 'failed', deploymentId, message, rolledBack: rolledBack || undefined });
  logger.close();
  return 'failed';
}

/**
 * `activate` -> `restart` -> `health` (failure here rolls back and returns early) -> `post_deploy`
 * (failure here does NOT roll back) -> `prune` -> persist final status + notify.
 */
async function runPostActivate(
  deps: PipelineDeps,
  logger: DeployLogger,
  signal: AbortSignal,
  project: ProjectRow,
  projectDir: string,
  releaseDir: string,
  deploymentId: number,
  commitMessage: string | null,
): Promise<'success' | 'failed' | 'canceled'> {
  let previousReleasePath: string | null = null;

  try {
    logger.section('activate');
    checkAborted(signal);
    previousReleasePath = activateRelease(projectDir, releaseDir);

    logger.section('restart');
    checkAborted(signal);
    await restartRuntime(deps, project, signal);

    const workerRows = getProjectWorkers(deps.db, project.id);
    if (workerRows.length > 0) {
      logger.section('workers');
      checkAborted(signal);
      await restartWorkers(deps, project, workerRows, signal);
    }

    logger.section('health');
    checkAborted(signal);
    const healthy = await runHealthCheck(deps, project, signal, logger);
    if (!healthy) {
      throw new HealthCheckFailedError();
    }
  } catch (err) {
    // Classify by the error's CAUSE, not by whether `signal` merely happens to be aborted at catch
    // time: `checkAborted`'s stage-boundary throws, and an abort-attributed `restartRuntime`/
    // `restartWorkers`/health-check failure (see their doc comments), are `AbortedError` — reported
    // `canceled`. Anything else (a genuine restart/health failure, independent of cancellation, that
    // simply happens to coincide with a cancel click) stays `failed` even though `signal.aborted` is
    // also `true` in that case — a real post-activate infrastructure failure must never be silently
    // relabeled as a calm cancellation. See `handlePostActivateFailure` for why the rollback attempt
    // still runs regardless (previousReleasePath is `null`, a no-op, if `activate` never ran).
    return await handlePostActivateFailure(deps, logger, project, projectDir, deploymentId, previousReleasePath, err, err instanceof AbortedError);
  }

  let result: 'success' | 'failed' = 'success';
  let failureMessage = '';
  try {
    logger.section('post_deploy');
    const shellEnv = buildShellEnvFromRelease(deps.cfg, project, releaseDir);
    await runScript(deps, project, 'post_deploy', project.postDeployScript, releaseDir, shellEnv, signal, logger);
  } catch (err) {
    result = 'failed';
    failureMessage = errMessage(err);
    logger.line(`post_deploy failed (code stays live, not rolled back): ${failureMessage}`);
  }

  logger.section('prune');
  pruneReleases(projectDir, projectOptions(project).releasesToKeep);

  const finishedAt = Date.now();
  patchDeployment(deps.db, deploymentId, { status: result, finishedAt });
  const message = result === 'success' ? (commitMessage ?? '') : failureMessage;
  await notifySafe(deps, logger, { project: project.slug, status: result, deploymentId, message });
  logger.close();
  return result;
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

async function runDeployInner(
  deps: PipelineDeps,
  deploymentId: number,
  logger: DeployLogger,
  signal: AbortSignal,
): Promise<'success' | 'failed' | 'canceled'> {
  const deploymentRow = getDeploymentOrThrow(deps.db, deploymentId);
  const project = getProjectOrThrow(deps.db, deploymentRow.projectId);
  const projectDir = path.join(deps.cfg.appsDir, project.slug);

  patchDeployment(deps.db, deploymentId, { status: 'running', startedAt: Date.now() });

  let releaseDir: string;
  let commitMessage: string | null;

  if (deploymentRow.trigger === 'rollback') {
    if (!deploymentRow.releasePath) {
      return await handlePreActivateFailure(
        deps,
        logger,
        signal,
        project,
        deploymentId,
        new Error(`rollback deployment ${String(deploymentId)} has no releasePath`),
      );
    }
    // The release a rollback targets may have since been pruned (prune only keeps the newest few,
    // but a deployment row's releasePath is never updated when its release is deleted). Activating
    // a dangling symlink would leave the site broken while still reporting success (health checks
    // for php/static without a healthCheckPath pass unconditionally) — so this must be caught here,
    // before activate, not discovered later.
    if (!fs.existsSync(deploymentRow.releasePath)) {
      return await handlePreActivateFailure(
        deps,
        logger,
        signal,
        project,
        deploymentId,
        new Error(`release no longer on disk — it was pruned: ${deploymentRow.releasePath}`),
      );
    }
    releaseDir = deploymentRow.releasePath;
    commitMessage = deploymentRow.commitMessage;
  } else {
    try {
      const built = await runBuildPhase(deps, logger, signal, project, projectDir, deploymentId);
      releaseDir = built.releaseDir;
      commitMessage = built.commitMessage;
    } catch (err) {
      return await handlePreActivateFailure(deps, logger, signal, project, deploymentId, err);
    }
  }

  return await runPostActivate(deps, logger, signal, project, projectDir, releaseDir, deploymentId, commitMessage);
}

/**
 * Runs one full deploy job for `deploymentId`: loads the deployment + project, sets it `running`,
 * runs the pipeline stages, and always ends with the deployment row's status/`finishedAt` set, the
 * logger closed, and a `'success' | 'failed' | 'canceled'` result — this function never throws.
 */
export async function runDeploy(
  deps: PipelineDeps,
  deploymentId: number,
  logger: DeployLogger,
  signal: AbortSignal,
): Promise<'success' | 'failed' | 'canceled'> {
  watchForCancelRequest(signal, logger);
  try {
    return await runDeployInner(deps, deploymentId, logger, signal);
  } catch (err) {
    logger.line(`ERROR: ${errMessage(err)}`);
    try {
      patchDeployment(deps.db, deploymentId, { status: 'failed', finishedAt: Date.now() });
    } catch {
      // deployment row may not even exist — nothing more we can do
    }
    logger.close();
    return 'failed';
  }
}
