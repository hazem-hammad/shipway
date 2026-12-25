/** Whether each project runs on this server, as the project list and page say it. */
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { projects } from '../src/db/schema.js';
import { setSetting } from '../src/db/settings.js';
import { DevSysOps } from '../src/sysops/dev.js';
import { RealSysOps, parseUnitStates } from '../src/sysops/real.js';
import type { UnitState } from '../src/sysops/types.js';
import { buildOwnerApp, tmpDataDir } from './helpers.js';

const AT = Date.parse('2026-01-02T03:04:05Z');
const unit = (extra: Partial<UnitState> = {}): UnitState => ({
  active: 'active', sub: 'running', restarts: 0, activeSince: AT, inactiveSince: null, memBytes: null, cpuNanos: null, ...extra,
});

class FakeStates extends DevSysOps {
  states = new Map<string, UnitState>();
  reads: string[][] = [];
  unreadable = false;
  override async unitStates(units: readonly string[]) {
    this.reads.push([...units]);
    return this.unreadable ? null : new Map([...units].flatMap((name) => (this.states.has(name) ? [[name, this.states.get(name)!] as const] : [])));
  }
}

function add(app: FastifyInstance, slug: string, type: 'php' | 'node' | 'nextjs' | 'static', here = true, extra: Partial<typeof projects.$inferInsert> = {}): number {
  if (here) fs.mkdirSync(path.join(app.cfg.appsDir, slug, 'current'), { recursive: true });
  return app.db.insert(projects).values({ name: slug, slug, repo: `acme/${slug}`, branch: 'main', type, phpVersion: type === 'php' ? '8.3' : null, ...extra }).returning().get().id;
}

async function setup() {
  const sysops = new FakeStates(tmpDataDir());
  const built = await buildOwnerApp({ sysops, queueRun: async () => {} });
  built.app.cfg.appsDir = path.join(built.app.cfg.dataDir, 'apps');
  return { sysops, ...built };
}

describe('runtime of a project', () => {
  it('says what each project is doing, in one read for the whole list', async () => {
    const { app, cookie, sysops } = await setup();
    sysops.states.set('php8.3-fpm', unit());
    sysops.states.set('shipway-app-up.service', unit());
    sysops.states.set('shipway-app-off.service', unit({ active: 'inactive', sub: 'dead', inactiveSince: AT }));
    sysops.states.set('shipway-app-broken.service', unit({ active: 'failed', sub: 'failed', inactiveSince: AT }));
    sysops.states.set('shipway-app-loops.service', unit({ active: 'activating', sub: 'auto-restart', restarts: 40, inactiveSince: AT }));
    sysops.states.set('shipway-app-flaps.service', unit({ restarts: 9, activeSince: Date.now() - 1000 }));
    sysops.states.set('shipway-app-settled.service', unit({ restarts: 9 }));
    add(app, 'laravel', 'php');
    add(app, 'laravel-two', 'php');
    for (const slug of ['up', 'off', 'broken', 'loops', 'flaps', 'settled']) add(app, slug, 'node');
    add(app, 'site', 'static');
    add(app, 'elsewhere', 'node', false);

    const res = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } });
    const states = Object.fromEntries((res.json() as { slug: string; runtime: { state: string; since?: string } }[]).map((p) => [p.slug, p.runtime]));
    const since = '2026-01-02T03:04:05.000Z';
    expect(states).toEqual({
      laravel: { state: 'running', since },
      'laravel-two': { state: 'running', since },
      up: { state: 'running', since },
      off: { state: 'stopped', since },
      broken: { state: 'crashed', since },
      loops: { state: 'crashed', since },
      flaps: { state: 'crashed', since: expect.any(String) as string },
      settled: { state: 'running', since },
      site: { state: 'static' },
      elsewhere: { state: 'not_here' },
    });
    expect(sysops.reads).toHaveLength(1);
    expect(sysops.reads[0]!.filter((name) => name === 'php8.3-fpm')).toHaveLength(1);
    expect(sysops.reads[0]).not.toContain('shipway-app-elsewhere.service');
  });

  it('asks nothing of the system when no project is here', async () => {
    const { app, cookie, sysops } = await setup();
    const id = add(app, 'elsewhere', 'node', false);
    const res = await app.inject({ method: 'GET', url: `/api/projects/${id}`, headers: { cookie } });
    expect(res.json()).toMatchObject({ runtime: { state: 'not_here' } });
    expect(sysops.reads).toEqual([]);
  });

  it('still answers when the states cannot be read', async () => {
    const { app, cookie, sysops } = await setup();
    sysops.unreadable = true;
    const id = add(app, 'up', 'node');
    const res = await app.inject({ method: 'GET', url: `/api/projects/${id}`, headers: { cookie } });
    expect((res.json() as { runtime: unknown }).runtime).toEqual({ state: 'stopped' });
  });

  it('gives a token the address, repository, branch, auto-deploy flag and state, and no secret', async () => {
    const { app, cookie } = await setup();
    setSetting(app.db, 'base_domain', 'example.com');
    const id = add(app, 'shop', 'static', true, { autoDeploy: true, repo: 'acme/shop', repoUrl: 'https://me:hunter2@git.example.com/shop.git', notifyWebhookUrl: 'https://hooks.example.com/secret' });
    const made = await app.inject({ method: 'POST', url: '/api/tokens', headers: { cookie }, payload: { name: 'Board', scope: 'read' } });
    const headers = { authorization: `Bearer ${(made.json() as { token: string }).token}` };
    for (const url of [`/api/projects/${id}`, '/api/projects']) {
      const res = await app.inject({ method: 'GET', url, headers });
      const body = res.json() as unknown;
      expect(Array.isArray(body) ? body[0] : body).toMatchObject({
        url: 'https://shop.example.com', repo: 'acme/shop', repoUrl: 'https://git.example.com/shop.git', branch: 'main', autoDeploy: true, runtime: { state: 'static' },
      });
      expect(res.body).not.toMatch(/hunter2|hooks\.example/);
    }
  });
});

describe('reading many units at once', () => {
  const block = (extra: string) => `ActiveState=active\nSubState=running\nNRestarts=2\nActiveEnterTimestamp=@1767323045\nInactiveEnterTimestamp=\n${extra}`;
  const stdout = `${block('MemoryCurrent=1048576\nCPUUsageNSec=5000')}\n\n${block('MemoryCurrent=[not set]\nCPUUsageNSec=18446744073709551615')}\n`;

  it('reads each block for the unit asked for in that place', async () => {
    const calls: unknown[][] = [];
    const sysops = new RealSysOps((async (...args: unknown[]) => (calls.push(args), { stdout })) as never);
    const states = await sysops.unitStates(['shipway-app-a.service', 'nginx']);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('systemctl');
    expect(states!.get('shipway-app-a.service')).toEqual({ active: 'active', sub: 'running', restarts: 2, activeSince: 1767323045000, inactiveSince: null, memBytes: 1048576, cpuNanos: 5000 });
    expect(states!.get('nginx')).toMatchObject({ memBytes: null, cpuNanos: null });
  });

  it('gives nothing rather than one unit in the place of another', () => {
    expect(parseUnitStates(['a', 'b', 'c'], stdout)).toBeNull();
  });

  it("reads no unit that is not Shipway's or a service it watches", async () => {
    await expect(new RealSysOps((async () => ({ stdout: '' })) as never).unitStates(['ssh'])).rejects.toThrow('Invalid unit name');
  });
});
