import { describe, expect, it } from 'vitest';
import {
  SLUG_RE,
  assertSlug,
  assertPublicDir,
  isValidPublicDir,
  unitNames,
  renderNginxVhost,
  renderAppUnit,
  renderWorkerUnit,
  renderCrontabSection,
  mergeCrontab,
  renderDefaultVhost,
} from '../src/system/templates.js';
import type { VhostInput, AppUnitInput, WorkerUnitInput, CronLine } from '../src/system/templates.js';

const MARKER_START = '# >>> shipway managed >>>';
const MARKER_END = '# <<< shipway managed <<<';

describe('SLUG_RE / assertSlug', () => {
  it.each(['a', 'ab', 'a-b', 'my-app-123', 'a'.repeat(40), 'a' + '-'.repeat(38) + 'b'])(
    'accepts %s',
    (slug) => {
      expect(SLUG_RE.test(slug)).toBe(true);
      expect(() => assertSlug(slug)).not.toThrow();
    },
  );

  it.each(['', 'UPPER', 'a b', '-x', 'a'.repeat(41)])('rejects %s', (slug) => {
    expect(SLUG_RE.test(slug)).toBe(false);
    expect(() => assertSlug(slug)).toThrow();
  });

  it('throws an Error with the offending value quoted', () => {
    expect(() => assertSlug('Bad Slug')).toThrow('"Bad Slug"');
  });
});

describe('unitNames', () => {
  it('app(slug) builds the app unit name', () => {
    expect(unitNames.app('myapp')).toBe('shipway-app-myapp.service');
  });

  it('app(slug) validates the slug first', () => {
    expect(() => unitNames.app('UPPER')).toThrow();
    expect(() => unitNames.app('')).toThrow();
  });

  it('worker(slug, name) builds the template unit name', () => {
    expect(unitNames.worker('myapp', 'queue')).toBe('shipway-worker-myapp-queue@.service');
  });

  it('worker(slug, name) validates the slug', () => {
    expect(() => unitNames.worker('UPPER', 'queue')).toThrow();
  });

  it('worker(slug, name) validates the worker name', () => {
    expect(() => unitNames.worker('myapp', 'UPPER')).toThrow();
    expect(() => unitNames.worker('myapp', '')).toThrow();
    expect(() => unitNames.worker('myapp', 'a b')).toThrow();
    expect(() => unitNames.worker('myapp', 'x'.repeat(32))).toThrow();
  });
});

describe('isValidPublicDir / assertPublicDir', () => {
  it.each(['', 'public', 'dist', 'a/b/c', 'a-b_c.d', 'a'.repeat(60)])('accepts %s', (value) => {
    expect(isValidPublicDir(value)).toBe(true);
    expect(() => assertPublicDir(value)).not.toThrow();
  });

  it.each([
    '../etc',
    'public/../../etc',
    '..',
    '/etc',
    '/etc/passwd',
    'a b',
    'public;\n    location /x { alias /var/lib/shipway/; }',
    'public;rm -rf /',
    '.hidden',
  ])('rejects %s', (value) => {
    expect(isValidPublicDir(value)).toBe(false);
    expect(() => assertPublicDir(value)).toThrow();
  });

  it('throws an Error with the offending value quoted', () => {
    expect(() => assertPublicDir('../x')).toThrow('"../x"');
  });
});

describe('renderNginxVhost — shared across all vhost types', () => {
  const base: VhostInput = {
    slug: 'blog',
    domain: 'blog.intcore.dev',
    type: 'static',
    appsDir: '/var/deploy/apps',
    publicDir: 'dist',
    certName: 'intcore.dev',
  };

  it('omits auth_basic entirely unless authEnabled is set', () => {
    const out = renderNginxVhost(base);
    expect(out).not.toContain('auth_basic');
    expect(out).not.toContain('shipway-auth');
  });

  it('emits auth_basic on the server block (not one location) when authEnabled, pointed at the project htpasswd', () => {
    const out = renderNginxVhost({ ...base, authEnabled: true });
    expect(out).toContain('auth_basic "Restricted";');
    expect(out).toContain('auth_basic_user_file /etc/nginx/shipway-auth/shipway-blog.htpasswd;');

    // Server-block scope is the point: a location-scoped auth_basic would leave the try_files
    // fallback and asset paths reachable without credentials.
    const httpsBlock = out.slice(out.indexOf('listen 443'));
    const authIndex = httpsBlock.indexOf('auth_basic "Restricted";');
    const firstLocation = httpsBlock.indexOf('location');
    expect(authIndex).toBeGreaterThan(-1);
    expect(authIndex).toBeLessThan(firstLocation);
  });

  it('emits the https server block with ssl + http2', () => {
    const out = renderNginxVhost(base);
    expect(out).toContain('listen 443 ssl http2;');
    expect(out).toContain('server_name blog.intcore.dev;');
  });

  it('emits ssl_certificate paths from certName', () => {
    const out = renderNginxVhost(base);
    expect(out).toContain('ssl_certificate /etc/letsencrypt/live/intcore.dev/fullchain.pem;');
    expect(out).toContain('ssl_certificate_key /etc/letsencrypt/live/intcore.dev/privkey.pem;');
  });

  it('emits a port-80 redirect server block', () => {
    const out = renderNginxVhost(base);
    expect(out).toContain('listen 80;');
    expect(out).toContain('return 301 https://$host$request_uri;');
  });

  it('emits client_max_body_size 200m', () => {
    expect(renderNginxVhost(base)).toContain('client_max_body_size 200m;');
  });

  it('emits access_log and error_log named by slug', () => {
    const out = renderNginxVhost(base);
    expect(out).toContain('access_log /var/log/nginx/shipway-blog.access.log;');
    expect(out).toContain('error_log /var/log/nginx/shipway-blog.error.log;');
  });

  it('validates the slug first', () => {
    expect(() => renderNginxVhost({ ...base, slug: 'UPPER' })).toThrow();
  });

  it('validates the domain', () => {
    expect(() => renderNginxVhost({ ...base, domain: 'not a domain!' })).toThrow();
  });

  it('validates certName', () => {
    expect(() => renderNginxVhost({ ...base, certName: 'not a cert!' })).toThrow();
  });

  it.each(['../etc', '/etc', 'public/../../etc', 'a b', 'public;rm -rf /'])(
    'validates publicDir — rejects %s (config injection / path traversal)',
    (publicDir) => {
      expect(() => renderNginxVhost({ ...base, publicDir })).toThrow();
    },
  );
});

describe('renderNginxVhost — php', () => {
  const input: VhostInput = {
    slug: 'shop',
    domain: 'shop.intcore.dev',
    type: 'php',
    appsDir: '/var/deploy/apps',
    publicDir: 'public',
    phpVersion: '8.3',
    certName: 'intcore.dev',
  };

  it('sets root to <appsDir>/<slug>/current/<publicDir>', () => {
    expect(renderNginxVhost(input)).toContain('root /var/deploy/apps/shop/current/public;');
  });

  it('sets root with no trailing segment when publicDir is empty', () => {
    const out = renderNginxVhost({ ...input, publicDir: '' });
    expect(out).toContain('root /var/deploy/apps/shop/current;');
    expect(out).not.toContain('/current/;');
  });

  it('uses the Laravel-style index + try_files at the server level', () => {
    const out = renderNginxVhost(input);
    expect(out).toContain('index index.php');
    expect(out).toContain('try_files $uri $uri/ /index.php?$query_string;');
  });

  it('routes .php requests to the versioned php-fpm socket', () => {
    const out = renderNginxVhost(input);
    expect(out).toContain('location ~ \\.php$ {');
    expect(out).toContain('fastcgi_pass unix:/run/php/php8.3-fpm.sock;');
  });

  it('sets fastcgi_index, include fastcgi_params, and $realpath_root-based params', () => {
    const out = renderNginxVhost(input);
    expect(out).toContain('fastcgi_index index.php;');
    expect(out).toContain('include fastcgi_params;');
    expect(out).toContain('fastcgi_param SCRIPT_FILENAME $realpath_root$fastcgi_script_name;');
    expect(out).toContain('fastcgi_param DOCUMENT_ROOT $realpath_root;');
  });

  it('requires a valid phpVersion', () => {
    expect(() => renderNginxVhost({ ...input, phpVersion: undefined })).toThrow();
    expect(() => renderNginxVhost({ ...input, phpVersion: '' })).toThrow();
    expect(() => renderNginxVhost({ ...input, phpVersion: '8.3; rm -rf /' })).toThrow();
    expect(() => renderNginxVhost({ ...input, phpVersion: '7.3' })).toThrow();
  });

  it('accepts the legacy PHP 7.4 alongside 8.x', () => {
    expect(renderNginxVhost({ ...input, phpVersion: '7.4' })).toContain(
      'fastcgi_pass unix:/run/php/php7.4-fpm.sock;',
    );
  });

  it('denies dotfile requests (.env, .git, etc.) except /.well-known/, before the other locations', () => {
    const out = renderNginxVhost(input);
    expect(out).toContain('location ~ /\\.(?!well-known) {');
    expect(out).toContain('deny all;');
    expect(out.indexOf('location ~ /\\.(?!well-known)')).toBeLessThan(out.indexOf('location ~ \\.php$'));
  });
});

describe('renderNginxVhost — node / nextjs', () => {
  const input: VhostInput = {
    slug: 'api',
    domain: 'api.intcore.dev',
    type: 'node',
    appsDir: '/var/deploy/apps',
    publicDir: '',
    port: 3007,
    certName: 'intcore.dev',
  };

  it.each(['node', 'nextjs'] as const)('proxies to 127.0.0.1:<port> for type=%s', (type) => {
    const out = renderNginxVhost({ ...input, type });
    expect(out).toContain('location / {');
    expect(out).toContain('proxy_pass http://127.0.0.1:3007;');
  });

  it('serves the shared uploads folder itself, for an app that asks for it', () => {
    const out = renderNginxVhost({ ...input, type: 'python', sharedDirServed: 'media' });
    expect(out).toContain('proxy_pass http://127.0.0.1:3007;');
    expect(out).toContain('location ^~ /media/ {\n        alias /var/deploy/apps/api/shared/media/;');
    expect(renderNginxVhost({ ...input, type: 'python' })).not.toContain('alias');
    expect(() => renderNginxVhost({ ...input, type: 'python', sharedDirServed: '../other' })).toThrow('Invalid shared folder');
  });

  it('sets websocket-upgrade and forwarding headers', () => {
    const out = renderNginxVhost(input);
    expect(out).toContain('proxy_set_header Upgrade $http_upgrade;');
    expect(out).toContain('proxy_set_header Connection "upgrade";');
    expect(out).toContain('proxy_set_header Host $host;');
    expect(out).toContain('proxy_http_version 1.1;');
    expect(out).toContain('proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;');
    expect(out).toContain('proxy_set_header X-Forwarded-Proto $scheme;');
    expect(out).toContain('proxy_read_timeout 120s;');
  });

  it.each([0, -1, 1.5, 65536, Number.NaN])('rejects an invalid port %s', (port) => {
    expect(() => renderNginxVhost({ ...input, port })).toThrow();
  });

  it('requires a port', () => {
    expect(() => renderNginxVhost({ ...input, port: undefined })).toThrow();
  });
});

describe('renderNginxVhost — static', () => {
  const input: VhostInput = {
    slug: 'docs',
    domain: 'docs.intcore.dev',
    type: 'static',
    appsDir: '/var/deploy/apps',
    publicDir: 'dist',
    certName: 'intcore.dev',
  };

  it('sets root to <appsDir>/<slug>/current/<publicDir>', () => {
    expect(renderNginxVhost(input)).toContain('root /var/deploy/apps/docs/current/dist;');
  });

  it('falls back to /index.html for client-side routing', () => {
    expect(renderNginxVhost(input)).toContain('try_files $uri $uri/ /index.html;');
  });

  it('denies dotfile requests (.env, .git, etc.) except /.well-known/, before the other locations', () => {
    const out = renderNginxVhost(input);
    expect(out).toContain('location ~ /\\.(?!well-known) {');
    expect(out).toContain('deny all;');
    expect(out.indexOf('location ~ /\\.(?!well-known)')).toBeLessThan(out.indexOf('location / {'));
  });
});

describe('renderAppUnit', () => {
  const input: AppUnitInput = {
    slug: 'api',
    appsDir: '/var/deploy/apps',
    nodeBin: '/opt/node/22/bin',
    startCmd: 'node server.js',
    port: 3007,
  };

  it('emits the required [Service] fields', () => {
    const out = renderAppUnit(input);
    expect(out).toContain('User=deployer');
    expect(out).toContain('WorkingDirectory=/var/deploy/apps/api/current');
    expect(out).toContain('Environment=PORT=3007');
    expect(out).toContain('EnvironmentFile=-/var/deploy/apps/api/shared/.env');
    expect(out).toContain(
      "ExecStart=/bin/bash -lc 'export PATH=/opt/node/22/bin:$PATH && exec node server.js'",
    );
    expect(out).toContain('Restart=always');
    expect(out).toContain('RestartSec=3');
  });

  it('emits [Install] WantedBy=multi-user.target', () => {
    const out = renderAppUnit(input);
    expect(out).toContain('[Install]');
    expect(out).toContain('WantedBy=multi-user.target');
  });

  // Order is load-bearing, not cosmetic: systemd applies `Environment=`/`EnvironmentFile=` in the
  // order written, last one winning. With `Environment=PORT=` first, a project shipping its own
  // `PORT=` in its env vars silently overrides the allocated port -- the app binds somewhere nginx
  // does not proxy to, and every deploy fails the health check while the app logs a clean startup.
  it('sets PORT after EnvironmentFile so a project-supplied PORT cannot override it', () => {
    const lines = renderAppUnit(input).split('\n');
    const envFile = lines.indexOf('EnvironmentFile=-/var/deploy/apps/api/shared/.env');
    const port = lines.indexOf('Environment=PORT=3007');
    expect(envFile).toBeGreaterThan(-1);
    expect(port).toBeGreaterThan(envFile);
  });

  it('validates the slug', () => {
    expect(() => renderAppUnit({ ...input, slug: 'UPPER' })).toThrow();
  });

  it.each([0, -1, 1.5, 65536, Number.NaN])('rejects an invalid port %s', (port) => {
    expect(() => renderAppUnit({ ...input, port })).toThrow();
  });

  it('rejects a startCmd containing a newline', () => {
    expect(() => renderAppUnit({ ...input, startCmd: 'node server.js\nrm -rf /' })).toThrow();
  });

  it('rejects a startCmd containing a carriage return', () => {
    expect(() => renderAppUnit({ ...input, startCmd: 'node server.js\r\nrm -rf /' })).toThrow();
  });
});

describe('renderWorkerUnit', () => {
  const input: WorkerUnitInput = {
    slug: 'shop',
    name: 'queue',
    appsDir: '/var/deploy/apps',
    command: 'php8.3 artisan queue:work --tries=3',
    pathPrefix: '/opt/node/22/bin',
  };

  it('emits the same [Service] shape as the app unit, without a port', () => {
    const out = renderWorkerUnit(input);
    expect(out).toContain('User=deployer');
    expect(out).toContain('WorkingDirectory=/var/deploy/apps/shop/current');
    expect(out).toContain('EnvironmentFile=-/var/deploy/apps/shop/shared/.env');
    expect(out).toContain(
      "ExecStart=/bin/bash -lc 'export PATH=/opt/node/22/bin:$PATH && exec php8.3 artisan queue:work --tries=3'",
    );
    expect(out).toContain('Restart=always');
    expect(out).toContain('RestartSec=3');
    expect(out).toContain('[Install]');
    expect(out).toContain('WantedBy=multi-user.target');
    expect(out).not.toContain('Environment=PORT=');
  });

  it('validates the slug', () => {
    expect(() => renderWorkerUnit({ ...input, slug: 'UPPER' })).toThrow();
  });

  it('validates the worker name', () => {
    expect(() => renderWorkerUnit({ ...input, name: 'UPPER NAME' })).toThrow();
  });

  it('rejects a command containing a newline', () => {
    expect(() => renderWorkerUnit({ ...input, command: 'queue:work\nrm -rf /' })).toThrow();
  });
});

describe('renderWorkerUnit — runtime options', () => {
  const base = { slug: 'shop', name: 'queue', appsDir: '/srv/apps', command: 'php artisan queue:work', pathPrefix: '/usr/bin' };

  it('defaults to the behavior every worker had before these were configurable', () => {
    const unit = renderWorkerUnit(base);
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('RestartSec=3');
    // systemd's own default is 90s, so units rendered before this option existed behaved this way.
    expect(unit).toContain('TimeoutStopSec=90');
  });

  it('renders each supplied option as its systemd directive', () => {
    const unit = renderWorkerUnit({ ...base, restartPolicy: 'on-failure', restartSec: 15, stopTimeoutSec: 300 });
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('RestartSec=15');
    expect(unit).toContain('TimeoutStopSec=300');
    expect(unit).not.toContain('Restart=always');
  });

  it('supports disabling restarts entirely', () => {
    expect(renderWorkerUnit({ ...base, restartPolicy: 'no' })).toContain('Restart=no');
  });

  it('keeps the directives inside [Service], not [Unit] or [Install]', () => {
    const unit = renderWorkerUnit({ ...base, restartPolicy: 'on-failure', restartSec: 9, stopTimeoutSec: 120 });
    const service = unit.slice(unit.indexOf('[Service]'), unit.indexOf('[Install]'));
    for (const directive of ['Restart=on-failure', 'RestartSec=9', 'TimeoutStopSec=120']) {
      expect(service, directive).toContain(directive);
    }
  });
});

describe('renderCrontabSection', () => {
  it('returns "" for an empty array (no markers)', () => {
    expect(renderCrontabSection([])).toBe('');
  });

  it('formats a single line between the managed markers', () => {
    const lines: CronLine[] = [
      {
        id: 1,
        slug: 'blog',
        appsDir: '/var/deploy/apps',
        logsDir: '/var/deploy/logs',
        schedule: '* * * * *',
        command: 'php artisan schedule:run',
      },
    ];
    const out = renderCrontabSection(lines);
    expect(out).toBe(
      [
        MARKER_START,
        '* * * * * cd /var/deploy/apps/blog/current && php artisan schedule:run >> /var/deploy/logs/blog/cron-1.log 2>&1',
        MARKER_END,
      ].join('\n'),
    );
  });

  it('formats multiple lines, one per CronLine, in order', () => {
    const lines: CronLine[] = [
      {
        id: 1,
        slug: 'blog',
        appsDir: '/var/deploy/apps',
        logsDir: '/var/deploy/logs',
        schedule: '* * * * *',
        command: 'php artisan schedule:run',
      },
      {
        id: 2,
        slug: 'shop',
        appsDir: '/var/deploy/apps',
        logsDir: '/var/deploy/logs',
        schedule: '0 3 * * *',
        command: 'php artisan backup:run',
      },
    ];
    const out = renderCrontabSection(lines);
    const body = out.split('\n');
    expect(body[0]).toBe(MARKER_START);
    expect(body[1]).toBe(
      '* * * * * cd /var/deploy/apps/blog/current && php artisan schedule:run >> /var/deploy/logs/blog/cron-1.log 2>&1',
    );
    expect(body[2]).toBe(
      '0 3 * * * cd /var/deploy/apps/shop/current && php artisan backup:run >> /var/deploy/logs/shop/cron-2.log 2>&1',
    );
    expect(body[3]).toBe(MARKER_END);
  });

  it('validates the slug of every line', () => {
    const lines: CronLine[] = [
      {
        id: 1,
        slug: 'UPPER',
        appsDir: '/var/deploy/apps',
        logsDir: '/var/deploy/logs',
        schedule: '* * * * *',
        command: 'true',
      },
    ];
    expect(() => renderCrontabSection(lines)).toThrow();
  });

  it('rejects a schedule containing a newline', () => {
    const lines: CronLine[] = [
      {
        id: 1,
        slug: 'blog',
        appsDir: '/var/deploy/apps',
        logsDir: '/var/deploy/logs',
        schedule: '* * * * *\n* * * * *',
        command: 'true',
      },
    ];
    expect(() => renderCrontabSection(lines)).toThrow();
  });

  it('rejects a command containing a newline', () => {
    const lines: CronLine[] = [
      {
        id: 1,
        slug: 'blog',
        appsDir: '/var/deploy/apps',
        logsDir: '/var/deploy/logs',
        schedule: '* * * * *',
        command: 'true\nrm -rf /',
      },
    ];
    expect(() => renderCrontabSection(lines)).toThrow();
  });

  it('escapes literal % in the command as \\%, since crontab treats an unescaped % as a newline/stdin separator', () => {
    const lines: CronLine[] = [
      {
        id: 1,
        slug: 'blog',
        appsDir: '/var/deploy/apps',
        logsDir: '/var/deploy/logs',
        schedule: '* * * * *',
        command: 'date +%Y%m%d',
      },
    ];
    const out = renderCrontabSection(lines);
    expect(out).toBe(
      [
        MARKER_START,
        '* * * * * cd /var/deploy/apps/blog/current && date +\\%Y\\%m\\%d >> /var/deploy/logs/blog/cron-1.log 2>&1',
        MARKER_END,
      ].join('\n'),
    );
  });
});

describe('mergeCrontab', () => {
  const section = [
    MARKER_START,
    '* * * * * cd /var/deploy/apps/blog/current && php artisan schedule:run >> /var/deploy/logs/blog/cron-1.log 2>&1',
    MARKER_END,
  ].join('\n');

  it('appends the managed block when none exists, preserving prior user lines', () => {
    const existing = '0 3 * * * /usr/bin/system-backup.sh\n';
    const merged = mergeCrontab(existing, section);

    expect(merged).toContain('0 3 * * * /usr/bin/system-backup.sh');
    expect(merged).toContain(section);
    expect(merged.indexOf('0 3 * * * /usr/bin/system-backup.sh')).toBeLessThan(
      merged.indexOf(MARKER_START),
    );
  });

  it('replaces an existing managed block, preserving unrelated user cron lines before and after it', () => {
    const oldSection = [
      MARKER_START,
      '* * * * * cd /var/deploy/apps/old/current && old-cmd >> /var/deploy/logs/old/cron-9.log 2>&1',
      MARKER_END,
    ].join('\n');
    const existing = [
      '# my personal jobs',
      '0 3 * * * /usr/bin/system-backup.sh',
      '',
      oldSection,
      '',
      '@reboot /usr/bin/notify-me.sh',
    ].join('\n');

    const merged = mergeCrontab(existing, section);

    expect(merged).toContain('# my personal jobs');
    expect(merged).toContain('0 3 * * * /usr/bin/system-backup.sh');
    expect(merged).toContain('@reboot /usr/bin/notify-me.sh');
    expect(merged).toContain(section);
    expect(merged).not.toContain('old-cmd');
    expect(merged.indexOf('0 3 * * * /usr/bin/system-backup.sh')).toBeLessThan(
      merged.indexOf(MARKER_START),
    );
    expect(merged.indexOf(MARKER_END)).toBeLessThan(merged.indexOf('@reboot'));
  });

  it('removes the managed block when section is empty, preserving unrelated user lines', () => {
    const existing = [
      '0 3 * * * /usr/bin/system-backup.sh',
      '',
      section,
      '',
      '@reboot /usr/bin/notify-me.sh',
    ].join('\n');

    const merged = mergeCrontab(existing, '');

    expect(merged).toContain('0 3 * * * /usr/bin/system-backup.sh');
    expect(merged).toContain('@reboot /usr/bin/notify-me.sh');
    expect(merged).not.toContain(MARKER_START);
    expect(merged).not.toContain(MARKER_END);
  });

  it('is a no-op when section is empty and no managed block exists', () => {
    const existing = '0 3 * * * /usr/bin/system-backup.sh\n';
    expect(mergeCrontab(existing, '')).toBe(existing);
  });

  it('handles an empty existing crontab', () => {
    expect(mergeCrontab('', section)).toBe(section + '\n');
    expect(mergeCrontab('', '')).toBe('');
  });

  it('is idempotent — merging the same section twice yields the same result', () => {
    const existing = '0 3 * * * /usr/bin/system-backup.sh\n';
    const once = mergeCrontab(existing, section);
    const twice = mergeCrontab(once, section);
    expect(twice).toBe(once);
  });
});

/**
 * The catch-all vhost exists because nginx, given no `default_server` on 443, answers an unmatched
 * Host with whichever project block sorts first — so a deleted project's still-resolving wildcard
 * subdomain served an unrelated project's site.
 */
describe('renderDefaultVhost', () => {
  it('claims the 443 default_server on both address families', () => {
    const conf = renderDefaultVhost('intcore.dev');
    expect(conf).toContain('listen 443 ssl default_server;');
    expect(conf).toContain('listen [::]:443 ssl default_server;');
    expect(conf).toContain('server_name _;');
  });

  it('answers 404 rather than serving anything', () => {
    const conf = renderDefaultVhost('intcore.dev');
    expect(conf).toContain('return 404;');
    expect(conf).not.toContain('root ');
    expect(conf).not.toContain('proxy_pass');
  });

  it('terminates TLS with the wildcard certificate, since the handshake precedes any response', () => {
    const conf = renderDefaultVhost('intcore.dev');
    expect(conf).toContain('ssl_certificate /etc/letsencrypt/live/intcore.dev/fullchain.pem;');
    expect(conf).toContain('ssl_certificate_key /etc/letsencrypt/live/intcore.dev/privkey.pem;');
  });

  it('never claims port 80, which Debian\'s stock default already owns', () => {
    // Two `default_server` directives on the same port make nginx refuse to start entirely.
    expect(renderDefaultVhost('intcore.dev')).not.toContain('listen 80');
  });

  it('rejects a certName that is not hostname-shaped', () => {
    for (const bad of ['not a host', 'evil.com;', '../../etc/passwd', '']) {
      expect(() => renderDefaultVhost(bad), bad).toThrow(/Invalid certName/);
    }
  });
});
