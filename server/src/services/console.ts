/**
 * The terminal of a project: an admin sends one command, sees what it prints, and sends the next.
 *
 * It is not a shell that stays open, on purpose. Every project on the server, and Shipway itself, runs
 * as the same user, so a shell of that user could read every other project and Shipway's own secrets.
 * Each command is run by `SysOps.projectRun` instead: closed off with this project's release and shared
 * folder and nothing else, and refused by the server when it cannot be closed off.
 *
 * Whether the person may do this is asked when they open it, before every command, and again every few
 * seconds, so a removed admin or a switched-off setting ends a terminal that is already open.
 */
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../config.js';
import type { ShipwayDb } from '../db/index.js';
import { projects, users } from '../db/schema.js';
import { getSetting } from '../db/settings.js';
import { roleAtLeast } from '../lib/authz.js';
import { canAccessProject } from '../lib/projectaccess.js';
import { inVenv } from '../deploy/python.js';
import { parseEnvContent, withEnv } from '../lib/shellenv.js';
import type { SysOps } from '../sysops/types.js';
import type { ProjectRow } from './addresses.js';
import { getActor, getAuditEnabled, recordAudit } from './audit.js';
import { isHere } from './runtime.js';

export const MAX_COMMAND_LENGTH = 4000;

export interface ConsoleLimits {
  /** Closed after this long with no command running and none sent. */
  idleMs: number;
  /** One command may take this long. */
  commandMs: number;
  /** One command may print this much. */
  outputChars: number;
  /** Terminals open at once, on the whole server. */
  sessions: number;
  /** How often the right to have it open is checked again. */
  recheckMs: number;
}

export const CONSOLE_LIMITS: ConsoleLimits = { idleMs: 10 * 60_000, commandMs: 15 * 60_000, outputChars: 1_000_000, sessions: 5, recheckMs: 10_000 };

/** What the server tells the page. */
export type ConsoleMessage =
  | { type: 'ready' }
  | { type: 'output'; text: string }
  /** `note` says why a command was ended early. */
  | { type: 'exit'; code: number; note?: string }
  | { type: 'error'; error: string }
  | { type: 'closed'; reason: string };

export interface ConsoleDeps {
  db: ShipwayDb;
  cfg: Config;
  sysops: () => SysOps;
  limits: ConsoleLimits;
}

/** The part of a socket a terminal needs. */
export interface ConsoleSocket {
  send: (message: ConsoleMessage) => void;
  close: () => void;
}

export interface ConsoleSession {
  /** One message from the page, as it arrived. */
  receive: (raw: string) => void;
  /** The page is gone. */
  end: () => void;
}

export interface Refusal {
  /** `off` is the one an admin can change from the terminal page. */
  code: 'role' | 'off' | 'audit' | 'no_project' | 'not_here';
  message: string;
}

/** Why this person may not use the terminal of this project now, or `null`. */
export function consoleRefusal(deps: Pick<ConsoleDeps, 'db' | 'cfg'>, userId: number | undefined, projectId: number): string | null {
  return whyRefused(deps, userId, projectId)?.message ?? null;
}

export function whyRefused(deps: Pick<ConsoleDeps, 'db' | 'cfg'>, userId: number | undefined, projectId: number): Refusal | null {
  const user = userId === undefined ? undefined : deps.db.select({ role: users.role }).from(users).where(eq(users.id, userId)).get();
  if (!user || !roleAtLeast(user.role, 'admin') || !canAccessProject(deps.db, userId, projectId)) return { code: 'role', message: 'Only an admin can use the terminal.' };
  if (getSetting<boolean>(deps.db, 'terminal_enabled') !== true) {
    return { code: 'off', message: 'The terminal is off. An admin can turn it on in Settings, under Instance.' };
  }
  if (!getAuditEnabled(deps.db)) return { code: 'audit', message: 'The terminal needs the audit log, and the audit log is off.' };
  const project = deps.db.select().from(projects).where(eq(projects.id, projectId)).get();
  if (!project) return { code: 'no_project', message: 'This project does not exist.' };
  if (!isHere(deps.cfg, project)) return { code: 'not_here', message: 'Nothing has been deployed on this server for this project yet.' };
  return null;
}

function runtimeFor(project: ProjectRow): string {
  if (project.type === 'php') return `php:${project.phpVersion ?? '8.3'}`;
  return project.nodeVersion ? `node:${project.nodeVersion}` : 'none';
}

export class ProjectConsole {
  private readonly open = new Set<(reason: string) => void>();

  constructor(private readonly deps: ConsoleDeps) {}

  start(socket: ConsoleSocket, userId: number, projectId: number): ConsoleSession {
    const { db, limits } = this.deps;
    let closed = false;
    let running: AbortController | null = null;
    let endNote: string | undefined;
    let commands = 0;
    let idle: NodeJS.Timeout | undefined;

    const send = (message: ConsoleMessage): void => {
      if (!closed) socket.send(message);
    };
    const audit = (action: string, meta: Record<string, unknown>): void => {
      const name = db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId)).get()?.name ?? `project ${String(projectId)}`;
      recordAudit(db, { ...getActor(db, userId), action, targetType: 'project', targetName: name, meta });
    };
    const openedAt = Date.now();
    const close = (reason: string): void => {
      if (closed) return;
      send({ type: 'closed', reason });
      closed = true;
      clearTimeout(idle);
      clearInterval(recheck);
      this.open.delete(close);
      running?.abort();
      audit('terminal.close', { reason, commands, seconds: Math.round((Date.now() - openedAt) / 1000) });
      socket.close();
    };
    const waitForCommand = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => { close('Closed because nothing was run for a while.'); }, limits.idleMs);
    };
    const stop = (note: string): void => {
      endNote ??= note;
      running?.abort();
    };
    const recheck = setInterval(() => {
      const refusal = consoleRefusal(this.deps, userId, projectId);
      if (refusal) close(refusal);
    }, limits.recheckMs);

    const run = async (command: string): Promise<void> => {
      const refusal = consoleRefusal(this.deps, userId, projectId);
      const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
      if (refusal || !project) {
        close(refusal ?? 'This project does not exist.');
        return;
      }
      clearTimeout(idle);
      commands += 1;
      endNote = undefined;
      const controller = new AbortController();
      running = controller;
      audit('terminal.run', { command: command.slice(0, 1000) });
      const overtime = setTimeout(() => { stop('Stopped: it took too long.'); }, limits.commandMs);
      let printed = 0;
      let result: ConsoleMessage;
      try {
        const { exitCode } = await this.deps.sysops().projectRun(
          {
            slug: project.slug,
            runtime: runtimeFor(project),
            id: `term${randomBytes(4).toString('hex')}`,
            release: 'current',
            sharedWritable: true,
            command: withEnv(project.type === 'python' ? inVenv(command) : command, this.envOf(project)),
            appDir: path.join(this.deps.cfg.appsDir, project.slug),
          },
          {
            signal: controller.signal,
            onOutput: (text) => {
              if (printed >= limits.outputChars) return;
              const rest = text.slice(0, limits.outputChars - printed);
              printed += rest.length;
              send({ type: 'output', text: rest });
              if (printed >= limits.outputChars) stop('Stopped: it printed too much.');
            },
          },
        );
        result = { type: 'exit', code: exitCode, ...(endNote === undefined ? {} : { note: endNote }) };
      } catch (err) {
        result = { type: 'error', error: err instanceof Error ? err.message : 'The command could not be run.' };
      }
      clearTimeout(overtime);
      running = null;
      if (closed) return;
      send(result);
      waitForCommand();
    };

    if (this.open.size >= limits.sessions) {
      // Not opened, so there is nothing to audit or to clean but the timer.
      clearInterval(recheck);
      send({ type: 'closed', reason: 'Too many terminals are open on this server. Close one and try again.' });
      closed = true;
      socket.close();
      return { receive: () => {}, end: () => {} };
    }
    this.open.add(close);
    audit('terminal.open', {});
    send({ type: 'ready' });
    waitForCommand();

    return {
      receive: (raw) => {
        if (closed) return;
        let message: { type?: unknown; command?: unknown };
        try {
          message = (JSON.parse(raw) ?? {}) as typeof message;
        } catch {
          message = {};
        }
        if (message.type === 'stop') {
          stop('Stopped.');
          return;
        }
        const command = typeof message.command === 'string' ? message.command.trim() : '';
        if (message.type !== 'run' || command === '' || command.includes('\0')) {
          send({ type: 'error', error: 'That is not a command.' });
        } else if (command.length > MAX_COMMAND_LENGTH) {
          send({ type: 'error', error: `A command can be ${String(MAX_COMMAND_LENGTH)} characters at most.` });
        } else if (running) {
          send({ type: 'error', error: 'A command is still running. Stop it first.' });
        } else {
          void run(command);
        }
      },
      end: () => { close('The page was closed.'); },
    };
  }

  /** Ends every terminal, for when Shipway stops. */
  closeAll(): void {
    for (const close of [...this.open]) close('Shipway is restarting.');
  }

  /** The settings the app itself runs with. */
  private envOf(project: ProjectRow): Record<string, string> {
    let env: Record<string, string> = {};
    try {
      env = parseEnvContent(fs.readFileSync(path.join(this.deps.cfg.appsDir, project.slug, 'shared', '.env'), 'utf8'));
    } catch {
      // No settings file: the command runs without one.
    }
    if (project.port !== null) env.PORT = String(project.port);
    env.TERM = 'dumb';
    return env;
  }
}
