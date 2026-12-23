/** API tokens: making, using and revoking them, and what they must never reach. */
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { apiTokens, auditEvents, deployments, projects, users } from '../src/db/schema.js';
import { bearerCredential, hashApiToken, tokenRefusal } from '../src/lib/apitokens.js';
import { buildOwnerApp, createMember } from './helpers.js';

interface Created {
  id: number;
  name: string;
  scope: string;
  hint: string;
  token: string;
}

const buildApp = () => buildOwnerApp({ queueRun: async () => {} });

async function makeToken(app: FastifyInstance, cookie: string, scope: 'read' | 'deploy' = 'deploy', name = 'Planning tool'): Promise<Created> {
  const res = await app.inject({ method: 'POST', url: '/api/tokens', headers: { cookie }, payload: { name, scope } });
  expect(res.statusCode).toBe(201);
  return res.json() as Created;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function addProject(app: FastifyInstance, extra: Partial<typeof projects.$inferInsert> = {}): number {
  return app.db.insert(projects).values({ name: 'Shop', slug: 'shop', repo: 'acme/shop', branch: 'main', type: 'static', ...extra }).returning({ id: projects.id }).get().id;
}

describe('managing tokens', () => {
  it('shows the token once and keeps only its hash', async () => {
    const { app, cookie } = await buildApp();
    const created = await makeToken(app, cookie);
    expect(created.token).toMatch(/^shipway_[\w-]{43}$/);
    expect(created.token.endsWith(created.hint)).toBe(true);

    const list = await app.inject({ method: 'GET', url: '/api/tokens', headers: { cookie } });
    expect(list.json()).toEqual([{ id: created.id, name: 'Planning tool', scope: 'deploy', hint: created.hint, lastUsedAt: null, createdAt: expect.any(Number) as number }]);

    const row = app.db.select().from(apiTokens).get()!;
    expect(row.tokenHash).toBe(hashApiToken(created.token));
    expect(JSON.stringify(row)).not.toContain(created.token);
    expect(JSON.stringify(app.db.select().from(auditEvents).all())).not.toContain(created.token);
  });

  it('refuses a blank name or an unknown scope', async () => {
    const { app, cookie } = await buildApp();
    for (const payload of [{ name: '  ', scope: 'read' }, { name: 'x', scope: 'admin' }, { name: 'x' }]) {
      expect((await app.inject({ method: 'POST', url: '/api/tokens', headers: { cookie }, payload })).statusCode).toBe(400);
    }
  });

  it("keeps one person's tokens from another, even the owner", async () => {
    const { app, cookie } = await buildApp();
    const member = await createMember(app);
    const theirs = await makeToken(app, member.cookie);

    expect((await app.inject({ method: 'GET', url: '/api/tokens', headers: { cookie } })).json()).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `/api/tokens/${theirs.id}`, headers: { cookie } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(theirs.token) })).statusCode).toBe(200);
  });

  it('records making, using and revoking in the audit log', async () => {
    const { app, cookie, userId } = await buildApp();
    const created = await makeToken(app, cookie);
    const projectId = addProject(app);
    await app.inject({ method: 'POST', url: `/api/projects/${projectId}/deploy`, headers: bearer(created.token) });
    await app.inject({ method: 'DELETE', url: `/api/tokens/${created.id}`, headers: { cookie } });

    const rows = app.db.select().from(auditEvents).all();
    expect(rows.map((r) => r.action)).toEqual(['token.create', 'deploy.trigger', 'token.revoke']);
    expect(rows[1]).toMatchObject({ actorId: userId, actorName: 'Ada Lovelace' });
    expect(JSON.parse(rows[1]!.meta!)).toMatchObject({ apiToken: 'Planning tool' });
  });
});

describe('signing in with a token', () => {
  it('deploys, reads the deployment and its log, and cancels, with no cookie at all', async () => {
    const { app, cookie } = await buildApp();
    const { token } = await makeToken(app, cookie);
    const headers = bearer(token);
    const projectId = addProject(app);

    const list = await app.inject({ method: 'GET', url: '/api/projects', headers });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject([{ id: projectId, name: 'Shop', branch: 'main' }]);

    // The empty JSON object is what Planway sends.
    const deploy = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/deploy`, headers, payload: {} });
    expect(deploy.statusCode).toBe(202);
    const { deploymentId } = deploy.json() as { deploymentId: number };

    const one = await app.inject({ method: 'GET', url: `/api/deployments/${deploymentId}`, headers });
    expect(one.json()).toMatchObject({ id: deploymentId, trigger: 'manual' });
    expect((await app.inject({ method: 'GET', url: `/api/deployments/${deploymentId}/log`, headers })).json()).toHaveProperty('content');
    expect((await app.inject({ method: 'POST', url: `/api/deployments/${deploymentId}/cancel`, headers, payload: {} })).statusCode).toBe(202);
    for (const res of [list, deploy, one]) expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('notes when it was last used', async () => {
    const { app, cookie } = await buildApp();
    const { token } = await makeToken(app, cookie);
    await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(token) });
    expect(app.db.select().from(apiTokens).get()!.lastUsedAt).toBeGreaterThan(Date.now() - 10_000);
  });

  it('stops at once when it is revoked', async () => {
    const { app, cookie } = await buildApp();
    const { id, token } = await makeToken(app, cookie);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(token) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/tokens/${id}`, headers: { cookie } })).statusCode).toBe(204);

    const res = await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(token) });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'invalid or revoked token' });
  });

  it('stops when its owner is removed or is no longer active', async () => {
    const { app, cookie } = await buildApp();
    const member = await createMember(app);
    const { token } = await makeToken(app, member.cookie);
    const status = async () => (await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(token) })).statusCode;
    expect(await status()).toBe(200);

    app.db.update(users).set({ status: 'invited' }).where(eq(users.id, member.userId)).run();
    expect(await status()).toBe(401);
    app.db.update(users).set({ status: 'active' }).where(eq(users.id, member.userId)).run();

    expect((await app.inject({ method: 'DELETE', url: `/api/users/${member.userId}`, headers: { cookie } })).statusCode).toBeLessThan(300);
    expect(await status()).toBe(401);
    expect(app.db.select().from(apiTokens).all()).toEqual([]);
  });

  it('refuses a wrong or empty token, and does not fall back to a cookie sent with it', async () => {
    const { app, cookie } = await buildApp();
    for (const authorization of ['Bearer nope', 'Bearer', 'bearer   ', `Bearer shipway_${'a'.repeat(43)}`]) {
      const res = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie, authorization } });
      expect(res.statusCode, authorization).toBe(401);
    }
    // Another scheme is not a token, so the cookie still counts, as it always did.
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie, authorization: 'Basic abc' } })).statusCode).toBe(200);
  });

  it("acts as the token's owner, not as the cookie sent along with it", async () => {
    const { app, cookie } = await buildApp();
    const member = await createMember(app);
    const { token } = await makeToken(app, member.cookie);
    const projectId = addProject(app);
    await app.inject({ method: 'POST', url: `/api/projects/${projectId}/deploy`, headers: { cookie, ...bearer(token) } });
    expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, 'deploy.trigger')).get()).toMatchObject({ actorId: member.userId });
  });
});

describe('what a token cannot do', () => {
  it('a read token cannot deploy, roll back or cancel', async () => {
    const { app, cookie } = await buildApp();
    const { token } = await makeToken(app, cookie, 'read');
    const projectId = addProject(app);
    const id = app.db.insert(deployments).values({ projectId, status: 'success', trigger: 'manual', releasePath: '/r/1' }).returning({ id: deployments.id }).get().id;

    expect((await app.inject({ method: 'GET', url: `/api/deployments/${id}`, headers: bearer(token) })).statusCode).toBe(200);
    for (const [url, payload] of [
      [`/api/projects/${projectId}/deploy`, {}],
      [`/api/projects/${projectId}/rollback`, { releasePath: '/r/1' }],
      [`/api/deployments/${id}/cancel`, {}],
    ] as const) {
      const res = await app.inject({ method: 'POST', url, headers: bearer(token), payload });
      expect(res.statusCode, url).toBe(403);
      expect(res.json()).toEqual({ error: 'this token can only read' });
    }
    expect(app.db.select().from(deployments).all()).toHaveLength(1);
  });

  it("even the owner's deploy token reaches nothing outside the list, tokens included", async () => {
    const { app, cookie } = await buildApp();
    const { token } = await makeToken(app, cookie);
    const p = addProject(app);
    for (const [method, url] of [
      ['GET', '/api/tokens'],
      ['POST', '/api/tokens'],
      ['DELETE', '/api/tokens/1'],
      ['GET', `/api/projects/${p}/env`],
      ['PUT', `/api/projects/${p}/env`],
      ['PATCH', `/api/projects/${p}`],
      ['DELETE', `/api/projects/${p}`],
      ['GET', '/api/databases'],
      ['GET', '/api/databases/1/credentials'],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings'],
      ['GET', '/api/users'],
      ['POST', '/api/users/invite'],
      ['GET', '/api/audit'],
      ['GET', '/api/not-a-route'],
    ] as const) {
      const res = await app.inject({ method, url, headers: bearer(token) });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json()).toEqual({ error: 'not available to API tokens' });
    }
    // It is not a sign-in either.
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: bearer(token) })).statusCode).toBe(401);
  });

  it('does not show a project password or webhook address, which a session still sees', async () => {
    const { app, cookie } = await buildApp();
    const { token } = await makeToken(app, cookie, 'read');
    const repoUrl = 'https://bot:s3cret@git.example.com/acme/shop.git?a=b@c';
    const id = addProject(app, { repoUrl, notifyWebhookUrl: 'https://hooks.example.com/s3cret', envEncrypted: Buffer.from('x') });

    for (const url of ['/api/projects', `/api/projects/${id}`]) {
      const res = await app.inject({ method: 'GET', url, headers: bearer(token) });
      expect(res.body).not.toContain('s3cret');
      expect(res.body).not.toContain('envEncrypted');
      expect(res.body).toContain('https://git.example.com/acme/shop.git?a=b@c');
      expect((await app.inject({ method: 'GET', url, headers: { cookie } })).body).toContain(repoUrl);
    }
  });

  it('closes a route to tokens until it is listed', () => {
    expect(tokenRefusal('deploy', 'GET', '/api/something-new')).toBe('not available to API tokens');
    expect(tokenRefusal('deploy', 'GET', undefined)).toBe('not available to API tokens');
  });

  it('reads only a bearer header', () => {
    expect(bearerCredential(undefined)).toBeNull();
    expect(bearerCredential('Basic x')).toBeNull();
    expect(bearerCredential('Bearerx')).toBeNull();
    expect(bearerCredential('bearer  abc ')).toBe('abc');
    expect(bearerCredential('Bearer')).toBe('');
  });
});
