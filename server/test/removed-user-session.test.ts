/**
 * Session cookies are stateless, so removing someone cannot take their cookie back. The guard in
 * `app.ts` has to look the person up on every request instead.
 */
import { eq } from 'drizzle-orm';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { users } from '../src/db/schema.js';
import { buildOwnerApp, createMember } from './helpers.js';

/** The HTTP status a WebSocket upgrade is answered with, 101 when it opens. */
function upgradeStatus(url: string, cookie: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { cookie } });
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    ws.on('unexpected-response', (request, response) => {
      request.destroy();
      resolve(response.statusCode ?? 0);
    });
    ws.on('error', reject);
  });
}

describe('the session of someone who left the team', () => {
  it('stops at once when they are removed, and nobody else is signed out', async () => {
    const { app, cookie: ownerCookie } = await buildOwnerApp();
    const member = await createMember(app);
    const urls = ['/api/projects', '/api/projects/1/env', '/api/databases', '/api/databases/1/credentials', '/api/tokens', '/api/auth/me'];

    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: member.cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/users/${member.userId}`, headers: { cookie: ownerCookie } })).statusCode).toBeLessThan(300);

    for (const url of urls) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie: member.cookie } });
      expect(res.statusCode, url).toBe(401);
      expect(res.json(), url).toEqual({ error: 'unauthorized' });
    }
    const deploy = await app.inject({ method: 'POST', url: '/api/projects/1/deploy', headers: { cookie: member.cookie } });
    expect(deploy.statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: ownerCookie } })).statusCode).toBe(200);
  });

  it('is refused while they are not active, and works again when they are', async () => {
    const { app } = await buildOwnerApp();
    const member = await createMember(app);
    const statusOf = async (url: string) => (await app.inject({ method: 'GET', url, headers: { cookie: member.cookie } })).statusCode;

    app.db.update(users).set({ status: 'invited' }).where(eq(users.id, member.userId)).run();
    expect(await statusOf('/api/projects')).toBe(401);
    expect(await statusOf('/api/auth/me')).toBe(401);
    app.db.update(users).set({ status: 'active' }).where(eq(users.id, member.userId)).run();
    expect(await statusOf('/api/projects')).toBe(200);
    expect(await statusOf('/api/auth/me')).toBe(200);
  });

  it('cannot open the live log', async () => {
    const { app, cookie: ownerCookie } = await buildOwnerApp();
    const member = await createMember(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/deployments/1/logs/stream`;
      expect(await upgradeStatus(url, member.cookie)).toBe(101);
      await app.inject({ method: 'DELETE', url: `/api/users/${member.userId}`, headers: { cookie: ownerCookie } });
      expect(await upgradeStatus(url, member.cookie)).toBe(401);
    } finally {
      await app.close();
    }
  });
});
