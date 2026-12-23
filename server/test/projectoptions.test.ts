/** A project's options, watch paths, deploy hook, logs and process (`routes/runtime.ts` and friends). */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { deployments, projects } from '../src/db/schema.js';
import { DEFAULT_PROJECT_OPTIONS } from '../src/lib/projectoptions.js';
import { matchesWatchPaths, pushedFiles, skipsDeploy } from '../src/lib/watchpaths.js';
import { FakeDnsClient } from '../src/services/cloudflare.js';
import { DevSysOps } from '../src/sysops/dev.js';
import { createMember, OWNER_CREDENTIALS, sessionCookie, tmpDataDir } from './helpers.js';

async function setup(type = 'node') {
  const dataDir = tmpDataDir();
  const appsDir = path.join(dataDir, 'apps');
  const root = path.join(dataDir, 'system');
  const sysops = new DevSysOps(root);
  const dns = new FakeDnsClient();
  const app = await buildApp(loadConfig({ SHIPWAY_DEV: '1', SHIPWAY_DATA_DIR: dataDir, SHIPWAY_APPS_DIR: appsDir }), {
    sysops,
    dns: () => dns,
    queueRun: async () => undefined,
  });
  const cookie = sessionCookie(await app.inject({ method: 'POST', url: '/api/setup/admin', payload: OWNER_CREDENTIALS }));
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, as = cookie) => {
    const res = await app.inject({ method, url, headers: { cookie: as }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.body === '' ? null : (JSON.parse(res.body) as any) };
  };
  await call('PUT', '/api/settings', { base_domain: 'apps.example.com', server_ip: '203.0.113.10', acme_email: 'ops@example.com' });
  const created = await call('POST', '/api/projects', { name: 'Shop', slug: 'shop', repo: 'acme/shop', branch: 'main', type });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.id as number;
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
  return { app, call, id, sysops, appsDir, vhost: () => read('etc/nginx/sites-available/shipway-shop.conf'), unit: () => read('etc/systemd/system/shipway-app-shop.service') };
}

const queued = (app: FastifyInstance) => app.db.select().from(deployments).all().length;

describe('options', () => {
  it('start at their defaults, and a change keeps the others', async () => {
    const { call, id, vhost } = await setup('php');
    expect((await call('GET', `/api/projects/${id}`)).body.options).toEqual(DEFAULT_PROJECT_OPTIONS);

    await call('PATCH', `/api/projects/${id}`, { options: { noindex: true, releasesToKeep: 9 } });
    const res = await call('PATCH', `/api/projects/${id}`, { options: { maxUploadMb: 50 } });
    expect(res.body.options).toEqual({ ...DEFAULT_PROJECT_OPTIONS, noindex: true, releasesToKeep: 9, maxUploadMb: 50 });
    expect(vhost()).toContain('client_max_body_size 50m');
    expect(vhost()).toMatch(/X-Robots-Tag/);
  });

  it('are not kept when nginx refuses them', async () => {
    const { call, id, sysops } = await setup('php');
    const works = sysops.nginxTest.bind(sysops);
    sysops.nginxTest = async () => ({ ok: false, output: 'bad config' });
    expect((await call('PATCH', `/api/projects/${id}`, { name: 'Renamed', options: { maintenance: true } })).status).toBe(502);
    sysops.nginxTest = works;
    const after = (await call('GET', `/api/projects/${id}`)).body;
    expect(after.options.maintenance).toBe(false);
    expect(after.name).toBe('Shop');
  });

  it('never send PHP a limit of their own, which would stay for the next project', async () => {
    const { call, id, vhost } = await setup('php');
    await call('PATCH', `/api/projects/${id}`, { options: { maxUploadMb: 50, requestTimeoutSec: 90 } });
    expect(vhost()).toContain('client_max_body_size 50m;');
    expect(vhost()).toContain('fastcgi_read_timeout 90s;');
    expect(vhost()).not.toContain('PHP_VALUE');
  });

  it('put a limit on the process, and take it off again', async () => {
    const { call, id, unit } = await setup();
    await call('PATCH', `/api/projects/${id}`, { options: { memoryMaxMb: 512, cpuQuotaPct: 150 } });
    expect(unit()).toContain('MemoryMax=512M');
    expect(unit()).toContain('CPUQuota=150%');
    await call('PATCH', `/api/projects/${id}`, { options: { memoryMaxMb: null, cpuQuotaPct: null } });
    expect(unit()).not.toMatch(/MemoryMax|CPUQuota/);
  });

  it('refuse values that would break nginx or leave the repository', async () => {
    const { call, id } = await setup();
    for (const options of [
      { rootDir: '../other' },
      { rootDir: '/etc' },
      { allowedIps: ['1.2.3.4; deny all'] },
      { allowedIps: ['300.1.1.1'] },
      { redirects: [{ from: '/a', to: '/b;\n}', permanent: true }] },
      { maxUploadMb: 0 },
      { releasesToKeep: 0 },
    ]) {
      expect((await call('PATCH', `/api/projects/${id}`, { options })).status, JSON.stringify(options)).toBe(400);
    }
  });

  it('are copied to a clone', async () => {
    const { call, id } = await setup();
    await call('PATCH', `/api/projects/${id}`, { options: { rootDir: 'apps/web' } });
    await call('POST', `/api/projects/${id}/deploy-hook`);
    const clone = await call('POST', `/api/projects/${id}/clone`, { name: 'Copy', slug: 'copy' });
    expect(clone.status, JSON.stringify(clone.body)).toBe(201);
    const list = (await call('GET', '/api/projects')).body as { slug: string; options: object; hasDeployHook: boolean }[];
    expect(list.find((item) => item.slug === 'copy')).toMatchObject({ options: { rootDir: 'apps/web' }, hasDeployHook: false });
  });
});

describe('watch paths', () => {
  it('the last pattern that matches decides', () => {
    expect(matchesWatchPaths([], ['a'])).toBe(true);
    expect(matchesWatchPaths(['apps/web/**'], ['apps/web/src/a.ts'])).toBe(true);
    expect(matchesWatchPaths(['apps/web/'], ['apps/api/a.ts'])).toBe(false);
    expect(matchesWatchPaths(['*.md'], ['docs/a.md'])).toBe(false);
    expect(matchesWatchPaths(['**/*.md'], ['docs/a.md', 'x'])).toBe(true);
    expect(matchesWatchPaths(['!docs/**'], ['docs/a.md'])).toBe(false);
    expect(matchesWatchPaths(['!docs/**'], ['docs/a.md', 'src/a.ts'])).toBe(true);
    expect(matchesWatchPaths(['a+b(1).ts'], ['a+b(1).ts'])).toBe(true);
  });

  it('deploys when the push does not say which files changed', () => {
    const commit = { added: ['a'], modified: ['b'], removed: [] };
    expect(pushedFiles({ commits: [commit] })).toEqual(['a', 'b']);
    expect(pushedFiles({ commits: [] })).toBeNull();
    expect(pushedFiles({ commits: [{ id: 1 }] })).toBeNull();
    expect(pushedFiles({ forced: true, commits: [commit] })).toBeNull();
    expect(pushedFiles({ commits: [commit], total_commits_count: 40 })).toBeNull();
    expect(skipsDeploy('docs [Skip Deploy]')).toBe(true);
    expect(skipsDeploy(undefined)).toBe(false);
  });
});

describe('deploy hook', () => {
  it('deploys without a session, for its own branch and watched files only', async () => {
    const { app, call, id } = await setup();
    const made = await call('POST', `/api/projects/${id}/deploy-hook`);
    expect(made.status).toBe(201);
    const url = made.body.path as string;
    const secret = url.split('/').pop()!;
    expect(app.db.select().from(projects).get()!.deployHookHash).not.toContain(secret);
    expect(JSON.stringify((await call('GET', `/api/projects/${id}`)).body)).not.toContain('deployHookHash');

    const hit = async (payload?: string, type?: string) => {
      const res = await app.inject({ method: 'POST', url, ...(payload === undefined ? {} : { payload }), ...(type ? { headers: { 'content-type': type } } : {}) });
      return { status: res.statusCode, body: res.json() as Record<string, unknown> };
    };
    expect((await hit()).status).toBe(202);
    expect((await hit('a=b', 'application/x-www-form-urlencoded')).status).toBe(202);
    expect(queued(app)).toBeGreaterThan(0);

    expect((await hit(JSON.stringify({ ref: 'refs/heads/dev' }), 'application/json')).body.reason).toBe('another branch');
    await call('PATCH', `/api/projects/${id}`, { options: { watchPaths: ['src/**'] } });
    const push = (file: string, message = 'x') => JSON.stringify({ ref: 'refs/heads/main', commits: [{ message, added: [], modified: [file], removed: [] }] });
    expect((await hit(push('docs/a.md'), 'application/json')).body.reason).toBe('no watched file changed');
    expect((await hit(push('src/a.ts', '[skip deploy]'), 'application/json')).body.ignored).toBe(true);
    expect((await hit(push('src/a.ts'), 'application/json')).status).toBe(202);
  });

  it('stops working when it is replaced or removed, and is made by admins only', async () => {
    const { app, call, id } = await setup();
    const member = await createMember(app);
    expect((await call('POST', `/api/projects/${id}/deploy-hook`, undefined, member.cookie)).status).toBeGreaterThanOrEqual(403);
    const first = (await call('POST', `/api/projects/${id}/deploy-hook`)).body.path as string;
    const second = (await call('POST', `/api/projects/${id}/deploy-hook`)).body.path as string;
    expect((await app.inject({ method: 'POST', url: first })).statusCode).toBe(404);
    expect((await call('DELETE', `/api/projects/${id}/deploy-hook`)).status).toBe(204);
    expect((await app.inject({ method: 'POST', url: second })).statusCode).toBe(404);
  });
});

describe('logs and process', () => {
  it('reads the logs of a Laravel project, newest first, and never through a link', async () => {
    const { call, id, appsDir } = await setup('php');
    const dir = path.join(appsDir, 'shop/shared/storage/logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'laravel-2026-12-22.log'), 'old\n');
    fs.writeFileSync(path.join(dir, 'laravel-2026-12-23.log'), Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n') + '\n');
    fs.writeFileSync(path.join(appsDir, 'secret'), 'top secret');
    fs.symlinkSync(path.join(appsDir, 'secret'), path.join(dir, 'link.log'));

    const res = await call('GET', `/api/projects/${id}/logs?lines=10`);
    const labels = (res.body.sources as { label: string }[]).map((source) => source.label);
    expect(labels.slice(0, 3)).toEqual(['link.log', 'laravel-2026-12-23.log', 'laravel-2026-12-22.log']);
    const today = await call('GET', `/api/projects/${id}/logs?lines=10&source=file:laravel-2026-12-23.log`);
    expect((today.body.content as string).split('\n')).toHaveLength(10);
    expect(today.body.content).toMatch(/line 49$/);
    const link = await call('GET', `/api/projects/${id}/logs?source=file:link.log`);
    expect(link.body).toMatchObject({ content: '', problem: 'This log could not be read.' });
    expect((await call('GET', `/api/projects/${id}/logs?source=file:../../../secret`)).status).toBe(404);
  });

  it('starts, stops and restarts a deployed process only', async () => {
    const { call, id, sysops, appsDir } = await setup();
    expect((await call('POST', `/api/projects/${id}/process/restart`)).status).toBe(409);
    fs.mkdirSync(path.join(appsDir, 'shop/current'), { recursive: true });
    expect((await call('POST', `/api/projects/${id}/process/restart`)).status).toBe(200);
    expect(sysops.calls.some((entry) => entry.includes('restart') && entry.includes('shipway-app-shop'))).toBe(true);
    expect((await call('POST', `/api/projects/${id}/process/kill`)).status).toBe(404);
    expect((await call('GET', `/api/projects/${id}/process`)).body.status).toBeDefined();
  });
});
