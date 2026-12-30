/**
 * Which addresses a project answers on. A project always has a built-in address
 * (`<subdomain or slug>.<its base domain>`), and may have domains of its own (`project_domains`), one
 * of which can be its main address.
 */
import { and, eq } from 'drizzle-orm';
import type { ShipwayDb } from '../db/index.js';
import { baseDomains, projectDomains, projects } from '../db/schema.js';
import { getSetting } from '../db/settings.js';
import { RESERVED_SLUGS, projectDomain } from '../lib/domain.js';
import type { SecretBox } from '../lib/secretbox.js';
import type { DnsClient } from './cloudflare.js';

export type ProjectRow = typeof projects.$inferSelect;
export type BaseDomainRow = typeof baseDomains.$inferSelect;
export type ProjectDomainRow = typeof projectDomains.$inferSelect;

/** Names of the main domain that Shipway's own pages are served at. */
const OWN_LABELS = ['ship', 'mail'];

/** Whether `host` is one of `labels` on the main domain, or anything under one. */
function isUnder(db: ShipwayDb, host: string, labels: readonly string[]): boolean {
  const main = mainBaseDomain(db);
  return main !== null && labels.some((label) => host === `${label}.${main}` || host.endsWith(`.${label}.${main}`));
}

/** Whether a project may not have `host` as its built-in address, because Shipway keeps the name. */
export function isReservedHost(db: ShipwayDb, host: string): boolean {
  return isUnder(db, host, RESERVED_SLUGS);
}

/** Whether `host` belongs to Shipway's own pages. */
export function isOwnHost(db: ShipwayDb, host: string): boolean {
  return isUnder(db, host, OWN_LABELS);
}

export function mainBaseDomain(db: ShipwayDb): string | null {
  return getSetting<string>(db, 'base_domain')?.trim() || null;
}

export function baseDomainRow(db: ShipwayDb, id: number): BaseDomainRow | null {
  return db.select().from(baseDomains).where(eq(baseDomains.id, id)).get() ?? null;
}

/** The base domain a project's built-in address is under, or `null` before the main one is set. */
export function projectBaseDomain(db: ShipwayDb, project: Pick<ProjectRow, 'baseDomainId'>): string | null {
  return project.baseDomainId === null ? mainBaseDomain(db) : (baseDomainRow(db, project.baseDomainId)?.name ?? null);
}

export function builtInHost(db: ShipwayDb, project: Pick<ProjectRow, 'slug' | 'subdomain' | 'baseDomainId'>): string | null {
  const base = projectBaseDomain(db, project);
  return base === null ? null : projectDomain(project, base);
}

export function domainsOf(db: ShipwayDb, projectId: number): ProjectDomainRow[] {
  return db.select().from(projectDomains).where(eq(projectDomains.projectId, projectId)).orderBy(projectDomains.id).all();
}

function mainDomainOf(db: ShipwayDb, projectId: number): ProjectDomainRow | undefined {
  return db
    .select()
    .from(projectDomains)
    .where(and(eq(projectDomains.projectId, projectId), eq(projectDomains.isMain, true), eq(projectDomains.status, 'active')))
    .get();
}

/** The address a project is shown at: its main domain when it has one, else the built-in address. */
export function mainHost(db: ShipwayDb, project: Pick<ProjectRow, 'id' | 'slug' | 'subdomain' | 'baseDomainId'>): string | null {
  return mainDomainOf(db, project.id)?.host ?? builtInHost(db, project);
}

/** Where a project is waiting to move to, and how that is going. */
export interface PendingMove {
  host: string;
  /** `certificate`: it is being made. `moving`: it is there, and the project follows. */
  status: 'certificate' | 'moving' | 'failed';
  error: string | null;
}

export function pendingMove(db: ShipwayDb, project: Pick<ProjectRow, 'pendingSubdomain' | 'pendingBaseDomainId' | 'pendingMoveError'>): PendingMove | null {
  const base = project.pendingBaseDomainId === null ? null : baseDomainRow(db, project.pendingBaseDomainId);
  if (!base || project.pendingSubdomain === null) return null;
  const error = base.status === 'failed' ? (base.error ?? 'The certificate could not be made.') : base.status === 'active' ? project.pendingMoveError : null;
  return {
    host: `${project.pendingSubdomain}.${base.name}`,
    status: error !== null ? 'failed' : base.status === 'pending' ? 'certificate' : 'moving',
    error,
  };
}

/** Who already answers on `host`, in words for an error message, or `null` when it is free. */
export function hostTakenBy(db: ShipwayDb, host: string, exceptProjectId?: number): string | null {
  if (isOwnHost(db, host)) return "Shipway's own pages";

  const other = db
    .select()
    .from(projects)
    .all()
    .find((project) => project.id !== exceptProjectId && (builtInHost(db, project) === host || pendingMove(db, project)?.host === host));
  if (other) return `the project ${other.name}`;

  const custom = db.select().from(projectDomains).where(eq(projectDomains.host, host)).get();
  if (!custom) return null;
  const owner = db.select({ name: projects.name }).from(projects).where(eq(projects.id, custom.projectId)).get();
  return custom.projectId === exceptProjectId ? 'this project' : `the project ${owner?.name ?? ''}`.trim();
}

/** The name of the wildcard certificate that covers `host`: `*.example.com` covers `example.com` and
 * one label under it, no more. */
export function coveringCert(db: ShipwayDb, host: string): string | null {
  const main = mainBaseDomain(db);
  const names = [
    ...(main === null ? [] : [main]),
    ...db.select({ name: baseDomains.name }).from(baseDomains).where(eq(baseDomains.status, 'active')).all().map((row) => row.name),
  ];
  return names.find((name) => host === name || (host.endsWith(`.${name}`) && !host.slice(0, -name.length - 1).includes('.'))) ?? null;
}

/** Whether a project's domain has a certificate nothing else uses. A bare domain that is also a base
 * domain shares the wildcard one, which has the same name. */
export function hasOwnCert(db: ShipwayDb, domain: Pick<ProjectDomainRow, 'host' | 'certName'>): boolean {
  if (domain.certName !== domain.host || domain.host === mainBaseDomain(db)) return false;
  return db.select({ id: baseDomains.id }).from(baseDomains).where(eq(baseDomains.name, domain.host)).get() === undefined;
}

export interface DnsDeps {
  db: ShipwayDb;
  /** The client for the main domain's zone. */
  dns: DnsClient | null;
  /** A client for another zone. */
  dnsForZone?: (token: string, zoneId: string) => DnsClient | null;
  secretBox?: SecretBox;
}

/** The token a base domain's zone is edited with: its own, else the instance's. */
export function baseDomainToken(deps: Pick<DnsDeps, 'db' | 'secretBox'>, row: BaseDomainRow): string | null {
  if (row.tokenEncrypted) return deps.secretBox?.decrypt(row.tokenEncrypted) ?? null;
  return getSetting<string>(deps.db, 'cloudflare_token')?.trim() || null;
}

/** The DNS client for the zone a project's built-in address is in, or `null` when there is none. */
export function dnsForProject(deps: DnsDeps, project: Pick<ProjectRow, 'baseDomainId'>): DnsClient | null {
  if (project.baseDomainId === null) return deps.dns;
  const row = baseDomainRow(deps.db, project.baseDomainId);
  return row ? dnsForBase(deps, row) : null;
}

export function dnsForBase(deps: DnsDeps, row: BaseDomainRow): DnsClient | null {
  const token = baseDomainToken(deps, row);
  return token ? (deps.dnsForZone?.(token, row.zoneId) ?? null) : null;
}

/**
 * Deletes `host`'s A record only while it points at this server: one that somebody has since pointed
 * elsewhere, or that was never ours, is not Shipway's to delete.
 */
export async function deleteOwnRecord(dns: DnsClient, host: string, serverIp: string | null): Promise<void> {
  const ip = await dns.recordIp?.(host);
  if (ip && serverIp && ip !== serverIp) return;
  await dns.deleteARecord(host);
}
