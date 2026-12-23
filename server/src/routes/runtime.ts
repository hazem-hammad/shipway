import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { cronJobs, projects } from '../db/schema.js';
import { generateApiToken } from '../lib/apitokens.js';
import { requireRole } from '../lib/authz.js';
import { getActor, recordAudit } from '../services/audit.js';
import { unitNames } from '../system/templates.js';

type ProjectRow = typeof projects.$inferSelect;

const paramsSchema = z.object({ id: z.coerce.number().int() });
const actionSchema = z.enum(['start', 'stop', 'restart']);
const logsQuerySchema = z.object({ source: z.string().max(200).optional(), lines: z.coerce.number().int().min(10).max(1000).default(200) });

/** How much of the end of a file is read to find the last lines. */
const TAIL_BYTES = 512 * 1024;

interface LogSource {
  id: string;
  label: string;
  /** Absent for the process's own output, which is in the journal. */
  file?: string;
}

function isNodeLike(project: ProjectRow): boolean {
  return project.type === 'node' || project.type === 'nextjs';
}

/** Everything there is to read for a project. The client picks one by id, never by a path. */
function logSources(app: FastifyInstance, project: ProjectRow): LogSource[] {
  const sources: LogSource[] = [];
  if (isNodeLike(project)) sources.push({ id: 'app', label: 'Application' });
  if (project.type === 'php') {
    const dir = path.join(app.cfg.appsDir, project.slug, 'shared/storage/logs');
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => /^[A-Za-z0-9][A-Za-z0-9._-]*\.log$/.test(name)) : [];
    // Dated names sort by day; the newest few are the ones worth reading.
    for (const name of names.sort().reverse().slice(0, 10)) sources.push({ id: `file:${name}`, label: name, file: path.join(dir, name) });
  }
  sources.push(
    { id: 'web-errors', label: 'Web server errors', file: `/var/log/nginx/shipway-${project.slug}.error.log` },
    { id: 'web-requests', label: 'Web server requests', file: `/var/log/nginx/shipway-${project.slug}.access.log` },
  );
  for (const job of app.db.select().from(cronJobs).where(eq(cronJobs.projectId, project.id)).all()) {
    sources.push({ id: `cron:${String(job.id)}`, label: `Cron: ${job.command}`, file: path.join(app.cfg.logsDir, project.slug, `cron-${String(job.id)}.log`) });
  }
  return sources;
}

/** The last `lines` lines of a file. A link is refused: the app itself can write into these folders. */
async function tailFile(file: string, lines: number): Promise<string> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('not a file');
    const length = Math.min(stat.size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
    const all = buffer.subarray(0, bytesRead).toString('utf8').replace(/\n$/, '').split('\n');
    if (length < stat.size) all.shift(); // most likely cut in the middle
    return all.slice(-lines).join('\n');
  } finally {
    await handle.close();
  }
}

/**
 * What a project is doing right now: its logs, its process, and the deploy hook that starts a deploy
 * from outside. Under `/api/projects/:id`, so the access guard in `app.ts` covers all of it.
 */
export async function runtimeRoutes(app: FastifyInstance): Promise<void> {
  function find(request: FastifyRequest): ProjectRow | undefined {
    const params = paramsSchema.safeParse(request.params);
    return params.success ? app.db.select().from(projects).where(eq(projects.id, params.data.id)).get() : undefined;
  }

  app.get('/api/projects/:id/logs', async (request, reply) => {
    const project = find(request);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    const query = logsQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid query' });

    const sources = logSources(app, project);
    const source = query.data.source === undefined ? sources[0]! : sources.find((item) => item.id === query.data.source);
    if (!source) return reply.code(404).send({ error: 'log not found' });

    let content = '';
    let problem: string | null = null;
    try {
      content = source.file === undefined ? await app.sysops.journalTail(unitNames.app(project.slug), query.data.lines) : await tailFile(source.file, query.data.lines);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES') problem = 'Shipway is not allowed to read this log on this server.';
      else if (code !== 'ENOENT') problem = 'This log could not be read.';
    }
    return { sources: sources.map(({ id, label }) => ({ id, label })), source: source.id, content, problem };
  });

  app.get('/api/projects/:id/process', async (request, reply) => {
    const project = find(request);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    return { status: isNodeLike(project) ? await app.sysops.unitStatus(unitNames.app(project.slug)) : null };
  });

  app.post('/api/projects/:id/process/:action', async (request, reply) => {
    const project = find(request);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    const action = actionSchema.safeParse((request.params as { action: string }).action);
    if (!action.success) return reply.code(404).send({ error: 'unknown action' });
    if (!isNodeLike(project)) return reply.code(400).send({ error: 'this project has no process of its own' });
    if (!fs.existsSync(path.join(app.cfg.appsDir, project.slug, 'current'))) return reply.code(409).send({ error: 'deploy the project first' });

    const unit = unitNames.app(project.slug);
    try {
      await app.sysops.unitAction(action.data, unit);
    } catch (err) {
      return reply.code(502).send({ error: `could not ${action.data} the process`, detail: err instanceof Error ? err.message : String(err) });
    }
    recordAudit(app.db, { ...getActor(app.db, request.session.get('userId')), action: `project.process.${action.data}`, targetType: 'project', targetName: project.slug });
    return { status: await app.sysops.unitStatus(unit) };
  });

  /** Makes a deploy hook, replacing the old one. The only response that carries its secret. */
  app.post('/api/projects/:id/deploy-hook', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const project = find(request);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    const { token, hash } = generateApiToken();
    app.db.update(projects).set({ deployHookHash: hash }).where(eq(projects.id, project.id)).run();
    recordAudit(app.db, { ...getActor(app.db, request.session.get('userId')), action: 'project.hook.create', targetType: 'project', targetName: project.slug });
    return reply.code(201).header('cache-control', 'no-store').send({ path: `/api/webhooks/deploy/${token}` });
  });

  app.delete('/api/projects/:id/deploy-hook', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const project = find(request);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    app.db.update(projects).set({ deployHookHash: null }).where(eq(projects.id, project.id)).run();
    recordAudit(app.db, { ...getActor(app.db, request.session.get('userId')), action: 'project.hook.remove', targetType: 'project', targetName: project.slug });
    return reply.code(204).send();
  });
}
