import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { apiTokens } from '../db/schema.js';
import { generateApiToken } from '../lib/apitokens.js';
import { getActor, recordAudit } from '../services/audit.js';

const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(60),
  scope: z.enum(['read', 'deploy']),
});

const tokenIdParamsSchema = z.object({ id: z.coerce.number().int() });

/** Everything about a token except its hash. */
const PUBLIC_COLUMNS = {
  id: apiTokens.id,
  name: apiTokens.name,
  scope: apiTokens.scope,
  hint: apiTokens.hint,
  lastUsedAt: apiTokens.lastUsedAt,
  createdAt: apiTokens.createdAt,
};

/**
 * Registers `/api/tokens`: each person makes, sees and revokes their own API tokens. These routes
 * are not in `lib/apitokens.ts`'s allow-list, so a token can never be used to make another one.
 */
export async function tokenRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/tokens', async (request) => {
    const userId = request.session.get('userId')!;
    return app.db.select(PUBLIC_COLUMNS).from(apiTokens).where(eq(apiTokens.userId, userId)).orderBy(desc(apiTokens.id)).all();
  });

  /** The only response that ever carries the token itself. */
  app.post('/api/tokens', async (request, reply) => {
    const parsed = createTokenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid request body' });
    }

    const actor = getActor(app.db, request.session.get('userId'));
    if (actor.actorId === null) {
      return reply.code(401).send({ error: 'unauthorized' });
    }

    const { token, hash, hint } = generateApiToken();
    const created = app.db
      .insert(apiTokens)
      .values({ userId: actor.actorId, name: parsed.data.name, scope: parsed.data.scope, tokenHash: hash, hint })
      .returning(PUBLIC_COLUMNS)
      .get();
    recordAudit(app.db, { ...actor, action: 'token.create', targetType: 'api_token', targetName: created.name, meta: { scope: created.scope } });

    return reply.code(201).header('cache-control', 'no-store').send({ ...created, token });
  });

  app.delete('/api/tokens/:id', async (request, reply) => {
    const paramsParsed = tokenIdParamsSchema.safeParse(request.params);
    if (!paramsParsed.success) {
      return reply.code(404).send({ error: 'token not found' });
    }

    const userId = request.session.get('userId')!;
    const removed = app.db
      .delete(apiTokens)
      .where(and(eq(apiTokens.id, paramsParsed.data.id), eq(apiTokens.userId, userId)))
      .returning({ name: apiTokens.name })
      .get();
    if (!removed) {
      return reply.code(404).send({ error: 'token not found' });
    }

    recordAudit(app.db, { ...getActor(app.db, userId), action: 'token.revoke', targetType: 'api_token', targetName: removed.name });
    return reply.code(204).send();
  });
}
