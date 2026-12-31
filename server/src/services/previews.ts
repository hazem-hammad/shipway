/**
 * Previews of pull requests: while a pull request into the project's branch is open, its code runs at
 * an address of its own, with settings of its own.
 *
 * A preview runs code nobody has merged yet, so it is kept apart from everything else:
 *  - only pull requests from a branch of the same repository get one, never one from a fork, whose
 *    author may be anybody;
 *  - its `.env` holds what the project's "preview settings" say and nothing of the project's own;
 *  - its build and its app are closed off from the other projects (`SysOps.projectRun`, and
 *    `closedOff` in `system/templates.ts`). A PHP project cannot be: every PHP site on the server is
 *    run by one shared PHP service, as one user, which can read every project's settings. So PHP
 *    projects are refused (`previewRefusal`).
 *
 * Behind each preview is a row in `projects` with `previewOf` set, so that deploying, addresses, logs
 * and access work as for any project.
 */
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { ShipwayDb } from '../db/index.js';
import { deployments, projectPreviews, projects } from '../db/schema.js';
import type { DeployQueue } from '../deploy/queue.js';
import { projectOptions } from '../lib/projectoptions.js';
import type { SecretBox } from '../lib/secretbox.js';
import { allocatePort } from '../system/ports.js';
import { SLUG_RE } from '../system/templates.js';
import { builtInHost, hostTakenBy } from './addresses.js';
import { recordAudit } from './audit.js';
import type { ProjectRow, ProvisionDeps } from './provisioner.js';
import { deprovisionProject, provisionProject } from './provisioner.js';

export const MAX_PREVIEWS = 10;
/** Kept low on purpose: a preview shares the server with everything that is live. */
const PREVIEW_MEMORY_MB = 1024;
const PREVIEW_CPU_PCT = 100;
/** Written in the preview settings, it becomes the preview's own address. */
const URL_PLACEHOLDER = '{{PREVIEW_URL}}';
/** How long a running deployment gets to stop before its preview is removed. */
const STOP_WAIT_MS = 60_000;

export interface PullRequestEvent {
  action: string;
  number: number;
  title: string;
  /** `owner/name` of the repository the pull request is in. */
  repo: string;
  headRepo: string | null;
  headBranch: string;
  headSha: string;
  baseBranch: string;
}

export interface PreviewDeps {
  db: ShipwayDb;
  queue: DeployQueue;
  secretBox: SecretBox;
  provision: () => ProvisionDeps;
}

type PreviewRow = typeof projectPreviews.$inferSelect;
type Actor = { actorId: number | null; actorName: string };

const GITHUB: Actor = { actorId: null, actorName: 'github' };

/** Why this project cannot have previews, or `null` when it can. */
export function previewRefusal(project: Pick<ProjectRow, 'type' | 'repo' | 'repoUrl' | 'previewOf'>): string | null {
  if (project.previewOf !== null) return 'This is a preview itself.';
  if (project.repo === '' || project.repoUrl) return 'Previews need a repository connected through the GitHub App: that is how Shipway hears about pull requests.';
  if (project.type === 'php') {
    return 'PHP projects cannot have previews yet. All PHP sites on this server share one PHP service, so the code of a pull request could read the settings and files of every other project.';
  }
  if (project.type === 'python') return 'Python projects cannot have previews yet.';
  return null;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `shop-pr-12`, cut to the longest slug there may be. */
export function previewSlug(slug: string, prNumber: number): string {
  const end = `-pr-${String(prNumber)}`;
  return `${slug.slice(0, 40 - end.length).replace(/-+$/, '')}${end}`;
}

export class Previews {
  /** One chain of work per project: two events about one pull request never overlap. */
  private readonly work = new Map<number, Promise<void>>();

  constructor(private readonly deps: PreviewDeps) {}

  /** Starts what a pull request event asks for. Answers with the projects it concerns, or why none. */
  handle(event: PullRequestEvent): { projects: number[] } | { ignored: string } {
    if (!['opened', 'reopened', 'synchronize', 'edited', 'closed'].includes(event.action)) return { ignored: 'nothing to do for this action' };
    const parents = this.deps.db.select().from(projects).where(and(eq(projects.repo, event.repo), isNull(projects.previewOf))).all();

    const concerned: number[] = [];
    let reason = 'no project with previews on uses this repository';
    for (const parent of parents) {
      const on = parent.previewEnabled && previewRefusal(parent) === null;
      const wanted = on && event.action !== 'closed' && event.baseBranch === parent.branch;
      if (wanted && event.headRepo !== event.repo) {
        reason = 'pull requests from a fork get no preview';
        continue;
      }
      if (!wanted && !this.row(parent.id, event.number)) {
        if (on) reason = 'this pull request has no preview';
        continue;
      }
      concerned.push(parent.id);
      this.enqueue(parent.id, () => (wanted ? this.open(parent.id, event) : this.remove(parent.id, event.number, GITHUB)));
    }
    return concerned.length > 0 ? { projects: concerned } : { ignored: reason };
  }

  /** Removes one preview, or all of them. Resolves when they are gone. */
  async removeNow(parentId: number, actor: Actor, prNumber?: number): Promise<void> {
    await this.enqueue(parentId, async () => {
      const rows = this.deps.db.select().from(projectPreviews).where(eq(projectPreviews.projectId, parentId)).all();
      for (const row of rows) if (prNumber === undefined || row.prNumber === prNumber) await this.remove(parentId, row.prNumber, actor);
    });
  }

  /** Resolves once nothing is being made or removed. */
  async idle(): Promise<void> {
    while (this.work.size > 0) await Promise.all(this.work.values());
  }

  /** Finishes removals that a restart cut short. */
  recover(): void {
    for (const row of this.deps.db.select().from(projectPreviews).where(eq(projectPreviews.status, 'removing')).all()) {
      void this.enqueue(row.projectId, () => this.remove(row.projectId, row.prNumber, { actorId: null, actorName: 'system' }));
    }
  }

  private enqueue(parentId: number, job: () => Promise<void>): Promise<void> {
    const run = (this.work.get(parentId) ?? Promise.resolve()).then(job).catch((err: unknown) => {
      console.error(`shipway: preview work for project ${String(parentId)} failed: ${errMessage(err)}`);
    });
    this.work.set(parentId, run);
    void run.then(() => {
      if (this.work.get(parentId) === run) this.work.delete(parentId);
    });
    return run;
  }

  private row(parentId: number, prNumber: number): PreviewRow | undefined {
    return this.deps.db.select().from(projectPreviews).where(and(eq(projectPreviews.projectId, parentId), eq(projectPreviews.prNumber, prNumber))).get();
  }

  private project(id: number): ProjectRow | undefined {
    return this.deps.db.select().from(projects).where(eq(projects.id, id)).get();
  }

  private async open(parentId: number, event: PullRequestEvent): Promise<void> {
    const { db } = this.deps;
    const parent = this.project(parentId);
    if (!parent?.previewEnabled || previewRefusal(parent) !== null) return; // changed while this waited

    let row = this.row(parentId, event.number);
    if (row) db.update(projectPreviews).set({ title: event.title, branch: event.headBranch }).where(eq(projectPreviews.id, row.id)).run();
    let preview = row?.previewId ? this.project(row.previewId) : undefined;
    if (preview && event.action === 'edited') return; // a new title is no new code

    if (!preview) {
      const taken = db.select().from(projectPreviews).where(and(eq(projectPreviews.projectId, parentId), inArray(projectPreviews.status, ['active', 'removing']))).all().filter((other) => other.id !== row?.id).length;
      const full = taken >= parent.previewLimit;
      const next = {
        status: full ? ('waiting' as const) : ('active' as const),
        reason: full ? `This project may have ${String(parent.previewLimit)} previews at once. Close another pull request or remove its preview, then push to this one again.` : null,
      };
      if (row) db.update(projectPreviews).set(next).where(eq(projectPreviews.id, row.id)).run();
      else db.insert(projectPreviews).values({ projectId: parentId, prNumber: event.number, title: event.title, branch: event.headBranch, ...next }).run();
      row = this.row(parentId, event.number)!;
      if (full) return;

      try {
        preview = await this.create(parent, row);
      } catch (err) {
        db.update(projectPreviews).set({ status: 'failed', previewId: null, reason: errMessage(err).slice(0, 500) }).where(eq(projectPreviews.id, row.id)).run();
        return;
      }
      recordAudit(db, { ...GITHUB, action: 'preview.create', targetType: 'project', targetName: parent.slug, meta: { pullRequest: event.number, address: builtInHost(db, preview) } });
    }

    // Written again each time, so a push also brings changed preview settings.
    db.update(projects).set({ branch: event.headBranch, envEncrypted: this.previewEnv(parent, preview) }).where(eq(projects.id, preview.id)).run();
    this.deps.queue.enqueue({ projectId: preview.id, trigger: 'push', commitSha: event.headSha, commitMessage: event.title });
  }

  private previewEnv(parent: ProjectRow, preview: ProjectRow): Buffer | null {
    if (!parent.previewEnvEncrypted) return null;
    const text = this.deps.secretBox.decrypt(parent.previewEnvEncrypted);
    return this.deps.secretBox.encrypt(text.replaceAll(URL_PLACEHOLDER, `https://${builtInHost(this.deps.db, preview) ?? ''}`));
  }

  private async create(parent: ProjectRow, row: PreviewRow): Promise<ProjectRow> {
    const { db } = this.deps;
    const slug = previewSlug(parent.slug, row.prNumber);
    if (!SLUG_RE.test(slug)) throw new Error(`"${slug}" cannot be an address`);
    if (db.select({ id: projects.id }).from(projects).where(eq(projects.slug, slug)).get()) throw new Error(`another project is already called ${slug}`);
    const host = builtInHost(db, { slug, subdomain: null, baseDomainId: parent.baseDomainId });
    const takenBy = host === null ? null : hostTakenBy(db, host);
    if (takenBy) throw new Error(`${host ?? ''} is already used by ${takenBy}`);

    const ports = db.select({ port: projects.port }).from(projects).all().flatMap((other) => (other.port === null ? [] : [other.port]));
    const options = projectOptions(parent);
    // Each column by name: a new one must be thought about before a pull request's code gets it. The
    // scripts before and after a deploy are left out, as they are often written for the live server.
    const preview = db
      .insert(projects)
      .values({
        name: `${parent.name} #${String(row.prNumber)}`,
        slug,
        previewOf: parent.id,
        repo: parent.repo,
        branch: row.branch,
        type: parent.type,
        nodeVersion: parent.nodeVersion,
        publicDir: parent.publicDir,
        installCmd: parent.installCmd,
        buildCmd: parent.buildCmd,
        startCmd: parent.startCmd,
        healthCheckPath: parent.healthCheckPath,
        port: parent.type === 'static' ? null : allocatePort(ports),
        autoDeploy: false,
        smtpMode: 'none',
        // A site behind a password has its previews behind the same one.
        authEnabled: parent.authEnabled,
        authUser: parent.authUser,
        authHash: parent.authHash,
        baseDomainId: parent.baseDomainId,
        options: {
          ...options,
          noindex: true,
          maintenance: false,
          releasesToKeep: 1,
          memoryMaxMb: Math.min(options.memoryMaxMb ?? PREVIEW_MEMORY_MB, PREVIEW_MEMORY_MB),
          cpuQuotaPct: Math.min(options.cpuQuotaPct ?? PREVIEW_CPU_PCT, PREVIEW_CPU_PCT),
        },
      })
      .returning()
      .get();
    db.update(projectPreviews).set({ previewId: preview.id }).where(eq(projectPreviews.id, row.id)).run();
    try {
      await provisionProject(this.deps.provision(), preview.id);
    } catch (err) {
      await deprovisionProject(this.deps.provision(), preview.id);
      throw err;
    }
    return preview;
  }

  private async remove(parentId: number, prNumber: number, actor: Actor): Promise<void> {
    const { db, queue } = this.deps;
    const row = this.row(parentId, prNumber);
    if (!row) return;
    db.update(projectPreviews).set({ status: 'removing', reason: null }).where(eq(projectPreviews.id, row.id)).run();
    if (row.previewId !== null) {
      const running = db
        .select({ id: deployments.id })
        .from(deployments)
        .where(and(eq(deployments.projectId, row.previewId), inArray(deployments.status, ['queued', 'running'])))
        .all();
      for (const deployment of running) queue.cancel(deployment.id);
      const until = Date.now() + STOP_WAIT_MS;
      while (queue.isBusy(row.previewId) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
      await deprovisionProject(this.deps.provision(), row.previewId);
    }
    db.delete(projectPreviews).where(eq(projectPreviews.id, row.id)).run();
    recordAudit(db, { ...actor, action: 'preview.remove', targetType: 'project', targetName: this.project(parentId)?.slug ?? '', meta: { pullRequest: prNumber } });
  }
}
