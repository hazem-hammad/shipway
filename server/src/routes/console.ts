/**
 * The terminal of a project (`services/console.ts`), on one address: a plain GET says whether it can
 * be opened, and a socket opens it. Refused before the upgrade: a page of another site, which would
 * carry the admin's cookie along with it, and anyone who may not use it.
 */
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { currentUserId } from '../lib/apitokens.js';
import { projects } from '../db/schema.js';
import { consoleRefusal, whyRefused } from '../services/console.js';
import { consoleCommands } from '../services/consolecommands.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The page asking is Shipway's own. In dev mode the page has a port of its own on this machine. */
export function isOwnOrigin(origin: string | undefined, host: string | undefined, dev: boolean): boolean {
  if (origin === undefined || host === undefined || !URL.canParse(origin)) return false;
  const url = new URL(origin);
  return url.host === host || (dev && LOCAL_HOSTS.has(url.hostname));
}

export async function consoleRoutes(app: FastifyInstance): Promise<void> {
  const projectId = (request: FastifyRequest): number => Number((request.params as { id: string }).id);

  app.route({
    method: 'GET',
    url: '/api/projects/:id/console',
    preHandler: async (request, reply) => {
      if (!request.ws) return;
      const refusal = isOwnOrigin(request.headers.origin, request.headers.host, app.cfg.devMode)
        ? consoleRefusal(app, currentUserId(request), projectId(request))
        : 'The terminal opens only from Shipway itself.';
      if (refusal) return reply.code(403).send({ error: refusal });
    },
    handler: async (request) => {
      const refused = whyRefused(app, currentUserId(request), projectId(request));
      return { refusal: refused?.message ?? null, code: refused?.code ?? null };
    },
    wsHandler: (socket, request) => {
      const session = app.console.start(
        {
          send: (message) => {
            if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
          },
          close: () => { socket.close(); },
        },
        currentUserId(request)!,
        projectId(request),
      );
      socket.on('message', (data: Buffer) => { session.receive(data.toString('utf8')); });
      socket.on('close', session.end);
      socket.on('error', session.end);
    },
  });

  /** Names in the live release the page can suggest commands from. */
  app.get('/api/projects/:id/console/commands', async (request, reply) => {
    const refusal = consoleRefusal(app, currentUserId(request), projectId(request));
    const project = app.db.select().from(projects).where(eq(projects.id, projectId(request))).get();
    if (refusal || !project) return reply.code(403).send({ error: refusal ?? 'This project does not exist.' });
    return consoleCommands(app.cfg.appsDir, project);
  });
}
