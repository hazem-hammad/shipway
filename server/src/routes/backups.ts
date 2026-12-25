import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as fs from 'node:fs';
import { z } from 'zod';
import { databaseBackups, databases } from '../db/schema.js';
import { requireRole } from '../lib/authz.js';
import { accessibleProjectIds } from '../lib/projectaccess.js';
import { getActor, recordAudit } from '../services/audit.js';
import { BackupRefused, type BackupRow, type DatabaseRow } from '../services/backups.js';

const paramsSchema = z.object({ id: z.coerce.number().int() });
const scheduleSchema = z.object({
  frequency: z.enum(['off', 'hourly', 'daily', 'weekly']),
  hour: z.number().int().min(0).max(23).default(3),
  weekday: z.number().int().min(0).max(6).default(0),
  keep: z.number().int().min(1).max(90).default(7),
});
const restoreSchema = z.object({ confirmName: z.string() });

/**
 * Backups of a database are for whoever may use the database: they already have its password. Putting
 * one back, and deleting one, is for admins.
 */
export async function backupRoutes(app: FastifyInstance): Promise<void> {
  const mayUse = (request: FastifyRequest, projectId: number | null): boolean => {
    const allowed = accessibleProjectIds(app.db, request.session.get('userId'));
    return allowed === null || (projectId !== null && allowed.has(projectId));
  };

  function findDatabase(request: FastifyRequest, reply: FastifyReply): DatabaseRow | null {
    const params = paramsSchema.safeParse(request.params);
    const row = params.success ? app.db.select().from(databases).where(eq(databases.id, params.data.id)).get() : undefined;
    if (row && mayUse(request, row.projectId)) return row;
    reply.code(404).send({ error: 'database not found' });
    return null;
  }

  /** A backup of a database that is gone belongs to no project, so only the unscoped see it. */
  function findBackup(request: FastifyRequest, reply: FastifyReply): { backup: BackupRow; database: DatabaseRow | null } | null {
    const params = paramsSchema.safeParse(request.params);
    const backup = params.success ? app.db.select().from(databaseBackups).where(eq(databaseBackups.id, params.data.id)).get() : undefined;
    const database = backup?.databaseId ? (app.db.select().from(databases).where(eq(databases.id, backup.databaseId)).get() ?? null) : null;
    if (backup && mayUse(request, database?.projectId ?? null)) return { backup, database };
    reply.code(404).send({ error: 'backup not found' });
    return null;
  }

  const audit = (request: FastifyRequest, action: string, targetName: string, meta: Record<string, unknown> = {}): void => {
    recordAudit(app.db, { ...getActor(app.db, request.session.get('userId')), action, targetType: 'database', targetName, meta });
  };
  const actorName = (request: FastifyRequest): string => getActor(app.db, request.session.get('userId')).actorName;

  const toBackup = ({ fileName, ...row }: BackupRow) => ({ ...row, hasFile: app.backups.fileOf({ fileName }) !== null });

  /** Runs `start`, turning a refusal into a 409 that says why. */
  function refusable<T>(reply: FastifyReply, start: () => T): T | null {
    try {
      return start();
    } catch (err) {
      if (!(err instanceof BackupRefused)) throw err;
      reply.code(409).send({ error: err.message });
      return null;
    }
  }

  app.get('/api/databases/:id/backups', async (request, reply) => {
    const database = findDatabase(request, reply);
    if (!database) return reply;
    const plan = app.backups.schedule(database.id);
    return {
      schedule: plan ? { frequency: plan.frequency, hour: plan.hour, weekday: plan.weekday, keep: plan.keep } : { frequency: 'off', hour: 3, weekday: 0, keep: 7 },
      /** The clock the plan is read by. */
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      busy: app.backups.isBusy(database.id),
      backups: app.backups.of(database.id).map(toBackup),
      restore: app.backups.lastRestore(database.id),
    };
  });

  app.put('/api/databases/:id/backups/schedule', async (request, reply) => {
    const database = findDatabase(request, reply);
    if (!database) return reply;
    const parsed = scheduleSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid backup plan' });
    const { frequency, ...rest } = parsed.data;
    app.backups.setSchedule(database.id, frequency === 'off' ? null : { frequency, ...rest });
    audit(request, 'database.backup.schedule', database.name, parsed.data);
    return parsed.data;
  });

  app.post('/api/databases/:id/backups', async (request, reply) => {
    const database = findDatabase(request, reply);
    if (!database) return reply;
    const backup = refusable(reply, () => app.backups.startBackup(database, 'manual', actorName(request)));
    if (!backup) return reply;
    audit(request, 'database.backup', database.name);
    return reply.code(202).send(toBackup(backup));
  });

  app.get('/api/backups', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return reply;
    return app.db.select().from(databaseBackups).orderBy(desc(databaseBackups.id)).all().map(toBackup);
  });

  app.get('/api/backups/:id/download', async (request, reply) => {
    const found = findBackup(request, reply);
    if (!found) return reply;
    const file = app.backups.fileOf(found.backup);
    if (!file) return reply.code(404).send({ error: 'the file of this backup is not there any more' });
    audit(request, 'database.backup.download', found.backup.dbName, { backupId: found.backup.id });
    return reply
      .header('content-type', 'application/gzip')
      .header('content-length', fs.statSync(file).size)
      .header('content-disposition', `attachment; filename="${found.backup.fileName!}"`)
      .header('cache-control', 'no-store')
      .send(fs.createReadStream(file));
  });

  app.post('/api/backups/:id/restore', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return reply;
    const found = findBackup(request, reply);
    if (!found) return reply;
    const { backup, database } = found;
    if (!database) return reply.code(409).send({ error: 'the database of this backup was deleted: download the file and import it into another one' });
    const parsed = restoreSchema.safeParse(request.body);
    if (!parsed.success || parsed.data.confirmName !== database.name) {
      return reply.code(400).send({ error: 'confirmName does not match the database name' });
    }
    const restore = refusable(reply, () => app.backups.startRestore(database, backup, actorName(request)));
    if (!restore) return reply;
    audit(request, 'database.restore', database.name, { backupId: backup.id });
    return reply.code(202).send(restore);
  });

  app.delete('/api/backups/:id', async (request, reply) => {
    if (!requireRole(request, reply, 'admin')) return reply;
    const found = findBackup(request, reply);
    if (!found) return reply;
    if (refusable(reply, () => { app.backups.remove(found.backup); return true; }) === null) return reply;
    audit(request, 'database.backup.delete', found.backup.dbName, { backupId: found.backup.id });
    return reply.code(204).send();
  });
}
