import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { getSetting, setSetting } from '../src/db/settings.js';
import { cloneUrl, GitHubService, resolveCloneUrl, verifyWebhookSignature } from '../src/services/github.js';

describe('verifyWebhookSignature', () => {
  const secret = 'top-secret-webhook-key';
  const rawBody = Buffer.from(JSON.stringify({ ref: 'refs/heads/main' }));

  function validSigHeader(): string {
    return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  }

  it('returns true for a valid signature', () => {
    expect(verifyWebhookSignature(secret, rawBody, validSigHeader())).toBe(true);
  });

  it('returns false for a signature computed with the wrong secret', () => {
    const badSig = `sha256=${createHmac('sha256', 'wrong-secret').update(rawBody).digest('hex')}`;
    expect(verifyWebhookSignature(secret, rawBody, badSig)).toBe(false);
  });

  it('returns false for a signature computed over a different body', () => {
    const otherBody = Buffer.from(JSON.stringify({ ref: 'refs/heads/other' }));
    const sig = `sha256=${createHmac('sha256', secret).update(otherBody).digest('hex')}`;
    expect(verifyWebhookSignature(secret, rawBody, sig)).toBe(false);
  });

  it('returns false when the header is missing (undefined)', () => {
    expect(verifyWebhookSignature(secret, rawBody, undefined)).toBe(false);
  });

  it('returns false when the header is missing the sha256= prefix', () => {
    const raw = createHmac('sha256', secret).update(rawBody).digest('hex');
    expect(verifyWebhookSignature(secret, rawBody, raw)).toBe(false);
  });

  it('returns false (never throws) for a header of the wrong length, exercising the timing-safe length guard', () => {
    expect(() => verifyWebhookSignature(secret, rawBody, 'sha256=deadbeef')).not.toThrow();
    expect(verifyWebhookSignature(secret, rawBody, 'sha256=deadbeef')).toBe(false);
  });

  it('returns false (never throws) for an empty signature value', () => {
    expect(() => verifyWebhookSignature(secret, rawBody, 'sha256=')).not.toThrow();
    expect(verifyWebhookSignature(secret, rawBody, 'sha256=')).toBe(false);
  });
});

describe('cloneUrl', () => {
  it('builds an x-access-token clone URL from the repo full name and token', () => {
    expect(cloneUrl('acme/widgets', 'ghs_abc123')).toBe('https://x-access-token:ghs_abc123@github.com/acme/widgets.git');
  });
});

// Task 8: unit-level coverage of the app.ts `getCloneUrl` wiring's actual precedence logic, without
// spinning up a Fastify app or touching real git — see `resolveCloneUrl`'s doc comment.
describe('resolveCloneUrl', () => {
  it('returns repoUrl verbatim when set, without ever touching `github` (even when it is null)', async () => {
    await expect(resolveCloneUrl('acme/ignored', 'https://user:token@example.com/acme/app.git', null)).resolves.toBe(
      'https://user:token@example.com/acme/app.git',
    );
  });

  it('prefers repoUrl over `github` even when a GitHub App is configured', async () => {
    let called = false;
    const fakeGithub = { getInstallationToken: async () => ((called = true), 'ghs_should-not-be-used') };

    const url = await resolveCloneUrl('acme/app', 'https://example.com/acme/app.git', fakeGithub);

    expect(url).toBe('https://example.com/acme/app.git');
    expect(called).toBe(false);
  });

  it('falls back to the GitHub App token/cloneUrl when repoUrl is null', async () => {
    const fakeGithub = { getInstallationToken: async () => 'ghs_abc123' };

    const url = await resolveCloneUrl('acme/app', null, fakeGithub);

    expect(url).toBe('https://x-access-token:ghs_abc123@github.com/acme/app.git');
  });

  it('throws a clear error when repoUrl is null and no GitHub App is configured', async () => {
    await expect(resolveCloneUrl('acme/app', null, null)).rejects.toThrow('cannot deploy: the GitHub App is not configured');
  });
});

describe('GitHubService construction', () => {
  it('does not throw when installationId is unset — the normal "configured but not yet installed" state', () => {
    // Regression test: @octokit/auth-app's createAppAuth treats a *present-but-undefined*
    // `installationId` option as invalid ("installationId is set to a falsy value"), distinct from
    // omitting the key entirely. Passing `installationId: cfg.installationId` straight through would
    // make constructing a GitHubService for an app that hasn't been installed yet — the exact state
    // `resolveInstallationId`/`POST /api/github/resolve-installation` exists to resolve — throw
    // synchronously at construction time, before any auth/network call is even attempted.
    expect(
      () => new GitHubService({ appId: 123456, privateKey: 'irrelevant-for-this-check', webhookSecret: 'whsec' }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Route tests
// ---------------------------------------------------------------------------

function tmpDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shipway-github-test-'));
}

interface TestAppDeps {
  fetchImpl?: typeof fetch;
  githubStateTtlMs?: number;
}

async function buildTestApp(deps: TestAppDeps = {}): Promise<FastifyInstance> {
  const dataDir = tmpDataDir();
  const cfg = loadConfig({ SHIPWAY_DEV: '1', SHIPWAY_DATA_DIR: dataDir });
  return buildApp(cfg, deps);
}

function sessionCookie(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== 'string') {
    throw new Error('expected a set-cookie header in the response');
  }
  return value.split(';')[0]!;
}

const ADMIN = { name: 'Ada Lovelace', email: 'ada@example.com', password: 'correct-horse-battery' };

async function buildAuthedApp(deps: TestAppDeps = {}): Promise<{ app: FastifyInstance; cookie: string }> {
  const app = await buildTestApp(deps);
  const create = await app.inject({ method: 'POST', url: '/api/setup/admin', payload: ADMIN });
  const cookie = sessionCookie(create);
  return { app, cookie };
}

/** Extracts the `state` query param minted by `GET /api/github/manifest`'s `postUrl`. */
function extractState(postUrl: string): string {
  const state = new URL(postUrl).searchParams.get('state');
  if (!state) {
    throw new Error(`expected a state param in postUrl, got: ${postUrl}`);
  }
  return state;
}

/** Calls the authed manifest route to mint a fresh CSRF state nonce for the callback flow. */
async function mintState(app: FastifyInstance, cookie: string): Promise<string> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/github/manifest?baseUrl=https://deploy.example.com',
    headers: { cookie },
  });
  const body = res.json() as { postUrl: string };
  return extractState(body.postUrl);
}

const GITHUB_APP_CFG = {
  appId: 123456,
  privateKey: '-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----',
  webhookSecret: 'whsec_test',
};

describe('GET /api/github/status', () => {
  it('reports not configured / not installed when no github_app setting exists', async () => {
    const { app, cookie } = await buildAuthedApp();

    const res = await app.inject({ method: 'GET', url: '/api/github/status', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: false, installed: false, appSlug: null });

    await app.close();
  });

  it('reports configured but not installed once github_app exists without an installationId', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res1 = await app.inject({
      method: 'PUT',
      url: '/api/github/app',
      headers: { cookie },
      payload: GITHUB_APP_CFG,
    });
    expect(res1.statusCode).toBe(200);

    const res = await app.inject({ method: 'GET', url: '/api/github/status', headers: { cookie } });
    expect(res.json()).toEqual({ configured: true, installed: false, appSlug: null });

    await app.close();
  });

  it('reports configured and installed, with appSlug, once installationId + slug are set', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, { ...GITHUB_APP_CFG, installationId: 999, slug: 'shipway-ab12' });

    const res = await app.inject({ method: 'GET', url: '/api/github/status', headers: { cookie } });
    expect(res.json()).toEqual({ configured: true, installed: true, appSlug: 'shipway-ab12' });

    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/status' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

/** Seeds the `github_app` setting directly, bypassing the PUT route (used to set up 3rd-state fixtures). */
function setSettingGithubApp(app: FastifyInstance, cfg: Record<string, unknown>): void {
  setSetting(app.db, 'github_app', cfg);
}

describe('GET /api/github/manifest', () => {
  it('returns a postUrl carrying a fresh CSRF state param, and a manifestJson with the expected fields', async () => {
    const { app, cookie } = await buildAuthedApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/github/manifest?baseUrl=https://deploy.example.com',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);

    const body = res.json() as { postUrl: string; manifestJson: string };
    expect(body.postUrl).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?state=[0-9a-f]{32}$/);

    const manifest = JSON.parse(body.manifestJson) as Record<string, unknown>;
    expect(manifest.name).toMatch(/^shipway-[0-9a-f]{4}$/);
    expect(manifest.url).toBe('https://deploy.example.com');
    expect(manifest.hook_attributes).toEqual({ url: 'https://deploy.example.com/api/webhooks/github' });
    expect(manifest.redirect_url).toBe('https://deploy.example.com/api/setup/github/callback');
    expect(manifest.public).toBe(false);
    expect(manifest.default_permissions).toEqual({ contents: 'read', metadata: 'read', pull_requests: 'read' });
    expect(manifest.default_events).toEqual(['push', 'pull_request']);

    await app.close();
  });

  it('400s when baseUrl is missing', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/manifest', headers: { cookie } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('posts to the organization app-creation endpoint when org is given — the personal endpoint can only ever produce a user-owned app, which a private manifest can only install on that same user', async () => {
    const { app, cookie } = await buildAuthedApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/github/manifest?baseUrl=https://deploy.example.com&org=acme-inc',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);

    const body = res.json() as { postUrl: string; manifestJson: string };
    expect(body.postUrl).toMatch(/^https:\/\/github\.com\/organizations\/acme-inc\/settings\/apps\/new\?state=[0-9a-f]{32}$/);

    // The manifest body itself is unchanged — only the account the app is created under differs.
    const manifest = JSON.parse(body.manifestJson) as Record<string, unknown>;
    expect(manifest.public).toBe(false);
    expect(manifest.default_permissions).toEqual({ contents: 'read', metadata: 'read', pull_requests: 'read' });

    await app.close();
  });

  it('400s on an org login that is not a valid GitHub login, rather than interpolating it into the github.com URL', async () => {
    const { app, cookie } = await buildAuthedApp();
    for (const org of ['bad/org', 'has space', '-leading', 'trailing-', 'a'.repeat(40), 'double--hyphen-ok'.replace('ok', '/')]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/github/manifest?baseUrl=https://deploy.example.com&org=${encodeURIComponent(org)}`,
        headers: { cookie },
      });
      expect(res.statusCode, `org=${org}`).toBe(400);
    }
    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/manifest?baseUrl=https://deploy.example.com' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('GET /api/setup/github/callback', () => {
  function makeStubFetch(body: unknown, status = 200): { fetch: typeof fetch; calls: { url: string; method: string }[] } {
    const calls: { url: string; method: string }[] = [];
    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push({ url, method: init?.method ?? 'GET' });
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return { fetch: stub, calls };
  }

  it('exchanges the code, stores the github_app setting, and redirects — the callback itself needs no session cookie, only a state minted by the authed manifest route', async () => {
    const { fetch: stub, calls } = makeStubFetch({
      id: 777,
      pem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      webhook_secret: 'whsec_generated',
      slug: 'shipway-xy12',
    });
    const { app, cookie } = await buildAuthedApp({ fetchImpl: stub });
    const state = await mintState(app, cookie);

    const res = await app.inject({ method: 'GET', url: `/api/setup/github/callback?code=abc123&state=${state}` });

    expect(calls).toEqual([{ url: 'https://api.github.com/app-manifests/abc123/conversions', method: 'POST' }]);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/settings/github?created=1');

    const stored = getSetting<Record<string, unknown>>(app.db, 'github_app');
    expect(stored).toEqual({
      appId: 777,
      privateKey: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      webhookSecret: 'whsec_generated',
      slug: 'shipway-xy12',
    });

    await app.close();
  });

  it('400s when code is missing', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/setup/github/callback' });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('403s "invalid state" when state is missing (code present), without calling the exchange', async () => {
    const { fetch: stub, calls } = makeStubFetch({});
    const app = await buildTestApp({ fetchImpl: stub });

    const res = await app.inject({ method: 'GET', url: '/api/setup/github/callback?code=abc123' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'invalid state' });
    expect(calls).toEqual([]);

    await app.close();
  });

  it('403s "invalid state" for a state that was never issued, without calling the exchange', async () => {
    const { fetch: stub, calls } = makeStubFetch({});
    const app = await buildTestApp({ fetchImpl: stub });

    const res = await app.inject({ method: 'GET', url: '/api/setup/github/callback?code=abc123&state=deadbeefdeadbeefdeadbeefdeadbeef' });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'invalid state' });
    expect(calls).toEqual([]);

    await app.close();
  });

  it('403s "invalid state" when a state is reused — single-use, consumed on first use', async () => {
    const { fetch: stub } = makeStubFetch({ id: 1, pem: 'pem', webhook_secret: 'whsec', slug: 'shipway-aa11' });
    const { app, cookie } = await buildAuthedApp({ fetchImpl: stub });
    const state = await mintState(app, cookie);

    const first = await app.inject({ method: 'GET', url: `/api/setup/github/callback?code=abc123&state=${state}` });
    expect(first.statusCode).toBe(302);

    const second = await app.inject({ method: 'GET', url: `/api/setup/github/callback?code=abc123&state=${state}` });
    expect(second.statusCode).toBe(403);
    expect(second.json()).toEqual({ error: 'invalid state' });

    await app.close();
  });

  it('403s "invalid state" once the state has expired', async () => {
    const { app, cookie } = await buildAuthedApp({ githubStateTtlMs: 10 });
    const state = await mintState(app, cookie);

    await new Promise((resolve) => setTimeout(resolve, 50));

    const res = await app.inject({ method: 'GET', url: `/api/setup/github/callback?code=abc123&state=${state}` });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: 'invalid state' });

    await app.close();
  });

  it('502s when the exchange fails, and does not store a setting', async () => {
    const { fetch: stub } = makeStubFetch({ message: 'not found' }, 404);
    const { app, cookie } = await buildAuthedApp({ fetchImpl: stub });
    const state = await mintState(app, cookie);

    const res = await app.inject({ method: 'GET', url: `/api/setup/github/callback?code=bad&state=${state}` });
    expect(res.statusCode).toBe(502);
    expect(getSetting(app.db, 'github_app')).toBeNull();

    await app.close();
  });
});

describe('PUT /api/github/app', () => {
  it('stores the manual app config', async () => {
    const { app, cookie } = await buildAuthedApp();

    const res = await app.inject({
      method: 'PUT',
      url: '/api/github/app',
      headers: { cookie },
      payload: GITHUB_APP_CFG,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: true, installed: false, appSlug: null });

    const stored = getSetting<Record<string, unknown>>(app.db, 'github_app');
    expect(stored).toMatchObject(GITHUB_APP_CFG);

    await app.close();
  });

  it('preserves an existing installationId and slug when re-saving manually', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, { ...GITHUB_APP_CFG, installationId: 42, slug: 'shipway-old1' });

    const res = await app.inject({
      method: 'PUT',
      url: '/api/github/app',
      headers: { cookie },
      payload: { appId: 999, privateKey: 'new-key', webhookSecret: 'new-secret' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: true, installed: true, appSlug: 'shipway-old1' });

    const stored = getSetting<{ installationId?: number; slug?: string }>(app.db, 'github_app');
    expect(stored?.installationId).toBe(42);
    expect(stored?.slug).toBe('shipway-old1');

    await app.close();
  });

  it('400s on an invalid body', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res = await app.inject({
      method: 'PUT',
      url: '/api/github/app',
      headers: { cookie },
      payload: { appId: 1 },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'PUT', url: '/api/github/app', payload: GITHUB_APP_CFG });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('POST /api/github/resolve-installation', () => {
  it('503s "not configured" when no github_app setting exists', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res = await app.inject({ method: 'POST', url: '/api/github/resolve-installation', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not configured' });
    await app.close();
  });

  it('502s "failed to resolve installation" (sanitized) when the underlying auth fails — a malformed private key fails JWT signing locally, without touching the network', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, { appId: 123456, privateKey: 'not-a-valid-pem', webhookSecret: 'whsec_test' });

    const res = await app.inject({ method: 'POST', url: '/api/github/resolve-installation', headers: { cookie } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'failed to resolve installation' });

    // The failed attempt must not have stored a bogus installationId.
    const stored = getSetting<{ installationId?: number }>(app.db, 'github_app');
    expect(stored?.installationId).toBeUndefined();

    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'POST', url: '/api/github/resolve-installation' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('400s on a malformed explicit installationId before any network call', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, { appId: 123456, privateKey: 'not-a-valid-pem', webhookSecret: 'whsec_test' });

    for (const installationId of [-5, 0, 'abc']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/github/resolve-installation',
        headers: { cookie },
        payload: { installationId },
      });
      // 400 (validation), not 502 (auth failure) — proof the guard runs before GitHub is contacted.
      expect(res.statusCode, `installationId=${String(installationId)}`).toBe(400);
      expect(res.json()).toEqual({ error: 'invalid request' });
    }

    await app.close();
  });
});

describe('GET /api/github/installations', () => {
  it('503s "not configured" when no github_app setting exists', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/installations', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not configured' });
    await app.close();
  });

  it('502s (sanitized) when app-level auth fails', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, { appId: 123456, privateKey: 'not-a-valid-pem', webhookSecret: 'whsec_test' });
    const res = await app.inject({ method: 'GET', url: '/api/github/installations', headers: { cookie } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'failed to list installations' });
    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/installations' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('GET /api/github/repos', () => {
  it('503s "not configured" when no github_app setting exists', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not configured' });
    await app.close();
  });

  it('503s "not installed" when github_app exists but has no installationId', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, GITHUB_APP_CFG);

    const res = await app.inject({ method: 'GET', url: '/api/github/repos', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not installed' });
    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/repos' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('GET /api/github/dirs', () => {
  it('503s "not configured" when no github_app setting exists', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/dirs?repo=acme/widgets&branch=main', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not configured' });
    await app.close();
  });

  it('503s "not installed" when github_app exists but has no installationId', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, GITHUB_APP_CFG);

    const res = await app.inject({ method: 'GET', url: '/api/github/dirs?repo=acme/widgets&branch=main', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not installed' });
    await app.close();
  });

  it('400s on a malformed repo, and on a missing branch', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, { ...GITHUB_APP_CFG, installationId: 1 });

    for (const url of ['/api/github/dirs?repo=not-owner-slash-repo&branch=main', '/api/github/dirs?repo=acme/widgets', '/api/github/dirs?repo=acme/widgets&branch=']) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(res.statusCode, url).toBe(400);
    }
    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/dirs?repo=acme/widgets&branch=main' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});

describe('GET /api/github/branches', () => {
  it('503s "not configured" when no github_app setting exists', async () => {
    const { app, cookie } = await buildAuthedApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/branches?repo=acme/widgets', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not configured' });
    await app.close();
  });

  it('503s "not installed" when github_app exists but has no installationId', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, GITHUB_APP_CFG);

    const res = await app.inject({ method: 'GET', url: '/api/github/branches?repo=acme/widgets', headers: { cookie } });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'github app not installed' });
    await app.close();
  });

  it('400s on a malformed repo query param', async () => {
    const { app, cookie } = await buildAuthedApp();
    setSettingGithubApp(app, { ...GITHUB_APP_CFG, installationId: 1 });

    const res = await app.inject({ method: 'GET', url: '/api/github/branches?repo=not-owner-slash-repo', headers: { cookie } });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('is 401 without a session', async () => {
    const app = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/github/branches?repo=acme/widgets' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
