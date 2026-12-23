/**
 * API tokens: let another program (a planning tool, a CI job) call a small, fixed part of the API as
 * the person who made the token, without a browser session.
 *
 * What a token can reach is an allow-list of routes, not "everything the person can do": a leaked
 * token must never read a project's env or database passwords, change settings, or make more tokens.
 * A route added later is closed to tokens until someone lists it here.
 */
import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import type { ShipwayDb } from '../db/index.js';
import { apiTokens, users } from '../db/schema.js';

export type TokenScope = 'read' | 'deploy';

/** The token a request signed in with. */
export interface RequestToken {
  id: number;
  name: string;
  userId: number;
  scope: TokenScope;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set only when the request signed in with `Authorization: Bearer`; `null` for a session. */
    apiToken: RequestToken | null;
  }
}

const TOKEN_PREFIX = 'shipway_';

/** `lastUsedAt` is only a hint for people, so a polling client doesn't write to the db every time. */
const LAST_USED_RESOLUTION_MS = 60_000;

const READ_ROUTES = new Set([
  'GET /api/projects',
  'GET /api/projects/:id',
  'GET /api/projects/:id/deployments',
  'GET /api/deployments',
  'GET /api/deployments/:id',
  'GET /api/deployments/:id/log',
  'GET /api/deployments/:id/logs/stream',
]);

const DEPLOY_ROUTES = new Set([
  'POST /api/projects/:id/deploy',
  'POST /api/projects/:id/rollback',
  'POST /api/deployments/:id/cancel',
]);

/** 256 random bits, so a plain SHA-256 is enough to store: there is nothing to guess. */
export function hashApiToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateApiToken(): { token: string; hash: string; hint: string } {
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  return { token, hash: hashApiToken(token), hint: token.slice(-4) };
}

/** The credential of an `Authorization: Bearer` header, or `null` when there is no such header. */
export function bearerCredential(header: string | undefined): string | null {
  const match = /^bearer(?:\s+(.*))?$/i.exec(header?.trim() ?? '');
  return match ? (match[1] ?? '').trim() : null;
}

/** The token's row when it exists and its owner is an active user, else `null`. */
export function authenticateApiToken(db: ShipwayDb, token: string): RequestToken | null {
  const row = db
    .select({ id: apiTokens.id, name: apiTokens.name, userId: apiTokens.userId, scope: apiTokens.scope, lastUsedAt: apiTokens.lastUsedAt })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(and(eq(apiTokens.tokenHash, hashApiToken(token)), eq(users.status, 'active')))
    .get();
  if (!row) return null;

  const now = Date.now();
  if (row.lastUsedAt === null || now - row.lastUsedAt >= LAST_USED_RESOLUTION_MS) {
    db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, row.id)).run();
  }
  return { id: row.id, name: row.name, userId: row.userId, scope: row.scope };
}

/** Why a token may not call this route, or `null` when it may. `route` is the matched pattern. */
export function tokenRefusal(scope: TokenScope, method: string, route: string | undefined): string | null {
  const key = `${method} ${route ?? ''}`;
  if (READ_ROUTES.has(key)) return null;
  if (DEPLOY_ROUTES.has(key)) return scope === 'deploy' ? null : 'this token can only read';
  return 'not available to API tokens';
}

/** Who is calling: the token's owner, else the session's user. */
export function currentUserId(request: FastifyRequest): number | undefined {
  return request.apiToken ? request.apiToken.userId : request.session.get('userId');
}
