/** Several base domains, and each project's own domains (`routes/domains.ts`, `services/domains.ts`). */
import { eq } from 'drizzle-orm';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { baseDomains, projectDomains, projects } from '../src/db/schema.js';
import { normalizeHost } from '../src/services/domains.js';
import { rewriteEnvDomain, rewriteEnvHost } from '../src/services/projectclone.js';
import { FakeDnsClient, findCloudflareZone } from '../src/services/cloudflare.js';
import { DevSysOps } from '../src/sysops/dev.js';
import { createMember, OWNER_CREDENTIALS, sessionCookie, tmpDataDir, type BuildAppDeps } from './helpers.js';

const IP = '203.0.113.10';
const TOKEN = 'cf-token-000000000000000000';

interface Ctx {
  app: FastifyInstance;
  cookie: string;
  sysops: DevSysOps;
  dns: FakeDnsClient;
  appsDir: string;
  call: (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, cookie?: string) => ReturnType<typeof request>;
  vhost: (slug: string) => string;
}

async function request(app: FastifyInstance, cookie: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const res = await app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
  return { status: res.statusCode, body: res.body === '' ? null : (JSON.parse(res.body) as any) };
}

async function setup(deps: BuildAppDeps = {}, makeSysOps = (root: string) => new DevSysOps(root)): Promise<Ctx> {
  const dataDir = tmpDataDir();
  const appsDir = path.join(dataDir, 'apps');
  const cfg = loadConfig({ SHIPWAY_DEV: '1', SHIPWAY_DATA_DIR: dataDir, SHIPWAY_APPS_DIR: appsDir });
  const root = path.join(dataDir, 'system');
  const sysops = makeSysOps(root);
  const dns = new FakeDnsClient();
  const app = await buildApp(cfg, { sysops, dns: () => dns, ...deps });
  const cookie = sessionCookie(await app.inject({ method: 'POST', url: '/api/setup/admin', payload: OWNER_CREDENTIALS }));
  const call: Ctx['call'] = (method, url, payload, as = cookie) => request(app, as, method, url, payload);
  await call('PUT', '/api/settings', { base_domain: 'apps.example.com', server_ip: IP, acme_email: 'ops@example.com', cloudflare_token: TOKEN });
  return { app, cookie, sysops, dns, appsDir, call, vhost: (slug) => fs.readFileSync(path.join(root, `etc/nginx/sites-available/shipway-${slug}.conf`), 'utf8') };
}

async function project(ctx: Ctx, slug: string, extra: object = {}): Promise<number> {
  const res = await ctx.call('POST', '/api/projects', { name: slug, slug, repo: `acme/${slug}`, branch: 'main', type: 'static', ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as number;
}

async function base(ctx: Ctx, name = 'client.com'): Promise<number> {
  const res = await ctx.call('POST', '/api/domains', { name });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await ctx.app.domains.idle();
  return res.body.id as number;
}

async function own(ctx: Ctx, id: number, host: string, mode: 'serve' | 'redirect' = 'serve'): Promise<number> {
  const res = await ctx.call('POST', `/api/projects/${id}/domains`, { host, mode });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await ctx.app.domains.idle();
  return (res.body.domains as { id: number; host: string }[]).find((row) => row.host === host)!.id;
}

describe('base domains', () => {
  it('gets a wildcard certificate and becomes usable for projects', async () => {
    const ctx = await setup();
    const added = await ctx.call('POST', '/api/domains', { name: 'https://Client.com/' });
    expect(added.body).toMatchObject({ name: 'client.com', status: 'pending', hasOwnToken: false });
    await ctx.app.domains.idle();

    expect(ctx.sysops.calls).toContain('issueWildcardCert client.com ops@example.com');
    const list = await ctx.call('GET', '/api/domains');
    expect(list.body.main).toMatchObject({ name: 'apps.example.com', projects: 0 });
    expect(list.body.others[0]).toMatchObject({ name: 'client.com', status: 'active', projects: 0 });
    expect(list.body.others[0].certExpiresAt).toBeGreaterThan(Date.now());

    const id = await project(ctx, 'shop', { baseDomainId: added.body.id });
    expect(ctx.vhost('shop')).toContain('server_name shop.client.com;');
    expect(ctx.vhost('shop')).toContain('/etc/letsencrypt/live/client.com/');
    expect(ctx.dns.records.has('shop.client.com')).toBe(true);
    expect((await ctx.call('GET', `/api/projects/${id}`)).body.domain).toBe('shop.client.com');
  });

  it('never returns the token of a domain, and says only that it has its own', async () => {
    const ctx = await setup();
    const secret = 'own-token-11111111111111111';
    const res = await ctx.call('POST', '/api/domains', { name: 'client.com', token: secret });
    expect(res.body.hasOwnToken).toBe(true);
    expect(JSON.stringify([res.body, (await ctx.call('GET', '/api/domains')).body])).not.toMatch(/own-token|tokenEncrypted/);
    expect(ctx.app.db.select().from(baseDomains).get()!.tokenEncrypted).not.toContain(secret);
    await ctx.app.domains.idle();
  });

  it('keeps the reason when the certificate fails, and can be retried', async () => {
    let fail = true;
    class Failing extends DevSysOps {
      override async issueWildcardCert(domain: string, email: string, token: string): Promise<void> {
        if (fail) throw new Error('DNS problem: no TXT record found');
        return super.issueWildcardCert(domain, email, token);
      }
    }
    const ctx = await setup({}, (root) => new Failing(root));
    const id = await base(ctx);
    expect((await ctx.call('GET', '/api/domains')).body.others[0]).toMatchObject({ status: 'failed', error: 'DNS problem: no TXT record found' });
    const refused = await ctx.call('POST', '/api/projects', { name: 'x', slug: 'x', repo: 'a/x', branch: 'main', type: 'static', baseDomainId: id });
    expect(refused.status).toBe(409);

    fail = false;
    expect((await ctx.call('POST', `/api/domains/${id}/retry`)).body.status).toBe('pending');
    await ctx.app.domains.idle();
    expect((await ctx.call('GET', '/api/domains')).body.others[0].status).toBe('active');
  });

  it('refuses a domain the token cannot see, a bad name, the main domain and a second copy', async () => {
    const ctx = await setup({ findZone: async (_token, host) => (host === 'client.com' ? { id: 'z', name: host } : null) });
    expect((await ctx.call('POST', '/api/domains', { name: 'unknown.com' })).body.error).toMatch(/cannot see unknown\.com/);
    for (const name of ['nope', '*.client.com', '-a.com', 'a b.com', 'a.com;x']) {
      expect((await ctx.call('POST', '/api/domains', { name })).status, name).toBe(400);
    }
    expect((await ctx.call('POST', '/api/domains', { name: 'apps.example.com' })).status).toBe(409);
    await base(ctx);
    expect((await ctx.call('POST', '/api/domains', { name: 'client.com' })).status).toBe(409);
  });

  it('is not removed while a project uses it, and its certificate goes with it', async () => {
    const ctx = await setup();
    const id = await base(ctx);
    const shop = await project(ctx, 'shop', { baseDomainId: id });
    expect((await ctx.call('DELETE', `/api/domains/${id}`)).body.error).toBe('still used by shop');
    await ctx.call('PATCH', `/api/projects/${shop}/subdomain`, { subdomain: null, baseDomainId: null });
    expect((await ctx.call('DELETE', `/api/domains/${id}`)).status).toBe(204);
    expect(ctx.sysops.calls).toContain('removeCert client.com');
  });

  it('can be the default for new projects', async () => {
    const ctx = await setup();
    const id = await base(ctx);
    expect((await ctx.call('PUT', '/api/domains/default', { id })).body.defaultId).toBe(id);
    const shop = await project(ctx, 'shop');
    expect((await ctx.call('GET', `/api/projects/${shop}`)).body.domain).toBe('shop.client.com');
    const main = await project(ctx, 'blog', { baseDomainId: null });
    expect((await ctx.call('GET', `/api/projects/${main}`)).body.domain).toBe('blog.apps.example.com');
  });

  it('moves a project between base domains, with its record and its env', async () => {
    const ctx = await setup();
    const id = await base(ctx);
    const shop = await project(ctx, 'shop');
    await ctx.call('PUT', `/api/projects/${shop}/env`, { content: 'APP_URL=https://shop.apps.example.com\n' });
    const moved = await ctx.call('PATCH', `/api/projects/${shop}/subdomain`, { subdomain: null, baseDomainId: id });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(ctx.vhost('shop')).toContain('server_name shop.client.com;');
    expect([...ctx.dns.records.keys()]).toEqual(['shop.client.com']);
    expect(JSON.stringify((await ctx.call('GET', `/api/projects/${shop}/env`)).body)).toContain('https://shop.client.com');
  });

  it('allows the same subdomain under two base domains, but not twice under one', async () => {
    const ctx = await setup();
    const id = await base(ctx);
    await project(ctx, 'shop');
    const other = await project(ctx, 'other', { baseDomainId: id });
    expect((await ctx.call('PATCH', `/api/projects/${other}/subdomain`, { subdomain: 'shop' })).status).toBe(200);
    expect((await ctx.call('PATCH', `/api/projects/${other}/subdomain`, { subdomain: 'shop', baseDomainId: null })).status).toBe(409);
  });

  it('keeps the main domain setting while projects are on it', async () => {
    const ctx = await setup();
    await project(ctx, 'shop');
    const res = await ctx.call('PUT', '/api/settings', { base_domain: 'new.com' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/1 project is on apps\.example\.com/);
    expect((await ctx.call('PUT', '/api/settings', { base_domain: 'apps.example.com', server_ip: IP })).status).toBe(200);
  });
});

describe("a project's own domains", () => {
  it('points it here, gets its certificate over HTTP and serves the project on it', async () => {
    const ctx = await setup();
    const id = await project(ctx, 'shop');
    await own(ctx, id, 'www.client.com');

    const view = (await ctx.call('GET', `/api/projects/${id}/domains`)).body;
    expect(view.main).toBe('shop.apps.example.com');
    expect(view.domains[0]).toMatchObject({ host: 'www.client.com', status: 'active', dnsRecord: 'created', certName: 'www.client.com', isMain: false });
    expect(ctx.dns.records.get('www.client.com')).toBe(IP);
    expect(ctx.sysops.calls).toContain('issueHostCert www.client.com ops@example.com');
    expect(ctx.vhost('shop')).toContain('/etc/letsencrypt/live/www.client.com/');
  });

  it('uses the wildcard certificate when the domain is under a base domain', async () => {
    const ctx = await setup();
    await base(ctx);
    const id = await project(ctx, 'shop');
    await own(ctx, id, 'store.client.com');
    await own(ctx, id, 'a.store.client.com');
    const rows = (await ctx.call('GET', `/api/projects/${id}/domains`)).body.domains;
    expect(rows.map((row: { certName: string }) => row.certName)).toEqual(['client.com', 'a.store.client.com']);
    expect(ctx.sysops.calls.filter((call) => call.startsWith('issueHostCert'))).toEqual(['issueHostCert a.store.client.com ops@example.com']);
  });

  it('asks for no certificate until the domain reaches this server, and says what to add', async () => {
    let reaches = false;
    const ctx = await setup({ reaches: async () => reaches, findZone: async () => null });
    const id = await project(ctx, 'shop');
    const domainId = await own(ctx, id, 'client.org');
    const row = (await ctx.call('GET', `/api/projects/${id}/domains`)).body.domains[0];
    expect(row).toMatchObject({ status: 'failed', dnsRecord: 'manual' });
    expect(row.error).toContain(`pointing at ${IP}`);
    expect(ctx.sysops.calls.some((call) => call.startsWith('issueHostCert'))).toBe(false);

    reaches = true;
    expect((await ctx.call('POST', `/api/projects/${id}/domains/${domainId}/retry`)).status).toBe(200);
    await ctx.app.domains.idle();
    expect((await ctx.call('GET', `/api/projects/${id}/domains`)).body.domains[0].status).toBe('active');
  });

  it('leaves a DNS record that points at another server alone', async () => {
    const ctx = await setup({ reaches: async () => false });
    await ctx.dns.createARecord('live.client.com', '198.51.100.7');
    const id = await project(ctx, 'shop');
    const domainId = await own(ctx, id, 'live.client.com');
    expect((await ctx.call('GET', `/api/projects/${id}/domains`)).body.domains[0].error).toContain('198.51.100.7');
    expect((await ctx.call('DELETE', `/api/projects/${id}/domains/${domainId}`)).status).toBe(200);
    expect(ctx.dns.records.get('live.client.com')).toBe('198.51.100.7');
  });

  it('refuses a domain that is already used, anywhere', async () => {
    const ctx = await setup();
    const shop = await project(ctx, 'shop');
    const blog = await project(ctx, 'blog');
    await own(ctx, shop, 'client.org');
    const add = async (host: string) => (await ctx.call('POST', `/api/projects/${blog}/domains`, { host })).body.error as string;
    expect(await add('client.org')).toContain('the project shop');
    expect(await add('shop.apps.example.com')).toContain('the project shop');
    expect(await add('ship.apps.example.com')).toContain("Shipway's own pages");
    expect(await add('blog.apps.example.com')).toContain('already the project');
  });

  it('becomes the main address: links, env and redirects follow, and go back when it is removed', async () => {
    const ctx = await setup();
    const id = await project(ctx, 'shop');
    await ctx.call('PUT', `/api/projects/${id}/env`, { content: 'APP_URL=https://shop.apps.example.com\nMAIL_FROM=hi@client.org\n' });
    const env = async () => JSON.stringify((await ctx.call('GET', `/api/projects/${id}/env`)).body);
    const domainId = await own(ctx, id, 'client.org');
    await own(ctx, id, 'www.client.org', 'redirect');

    const main = await ctx.call('PATCH', `/api/projects/${id}/domains/${domainId}`, { main: true });
    expect(main.body).toMatchObject({ main: 'client.org', envRewritten: true });
    expect((await ctx.call('GET', `/api/projects/${id}`)).body.domain).toBe('client.org');
    expect(await env()).toContain('APP_URL=https://client.org');
    expect(ctx.vhost('shop')).toContain('https://client.org$request_uri');

    expect((await ctx.call('PATCH', `/api/projects/${id}/domains/${domainId}`, { mode: 'redirect' })).status).toBe(409);
    expect((await ctx.call('PATCH', `/api/projects/${id}/domains/built-in`, { mode: 'redirect' })).body.builtIn.mode).toBe('redirect');

    const removed = await ctx.call('DELETE', `/api/projects/${id}/domains/${domainId}`);
    expect(removed.body).toMatchObject({ main: 'shop.apps.example.com', builtIn: { mode: 'serve' } });
    expect(await env()).toContain('APP_URL=https://shop.apps.example.com');
    expect(await env()).toContain('MAIL_FROM=hi@client.org');
    expect(ctx.dns.records.has('client.org')).toBe(false);
    expect(ctx.sysops.calls).toContain('removeCert client.org');
  });

  it('puts everything back when nginx refuses the change', async () => {
    let refuse = false;
    class Refusing extends DevSysOps {
      override async nginxTest(): Promise<{ ok: boolean; output: string }> {
        return refuse ? { ok: false, output: 'bad config' } : { ok: true, output: '' };
      }
    }
    const ctx = await setup({}, (root) => new Refusing(root));
    const id = await project(ctx, 'shop');
    const domainId = await own(ctx, id, 'client.org');
    const before = ctx.vhost('shop');
    refuse = true;
    expect((await ctx.call('DELETE', `/api/projects/${id}/domains/${domainId}`)).status).toBe(502);
    expect((await ctx.call('PATCH', `/api/projects/${id}/domains/${domainId}`, { main: true })).status).toBe(502);
    expect(ctx.app.db.select().from(projectDomains).all()).toMatchObject([{ id: domainId, host: 'client.org', isMain: false, status: 'active' }]);
    expect(ctx.vhost('shop')).toBe(before);
    expect(ctx.dns.records.has('client.org')).toBe(true);
  });

  it('a name nginx refuses is not left in its config, so other projects can still be changed', async () => {
    let ctx: Ctx;
    // Like nginx: every site is read, and one bad name anywhere fails the test.
    class Strict extends DevSysOps {
      override async nginxTest(): Promise<{ ok: boolean; output: string }> {
        const bad = ['shop', 'other'].some((slug) => { try { return ctx.vhost(slug).includes('too-long.org'); } catch { return false; } });
        return bad ? { ok: false, output: 'could not build server_names_hash' } : { ok: true, output: '' };
      }
    }
    ctx = await setup({}, (root) => new Strict(root));
    const id = await project(ctx, 'shop');
    const other = await project(ctx, 'other');
    const domainId = await own(ctx, id, 'too-long.org');
    expect((await ctx.call('GET', `/api/projects/${id}/domains`)).body.domains[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('DEPLOYMENT.md') });
    expect(ctx.vhost('shop')).not.toContain('too-long.org');
    expect((await ctx.call('PATCH', `/api/projects/${other}`, { options: { noindex: true } })).status).toBe(200);
    expect((await ctx.call('PATCH', `/api/projects/${id}`, { options: { noindex: true } })).status).toBe(200);
    expect((await ctx.call('DELETE', `/api/projects/${id}/domains/${domainId}`)).status).toBe(200);
  });

  it('never takes a base domain\'s certificate with it', async () => {
    const ctx = await setup();
    await base(ctx);
    const id = await project(ctx, 'shop');
    const domainId = await own(ctx, id, 'client.com');
    expect((await ctx.call('DELETE', `/api/projects/${id}/domains/${domainId}`)).status).toBe(200);
    await own(ctx, id, 'client.com');
    expect((await ctx.call('DELETE', `/api/projects/${id}`, { confirmName: 'shop' })).status).toBeLessThan(300);
    expect(ctx.sysops.calls).not.toContain('removeCert client.com');
  });

  it('a project is not deleted while one of its domains is being set up', async () => {
    const ctx = await setup();
    const id = await project(ctx, 'shop');
    await own(ctx, id, 'client.org');
    ctx.app.db.update(projectDomains).set({ status: 'pending' }).run();
    expect((await ctx.call('DELETE', `/api/projects/${id}`, { confirmName: 'shop' })).status).toBe(409);
  });

  it('is cleaned up with its project', async () => {
    const ctx = await setup();
    const id = await project(ctx, 'shop');
    await own(ctx, id, 'client.org');
    const res = await ctx.call('DELETE', `/api/projects/${id}`, { confirmName: 'shop' });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(ctx.app.db.select().from(projectDomains).all()).toEqual([]);
    expect(ctx.dns.records.size).toBe(0);
    expect(ctx.sysops.calls).toContain('removeCert client.org');
  });

  it('is not copied to a clone, and neither is its address', async () => {
    const ctx = await setup();
    const id = await project(ctx, 'shop');
    await ctx.call('PUT', `/api/projects/${id}/env`, { content: 'APP_URL=https://shop.apps.example.com\n' });
    const domainId = await own(ctx, id, 'client.org');
    await ctx.call('PATCH', `/api/projects/${id}/domains/${domainId}`, { main: true });
    const res = await ctx.call('POST', `/api/projects/${id}/clone`, { name: 'Copy', slug: 'copy' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const copy = ctx.app.db.select().from(projects).where(eq(projects.slug, 'copy')).get()!;
    expect((await ctx.call('GET', `/api/projects/${copy.id}/domains`)).body).toMatchObject({ main: 'copy.apps.example.com', domains: [] });
    expect(JSON.stringify((await ctx.call('GET', `/api/projects/${copy.id}/env`)).body)).toContain('https://copy.apps.example.com');
  });

  it('is changed by admins only, and marked as interrupted after a restart', async () => {
    const ctx = await setup();
    const id = await project(ctx, 'shop');
    const domainId = await own(ctx, id, 'client.org');
    const member = await createMember(ctx.app);
    for (const [method, url] of [
      ['POST', '/api/domains'],
      ['PUT', '/api/domains/default'],
      ['POST', `/api/projects/${id}/domains`],
      ['PATCH', `/api/projects/${id}/domains/built-in`],
      ['PATCH', `/api/projects/${id}/domains/${domainId}`],
      ['DELETE', `/api/projects/${id}/domains/${domainId}`],
    ] as const) {
      expect((await ctx.call(method, url, { main: true }, member.cookie)).status, url).toBeGreaterThanOrEqual(403);
    }
    ctx.app.db.update(projectDomains).set({ status: 'pending' }).run();
    ctx.app.domains.recover(ctx.app.db);
    expect(ctx.app.db.select().from(projectDomains).get()).toMatchObject({ status: 'failed', error: expect.stringContaining('restarted') });
  });
});

describe('domain helpers', () => {
  it('cleans up what people paste', () => {
    expect(normalizeHost(' HTTPS://Shop.Example.com/a?b ')).toBe('shop.example.com');
    expect(normalizeHost('example.com.')).toBe('example.com');
  });

  it('rewrites whole host names only', () => {
    expect(rewriteEnvDomain('A=shop.x.com\nB=myshop.x.com\nC=a@shop.x.com', 'shop.x.com', 'new.x.com')).toBe('A=new.x.com\nB=myshop.x.com\nC=a@new.x.com');
    expect(rewriteEnvHost('A=https://x.com/p\nB=me@x.com\nC=api.x.com\nD=.x.com\nE=x.com.eg\nF=https://x.com.', 'x.com', 's.y.io')).toBe(
      'A=https://s.y.io/p\nB=me@x.com\nC=api.x.com\nD=.s.y.io\nE=x.com.eg\nF=https://s.y.io.',
    );
  });

  it('walks up to the zone a host is in', async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      const name = new URL(url).searchParams.get('name')!;
      asked.push(name);
      return new Response(JSON.stringify({ success: true, result: name === 'client.com' ? [{ id: 'z1', name }] : [] }));
    }) as unknown as typeof fetch;
    expect(await findCloudflareZone(TOKEN, 'a.b.client.com', fetchImpl)).toEqual({ id: 'z1', name: 'client.com' });
    expect(asked).toEqual(['a.b.client.com', 'b.client.com', 'client.com']);
    expect(await findCloudflareZone(TOKEN, 'other.org', fetchImpl)).toBeNull();
  });
});
