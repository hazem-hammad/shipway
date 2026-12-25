import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq, sql } from 'drizzle-orm';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { auditEvents, deployments, projectNotificationEvents, projectNotificationRecipients, projects, users } from '../src/db/schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_FOLDER = path.resolve(__dirname, '../drizzle');

function tmpDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipway-migration-test-'));
  return path.join(dir, 'shipway.db');
}

/**
 * Simulates a real pre-v2 db on disk: applies ONLY migration 0000 (via drizzle's own migrator, so
 * its `__drizzle_migrations` bookkeeping table matches exactly what a live v1 install has), then
 * inserts a couple of legacy-shape rows with raw SQL (the typed `schema.ts` already has the v2
 * columns, so a typed insert here would silently assume they exist).
 */
function buildLegacyV1Db(dbPath: string): void {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipway-legacy-migrations-'));
  fs.mkdirSync(path.join(legacyDir, 'meta'));
  fs.copyFileSync(path.join(MIGRATIONS_FOLDER, '0000_clever_nick_fury.sql'), path.join(legacyDir, '0000_clever_nick_fury.sql'));
  fs.copyFileSync(path.join(MIGRATIONS_FOLDER, 'meta/0000_snapshot.json'), path.join(legacyDir, 'meta/0000_snapshot.json'));
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  journal.entries = journal.entries.filter((e) => e.tag === '0000_clever_nick_fury');
  fs.writeFileSync(path.join(legacyDir, 'meta/_journal.json'), JSON.stringify(journal));

  const client = new Database(dbPath);
  client.pragma('journal_mode = WAL');
  client.pragma('foreign_keys = ON');
  const db = drizzle({ client });
  migrate(db, { migrationsFolder: legacyDir });

  // Two pre-existing users (legacy column set only: no role/status/invite_* columns yet) — the
  // earliest by id ('Alice', inserted first) is the one owner-bootstrap must promote.
  const insertUser = client.prepare('INSERT INTO users (name, email, password_hash, created_at) VALUES (?, ?, ?, ?)');
  insertUser.run('Alice', 'alice@example.com', 'hash-a', Date.now() - 10_000);
  insertUser.run('Bob', 'bob@example.com', 'hash-b', Date.now());

  const insertProject = client.prepare(
    "INSERT INTO projects (name, slug, repo, branch, type, shared_paths, smtp_mode, created_at) VALUES (?, ?, ?, ?, ?, '[]', 'mailpit', ?)",
  );
  insertProject.run('My App', 'my-app', 'acme/my-app', 'main', 'node', Date.now());

  client.close();
}

/** A minimal project row, for the FK-scoped tests below. */
function insertBareProject(db: ReturnType<typeof openDb>, slug: string): number {
  db.insert(projects).values({ name: slug, slug, repo: `acme/${slug}`, branch: 'main', type: 'static' }).run();
  const row = db.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug)).get();
  if (!row) throw new Error('failed to insert test project');
  return row.id;
}

describe('migrations 0005/0006 — fresh install', () => {
  it('drops the instance-wide notification channel tables (notifications are per-project now)', () => {
    const db = openDb(tmpDbPath());

    const tableNames = new Set(db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => row.name));
    expect(tableNames.has('notification_channels')).toBe(false);
    expect(tableNames.has('notification_subscriptions')).toBe(false);
    expect(tableNames.has('project_notification_recipients')).toBe(true);
    expect(tableNames.has('project_notification_events')).toBe(true);
  });

  it('project_notification_recipients rejects the same address twice on one project, but allows it across projects', () => {
    const db = openDb(tmpDbPath());
    const shop = insertBareProject(db, 'shop');
    const blog = insertBareProject(db, 'blog');

    db.insert(projectNotificationRecipients).values({ projectId: shop, email: 'ops@example.com' }).run();
    expect(() => db.insert(projectNotificationRecipients).values({ projectId: shop, email: 'ops@example.com' }).run()).toThrow();

    // The same person can be on two different projects' lists — the uniqueness is per project.
    expect(() => db.insert(projectNotificationRecipients).values({ projectId: blog, email: 'ops@example.com' }).run()).not.toThrow();
  });

  it('project_notification_events rejects a duplicate (project, event) pair', () => {
    const db = openDb(tmpDbPath());
    const projectId = insertBareProject(db, 'shop');

    db.insert(projectNotificationEvents).values({ projectId, event: 'deploy_failed' }).run();
    expect(() => db.insert(projectNotificationEvents).values({ projectId, event: 'deploy_failed' }).run()).toThrow();
  });

  it('backfills the default event set for projects that already existed before the upgrade', () => {
    const dbPath = tmpDbPath();
    const client = build0001StateDb(dbPath);

    // A project row seeded at 0001 shape, i.e. one that predates project notifications entirely.
    client
      .prepare("INSERT INTO projects (name, slug, repo, branch, type, shared_paths, smtp_mode, created_at) VALUES (?, ?, ?, ?, ?, '[]', 'mailpit', ?)")
      .run('Shop', 'shop', 'acme/shop', 'main', 'node', Date.now());
    client.close();

    const db = openDb(dbPath); // applies 0002..0006, including 0006's backfill
    const projectId = db.select({ id: projects.id }).from(projects).where(eq(projects.slug, 'shop')).get()!.id;

    const events = db
      .select({ event: projectNotificationEvents.event })
      .from(projectNotificationEvents)
      .where(eq(projectNotificationEvents.projectId, projectId))
      .all()
      .map((row) => row.event)
      .sort();
    expect(events).toEqual(['backup_failed', 'deploy_canceled', 'deploy_failed', 'deploy_rolled_back', 'project_down', 'project_recovered']);

    // No recipients are invented — an upgraded install still emails nobody until someone says so.
    expect(db.select().from(projectNotificationRecipients).all()).toHaveLength(0);
  });

  it('both project notification tables cascade on project delete', () => {
    const db = openDb(tmpDbPath());
    const projectId = insertBareProject(db, 'shop');
    db.insert(projectNotificationRecipients).values({ projectId, email: 'ops@example.com' }).run();
    db.insert(projectNotificationEvents).values({ projectId, event: 'deploy_failed' }).run();

    db.delete(projects).where(eq(projects.id, projectId)).run();

    expect(db.select().from(projectNotificationRecipients).all()).toHaveLength(0);
    expect(db.select().from(projectNotificationEvents).all()).toHaveLength(0);
  });
});

/**
 * Builds a 0001-state db on disk (0000+0001 applied via drizzle's own migrator, so its
 * `__drizzle_migrations` bookkeeping matches a real pre-0002 install; 0002 left pending) and returns
 * the raw better-sqlite3 client, left OPEN, so the caller can seed pre-0002-shape rows with raw SQL
 * (the typed `schema.ts` already has 0002's columns, so a typed insert here would silently assume
 * they exist) before closing it and handing off to `openDb`, which applies the pending 0002
 * migration via the production path.
 */
function build0001StateDb(dbPath: string): Database.Database {
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipway-legacy-0001-migrations-'));
  fs.mkdirSync(path.join(legacyDir, 'meta'));
  fs.copyFileSync(path.join(MIGRATIONS_FOLDER, '0000_clever_nick_fury.sql'), path.join(legacyDir, '0000_clever_nick_fury.sql'));
  fs.copyFileSync(path.join(MIGRATIONS_FOLDER, '0001_overconfident_karen_page.sql'), path.join(legacyDir, '0001_overconfident_karen_page.sql'));
  fs.copyFileSync(path.join(MIGRATIONS_FOLDER, 'meta/0000_snapshot.json'), path.join(legacyDir, 'meta/0000_snapshot.json'));
  fs.copyFileSync(path.join(MIGRATIONS_FOLDER, 'meta/0001_snapshot.json'), path.join(legacyDir, 'meta/0001_snapshot.json'));
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as { entries: { tag: string }[] };
  // Allowlist, not a blacklist: this fixture copies exactly the 0000 and 0001 SQL files above, so the
  // journal must list exactly those two. Excluding later migrations by name instead meant every new
  // migration added to the folder broke this fixture with "No file 000N_....sql found".
  const LEGACY_TAGS = ['0000_clever_nick_fury', '0001_overconfident_karen_page'];
  journal.entries = journal.entries.filter((e) => LEGACY_TAGS.includes(e.tag));
  fs.writeFileSync(path.join(legacyDir, 'meta/_journal.json'), JSON.stringify(journal));

  const client = new Database(dbPath);
  client.pragma('journal_mode = WAL');
  client.pragma('foreign_keys = ON');
  const preDb = drizzle({ client });
  migrate(preDb, { migrationsFolder: legacyDir });
  return client;
}

describe('migration upgrade from a pre-0002 (0000+0001) db', () => {
  it('ends with the legacy channel tables gone and the per-project ones in their place', () => {
    const dbPath = tmpDbPath();
    const client = build0001StateDb(dbPath);

    // Raw insert against the pre-0002 shape (no type/target columns exist yet on disk). Migration
    // 0005 later drops this table outright — a v2 install's channels do not survive the move to
    // per-project notifications, and cannot: a channel has no project to belong to.
    client.prepare('INSERT INTO notification_channels (name, url, created_at) VALUES (?, ?, ?)').run('legacy-slack', 'https://hooks.slack.com/services/legacy', Date.now());
    client.close();

    // Production path: applies every pending migration, 0002 through 0006.
    const db = openDb(dbPath);

    const tableNames = new Set(db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => row.name));
    expect(tableNames.has('notification_channels')).toBe(false);
    expect(tableNames.has('notification_subscriptions')).toBe(false);
    expect(tableNames.has('project_notification_recipients')).toBe(true);
    expect(tableNames.has('project_notification_events')).toBe(true);
  });

  /**
   * BLOCKER regression (found in review): drizzle's `migrate()` wraps every pending migration in one
   * `BEGIN...COMMIT`, and SQLite silently NO-OPS a `PRAGMA foreign_keys=OFF/ON` issued INSIDE an
   * already-open transaction — so 0002's own `PRAGMA foreign_keys=OFF/ON` lines (around its
   * `DROP TABLE notification_channels` + recreate/rename table-rebuild) did nothing, FK enforcement
   * stayed ON for the whole transaction, and the `DROP TABLE` cascade-deleted every
   * `notification_subscriptions` row (`channel_id ... ON DELETE CASCADE`) before the table was even
   * recreated. Invisible on a fresh install (nothing to cascade away) and invisible to the test above
   * (it never seeded a subscription row) — but on any real v2 install with live event routing
   * configured, upgrading to 0002 silently deleted every subscription. Fixed in `db/index.ts`'s
   * `openDb` by toggling the pragma OUTSIDE the transaction `migrate()` opens (the only place it
   * actually takes effect), restored in a `finally`.
   */
  it('BLOCKER regression: preserves FK-referencing rows across the 0002 table-rebuild', () => {
    const dbPath = tmpDbPath();
    const client = build0001StateDb(dbPath);

    // A project + a deployment referencing it — unrelated to 0002's table-rebuild, but a real
    // upgrade has plenty of other FK-referencing rows too; proves the FK toggle is scoped to exactly
    // the migration transaction and doesn't collaterally corrupt anything else.
    client
      .prepare("INSERT INTO projects (name, slug, repo, branch, type, shared_paths, smtp_mode, created_at) VALUES (?, ?, ?, ?, ?, '[]', 'mailpit', ?)")
      .run('Shop', 'shop', 'acme/shop', 'main', 'node', Date.now());
    const projectId = client.prepare('SELECT id FROM projects WHERE slug = ?').get('shop') as { id: number };
    client.prepare("INSERT INTO deployments (project_id, status, trigger) VALUES (?, 'success', 'manual')").run(projectId.id);

    // The critical case: a notification channel WITH subscriptions referencing it (0001's schema —
    // no type/target columns exist on disk yet).
    client.prepare('INSERT INTO notification_channels (name, url, created_at) VALUES (?, ?, ?)').run('ops', 'https://hooks.slack.com/services/ops', Date.now());
    const channelId = client.prepare('SELECT id FROM notification_channels WHERE name = ?').get('ops') as { id: number };
    client.prepare('INSERT INTO notification_subscriptions (event, channel_id) VALUES (?, ?)').run('deploy_failed', channelId.id);
    client.prepare('INSERT INTO notification_subscriptions (event, channel_id) VALUES (?, ?)').run('deploy_succeeded', channelId.id);

    // A user + an audit row referencing them (ON DELETE SET NULL — a different FK shape than the
    // subscriptions' CASCADE, seeded for the same "nothing else breaks" reason as the project above).
    client.prepare('INSERT INTO users (name, email, password_hash, created_at) VALUES (?, ?, ?, ?)').run('Ada', 'ada@example.com', 'hash', Date.now());
    const userId = client.prepare('SELECT id FROM users WHERE email = ?').get('ada@example.com') as { id: number };
    client
      .prepare('INSERT INTO audit_events (actor_id, actor_name, action, target_type, target_name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(userId.id, 'Ada', 'x', 't', 'n', Date.now());

    client.close();

    // Production path: applies the pending 0002 migration (the table-rebuild that previously
    // cascade-deleted every notification_subscriptions row).
    const db = openDb(dbPath);

    // The channel/subscription rows themselves are gone by the end of the chain — migration 0005
    // drops those tables. What this test still pins down is the pragma handling: the FK-referencing
    // rows in every OTHER table have to survive 0002's rebuild untouched. Before the fix they did
    // not, because FK enforcement stayed on for the whole migration transaction.
    const tableNames = new Set(db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => row.name));
    expect(tableNames.has('notification_channels')).toBe(false);

    expect(db.select().from(projects).where(eq(projects.slug, 'shop')).get()).toBeDefined();
    expect(db.select().from(deployments).where(eq(deployments.projectId, projectId.id)).all()).toHaveLength(1);
    const auditRow = db.select().from(auditEvents).where(eq(auditEvents.targetName, 'n')).get();
    expect(auditRow?.actorId).toBe(userId.id);

    // FK integrity is genuinely intact afterward (not just "no error was thrown" during migration) —
    // `PRAGMA foreign_key_check` returns one row per violation, so an empty result means clean.
    const violations = db.all<Record<string, unknown>>(sql`PRAGMA foreign_key_check`);
    expect(violations).toHaveLength(0);

    // Normal operation resumes with FK enforcement ON — `openDb`'s `finally` must restore it (same
    // expectation `db.test.ts`'s "runs migrations and applies WAL + foreign_keys pragmas" already has).
    const fk = db.get<{ foreign_keys: number }>(sql`PRAGMA foreign_keys`);
    expect(fk?.foreign_keys).toBe(1);
  });

  it('running the full migration set fresh matches applying it on top of an existing db (no schema divergence)', () => {
    // Every table/index definition, normalized, for a db built two different ways: straight through
    // on an empty file, versus the 0001-state db above with 0002..0006 applied on top. An upgraded
    // install that ends up with even a slightly different schema than a fresh one is the bug this
    // catches — it's what makes a query work on one host and fail on another.
    const schemaOf = (db: ReturnType<typeof openDb>): string[] =>
      db
        .all<{ type: string; name: string; sql: string | null }>(
          sql`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations'`,
        )
        .map((row) => `${row.type} ${row.name}: ${(row.sql ?? '').replace(/\s+/g, ' ').trim()}`)
        .sort();

    const fresh = openDb(tmpDbPath());

    const upgradedPath = tmpDbPath();
    build0001StateDb(upgradedPath).close();
    const upgraded = openDb(upgradedPath);

    expect(schemaOf(upgraded)).toEqual(schemaOf(fresh));
  });
});

describe('migration 0001 — fresh install', () => {
  it('creates every v2 table/column on a brand-new db', () => {
    const db = openDb(tmpDbPath());

    const tableNames = new Set(
      db.all<{ name: string }>(sql`SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => row.name),
    );
    // notification_channels/notification_subscriptions are created by 0001 too, but dropped again by
    // 0005 — `openDb` applies the whole chain, so they're deliberately absent here. Their
    // replacements are asserted in the migrations 0005/0006 block above.
    for (const table of ['audit_events', 'project_notification_recipients', 'project_notification_events']) {
      expect(tableNames.has(table)).toBe(true);
    }

    const projectColumns = db.all<{ name: string }>(sql`PRAGMA table_info(projects)`).map((c) => c.name);
    expect(projectColumns).toContain('repo_url');

    const userColumns = db.all<{ name: string }>(sql`PRAGMA table_info(users)`).map((c) => c.name);
    expect(userColumns).toEqual(expect.arrayContaining(['role', 'status', 'invite_token', 'invite_expires_at']));
  });

  it('defaults a freshly inserted user to role member / status active', () => {
    const db = openDb(tmpDbPath());
    db.insert(users).values({ name: 'Grace Hopper', email: 'grace@example.com', passwordHash: 'hash' }).run();

    const row = db.select().from(users).where(eq(users.email, 'grace@example.com')).get();
    expect(row?.role).toBe('member');
    expect(row?.status).toBe('active');
    expect(row?.inviteToken).toBeNull();
    expect(row?.inviteExpiresAt).toBeNull();
  });

  it('projects.repoUrl defaults to null and can be set', () => {
    const db = openDb(tmpDbPath());
    db.insert(projects)
      .values({ name: 'Git URL App', slug: 'git-url-app', repo: '', branch: 'main', type: 'static', repoUrl: 'https://example.com/acme/app.git' })
      .run();

    const row = db.select().from(projects).where(eq(projects.slug, 'git-url-app')).get();
    expect(row?.repoUrl).toBe('https://example.com/acme/app.git');
  });

  it('audit_events.actorId is set null (not cascade-deleted) when the actor user is removed', () => {
    const db = openDb(tmpDbPath());
    db.insert(users).values({ name: 'Ada', email: 'ada@example.com', passwordHash: 'hash' }).run();
    const user = db.select({ id: users.id }).from(users).get()!;
    db.insert(auditEvents).values({ actorId: user.id, actorName: 'Ada', action: 'x', targetType: 't', targetName: 'n' }).run();

    db.delete(users).where(eq(users.id, user.id)).run();

    const row = db.select().from(auditEvents).all()[0];
    expect(row?.actorId).toBeNull();
    expect(row?.actorName).toBe('Ada'); // captured at write time, survives the user's deletion
  });

  it('a lone fresh user is NOT auto-promoted to owner by openDb (setup/admin does that directly)', () => {
    const db = openDb(tmpDbPath());
    db.insert(users).values({ name: 'Grace Hopper', email: 'grace@example.com', passwordHash: 'hash' }).run();

    const row = db.select().from(users).where(eq(users.email, 'grace@example.com')).get();
    expect(row?.role).toBe('member');
  });
});

describe('migration 0001 — upgrade from a legacy (0000-only) v1 db', () => {
  it('applies cleanly on top of existing rows, preserving their data', () => {
    const dbPath = tmpDbPath();
    buildLegacyV1Db(dbPath);

    const db = openDb(dbPath); // production path: applies pending migration 0001 + owner bootstrap

    const alice = db.select().from(users).where(eq(users.email, 'alice@example.com')).get();
    expect(alice).toBeDefined();
    expect(alice?.name).toBe('Alice');

    const project = db.select().from(projects).where(eq(projects.slug, 'my-app')).get();
    expect(project).toBeDefined();
    expect(project?.repoUrl).toBeNull();
  });

  it('promotes the earliest-created user (lowest id) to owner when no owner exists yet', () => {
    const dbPath = tmpDbPath();
    buildLegacyV1Db(dbPath);

    const db = openDb(dbPath);

    const alice = db.select().from(users).where(eq(users.email, 'alice@example.com')).get();
    const bob = db.select().from(users).where(eq(users.email, 'bob@example.com')).get();
    expect(alice?.role).toBe('owner');
    expect(bob?.role).toBe('member');
  });

  it('is idempotent: re-opening an already-upgraded db does not touch the existing owner', () => {
    const dbPath = tmpDbPath();
    buildLegacyV1Db(dbPath);
    openDb(dbPath);

    // Promote Bob by hand (simulating a future role-management action) and re-open — the boot hook
    // must not "fix" this back onto the earliest user, since an owner already exists.
    const first = openDb(dbPath);
    const bob = first.select().from(users).where(eq(users.email, 'bob@example.com')).get()!;
    first.update(users).set({ role: 'admin' }).where(eq(users.id, bob.id)).run();

    const second = openDb(dbPath);
    const alice = second.select().from(users).where(eq(users.email, 'alice@example.com')).get();
    const bobAgain = second.select().from(users).where(eq(users.email, 'bob@example.com')).get();
    expect(alice?.role).toBe('owner');
    expect(bobAgain?.role).toBe('admin');
  });

  it('running the full migration set (0000+0001) fresh matches applying 0000 then 0001 on an existing db (no divergence)', () => {
    const legacyPath = tmpDbPath();
    buildLegacyV1Db(legacyPath);
    const upgraded = openDb(legacyPath);

    const freshPath = tmpDbPath();
    const fresh = openDb(freshPath);

    const upgradedColumns = upgraded.all<{ name: string }>(sql`PRAGMA table_info(users)`).map((c) => c.name).sort();
    const freshColumns = fresh.all<{ name: string }>(sql`PRAGMA table_info(users)`).map((c) => c.name).sort();
    expect(upgradedColumns).toEqual(freshColumns);
  });
});
