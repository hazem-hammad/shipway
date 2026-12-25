/** The previews of a project's pull requests: whether it has them, with which settings, and which there are. */
import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { deployments, projectPreviews, projects } from '../db/schema.js';
import { requireRole } from '../lib/authz.js';
import { parseEnvContent } from '../lib/shellenv.js';
import { builtInHost } from '../services/addresses.js';
import { getActor, recordAudit } from '../services/audit.js';
import { MAX_PREVIEWS, previewRefusal } from '../services/previews.js';
import { readRuntimes } from '../services/runtime.js';

const settingsSchema = z.object({ enabled: z.boolean(), limit: z.number().int().min(1).max(MAX_PREVIEWS).optional() }).strict();
const envSchema = z.object({ envText: z.string().max(100_000) }).strict();

export async function previewRoutes(app: FastifyInstance): Promise<void> {
  const find = (params: unknown) => app.db.select().from(projects).where(eq(projects.id, Number((params as { id: string }).id))).get();

  app.get('/api/projects/:id/previews', async (request, reply) => {
    const project = find(request.params);
    if (!project) return reply.code(404).send({ error: 'project not found' });

    const rows = app.db.select().from(projectPreviews).where(eq(projectPreviews.projectId, project.id)).orderBy(desc(projectPreviews.prNumber)).all();
    const behind = app.db.select().from(projects).where(eq(projects.previewOf, project.id)).all();
    const runtimes = await readRuntimes(app, behind);
    return {
      enabled: project.previewEnabled,
      limit: project.previewLimit,
      maxLimit: MAX_PREVIEWS,
      /** Why this project cannot have previews; `null` when it can. */
      refusal: previewRefusal(project),
      envSet: project.previewEnvEncrypted !== null,
      /** Names only, as a reminder of what the project itself needs. */
      projectEnvKeys: project.envEncrypted ? Object.keys(parseEnvContent(app.secretBox.decrypt(project.envEncrypted))) : [],
      previews: rows.map((row) => {
        const preview = behind.find((candidate) => candidate.id === row.previewId);
        const host = preview ? builtInHost(app.db, preview) : null;
        return {
          prNumber: row.prNumber,
          title: row.title,
          branch: row.branch,
          pullRequestUrl: `https://github.com/${project.repo}/pull/${String(row.prNumber)}`,
          status: row.status,
          reason: row.reason,
          projectId: preview?.id ?? null,
          url: host === null ? null : `https://${host}`,
          runtime: preview ? runtimes.get(preview.id)! : null,
          lastDeployment: preview
            ? (app.db
                .select({ id: deployments.id, status: deployments.status, commitSha: deployments.commitSha, finishedAt: deployments.finishedAt })
                .from(deployments)
                .where(eq(deployments.projectId, preview.id))
                .orderBy(desc(deployments.id))
                .get() ?? null)
            : null,
          createdAt: row.createdAt,
        };
      }),
    };
  });

  app.put('/api/projects/:id/previews', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return;
    const project = find(request.params);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid request body' });
    const { enabled, limit = project.previewLimit } = parsed.data;
    const refusal = previewRefusal(project);
    if (enabled && refusal !== null) return reply.code(409).send({ error: refusal });

    app.db.update(projects).set({ previewEnabled: enabled, previewLimit: limit }).where(eq(projects.id, project.id)).run();
    const actor = getActor(app.db, request.session.get('userId'));
    recordAudit(app.db, { ...actor, action: 'preview.settings', targetType: 'project', targetName: project.slug, meta: { enabled, limit } });
    // Not waited for: the list shows each one going.
    if (!enabled) void app.previews.removeNow(project.id, actor);
    return { enabled, limit };
  });

  app.get('/api/projects/:id/previews/env', async (request, reply) => {
    const project = find(request.params);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    return { envText: project.previewEnvEncrypted ? app.secretBox.decrypt(project.previewEnvEncrypted) : '' };
  });

  app.put('/api/projects/:id/previews/env', async (request, reply) => {
    const project = find(request.params);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    const parsed = envSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid request body' });
    const { envText } = parsed.data;
    app.db
      .update(projects)
      .set({ previewEnvEncrypted: envText.trim() === '' ? null : app.secretBox.encrypt(envText) })
      .where(eq(projects.id, project.id))
      .run();
    recordAudit(app.db, { ...getActor(app.db, request.session.get('userId')), action: 'preview.env', targetType: 'project', targetName: project.slug });
    return reply.code(204).send();
  });

  app.delete('/api/projects/:id/previews/:number', async (request, reply) => {
    const project = find(request.params);
    if (!project) return reply.code(404).send({ error: 'project not found' });
    const number = Number((request.params as { number: string }).number);
    const row = app.db.select().from(projectPreviews).where(eq(projectPreviews.projectId, project.id)).all().find((candidate) => candidate.prNumber === number);
    if (!row) return reply.code(404).send({ error: 'preview not found' });
    await app.previews.removeNow(project.id, getActor(app.db, request.session.get('userId')), number);
    return reply.code(204).send();
  });
}
