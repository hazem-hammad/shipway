/** Database backups: planned and asked for, what is kept, and putting one back. */
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { auditEvents, databaseBackups, databases, projectNotificationEvents, projects, users } from '../src/db/schema.js';
import { lastSlot } from '../src/services/backups.js';
import { makeDbAdmin, type DbAdmin, type DbAdminTarget } from '../src/services/dbprovision.js';
import { buildOwnerApp, createAdmin, createMember } from './helpers.js';

/** A database server that is a map from database to its contents. */
class FakeServer implements DbAdmin {
  contents = new Map<string, string>();
  users: string[] = [];
  failDump = '';
  /** An import of exactly this fails, and leaves the database half filled. */
  poison = 'nothing';
  async createDatabase(): Promise<void> {}
  async dropDatabase(): Promise<void> {}
  async testConnection(): Promise<void> {}
  async dumpSql(target: DbAdminTarget, name: string, file: string): Promise<void> {
    this.users.push(new URL(target.url).username);
    if (this.failDump) throw new Error(this.failDump);
    fs.writeFileSync(file, this.contents.get(name) ?? '');
  }
  async importSql(target: DbAdminTarget, name: string, file: string): Promise<void> {
    this.users.push(new URL(target.url).username);
    const sql = fs.readFileSync(file, 'utf8');
    if (this.contents.get(name) !== '') throw new Error('table already exists');
    this.contents.set(name, sql === this.poison ? 'half' : sql);
    if (sql === this.poison) throw new Error('syntax error at line 3');
  }
  async emptyDatabase(_target: DbAdminTarget, name: string): Promise<void> {
    this.contents.set(name, '');
  }
}

async function setup(freeBytes = 50 * 1024 ** 3) {
  const server = new FakeServer();
  const clock = { at: new Date(2026, 0, 14, 12, 0).getTime() };
  const hooks: string[] = [];
  const built = await buildOwnerApp({
    dbAdmin: server,
    queueRun: async () => {},
    fetchImpl: (async (_url: string, init: RequestInit) => (hooks.push(init.body as string), new Response('ok'))) as typeof fetch,
    backups: { now: () => clock.at, freeBytes: async () => freeBytes },
  });
  const { app } = built;
  const projectId = app.db.insert(projects).values({ name: 'Shop', slug: 'shop', repo: 'acme/shop', branch: 'main', type: 'php', notifyWebhookUrl: 'https://hooks.example.com/x' }).returning().get().id;
  const db = app.db.insert(databases).values({ projectId, engine: 'postgres', name: 'shop_db', username: 'shop_user', passwordEncrypted: app.secretBox.encrypt('pw') }).returning().get();
  server.contents.set('shop_db', 'version 1');
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, cookie = built.cookie) => {
    const res = await app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
    await app.backups.idle();
    return res;
  };
  return { ...built, server, clock, hooks, projectId, db, call, base: `/api/databases/${db.id}/backups` };
}

const rows = (app: FastifyInstance) => app.db.select().from(databaseBackups).orderBy(databaseBackups.id).all();
const files = (app: FastifyInstance) => fs.readdirSync(app.backups.dir);

describe('making a backup', () => {
  it('dumps as the database\'s own user into a file only Shipway can open', async () => {
    const { app, server, call, base } = await setup();
    const res = await call('POST', base);
    expect(res.statusCode).toBe(202);
    expect(rows(app)).toMatchObject([{ dbName: 'shop_db', kind: 'manual', status: 'success', createdBy: 'Ada Lovelace' }]);
    expect(server.users).toEqual(['shop_user']);

    const [name, ...rest] = files(app);
    expect(rest).toEqual([]); // nothing half-made is left
    const file = path.join(app.backups.dir, name!);
    expect(gunzipSync(fs.readFileSync(file)).toString()).toBe('version 1');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(app.backups.dir).mode & 0o777).toBe(0o700);
    expect(app.backups.dir.startsWith(app.cfg.dataDir)).toBe(true);
  });

  it('says why when it fails, and leaves no file', async () => {
    const { app, server, call, base } = await setup();
    server.failDump = 'pg_dump failed: connection refused';
    await call('POST', base);
    expect((await call('GET', base)).json()).toMatchObject({ busy: false, backups: [{ status: 'failed', error: 'pg_dump failed: connection refused', hasFile: false }] });
    expect(files(app)).toEqual([]);
  });

  it('does not fill the disk', async () => {
    const { app, server, call, base } = await setup(100 * 1024 ** 2);
    await call('POST', base);
    expect(rows(app)[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('not enough free disk space') as string });
    expect(server.users).toEqual([]);
  });

  it('refuses a second one while one is running', async () => {
    const { app, cookie, base } = await setup();
    const post = () => app.inject({ method: 'POST', url: base, headers: { cookie } });
    const [first, second] = await Promise.all([post(), post()]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([202, 409]);
    await app.backups.idle();
  });

  it('downloads what was saved, and says so in the audit log', async () => {
    const { app, cookie, call, base } = await setup();
    const { id } = (await call('POST', base)).json() as { id: number };
    const res = await app.inject({ method: 'GET', url: `/api/backups/${id}/download`, headers: { cookie } });
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="shop_db-[\d-]+\.sql\.gz"$/);
    expect(gunzipSync(res.rawPayload).toString()).toBe('version 1');
    expect(app.db.select().from(auditEvents).all().map((row) => row.action)).toEqual(expect.arrayContaining(['database.backup', 'database.backup.download']));
  });
});

describe('planned backups', () => {
  it('finds the last planned time', () => {
    const at = (...args: [number, number, number, number, number]) => new Date(...args).getTime();
    const now = at(2026, 0, 14, 12, 34); // a Wednesday
    expect(lastSlot({ frequency: 'hourly', hour: 0, weekday: 0 }, now)).toBe(at(2026, 0, 14, 12, 0));
    expect(lastSlot({ frequency: 'daily', hour: 3, weekday: 0 }, now)).toBe(at(2026, 0, 14, 3, 0));
    expect(lastSlot({ frequency: 'daily', hour: 20, weekday: 0 }, now)).toBe(at(2026, 0, 13, 20, 0));
    expect(lastSlot({ frequency: 'weekly', hour: 3, weekday: 0 }, now)).toBe(at(2026, 0, 11, 3, 0));
    expect(lastSlot({ frequency: 'weekly', hour: 20, weekday: 3 }, now)).toBe(at(2026, 0, 7, 20, 0));
    expect(lastSlot({ frequency: 'weekly', hour: 3, weekday: 3 }, now)).toBe(at(2026, 0, 14, 3, 0));
  });

  it('runs once at each planned time and keeps the newest', async () => {
    const { app, clock, call, base } = await setup();
    expect((await call('PUT', `${base}/schedule`, { frequency: 'daily', hour: 3, keep: 2 })).statusCode).toBe(200);
    await call('POST', base); // by hand: never deleted by the plan
    const tick = async () => { app.backups.tick(); await app.backups.idle(); };
    await tick();
    expect(rows(app)).toHaveLength(1);
    for (let day = 0; day < 4; day += 1) {
      clock.at += 86_400_000;
      await tick();
      await tick();
    }
    expect(rows(app).map((row) => row.kind)).toEqual(['manual', 'scheduled', 'scheduled']);
    expect(files(app)).toHaveLength(3);
    await call('PUT', `${base}/schedule`, { frequency: 'off' });
    clock.at += 86_400_000;
    await tick();
    expect(rows(app)).toHaveLength(3);
  });

  it('tells people once when they start failing', async () => {
    const { app, clock, server, hooks, projectId, call, base } = await setup();
    app.db.insert(projectNotificationEvents).values({ projectId, event: 'backup_failed' }).run();
    await call('PUT', `${base}/schedule`, { frequency: 'hourly' });
    server.failDump = 'disk on fire';
    for (let hour = 0; hour < 3; hour += 1) {
      clock.at += 3_600_000;
      app.backups.tick();
      await app.backups.idle();
    }
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toContain('disk on fire');
  });
});

describe('putting one back', () => {
  it('replaces the database after a backup of what it held', async () => {
    const { app, server, call, base } = await setup();
    const { id } = (await call('POST', base)).json() as { id: number };
    server.contents.set('shop_db', 'version 2');

    expect((await call('POST', `/api/backups/${id}/restore`, { confirmName: 'shop' })).statusCode).toBe(400);
    expect(server.contents.get('shop_db')).toBe('version 2');
    expect((await call('POST', `/api/backups/${id}/restore`, { confirmName: 'shop_db' })).statusCode).toBe(202);
    expect(server.contents.get('shop_db')).toBe('version 1');
    expect(new Set(server.users)).toEqual(new Set(['shop_user']));

    const safety = rows(app).find((row) => row.kind === 'safety')!;
    expect(gunzipSync(fs.readFileSync(app.backups.fileOf(safety)!)).toString()).toBe('version 2');
    expect((await call('GET', base)).json()).toMatchObject({ restore: { status: 'success', backupId: id, safetyBackupId: safety.id } });
  });

  it('puts the database back as it was when the restore fails', async () => {
    const { server, call, base } = await setup();
    server.contents.set('shop_db', 'broken dump');
    const { id } = (await call('POST', base)).json() as { id: number };
    server.contents.set('shop_db', 'version 2');
    server.poison = 'broken dump';
    await call('POST', `/api/backups/${id}/restore`, { confirmName: 'shop_db' });
    expect(server.contents.get('shop_db')).toBe('version 2');
    expect((await call('GET', base)).json()).toMatchObject({ restore: { status: 'put_back', error: 'syntax error at line 3' } });
  });

  it('touches nothing when the backup before it fails, or when the file is damaged', async () => {
    const { app, server, call, base } = await setup();
    const { id } = (await call('POST', base)).json() as { id: number };
    server.contents.set('shop_db', 'version 2');
    server.failDump = 'no';
    await call('POST', `/api/backups/${id}/restore`, { confirmName: 'shop_db' });
    expect(server.contents.get('shop_db')).toBe('version 2');
    expect((await call('GET', base)).json()).toMatchObject({ restore: { status: 'failed', error: expect.stringContaining('Nothing was changed') as string } });

    server.failDump = '';
    fs.writeFileSync(app.backups.fileOf(rows(app)[0]!)!, 'not a gzip file');
    await call('POST', `/api/backups/${id}/restore`, { confirmName: 'shop_db' });
    expect(server.contents.get('shop_db')).toBe('version 2');
  });

  it('says a restart of Shipway cut it short', async () => {
    const { app, db, call, base } = await setup();
    app.db.insert(databaseBackups).values({ databaseId: db.id, dbName: 'shop_db', engine: 'postgres', kind: 'manual', status: 'running', createdBy: 'x', startedAt: 1 }).run();
    fs.mkdirSync(app.backups.dir, { recursive: true });
    fs.writeFileSync(path.join(app.backups.dir, 'a.sql.gz.partial'), 'x');
    app.backups.recover();
    expect((await call('GET', base)).json()).toMatchObject({ backups: [{ status: 'failed', error: 'Shipway restarted while it was running' }] });
    expect(files(app)).toEqual([]);
  });
});

describe('who may', () => {
  it('lets a member back up and download, and only an admin restore or delete', async () => {
    const { app, call, base } = await setup();
    const { cookie } = await createMember(app);
    const admin = await createAdmin(app);
    const { id } = (await call('POST', base, undefined, cookie)).json() as { id: number };
    expect((await call('GET', `/api/backups/${id}/download`, undefined, cookie)).statusCode).toBe(200);
    expect((await call('POST', `/api/backups/${id}/restore`, { confirmName: 'shop_db' }, cookie)).statusCode).toBe(403);
    expect((await call('DELETE', `/api/backups/${id}`, undefined, cookie)).statusCode).toBe(403);
    expect((await call('GET', '/api/backups', undefined, cookie)).statusCode).toBe(403);
    expect((await call('DELETE', `/api/backups/${id}`, undefined, admin.cookie)).statusCode).toBe(204);
    expect(files(app)).toEqual([]);
  });

  it('hides them from a member without the project, and keeps those of a deleted database for the unscoped', async () => {
    const { app, db, call, base } = await setup();
    const { id } = (await call('POST', base)).json() as { id: number };
    const { cookie, userId } = await createMember(app);
    app.db.update(users).set({ projectAccess: 'selected' }).where(eq(users.id, userId)).run();
    for (const [method, url] of [['GET', base], ['POST', base], ['PUT', `${base}/schedule`], ['GET', `/api/backups/${id}/download`]] as const) {
      expect((await call(method, url, method === 'PUT' ? { frequency: 'off' } : undefined, cookie)).statusCode, url).toBe(404);
    }
    app.db.delete(databases).where(eq(databases.id, db.id)).run();
    expect((await call('GET', '/api/backups')).json()).toMatchObject([{ id, databaseId: null, dbName: 'shop_db', hasFile: true }]);
    expect((await call('POST', `/api/backups/${id}/restore`, { confirmName: 'shop_db' })).statusCode).toBe(409);
    expect((await call('GET', `/api/backups/${id}/download`)).statusCode).toBe(200);
    expect((await call('GET', `/api/backups/${id}/download`, undefined, cookie)).statusCode).toBe(404);
  });
});

describe('emptying a database before a restore', () => {
  it('drops what is inside a MySQL database, and never the database', async () => {
    const asked: string[] = [];
    const admin = makeDbAdmin({
      connectMysql: async () => ({
        end: async () => {},
        query: async (sql) => {
          asked.push(sql);
          if (sql.includes('.TABLES')) return [[{ name: 'orders', type: 'BASE TABLE' }, { name: 'odd`name', type: 'BASE TABLE' }, { name: 'totals', type: 'VIEW' }]];
          return sql.includes('.ROUTINES') ? [[{ name: 'f', type: 'FUNCTION' }]] : [[]];
        },
      }),
    });
    await admin.emptyDatabase({ engine: 'mysql', url: 'mysql://u:p@h:1' }, 'shop');
    expect(asked.filter((sql) => sql.startsWith('DROP'))).toEqual([
      'DROP TABLE IF EXISTS `shop`.`orders`', 'DROP TABLE IF EXISTS `shop`.`odd``name`', 'DROP VIEW IF EXISTS `shop`.`totals`', 'DROP FUNCTION IF EXISTS `shop`.`f`',
    ]);
  });

  it("drops nothing from a PostgreSQL database that holds another user's tables", async () => {
    const asked: string[] = [];
    const connect = (rows: object[]) => async (url: string) => (asked.push(url), { end: async () => {}, query: async (sql: string) => (asked.push(sql), { rows }) });
    const target = { engine: 'postgres', url: 'postgres://u:p@h:1' } as const;
    await expect(makeDbAdmin({ connectPg: connect([{ name: 'public.theirs' }]) }).emptyDatabase(target, 'shop')).rejects.toThrow('public.theirs belongs to another database user');
    expect(asked.some((sql) => sql.startsWith('DROP'))).toBe(false);
    await makeDbAdmin({ connectPg: connect([]) }).emptyDatabase(target, 'shop');
    expect(asked).toContain('postgres://u:p@h:1/shop');
    expect(asked.at(-1)).toBe('DROP OWNED BY CURRENT_USER CASCADE');
  });
});
