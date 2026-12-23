/**
 * The two global guards (signed in, and allowed on this project) judge the route that answers, not the
 * text of the address. The router decodes an address before it picks a route, so every other way of
 * writing the same address has to meet the same guard.
 */
import { eq } from 'drizzle-orm';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { projects, users } from '../src/db/schema.js';
import { buildOwnerApp, createMember } from './helpers.js';

function insertProject(app: Awaited<ReturnType<typeof buildOwnerApp>>['app']): number {
  return app.db
    .insert(projects)
    .values({ name: 'shop', slug: 'shop', repo: 'acme/shop', branch: 'main', type: 'static', sharedPaths: [], autoDeploy: false, smtpMode: 'mailpit' })
    .returning()
    .get().id;
}

/** Sends `path` exactly as written: `inject` and `fetch` would tidy it first. */
function rawStatus(port: number, path: string, method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ port, host: '127.0.0.1', path, method }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', reject);
    request.end();
  });
}

describe('the signed-in guard', () => {
  it('refuses a request without a session however its address is written', async () => {
    const { app } = await buildOwnerApp();
    const id = String(insertProject(app));
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;

    for (const path of [`/api/projects/${id}/env`, '/api/projects', '/api/settings', '/api/users', '/api/databases', '/api/audit']) {
      const rest = path.slice('/api'.length);
      for (const written of [path, `/%61pi${rest}`, `/%61%70%69${rest}`, `/ap%69${rest}`, `http://127.0.0.1${path}`]) {
        expect(await rawStatus(port, written), written).toBe(401);
      }
    }
    expect(await rawStatus(port, `/%61pi/projects/${id}/deploy`, 'POST')).toBe(401);
    // An address made to look like a public one does not open a route that is not.
    for (const written of ['/api/auth/../settings', '/api/auth/%2e%2e/settings', '/api/webhooks/..%2Fsettings']) {
      expect(await rawStatus(port, written), written).not.toBe(200);
    }
    // What is public stays public.
    expect(await rawStatus(port, '/api/health')).toBe(200);
    await app.close();
  });
});

describe('the project guard', () => {
  it('refuses a project the member was not given however its id is written', async () => {
    const { app } = await buildOwnerApp();
    const id = insertProject(app);
    const { cookie, userId } = await createMember(app);
    app.db.update(users).set({ projectAccess: 'selected' }).where(eq(users.id, userId)).run();

    const digits = String(id).split('').map((digit) => `%3${digit}`).join('');
    for (const written of [`${String(id)}.0`, `+${String(id)}`, `%2B${String(id)}`, digits, `0x${id.toString(16)}`, `0${String(id)}`, `%20${String(id)}`, `${String(id)}e0`]) {
      for (const suffix of ['', '/env', '/deployments']) {
        const response = await app.inject({ method: 'GET', url: `/api/projects/${written}${suffix}`, headers: { cookie } });
        expect(response.statusCode, `${written}${suffix}`).toBe(404);
      }
    }
    const encoded = await app.inject({ method: 'GET', url: `/%61pi/projects/${String(id)}/env`, headers: { cookie } });
    expect(encoded.statusCode).toBe(404);
    await app.close();
  });
});
