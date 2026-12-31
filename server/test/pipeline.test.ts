import { describe, expect, it } from 'vitest';
import { execa } from 'execa';
import { eq } from 'drizzle-orm';
import { once } from 'node:events';
import * as fs from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb, type ShipwayDb } from '../src/db/index.js';
import { deployments, projects, workers } from '../src/db/schema.js';
import { loadConfig, type Config } from '../src/config.js';
import { DevSysOps } from '../src/sysops/dev.js';
import type { UnitAction, UnitHealth } from '../src/sysops/types.js';
import { makeGitOps, type GitOps } from '../src/services/git.js';
import { SecretBox } from '../src/lib/secretbox.js';
import { DeployLogger } from '../src/deploy/logger.js';
import { runDeploy, type PipelineDeps } from '../src/deploy/pipeline.js';

// ---------------------------------------------------------------------------
// fixture / test-double helpers
// ---------------------------------------------------------------------------

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function fileUrl(dir: string): string {
  return `file://${dir}`;
}

/** Creates a real git repo at `dir` with an initial commit of `index.html`. Returns its sha. */
async function makeFixtureRepo(dir: string, content: string): Promise<string> {
  await execa('git', ['init', '-b', 'main'], { cwd: dir });
  await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execa('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.html'), content);
  await execa('git', ['add', 'index.html'], { cwd: dir });
  await execa('git', ['commit', '-m', 'first commit'], { cwd: dir });
  const { stdout } = await execa('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

/** Like `makeFixtureRepo`, plus arbitrary extra tracked files (path -> content), dirs created. */
async function makeFixtureRepoWithFiles(dir: string, content: string, extra: Record<string, string>): Promise<string> {
  await execa('git', ['init', '-b', 'main'], { cwd: dir });
  await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  await execa('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.html'), content);
  for (const [rel, body] of Object.entries(extra)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  await execa('git', ['add', '-A'], { cwd: dir });
  await execa('git', ['commit', '-m', 'first commit'], { cwd: dir });
  const { stdout } = await execa('git', ['rev-parse', 'HEAD'], { cwd: dir });
  return stdout.trim();
}

function makeCfg(): Config {
  return loadConfig({
    SHIPWAY_DEV: '1',
    SHIPWAY_DATA_DIR: tmpDir('shipway-pipeline-data'),
    SHIPWAY_APPS_DIR: tmpDir('shipway-pipeline-apps'),
    SHIPWAY_LOGS_DIR: tmpDir('shipway-pipeline-logs'),
  });
}

function makeDb(cfg: Config): ShipwayDb {
  return openDb(cfg.dbPath);
}

function makeSecretBox(cfg: Config): SecretBox {
  return SecretBox.load(cfg.secretKeyPath);
}

interface InsertProjectInput {
  slug: string;
  type: 'php' | 'node' | 'nextjs' | 'python' | 'static';
  branch?: string;
  phpVersion?: string | null;
  nodeVersion?: string | null;
  port?: number | null;
  installCmd?: string | null;
  buildCmd?: string | null;
  preDeployScript?: string | null;
  postDeployScript?: string | null;
  sharedPaths?: string[];
  healthCheckPath?: string | null;
}

function insertProject(db: ShipwayDb, input: InsertProjectInput): number {
  db.insert(projects)
    .values({
      name: input.slug,
      slug: input.slug,
      repo: `acme/${input.slug}`,
      branch: input.branch ?? 'main',
      type: input.type,
      phpVersion: input.phpVersion ?? null,
      nodeVersion: input.nodeVersion ?? null,
      port: input.port ?? null,
      installCmd: input.installCmd ?? null,
      buildCmd: input.buildCmd ?? null,
      preDeployScript: input.preDeployScript ?? null,
      postDeployScript: input.postDeployScript ?? null,
      sharedPaths: input.sharedPaths ?? [],
      healthCheckPath: input.healthCheckPath ?? null,
      autoDeploy: true,
      smtpMode: 'mailpit',
    })
    .run();
  const row = db.select({ id: projects.id }).from(projects).where(eq(projects.slug, input.slug)).get();
  if (!row) throw new Error('failed to insert test project');
  return row.id;
}

interface InsertDeploymentInput {
  projectId: number;
  trigger: 'push' | 'manual' | 'rollback';
  releasePath?: string | null;
  commitSha?: string | null;
  commitMessage?: string | null;
}

function insertDeployment(db: ShipwayDb, input: InsertDeploymentInput): number {
  db.insert(deployments)
    .values({
      projectId: input.projectId,
      status: 'queued',
      trigger: input.trigger,
      releasePath: input.releasePath ?? null,
      commitSha: input.commitSha ?? null,
      commitMessage: input.commitMessage ?? null,
    })
    .run();
  const row = db
    .select({ id: deployments.id })
    .from(deployments)
    .where(eq(deployments.projectId, input.projectId))
    .orderBy(deployments.id)
    .all();
  const last = row[row.length - 1];
  if (!last) throw new Error('failed to insert test deployment');
  return last.id;
}

function getDeploymentRow(db: ShipwayDb, id: number): typeof deployments.$inferSelect {
  const row = db.select().from(deployments).where(eq(deployments.id, id)).get();
  if (!row) throw new Error(`deployment ${String(id)} not found`);
  return row;
}

/** Records every `runShell` invocation; can be told to fail or to abort-and-fail on a cmd substring. */
class RecordingShell {
  readonly calls: Array<{ cmd: string; cwd: string }> = [];
  /** Parallel to `calls` — the `env` each invocation ran with (kept separate so existing `{cmd, cwd}`
   * equality assertions on `calls` don't have to also pin down the full environment). */
  readonly envs: Array<Record<string, string>> = [];
  failSubstring: string | null = null;
  abortSubstring: string | null = null;
  private abortFn: (() => void) | null = null;

  onAbort(fn: () => void): void {
    this.abortFn = fn;
  }

  run = async (
    cmd: string,
    opts: { cwd: string; env: Record<string, string>; signal: AbortSignal; onOutput: (s: string) => void },
  ): Promise<{ exitCode: number }> => {
    this.calls.push({ cmd, cwd: opts.cwd });
    this.envs.push(opts.env);
    opts.onOutput(`running: ${cmd}`);

    if (this.abortSubstring && cmd.includes(this.abortSubstring)) {
      this.abortFn?.();
      return { exitCode: 137 };
    }
    if (this.failSubstring && cmd.includes(this.failSubstring)) {
      return { exitCode: 1 };
    }
    return { exitCode: 0 };
  };
}

function sysopsRoot(cfg: Config): string {
  return path.join(cfg.dataDir, 'system');
}

/** A clock that only `sleep` moves, so a wait of minutes takes no time and still runs out. */
function fakeClock(): Pick<PipelineDeps, 'sleep'> & { now: () => number } {
  let time = 0;
  return {
    now: () => time,
    sleep: (ms) => {
      time += ms;
      return Promise.resolve();
    },
  };
}

/** A real sleep that ends when its signal aborts, like app.ts's `PipelineDeps.sleep`. The fake one
 * ends at once anyway, which would make a cancel test pass without testing anything. */
function realishSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

async function alwaysOkFetch(): Promise<{ status: number }> {
  return { status: 200 };
}

function poisonedGitOps(): GitOps {
  return {
    fetchBranchTip: () => Promise.reject(new Error('gitOps.fetchBranchTip must not be called for a rollback deploy')),
    exportRelease: () => Promise.reject(new Error('gitOps.exportRelease must not be called for a rollback deploy')),
    listRemoteBranches: () => Promise.reject(new Error('gitOps.listRemoteBranches is not part of the deploy pipeline')),
  };
}

interface BaseHarness {
  cfg: Config;
  db: ShipwayDb;
  sysops: DevSysOps;
  gitOps: GitOps;
  shell: RecordingShell;
  secretBox: SecretBox;
  notifications: Array<{ project: string; status: 'success' | 'failed'; deploymentId: number; message: string; rolledBack?: boolean }>;
  fetchHttp: (url: string) => Promise<{ status: number }>;
  logger: DeployLogger;
  deps: PipelineDeps;
}

function makeHarness(
  opts: {
    fetchHttp?: (url: string) => Promise<{ status: number }>;
    gitOps?: GitOps;
    /** Test-only override: builds the harness's sysops from `cfg` instead of a plain `DevSysOps`. */
    sysopsFactory?: (cfg: Config) => DevSysOps;
  } = {},
): BaseHarness {
  const cfg = makeCfg();
  const db = makeDb(cfg);
  const sysops = opts.sysopsFactory ? opts.sysopsFactory(cfg) : new DevSysOps(sysopsRoot(cfg));
  const gitOps = opts.gitOps ?? makeGitOps();
  const shell = new RecordingShell();
  const secretBox = makeSecretBox(cfg);
  const notifications: BaseHarness['notifications'] = [];
  const fetchHttp = opts.fetchHttp ?? alwaysOkFetch;
  const logger = new DeployLogger(path.join(cfg.logsDir, 'deploy.log'));

  const deps: PipelineDeps = {
    cfg,
    db,
    sysops,
    gitOps,
    secretBox,
    getCloneUrl: (repo) => Promise.resolve(repo), // tests pass a file:// URL directly as `repo`
    runShell: shell.run,
    fetchHttp,
    notify: (p) => {
      notifications.push(p);
      return Promise.resolve();
    },
    ...fakeClock(),
    probePort: () => Promise.resolve(true),
  };

  return { cfg, db, sysops, gitOps, shell, secretBox, notifications, fetchHttp, logger, deps };
}

/** Fails `unitAction` for exactly one unit name (e.g. a worker instance), succeeding for everything else. */
class FailingUnitActionSysOps extends DevSysOps {
  constructor(
    root: string,
    private readonly failUnit: string,
  ) {
    super(root);
  }

  override async unitAction(action: UnitAction, unit: string): Promise<void> {
    if (unit === this.failUnit) {
      this.calls.push(`unitAction ${action} ${unit} (FAILS)`);
      throw new Error(`systemctl ${action} ${unit}: failed`);
    }
    return super.unitAction(action, unit);
  }
}

/** Serves canned `journalTail` output (or throws), so the failure-diagnostics path can be exercised
 * without a real journal. `DevSysOps.journalTail` otherwise returns `''`. */
class JournalSysOps extends DevSysOps {
  constructor(
    root: string,
    private readonly output: string | Error,
  ) {
    super(root);
  }

  override async journalTail(unit: string, lines: number): Promise<string> {
    this.calls.push(`journalTail ${unit} ${lines}`);
    if (this.output instanceof Error) {
      throw this.output;
    }
    return this.output;
  }
}

/**
 * Simulates a *genuine* restart failure (a broken unit in the new release — nothing to do with
 * cancellation) that happens to coincide with a user clicking Cancel at that exact moment: the
 * first `restart` call both aborts `controller` (as if the click landed right then) AND throws an
 * unrelated error. Every subsequent `restart` call (i.e. the rollback's own restart, back to the
 * previous — presumably working — release) succeeds normally, so a caller can tell whether the
 * rollback attempt actually ran to completion.
 */
class AbortOnFirstRestartSysOps extends DevSysOps {
  private restartCalls = 0;

  constructor(
    root: string,
    private readonly controller: AbortController,
  ) {
    super(root);
  }

  override async unitAction(action: UnitAction, unit: string, signal?: AbortSignal): Promise<void> {
    if (action === 'restart') {
      this.restartCalls += 1;
      if (this.restartCalls === 1) {
        this.calls.push(`unitAction ${action} ${unit} (FAILS, coincidental abort)`);
        this.controller.abort();
        throw new Error(`systemctl ${action} ${unit}: unit failed to start (Result: exit-code)`);
      }
    }
    return super.unitAction(action, unit, signal);
  }
}

function currentPath(cfg: Config, slug: string): string {
  return path.join(cfg.appsDir, slug, 'current');
}

function readCurrentTarget(cfg: Config, slug: string): string | null {
  try {
    return fs.readlinkSync(currentPath(cfg, slug));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// DeployLogger
// ---------------------------------------------------------------------------

describe('DeployLogger', () => {
  it('prefixes each line with a UTC [HH:MM:SS] timestamp, writes it to the file, and emits it', () => {
    const dir = tmpDir('shipway-logger');
    const filePath = path.join(dir, 'deploy.log');
    const logger = new DeployLogger(filePath);
    const emitted: string[] = [];
    logger.on('line', (l: string) => emitted.push(l));

    logger.line('hello world');
    logger.close();

    const content = fs.readFileSync(filePath, 'utf8');
    expect(content).toMatch(/^\[\d{2}:\d{2}:\d{2}\] hello world\n$/);
    expect(emitted).toEqual([content.trimEnd()]);
  });

  it('section() writes a "==> <title>" line', () => {
    const dir = tmpDir('shipway-logger');
    const logger = new DeployLogger(path.join(dir, 'deploy.log'));
    logger.section('resolve');
    logger.close();
    const content = fs.readFileSync(path.join(dir, 'deploy.log'), 'utf8');
    expect(content).toMatch(/\] ==> resolve\n$/);
  });

  it('creates parent directories for the log file', () => {
    const dir = tmpDir('shipway-logger');
    const nested = path.join(dir, 'a', 'b', 'deploy.log');
    expect(() => new DeployLogger(nested)).not.toThrow();
    expect(fs.existsSync(nested)).toBe(true);
  });

  it('close() emits "end" and is idempotent', () => {
    const dir = tmpDir('shipway-logger');
    const logger = new DeployLogger(path.join(dir, 'deploy.log'));
    let endCount = 0;
    logger.on('end', () => {
      endCount++;
    });
    logger.close();
    logger.close();
    expect(endCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// runDeploy
// ---------------------------------------------------------------------------

describe('runDeploy — happy path (php)', () => {
  it('runs resolve/export/shared/env/build/activate/restart, updates the row, writes .env, and never touches health/post_deploy sections', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    const sha = await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, sysops, shell, notifications, logger, deps } = makeHarness();

    const projectId = insertProject(db, {
      slug: 'shop',
      type: 'php',
      phpVersion: '8.3',
      installCmd: 'composer install',
      sharedPaths: ['storage'],
    });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    const lines: string[] = [];
    logger.on('line', (l: string) => lines.push(l));

    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('success');

    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('success');
    expect(row.commitSha).toBe(sha);
    expect(row.commitMessage).toBe('first commit');
    expect(row.startedAt).not.toBeNull();
    expect(row.finishedAt).not.toBeNull();
    expect(row.releasePath).not.toBeNull();

    // current -> the new release
    const releaseDir = row.releasePath as string;
    expect(readCurrentTarget(cfg, 'shop')).toBe(releaseDir);

    // .env has the mailpit managed block
    const envContent = fs.readFileSync(path.join(releaseDir, '.env'), 'utf8');
    expect(envContent).toContain('shipway managed');
    expect(envContent).toContain('MAIL_MAILER=smtp');
    expect(envContent).toContain('MAIL_HOST=127.0.0.1');

    // sharedPaths symlinked
    const storageLink = path.join(releaseDir, 'storage');
    expect(fs.lstatSync(storageLink).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(storageLink)).toBe(fs.realpathSync(path.join(cfg.appsDir, 'shop', 'shared', 'storage')));

    // install ran in the release dir, then both runtime users were given write access to what the
    // app writes at runtime (see `grantRuntimeWriteAccess`).
    expect(shell.calls).toEqual([
      { cmd: 'composer install', cwd: releaseDir },
      {
        cmd: `setfacl -R -m u:www-data:rwX -m d:u:www-data:rwX -m u:deployer:rwX -m d:u:deployer:rwX -- '${path.join(cfg.appsDir, 'shop', 'shared', 'storage')}'`,
        cwd: releaseDir,
      },
    ]);

    // B5: the install command's PATH is prefixed with the project's version-pinned php shim dir
    // (install.sh's /opt/php/<ver>/bin/php -> /usr/bin/php<ver>), so a bare `composer`/`php`
    // invocation resolves to the project's pinned phpVersion instead of the PPA's current default.
    expect(shell.envs[0]?.PATH?.startsWith('/opt/php/8.3/bin:')).toBe(true);

    // php restart, not systemd
    expect(sysops.calls).toContain('reloadPhpFpm 8.3');
    expect(sysops.calls.some((c) => c.startsWith('unitAction'))).toBe(false);

    // log sections in order
    const sections = lines.filter((l) => l.includes('==>')).map((l) => l.replace(/^\[[\d:]+\] ==> /, ''));
    expect(sections).toEqual([
      'resolve',
      'export',
      'shared',
      'env',
      'pre_deploy',
      'build',
      'permissions',
      'activate',
      'restart',
      'health',
      'post_deploy',
      'prune',
    ]);

    // notify called on success
    expect(notifications).toEqual([{ project: 'shop', status: 'success', deploymentId, message: 'first commit' }]);
  });
});

/**
 * The deploy runs as `deployer`; the requests that follow are served by php-fpm as `www-data`. A
 * Laravel app that can't write `storage/` builds perfectly and then 500s on its first page render,
 * which is exactly the failure this stage exists to prevent — so what it grants, on which paths,
 * and for which project types is pinned here.
 */
describe('runDeploy — runtime write access for php', () => {
  it("grants www-data write access to the project's shared paths and bootstrap/cache, with inheritance", async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepoWithFiles(fixtureDir, '<h1>v1</h1>\n', {
      'storage/logs/.gitignore': '*\n!.gitignore\n',
      'bootstrap/cache/.gitignore': '*\n!.gitignore\n',
    });
    const { cfg, db, shell, logger, deps } = makeHarness();

    const projectId = insertProject(db, { slug: 'shop', type: 'php', phpVersion: '8.3', sharedPaths: ['storage', 'uploads'] });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });

    expect(await runDeploy(deps, deploymentId, logger, new AbortController().signal)).toBe('success');

    const releaseDir = getDeploymentRow(db, deploymentId).releasePath as string;
    const setfacl = shell.calls.find((call) => call.cmd.startsWith('setfacl'));
    expect(setfacl).toBeDefined();

    // `d:` (default) entries are the point: a file written by www-data at runtime and one written
    // by deployer on the next deploy both stay accessible to the other.
    expect(setfacl?.cmd).toContain('-m u:www-data:rwX');
    expect(setfacl?.cmd).toContain('-m d:u:www-data:rwX');
    // And deployer, not just www-data: php-fpm creates storage/logs/laravel.log as www-data:www-data
    // with a 022 umask, and the project's queue workers run as deployer — without this entry they
    // die on their first log line.
    expect(setfacl?.cmd).toContain('-m u:deployer:rwX');
    expect(setfacl?.cmd).toContain('-m d:u:deployer:rwX');
    // Every shared path, plus the release's own bootstrap/cache.
    expect(setfacl?.cmd).toContain(`'${path.join(cfg.appsDir, 'shop', 'shared', 'storage')}'`);
    expect(setfacl?.cmd).toContain(`'${path.join(cfg.appsDir, 'shop', 'shared', 'uploads')}'`);
    expect(setfacl?.cmd).toContain(`'${path.join(releaseDir, 'bootstrap/cache')}'`);
  });

  it('skips bootstrap/cache when the repo has none, rather than naming a path that does not exist', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    const { cfg, db, shell, logger, deps } = makeHarness();
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');

    const projectId = insertProject(db, { slug: 'shop', type: 'php', phpVersion: '8.3', sharedPaths: ['storage'] });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });

    expect(await runDeploy(deps, deploymentId, logger, new AbortController().signal)).toBe('success');

    const setfacl = shell.calls.find((call) => call.cmd.startsWith('setfacl'));
    expect(setfacl?.cmd).toContain(`'${path.join(cfg.appsDir, 'shop', 'shared', 'storage')}'`);
    expect(setfacl?.cmd).not.toContain('bootstrap/cache');
  });

  it('does not run at all for a static project, which nginx only ever reads', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, shell, logger, deps } = makeHarness();

    // Shared paths are set, so this is about the project type and not about there being nothing to
    // grant: a static site is served straight off disk by nginx, and a node app runs as `deployer`
    // under its own unit, so neither has a second user that needs writing rights.
    const projectId = insertProject(db, { slug: 'brochure', type: 'static', sharedPaths: ['storage'] });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });

    await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(shell.calls.some((call) => call.cmd.startsWith('setfacl'))).toBe(false);
  });

  it('warns but still deploys when setfacl fails — working code is not withheld over an ACL', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, shell, logger, deps } = makeHarness();
    shell.failSubstring = 'setfacl';

    const projectId = insertProject(db, { slug: 'shop', type: 'php', phpVersion: '8.3', sharedPaths: ['storage'] });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });

    const lines: string[] = [];
    logger.on('line', (l: string) => lines.push(l));

    expect(await runDeploy(deps, deploymentId, logger, new AbortController().signal)).toBe('success');
    expect(lines.join('\n')).toContain('WARNING: could not grant www-data and deployer write access');
  });

  it('quotes a shared path containing a single quote instead of breaking the command', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, shell, logger, deps } = makeHarness();

    // `sharedPaths` is a free-form string array on the project row, so this reaches the command
    // unvalidated.
    const projectId = insertProject(db, { slug: 'shop', type: 'php', phpVersion: '8.3', sharedPaths: ["it's"] });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });

    expect(await runDeploy(deps, deploymentId, logger, new AbortController().signal)).toBe('success');

    // The whole path is one quoted word, with the embedded quote closed/escaped/reopened — so the
    // trailing `s'` still belongs to the same argument rather than starting a new one.
    const setfacl = shell.calls.find((call) => call.cmd.startsWith('setfacl'));
    expect(setfacl?.cmd).toContain(`shared/it'\\''s'`);
    expect(setfacl?.cmd.endsWith(`s'`)).toBe(true);
  });
});

describe('runDeploy — shared paths seed from the release', () => {
  it('carries over what the live release already wrote when a path becomes shared, and keeps it on later deploys', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepoWithFiles(fixtureDir, '<h1>v1</h1>\n', {});
    const { cfg, db, logger, deps } = makeHarness();
    const projectId = insertProject(db, { slug: 'brochure', type: 'static', sharedPaths: ['storage'] });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    // The live release predates the setting: its uploads sit in a real directory inside it.
    const projectDir = path.join(cfg.appsDir, 'brochure');
    const oldRelease = path.join(projectDir, 'releases', '20200101_000000');
    fs.mkdirSync(path.join(oldRelease, 'storage', 'uploads'), { recursive: true });
    fs.writeFileSync(path.join(oldRelease, 'storage', 'uploads', 'a.jpg'), 'PHOTO');
    fs.symlinkSync(oldRelease, path.join(projectDir, 'current'));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });
    expect(await runDeploy(deps, deploymentId, logger, new AbortController().signal)).toBe('success');

    const releaseDir = getDeploymentRow(db, deploymentId).releasePath as string;
    expect(releaseDir).not.toBe(oldRelease);
    expect(fs.lstatSync(path.join(releaseDir, 'storage')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(releaseDir, 'storage', 'uploads', 'a.jpg'), 'utf8')).toBe('PHOTO');
  });

  it("copies the repo's committed skeleton into shared before symlinking, without overwriting existing shared data", async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    // A Laravel-shaped repo: the directories that matter exist in git only as .gitignore
    // placeholders, and are exactly what the shared symlink used to discard.
    await makeFixtureRepoWithFiles(fixtureDir, '<h1>v1</h1>\n', {
      'storage/framework/views/.gitignore': '*\n!.gitignore\n',
      'storage/framework/cache/data/.gitignore': '*\n!.gitignore\n',
      'storage/logs/.gitignore': '*\n!.gitignore\n',
    });
    const { cfg, db, shell, logger, deps } = makeHarness();

    const projectId = insertProject(db, { slug: 'shop', type: 'php', phpVersion: '8.3', sharedPaths: ['storage'] });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    // Pre-existing shared data — a log from an earlier deploy — must survive untouched.
    const sharedStorage = path.join(cfg.appsDir, 'shop', 'shared', 'storage');
    fs.mkdirSync(path.join(sharedStorage, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(sharedStorage, 'logs', 'laravel.log'), 'EXISTING LOG\n');

    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);
    expect(result).toBe('success');

    // The skeleton is now in shared, so `artisan package:discover` has a real cache path.
    expect(fs.existsSync(path.join(sharedStorage, 'framework', 'views', '.gitignore'))).toBe(true);
    expect(fs.existsSync(path.join(sharedStorage, 'framework', 'cache', 'data', '.gitignore'))).toBe(true);

    // ...and it is reachable through the release symlink, which is what the app actually uses.
    const releaseDir = getDeploymentRow(db, deploymentId).releasePath as string;
    expect(fs.existsSync(path.join(releaseDir, 'storage', 'framework', 'views'))).toBe(true);

    // Strictly additive: existing shared content wins over the repo's placeholder.
    expect(fs.readFileSync(path.join(sharedStorage, 'logs', 'laravel.log'), 'utf8')).toBe('EXISTING LOG\n');

    expect(shell.calls.length).toBeGreaterThanOrEqual(0);
  });
});

describe('runDeploy — build failure', () => {
  it('leaves current untouched, deletes the new release dir, and marks the deployment failed', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, notifications, logger, shell, deps } = makeHarness();
    shell.failSubstring = 'npm run build';

    const projectId = insertProject(db, {
      slug: 'app-build-fail',
      type: 'static',
      installCmd: 'npm ci',
      buildCmd: 'npm run build',
    });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    // A pre-existing "current" release, standing in for a prior successful deploy.
    const prevReleaseDir = path.join(cfg.appsDir, 'app-build-fail', 'releases', 'prev-release');
    fs.mkdirSync(prevReleaseDir, { recursive: true });
    fs.mkdirSync(path.dirname(currentPath(cfg, 'app-build-fail')), { recursive: true });
    fs.symlinkSync(prevReleaseDir, currentPath(cfg, 'app-build-fail'));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });

    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('failed');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('failed');
    expect(row.finishedAt).not.toBeNull();

    // current untouched
    expect(readCurrentTarget(cfg, 'app-build-fail')).toBe(prevReleaseDir);
    // new release directory was deleted
    expect(fs.existsSync(row.releasePath as string)).toBe(false);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.status).toBe('failed');
    // a pre-activate failure never rolls anything back — `rolledBack` must be unset, not `false`
    expect(notifications[0]?.rolledBack).toBeUndefined();
  });
});

describe('runDeploy — build environment', () => {
  it('does not hand the deploy scripts Shipway\u2019s own NODE_ENV, but honours one the project sets', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, shell, logger, deps, secretBox } = makeHarness();

    const projectId = insertProject(db, {
      slug: 'nextish',
      type: 'nextjs',
      nodeVersion: '22',
      port: 3101,
      installCmd: 'npm install',
    });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    // Shipway's unit sets NODE_ENV=production; under vitest this process has NODE_ENV=test. Either
    // way it is *this* process's setting, and must not reach the app's install/build.
    const saved = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await runDeploy(deps, insertDeployment(db, { projectId, trigger: 'manual' }), logger, new AbortController().signal);
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    }

    const installEnv = shell.envs[0];
    expect(shell.calls[0]?.cmd).toBe('npm install');
    // npm omits devDependencies under NODE_ENV=production, which is where a Next.js app keeps its
    // whole build toolchain — inheriting it here breaks builds of repos that are perfectly valid.
    expect(installEnv?.NODE_ENV).toBeUndefined();
    // The project's env still reaches the build (nothing was stripped wholesale).
    expect(installEnv?.PORT).toBe('3101');

    // A project that sets NODE_ENV in its own env vars means it: that value is applied after the
    // inherited environment and wins.
    db.update(projects)
      .set({ envEncrypted: secretBox.encrypt('NODE_ENV=staging\n') })
      .where(eq(projects.id, projectId))
      .run();
    // A fresh logger: `runDeploy` closes the one it is handed when the deploy finishes.
    const logger2 = new DeployLogger(path.join(cfg.logsDir, 'deploy2.log'));
    await runDeploy(deps, insertDeployment(db, { projectId, trigger: 'manual' }), logger2, new AbortController().signal);

    expect(shell.envs.find((e) => e.NODE_ENV !== undefined)?.NODE_ENV).toBe('staging');
  });
});

describe('runDeploy — python', () => {
  it('builds with the packages of the release being built, then restarts the app and waits for its port', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, sysops, shell, logger, deps } = makeHarness();
    deps.probePort = async () => true;
    const projectId = insertProject(db, { slug: 'cms', type: 'python', port: 3102, installCmd: 'make the venv', buildCmd: 'python manage.py migrate' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'manual' });

    await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status).toBe('success');
    const release = fs.readlinkSync(path.join(cfg.appsDir, 'cms', 'current'));
    const build = shell.envs[shell.calls.findIndex((call) => call.cmd === 'python manage.py migrate')];
    expect(build?.PATH?.startsWith(`${path.join(release, '.venv/bin')}:`)).toBe(true);
    expect(build?.PORT).toBe('3102');
    expect(sysops.calls).toContain('unitAction restart shipway-app-cms.service');
  });
});

describe('runDeploy — node health-check failure', () => {
  it('rolls the symlink back to the previous release, restarts twice, and marks failed', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const failingFetch = async (): Promise<{ status: number }> => ({ status: 500 });
    const { cfg, db, sysops, notifications, logger, deps } = makeHarness({ fetchHttp: failingFetch });

    const projectId = insertProject(db, {
      slug: 'api',
      type: 'node',
      nodeVersion: '22',
      port: 3099,
      healthCheckPath: '/health',
    });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    const prevReleaseDir = path.join(cfg.appsDir, 'api', 'releases', 'prev-release');
    fs.mkdirSync(prevReleaseDir, { recursive: true });
    fs.mkdirSync(path.dirname(currentPath(cfg, 'api')), { recursive: true });
    fs.symlinkSync(prevReleaseDir, currentPath(cfg, 'api'));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('failed');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('failed');

    // symlink flipped back to the previous release
    expect(readCurrentTarget(cfg, 'api')).toBe(prevReleaseDir);

    // restart called twice: once for the new release's activate, once for the rollback
    const restarts = sysops.calls.filter((c) => c === 'unitAction restart shipway-app-api.service');
    expect(restarts).toHaveLength(2);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.status).toBe('failed');
    // the health check failure rolled the release back — the caller (app.ts's notify wiring) needs
    // this to emit `deploy_rolled_back` instead of `deploy_failed`.
    expect(notifications[0]?.rolledBack).toBe(true);
  });
});

describe('runDeploy — failure diagnostics from the unit journal', () => {
  const crashLog = [
    'Sep 24 09:18:30 host bash[1]: Error: WHATSAPP_PROVIDER must be configured in production.',
    'Sep 24 09:18:30 host systemd[1]: shipway-app-api.service: Main process exited, code=exited, status=1/FAILURE',
    '',
    'Sep 24 09:18:33 host systemd[1]: shipway-app-api.service: Scheduled restart job, restart counter is at 1.',
  ].join('\n');

  async function runFailingNodeDeploy(output: string | Error): Promise<{ lines: string[]; result: string; sysops: DevSysOps }> {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, sysops, logger, deps } = makeHarness({
      fetchHttp: () => Promise.resolve({ status: 500 }),
      sysopsFactory: (c) => new JournalSysOps(sysopsRoot(c), output),
    });

    const lines: string[] = [];
    logger.on('line', (l: string) => lines.push(l));

    const projectId = insertProject(db, { slug: 'api', type: 'node', nodeVersion: '22', port: 3099, healthCheckPath: '/health' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    const prevReleaseDir = path.join(cfg.appsDir, 'api', 'releases', 'prev-release');
    fs.mkdirSync(prevReleaseDir, { recursive: true });
    fs.mkdirSync(path.dirname(currentPath(cfg, 'api')), { recursive: true });
    fs.symlinkSync(prevReleaseDir, currentPath(cfg, 'api'));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);
    return { lines, result, sysops };
  }

  it('copies the app unit journal into the deploy log, so the crash reason is visible without journalctl', async () => {
    const { lines, result } = await runFailingNodeDeploy(crashLog);

    expect(result).toBe('failed');
    const text = lines.join('\n');
    // The health check can only say the port never opened; the actual cause comes from the journal.
    expect(text).toContain('ERROR: health check failed');
    expect(text).toContain('==> journal (shipway-app-api.service, last 3 lines)'); // blank line dropped
    expect(text).toContain('Error: WHATSAPP_PROVIDER must be configured in production.');
    expect(text).toContain('Main process exited, code=exited, status=1/FAILURE');
  });

  it('tails the journal before the rollback, which would otherwise restart the unit past the crash', async () => {
    const { lines } = await runFailingNodeDeploy(crashLog);

    const journalAt = lines.findIndex((l) => l.includes('==> journal ('));
    const rollbackAt = lines.findIndex((l) => l.includes('==> rollback'));
    expect(journalAt).toBeGreaterThan(-1);
    expect(rollbackAt).toBeGreaterThan(-1);
    expect(journalAt).toBeLessThan(rollbackAt);
  });

  it('still rolls back and reports failed when the journal cannot be read', async () => {
    const { lines, result } = await runFailingNodeDeploy(new Error('journalctl: permission denied'));

    // Losing the diagnostics must not also cost the rollback.
    expect(result).toBe('failed');
    const text = lines.join('\n');
    expect(text).toContain('could not read unit journal: journalctl: permission denied');
    expect(text).toContain('rolled back to previous release');
  });

  it('writes no journal section when the unit produced no output', async () => {
    const { lines, result } = await runFailingNodeDeploy('');

    expect(result).toBe('failed');
    expect(lines.some((l) => l.includes('==> journal ('))).toBe(false);
    expect(lines.some((l) => l.includes('rolled back to previous release'))).toBe(true);
  });

  it('skips the journal for php projects, which have no shipway-app unit', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, sysops, logger, deps } = makeHarness({
      fetchHttp: () => Promise.resolve({ status: 500 }),
      sysopsFactory: (c) => new JournalSysOps(sysopsRoot(c), crashLog),
    });

    const projectId = insertProject(db, { slug: 'blog', type: 'php', phpVersion: '8.3', healthCheckPath: '/health' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    const prevReleaseDir = path.join(cfg.appsDir, 'blog', 'releases', 'prev-release');
    fs.mkdirSync(prevReleaseDir, { recursive: true });
    fs.mkdirSync(path.dirname(currentPath(cfg, 'blog')), { recursive: true });
    fs.symlinkSync(prevReleaseDir, currentPath(cfg, 'blog'));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('failed');
    expect(sysops.calls.some((c) => c.startsWith('journalTail'))).toBe(false);
  });
});

describe('runDeploy — post_deploy failure', () => {
  it('marks the deployment failed but leaves current pointed at the new release (no rollback)', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, notifications, logger, shell, deps } = makeHarness();
    shell.failSubstring = 'cache:warm';

    const projectId = insertProject(db, {
      slug: 'blog',
      type: 'php',
      phpVersion: '8.3',
      postDeployScript: 'php artisan cache:warm',
    });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('failed');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('failed');

    // current DOES point at the new release — post_deploy failures never roll back
    expect(readCurrentTarget(cfg, 'blog')).toBe(row.releasePath);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.status).toBe('failed');
    expect(notifications[0]?.rolledBack).toBeUndefined();
  });
});

describe('runDeploy — prune', () => {
  it('keeps only the 5 newest release directories', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, logger, deps } = makeHarness();

    const projectId = insertProject(db, { slug: 'static-site', type: 'static' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    const releasesDir = path.join(cfg.appsDir, 'static-site', 'releases');
    fs.mkdirSync(releasesDir, { recursive: true });
    const seeded = ['20200101_000001', '20200102_000001', '20200103_000001', '20200104_000001', '20200105_000001', '20200106_000001'];
    for (const name of seeded) {
      fs.mkdirSync(path.join(releasesDir, name), { recursive: true });
    }

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);
    expect(result).toBe('success');

    const remaining = fs.readdirSync(releasesDir).sort();
    // 6 seeded + 1 new release = 7 total; prune keeps the 5 newest.
    expect(remaining).toHaveLength(5);
    // the two oldest seeded dirs are gone
    expect(remaining).not.toContain('20200101_000001');
    expect(remaining).not.toContain('20200102_000001');
    // the newest seeded ones and the fresh release survive
    expect(remaining).toContain('20200106_000001');
  });
});

describe('runDeploy — cancel', () => {
  it('aborting mid-install returns canceled, skips notify, and removes the release dir', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, notifications, logger, shell, deps } = makeHarness();

    const controller = new AbortController();
    shell.abortSubstring = 'npm ci';
    shell.onAbort(() => {
      controller.abort();
    });

    const projectId = insertProject(db, { slug: 'cancel-me', type: 'static', installCmd: 'npm ci' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    const result = await runDeploy(deps, deploymentId, logger, controller.signal);

    expect(result).toBe('canceled');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('canceled');
    expect(fs.existsSync(row.releasePath as string)).toBe(false);
    expect(notifications).toHaveLength(0);
  });

  it('an abort observed before activate ever runs is reported canceled, not failed, and current is untouched', async () => {
    const { cfg, db, sysops, notifications, logger, deps } = makeHarness({ gitOps: poisonedGitOps() });

    const projectId = insertProject(db, { slug: 'cancel-before-activate', type: 'static' });
    const existingRelease = path.join(cfg.appsDir, 'cancel-before-activate', 'releases', '20200101_000000');
    fs.mkdirSync(existingRelease, { recursive: true });

    // Rollback trigger skips straight to the post-activate phase, so aborting up front lands
    // exactly on the narrow pre-activate window inside runPostActivate.
    const deploymentId = insertDeployment(db, { projectId, trigger: 'rollback', releasePath: existingRelease });

    const controller = new AbortController();
    controller.abort();

    const result = await runDeploy(deps, deploymentId, logger, controller.signal);

    expect(result).toBe('canceled');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('canceled');
    // current was never touched — activate never ran
    expect(readCurrentTarget(cfg, 'cancel-before-activate')).toBeNull();
    expect(sysops.calls).toEqual([]);
    expect(notifications).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Task 2: cancellation reaches every previously-unabortable await (root cause fix)
// ---------------------------------------------------------------------------

describe('runDeploy — cancel during git resolve (root cause: GitOps never got the signal)', () => {
  it('a gitOps.fetchBranchTip that only settles on abort returns canceled promptly, not after a long hang', async () => {
    const controller = new AbortController();
    // Simulates a slow/unreachable remote: never settles on its own — only the signal it was given
    // unsticks it, exactly like the fixed real `GitOps` (see git.ts). If the pipeline still failed
    // to thread `signal` through to this call, this promise — and the test — would hang forever.
    const hangingGitOps: GitOps = {
      fetchBranchTip: (_projectDir, _url, _branch, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              reject(new Error('git operation canceled'));
            },
            { once: true },
          );
        }),
      exportRelease: () => Promise.reject(new Error('exportRelease must not be called — resolve never got past fetchBranchTip')),
      listRemoteBranches: () => Promise.reject(new Error('listRemoteBranches is not part of the deploy pipeline')),
    };

    const { db, notifications, logger, deps } = makeHarness({ gitOps: hangingGitOps });
    const projectId = insertProject(db, { slug: 'slow-remote', type: 'static' });
    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    setTimeout(() => {
      controller.abort();
    }, 30);

    const start = Date.now();
    const result = await runDeploy(deps, deploymentId, logger, controller.signal);
    const elapsed = Date.now() - start;

    expect(result).toBe('canceled');
    expect(elapsed).toBeLessThan(1000);
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('canceled');
    expect(notifications).toHaveLength(0);
  });
});

describe('runDeploy — cancel during the health-check retry sleep', () => {
  it('returns canceled fast instead of waiting out the 5x3s retry budget', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const controller = new AbortController();

    // The health check's first fetch always fails (so the loop is headed into a 3s retry sleep)
    // and, the instant it's actually called — i.e. once the pipeline has genuinely reached the
    // health stage, whatever the real timing of resolve/export/activate/restart turned out to be —
    // schedules the cancel, so the abort lands squarely inside the retry sleep.
    const failThenCancel = async (): Promise<{ status: number }> => {
      setTimeout(() => {
        controller.abort();
      }, 0);
      return { status: 500 };
    };

    const { db, notifications, logger, deps } = makeHarness({ fetchHttp: failThenCancel });
    deps.sleep = realishSleep;

    const projectId = insertProject(db, { slug: 'health-cancel', type: 'static', healthCheckPath: '/health' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    const start = Date.now();
    const result = await runDeploy(deps, deploymentId, logger, controller.signal);
    const elapsed = Date.now() - start;

    expect(result).toBe('canceled');
    expect(elapsed).toBeLessThan(2000);
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('canceled');
    expect(notifications).toHaveLength(0);
  }, 10000);
});

describe('runDeploy — the port wait bails on abort', () => {
  it('a node project without a health check path cancels fast, not when its time to start runs out', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const controller = new AbortController();
    const { db, notifications, logger, deps } = makeHarness();
    // The pipeline's real port probe, pause and clock, not the harness stubs.
    deps.probePort = undefined;
    deps.now = undefined;
    deps.sleep = realishSleep;

    logger.on('line', (l: string) => {
      if (l.includes('==> health')) {
        // Deferred a tick so the `checkAborted` right after this section header still sees an
        // un-aborted signal — the point is to cancel *during* the port poll, not before the
        // pipeline ever reaches it.
        setTimeout(() => {
          controller.abort();
        }, 0);
      }
    });

    const projectId = insertProject(db, { slug: 'wait-for-port-cancel', type: 'node', nodeVersion: '22', port: 58211 });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    const start = Date.now();
    const result = await runDeploy(deps, deploymentId, logger, controller.signal);
    const elapsed = Date.now() - start;

    expect(result).toBe('canceled');
    expect(elapsed).toBeLessThan(2000);
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('canceled');
    expect(notifications).toHaveLength(0);
  }, 10000);
});

describe('runDeploy — cancel-requested log line', () => {
  it('writes a "==> cancel requested" section to the live log the moment the signal aborts', async () => {
    const { db, logger, deps } = makeHarness();

    // A rollback deploy whose releasePath doesn't exist on disk fails fast, pre-activate — plenty
    // for this test, which only cares about the log line a pre-aborted signal produces, not which
    // stage it lands in.
    const projectId = insertProject(db, { slug: 'cancel-log', type: 'static' });
    const deploymentId = insertDeployment(db, { projectId, trigger: 'rollback', releasePath: '/nonexistent' });

    const lines: string[] = [];
    logger.on('line', (l: string) => lines.push(l));

    const controller = new AbortController();
    controller.abort();

    await runDeploy(deps, deploymentId, logger, controller.signal);

    expect(lines.some((l) => l.includes('==> cancel requested'))).toBe(true);
    expect(lines.some((l) => l.includes('stopping after the current step'))).toBe(true);
  });
});

describe('runDeploy — post-activate cancel classification is by cause, not coincidence', () => {
  it('a genuine restart failure that coincides with a cancel click is reported failed (not canceled), notifies deploy_failed, and still rolls back', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const controller = new AbortController();

    const { cfg, db, notifications, logger, deps } = makeHarness({
      sysopsFactory: (cfg) => new AbortOnFirstRestartSysOps(sysopsRoot(cfg), controller),
    });

    const projectId = insertProject(db, { slug: 'coincidental-cancel', type: 'node', nodeVersion: '22', port: 3098 });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    const prevReleaseDir = path.join(cfg.appsDir, 'coincidental-cancel', 'releases', 'prev-release');
    fs.mkdirSync(prevReleaseDir, { recursive: true });
    fs.mkdirSync(path.dirname(currentPath(cfg, 'coincidental-cancel')), { recursive: true });
    fs.symlinkSync(prevReleaseDir, currentPath(cfg, 'coincidental-cancel'));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    const result = await runDeploy(deps, deploymentId, logger, controller.signal);

    // The restart's own failure is unrelated to the cancel — must be `failed`, never `canceled`,
    // even though `signal.aborted` is `true` by the time the outer catch runs.
    expect(result).toBe('failed');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('failed');

    // Rolled back to the previous release — the rollback's own restart call (the SECOND `restart`,
    // which the stub lets succeed) actually ran, proving cancellation didn't short-circuit it.
    expect(readCurrentTarget(cfg, 'coincidental-cancel')).toBe(prevReleaseDir);

    // The real (non-cancellation) failure path: notified as `failed` with `rolledBack: true`, not
    // silently swallowed the way every other cancellation path swallows notify entirely.
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.status).toBe('failed');
    expect(notifications[0]?.rolledBack).toBe(true);
    expect(notifications[0]?.message).toContain('unit failed to start');
  });

  it('an abort that genuinely interrupts the restart (no independent failure) is still reported canceled', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, notifications, logger, deps } = makeHarness();

    const projectId = insertProject(db, { slug: 'genuine-restart-cancel', type: 'static' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });

    // static projects skip restartRuntime entirely, so drive the abort at the 'restart' stage
    // boundary itself (checkAborted) — still exercises the same `err instanceof AbortedError`
    // classification path in runPostActivate's catch, just via the stage-boundary check rather
    // than a genuinely-interrupted sysops call.
    const controller = new AbortController();
    logger.on('line', (l: string) => {
      if (l.includes('==> restart')) {
        controller.abort();
      }
    });

    const result = await runDeploy(deps, deploymentId, logger, controller.signal);

    expect(result).toBe('canceled');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('canceled');
    expect(notifications).toHaveLength(0);
  });
});

describe('runDeploy — rollback trigger', () => {
  it('reuses the existing release without calling gitOps, and leaves commitSha/commitMessage untouched', async () => {
    const { cfg, db, sysops, notifications, logger, deps } = makeHarness({ gitOps: poisonedGitOps() });

    const projectId = insertProject(db, { slug: 'reroll', type: 'static' });

    // A pre-existing release, as if built by an earlier deploy.
    const existingRelease = path.join(cfg.appsDir, 'reroll', 'releases', '20200101_000000');
    fs.mkdirSync(existingRelease, { recursive: true });
    fs.writeFileSync(path.join(existingRelease, 'index.html'), '<h1>old</h1>\n');

    const deploymentId = insertDeployment(db, {
      projectId,
      trigger: 'rollback',
      releasePath: existingRelease,
      commitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      commitMessage: 'rollback to old release',
    });

    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('success');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('success');
    // resolve/export skipped entirely: sha/message are exactly what was on the row already
    expect(row.commitSha).toBe('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    expect(row.commitMessage).toBe('rollback to old release');
    expect(row.releasePath).toBe(existingRelease);

    expect(readCurrentTarget(cfg, 'reroll')).toBe(existingRelease);
    // static type: no systemd/php-fpm restart calls at all
    expect(sysops.calls.filter((c) => c.startsWith('unitAction') || c.startsWith('reloadPhpFpm'))).toEqual([]);

    expect(notifications).toEqual([{ project: 'reroll', status: 'success', deploymentId, message: 'rollback to old release' }]);
  });

  it('fails cleanly (does not activate a dangling symlink) when the target release was since pruned off disk', async () => {
    const { cfg, db, sysops, notifications, logger, deps } = makeHarness({ gitOps: poisonedGitOps() });

    const projectId = insertProject(db, { slug: 'reroll-pruned', type: 'static' });

    // A pre-existing "current" release, standing in for whatever is live right now.
    const liveRelease = path.join(cfg.appsDir, 'reroll-pruned', 'releases', '20200105_000000');
    fs.mkdirSync(liveRelease, { recursive: true });
    fs.mkdirSync(path.dirname(currentPath(cfg, 'reroll-pruned')), { recursive: true });
    fs.symlinkSync(liveRelease, currentPath(cfg, 'reroll-pruned'));

    // The rollback target's directory does NOT exist on disk (e.g. prune deleted it after this
    // deployment row's releasePath was recorded) — deliberately never created.
    const prunedRelease = path.join(cfg.appsDir, 'reroll-pruned', 'releases', '20200101_000000');

    const deploymentId = insertDeployment(db, {
      projectId,
      trigger: 'rollback',
      releasePath: prunedRelease,
      commitMessage: 'rollback to pruned release',
    });

    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('failed');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('failed');

    // current untouched — never pointed at the missing release
    expect(readCurrentTarget(cfg, 'reroll-pruned')).toBe(liveRelease);
    // activate/restart never ran
    expect(sysops.calls).toEqual([]);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.status).toBe('failed');
    // caught before activate ever ran — nothing was rolled back
    expect(notifications[0]?.rolledBack).toBeUndefined();
  });
});

describe('runDeploy — workers', () => {
  it('restarts every instance of every project worker after the runtime restart, sectioned between restart and health', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, sysops, logger, deps } = makeHarness();

    const projectId = insertProject(db, { slug: 'queue-app', type: 'static' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    db.insert(workers).values({ projectId, name: 'mailer', command: 'php artisan queue:work', processes: 2 }).run();

    const lines: string[] = [];
    logger.on('line', (l: string) => lines.push(l));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('success');
    expect(sysops.calls).toContain('unitAction restart shipway-worker-queue-app-mailer@1.service');
    expect(sysops.calls).toContain('unitAction restart shipway-worker-queue-app-mailer@2.service');

    const sections = lines.filter((l) => l.includes('==>')).map((l) => l.replace(/^\[[\d:]+\] ==> /, ''));
    expect(sections).toEqual([
      'resolve',
      'export',
      'shared',
      'env',
      'pre_deploy',
      'build',
      'permissions',
      'activate',
      'restart',
      'workers',
      'health',
      'post_deploy',
      'prune',
    ]);
  });

  it('restarts instances for every worker of the project, not just the first', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, sysops, logger, deps } = makeHarness();

    const projectId = insertProject(db, { slug: 'multi-worker', type: 'static' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    db.insert(workers).values({ projectId, name: 'mailer', command: 'php artisan queue:work', processes: 1 }).run();
    db.insert(workers).values({ projectId, name: 'reaper', command: 'php artisan schedule:work', processes: 1 }).run();

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('success');
    expect(sysops.calls).toContain('unitAction restart shipway-worker-multi-worker-mailer@1.service');
    expect(sysops.calls).toContain('unitAction restart shipway-worker-multi-worker-reaper@1.service');
  });

  it('skips the workers stage silently (no "workers" log section) when the project has no workers', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { db, logger, deps } = makeHarness();

    const projectId = insertProject(db, { slug: 'no-workers', type: 'static' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();

    const lines: string[] = [];
    logger.on('line', (l: string) => lines.push(l));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('success');
    const sections = lines.filter((l) => l.includes('==>')).map((l) => l.replace(/^\[[\d:]+\] ==> /, ''));
    expect(sections).not.toContain('workers');
  });

  it('a worker restart failure triggers rollback the same way a runtime restart failure would', async () => {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const failUnit = 'shipway-worker-queue-fail-mailer@1.service';
    const { cfg, db, notifications, logger, deps } = makeHarness({
      sysopsFactory: (cfg) => new FailingUnitActionSysOps(sysopsRoot(cfg), failUnit),
    });

    const projectId = insertProject(db, { slug: 'queue-fail', type: 'static' });
    db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    db.insert(workers).values({ projectId, name: 'mailer', command: 'php artisan queue:work', processes: 1 }).run();

    const prevReleaseDir = path.join(cfg.appsDir, 'queue-fail', 'releases', 'prev-release');
    fs.mkdirSync(prevReleaseDir, { recursive: true });
    fs.mkdirSync(path.dirname(currentPath(cfg, 'queue-fail')), { recursive: true });
    fs.symlinkSync(prevReleaseDir, currentPath(cfg, 'queue-fail'));

    const deploymentId = insertDeployment(db, { projectId, trigger: 'push' });
    const result = await runDeploy(deps, deploymentId, logger, new AbortController().signal);

    expect(result).toBe('failed');
    const row = getDeploymentRow(db, deploymentId);
    expect(row.status).toBe('failed');

    // rolled back to the previous release, same as a runtime restart failure would
    expect(readCurrentTarget(cfg, 'queue-fail')).toBe(prevReleaseDir);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.status).toBe('failed');
    expect(notifications[0]?.rolledBack).toBe(true);
  });
});


/**
 * The deploy log has to say what the notification did — a deploy that emailed the team and one that
 * emailed nobody used to produce byte-identical logs, which is what made a "no email arrived" report
 * impossible to answer after the fact.
 */
describe('runDeploy — notification summary in the deploy log', () => {
  /** A minimal static project ready to deploy, with `notify` replaced by `hook`. */
  async function harnessWithNotify(hook: () => Promise<string | void>) {
    const fixtureDir = tmpDir('shipway-notify-log-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const harness = makeHarness();
    const projectId = insertProject(harness.db, { slug: 'shop', type: 'static' });
    harness.db.update(projects).set({ repo: fileUrl(fixtureDir) }).where(eq(projects.id, projectId)).run();
    const deploymentId = insertDeployment(harness.db, { projectId, trigger: 'push' });

    harness.deps.notify = hook;

    const lines: string[] = [];
    harness.logger.on('line', (l: string) => lines.push(l));
    return { harness, deploymentId, lines };
  }

  it('writes the summary the notify hook returns as a log line', async () => {
    const { harness, deploymentId, lines } = await harnessWithNotify(() => Promise.resolve('notification: emailed 2 recipients'));

    const result = await runDeploy(harness.deps, deploymentId, harness.logger, new AbortController().signal);

    expect(result).toBe('success');
    expect(lines.some((line) => line.includes('notification: emailed 2 recipients'))).toBe(true);
  });

  it('writes a skip reason just as visibly as a success', async () => {
    const { harness, deploymentId, lines } = await harnessWithNotify(() =>
      Promise.resolve('notification: skipped (no recipients configured for this project)'),
    );

    await runDeploy(harness.deps, deploymentId, harness.logger, new AbortController().signal);

    expect(lines.some((line) => line.includes('notification: skipped (no recipients configured'))).toBe(true);
  });

  it('still logs a thrown notify as a failure, and the deploy still succeeds', async () => {
    const { harness, deploymentId, lines } = await harnessWithNotify(() => Promise.reject(new Error('mailer exploded')));

    const result = await runDeploy(harness.deps, deploymentId, harness.logger, new AbortController().signal);

    expect(result).toBe('success');
    expect(lines.some((line) => line.includes('notify failed: mailer exploded'))).toBe(true);
  });

  it('logs nothing extra when the hook returns void, so a bare stub stays silent', async () => {
    const { harness, deploymentId, lines } = await harnessWithNotify(() => Promise.resolve());

    await runDeploy(harness.deps, deploymentId, harness.logger, new AbortController().signal);

    expect(lines.some((line) => line.includes('notification:'))).toBe(false);
  });
});

describe('runDeploy — project options', () => {
  async function deployWith(options: object, status: number, extra: object = {}) {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    let checks = 0;
    const { cfg, db, logger, deps } = makeHarness({
      fetchHttp: () => {
        checks += 1;
        return Promise.resolve({ status });
      },
    });
    const projectId = insertProject(db, { slug: 'site', type: 'static', healthCheckPath: '/' });
    db.update(projects).set({ repo: fileUrl(fixtureDir), options, ...extra }).where(eq(projects.id, projectId)).run();
    for (let i = 1; i <= 6; i++) fs.mkdirSync(path.join(cfg.appsDir, 'site/releases', `2020010100000${String(i)}`), { recursive: true });
    const result = await runDeploy(deps, insertDeployment(db, { projectId, trigger: 'push' }), logger, new AbortController().signal);
    return { result, checks, releases: fs.readdirSync(path.join(cfg.appsDir, 'site/releases')).length };
  }

  it('checks as many times as asked, and keeps as many releases as asked', async () => {
    expect(await deployWith({ healthTries: 2 }, 500)).toMatchObject({ result: 'failed', checks: 2 });
    expect(await deployWith({ releasesToKeep: 3 }, 200)).toMatchObject({ result: 'success', checks: 1, releases: 3 });
  });

  it.each([
    ['a password it does not have', {}, 401, {}, 'failed', 5],
    ['its own password', {}, 401, { authEnabled: true }, 'success', 1],
    ['its own IP list', { allowedIps: ['10.0.0.0/8'] }, 403, {}, 'success', 1],
    ['its own maintenance page', { maintenance: true }, 503, {}, 'success', 0],
  ])('tells a broken site from one that answered with %s', async (_name, options, status, extra, result, checks) => {
    expect(await deployWith(options, status, extra)).toMatchObject({ result, checks });
  });
});

describe('runDeploy — time to start', () => {
  /** Deploys a node app over a previous release. `upAfterMs` is when it is up on the fake clock. */
  async function deployNode(input: {
    healthCheckPath: string | null;
    upAfterMs?: number;
    port?: number;
    options?: object;
    unitHealth?: (now: number) => UnitHealth | null;
    prepare?: (deps: PipelineDeps, controller: AbortController) => void;
  }) {
    const fixtureDir = tmpDir('shipway-pipeline-fixture');
    await makeFixtureRepo(fixtureDir, '<h1>v1</h1>\n');
    const { cfg, db, sysops, shell, logger, deps } = makeHarness();
    const controller = new AbortController();
    const now = deps.now as () => number;
    let tries = 0;
    const isUp = (): boolean => {
      tries += 1;
      return now() >= (input.upAfterMs ?? Infinity);
    };
    deps.probePort = () => Promise.resolve(isUp());
    deps.fetchHttp = () => (isUp() ? Promise.resolve({ status: 200 }) : Promise.reject(new Error('ECONNREFUSED')));
    sysops.unitHealth = () => Promise.resolve(input.unitHealth?.(now()) ?? null);
    input.prepare?.(deps, controller);

    const lines: string[] = [];
    logger.on('line', (l: string) => lines.push(l));
    const projectId = insertProject(db, {
      slug: 'slow',
      type: 'node',
      nodeVersion: '22',
      port: input.port ?? 58212,
      healthCheckPath: input.healthCheckPath,
      postDeployScript: 'echo done',
    });
    db.update(projects).set({ repo: fileUrl(fixtureDir), options: input.options ?? {} }).where(eq(projects.id, projectId)).run();
    const previous = path.join(cfg.appsDir, 'slow/releases/prev-release');
    fs.mkdirSync(previous, { recursive: true });
    fs.symlinkSync(previous, currentPath(cfg, 'slow'));

    const start = Date.now();
    const result = await runDeploy(deps, insertDeployment(db, { projectId, trigger: 'push' }), logger, controller.signal);
    return {
      result,
      tries,
      waitedMs: now(),
      realMs: Date.now() - start,
      rolledBack: readCurrentTarget(cfg, 'slow') === previous,
      postDeployRan: shell.calls.some((call) => call.cmd === 'echo done'),
      log: lines.join('\n'),
    };
  }

  describe.each([
    ['without a health check path', null],
    ['with a health check path', '/up'],
  ])('%s', (_name, healthCheckPath) => {
    it('deploys an app that needs more than a minute to come up, and goes on as soon as it is up', async () => {
      const deploy = await deployNode({ healthCheckPath, upAfterMs: 70_000 });
      expect(deploy).toMatchObject({ result: 'success', rolledBack: false, postDeployRan: true });
      expect(deploy.waitedMs).toBeLessThanOrEqual(73_000);
    });

    it('does not wait at all for an app that is already up', async () => {
      expect(await deployNode({ healthCheckPath, upAfterMs: 0 })).toMatchObject({ result: 'success', tries: 1, waitedMs: 0 });
    });

    it('rolls back an app that never comes up, when its time to start runs out', async () => {
      const deploy = await deployNode({ healthCheckPath });
      expect(deploy).toMatchObject({ result: 'failed', rolledBack: true, postDeployRan: false, waitedMs: 180_000 });
      expect(deploy.log).toContain('waiting up to 180s for');
      expect(deploy.log).toContain('ERROR: health check failed');

      expect(await deployNode({ healthCheckPath, options: { startTimeoutSec: 40 } })).toMatchObject({ result: 'failed', waitedMs: 40_000 });
    });

    it('stops at once when it is canceled during the wait', async () => {
      const deploy = await deployNode({
        healthCheckPath,
        prepare: (deps, controller) => {
          deps.now = undefined;
          // Canceled inside the pause between two tries.
          deps.sleep = (ms, signal) => {
            setTimeout(() => {
              controller.abort();
            }, 0);
            return realishSleep(ms * 100, signal);
          };
        },
      });
      expect(deploy).toMatchObject({ result: 'canceled', rolledBack: true, tries: 1, postDeployRan: false });
      expect(deploy.realMs).toBeLessThan(5000);
    });

    it('gives up early on an app that keeps crashing', async () => {
      // Two restarts are left from before this release: they are not its own.
      const deploy = await deployNode({ healthCheckPath, unitHealth: (now) => ({ failed: false, restarts: 2 + Math.floor(now / 4000) }) });
      expect(deploy).toMatchObject({ result: 'failed', rolledBack: true });
      expect(deploy.waitedMs).toBeGreaterThanOrEqual(15_000);
      expect(deploy.waitedMs).toBeLessThan(30_000);
      expect(deploy.log).toContain('the app keeps crashing: it was started again 5 times');

      expect(await deployNode({ healthCheckPath, unitHealth: () => ({ failed: true, restarts: 0 }) })).toMatchObject({ result: 'failed', tries: 1 });
    });

    it('keeps waiting for an app that exits a few times and then comes up', async () => {
      const unitHealth = (now: number): UnitHealth => ({ failed: false, restarts: Math.min(4, Math.floor(now / 4000)) });
      expect(await deployNode({ healthCheckPath, upAfterMs: 60_000, unitHealth })).toMatchObject({ result: 'success' });
    });
  });

  it('makes every try the project asked for, when they do not fit in its time to start', async () => {
    const options = { startTimeoutSec: 10, healthTries: 8, healthIntervalSec: 5 };
    expect(await deployNode({ healthCheckPath: '/up', options })).toMatchObject({ result: 'failed', tries: 8, waitedMs: 35_000 });
  });

  it('cancels a health request the app accepted and never answers', async () => {
    const deploy = await deployNode({
      healthCheckPath: '/up',
      prepare: (deps, controller) => {
        deps.fetchHttp = (_url, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
            setTimeout(() => {
              controller.abort();
            }, 0);
          });
      },
    });
    expect(deploy.result).toBe('canceled');
    expect(deploy.realMs).toBeLessThan(5000);
  });

  it('finds the port of a real server', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const deploy = await deployNode({
        healthCheckPath: null,
        port: (server.address() as AddressInfo).port,
        prepare: (deps) => {
          deps.probePort = undefined;
        },
      });
      expect(deploy.result).toBe('success');
    } finally {
      server.close();
    }
  });
});
