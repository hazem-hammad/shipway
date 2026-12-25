/**
 * The terminal of a project (`services/console.ts`), on one address: a plain GET says whether it can
 * be opened, and a socket opens it. Refused before the upgrade: a page of another site, which would
 * carry the admin's cookie along with it, and anyone who may not use it.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { currentUserId } from '../lib/apitokens.js';
import { consoleRefusal } from '../services/console.js';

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
    handler: async (request) => ({ refusal: consoleRefusal(app, currentUserId(request), projectId(request)) }),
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
}
