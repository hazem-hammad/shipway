/**
 * Adding, changing and removing domains: the base domains projects can be under, and each project's
 * own domains.
 *
 * Getting a certificate takes from seconds to a minute, so it runs after the request has answered: the
 * row is `pending`, then `active` or `failed` with the reason, and can be retried. One runs at a time,
 * because certbot refuses to run twice at once.
 */
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { ShipwayDb } from '../db/index.js';
import { baseDomains, projectDomains, projects } from '../db/schema.js';
import { deleteSetting, getSetting, setSetting } from '../db/settings.js';
import { RESERVED_SLUGS, addressProblem, projectDomain, splitAddress } from '../lib/domain.js';
import type { SecretBox } from '../lib/secretbox.js';
import type { Config } from '../config.js';
import { isDomainName } from '../sysops/types.js';
import {
  baseDomainRow,
  baseDomainToken,
  builtInHost,
  coveringCert,
  deleteOwnRecord,
  dnsForBase,
  domainsOf,
  hasOwnCert,
  hostTakenBy,
  isOwnHost,
  isReservedHost,
  mainBaseDomain,
  mainHost,
  projectBaseDomain,
  type BaseDomainRow,
  type ProjectDomainRow,
  type ProjectRow,
} from './addresses.js';
import type { CloudflareZone, DnsClient } from './cloudflare.js';
import { recordAudit } from './audit.js';
import { applyEnvToRunning } from './envapply.js';
import { rewriteEnvDomain, rewriteEnvHost } from './projectclone.js';
import {
  changeProjectSubdomain,
  currentVhost,
  domainCheckToken,
  reinstallVhost,
  resolveDnsOutcome,
  type ProvisionDeps,
  type SubdomainMoveResult,
} from './provisioner.js';

/** A request that cannot be done, with the status its route answers. */
export class DomainError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409 | 502,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export interface DomainServiceDeps {
  /** Read again for every operation, so changed settings apply at once. */
  provision: () => ProvisionDeps & { secretBox: SecretBox; cfg: Config };
  findZone: (token: string, host: string) => Promise<CloudflareZone | null>;
  /** Whether a request for `host` on port 80 arrives at this server. */
  reaches: (host: string, token: string) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
}

/** Where an address leads: a label under a base domain. */
export interface AddressTarget {
  label: string;
  /** The base domain's name; `null` before the main one is set. */
  base: string | null;
  /** `null` is the main domain. `undefined`: this base domain has yet to be made, or to work. */
  baseDomainId: number | null | undefined;
  /** The base domain the address was typed for. A missing one is made with its Cloudflare access. */
  typedFor: number | null;
}

export interface ProjectMove {
  move: SubdomainMoveResult;
  envRewritten: boolean;
  /** Whether the changed env reached the running release. */
  envApplied: boolean;
}

const DEFAULT_BASE_KEY = 'default_base_domain_id';
const NO_PENDING_MOVE = { pendingSubdomain: null, pendingBaseDomainId: null, pendingMoveError: null };
const REACH_TRIES = 6;
const REACH_WAIT_MS = 10_000;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What nginx says about a name longer than it was set up for, in words that help. */
export function hostErrorMessage(host: string, err: unknown): string {
  const message = errMessage(err);
  return /server_names_hash/.test(message) ? `${host} is longer than nginx on this server accepts. DEPLOYMENT.md says how to allow it.` : message;
}

/** Lowercase, without the scheme, path and final dot people paste along with a domain. */
export function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
}

export class DomainService {
  private jobs: Promise<void> = Promise.resolve();
  /** Projects whose DNS record and vhost are being changed right now. */
  private readonly moving = new Set<number>();
  /** What the last move that waited for a certificate did, for the page that watched it. Not kept over a restart. */
  private readonly finishedMoves = new Map<number, ProjectMove>();

  constructor(private readonly deps: DomainServiceDeps) {}

  /** Resolves when every certificate asked for so far has been dealt with. */
  idle(): Promise<void> {
    return this.jobs;
  }

  /** A certificate request does not survive a restart: say so, rather than show it waiting forever. */
  recover(db: ShipwayDb): void {
    const stopped = { status: 'failed' as const, error: 'Shipway restarted before this finished. Retry it.' };
    db.update(baseDomains).set(stopped).where(eq(baseDomains.status, 'pending')).run();
    db.update(projectDomains).set(stopped).where(eq(projectDomains.status, 'pending')).run();
    db.update(projects).set({ pendingMoveError: stopped.error }).where(isNotNull(projects.pendingBaseDomainId)).run();
  }

  // ---- base domains ----

  /** The base domain a new project gets when none is chosen; `null` is the main one. */
  defaultBaseId(): number | null {
    const { db } = this.deps.provision();
    const id = getSetting<number>(db, DEFAULT_BASE_KEY);
    return id !== null && baseDomainRow(db, id)?.status === 'active' ? id : null;
  }

  setDefaultBase(id: number | null): void {
    const { db } = this.deps.provision();
    if (id === null) return deleteSetting(db, DEFAULT_BASE_KEY);
    if (this.base(id).status !== 'active') throw new DomainError(409, 'this domain has no certificate yet');
    setSetting(db, DEFAULT_BASE_KEY, id);
  }

  async addBase(input: { name: string; token?: string }): Promise<BaseDomainRow> {
    const { db, secretBox } = this.deps.provision();
    const name = normalizeHost(input.name);
    if (!isDomainName(name)) throw new DomainError(400, 'enter a domain such as example.com');
    if (name === mainBaseDomain(db)) throw new DomainError(409, 'this is already the main domain');
    if (isOwnHost(db, name)) throw new DomainError(409, "Shipway's own pages use this name");
    if (db.select().from(baseDomains).where(eq(baseDomains.name, name)).get()) throw new DomainError(409, 'this domain is already added');
    this.email();

    const zoneId = await this.zoneFor(name, input.token);
    const row = db
      .insert(baseDomains)
      .values({ name, zoneId, tokenEncrypted: input.token ? secretBox.encrypt(input.token) : null })
      .returning()
      .get();
    this.enqueue(() => this.issueBase(row.id));
    return row;
  }

  /** Asks for the certificate again, with a new token when one is given. */
  async retryBase(id: number, token?: string): Promise<BaseDomainRow> {
    const { db, secretBox } = this.deps.provision();
    const row = this.base(id);
    if (row.status === 'pending') throw new DomainError(409, 'this domain is being set up');
    const useToken = token ?? (row.tokenEncrypted ? secretBox.decrypt(row.tokenEncrypted) : undefined);
    const zoneId = await this.zoneFor(row.name, useToken);
    const updated = db
      .update(baseDomains)
      .set({ zoneId, status: 'pending', error: null, ...(token ? { tokenEncrypted: secretBox.encrypt(token) } : {}) })
      .where(eq(baseDomains.id, id))
      .returning()
      .get();
    if (!updated) throw new DomainError(404, 'domain not found');
    this.enqueue(() => this.issueBase(id));
    return updated;
  }

  async removeBase(id: number): Promise<BaseDomainRow> {
    const { db, sysops } = this.deps.provision();
    const row = this.base(id);
    if (row.status === 'pending') throw new DomainError(409, 'this domain is being set up; wait for it to finish');
    const users = db.select({ name: projects.name }).from(projects).where(eq(projects.baseDomainId, id)).all();
    const custom = db
      .select({ name: projectDomains.host })
      .from(projectDomains)
      .where(eq(projectDomains.certName, row.name))
      .all();
    // One that never worked holds nothing up: a project's own certificate of the same name is the project's.
    const inUse = [...users, ...(row.status === 'active' ? custom : [])].map((item) => item.name);
    if (inUse.length > 0) throw new DomainError(409, `still used by ${inUse.join(', ')}`);

    if (getSetting<number>(db, DEFAULT_BASE_KEY) === id) deleteSetting(db, DEFAULT_BASE_KEY);
    db.update(projects).set(NO_PENDING_MOVE).where(eq(projects.pendingBaseDomainId, id)).run();
    db.delete(baseDomains).where(eq(baseDomains.id, id)).run();
    if (custom.length > 0) return row;
    // Nothing is served with it any more, so a certificate that stays behind only renews for nothing.
    await sysops.removeCert(row.name).catch((err: unknown) => {
      console.error(`shipway: could not remove the certificate of ${row.name}: ${errMessage(err)}`);
    });
    return row;
  }

  private base(id: number): BaseDomainRow {
    const row = baseDomainRow(this.deps.provision().db, id);
    if (!row) throw new DomainError(404, 'domain not found');
    return row;
  }

  private async zoneFor(name: string, ownToken?: string): Promise<string> {
    const token = ownToken ?? getSetting<string>(this.deps.provision().db, 'cloudflare_token')?.trim();
    if (!token) throw new DomainError(400, 'connect Cloudflare first, or give this domain its own token');
    let zone: CloudflareZone | null;
    try {
      zone = await this.deps.findZone(token, name);
    } catch (err) {
      throw new DomainError(502, errMessage(err).split(token).join('[redacted]'));
    }
    if (!zone) {
      throw new DomainError(400, `this Cloudflare token cannot see ${name}. Add the domain to Cloudflare, or give a token that has Zone:Read and DNS:Edit on it.`);
    }
    return zone.id;
  }

  private async issueBase(id: number): Promise<void> {
    const deps = this.deps.provision();
    const row = baseDomainRow(deps.db, id);
    if (!row) return;
    try {
      const token = baseDomainToken(deps, row);
      if (!token) throw new Error('there is no Cloudflare token for this domain');
      await deps.sysops.issueWildcardCert(row.name, this.email(), token);
      deps.db.update(baseDomains).set({ status: 'active', error: null }).where(eq(baseDomains.id, id)).run();
      for (const waiting of deps.db.select({ id: projects.id }).from(projects).where(eq(projects.pendingBaseDomainId, id)).all()) {
        this.enqueue(() => this.runMove(waiting.id));
      }
    } catch (err) {
      deps.db.update(baseDomains).set({ status: 'failed', error: errMessage(err) }).where(eq(baseDomains.id, id)).run();
    }
  }

  // ---- a project's built-in address ----

  /**
   * Where `address` on a base domain leads. `klk.staging` on `example.com` is `klk` under the base
   * domain `staging.example.com`, whose wildcard certificate every later `*.staging` shares.
   */
  resolveAddress(address: string, baseDomainId: number | null): AddressTarget {
    const { db } = this.deps.provision();
    const problem = addressProblem(address);
    if (problem) throw new DomainError(400, problem);
    const typedFor = baseDomainId === null ? null : this.base(baseDomainId);
    if (typedFor && typedFor.status !== 'active') throw new DomainError(409, `${typedFor.name} is not ready yet: it has no certificate`);
    const base = projectBaseDomain(db, { baseDomainId });

    const { label, parent } = splitAddress(address);
    if (base === null) {
      if (parent !== null) throw new DomainError(409, 'set the main domain in Settings first');
      if ((RESERVED_SLUGS as readonly string[]).includes(label)) throw new DomainError(409, 'this name is reserved');
      return { label, base, baseDomainId, typedFor: baseDomainId };
    }
    const host = `${address}.${base}`;
    if (!isDomainName(host)) throw new DomainError(400, `${host} is too long`);
    if (isReservedHost(db, host)) throw new DomainError(409, 'this name is reserved');
    if (parent === null) return { label, base, baseDomainId, typedFor: baseDomainId };

    const name = `${parent}.${base}`;
    if (name === mainBaseDomain(db)) return { label, base: name, baseDomainId: null, typedFor: baseDomainId };
    const row = this.baseNamed(name);
    return { label, base: name, baseDomainId: row?.status === 'active' ? row.id : undefined, typedFor: baseDomainId };
  }

  /** The base domain an address needs, asking for its certificate when nobody has or when it failed. */
  async ensureBase(target: AddressTarget): Promise<number> {
    const { db, secretBox } = this.deps.provision();
    const name = target.base!;
    const existing = this.baseNamed(name);
    if (existing) {
      if (existing.status === 'failed') await this.retryBase(existing.id);
      return existing.id;
    }
    // With the access of the domain it is under: its own token, or the instance's when it has none.
    const parent = target.typedFor === null ? null : baseDomainRow(db, target.typedFor);
    const token = parent?.tokenEncrypted ? secretBox.decrypt(parent.tokenEncrypted) : undefined;
    try {
      return (await this.addBase({ name, ...(token === undefined ? {} : { token }) })).id;
    } catch (err) {
      // Somebody else asked for the same one while Cloudflare was answering.
      const made = this.baseNamed(name);
      if (made) return made.id;
      throw err;
    }
  }

  /** Moves the project once its base domain has a certificate. Until then it stays where it is. */
  moveWhenReady(projectId: number, label: string, baseDomainId: number): void {
    const { db } = this.deps.provision();
    this.settled(projectId);
    db.update(projects).set({ pendingSubdomain: label, pendingBaseDomainId: baseDomainId, pendingMoveError: null }).where(eq(projects.id, projectId)).run();
    // After the certificate's own job, which was asked for before this.
    this.enqueue(() => this.runMove(projectId));
  }

  async retryMove(projectId: number): Promise<void> {
    const { db } = this.deps.provision();
    const project = this.settled(projectId);
    const base = project.pendingBaseDomainId === null ? null : baseDomainRow(db, project.pendingBaseDomainId);
    if (!base) throw new DomainError(409, 'this project is not waiting to move');
    if (base.status === 'failed') await this.retryBase(base.id);
    db.update(projects).set({ pendingMoveError: null }).where(eq(projects.id, projectId)).run();
    this.enqueue(() => this.runMove(projectId));
  }

  /** Gives up a move that has not happened. The certificate stays, for the next address under it. */
  cancelMove(projectId: number): void {
    const { db } = this.deps.provision();
    if (this.settled(projectId).pendingBaseDomainId === null) throw new DomainError(409, 'this project is not waiting to move');
    db.update(projects).set(NO_PENDING_MOVE).where(eq(projects.id, projectId)).run();
  }

  /** What a move that waited did, while the project is still where it took it. */
  finishedMove(projectId: number, host: string | null): ProjectMove | null {
    const done = this.finishedMoves.get(projectId);
    return done?.move.domain === host ? done : null;
  }

  /** Whether the project's DNS record and vhost are being changed right now. */
  isMoving(projectId: number): boolean {
    return this.moving.has(projectId);
  }

  /**
   * Moves a project to another built-in address: the row, its DNS record, its vhost, and every mention
   * of the old address in its env. The row goes back when the host work fails, so it never claims an
   * address that is not being served; `changeProjectSubdomain` puts back what it touched itself.
   */
  async move(projectId: number, to: { label: string; baseDomainId: number | null }): Promise<ProjectMove> {
    const deps = this.deps.provision();
    const before = this.settled(projectId);
    // The slug is the default, so it is stored as NULL and not as a copy that only happens to match.
    const subdomain = to.label === before.slug ? null : to.label;
    this.moving.add(projectId);
    try {
      deps.db.update(projects).set({ subdomain, baseDomainId: to.baseDomainId }).where(eq(projects.id, projectId)).run();
      let move: SubdomainMoveResult;
      try {
        move = await changeProjectSubdomain(deps, projectId, before);
      } catch (err) {
        deps.db.update(projects).set({ subdomain: before.subdomain, baseDomainId: before.baseDomainId }).where(eq(projects.id, projectId)).run();
        throw err;
      }
      deps.db.update(projects).set(NO_PENDING_MOVE).where(eq(projects.id, projectId)).run();

      // The env is where the old address actually hurts: APP_URL, SESSION_DOMAIN and hard-coded links
      // would go on naming an address that no longer resolves. Read now and not before the move, which
      // takes seconds in which somebody may have saved it.
      const project = this.project(projectId);
      const env = project.envEncrypted ? deps.secretBox.decrypt(project.envEncrypted) : '';
      const rewritten = rewriteEnvDomain(env, move.previousDomain, move.domain);
      if (rewritten === env) return { move, envRewritten: false, envApplied: false };
      const updated = deps.db.update(projects).set({ envEncrypted: deps.secretBox.encrypt(rewritten) }).where(eq(projects.id, projectId)).returning().get();
      return { move, envRewritten: true, envApplied: updated ? (await applyEnvToRunning(deps, updated)).applied : false };
    } finally {
      this.moving.delete(projectId);
    }
  }

  /** The project, unless it is in the middle of a move. */
  private settled(projectId: number): ProjectRow {
    if (this.moving.has(projectId)) throw new DomainError(409, 'this project is being moved right now; wait for it to finish');
    return this.project(projectId);
  }

  private baseNamed(name: string): BaseDomainRow | undefined {
    return this.deps.provision().db.select().from(baseDomains).where(eq(baseDomains.name, name)).get();
  }

  /** The move a project waits for, if it still does and the certificate is there. Asking twice is harmless. */
  private async runMove(projectId: number): Promise<void> {
    const { db } = this.deps.provision();
    const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!project || project.pendingBaseDomainId === null || project.pendingSubdomain === null || this.moving.has(projectId)) return;
    const base = baseDomainRow(db, project.pendingBaseDomainId);
    if (base?.status !== 'active') return; // its own error says why, for every project that waits for it
    const label = project.pendingSubdomain;
    const host = projectDomain({ slug: label }, base.name);
    try {
      const takenBy = hostTakenBy(db, host, projectId);
      if (takenBy) throw new Error(`${host} is already used by ${takenBy}`);
      const done = await this.move(projectId, { label, baseDomainId: base.id });
      this.finishedMoves.set(projectId, done);
      const { move, envRewritten } = done;
      recordAudit(db, {
        actorId: null,
        actorName: 'system',
        action: 'project.subdomain.update',
        targetType: 'project',
        targetName: project.slug,
        meta: { from: move.previousDomain, to: move.domain, envRewritten, ...(move.staleRecordWarning ? { staleRecordWarning: move.staleRecordWarning } : {}) },
      });
    } catch (err) {
      db.update(projects).set({ pendingMoveError: hostErrorMessage(host, err) }).where(eq(projects.id, projectId)).run();
    }
  }

  // ---- a project's own domains ----

  /** Adds `host` to a project and starts setting it up. */
  add(projectId: number, input: { host: string; mode: 'serve' | 'redirect' }): ProjectDomainRow {
    const { db } = this.deps.provision();
    this.project(projectId);
    const host = normalizeHost(input.host);
    if (!isDomainName(host)) throw new DomainError(400, 'enter a domain such as shop.example.com');
    if (host === builtInHost(db, this.project(projectId))) throw new DomainError(409, "this is already the project's address");
    const takenBy = hostTakenBy(db, host, projectId);
    if (takenBy) throw new DomainError(409, `${host} is already used by ${takenBy}`);
    if (coveringCert(db, host) === null) this.email();

    const row = db.insert(projectDomains).values({ projectId, host, mode: input.mode }).returning().get();
    this.enqueue(() => this.activate(row.id));
    return row;
  }

  retry(projectId: number, domainId: number): ProjectDomainRow {
    const { db } = this.deps.provision();
    const row = this.domain(projectId, domainId);
    if (row.status !== 'failed') throw new DomainError(409, 'this domain does not need a retry');
    db.update(projectDomains).set({ status: 'pending', error: null }).where(eq(projectDomains.id, domainId)).run();
    this.enqueue(() => this.activate(domainId));
    return this.domain(projectId, domainId);
  }

  async remove(projectId: number, domainId: number): Promise<{ row: ProjectDomainRow; envRewritten: boolean }> {
    const deps = this.deps.provision();
    const row = this.domain(projectId, domainId);
    if (row.status === 'pending') throw new DomainError(409, 'this domain is being set up; wait for it to finish');
    const envRewritten = await this.change(projectId, () => {
      deps.db.delete(projectDomains).where(eq(projectDomains.id, domainId)).run();
      if (row.isMain) deps.db.update(projects).set({ defaultDomainMode: 'serve' }).where(eq(projects.id, projectId)).run();
    });

    if (row.dnsRecord === 'created') {
      try {
        const dns = await deps.dnsForHost?.(row.host);
        if (dns) await deleteOwnRecord(dns, row.host, getSetting<string>(deps.db, 'server_ip'));
      } catch (err) {
        console.error(`shipway: could not remove the DNS record of ${row.host}: ${errMessage(err)}`);
      }
    }
    if (hasOwnCert(deps.db, row)) {
      await deps.sysops.removeCert(row.host).catch((err: unknown) => {
        console.error(`shipway: could not remove the certificate of ${row.host}: ${errMessage(err)}`);
      });
    }
    return { row, envRewritten };
  }

  /** Whether a domain serves the project or redirects to its main address. */
  async setMode(projectId: number, domainId: number, mode: 'serve' | 'redirect'): Promise<void> {
    const { db } = this.deps.provision();
    if (this.domain(projectId, domainId).isMain && mode === 'redirect') {
      throw new DomainError(409, 'the main address cannot redirect to itself; make another domain the main one first');
    }
    await this.change(projectId, () => {
      db.update(projectDomains).set({ mode }).where(eq(projectDomains.id, domainId)).run();
    });
  }

  /** Makes a domain the project's main address, or the built-in address when `domainId` is `null`. */
  async setMain(projectId: number, domainId: number | null): Promise<{ envRewritten: boolean }> {
    const { db } = this.deps.provision();
    this.project(projectId);
    if (domainId !== null && this.domain(projectId, domainId).status !== 'active') {
      throw new DomainError(409, 'this domain is not working yet');
    }
    const envRewritten = await this.change(projectId, () => {
      db.update(projectDomains).set({ isMain: false }).where(eq(projectDomains.projectId, projectId)).run();
      if (domainId === null) db.update(projects).set({ defaultDomainMode: 'serve' }).where(eq(projects.id, projectId)).run();
      else db.update(projectDomains).set({ isMain: true, mode: 'serve' }).where(eq(projectDomains.id, domainId)).run();
    });
    return { envRewritten };
  }

  /** Whether the built-in address keeps serving the project or redirects to its main domain. */
  async setBuiltInMode(projectId: number, mode: 'serve' | 'redirect'): Promise<void> {
    const { db } = this.deps.provision();
    const project = this.project(projectId);
    if (mode === 'redirect' && mainHost(db, project) === builtInHost(db, project)) {
      throw new DomainError(409, 'make one of your own domains the main address first');
    }
    await this.change(projectId, () => {
      db.update(projects).set({ defaultDomainMode: mode }).where(eq(projects.id, projectId)).run();
    });
  }

  private project(id: number): ProjectRow {
    const row = this.deps.provision().db.select().from(projects).where(eq(projects.id, id)).get();
    if (!row) throw new DomainError(404, 'project not found');
    return row;
  }

  private domain(projectId: number, id: number): ProjectDomainRow {
    const row = this.deps
      .provision()
      .db.select()
      .from(projectDomains)
      .where(and(eq(projectDomains.id, id), eq(projectDomains.projectId, projectId)))
      .get();
    if (!row) throw new DomainError(404, 'domain not found');
    return row;
  }

  /**
   * Applies a change to a project's domains to nginx, and puts the rows back if nginx refuses it. When
   * the change gave the project another main address, its env follows. Returns whether the env changed.
   */
  private async change(projectId: number, apply: () => void): Promise<boolean> {
    const deps = this.deps.provision();
    const before = this.project(projectId);
    const rows = domainsOf(deps.db, projectId);
    const from = mainHost(deps.db, before);
    const previousVhost = currentVhost(deps, projectId);

    apply();
    try {
      await reinstallVhost(deps, projectId, previousVhost);
    } catch (err) {
      deps.db.update(projects).set({ defaultDomainMode: before.defaultDomainMode }).where(eq(projects.id, projectId)).run();
      for (const row of rows) {
        deps.db
          .insert(projectDomains)
          .values(row)
          .onConflictDoUpdate({ target: projectDomains.id, set: { mode: row.mode, isMain: row.isMain } })
          .run();
      }
      throw new DomainError(502, errMessage(err));
    }

    const project = this.project(projectId);
    const to = mainHost(deps.db, project);
    if (from === null || to === null || from === to || !project.envEncrypted) return false;
    const env = deps.secretBox.decrypt(project.envEncrypted);
    const rewritten = rewriteEnvHost(env, from, to);
    if (rewritten === env) return false;
    const updated = deps.db
      .update(projects)
      .set({ envEncrypted: deps.secretBox.encrypt(rewritten) })
      .where(eq(projects.id, projectId))
      .returning()
      .get();
    if (updated) await applyEnvToRunning(deps, updated);
    return true;
  }

  /** DNS, then the certificate, then nginx. Every failure is stored on the row for the page to show. */
  private async activate(id: number): Promise<void> {
    const deps = this.deps.provision();
    const read = (): ProjectDomainRow | undefined => deps.db.select().from(projectDomains).where(eq(projectDomains.id, id)).get();
    const set = (patch: Partial<ProjectDomainRow>): void => {
      deps.db.update(projectDomains).set(patch).where(eq(projectDomains.id, id)).run();
    };
    const row = read();
    if (!row) return;

    try {
      const serverIp = getSetting<string>(deps.db, 'server_ip');
      if (!serverIp) throw new Error("set this server's IP address in Settings first");
      const dns = (await deps.dnsForHost?.(row.host)) ?? null;
      const record = await resolveDnsOutcome(dns, row.host, serverIp);
      const shared = coveringCert(deps.db, row.host);
      // A CNAME, or a proxy in front, can bring the domain here without an A record of ours: with a
      // certificate of its own, what counts is whether it arrives.
      if (record.error && shared !== null) throw new Error(record.error);
      if (record.created) set({ dnsRecord: 'created' });
      else if (record.existed && row.dnsRecord !== 'created') set({ dnsRecord: 'existing' });

      if (shared === null) {
        // Without this domain: were it part of what is put back, a name nginx refuses would stay and stop
        // every other project's changes, and nginx itself at its next restart.
        const previous = currentVhost(deps, row.projectId, row.id);
        await reinstallVhost(deps, row.projectId, previous);
        await this.waitUntilReachable(row, serverIp, dns !== null, record.error);
        await deps.sysops.issueHostCert(row.host, this.email());
      }
      if (!read()) {
        // The project was deleted while its certificate was being made.
        if (shared === null) await deps.sysops.removeCert(row.host).catch(() => undefined);
        return;
      }

      const previous = currentVhost(deps, row.projectId, row.id);
      set({ certName: shared ?? row.host, status: 'active', error: null });
      try {
        await reinstallVhost(deps, row.projectId, previous);
      } catch (err) {
        set({ certName: row.certName });
        throw err;
      }
    } catch (err) {
      set({ status: 'failed', error: hostErrorMessage(row.host, err) });
    }
  }

  /** Let's Encrypt blocks a domain for an hour after a few failed tries, so it is asked only once the
   * domain is known to arrive here. */
  private async waitUntilReachable(row: ProjectDomainRow, serverIp: string, managed: boolean, dnsError?: string): Promise<void> {
    const token = domainCheckToken(row.id);
    // A record made a moment ago needs time to spread. One added by hand is either there or not.
    const tries = managed && !dnsError ? REACH_TRIES : 2;
    for (let attempt = 1; attempt <= tries; attempt++) {
      if (await this.deps.reaches(row.host, token)) return;
      if (attempt < tries) await this.deps.sleep(REACH_WAIT_MS);
    }
    if (dnsError) throw new Error(dnsError);
    throw new Error(
      managed
        ? `${row.host} does not reach this server yet. DNS changes can take a few minutes; retry then.`
        : `${row.host} does not reach this server yet. Add an A record for it pointing at ${serverIp}, wait a few minutes, then retry.`,
    );
  }

  private email(): string {
    const email = getSetting<string>(this.deps.provision().db, 'acme_email')?.trim();
    if (!email) throw new DomainError(400, "set the Let's Encrypt email in Settings first");
    return email;
  }

  private enqueue(job: () => Promise<void>): void {
    this.jobs = this.jobs.then(job).catch((err: unknown) => {
      console.error(`shipway: a domain could not be set up: ${errMessage(err)}`);
    });
  }
}

/**
 * The DNS client for the zone that holds `host`: a base domain's when it is under one, else any other
 * zone the instance's token can see. `null` means the record has to be made by hand.
 */
export async function findDnsForHost(
  deps: ProvisionDeps,
  findZone: DomainServiceDeps['findZone'],
  host: string,
): Promise<DnsClient | null> {
  const under = (name: string): boolean => host === name || host.endsWith(`.${name}`);
  const base = deps.db
    .select()
    .from(baseDomains)
    .all()
    .filter((row) => under(row.name))
    .sort((a, b) => b.name.length - a.name.length)[0];
  if (base) return dnsForBase(deps, base);
  const main = mainBaseDomain(deps.db);
  if (main !== null && under(main)) return deps.dns;

  const token = getSetting<string>(deps.db, 'cloudflare_token')?.trim();
  if (!token) return null;
  const zone = await findZone(token, host).catch(() => null);
  return zone ? (deps.dnsForZone?.(token, zone.id) ?? null) : null;
}

/** How many projects have their built-in address on the main domain. */
export function projectsOnMainDomain(db: ProvisionDeps['db']): number {
  return db.select({ id: projects.id }).from(projects).where(isNull(projects.baseDomainId)).all().length;
}
