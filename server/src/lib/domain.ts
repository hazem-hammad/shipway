/**
 * Where a project answers on the network.
 *
 * A project has two names that look alike and mean different things. `slug` is its INTERNAL
 * identity — `apps/<slug>`, `logs/<slug>`, `shipway-app-<slug>.service`, `shipway-<slug>.conf`, its
 * htpasswd file, its worker units — and never changes once created. `subdomain` is the host label it
 * is SERVED at, and can be moved (see `changeProjectSubdomain` in `services/provisioner.ts`). For
 * every project that has never been moved — which is every project created before the column
 * existed — `subdomain` is `NULL` and the two are the same string.
 *
 * These two helpers are the only place that fallback is written down. Anything that needs a
 * project's address (the DNS `A` record, the nginx `server_name`, the health-check URL, the links in
 * the dashboard) goes through them rather than interpolating `slug` itself, so a moved project is
 * addressed consistently everywhere instead of correctly in the places someone remembered to update.
 *
 * Imported by the web app as well as the server (see `web/src/pages/project/Settings.tsx`), so it
 * deliberately depends on nothing but its argument — no db handle, no settings lookup.
 */

/** The shape both helpers need: any project row, or any object carrying those two fields. */
export interface HostedProject {
  slug: string;
  subdomain?: string | null;
}

/**
 * The host label this project is served at: its `subdomain` when one is set, otherwise its `slug`.
 * A blank/whitespace-only `subdomain` is treated as unset — the API never stores one, but a
 * hand-edited database row should degrade to the slug rather than to `.<base-domain>`.
 */
export function projectHost(project: HostedProject): string {
  const subdomain = project.subdomain?.trim();
  return subdomain ? subdomain : project.slug;
}

/** The project's full domain, `<host>.<baseDomain>`. */
export function projectDomain(project: HostedProject, baseDomain: string): string {
  return `${projectHost(project)}.${baseDomain}`;
}

/** Longest slug `SLUG_RE` (`system/templates.ts`) accepts. */
const MAX_SLUG_LENGTH = 40;

/**
 * An ADDRESS is what a person types in front of a base domain: one label (`klk`), or up to three with
 * dots between them (`klk.staging`). Only an address can have dots. A slug never does, and neither does
 * a stored `subdomain`: `klk.staging` on `example.com` is stored as `klk` under the base domain
 * `staging.example.com`, because one wildcard certificate covers one label (`services/domains.ts`).
 */
export const MAX_ADDRESS_LABELS = 3;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** What is wrong with an address, or `null`. The length of the whole host is checked with its domain. */
export function addressProblem(address: string): string | null {
  const labels = address.split('.');
  if (labels.length > MAX_ADDRESS_LABELS) return `Use at most ${String(MAX_ADDRESS_LABELS)} parts, such as api.shop.staging.`;
  if (labels.some((label) => !LABEL_RE.test(label))) {
    return 'Lowercase letters, numbers and hyphens, with a dot between parts. A part cannot start or end with a hyphen.';
  }
  return null;
}

/** `a.b.c` is `a` under `b.c`; `a` is itself, under nothing. */
export function splitAddress(address: string): { label: string; parent: string | null } {
  const dot = address.indexOf('.');
  return dot === -1 ? { label: address, parent: null } : { label: address.slice(0, dot), parent: address.slice(dot + 1) };
}

/**
 * Names Shipway's own pages and files use, or may use: `ship.` and `mail.` are its vhosts and DNS
 * records, `deploy` was the dashboard's before `ship`, `www` and `api` are the likeliest next ones, and
 * `default` would give a project the file name of the catch-all vhost (`shipway-default.conf`).
 */
export const RESERVED_SLUGS = ['dashboard', 'mailpit', 'ship', 'deploy', 'mail', 'www', 'api', 'default'] as const;

/** The slug for an address: dots become hyphens, cut to fit, with `-2`, `-3`... while `taken` has it. */
export function freeSlug(address: string, taken: ReadonlySet<string>): string {
  const cut = (length: number): string => address.replaceAll('.', '-').slice(0, length).replace(/-+$/, '');
  let slug = cut(MAX_SLUG_LENGTH);
  for (let n = 2; taken.has(slug); n += 1) {
    const suffix = `-${String(n)}`;
    slug = `${cut(MAX_SLUG_LENGTH - suffix.length)}${suffix}`;
  }
  return slug;
}

/**
 * Picks the `slug` and `subdomain` for a NEW project that asked to be served at `host`.
 *
 * What the user types into "Subdomain" is an address, and the only thing that should refuse it is
 * another project answering there. Usually the slug is simply the same string. The exception is a
 * host whose slug still belongs to a project that has since been moved elsewhere: the address is
 * free, but `apps/<slug>`, the units and the vhost file under that name are not. Rather than refuse
 * a free address over an internal name the user never sees, the new project gets the next free
 * `<host>-2`, `<host>-3`, … as its slug and `host` as an explicit subdomain.
 *
 * Returns `null` when `host` is genuinely taken — some existing project is served at it. The same name
 * under two base domains is two addresses, so `sameBase` says which projects can be in the way (all of
 * them when it is left out). Slugs are shared by every project.
 */
export function resolveNewProjectAddress<P extends HostedProject>(
  host: string,
  existing: readonly P[],
  sameBase: (project: P) => boolean = () => true,
): { slug: string; subdomain: string | null } | null {
  if (existing.some((project) => sameBase(project) && projectHost(project) === host)) {
    return null;
  }
  const slug = freeSlug(host, new Set(existing.map((project) => project.slug)));
  return { slug, subdomain: slug === host ? null : host };
}
