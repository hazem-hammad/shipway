/**
 * What the terminal page can suggest for a project: names found in its live release. Only names leave
 * here, never what a file says, and nothing outside the release is read: the release is the project's
 * own code, which could hold a link to anywhere.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProjectRow } from './addresses.js';

export interface ConsoleCommands {
  /** Laravel's `artisan` is there. */
  artisan: boolean;
  /** Class names in `database/seeders`. */
  seeders: string[];
  /** Names of the scripts in `package.json`. */
  scripts: string[];
  prisma: boolean;
  /** Django's `manage.py` is there. */
  django?: boolean;
}

const MAX_PACKAGE_BYTES = 512 * 1024;
const MAX_NAMES = 50;
/** Names that need no quoting in a shell and cannot be read as an option. */
const SCRIPT_RE = /^[A-Za-z0-9_][A-Za-z0-9_:.-]{0,80}$/;
const SEEDER_RE = /^([A-Za-z_][A-Za-z0-9_]{0,80})\.php$/;

export function consoleCommands(appsDir: string, project: Pick<ProjectRow, 'slug' | 'type' | 'nodeVersion'>): ConsoleCommands {
  const found: ConsoleCommands = { artisan: false, seeders: [], scripts: [], prisma: false };
  let release: string;
  try {
    release = fs.realpathSync(path.join(appsDir, project.slug, 'current'));
  } catch {
    return found;
  }

  if (project.type === 'php') {
    found.artisan = inside(release, 'artisan')?.stat.isFile() ?? false;
    const seeders = found.artisan ? inside(release, 'database/seeders') : null;
    if (seeders?.stat.isDirectory()) {
      found.seeders = quietly([], () => fs.readdirSync(seeders.file))
        .flatMap((name) => SEEDER_RE.exec(name)?.[1] ?? [])
        .sort()
        .slice(0, MAX_NAMES);
    }
  } else if (project.type === 'python') {
    found.django = inside(release, 'manage.py')?.stat.isFile() ?? false;
  } else if (project.nodeVersion) {
    found.scripts = scriptNames(release);
    found.prisma = inside(release, 'prisma/schema.prisma')?.stat.isFile() ?? false;
  }
  return found;
}

/** The real path of a file of the release, or `null` when it is missing or leads out of it. */
function inside(release: string, name: string): { file: string; stat: fs.Stats } | null {
  return quietly(null, () => {
    const file = fs.realpathSync(path.join(release, name));
    return file.startsWith(release + path.sep) ? { file, stat: fs.statSync(file) } : null;
  });
}

function scriptNames(release: string): string[] {
  const found = inside(release, 'package.json');
  if (!found?.stat.isFile() || found.stat.size > MAX_PACKAGE_BYTES) return [];
  return quietly([], () => {
    const scripts = (JSON.parse(fs.readFileSync(found.file, 'utf8')) as { scripts?: unknown } | null)?.scripts;
    if (typeof scripts !== 'object' || scripts === null || Array.isArray(scripts)) return [];
    return Object.entries(scripts)
      .filter(([name, value]) => typeof value === 'string' && SCRIPT_RE.test(name))
      .map(([name]) => name)
      .slice(0, MAX_NAMES);
  });
}

/** Suggestions are a help: a file that cannot be read is no reason for an error. */
function quietly<T>(otherwise: T, read: () => T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
}
