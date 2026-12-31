import { and, asc, eq, gte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { projectAlerts, projectUsage, projects, workers } from '../db/schema.js';
import { projectOptions } from '../lib/projectoptions.js';
import { hasProcess } from '../lib/projecttype.js';

const paramsSchema = z.object({ id: z.coerce.number().int() });
const querySchema = z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) });

/** The most points a chart is given. */
const MAX_POINTS = 240;

type Sample = Pick<typeof projectUsage.$inferSelect, 'at' | 'cpuPct' | 'memBytes' | 'diskBytes'>;

const highest = (values: (number | null)[]): number | null => {
  const measured = values.filter((value) => value !== null);
  return measured.length === 0 ? null : Math.max(...measured);
};

/** The highest of each group of samples, so that a peak is never averaged away. */
export function thinOut(samples: Sample[], max = MAX_POINTS): Sample[] {
  const size = Math.ceil(samples.length / max);
  if (size <= 1) return samples;
  return Array.from({ length: Math.ceil(samples.length / size) }, (_, index) => {
    const group = samples.slice(index * size, (index + 1) * size);
    return {
      at: group.at(-1)!.at,
      cpuPct: highest(group.map((row) => row.cpuPct)),
      memBytes: highest(group.map((row) => row.memBytes)),
      diskBytes: highest(group.map((row) => row.diskBytes)),
    };
  });
}

/** `GET /api/projects/:id/usage`: what a project uses, its history, and its open outages. */
export async function usageRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects/:id/usage', async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    const project = params.success ? app.db.select().from(projects).where(eq(projects.id, params.data.id)).get() : undefined;
    if (!project) return reply.code(404).send({ error: 'project not found' });
    const query = querySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'hours must be between 1 and 168' });

    const samples = app.db
      .select({ at: projectUsage.at, cpuPct: projectUsage.cpuPct, memBytes: projectUsage.memBytes, diskBytes: projectUsage.diskBytes })
      .from(projectUsage)
      .where(and(eq(projectUsage.projectId, project.id), gte(projectUsage.at, Date.now() - query.data.hours * 3_600_000)))
      .orderBy(asc(projectUsage.at))
      .all();
    const hasWorkers = app.db.select({ id: workers.id }).from(workers).where(eq(workers.projectId, project.id)).get() !== undefined;
    const isApp = hasProcess(project.type);

    return {
      /** What CPU and memory count. PHP pages run in a service all PHP projects share, so only a PHP
       * project's own workers can be told apart. */
      measured: isApp ? 'app' : hasWorkers ? 'workers' : 'none',
      memLimitBytes: isApp && projectOptions(project).memoryMaxMb !== null ? projectOptions(project).memoryMaxMb! * 1024 * 1024 : null,
      now: samples.at(-1) ?? null,
      history: thinOut(samples),
      alerts: app.db
        .select({ part: projectAlerts.part, kind: projectAlerts.kind, since: projectAlerts.since })
        .from(projectAlerts)
        .where(eq(projectAlerts.projectId, project.id))
        .all(),
    };
  });
}
