/** Addresses with dots in them (`klk.staging`): the parent becomes a base domain with a wildcard certificate. */
import { eq } from 'drizzle-orm';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { auditEvents, baseDomains, projects } from '../src/db/schema.js';
import { addressProblem, freeSlug, splitAddress } from '../src/lib/domain.js';
import { hostTakenBy } from '../src/services/addresses.js';
import { FakeDnsClient } from '../src/services/cloudflare.js';
import { rewriteEnvDomain } from '../src/services/projectclone.js';
import { DevSysOps } from '../src/sysops/dev.js';
import { createMember, OWNER_CREDENTIALS, sessionCookie, tmpDataDir, type BuildAppDeps } from './helpers.js';

const IP = '203.0.113.10';

/** Holds or refuses certificates, and refuses vhosts, as a test asks. */
class Host extends DevSysOps {
  certError: string | null = null;
  gate: Promise<void> = Promise.resolve();
  refuseVhost: string | null = null;

  override async issueWildcardCert(domain: string, email: string, token: string): Promise<void> {
    await this.gate;
    if (this.certError) throw new Error(this.certError);
    return super.issueWildcardCert(domain, email, token);
  }

  override async nginxTest(): Promise<{ ok: boolean; output: string }> {
    return this.refuseVhost ? { ok: false, output: this.refuseVhost } : { ok: true, output: '' };
  }

  hold(): () => void {
    let open = (): void => {};
    this.gate = new Promise((resolve) => { open = resolve; });
    return open;
  }
}

async function setup(deps: BuildAppDeps = {}, settings: object = {}) {
  const dataDir = tmpDataDir();
  const cfg = loadConfig({ SHIPWAY_DEV: '1', SHIPWAY_DATA_DIR: dataDir, SHIPWAY_APPS_DIR: path.join(dataDir, 'apps') });
  const root = path.join(dataDir, 'system');
  const host = new Host(root);
  const dns = new FakeDnsClient();
  const app: FastifyInstance = await buildApp(cfg, { sysops: host, dns: () => dns, ...deps });
  const cookie = sessionCookie(await app.inject({ method: 'POST', url: '/api/setup/admin', payload: OWNER_CREDENTIALS }));
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, as = cookie) => {
    const res = await app.inject({ method, url, headers: { cookie: as }, ...(payload ? { payload } : {}) });
    return { status: res.statusCode, body: res.body === '' ? null : (JSON.parse(res.body) as any) };
  };
  await call('PUT', '/api/settings', { base_domain: 'example.dev', server_ip: IP, acme_email: 'ops@example.com', cloudflare_token: 'cf-token-000000000000000000', ...settings });
  const create = async (slug: string, extra: object = {}, as = cookie) =>
    call('POST', '/api/projects', { name: slug, slug, repo: `acme/${slug.replaceAll('.', '-')}`, branch: 'main', type: 'static', ...extra }, as);
  const project = async (slug: string, extra: object = {}): Promise<number> => {
    const res = await create(slug, extra);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as number;
  };
  const move = (id: number, subdomain: string | null, extra: object = {}, as = cookie) => call('PATCH', `/api/projects/${id}/subdomain`, { subdomain, ...extra }, as);
  const view = async (id: number) => (await call('GET', `/api/projects/${id}/domains`)).body.builtIn as { host: string; pending: { host: string; status: string; error: string | null } | null };
  const row = (id: number) => app.db.select().from(projects).where(eq(projects.id, id)).get()!;
  const issued = () => host.calls.filter((entry) => entry.startsWith('issueWildcardCert'));
  const vhost = (slug: string) => fs.readFileSync(path.join(root, `etc/nginx/sites-available/shipway-${slug}.conf`), 'utf8');
  return { app, host, dns, cookie, call, create, project, move, view, row, issued, vhost, idle: () => app.domains.idle() };
}

describe('the shape of an address', () => {
  it('takes one to three labels of 1 to 63 characters', () => {
    for (const good of ['klk', 'klk.staging', 'a.b.c', 'x', '1.2', `${'a'.repeat(63)}.staging`]) expect(addressProblem(good), good).toBeNull();
    for (const bad of ['', '.', 'klk.', '.klk', 'a..b', 'a.b.c.d', '-a.b', 'a-.b', 'a.-b', 'A.b', 'a b', 'a_b', '*.staging', `${'a'.repeat(64)}.b`, 'a.b;c', 'a.b\n']) {
      expect(addressProblem(bad), JSON.stringify(bad)).not.toBeNull();
    }
  });

  it('splits off the first label', () => {
    expect(splitAddress('klk')).toEqual({ label: 'klk', parent: null });
    expect(splitAddress('a.b.c')).toEqual({ label: 'a', parent: 'b.c' });
  });

  it('makes a slug without dots that nothing else has', () => {
    expect(freeSlug('klk.staging', new Set())).toBe('klk-staging');
    expect(freeSlug('klk.staging', new Set(['klk-staging']))).toBe('klk-staging-2');
    expect(freeSlug(`${'a'.repeat(39)}.staging`, new Set())).toBe('a'.repeat(39));
  });

  it('leaves the addresses under the old one alone in the env', () => {
    const env = 'A=https://staging.x.dev\nB=https://klk.staging.x.dev\nC=.staging.x.dev\n';
    expect(rewriteEnvDomain(env, 'staging.x.dev', 'new.x.dev')).toBe('A=https://new.x.dev\nB=https://klk.staging.x.dev\nC=.new.x.dev\n');
  });
});

describe('moving to an address with a dot', () => {
  it('gets the certificate first, and moves the project when it is there', async () => {
    const t = await setup();
    const id = await t.project('klk');
    await t.call('PUT', `/api/projects/${id}/env`, { content: 'APP_URL=https://klk.example.dev\n' });
    const release = t.host.hold();

    const res = await t.move(id, 'klk.staging');
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body.project.pendingMove).toMatchObject({ host: 'klk.staging.example.dev', status: 'certificate' });
    // Nothing has moved: the old address still serves and nothing points at the new one.
    expect((await t.view(id)).host).toBe('klk.example.dev');
    expect(t.vhost('klk')).toContain('server_name klk.example.dev;');
    expect([...t.dns.records.keys()]).toEqual(['klk.example.dev']);

    release();
    await t.idle();
    expect(t.issued()).toEqual(['issueWildcardCert staging.example.dev ops@example.com']);
    expect(await t.view(id)).toMatchObject({
      host: 'klk.staging.example.dev',
      pending: null,
      finishedMove: { move: { previousDomain: 'klk.example.dev', domain: 'klk.staging.example.dev', created: true, oldRecordRemoved: true }, envRewritten: true },
    });
    expect(t.vhost('klk')).toContain('server_name klk.staging.example.dev;');
    expect(t.vhost('klk')).toContain('/etc/letsencrypt/live/staging.example.dev/');
    expect([...t.dns.records.entries()]).toEqual([['klk.staging.example.dev', IP]]);
    expect((await t.call('GET', `/api/projects/${id}/env`)).body.content).toBe('APP_URL=https://klk.staging.example.dev\n');
    expect(t.row(id)).toMatchObject({ slug: 'klk', subdomain: null });
    expect(t.app.db.select().from(auditEvents).all().map((event) => event.action)).toEqual(expect.arrayContaining(['project.subdomain.request', 'project.subdomain.update']));
  });

  it('reuses the certificate for the next one, at once', async () => {
    const t = await setup();
    await t.move(await t.project('klk'), 'klk.staging');
    await t.idle();
    const id = await t.project('shop');
    const res = await t.move(id, 'store.staging');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.move.domain).toBe('store.staging.example.dev');
    expect(t.issued()).toHaveLength(1);
    expect((await t.move(id, 'store.staging', { baseDomainId: null })).body.error).toBe('this project already uses that subdomain');
  });

  it('asks once when two projects want the same parent together', async () => {
    const t = await setup();
    const [a, b] = [await t.project('one'), await t.project('two')];
    const release = t.host.hold();
    const [first, second] = await Promise.all([t.move(a, 'one.staging'), t.move(b, 'two.staging')]);
    expect([first.status, second.status]).toEqual([202, 202]);
    // An address somebody is waiting for is taken.
    const c = await t.project('three');
    expect((await t.move(c, 'one.staging')).status).toBe(409);
    release();
    await t.idle();
    expect(t.issued()).toHaveLength(1);
    expect((await t.view(a)).host).toBe('one.staging.example.dev');
    expect((await t.view(b)).host).toBe('two.staging.example.dev');
  });

  it('stays where it is when the certificate fails, says why, and can be retried', async () => {
    const t = await setup();
    const id = await t.project('klk');
    t.host.certError = 'too many certificates already issued';
    await t.move(id, 'klk.staging');
    await t.idle();
    expect(await t.view(id)).toMatchObject({ host: 'klk.example.dev', pending: { status: 'failed', error: 'too many certificates already issued' } });

    t.host.certError = null;
    expect((await t.call('POST', `/api/projects/${id}/subdomain/retry`)).status).toBe(202);
    await t.idle();
    expect(await t.view(id)).toMatchObject({ host: 'klk.staging.example.dev', pending: null });
  });

  it('asking again after a failure is a retry too, and so is the retry in Settings', async () => {
    const t = await setup();
    const [a, b] = [await t.project('one'), await t.project('two')];
    t.host.certError = 'no';
    await t.move(a, 'one.staging');
    await t.move(b, 'two.qa');
    await t.idle();
    t.host.certError = null;
    expect((await t.move(a, 'one.staging')).status).toBe(202);
    const qa = t.app.db.select().from(baseDomains).where(eq(baseDomains.name, 'qa.example.dev')).get()!;
    expect((await t.call('POST', `/api/domains/${qa.id}/retry`)).status).toBe(200);
    await t.idle();
    expect((await t.view(a)).host).toBe('one.staging.example.dev');
    expect((await t.view(b)).host).toBe('two.qa.example.dev');
  });

  it('stays where it is when nginx or DNS refuses, and can be retried', async () => {
    const t = await setup();
    const id = await t.project('klk');
    t.host.refuseVhost = 'could not build server_names_hash';
    await t.move(id, 'klk.staging');
    await t.idle();
    const failed = await t.view(id);
    expect(failed).toMatchObject({ host: 'klk.example.dev', pending: { status: 'failed' } });
    expect(failed.pending!.error).toContain('longer than nginx on this server accepts');
    expect([...t.dns.records.keys()]).toEqual(['klk.example.dev']);
    expect(t.vhost('klk')).toContain('server_name klk.example.dev;');

    t.host.refuseVhost = null;
    await t.dns.createARecord('klk.staging.example.dev', '198.51.100.7');
    await t.call('POST', `/api/projects/${id}/subdomain/retry`);
    await t.idle();
    expect((await t.view(id)).pending!.error).toContain('198.51.100.7');
    await t.dns.deleteARecord('klk.staging.example.dev');
    await t.call('POST', `/api/projects/${id}/subdomain/retry`);
    await t.idle();
    expect((await t.view(id)).host).toBe('klk.staging.example.dev');
    expect(t.issued()).toHaveLength(1);
  });

  it('can be given up, and another move takes its place', async () => {
    const t = await setup();
    const id = await t.project('klk');
    const release = t.host.hold();
    await t.move(id, 'klk.staging');
    expect((await t.call('DELETE', `/api/projects/${id}/subdomain/pending`)).status).toBe(200);
    expect((await t.view(id)).pending).toBeNull();
    await t.move(id, 'klk.staging');
    expect((await t.move(id, 'other')).status).toBe(200);
    release();
    await t.idle();
    expect(await t.view(id)).toMatchObject({ host: 'other.example.dev', pending: null });
    expect((await t.call('DELETE', `/api/projects/${id}/subdomain/pending`)).status).toBe(409);
    expect((await t.call('POST', `/api/projects/${id}/subdomain/retry`)).status).toBe(409);
  });

  it('says it was interrupted after a restart', async () => {
    const t = await setup();
    const id = await t.project('klk');
    const release = t.host.hold();
    await t.move(id, 'klk.staging');
    t.app.domains.recover(t.app.db);
    expect((await t.view(id)).pending).toMatchObject({ status: 'failed', error: expect.stringContaining('restarted') });
    // The certificate was there, and the restart came before the move.
    t.app.db.update(baseDomains).set({ status: 'active', error: null }).run();
    t.app.domains.recover(t.app.db);
    expect((await t.view(id)).pending).toMatchObject({ status: 'failed', error: expect.stringContaining('restarted') });
    release();
    await t.idle();
  });

  it('works under another base domain with its own token, and three labels deep', async () => {
    const tokens: string[] = [];
    const t = await setup();
    const issue = t.host.issueWildcardCert.bind(t.host);
    t.host.issueWildcardCert = async (domain, email, token) => { tokens.push(token); return issue(domain, email, token); };
    const own = 'own-token-11111111111111111';
    const base = (await t.call('POST', '/api/domains', { name: 'client.com', token: own })).body.id as number;
    await t.idle();
    const id = await t.project('klk');
    expect((await t.move(id, 'api.klk.staging', { baseDomainId: base })).status).toBe(202);
    await t.idle();
    expect((await t.view(id)).host).toBe('api.klk.staging.client.com');
    expect(t.issued().at(-1)).toContain('klk.staging.client.com');
    expect(tokens).toEqual([own, own]);
  });

  it('refuses what is reserved, taken or not an address, and people who are not admins', async () => {
    const t = await setup();
    const id = await t.project('klk');
    for (const reserved of ['ship', 'mail', 'klk.ship', 'a.b.mail', 'klk.api']) expect(await t.move(id, reserved), reserved).toMatchObject({ status: 409, body: { error: 'this name is reserved' } });
    for (const bad of ['a..b', 'a.b.c.d', 'klk.', 'Klk.staging']) expect((await t.move(id, bad)).status, bad).toBe(400);
    const member = await createMember(t.app);
    expect((await t.move(id, 'klk.staging', {}, member.cookie)).status).toBe(403);
    expect((await t.call('POST', `/api/projects/${id}/subdomain/retry`, undefined, member.cookie)).status).toBe(403);
    expect((await t.call('DELETE', `/api/projects/${id}/subdomain/pending`, undefined, member.cookie)).status).toBe(403);
    expect(hostTakenBy(t.app.db, 'x.ship.example.dev')).toBe("Shipway's own pages");
    expect((await t.call('POST', '/api/domains', { name: 'mail.example.dev' })).status).toBe(409);
    expect(t.app.db.select().from(baseDomains).all()).toEqual([]);
  });

  it('says what is missing before it starts anything', async () => {
    const t = await setup({ findZone: async () => null });
    const id = await t.project('klk');
    const res = await t.move(id, 'klk.staging');
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('cannot see staging.example.dev');
    expect((await t.view(id)).pending).toBeNull();
  });

  it('is not left behind when the domain is removed, and the project can be deleted while it waits', async () => {
    const t = await setup();
    const [a, b] = [await t.project('one'), await t.project('two')];
    t.host.certError = 'no';
    await t.move(a, 'one.staging');
    await t.idle();
    const base = t.app.db.select().from(baseDomains).get()!;
    expect((await t.call('DELETE', `/api/domains/${base.id}`)).status).toBe(204);
    expect((await t.view(a)).pending).toBeNull();

    t.host.certError = null;
    const release = t.host.hold();
    await t.move(b, 'two.staging');
    expect((await t.call('DELETE', `/api/projects/${b}`, { confirmName: 'two' })).status).toBeLessThan(300);
    release();
    await t.idle();
    expect([...t.dns.records.keys()]).toEqual(['one.example.dev']);
  });
});

describe('a project at a nested address', () => {
  it('is cleaned up with its record, keeps its parent for others, and lends it to its clones', async () => {
    const t = await setup();
    const id = await t.project('klk');
    await t.move(id, 'klk.staging');
    await t.idle();
    const clone = await t.call('POST', `/api/projects/${id}/clone`, { name: 'Copy', slug: 'copy' });
    expect(clone.status, JSON.stringify(clone.body)).toBe(201);
    expect(clone.body).toMatchObject({ builtInDomain: 'copy.staging.example.dev', pendingMove: null });
    // `klk` on the main domain is another address.
    await t.project('shop');
    expect((await t.call('DELETE', `/api/projects/${id}`, { confirmName: 'klk' })).status).toBeLessThan(300);
    expect([...t.dns.records.keys()].sort()).toEqual(['copy.staging.example.dev', 'shop.example.dev']);
    expect(t.app.db.select().from(baseDomains).all()).toMatchObject([{ name: 'staging.example.dev', status: 'active' }]);
  });
});

describe('a new project at an address with a dot', () => {
  it('starts at a plain address and moves when the certificate is there', async () => {
    const t = await setup();
    const release = t.host.hold();
    const res = await t.create('klk.staging');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ slug: 'klk-staging', builtInDomain: 'klk-staging.example.dev', pendingMove: { host: 'klk.staging.example.dev', status: 'certificate' } });
    // The env that the page saves while the certificate is being made is not lost.
    await t.call('PUT', `/api/projects/${res.body.id}/env`, { content: 'APP_URL=https://klk.staging.example.dev\nX=1\n' });
    release();
    await t.idle();
    expect(await t.view(res.body.id)).toMatchObject({ host: 'klk.staging.example.dev', pending: null });
    expect((await t.call('GET', `/api/projects/${res.body.id}/env`)).body.content).toBe('APP_URL=https://klk.staging.example.dev\nX=1\n');
  });

  it('is there at once when the certificate already is, for members too', async () => {
    const t = await setup();
    await t.create('klk.staging');
    await t.idle();
    const member = await createMember(t.app);
    const res = await t.create('shop.staging', {}, member.cookie);
    expect(res.body).toMatchObject({ slug: 'shop-staging', subdomain: 'shop', builtInDomain: 'shop.staging.example.dev', pendingMove: null });
    expect((await t.create('shop.staging')).status).toBe(409);
    // The same first label is free on the main domain, and the other way round.
    expect((await t.create('shop')).body.builtInDomain).toBe('shop.example.dev');
    const base = t.app.db.select().from(baseDomains).get()!.id;
    expect((await t.create('blog')).status).toBe(201);
    expect((await t.create('blog', { baseDomainId: base })).body).toMatchObject({ slug: 'blog-2', builtInDomain: 'blog.staging.example.dev' });
  });

  it('needs an admin when a certificate has to be made', async () => {
    const t = await setup();
    const member = await createMember(t.app);
    const res = await t.create('klk.staging', {}, member.cookie);
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('admin');
    expect(t.app.db.select().from(projects).all()).toEqual([]);
    expect((await t.create('klk.ship')).status).toBe(409);
    expect((await t.create('klk.a.b.c')).status).toBe(400);
  });
});
