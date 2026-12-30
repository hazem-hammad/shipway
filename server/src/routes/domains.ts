import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { baseDomains, projects } from '../db/schema.js';
import { getSetting } from '../db/settings.js';
import { requireRole } from '../lib/authz.js';
import {
  builtInHost,
  coveringCert,
  domainsOf,
  mainBaseDomain,
  mainHost,
  pendingMove,
  projectBaseDomain,
  type BaseDomainRow,
  type ProjectRow,
} from '../services/addresses.js';
import { getActor, recordAudit } from '../services/audit.js';
import { DomainError, projectsOnMainDomain } from '../services/domains.js';

const idSchema = z.object({ id: z.coerce.number().int() });
const projectDomainParams = z.object({ id: z.coerce.number().int(), domainId: z.coerce.number().int() });
const modeSchema = z.enum(['serve', 'redirect']);
const cloudflareTokenSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{20,200}$/);

const addBaseSchema = z.object({ name: z.string().min(1).max(253), token: cloudflareTokenSchema.optional() });
const retryBaseSchema = z.object({ token: cloudflareTokenSchema.optional() });
const defaultBaseSchema = z.object({ id: z.number().int().nullable() });
const addDomainSchema = z.object({ host: z.string().min(1).max(300), mode: modeSchema.default('serve') });
const patchDomainSchema = z.union([z.object({ main: z.literal(true) }).strict(), z.object({ mode: modeSchema }).strict()]);

function publicBase(row: BaseDomainRow) {
  const { tokenEncrypted, zoneId, ...rest } = row;
  return { ...rest, hasOwnToken: tokenEncrypted !== null };
}

/** Runs `action`, answering a `DomainError` with its own status. */
async function answer(reply: FastifyReply, action: () => Promise<unknown>): Promise<unknown> {
  try {
    return await action();
  } catch (err) {
    if (err instanceof DomainError) return reply.code(err.status).send({ error: err.message });
    throw err;
  }
}

/**
 * Registers `/api/domains` (the base domains projects can be under) and `/api/projects/:id/domains`
 * (a project's own). Everybody can read them; changing them is for admins, like moving a project.
 */
export async function domainRoutes(app: FastifyInstance): Promise<void> {
  function audit(request: FastifyRequest, action: string, targetType: string, targetName: string, meta?: Record<string, unknown>): void {
    recordAudit(app.db, { ...getActor(app.db, request.session.get('userId')), action, targetType, targetName, ...(meta ? { meta } : {}) });
  }

  // ---- base domains ----

  app.get('/api/domains', async () => {
    const main = mainBaseDomain(app.db);
    const rows = app.db.select().from(baseDomains).orderBy(baseDomains.name).all();
    const used = app.db.select({ id: projects.baseDomainId }).from(projects).all();
    const [mainEnds, ...ends] = await Promise.all([main === null ? null : app.sysops.certExpiry(main), ...rows.map((row) => app.sysops.certExpiry(row.name))]);
    return {
      serverIp: getSetting<string>(app.db, 'server_ip'),
      defaultId: app.domains.defaultBaseId(),
      main: main === null ? null : { name: main, projects: projectsOnMainDomain(app.db), certExpiresAt: mainEnds ?? null },
      others: rows.map((row, i) => ({ ...publicBase(row), projects: used.filter((item) => item.id === row.id).length, certExpiresAt: ends[i] ?? null })),
    };
  });

  app.post('/api/domains', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const parsed = addBaseSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'enter a domain, and a Cloudflare token if it needs its own' });
    return answer(reply, async () => {
      const row = await app.domains.addBase(parsed.data);
      audit(request, 'settings.domain.add', 'domain', row.name);
      return reply.code(201).send(publicBase(row));
    });
  });

  app.put('/api/domains/default', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const parsed = defaultBaseSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid request body' });
    return answer(reply, async () => {
      app.domains.setDefaultBase(parsed.data.id);
      const row = parsed.data.id === null ? null : app.db.select().from(baseDomains).where(eq(baseDomains.id, parsed.data.id)).get();
      audit(request, 'settings.domain.default', 'domain', row?.name ?? mainBaseDomain(app.db) ?? '');
      return { defaultId: app.domains.defaultBaseId() };
    });
  });

  app.post('/api/domains/:id/retry', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const params = idSchema.safeParse(request.params);
    const parsed = retryBaseSchema.safeParse(request.body ?? {});
    if (!params.success) return reply.code(404).send({ error: 'domain not found' });
    if (!parsed.success) return reply.code(400).send({ error: 'this is not a Cloudflare token' });
    return answer(reply, async () => {
      const row = await app.domains.retryBase(params.data.id, parsed.data.token);
      audit(request, 'settings.domain.retry', 'domain', row.name);
      return publicBase(row);
    });
  });

  app.delete('/api/domains/:id', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const params = idSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'domain not found' });
    return answer(reply, async () => {
      const row = await app.domains.removeBase(params.data.id);
      audit(request, 'settings.domain.remove', 'domain', row.name);
      return reply.code(204).send();
    });
  });

  // ---- a project's own domains ----

  function projectOf(id: number): ProjectRow {
    const project = app.db.select().from(projects).where(eq(projects.id, id)).get();
    if (!project) throw new DomainError(404, 'project not found');
    return project;
  }

  async function domainsView(id: number) {
    const project = projectOf(id);
    const rows = domainsOf(app.db, id);
    const ends = await Promise.all(rows.map((row) => (row.certName === row.host ? app.sysops.certExpiry(row.host) : null)));
    return {
      serverIp: getSetting<string>(app.db, 'server_ip'),
      main: mainHost(app.db, project),
      builtIn: { host: builtInHost(app.db, project), baseDomain: projectBaseDomain(app.db, project), mode: project.defaultDomainMode, pending: pendingMove(app.db, project), finishedMove: app.domains.finishedMove(project.id, builtInHost(app.db, project)) },
      domains: rows.map((row, i) => ({ ...row, certExpiresAt: ends[i] ?? null, sharedCert: coveringCert(app.db, row.host) })),
    };
  }

  app.get('/api/projects/:id/domains', async (request, reply) => {
    const params = idSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'project not found' });
    return answer(reply, () => domainsView(params.data.id));
  });

  app.post('/api/projects/:id/domains', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const params = idSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'project not found' });
    const parsed = addDomainSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'enter a domain such as shop.example.com' });
    return answer(reply, async () => {
      const row = app.domains.add(params.data.id, parsed.data);
      audit(request, 'project.domain.add', 'project', projectOf(params.data.id).slug, { host: row.host, mode: row.mode });
      return reply.code(201).send(await domainsView(params.data.id));
    });
  });

  /** The built-in address: whether it serves or redirects, or that it is the main one again. */
  app.patch('/api/projects/:id/domains/built-in', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const params = idSchema.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'project not found' });
    const parsed = patchDomainSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid request body' });
    const { id } = params.data;
    return answer(reply, async () => {
      const change = parsed.data;
      const envRewritten = 'main' in change ? (await app.domains.setMain(id, null)).envRewritten : (await app.domains.setBuiltInMode(id, change.mode), false);
      audit(request, 'project.domain.update', 'project', projectOf(id).slug, { host: builtInHost(app.db, projectOf(id)), ...change });
      return { ...(await domainsView(id)), envRewritten };
    });
  });

  app.patch('/api/projects/:id/domains/:domainId', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const params = projectDomainParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'domain not found' });
    const parsed = patchDomainSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid request body' });
    const { id, domainId } = params.data;
    return answer(reply, async () => {
      const change = parsed.data;
      const envRewritten = 'main' in change ? (await app.domains.setMain(id, domainId)).envRewritten : (await app.domains.setMode(id, domainId, change.mode), false);
      const host = domainsOf(app.db, id).find((row) => row.id === domainId)?.host;
      audit(request, 'project.domain.update', 'project', projectOf(id).slug, { host, ...change });
      return { ...(await domainsView(id)), envRewritten };
    });
  });

  app.post('/api/projects/:id/domains/:domainId/retry', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const params = projectDomainParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'domain not found' });
    return answer(reply, async () => {
      app.domains.retry(params.data.id, params.data.domainId);
      return domainsView(params.data.id);
    });
  });

  app.delete('/api/projects/:id/domains/:domainId', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const params = projectDomainParams.safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: 'domain not found' });
    return answer(reply, async () => {
      const { row, envRewritten } = await app.domains.remove(params.data.id, params.data.domainId);
      audit(request, 'project.domain.remove', 'project', projectOf(params.data.id).slug, { host: row.host });
      return { ...(await domainsView(params.data.id)), envRewritten };
    });
  });
}
