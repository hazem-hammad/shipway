/**
 * A project's optional settings (`projects.options`): every value here has a default that reproduces
 * what Shipway did before it was configurable, so a stored `{}` changes nothing on the host. The one
 * exception is `startTimeoutSec`, which was 15s: too short for an app that starts on a busy server.
 */
import { isIP } from 'node:net';
import { z } from 'zod';

/** A folder inside the repository: relative, no `..`, no leading `/` or `-`. `''` is the root. */
const FOLDER_RE = /^(?:[A-Za-z0-9_.][A-Za-z0-9_.-]*)(?:\/[A-Za-z0-9_.][A-Za-z0-9_.-]*)*$/;
export function isValidRootDir(value: string): boolean {
  return value === '' || (FOLDER_RE.test(value) && !value.split('/').some((part) => part === '.' || part === '..'));
}

/** Characters that cannot end or escape a quoted nginx string or a location. */
const URL_PATH_RE = /^\/[A-Za-z0-9\-._~!&()*+,=:@%/]*$/;
const REDIRECT_TARGET_RE = /^(?:\/(?!\/)|https?:\/\/[A-Za-z0-9])[A-Za-z0-9\-._~!&()*+,=:@%/?#]*$/;

/** An address, or a range such as `10.0.0.0/8`. */
export function isValidIpRange(value: string): boolean {
  const [address = '', bits, ...rest] = value.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0 || address.includes('%')) return false;
  return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (version === 4 ? 32 : 128));
}

const int = (min: number, max: number, fallback: number) => z.number().int().min(min).max(max).default(fallback);
const limit = (min: number, max: number) => z.number().int().min(min).max(max).nullable().default(null);

export const projectOptionsSchema = z
  .object({
    // Build
    rootDir: z.string().refine(isValidRootDir, 'must be a folder inside the repository').default(''),
    watchPaths: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
    releasesToKeep: int(1, 30, 5),
    // Health check
    /** For a node or Next.js app this is the least number of tries: it is checked until
     * `startTimeoutSec` runs out. */
    healthTries: int(1, 60, 5),
    healthIntervalSec: int(1, 60, 3),
    /** node and Next.js: the longest wait for a new release to come up. It ends as soon as it does. */
    startTimeoutSec: int(5, 600, 180),
    // Web
    maxUploadMb: int(1, 10_240, 200),
    /** `null` keeps the server's own limits: 120 s for an app, 60 s for PHP. */
    requestTimeoutSec: limit(5, 3600),
    redirects: z
      .array(
        z.object({
          from: z.string().max(500).regex(URL_PATH_RE, 'must be a path such as /old'),
          to: z.string().max(500).regex(REDIRECT_TARGET_RE, 'must be a path or an http(s) address'),
          permanent: z.boolean().default(true),
        }),
      )
      .max(100)
      .refine((list) => new Set(list.map((item) => item.from)).size === list.length, 'the same path is redirected twice')
      .default([]),
    allowedIps: z.array(z.string().refine(isValidIpRange, 'must be an IP address or range')).max(100).default([]),
    noindex: z.boolean().default(false),
    securityHeaders: z.boolean().default(false),
    /** Static sites: answer an unknown path with `index.html` (a single-page app) instead of 404. */
    spaFallback: z.boolean().default(true),
    maintenance: z.boolean().default(false),
    maintenanceMessage: z.string().max(300).default(''),
    // Process
    memoryMaxMb: limit(64, 1_048_576),
    cpuQuotaPct: limit(5, 6400),
    stopTimeoutSec: limit(1, 3600),
  })
  .strict();

export type ProjectOptions = z.infer<typeof projectOptionsSchema>;

export const DEFAULT_PROJECT_OPTIONS: ProjectOptions = projectOptionsSchema.parse({});

/** The options a change to which needs the vhost or the unit written again. */
export const HOST_OPTIONS: readonly (keyof ProjectOptions)[] = [
  'maxUploadMb',
  'requestTimeoutSec',
  'redirects',
  'allowedIps',
  'noindex',
  'securityHeaders',
  'spaFallback',
  'maintenance',
  'maintenanceMessage',
  'memoryMaxMb',
  'cpuQuotaPct',
  'stopTimeoutSec',
];

/** Every option of a project. A stored value that no longer passes falls back to its default. */
export function projectOptions(project: { options?: Partial<ProjectOptions> | null }): ProjectOptions {
  const stored = project.options ?? {};
  const parsed = projectOptionsSchema.safeParse(stored);
  if (parsed.success) return parsed.data;

  const result: Record<string, unknown> = { ...DEFAULT_PROJECT_OPTIONS };
  for (const [key, value] of Object.entries(stored)) {
    const one = projectOptionsSchema.safeParse({ [key]: value });
    if (one.success) result[key] = (one.data as Record<string, unknown>)[key];
  }
  return result as ProjectOptions;
}
