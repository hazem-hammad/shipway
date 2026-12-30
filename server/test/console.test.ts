/** The terminal of a project: who may open it, what a command sees, and how it ends. */
import { eq } from 'drizzle-orm';
import * as fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { auditEvents, projects, users } from '../src/db/schema.js';
import { setSetting } from '../src/db/settings.js';
import { isOwnOrigin } from '../src/routes/console.js';
import type { ConsoleLimits, ConsoleMessage } from '../src/services/console.js';
import { setAuditEnabled } from '../src/services/audit.js';
import { DevSysOps } from '../src/sysops/dev.js';
import { buildOwnerApp, createMember } from './helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(consoleLimits: Partial<ConsoleLimits> = {}, values: Partial<typeof projects.$inferInsert> = {}) {
  const built = await buildOwnerApp({ queueRun: async () => {}, consoleLimits });
  const { app, cookie } = built;
  app.cfg.appsDir = path.join(app.cfg.dataDir, 'apps');
  const project = app.db.insert(projects).values({ name: 'Shop', slug: 'shop', repo: 'a/b', branch: 'main', type: 'node', nodeVersion: '22', port: 3001, ...values }).returning().get();
  const dir = path.join(app.cfg.appsDir, 'shop');
  fs.mkdirSync(path.join(dir, 'current'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'shared', '.env'), `GREETING="it's me"\n`);
  setSetting(app.db, 'terminal_enabled', true);
  await app.listen({ port: 0, host: '127.0.0.1' });
  cleanups.push(() => app.close());
  const port = (app.server.address() as AddressInfo).port;
  const url = `/api/projects/${String(project.id)}/console`;

  /** Opens the socket: its messages in order, or the status that refused it. */
  const open = (headers: Record<string, string> = {}) =>
    new Promise<{ status: number; next: () => Promise<ConsoleMessage>; until: (type: string) => Promise<ConsoleMessage[]>; send: (body: unknown) => void; ws: WebSocket }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}${url}`, { headers: { cookie, origin: `http://127.0.0.1:${String(port)}`, ...headers } });
      const inbox: ConsoleMessage[] = [];
      const waiting: ((message: ConsoleMessage) => void)[] = [];
      const next = () => new Promise<ConsoleMessage>((give) => { const message = inbox.shift(); if (message) give(message); else waiting.push(give); });
      const until = async (type: string) => {
        const seen: ConsoleMessage[] = [];
        do seen.push(await next()); while (seen.at(-1)!.type !== type);
        return seen;
      };
      const answer = (status: number) => { resolve({ status, next, until, ws, send: (body) => { ws.send(typeof body === 'string' ? body : JSON.stringify(body)); } }); };
      ws.on('message', (data: Buffer) => {
        const message = JSON.parse(data.toString('utf8')) as ConsoleMessage;
        const taker = waiting.shift();
        if (taker) taker(message);
        else inbox.push(message);
      });
      ws.on('open', () => { cleanups.push(() => { ws.terminate(); }); answer(101); });
      ws.on('unexpected-response', (_request, response) => { response.resume(); answer(response.statusCode ?? 0); });
      ws.on('error', () => {});
    });
  const audit = (action: string) => app.db.select().from(auditEvents).where(eq(auditEvents.action, action)).all();
  const refusal = async (as = cookie) => ((await app.inject({ method: 'GET', url, headers: { cookie: as } })).json() as { refusal: string | null }).refusal;
  return { ...built, project, dir, open, audit, refusal, url };
}

const printed = (messages: ConsoleMessage[]) => messages.map((message) => (message.type === 'output' ? message.text : '')).join('');

describe('opening a terminal', () => {
  it('is off until an admin turns it on', async () => {
    const { app, cookie, open, refusal } = await setup();
    setSetting(app.db, 'terminal_enabled', false);
    expect(await refusal()).toContain('The terminal is off');
    expect((await open()).status).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/settings', headers: { cookie } })).json()).toMatchObject({ terminal_enabled: false });
    await app.inject({ method: 'PUT', url: '/api/settings', headers: { cookie }, payload: { terminal_enabled: true } });
    expect(await refusal()).toBeNull();
    expect((await open()).status).toBe(101);
  });

  it('is for admins with a session, from Shipway itself', async () => {
    const { app, open, refusal, url } = await setup();
    const member = await createMember(app);
    expect(await refusal(member.cookie)).toBe('Only an admin can use the terminal.');
    expect((await open({ cookie: member.cookie })).status).toBe(403);
    expect((await open({ cookie: '' })).status).toBe(401);
    expect((await open({ origin: 'https://evil.example.com' })).status).toBe(403);
    expect((await open({ authorization: 'Bearer nope' })).status).toBe(401);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
  });

  it('refuses with the audit log off, and a project that is not here', async () => {
    const { app, open, refusal, dir } = await setup();
    setAuditEnabled(app.db, false);
    expect(await refusal()).toContain('audit log is off');
    expect((await open()).status).toBe(403);
    setAuditEnabled(app.db, true);
    fs.rmSync(path.join(dir, 'current'), { recursive: true });
    expect(await refusal()).toContain('Nothing has been deployed');
  });

  it('compares the origin with the host, and knows this machine in dev mode only', () => {
    expect(isOwnOrigin('https://ship.example.com', 'ship.example.com', false)).toBe(true);
    expect(isOwnOrigin('https://ship.example.com.evil.com', 'ship.example.com', false)).toBe(false);
    expect(isOwnOrigin('http://localhost:4522', '127.0.0.1:4521', true)).toBe(true);
    expect(isOwnOrigin('http://localhost:4522', 'ship.example.com', false)).toBe(false);
    expect(isOwnOrigin(undefined, 'ship.example.com', false)).toBe(false);
    expect(isOwnOrigin('null', 'ship.example.com', false)).toBe(false);
  });
});

describe('a command', () => {
  it("runs in the live release with the project's settings, and is in the audit log", async () => {
    const { app, open, audit, project } = await setup();
    const terminal = await open();
    expect(await terminal.next()).toEqual({ type: 'ready' });
    terminal.send({ type: 'run', command: 'echo "$GREETING on $PORT"; basename "$PWD"; exit 3' });
    const messages = await terminal.until('exit');
    expect(printed(messages)).toBe("it's me on 3001\ncurrent\n");
    expect(messages.at(-1)).toEqual({ type: 'exit', code: 3 });
    expect((app.sysops as DevSysOps).calls).toContain('projectRun shop node:22 current rw');

    terminal.ws.close();
    while (audit('terminal.close').length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(audit('terminal.open')).toMatchObject([{ targetName: project.name, actorName: expect.any(String) as string }]);
    expect(JSON.parse(audit('terminal.run')[0]!.meta!)).toEqual({ command: 'echo "$GREETING on $PORT"; basename "$PWD"; exit 3' });
    expect(JSON.parse(audit('terminal.close')[0]!.meta!)).toMatchObject({ commands: 1 });
  });

  it('is one at a time, and can be stopped', async () => {
    const { open } = await setup();
    const terminal = await open();
    await terminal.next();
    terminal.send({ type: 'run', command: 'echo started; sleep 30' });
    expect(await terminal.next()).toEqual({ type: 'output', text: 'started\n' });
    terminal.send({ type: 'run', command: 'echo second' });
    expect(await terminal.next()).toMatchObject({ type: 'error', error: expect.stringContaining('still running') as string });
    terminal.send({ type: 'stop' });
    expect(await terminal.next()).toMatchObject({ type: 'exit', note: 'Stopped.' });
  });

  it('is ended when it takes too long or prints too much', async () => {
    const { open } = await setup({ commandMs: 200, outputChars: 1000 });
    const terminal = await open();
    await terminal.next();
    terminal.send({ type: 'run', command: 'sleep 30' });
    expect(await terminal.next()).toMatchObject({ type: 'exit', note: 'Stopped: it took too long.' });
    terminal.send({ type: 'run', command: 'yes' });
    const messages = await terminal.until('exit');
    expect(printed(messages)).toHaveLength(1000);
    expect(messages.at(-1)).toMatchObject({ note: 'Stopped: it printed too much.' });
  });

  it('answers anything else with what is wrong', async () => {
    const { open } = await setup();
    const terminal = await open();
    await terminal.next();
    for (const body of ['not json', 'null', { type: 'run' }, { type: 'run', command: '  ' }, { type: 'run', command: 'x'.repeat(4001) }]) {
      terminal.send(body);
      expect((await terminal.next()).type).toBe('error');
    }
  });

  it('runs nothing and says why when the server cannot close it off', async () => {
    const { app, open } = await setup();
    app.sysops.projectRun = async () => { throw new Error('the root helper is an older one'); };
    const terminal = await open();
    await terminal.next();
    terminal.send({ type: 'run', command: 'id' });
    expect(await terminal.next()).toEqual({ type: 'error', error: 'the root helper is an older one' });
  });
});

describe('ending', () => {
  it('closes when nothing is run', async () => {
    const { open, audit } = await setup({ idleMs: 100 });
    const terminal = await open();
    await terminal.next();
    expect(await terminal.next()).toMatchObject({ type: 'closed', reason: expect.stringContaining('nothing was run') as string });
    expect(audit('terminal.close')).toHaveLength(1);
  });

  it('closes, with its command, when the person is no longer an admin or it is switched off', async () => {
    const { app, open } = await setup({ recheckMs: 50 });
    const first = await open();
    await first.next();
    first.send({ type: 'run', command: 'echo go; sleep 30' });
    await first.next();
    app.db.update(users).set({ role: 'member' }).run();
    expect(await first.next()).toEqual({ type: 'closed', reason: 'Only an admin can use the terminal.' });

    app.db.update(users).set({ role: 'owner' }).run();
    const second = await open();
    await second.next();
    setSetting(app.db, 'terminal_enabled', false);
    expect(await second.next()).toMatchObject({ type: 'closed' });
  });

  it('has a limit on how many are open', async () => {
    const { open, audit } = await setup({ sessions: 1 });
    await (await open()).next();
    expect(await (await open()).next()).toMatchObject({ type: 'closed', reason: expect.stringContaining('Too many') as string });
    expect(audit('terminal.open')).toHaveLength(1);
  });
});

describe('why it cannot be opened', () => {
  it('says which reason it is, so the page can offer to turn it on only when it is off', async () => {
    const { app, cookie, url, dir } = await setup();
    const member = await createMember(app);
    const code = async (as = cookie) => ((await app.inject({ method: 'GET', url, headers: { cookie: as } })).json() as { code: string | null }).code;
    expect(await code()).toBeNull();
    expect(await code(member.cookie)).toBe('role');
    fs.rmSync(path.join(dir, 'current'), { recursive: true });
    expect(await code()).toBe('not_here');
    setAuditEnabled(app.db, false);
    expect(await code()).toBe('audit');
    setSetting(app.db, 'terminal_enabled', false);
    expect(await code()).toBe('off');
    expect(await code(member.cookie)).toBe('role');
  });
});

describe('what the release has to offer', () => {
  const none = { artisan: false, seeders: [], scripts: [], prisma: false };
  const write = (dir: string, file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, 'current', file)), { recursive: true });
    fs.writeFileSync(path.join(dir, 'current', file), text);
  };

  it('lists the scripts of package.json by name, and never what they run', async () => {
    const { app, cookie, url, dir } = await setup();
    write(dir, 'package.json', JSON.stringify({ scripts: { build: 'SECRET=abc next build', 'db:seed': 'node seed.js', 'bad; rm -rf /': 'x', '-g': 'x', notText: 5 } }));
    write(dir, 'prisma/schema.prisma', '');
    const response = await app.inject({ method: 'GET', url: `${url}/commands`, headers: { cookie } });
    expect(response.json()).toEqual({ ...none, scripts: ['build', 'db:seed'], prisma: true });
    expect(response.body).not.toContain('SECRET');
  });

  it('knows artisan and the seeders of a Laravel project', async () => {
    const { app, cookie, url, dir } = await setup({}, { type: 'php', nodeVersion: null });
    write(dir, 'artisan', '');
    write(dir, 'package.json', '{"scripts":{"build":"vite build"}}');
    write(dir, 'database/seeders/DatabaseSeeder.php', '');
    write(dir, 'database/seeders/RoleSeeder.php', '');
    write(dir, 'database/seeders/notes.txt', '');
    expect((await app.inject({ method: 'GET', url: `${url}/commands`, headers: { cookie } })).json()).toEqual({ ...none, artisan: true, seeders: ['DatabaseSeeder', 'RoleSeeder'] });
  });

  it('has nothing to say for a file that is broken, too large, or a link out of the release', async () => {
    const { app, cookie, url, dir } = await setup();
    const file = path.join(dir, 'current', 'package.json');
    const answer = async () => (await app.inject({ method: 'GET', url: `${url}/commands`, headers: { cookie } })).json() as unknown;
    expect(await answer()).toEqual(none);
    for (const text of ['{', 'null', '{"scripts":[1]}', '{"scripts":"build"}', JSON.stringify({ scripts: { build: 'x'.repeat(600_000) } })]) {
      fs.writeFileSync(file, text);
      expect(await answer()).toEqual(none);
    }
    fs.rmSync(file);
    fs.writeFileSync(path.join(dir, 'outside.json'), '{"scripts":{"stolen":"x"}}');
    fs.symlinkSync(path.join(dir, 'outside.json'), file);
    expect(await answer()).toEqual(none);
  });

  it('is for whoever may open the terminal', async () => {
    const { app, cookie, url } = await setup();
    const member = await createMember(app);
    const status = async (as: string) => (await app.inject({ method: 'GET', url: `${url}/commands`, headers: { cookie: as } })).statusCode;
    expect(await status(cookie)).toBe(200);
    expect(await status(member.cookie)).toBe(403);
    setSetting(app.db, 'terminal_enabled', false);
    expect(await status(cookie)).toBe(403);
  });
});
