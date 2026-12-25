import { execa } from 'execa';
import { StringDecoder } from 'node:string_decoder';
import { AbortedError } from '../lib/aborted-error.js';
import { assertDomainName, assertProjectRun, assertReadableUnit, assertSystemUnit, assertUnitName, assertUnitPattern } from './types.js';
import type { ProjectRun, SysOps, UnitAction, UnitHealth, UnitState, UnitStatus } from './types.js';

const PHP_VERSION_RE = /^(7\.4|8\.[0-9]+)$/;
const MIN_JOURNAL_LINES = 1;
const MAX_JOURNAL_LINES = 1000;

/** SIGKILL escalation delay if a `signal`-aborted restart's process group doesn't exit promptly
 * after the SIGTERM `cancelSignal` sends — mirrors `deploy/runshell.ts`/`services/git.ts`. */
const CANCEL_FORCE_KILL_DELAY_MS = 5000;

/** What a command that was stopped from outside answers with, as a shell would for SIGTERM. */
const STOPPED_EXIT_CODE = 143;

const OLD_HELPER = "this server's root helper is older than Shipway: install setup/shipway-sysops to /usr/local/bin as root (see DEPLOYMENT.md), then retry";

/** certbot waits 30 s for DNS and may queue behind a renewal. */
const CERT_TIMEOUT_MS = 5 * 60_000;

const UNIT_STATE_PROPERTIES = [
  'ActiveState',
  'SubState',
  'NRestarts',
  'ActiveEnterTimestamp',
  'InactiveEnterTimestamp',
  'MemoryCurrent',
  'CPUUsageNSec',
];

/** What systemd prints for a counter it does not keep: `[not set]`, or the largest 64-bit number. */
const UNSET_COUNTER = '18446744073709551615';

/** The blocks of `systemctl show --timestamp=unix a b c`: one per unit, in the order asked for. */
export function parseUnitStates(units: readonly string[], stdout: string): Map<string, UnitState> | null {
  const blocks = stdout.trim().split(/\n\s*\n/);
  if (blocks.length !== units.length) return null;

  const states = new Map<string, UnitState>();
  for (const [index, unit] of units.entries()) {
    const values = new Map(
      blocks[index]!.split('\n').map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1).trim()] as const;
      }),
    );
    const active = values.get('ActiveState');
    if (!active) return null;
    const counter = (key: string): number | null => {
      const value = values.get(key) ?? '';
      return /^\d+$/.test(value) && value !== UNSET_COUNTER ? Number(value) : null;
    };
    const time = (key: string): number | null => {
      const seconds = Number(/^@(\d+)/.exec(values.get(key) ?? '')?.[1] ?? 0);
      return seconds > 0 ? seconds * 1000 : null;
    };
    states.set(unit, {
      active,
      sub: values.get('SubState') ?? '',
      restarts: counter('NRestarts') ?? 0,
      activeSince: time('ActiveEnterTimestamp'),
      inactiveSince: time('InactiveEnterTimestamp'),
      memBytes: counter('MemoryCurrent'),
      cpuNanos: counter('CPUUsageNSec'),
    });
  }
  return states;
}

/** The lines of certbot's output that say what went wrong, without its boilerplate or the token. */
export function certFailure(output: string, secret?: string): string {
  const clean = secret ? output.split(secret).join('[redacted]') : output;
  if (/unknown verb/i.test(clean)) {
    return OLD_HELPER;
  }
  const lines = clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^(Saving debug log|Ask for help|See the logfile|Some challenges have failed|- - -|Requesting a certificate|usage:|shipway-sysops \S+ <)/.test(line));
  const detail = lines.filter((line) => /^(Detail|Type|Domain|Hint|Error|An unexpected error|.*(error|too many|failed|invalid|refus))/i.test(line));
  return (detail.length > 0 ? detail : lines).join(' ').slice(0, 500) || 'the certificate request failed';
}

/**
 * RealSysOps performs privileged system mutations by shelling out via
 * `sudo`, either to the whitelisted root helper `shipway-sysops` (for file
 * installs) or directly to `systemctl`/`nginx`/`journalctl`/`crontab`
 * (whitelisted by the sudoers file, or not privileged at all).
 *
 * `run` defaults to the real `execa`; tests may inject a stub to verify
 * command assembly without invoking real `sudo`.
 */
export class RealSysOps implements SysOps {
  constructor(private readonly run: typeof execa = execa) {}

  async installFile(dest: string, content: string): Promise<void> {
    await this.run('sudo', ['shipway-sysops', 'install-file', dest], { input: content });
  }

  async removeFile(dest: string): Promise<void> {
    await this.run('sudo', ['shipway-sysops', 'remove-file', dest]);
  }

  async nginxTest(): Promise<{ ok: boolean; output: string }> {
    const result = await this.run('sudo', ['nginx', '-t'], { reject: false });
    return { ok: result.exitCode === 0, output: result.stderr };
  }

  async reloadNginx(): Promise<void> {
    await this.run('sudo', ['systemctl', 'reload', 'nginx']);
  }

  async reloadPhpFpm(version: string, signal?: AbortSignal): Promise<void> {
    if (!PHP_VERSION_RE.test(version)) {
      throw new Error(`Invalid PHP version: ${version}`);
    }
    await this.runCancelable(['systemctl', 'reload', `php${version}-fpm`], signal, `php${version}-fpm reload`);
  }

  async daemonReload(): Promise<void> {
    await this.run('sudo', ['systemctl', 'daemon-reload']);
  }

  async unitAction(action: UnitAction, unit: string, signal?: AbortSignal): Promise<void> {
    assertUnitName(unit);
    await this.runCancelable(['systemctl', action, unit], signal, `systemctl ${action} ${unit}`);
  }

  /**
   * Shared by `unitAction`/`reloadPhpFpm`: `sudo <args>` with no extra options when `signal` is
   * omitted (preserving the exact command shape every other caller — routes, workers, cron — has
   * always gotten, none of which have a signal to pass), or with `cancelSignal`/`killDescendants`/
   * `forceKillAfterDelay` wired up when the deploy pipeline's post-activate restart passes one (see
   * `deploy/pipeline.ts`'s `restartRuntime`/`restartWorkers`). A failure while `signal` is aborted
   * is rethrown as `AbortedError` (attributing it to *this* abort specifically, not a coincidental
   * one) so callers can classify by error type; otherwise the raw error propagates unchanged.
   */
  private async runCancelable(args: string[], signal: AbortSignal | undefined, label: string): Promise<void> {
    if (!signal) {
      await this.run('sudo', args);
      return;
    }
    try {
      await this.run('sudo', args, { cancelSignal: signal, killDescendants: true, forceKillAfterDelay: CANCEL_FORCE_KILL_DELAY_MS });
    } catch (err) {
      throw signal.aborted ? new AbortedError(`${label} canceled`) : err;
    }
  }

  async unitStatus(unit: string): Promise<UnitStatus> {
    assertUnitName(unit);
    return this.queryIsActive(unit);
  }

  async unitHealth(unit: string): Promise<UnitHealth | null> {
    assertUnitName(unit);
    try {
      const { stdout } = await this.run('systemctl', ['show', unit, '--property=ActiveState,NRestarts'], { reject: false });
      const state = /^ActiveState=(.+)$/m.exec(stdout)?.[1]?.trim();
      const restarts = /^NRestarts=(\d+)\s*$/m.exec(stdout)?.[1];
      return state === undefined || restarts === undefined ? null : { failed: state === 'failed', restarts: Number(restarts) };
    } catch {
      return null;
    }
  }

  async unitStates(units: readonly string[]): Promise<Map<string, UnitState> | null> {
    for (const unit of units) assertReadableUnit(unit);
    if (units.length === 0) return new Map();
    try {
      const { stdout } = await this.run(
        'systemctl',
        ['show', '--timestamp=unix', `--property=${UNIT_STATE_PROPERTIES.join(',')}`, ...units],
        { reject: false, timeout: 15_000 },
      );
      return parseUnitStates(units, stdout);
    } catch {
      return null;
    }
  }

  async systemUnitStatus(unit: string): Promise<UnitStatus> {
    assertSystemUnit(unit);
    return this.queryIsActive(unit);
  }

  /** Shared `systemctl is-active <unit>` query behind `unitStatus`/`systemUnitStatus`. No sudo; never throws. */
  private async queryIsActive(unit: string): Promise<UnitStatus> {
    try {
      const result = await this.run('systemctl', ['is-active', unit], { reject: false });
      const status = result.stdout.trim();
      if (status === 'active' || status === 'inactive' || status === 'failed') {
        return status;
      }
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async journalTail(unit: string, lines: number): Promise<string> {
    assertUnitPattern(unit);
    const clamped = Math.min(MAX_JOURNAL_LINES, Math.max(MIN_JOURNAL_LINES, Math.trunc(lines)));
    const result = await this.run('journalctl', ['-u', unit, '-n', String(clamped), '--no-pager']);
    return result.stdout;
  }

  async syncPgAdminServers(payload: string): Promise<void> {
    await this.run('sudo', ['shipway-sysops', 'pgadmin-sync'], { input: payload });
  }

  async issueWildcardCert(domain: string, email: string, cloudflareToken: string): Promise<void> {
    assertDomainName(domain);
    // The token goes on stdin: an argument would be visible to every user on the machine.
    await this.runCert(['cert-wildcard', domain, email], cloudflareToken);
  }

  async issueHostCert(host: string, email: string): Promise<void> {
    assertDomainName(host);
    await this.runCert(['cert-host', host, email]);
  }

  async removeCert(name: string): Promise<void> {
    assertDomainName(name);
    await this.runCert(['cert-remove', name]);
  }

  async certExpiry(name: string): Promise<number | null> {
    assertDomainName(name);
    try {
      const result = await this.run('sudo', ['shipway-sysops', 'cert-expiry', name], { reject: false });
      const end = Date.parse(result.stdout.trim().replace(/^notAfter=/, ''));
      return result.exitCode === 0 && !Number.isNaN(end) ? end : null;
    } catch {
      return null;
    }
  }

  async projectRun(run: ProjectRun, opts: { signal: AbortSignal; onOutput: (text: string) => void }): Promise<{ exitCode: number }> {
    assertProjectRun(run);
    if (opts.signal.aborted) return { exitCode: STOPPED_EXIT_CODE };
    const unit = `shipway-run-${run.slug}-${run.id}`;
    // The command goes on stdin: an argument would be visible to every user on the machine.
    const subprocess = this.run('sudo', ['shipway-sysops', 'project-run', run.slug, run.runtime, run.id, run.release, run.sharedWritable ? 'rw' : 'ro'], {
      input: run.command,
      all: true,
      buffer: false,
      reject: false,
    });
    const decoder = new StringDecoder('utf8');
    let start = '';
    subprocess.all.on('data', (chunk: Buffer) => {
      const text = decoder.write(chunk);
      if (start.length < 500) start += text;
      if (text !== '') opts.onOutput(text);
    });
    // Ending sudo would leave the unit running: systemd owns it, so systemd stops it. Asked again until
    // it is over, for a unit that did not exist yet the first time.
    let again: NodeJS.Timeout | undefined;
    const stop = (): void => {
      void this.run('sudo', ['systemctl', 'stop', `${unit}.service`], { reject: false });
      again ??= setInterval(stop, 2000);
    };
    opts.signal.addEventListener('abort', stop, { once: true });
    try {
      const { exitCode } = await subprocess;
      if (exitCode === 2 && /unknown verb: project-run/.test(start)) throw new Error(OLD_HELPER);
      return { exitCode: exitCode ?? STOPPED_EXIT_CODE };
    } finally {
      opts.signal.removeEventListener('abort', stop);
      clearInterval(again);
    }
  }

  /** Runs a certificate verb and turns a failure into certbot's own explanation. */
  private async runCert(args: string[], input?: string): Promise<void> {
    const result = await this.run('sudo', ['shipway-sysops', ...args], {
      reject: false,
      timeout: CERT_TIMEOUT_MS,
      ...(input === undefined ? {} : { input }),
    });
    if (result.exitCode === 0) return;
    if (result.timedOut) throw new Error('the certificate request took too long');
    throw new Error(certFailure(`${result.stdout}\n${result.stderr}`, input));
  }

  async readCrontab(): Promise<string> {
    const result = await this.run('crontab', ['-l'], { reject: false });
    if (result.exitCode === 0) {
      return result.stdout;
    }
    if (result.stderr.includes('no crontab')) {
      return '';
    }
    throw new Error(`crontab -l failed (exit ${String(result.exitCode)}): ${result.stderr}`);
  }

  async writeCrontab(content: string): Promise<void> {
    await this.run('crontab', ['-'], { input: content });
  }
}
