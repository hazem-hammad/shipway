/** Alerts for a project that goes down, one per outage, and what each project uses. */
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditEvents, deployments, projectAlerts, projectNotificationEvents, projectNotificationRecipients, projectUsage, projects, workers } from '../src/db/schema.js';
import { setSetting } from '../src/db/settings.js';
import { saveMailConfig } from '../src/services/mailer.js';
import type { SiteAnswer } from '../src/services/projectwatch.js';
import { thinOut } from '../src/routes/usage.js';
import { DevSysOps } from '../src/sysops/dev.js';
import type { UnitState } from '../src/sysops/types.js';
import { buildOwnerApp, createMember, tmpDataDir } from './helpers.js';

const UP: UnitState = { active: 'active', sub: 'running', restarts: 0, activeSince: 1, inactiveSince: null, memBytes: 1000, cpuNanos: 0 };
const FAILED: UnitState = { ...UP, active: 'failed', sub: 'failed' };
const OFF: UnitState = { ...UP, active: 'inactive', sub: 'dead' };

class FakeStates extends DevSysOps {
  states = new Map<string, UnitState>();
  asked: string[] = [];
  override async unitStates(units: readonly string[]) {
    this.asked = [...units];
    return new Map(units.map((unit) => [unit, this.states.get(unit) ?? UP] as const));
  }
}

const APP = 'shipway-app-shop.service';
const WORKER = 'shipway-worker-shop-queue@1.service';

async function setup() {
  const sysops = new FakeStates(tmpDataDir());
  const clock = { at: Date.now() };
  const site = { answer: { status: 200 } as SiteAnswer, asked: [] as string[] };
  const mail: { to: string; subject: string; text: string }[] = [];
  const hooks: string[] = [];
  const built = await buildOwnerApp({
    sysops,
    queueRun: async () => {},
    fetchImpl: (async (_url: string, init: RequestInit) => {
      hooks.push((JSON.parse(init.body as string) as { text: string }).text);
      return new Response('ok');
    }) as typeof fetch,
    projectWatch: {
      intervalMs: 1e9,
      now: () => clock.at,
      diskUsage: async () => 5000,
      checkSite: async (host, where) => {
        site.asked.push(`${host}${where}`);
        return site.answer;
      },
      mailTransportFactory: () => ({ sendMail: async (message: { to: string; subject: string; text: string }) => (mail.push(message), { messageId: 'x' }) }) as never,
    },
  });
  const { app } = built;
  setSetting(app.db, 'base_domain', 'example.com');
  app.cfg.appsDir = path.join(app.cfg.dataDir, 'apps');
  saveMailConfig(app.db, app.secretBox, { driver: 'smtp', host: 'smtp.example.com', port: 587, secure: false, fromAddress: 'shipway@example.com' });
  const ticks = async (count: number) => {
    for (let i = 0; i < count; i += 1) {
      clock.at += 60_000;
      await app.projectWatch!.tick();
    }
  };
  return { ...built, sysops, clock, site, mail, hooks, ticks };
}

function addProject(app: FastifyInstance, extra: Partial<typeof projects.$inferInsert> = {}, here = true): number {
  const slug = extra.slug ?? 'shop';
  if (here) fs.mkdirSync(path.join(app.cfg.appsDir, slug, 'current'), { recursive: true });
  const id = app.db.insert(projects).values({ name: slug, slug, repo: 'acme/shop', branch: 'main', type: 'node', notifyWebhookUrl: 'https://hooks.example.com/x', ...extra }).returning().get().id;
  app.db.insert(projectNotificationRecipients).values({ projectId: id, email: 'ops@example.com' }).run();
  for (const event of ['project_down', 'project_recovered']) app.db.insert(projectNotificationEvents).values({ projectId: id, event }).run();
  return id;
}

const alertsOf = (app: FastifyInstance) => app.db.select().from(projectAlerts).all();

describe('outages', () => {
  it('tells people once when the app fails, and once when it is back', async () => {
    const { app, sysops, mail, hooks, ticks } = await setup();
    addProject(app);
    await ticks(3);
    expect(hooks).toEqual([]);

    sysops.states.set(APP, FAILED);
    await ticks(1);
    expect(hooks).toEqual([]); // one look may be a restart in progress
    await ticks(10);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toContain('[shop] The app is down');
    expect(mail.map((m) => [m.to, m.subject])).toEqual([['ops@example.com', '[shop] The app is down']]);
    expect(mail[0]!.text).toContain('https://ship.example.com/projects/');

    sysops.states.set(APP, UP);
    await ticks(6);
    expect(hooks).toHaveLength(2);
    expect(hooks[1]).toMatch(/The app is back.*down for \d+ min/);
    expect(mail).toHaveLength(2);
    expect(alertsOf(app)).toEqual([]);
    const audit = app.db.select().from(auditEvents).where(eq(auditEvents.actorName, 'system')).all();
    expect(audit.map((row) => row.action)).toEqual(['project.down', 'project.recovered']);
    expect(JSON.stringify(audit)).not.toMatch(/hooks\.example|ops@/);
    await app.close();
  });

  it('calls a worker that keeps restarting by its name, however long each run lasts', async () => {
    const { app, sysops, hooks, ticks } = await setup();
    const id = addProject(app, { type: 'php', phpVersion: '8.3' });
    app.db.insert(workers).values({ projectId: id, name: 'queue', command: 'php artisan queue:work', processes: 1 }).run();
    for (let restarts = 0; restarts < 12; restarts += 1) {
      // Looked at while it happens to be up, each time.
      sysops.states.set(WORKER, { ...UP, restarts });
      await ticks(1);
    }
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toContain('The queue worker "queue" keeps restarting');
    await ticks(5);
    expect(hooks).toHaveLength(2);
    expect(hooks[1]).toContain('is back');
    await app.close();
  });

  it('does not call a worker that is recycled now and then broken', async () => {
    const { app, sysops, hooks, ticks } = await setup();
    const id = addProject(app);
    app.db.insert(workers).values({ projectId: id, name: 'queue', command: 'node worker.js', processes: 1 }).run();
    for (let restarts = 0; restarts < 5; restarts += 1) {
      sysops.states.set(WORKER, { ...UP, restarts });
      await ticks(30);
    }
    expect(hooks).toEqual([]);
    await app.close();
  });

  it('repeats nothing after Shipway itself restarts, and still says when it is over', async () => {
    const { app, sysops, hooks, ticks } = await setup();
    const id = addProject(app);
    app.db.insert(projectAlerts).values({ projectId: id, part: 'app', kind: 'down', since: Date.now() - 7_200_000 }).run();
    sysops.states.set(APP, FAILED);
    await ticks(5);
    expect(hooks).toEqual([]);
    sysops.states.set(APP, UP);
    await ticks(5);
    expect(hooks).toHaveLength(1);
    await app.close();
  });

  it('says nothing about a project somebody stopped, and closes its outage quietly', async () => {
    const { app, sysops, site, hooks, ticks } = await setup();
    const id = addProject(app);
    app.db.insert(projectAlerts).values({ projectId: id, part: 'app', kind: 'down', since: 1 }).run();
    sysops.states.set(APP, OFF);
    site.answer = { status: 502 };
    await ticks(10);
    expect(hooks).toEqual([]);
    expect(alertsOf(app)).toEqual([]);
    await app.close();
  });

  it('judges nothing while a deploy is running', async () => {
    const { app, sysops, site, hooks, ticks } = await setup();
    const id = addProject(app);
    app.db.insert(deployments).values({ projectId: id, status: 'running', trigger: 'manual' }).run();
    sysops.states.set(APP, FAILED);
    site.answer = { status: 502 };
    await ticks(6);
    expect(hooks).toEqual([]);
    await app.close();
  });

  it('never watches a project this server only has the settings of', async () => {
    const { app, sysops, site, hooks, ticks } = await setup();
    const id = addProject(app, {}, false);
    app.db.insert(workers).values({ projectId: id, name: 'queue', command: 'node worker.js', processes: 1 }).run();
    site.answer = { error: 'refused' };
    await ticks(6);
    expect([hooks, sysops.asked, site.asked]).toEqual([[], [], []]);
    expect(app.db.select().from(projectUsage).all()).toEqual([]);
    await app.close();
  });
});

describe('the site itself', () => {
  it('is down after three bad answers and back after two good ones', async () => {
    const { app, cookie, site, hooks, ticks } = await setup();
    const id = addProject(app, { type: 'php', phpVersion: '8.3', healthCheckPath: '/up' });
    site.answer = { status: 500 };
    await ticks(2);
    expect(hooks).toEqual([]);
    await ticks(4);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toContain('https://shop.example.com is not working: it answers with an error (500)');
    expect(site.asked[0]).toBe('shop.example.com/up');
    const page = await app.inject({ method: 'GET', url: `/api/projects/${id}`, headers: { cookie } });
    expect(page.json()).toMatchObject({ runtime: { state: 'crashed' } });

    site.answer = { status: 404 }; // an answer of the site's own
    await ticks(3);
    expect(hooks).toHaveLength(2);
    await app.close();
  });

  it('is not a second outage when the app is what broke, and is not asked in maintenance', async () => {
    const { app, sysops, site, hooks, ticks } = await setup();
    addProject(app);
    addProject(app, { slug: 'paused', type: 'static', options: { maintenance: true } });
    sysops.states.set(APP, FAILED);
    site.answer = { status: 502 };
    await ticks(8);
    expect(hooks).toHaveLength(1);
    expect(site.asked).toEqual([]);
    await app.close();
  });
});

describe('usage', () => {
  it('measures CPU between samples, adds up a project\'s processes, and keeps a week', async () => {
    const { app, cookie, sysops, clock, ticks } = await setup();
    const id = addProject(app);
    app.db.insert(workers).values({ projectId: id, name: 'queue', command: 'node worker.js', processes: 1 }).run();
    app.db.insert(projectUsage).values({ projectId: id, at: clock.at - 8 * 86_400_000, memBytes: 1 }).run();
    await ticks(5);
    // Half a core for five minutes, over two processes.
    for (const unit of [APP, WORKER]) sysops.states.set(unit, { ...UP, cpuNanos: 75e9 });
    await ticks(1);

    const res = await app.inject({ method: 'GET', url: `/api/projects/${id}/usage?hours=1`, headers: { cookie } });
    const body = res.json() as { measured: string; now: unknown; history: unknown[] };
    expect(body.measured).toBe('app');
    expect(body.history).toHaveLength(2);
    expect(body.history[0]).toMatchObject({ cpuPct: null });
    expect(body.now).toMatchObject({ cpuPct: 50, memBytes: 2000, diskBytes: 5000 });
    expect(app.db.select().from(projectUsage).all()).toHaveLength(2);
    await app.close();
  });

  it('is closed to a member who was not given the project', async () => {
    const { app } = await setup();
    const id = addProject(app);
    const { cookie, userId } = await createMember(app);
    const { users } = await import('../src/db/schema.js');
    app.db.update(users).set({ projectAccess: 'selected' }).where(eq(users.id, userId)).run();
    expect((await app.inject({ method: 'GET', url: `/api/projects/${id}/usage`, headers: { cookie } })).statusCode).toBe(404);
    await app.close();
  });

  it('keeps the peak when there are too many points to draw', () => {
    const samples = Array.from({ length: 1000 }, (_, i) => ({ at: i, cpuPct: i === 501 ? 99 : 1, memBytes: null, diskBytes: 1 }));
    const thin = thinOut(samples);
    expect(thin.length).toBeLessThanOrEqual(240);
    expect(Math.max(...thin.map((row) => row.cpuPct!))).toBe(99);
    expect(thin.at(-1)!.at).toBe(999);
  });
});
