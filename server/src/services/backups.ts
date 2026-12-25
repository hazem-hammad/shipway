/**
 * Database backups: planned, on request, and the one taken before every restore.
 *
 * The files are in `<dataDir>/backups`, which only Shipway's own account can open and no web server
 * serves. Each is the engine's own plain-SQL dump, gzipped, made as the database's own user, so any
 * `mysql`/`psql` can read one back without Shipway.
 *
 * One dump or restore runs at a time: they are heavy on the disk and none is urgent.
 */
import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { execa } from 'execa';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import type { Config } from '../config.js';
import { databaseBackupSchedules, databaseBackups, databaseRestores, databases } from '../db/schema.js';
import { adminUrl, connectionForDatabase } from './dbconnections.js';
import { isReservedDbName, type DbAdmin, type DbAdminTarget } from './dbprovision.js';
import { sendProjectAlert, type AlertDeps } from './projectalert.js';

export type DatabaseRow = typeof databases.$inferSelect;
export type BackupRow = typeof databaseBackups.$inferSelect;
export type RestoreRow = typeof databaseRestores.$inferSelect;
export type ScheduleRow = typeof databaseBackupSchedules.$inferSelect;
export type SchedulePlan = Pick<ScheduleRow, 'frequency' | 'hour' | 'weekday' | 'keep'>;

const KEPT_SAFETY = 3;
const KEPT_FAILED = 10;
/** Backups on request are never deleted by themselves, so there is a limit to them. */
export const MAX_MANUAL = 30;
/** Never fill the disk the sites live on. */
const FREE_BYTES = 1024 ** 3;

/** A reason the person who asked can do something about. */
export class BackupRefused extends Error {}

export interface BackupDeps extends AlertDeps {
  cfg: Config;
  dbAdmin: DbAdmin;
  now?: () => number;
  /** Bytes free where the backups are kept. */
  freeBytes?: (dir: string) => Promise<number>;
}

/** The last planned time at or before `now`, in the server's own time. */
export function lastSlot(plan: Pick<ScheduleRow, 'frequency' | 'hour' | 'weekday'>, now: number): number {
  const slot = new Date(now);
  slot.setMinutes(0, 0, 0);
  if (plan.frequency === 'hourly') return slot.getTime();
  slot.setHours(plan.hour);
  if (plan.frequency === 'weekly') slot.setDate(slot.getDate() - ((slot.getDay() - plan.weekday + 7) % 7));
  if (slot.getTime() > now) slot.setDate(slot.getDate() - (plan.frequency === 'weekly' ? 7 : 1));
  return slot.getTime();
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 1000);

/**
 * Takes `DEFINER=...` out of the statements that make views, triggers and routines. Whoever restores
 * then owns them, instead of the restore failing because it may not make things in another's name.
 * mysqldump writes every line of data starting with INSERT, so no data can match.
 */
async function dropDefiners(from: string, to: string): Promise<void> {
  await execa('sed', ['-E', '/^(\\/\\*!50|CREATE DEFINER)/s/DEFINER=`[^`]*`@`[^`]*`//g'], {
    env: { LC_ALL: 'C' },
    stdin: { file: from },
    stdout: { file: to },
  });
}

export class Backups {
  readonly dir: string;
  private readonly now: () => number;
  private readonly busy = new Set<number>();
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: BackupDeps) {
    this.dir = path.join(deps.cfg.dataDir, 'backups');
    this.now = deps.now ?? Date.now;
  }

  /** Marks what a restart of Shipway cut short, and deletes its half-written files. */
  recover(): void {
    const { db } = this.deps;
    const finishedAt = this.now();
    db.update(databaseBackups).set({ status: 'failed', error: 'Shipway restarted while it was running', finishedAt }).where(eq(databaseBackups.status, 'running')).run();
    db.update(databaseRestores)
      .set({ status: 'failed', error: 'Shipway restarted while it was running. Restore again: the backup taken before it is in the list.', finishedAt })
      .where(eq(databaseRestores.status, 'running'))
      .run();
    if (!fs.existsSync(this.dir)) return;
    for (const name of fs.readdirSync(this.dir)) {
      if (name.endsWith('.partial')) fs.rmSync(path.join(this.dir, name), { force: true });
    }
  }

  start(intervalMs: number): void {
    this.timer = setInterval(() => {
      this.tick();
    }, intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** Resolves when everything asked for so far is done. */
  async idle(): Promise<void> {
    await this.chain;
  }

  isBusy(databaseId: number): boolean {
    return this.busy.has(databaseId);
  }

  /** Starts every planned backup that is due. */
  tick(): void {
    const { db } = this.deps;
    for (const plan of db.select().from(databaseBackupSchedules).all()) {
      const slot = lastSlot(plan, this.now());
      if (slot <= plan.lastSlotAt || this.isBusy(plan.databaseId)) continue;
      const database = db.select().from(databases).where(eq(databases.id, plan.databaseId)).get();
      if (!database) continue;
      db.update(databaseBackupSchedules).set({ lastSlotAt: slot }).where(eq(databaseBackupSchedules.databaseId, plan.databaseId)).run();
      this.startBackup(database, 'scheduled', 'system');
    }
  }

  schedule(databaseId: number): ScheduleRow | null {
    return this.deps.db.select().from(databaseBackupSchedules).where(eq(databaseBackupSchedules.databaseId, databaseId)).get() ?? null;
  }

  /** `null` turns it off. The first one is at the next planned time, not at once. */
  setSchedule(databaseId: number, plan: SchedulePlan | null): void {
    const { db } = this.deps;
    if (plan === null) {
      db.delete(databaseBackupSchedules).where(eq(databaseBackupSchedules.databaseId, databaseId)).run();
      return;
    }
    const values = { ...plan, lastSlotAt: lastSlot(plan, this.now()) };
    db.insert(databaseBackupSchedules).values({ databaseId, ...values }).onConflictDoUpdate({ target: databaseBackupSchedules.databaseId, set: values }).run();
    this.prune(databaseId);
  }

  startBackup(database: DatabaseRow, kind: 'manual' | 'scheduled', createdBy: string): BackupRow {
    this.assertFree(database);
    if (kind === 'manual') {
      const manual = this.of(database.id).filter((row) => row.kind === 'manual' && row.status === 'success');
      if (manual.length >= MAX_MANUAL) throw new BackupRefused(`there are already ${String(MAX_MANUAL)} backups made by hand: delete one first`);
    }
    const row = this.insert(database, kind, createdBy);
    this.run(database.id, async () => {
      const done = await this.dump(database, row);
      if (kind === 'scheduled' && done.status === 'failed') await this.reportFailure(database, done);
    });
    return row;
  }

  startRestore(database: DatabaseRow, backup: BackupRow, createdBy: string): RestoreRow {
    this.assertFree(database);
    if (isReservedDbName(database.name)) throw new BackupRefused(`"${database.name}" is a system database: it cannot be replaced`);
    if (backup.status !== 'success' || !this.fileOf(backup)) throw new BackupRefused('the file of this backup is not there any more');
    const restore = this.deps.db
      .insert(databaseRestores)
      .values({ databaseId: database.id, backupId: backup.id, status: 'running', createdBy, startedAt: this.now() })
      .returning()
      .get();
    this.run(database.id, () => this.restore(database, backup, restore));
    return restore;
  }

  of(databaseId: number): BackupRow[] {
    return this.deps.db.select().from(databaseBackups).where(eq(databaseBackups.databaseId, databaseId)).orderBy(desc(databaseBackups.id)).all();
  }

  lastRestore(databaseId: number): RestoreRow | null {
    return this.deps.db.select().from(databaseRestores).where(eq(databaseRestores.databaseId, databaseId)).orderBy(desc(databaseRestores.id)).get() ?? null;
  }

  /** Where a backup's file is, or `null` when there is none. */
  fileOf(backup: Pick<BackupRow, 'fileName'>): string | null {
    if (!backup.fileName) return null;
    const file = path.join(this.dir, path.basename(backup.fileName));
    return fs.existsSync(file) ? file : null;
  }

  remove(backup: BackupRow): void {
    if (backup.status === 'running') throw new BackupRefused('this backup is still running');
    if (backup.databaseId !== null && this.isBusy(backup.databaseId)) throw new BackupRefused('a backup or a restore of this database is running');
    const file = this.fileOf(backup);
    if (file) fs.rmSync(file, { force: true });
    this.deps.db.delete(databaseBackups).where(eq(databaseBackups.id, backup.id)).run();
  }

  private assertFree(database: DatabaseRow): void {
    if (this.isBusy(database.id)) throw new BackupRefused('a backup or a restore of this database is already running');
  }

  private run(databaseId: number, job: () => Promise<void>): void {
    this.busy.add(databaseId);
    this.chain = this.chain
      .then(job)
      .catch((err: unknown) => {
        console.error('shipway: a database backup or restore failed', err);
      })
      .finally(() => this.busy.delete(databaseId));
  }

  private insert(database: DatabaseRow, kind: BackupRow['kind'], createdBy: string): BackupRow {
    return this.deps.db
      .insert(databaseBackups)
      .values({ databaseId: database.id, dbName: database.name, engine: database.engine, kind, status: 'running', createdBy, startedAt: this.now() })
      .returning()
      .get();
  }

  /** The database's server, as the database's own user. */
  private target(database: DatabaseRow): DbAdminTarget {
    const connection = connectionForDatabase(this.deps.db, this.deps.secretBox, database);
    if (!connection) throw new Error(`there are no credentials for the ${database.engine} server this database is on`);
    const password = this.deps.secretBox.decrypt(database.passwordEncrypted);
    return {
      engine: database.engine,
      url: adminUrl(database.engine, connection.endpoint.host, connection.endpoint.port, database.username, password),
      tls: connection.target.tls,
    };
  }

  private async prepare(database: DatabaseRow): Promise<void> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    const free = await (this.deps.freeBytes ?? (async (dir) => { const stat = await fs.promises.statfs(dir); return stat.bavail * stat.bsize; }))(this.dir);
    // A dump is on the disk unpacked while it is made, several times the size of its file.
    const last = this.of(database.id).find((row) => row.status === 'success')?.bytes ?? 0;
    if (free < FREE_BYTES + last * 10) throw new Error(`there is not enough free disk space for a backup (${String(Math.round(free / 1024 ** 2))} MB left)`);
  }

  /** An empty file only Shipway can read, for the client to write into. */
  private scratch(name: string): string {
    const file = path.join(this.dir, `${name}.partial`);
    fs.writeFileSync(file, '', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return file;
  }

  private async dump(database: DatabaseRow, row: BackupRow): Promise<BackupRow> {
    const stamp = new Date(row.startedAt).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    const fileName = `${database.name}-${stamp}-${String(row.id)}.sql.gz`;
    const scratch: string[] = [];
    const update = (values: Partial<BackupRow>): BackupRow =>
      this.deps.db.update(databaseBackups).set({ ...values, finishedAt: this.now() }).where(eq(databaseBackups.id, row.id)).returning().get();
    try {
      await this.prepare(database);
      let sql = this.scratch(`${fileName}.dump`);
      scratch.push(sql);
      await this.deps.dbAdmin.dumpSql(this.target(database), database.name, sql);
      if (database.engine === 'mysql') {
        const clean = this.scratch(`${fileName}.clean`);
        scratch.push(clean);
        await dropDefiners(sql, clean);
        fs.rmSync(sql, { force: true });
        sql = clean;
      }
      const packed = this.scratch(fileName);
      scratch.push(packed);
      await pipeline(fs.createReadStream(sql), createGzip(), fs.createWriteStream(packed));
      const { size } = fs.statSync(packed);
      fs.renameSync(packed, path.join(this.dir, fileName));
      const done = update({ status: 'success', fileName, bytes: size });
      this.prune(database.id);
      return done;
    } catch (err) {
      return update({ status: 'failed', error: errorText(err) });
    } finally {
      for (const file of scratch) fs.rmSync(file, { force: true });
    }
  }

  private async load(database: DatabaseRow, backup: BackupRow): Promise<void> {
    const packed = this.fileOf(backup);
    if (!packed) throw new Error('the file of this backup is not there any more');
    const sql = this.scratch(`restore-${String(backup.id)}-${String(this.now())}`);
    try {
      // Unpacked in full first: a damaged file has to show before the database is emptied.
      await pipeline(fs.createReadStream(packed), createGunzip(), fs.createWriteStream(sql));
      const target = this.target(database);
      await this.deps.dbAdmin.emptyDatabase(target, database.name);
      await this.deps.dbAdmin.importSql(target, database.name, sql);
    } finally {
      fs.rmSync(sql, { force: true });
    }
  }

  private async restore(database: DatabaseRow, backup: BackupRow, restore: RestoreRow): Promise<void> {
    const finish = (values: Partial<RestoreRow>): void => {
      this.deps.db.update(databaseRestores).set({ ...values, finishedAt: this.now() }).where(eq(databaseRestores.id, restore.id)).run();
    };
    const safety = await this.dump(database, this.insert(database, 'safety', restore.createdBy));
    if (safety.status !== 'success') {
      finish({ status: 'failed', error: `Nothing was changed. The database could not be backed up first: ${safety.error ?? ''}` });
      return;
    }
    this.deps.db.update(databaseRestores).set({ safetyBackupId: safety.id }).where(eq(databaseRestores.id, restore.id)).run();

    try {
      await this.load(database, backup);
      finish({ status: 'success' });
    } catch (err) {
      const reason = errorText(err);
      try {
        await this.load(database, safety);
        finish({ status: 'put_back', error: reason });
      } catch (again) {
        finish({ status: 'failed', error: `${reason}\nPutting the database back failed too: ${errorText(again)}\nIts contents are in the backup taken just before.` });
      }
    }
  }

  private prune(databaseId: number): void {
    const rows = this.of(databaseId);
    // The backup a running restore reads, and the one it would put back, stay.
    const inUse = new Set(
      this.deps.db
        .select()
        .from(databaseRestores)
        .where(and(eq(databaseRestores.databaseId, databaseId), eq(databaseRestores.status, 'running'), isNotNull(databaseRestores.backupId)))
        .all()
        .flatMap((row) => [row.backupId, row.safetyBackupId]),
    );
    const good = (kind: BackupRow['kind']): BackupRow[] => rows.filter((row) => row.kind === kind && row.status === 'success');
    const old = [
      ...good('scheduled').slice(this.schedule(databaseId)?.keep ?? Infinity),
      ...good('safety').slice(KEPT_SAFETY),
      ...rows.filter((row) => row.status === 'failed').slice(KEPT_FAILED),
    ].filter((row) => !inUse.has(row.id));
    if (old.length === 0) return;
    for (const row of old) {
      const file = this.fileOf(row);
      if (file) fs.rmSync(file, { force: true });
    }
    this.deps.db.delete(databaseBackups).where(inArray(databaseBackups.id, old.map((row) => row.id))).run();
  }

  /** Once, until a planned backup works again. */
  private async reportFailure(database: DatabaseRow, row: BackupRow): Promise<void> {
    if (database.projectId === null) return;
    const before = this.of(database.id).find((other) => other.kind === 'scheduled' && other.id < row.id);
    if (before?.status === 'failed') return;
    await sendProjectAlert(this.deps, database.projectId, {
      event: 'backup_failed',
      title: `The backup of the database ${database.name} failed`,
      detail: row.error ?? 'No reason was given.',
      page: 'database',
      audit: { action: 'database.backup.failed', meta: { database: database.name } },
    });
  }
}
