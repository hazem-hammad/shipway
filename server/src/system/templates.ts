/**
 * Pure string-rendering templates for the config Shipway writes to the
 * host: nginx vhosts, systemd units, and the managed crontab block.
 *
 * Nothing in this module touches the filesystem — callers pass the
 * rendered string to `SysOps.installFile` / `SysOps.writeCrontab`. Every
 * render function validates its identifier-shaped inputs (slug, worker
 * name, domain, cert name, php version, port) before interpolating them,
 * since these strings end up in privileged config files and unit names.
 * `startCmd` / worker `command` / cron `schedule` are trusted admin input
 * but are still checked for newlines so they can't break unit-file or
 * crontab line structure.
 */

import { DEFAULT_PROJECT_OPTIONS, projectOptionsSchema, type ProjectOptions } from '../lib/projectoptions.js';

/** Project slugs: lowercase alphanumeric + hyphens, 1-40 chars, no leading/trailing hyphen. */
export const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;

/** Throws if `slug` doesn't match {@link SLUG_RE}. */
export function assertSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid slug: "${slug}"`);
  }
}

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

function assertWorkerName(name: string): void {
  if (!WORKER_NAME_RE.test(name)) {
    throw new Error(`Invalid worker name: "${name}"`);
  }
}

const HOSTNAME_RE = /^[a-z0-9.-]+$/i;

/** Where the root helper has certbot put its challenge files; the same path is fixed in
 * `setup/shipway-sysops`. */
export const ACME_WEBROOT = '/var/lib/shipway-acme';

function assertHostname(value: string, label: string): void {
  if (!HOSTNAME_RE.test(value)) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
}

function assertPort(port: number, label = 'port'): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}: ${String(port)}`);
  }
}

/**
 * Release-relative sub-path used as the nginx vhost's web root (appended to
 * `<appsDir>/<slug>/current/`). `''` means the release root itself (see
 * {@link releaseRoot}). Must start with an alphanumeric char (so an absolute path or a path made
 * entirely of `.`/`..` can never match) and must not contain a literal `..` path segment — either
 * would let the rendered `root` directive escape the release directory.
 */
export const PUBLIC_DIR_RE = /^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/;

/** True for `''` or a value matching {@link PUBLIC_DIR_RE} with no `..` path segment. */
export function isValidPublicDir(value: string): boolean {
  if (value === '') {
    return true;
  }
  if (!PUBLIC_DIR_RE.test(value)) {
    return false;
  }
  return !value.split('/').some((segment) => segment === '..');
}

/** Throws if `value` isn't a valid `publicDir` per {@link isValidPublicDir}. */
export function assertPublicDir(value: string): void {
  if (!isValidPublicDir(value)) {
    throw new Error(`Invalid publicDir: "${value}"`);
  }
}

/**
 * True when every entry can safely be replaced, in a release, by a symlink into `shared/`.
 *
 * The deploy deletes `<release>/<entry>` before linking it, so this is what stands between a typo and
 * data loss: `..` would delete outside the release, and an entry nested in another one (`storage` and
 * `storage/uploads`) would be deleted *through* the first one's symlink — out of `shared/` itself.
 */
export function isValidSharedPaths(entries: readonly string[]): boolean {
  const wellFormed = entries.every(
    (entry) =>
      PUBLIC_DIR_RE.test(entry) && entry.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
  );
  return wellFormed && !entries.some((a, i) => entries.some((b, j) => i !== j && (a === b || a.startsWith(`${b}/`))));
}

const PHP_VERSION_RE = /^(7\.4|8\.[0-9]+)$/;

function assertPhpVersion(version: string | undefined): asserts version is string {
  if (version === undefined || !PHP_VERSION_RE.test(version)) {
    throw new Error(`Invalid PHP version: ${String(version)}`);
  }
}

function assertNoNewlines(value: string, label: string): void {
  if (/[\n\r]/.test(value)) {
    throw new Error(`Invalid ${label}: must not contain newlines`);
  }
}

function assertCronId(id: number): void {
  if (!Number.isInteger(id) || id < 0) {
    throw new Error(`Invalid cron id: ${String(id)}`);
  }
}

/** Builds the systemd unit names Shipway installs for a project. */
export const unitNames = {
  /** `shipway-app-<slug>.service` */
  app(slug: string): string {
    assertSlug(slug);
    return `shipway-app-${slug}.service`;
  },
  /** `shipway-worker-<slug>-<name>@.service` — a template unit; instances are `...@N.service`. */
  worker(slug: string, name: string): string {
    assertSlug(slug);
    assertWorkerName(name);
    return `shipway-worker-${slug}-${name}@.service`;
  },
};

// ---------------------------------------------------------------------------
// nginx vhosts
// ---------------------------------------------------------------------------

export interface VhostInput {
  slug: string;
  domain: string; // myapp.intcore.dev
  type: 'php' | 'node' | 'nextjs' | 'python' | 'static';
  appsDir: string;
  publicDir: string; // '' -> root of release
  phpVersion?: string;
  port?: number;
  /** Shared folder nginx serves at the address of the same name, for an app that does not serve its own uploads. */
  sharedDirServed?: string;
  certName: string; // e.g. 'intcore.dev' -> /etc/letsencrypt/live/<certName>/
  /** When true, the https server block gets `auth_basic` pointed at this project's htpasswd file. */
  authEnabled?: boolean;
  /** Sends visitors of `domain` to this host instead of serving them. */
  redirectTo?: string;
  /** The project's own domains, besides `domain`. */
  extraHosts?: ExtraHost[];
  options?: ProjectOptions;
}

export interface ExtraHost {
  host: string;
  /** `null` while it has no certificate: it then answers only the reachability check and Let's
   * Encrypt's challenge. */
  certName: string | null;
  /** What `/.well-known/shipway` answers, so Shipway can tell that the domain reaches this server. */
  checkToken: string;
  redirectTo?: string;
}

/**
 * Path of a project's `auth_basic_user_file`. Must stay in sync with `HTPASSWD_DEST_RE` in
 * setup/shipway-sysops — that whitelist is what allows Shipway (as `deployer`) to write here at all.
 */
export function htpasswdPath(slug: string): string {
  assertSlug(slug);
  return `/etc/nginx/shipway-auth/shipway-${slug}.htpasswd`;
}

function releaseRoot(appsDir: string, slug: string, publicDir: string): string {
  const current = `${appsDir}/${slug}/current`;
  return publicDir === '' ? current : `${current}/${publicDir}`;
}

/**
 * Denies any dotfile request (`.env`, `.git/...`, etc.) except the `/.well-known/` ACME-challenge
 * path certbot's HTTP-01 flow needs — placed before every other `location` block so it always wins.
 * Without this, a project's `publicDir` set to `''` (the web root = the release root, where the
 * pipeline symlinks `.env`) would serve `.env` — SMTP creds and any injected `DB_PASSWORD` included
 * — straight over HTTP.
 */
const DOTFILE_DENY_LOCATION = [`    location ~ /\\.(?!well-known) {`, `        deny all;`, `    }`].join('\n');

function phpBody(root: string, phpVersion: string, options: ProjectOptions): string {
  return [
    `    root ${root};`,
    `    index index.php index.html;`,
    ``,
    DOTFILE_DENY_LOCATION,
    ``,
    `    try_files $uri $uri/ /index.php?$query_string;`,
    ``,
    `    location ~ \\.php$ {`,
    `        fastcgi_pass unix:/run/php/php${phpVersion}-fpm.sock;`,
    `        fastcgi_index index.php;`,
    `        include fastcgi_params;`,
    `        fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;`,
    `        fastcgi_param DOCUMENT_ROOT $realpath_root;`,
    ...(options.requestTimeoutSec === null ? [] : [`        fastcgi_read_timeout ${options.requestTimeoutSec}s;`]),
    `    }`,
  ].join('\n');
}

/** What people uploaded, straight from the shared folder: Django does not serve it outside of development. */
function sharedDirLocation(i: VhostInput): string[] {
  if (i.sharedDirServed === undefined) return [];
  if (!isValidSharedPaths([i.sharedDirServed])) throw new Error(`Invalid shared folder: "${i.sharedDirServed}"`);
  return [
    `    location ^~ /${i.sharedDirServed}/ {`,
    `        alias ${i.appsDir}/${i.slug}/shared/${i.sharedDirServed}/;`,
    `        location ~ /\\. {`,
    `            deny all;`,
    `        }`,
    `    }`,
    ``,
  ];
}

function proxyBody(port: number, options: ProjectOptions, before: string[] = []): string {
  const timeout = options.requestTimeoutSec ?? 120;
  return [
    ...before,
    `    location / {`,
    `        proxy_pass http://127.0.0.1:${port};`,
    `        proxy_set_header Upgrade $http_upgrade;`,
    `        proxy_set_header Connection "upgrade";`,
    `        proxy_set_header Host $host;`,
    `        proxy_http_version 1.1;`,
    `        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`,
    `        proxy_set_header X-Forwarded-Proto $scheme;`,
    `        proxy_read_timeout ${timeout}s;`,
    ...(options.requestTimeoutSec === null ? [] : [`        proxy_send_timeout ${timeout}s;`]),
    `    }`,
  ].join('\n');
}

function staticBody(root: string, options: ProjectOptions): string {
  return [
    `    root ${root};`,
    `    index index.html;`,
    ``,
    DOTFILE_DENY_LOCATION,
    ``,
    `    location / {`,
    options.spaFallback ? `        try_files $uri $uri/ /index.html;` : `        try_files $uri $uri.html $uri/ =404;`,
    `    }`,
  ].join('\n');
}

function vhostBody(i: VhostInput, root: string, options: ProjectOptions): string {
  switch (i.type) {
    case 'php':
      assertPhpVersion(i.phpVersion);
      return phpBody(root, i.phpVersion, options);
    case 'node':
    case 'nextjs':
    case 'python':
      if (i.port === undefined) {
        throw new Error(`Missing port for ${i.type} vhost`);
      }
      assertPort(i.port);
      return proxyBody(i.port, options, sharedDirLocation(i));
    case 'static':
      return staticBody(root, options);
  }
}

/** Text for an HTML page inside a double-quoted nginx string: `$` would start an nginx variable. */
function pageText(value: string): string {
  return value.replace(/[&<>"'$\\{}\r\n]/g, (char) => (char === '\r' || char === '\n' ? ' ' : `&#${String(char.charCodeAt(0))};`));
}

function maintenanceBody(options: ProjectOptions): string {
  const message = pageText(options.maintenanceMessage.trim() || 'We are doing some maintenance and will be back shortly.');
  const page =
    `<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>` +
    `<title>Maintenance</title></head><body dir='auto' style='font:18px/1.6 system-ui,sans-serif;max-width:32em;margin:20vh auto;padding:0 1.5em;text-align:center'>` +
    `<p>${message}</p></body></html>`;
  return [
    `    error_page 503 @maintenance;`,
    `    location / {`,
    `        return 503;`,
    `    }`,
    `    location @maintenance {`,
    `        default_type text/html;`,
    `        return 503 "${page}";`,
    `    }`,
  ].join('\n');
}

/** Lines for the https server block that come from the project's options. */
function optionLines(options: ProjectOptions): string[] {
  const lines: string[] = [];
  if (options.securityHeaders) {
    lines.push(
      `    add_header Strict-Transport-Security "max-age=31536000" always;`,
      `    add_header X-Content-Type-Options "nosniff" always;`,
      `    add_header X-Frame-Options "SAMEORIGIN" always;`,
      `    add_header Referrer-Policy "strict-origin-when-cross-origin" always;`,
    );
  }
  if (options.noindex) lines.push(`    add_header X-Robots-Tag "noindex, nofollow" always;`);
  if (options.allowedIps.length > 0) {
    lines.push(...options.allowedIps.map((range) => `    allow ${range};`), `    deny all;`);
  }
  for (const { from, to, permanent } of options.maintenance ? [] : options.redirects) {
    lines.push(`    location = "${from}" {`, `        return ${permanent ? 301 : 302} "${to}";`, `    }`);
  }
  return lines.length === 0 ? [] : [...lines, ``];
}

/** The port 80 block of a domain with a certificate of its own, which is renewed over port 80. */
function challengeBlock(extra: ExtraHost): string[] {
  return [
    `server {`,
    `    listen 80;`,
    `    server_name ${extra.host};`,
    `    location /.well-known/acme-challenge/ {`,
    `        root ${ACME_WEBROOT};`,
    `    }`,
    `    location = /.well-known/shipway {`,
    `        default_type text/plain;`,
    `        return 200 "${extra.checkToken}";`,
    `    }`,
    `    location / {`,
    extra.certName === null ? `        return 404;` : `        return 301 https://$host$request_uri;`,
    `    }`,
    `}`,
    ``,
  ];
}

function redirectBlock(host: string, certName: string, target: string): string[] {
  return [
    `server {`,
    `    listen 443 ssl http2;`,
    `    server_name ${host};`,
    ``,
    `    ssl_certificate /etc/letsencrypt/live/${certName}/fullchain.pem;`,
    `    ssl_certificate_key /etc/letsencrypt/live/${certName}/privkey.pem;`,
    ``,
    `    return 301 https://${target}$request_uri;`,
    `}`,
    ``,
  ];
}

/** Renders a full nginx vhost (HTTP redirect + HTTPS server block) for one project. */
export function renderNginxVhost(i: VhostInput): string {
  assertSlug(i.slug);
  assertHostname(i.domain, 'domain');
  assertHostname(i.certName, 'certName');
  if (i.redirectTo !== undefined) assertHostname(i.redirectTo, 'redirectTo');
  const extraHosts = i.extraHosts ?? [];
  for (const extra of extraHosts) {
    assertHostname(extra.host, 'domain');
    assertHostname(extra.checkToken, 'checkToken');
    if (extra.certName !== null) assertHostname(extra.certName, 'certName');
    if (extra.redirectTo !== undefined) assertHostname(extra.redirectTo, 'redirectTo');
  }
  // Defense in depth: the API route schemas already validate `publicDir` (see
  // routes/projects.ts's `publicDirSchema`), but this renderer asserts it again itself, the same
  // way it asserts slug/domain/certName, so nothing that reaches this function unvalidated can ever
  // produce a config-injecting/path-escaping `root` directive.
  assertPublicDir(i.publicDir);

  // Parsed again here for the same reason: these values end up in a root-owned config file.
  const options = projectOptionsSchema.parse(i.options ?? {});
  const root = releaseRoot(i.appsDir, i.slug, i.publicDir);
  const body = options.maintenance ? maintenanceBody(options) : vhostBody(i, root, options);

  const served = (names: string[], certName: string): string[] => [
    `server {`,
    `    listen 443 ssl http2;`,
    `    server_name ${names.join(' ')};`,
    ``,
    `    ssl_certificate /etc/letsencrypt/live/${certName}/fullchain.pem;`,
    `    ssl_certificate_key /etc/letsencrypt/live/${certName}/privkey.pem;`,
    ``,
    `    client_max_body_size ${options.maxUploadMb}m;`,
    ``,
    `    access_log /var/log/nginx/shipway-${i.slug}.access.log;`,
    `    error_log /var/log/nginx/shipway-${i.slug}.error.log;`,
    ``,
    // Placed on the server block (not a single location) so it covers every request to this vhost
    // — including the try_files fallback and any asset path — rather than leaving holes.
    ...(i.authEnabled
      ? [`    auth_basic "Restricted";`, `    auth_basic_user_file ${htpasswdPath(i.slug)};`, ``]
      : []),
    ...optionLines(options),
    body,
    `}`,
    ``,
  ];

  // Names on the same certificate share one server block.
  const groups = new Map<string, string[]>();
  if (i.redirectTo === undefined) groups.set(i.certName, [i.domain]);
  for (const extra of extraHosts) {
    if (extra.certName === null || extra.redirectTo !== undefined) continue;
    groups.set(extra.certName, [...(groups.get(extra.certName) ?? []), extra.host]);
  }

  const ownCert = extraHosts.filter((extra) => extra.certName === null || extra.certName === extra.host);
  const shared = extraHosts.filter((extra) => !ownCert.includes(extra)).map((extra) => extra.host);

  return [
    `server {`,
    `    listen 80;`,
    `    server_name ${[i.domain, ...shared].join(' ')};`,
    `    return 301 https://$host$request_uri;`,
    `}`,
    ``,
    ...[...groups].flatMap(([certName, names]) => served(names, certName)),
    ...(i.redirectTo === undefined ? [] : redirectBlock(i.domain, i.certName, i.redirectTo)),
    ...extraHosts.flatMap((extra) =>
      extra.certName !== null && extra.redirectTo !== undefined ? redirectBlock(extra.host, extra.certName, extra.redirectTo) : [],
    ),
    ...ownCert.flatMap(challengeBlock),
  ].join('\n');
}

/**
 * The catch-all HTTPS vhost, installed as `shipway-default.conf`.
 *
 * Without it, nginx has no `default_server` on 443 (Debian's stock default vhost ships that line
 * commented out) and answers any unmatched `Host` with the FIRST server block that happens to listen
 * on 443 — in practice whichever project sorts first alphabetically. With a wildcard DNS record every
 * nonexistent subdomain resolves, so a deleted project's domain, or a typo, silently served an
 * unrelated project's site. This block claims that fallback and answers 404 instead.
 *
 * It terminates TLS with the same wildcard certificate the project vhosts use, because a browser
 * completes the handshake before nginx can answer at all — without a certificate the visitor gets a
 * TLS error rather than a 404.
 */
export function renderDefaultVhost(certName: string): string {
  assertHostname(certName, 'certName');

  return [
    `# Managed by Shipway. Catch-all for hostnames that match no project vhost.`,
    `server {`,
    `    listen 443 ssl default_server;`,
    `    listen [::]:443 ssl default_server;`,
    `    server_name _;`,
    ``,
    `    ssl_certificate /etc/letsencrypt/live/${certName}/fullchain.pem;`,
    `    ssl_certificate_key /etc/letsencrypt/live/${certName}/privkey.pem;`,
    ``,
    `    return 404;`,
    `}`,
    ``,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// systemd units
// ---------------------------------------------------------------------------

export interface AppUnitInput {
  slug: string;
  appsDir: string;
  nodeBin: string; // first on the PATH: /opt/node/22/bin, or a python release's .venv/bin
  startCmd: string;
  port: number;
  options?: Pick<ProjectOptions, 'memoryMaxMb' | 'cpuQuotaPct' | 'stopTimeoutSec'>;
  /** A pull request's preview: it runs as a user of its own that sees no other project. */
  closedOff?: boolean;
}

/**
 * What closes a preview off. `DynamicUser` gives it a user nobody else has, so it can neither read
 * what `deployer` keeps nor signal its processes; of `/var/deploy` it sees only its own folder,
 * read-only, without the copy of the repository (whose address can hold a token).
 */
function closedOffLines(i: AppUnitInput): string[] {
  const app = `${i.appsDir}/${i.slug}`;
  return [
    `DynamicUser=yes`,
    `Environment=HOME=/tmp`,
    `TemporaryFileSystem=/var/deploy:ro`,
    `BindReadOnlyPaths=${app}`,
    `InaccessiblePaths=-${app}/repo -/var/lib/shipway -/opt/shipway -/opt/pgadmin -/etc/letsencrypt -/etc/nginx/shipway-auth -/run/php -/run/dbus -/run/user`,
    `ProtectSystem=strict`,
    `ProtectHome=yes`,
    `ProtectProc=invisible`,
    `PrivateTmp=yes`,
    `PrivateDevices=yes`,
    `ProtectKernelTunables=yes`,
    `ProtectKernelModules=yes`,
    `ProtectControlGroups=yes`,
    `NoNewPrivileges=yes`,
    `CapabilityBoundingSet=`,
    `RestrictSUIDSGID=yes`,
    `TasksMax=512`,
  ];
}

/** Renders the `shipway-app-<slug>.service` unit. */
export function renderAppUnit(i: AppUnitInput): string {
  assertSlug(i.slug);
  assertPort(i.port);
  assertNoNewlines(i.startCmd, 'startCmd');

  return [
    `[Unit]`,
    `Description=Shipway app: ${i.slug}`,
    `After=network.target`,
    ``,
    `[Service]`,
    `Type=simple`,
    ...(i.closedOff ? closedOffLines(i) : [`User=deployer`]),
    `WorkingDirectory=${i.appsDir}/${i.slug}/current`,
    `EnvironmentFile=-${i.appsDir}/${i.slug}/shared/.env`,
    // MUST come after `EnvironmentFile=`: systemd applies these in unit-file order, last one
    // winning, and `PORT` is Shipway's to own, not the project's. It is the port the allocator
    // reserved, the port `renderNginxVhost` proxies to, and the port the deploy health check
    // waits on -- so a project that carries its own `PORT` in its env vars (a leftover from
    // docker-compose, say) would otherwise bind somewhere nginx never routes and fail every
    // deploy at the health check, with the app itself logging a perfectly healthy startup.
    `Environment=PORT=${i.port}`,
    // A preview looks first whether it is closed off, and does not start on a server that did not do it.
    `ExecStart=/bin/bash -lc '${i.closedOff ? `[ "$(ls -A ${i.appsDir})" = ${i.slug} ] || exit 97; ` : ''}export PATH=${i.nodeBin}:$PATH && exec ${i.startCmd}'`,
    `Restart=always`,
    `RestartSec=3`,
    ...(i.options?.stopTimeoutSec ? [`TimeoutStopSec=${String(i.options.stopTimeoutSec)}`] : []),
    // No swap past the limit: a leaking app is restarted instead of slowing the whole server down.
    ...(i.options?.memoryMaxMb ? [`MemoryMax=${String(i.options.memoryMaxMb)}M`, `MemorySwapMax=0`] : []),
    ...(i.options?.cpuQuotaPct ? [`CPUQuota=${String(i.options.cpuQuotaPct)}%`] : []),
    ``,
    `[Install]`,
    `WantedBy=multi-user.target`,
    ``,
  ].join('\n');
}

export interface WorkerUnitInput {
  slug: string;
  name: string;
  appsDir: string;
  command: string;
  pathPrefix: string; // PATH=<prefix>:/usr/bin:/bin
  /** `Restart=`. Defaults to `always`, which is what every worker got before this was configurable. */
  restartPolicy?: 'always' | 'on-failure' | 'no';
  /** `RestartSec=`, in seconds. */
  restartSec?: number;
  /** `TimeoutStopSec=`, in seconds: how long the process gets after SIGTERM to finish the job in hand
   * before systemd SIGKILLs it. Omitted from the unit when undefined, leaving systemd's own 90s
   * default — which is what previously-rendered units relied on. */
  stopTimeoutSec?: number;
}

/** Renders the `shipway-worker-<slug>-<name>@.service` template unit. */
export function renderWorkerUnit(i: WorkerUnitInput): string {
  assertSlug(i.slug);
  assertWorkerName(i.name);
  assertNoNewlines(i.command, 'command');

  return [
    `[Unit]`,
    `Description=Shipway worker: ${i.slug} ${i.name} (%i)`,
    `After=network.target`,
    ``,
    `[Service]`,
    `Type=simple`,
    `User=deployer`,
    `WorkingDirectory=${i.appsDir}/${i.slug}/current`,
    `EnvironmentFile=-${i.appsDir}/${i.slug}/shared/.env`,
    `ExecStart=/bin/bash -lc 'export PATH=${i.pathPrefix}:$PATH && exec ${i.command}'`,
    `Restart=${i.restartPolicy ?? 'always'}`,
    `RestartSec=${String(i.restartSec ?? 3)}`,
    // A queue worker is normally mid-job when a deploy restarts it, so the grace period before
    // SIGKILL is the difference between finishing that job and losing it.
    `TimeoutStopSec=${String(i.stopTimeoutSec ?? 90)}`,
    ``,
    `[Install]`,
    `WantedBy=multi-user.target`,
    ``,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// crontab
// ---------------------------------------------------------------------------

export interface CronLine {
  id: number;
  slug: string;
  appsDir: string;
  logsDir: string;
  schedule: string;
  command: string;
}

const MARKER_START = '# >>> shipway managed >>>';
const MARKER_END = '# <<< shipway managed <<<';

/**
 * A real crontab treats an unescaped `%` in a command as a newline — everything after it becomes
 * stdin for the command instead of part of the command line — so every literal `%` must be escaped
 * as `\%` when rendering. The DB always stores the command unescaped (as the user wrote it); this
 * escaping happens only here, at render time.
 */
function escapeCronPercent(command: string): string {
  return command.replace(/%/g, '\\%');
}

function renderCronLine(line: CronLine): string {
  assertSlug(line.slug);
  assertCronId(line.id);
  assertNoNewlines(line.schedule, 'schedule');
  assertNoNewlines(line.command, 'command');
  return `${line.schedule} cd ${line.appsDir}/${line.slug}/current && ${escapeCronPercent(line.command)} >> ${line.logsDir}/${line.slug}/cron-${line.id}.log 2>&1`;
}

/**
 * Renders the managed crontab block for `lines`, delimited by the
 * `# >>> shipway managed >>>` / `# <<< shipway managed <<<` markers.
 * Returns `''` (no markers at all) when `lines` is empty.
 */
export function renderCrontabSection(lines: CronLine[]): string {
  if (lines.length === 0) {
    return '';
  }
  const body = lines.map(renderCronLine);
  return [MARKER_START, ...body, MARKER_END].join('\n');
}

function normalizeLines(text: string): string[] {
  if (text === '') {
    return [];
  }
  return text.replace(/\n+$/, '').split('\n');
}

function collapseBlankRuns(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line === '' && out[out.length - 1] === '') {
      continue;
    }
    out.push(line);
  }
  while (out[0] === '') {
    out.shift();
  }
  while (out[out.length - 1] === '') {
    out.pop();
  }
  return out;
}

/**
 * Replaces (or removes, if `section` is `''`) the managed block inside
 * `existing`, or appends it when no managed block is present. Unrelated
 * user lines — before and after the block — are preserved. The result
 * always ends with exactly one trailing newline, unless empty.
 */
export function mergeCrontab(existing: string, section: string): string {
  const lines = normalizeLines(existing);
  const sectionLines = section === '' ? [] : normalizeLines(section);

  const startIdx = lines.indexOf(MARKER_START);
  const endIdx = startIdx === -1 ? -1 : lines.indexOf(MARKER_END, startIdx);

  let resultLines: string[];
  if (startIdx !== -1 && endIdx !== -1) {
    resultLines = [...lines.slice(0, startIdx), ...sectionLines, ...lines.slice(endIdx + 1)];
  } else if (sectionLines.length > 0) {
    resultLines = lines.length > 0 ? [...lines, '', ...sectionLines] : sectionLines;
  } else {
    resultLines = lines;
  }

  resultLines = collapseBlankRuns(resultLines);

  if (resultLines.length === 0) {
    return '';
  }
  return resultLines.join('\n') + '\n';
}
