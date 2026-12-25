/** Previews of pull requests: who gets one, what it may see, and that it goes away. */
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditEvents, deployments, projectPreviews, projects } from '../src/db/schema.js';
import { setSetting } from '../src/db/settings.js';
import { setUserProjectAccess } from '../src/lib/projectaccess.js';
import { previewSlug } from '../src/services/previews.js';
import { DevSysOps } from '../src/sysops/dev.js';
import { buildOwnerApp, createMember } from './helpers.js';

const SECRET = 'hook-secret';
const SHA = 'a'.repeat(40);

type ProjectValues = Partial<typeof projects.$inferInsert>;

async function setup(values: ProjectValues = {}, deps: Parameters<typeof buildOwnerApp>[0] = {}) {
  const built = await buildOwnerApp({ queueRun: async () => {}, ...deps });
  const { app, cookie } = built;
  app.cfg.appsDir = path.join(app.cfg.dataDir, 'apps');
  app.cfg.logsDir = path.join(app.cfg.dataDir, 'logs');
  setSetting(app.db, 'base_domain', 'example.com');
  setSetting(app.db, 'server_ip', '1.2.3.4');
  setSetting(app.db, 'github_app', { appId: 1, privateKey: 'x', webhookSecret: SECRET });
  const parent = app.db
    .insert(projects)
    .values({
      name: 'Shop', slug: 'shop', repo: 'acme/shop', branch: 'main', type: 'node', nodeVersion: '22', port: 3001, startCmd: 'npm start', autoDeploy: true,
      previewEnabled: true, preDeployScript: 'migrate-live', postDeployScript: 'tell-everyone', notifyWebhookUrl: 'https://hooks.example.com/x',
      envEncrypted: app.secretBox.encrypt('STRIPE_KEY=live-secret\nDB_PASSWORD=hunter2'), ...values,
    })
    .returning()
    .get();
  const send = async (event: string, body: object) => {
    const payload = JSON.stringify(body);
    const signature = `sha256=${createHmac('sha256', SECRET).update(payload).digest('hex')}`;
    const res = await app.inject({ method: 'POST', url: '/api/webhooks/github', headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': signature }, payload });
    await app.previews.idle();
    return res.json() as { ignored?: boolean; reason?: string; previews?: number[] };
  };
  const pull = (action: string, number = 7, over: { headRepo?: string; base?: string; branch?: string } = {}) =>
    send('pull_request', {
      action,
      number,
      pull_request: { title: `Change ${String(number)}`, head: { ref: over.branch ?? `feature-${String(number)}`, sha: SHA, repo: { full_name: over.headRepo ?? 'acme/shop' } }, base: { ref: over.base ?? 'main' } },
      repository: { full_name: 'acme/shop' },
    });
  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, as = cookie) =>
    app.inject({ method, url, headers: { cookie: as }, ...(payload ? { payload } : {}) });
  const behind = () => app.db.select().from(projects).where(eq(projects.previewOf, parent.id)).all();
  return { ...built, parent, send, pull, call, behind, base: `/api/projects/${String(parent.id)}/previews` };
}

/** The installed unit, wherever dev mode keeps its copy of the system's files. */
function unitOf(app: FastifyInstance, slug: string): string {
  const name = `shipway-app-${slug}.service`;
  const found = (fs.readdirSync(app.cfg.dataDir, { recursive: true }) as string[]).find((file) => file.endsWith(name));
  return fs.readFileSync(path.join(app.cfg.dataDir, found!), 'utf8');
}

describe('a pull request', () => {
  it("gets a preview with its own address and port and none of the project's settings", async () => {
    const { app, pull, behind, parent, call, base } = await setup();
    expect(await pull('opened')).toEqual({ previews: [parent.id] });
    const [preview] = behind();
    expect(preview).toMatchObject({ slug: 'shop-pr-7', branch: 'feature-7', type: 'node', autoDeploy: false, envEncrypted: null, preDeployScript: null, postDeployScript: null, notifyWebhookUrl: null, smtpMode: 'none', sharedPaths: [] });
    expect(preview!.port).not.toBe(3001);
    expect(preview!.options).toMatchObject({ noindex: true, memoryMaxMb: 1024, cpuQuotaPct: 100 });
    expect(app.db.select().from(deployments).all()).toMatchObject([{ projectId: preview!.id, branch: 'feature-7', commitSha: SHA, commitMessage: 'Change 7' }]);

    const body: unknown = (await call('GET', base)).json();
    expect(body).toMatchObject({ enabled: true, limit: 3, refusal: null, envSet: false, projectEnvKeys: ['STRIPE_KEY', 'DB_PASSWORD'], previews: [{ prNumber: 7, status: 'active', url: 'https://shop-pr-7.example.com', projectId: preview!.id }] });
    expect(JSON.stringify(body)).not.toMatch(/live-secret|hunter2/);
  });

  it('is deployed again on a push, with the preview settings of now', async () => {
    const { app, pull, behind, call, base } = await setup();
    await pull('opened');
    await call('PUT', `${base}/env`, { envText: 'APP_URL={{PREVIEW_URL}}\nMODE=preview' });
    await pull('synchronize');
    expect(behind()).toHaveLength(1);
    expect(app.secretBox.decrypt(behind()[0]!.envEncrypted!)).toBe('APP_URL=https://shop-pr-7.example.com\nMODE=preview');
    expect(app.db.select().from(deployments).all()).toHaveLength(2);
    await pull('edited');
    expect(app.db.select().from(deployments).all()).toHaveLength(2);
  });

  it('loses it when it closes, with everything the preview had', async () => {
    const { app, pull, behind } = await setup();
    await pull('opened');
    const dir = path.join(app.cfg.appsDir, 'shop-pr-7');
    expect(fs.existsSync(dir)).toBe(true);
    await pull('closed');
    expect(behind()).toEqual([]);
    expect(app.db.select().from(projectPreviews).all()).toEqual([]);
    expect(app.db.select().from(deployments).all()).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
    expect(app.db.select().from(auditEvents).all().map((row) => row.action)).toEqual(expect.arrayContaining(['preview.create', 'preview.remove']));
  });

  it('stops a deployment that is still running before it is removed', async () => {
    const seen: string[] = [];
    const { app, pull, behind } = await setup({}, {
      queueRun: (id, signal) => new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          setTimeout(() => {
            seen.push(app.db.select().from(deployments).where(eq(deployments.id, id)).get() ? 'stopped first' : 'already gone');
            resolve();
          }, 80);
        });
      }),
    });
    await pull('opened');
    await pull('closed');
    expect(seen).toEqual(['stopped first']);
    expect(behind()).toEqual([]);
  });

  it('gets none from a fork, into another branch, or with previews off', async () => {
    const { app, pull, parent, behind } = await setup();
    expect(await pull('opened', 1, { headRepo: 'stranger/shop' })).toMatchObject({ ignored: true, reason: expect.stringContaining('fork') as string });
    expect(await pull('opened', 2, { base: 'develop' })).toMatchObject({ ignored: true });
    app.db.update(projects).set({ previewEnabled: false }).where(eq(projects.id, parent.id)).run();
    expect(await pull('opened', 3)).toMatchObject({ ignored: true });
    expect(behind()).toEqual([]);
  });

  it('waits when the project has as many as it may', async () => {
    const { app, pull, behind } = await setup({ previewLimit: 1 });
    await pull('opened', 1);
    await pull('opened', 2);
    expect(behind()).toHaveLength(1);
    expect(app.db.select().from(projectPreviews).all()).toMatchObject([{ status: 'active' }, { status: 'waiting', reason: expect.stringContaining('1 previews at once') as string }]);
    await pull('closed', 1);
    await pull('synchronize', 2);
    expect(behind()).toMatchObject([{ slug: 'shop-pr-2' }]);
  });

  it('says why when the preview cannot be made, and leaves nothing', async () => {
    const { app, pull, behind } = await setup();
    app.db.insert(projects).values({ name: 'Other', slug: 'shop-pr-7', repo: 'a/b', branch: 'main', type: 'static' }).run();
    await pull('opened');
    expect(behind()).toEqual([]);
    expect(app.db.select().from(projectPreviews).all()).toMatchObject([{ status: 'failed', reason: 'another project is already called shop-pr-7' }]);
  });

  it('is not deployed by the push that comes with it', async () => {
    const { app, pull, send } = await setup();
    await pull('opened');
    const before = app.db.select().from(deployments).all().length;
    await send('push', { ref: 'refs/heads/feature-7', after: SHA, repository: { full_name: 'acme/shop' }, head_commit: { message: 'x' } });
    expect(app.db.select().from(deployments).all()).toHaveLength(before);
  });
});

describe('what a project may have', () => {
  it('refuses PHP and plain Git addresses with the reason', async () => {
    const php = await setup({ type: 'php', phpVersion: '8.3', previewEnabled: false });
    const res = await php.call('PUT', php.base, { enabled: true });
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toContain('share one PHP service');
    const git = await setup({ repoUrl: 'https://git.example.com/a.git', previewEnabled: false });
    expect((await git.call('PUT', git.base, { enabled: true })).statusCode).toBe(409);
  });

  it('is switched by an admin only, and off removes them all', async () => {
    const { app, pull, call, base, behind } = await setup();
    const member = await createMember(app);
    expect((await call('PUT', base, { enabled: false }, member.cookie)).statusCode).toBe(403);
    await pull('opened');
    expect((await call('PUT', base, { enabled: false })).statusCode).toBe(200);
    await app.previews.idle();
    expect(behind()).toEqual([]);
  });

  it('goes with its project', async () => {
    const { app, pull, call, parent } = await setup();
    await pull('opened');
    expect((await call('DELETE', `/api/projects/${String(parent.id)}`, { confirmName: 'shop' })).statusCode).toBe(204);
    expect(app.db.select().from(projects).all()).toEqual([]);
    expect(fs.existsSync(path.join(app.cfg.appsDir, 'shop-pr-7'))).toBe(false);
  });
});

describe('a preview as a project', () => {
  it("is not listed, follows its project's access and is changed only there", async () => {
    const { app, pull, call, behind, parent, base } = await setup();
    await pull('opened');
    const url = `/api/projects/${String(behind()[0]!.id)}`;
    expect(((await call('GET', '/api/projects')).json() as unknown[]).length).toBe(1);

    const member = await createMember(app);
    setUserProjectAccess(app.db, member.userId, 'selected', []);
    expect((await call('GET', url, undefined, member.cookie)).statusCode).toBe(404);
    setUserProjectAccess(app.db, member.userId, 'selected', [parent.id]);
    expect((await call('GET', url, undefined, member.cookie)).json()).toMatchObject({ previewOf: parent.id });

    expect((await call('POST', `${url}/deploy`)).statusCode).toBe(202);
    expect((await call('PATCH', url, { startCmd: 'x' })).statusCode).toBe(409);
    expect((await call('POST', `${url}/workers`, { name: 'w', command: 'x' })).statusCode).toBe(409);
    expect((await call('DELETE', url, { confirmName: 'shop-pr-7' })).statusCode).toBe(409);
    expect((await call('DELETE', `${base}/7`)).statusCode).toBe(204);
    expect(behind()).toEqual([]);
  });

  it('runs as a user of its own that sees no other project', async () => {
    const { app, pull } = await setup();
    await pull('opened');
    const unit = unitOf(app, 'shop-pr-7');
    expect(unit).not.toContain('User=deployer');
    for (const line of ['DynamicUser=yes', 'TemporaryFileSystem=/var/deploy:ro', 'ProtectSystem=strict', 'NoNewPrivileges=yes', 'MemoryMax=1024M']) expect(unit).toContain(`${line}\n`);
    expect(unit).toMatch(/InaccessiblePaths=-\S+\/shop-pr-7\/repo -\/var\/lib\/shipway /);
  });

  it('keeps its slug inside the limit', () => {
    expect(previewSlug('shop', 12)).toBe('shop-pr-12');
    const long = previewSlug(`${'a'.repeat(33)}-bbbbbb`, 123);
    expect(long).toBe(`${'a'.repeat(33)}-pr-123`);
    expect(long.length).toBeLessThanOrEqual(40);
  });
});

describe('building one', () => {
  /** Runs the real pipeline, with git replaced by a folder of files. */
  async function deploy(buildCmd: string) {
    const { app, pull, call, base, behind } = await setup({ type: 'static', buildCmd, port: null }, {
      queueRun: undefined,
      gitOps: {
        fetchBranchTip: async () => ({ sha: SHA, message: 'x' }),
        exportRelease: async (_dir, _sha, releaseDir) => {
          fs.mkdirSync(releaseDir, { recursive: true });
          fs.writeFileSync(path.join(releaseDir, 'index.html'), 'hi');
        },
        listRemoteBranches: async () => ({ branches: [], defaultBranch: null }),
      },
    });
    app.github = () => ({ getInstallationToken: async () => 't' }) as never;
    await call('PUT', `${base}/env`, { envText: "GREETING=it's me" });
    await pull('opened');
    const id = behind()[0]!.id;
    while (app.queue.isBusy(id)) await new Promise((resolve) => setTimeout(resolve, 20));
    const row = app.db.select().from(deployments).where(eq(deployments.projectId, id)).get()!;
    return { row, log: fs.readFileSync(row.logPath!, 'utf8'), calls: (app.sysops as DevSysOps).calls };
  }

  it("runs the scripts closed off, with the preview's settings and none of the project's", async () => {
    const { row, log, calls } = await deploy('echo "says $GREETING"; echo "stripe [$STRIPE_KEY]"');
    expect(log).toContain("says it's me");
    expect(log).toContain('stripe []');
    expect(row.status).toBe('success');
    expect(calls).toContainEqual(expect.stringMatching(/^projectRun shop-pr-7 node:22 releases\/\d{8}_\d{6} ro$/));
  });

  it('refuses a link that leads out of the release', async () => {
    const { row, log } = await deploy('ln -s ../../../shop/shared/.env settings.txt');
    expect(row.status).toBe('failed');
    expect(log).toContain('the link settings.txt leads out of the release');
  });
});
