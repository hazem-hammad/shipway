import { execa } from 'execa';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SYSTEM_UNITS, assertDomainName, assertProjectRun, assertReadableUnit, assertSystemUnit, assertUnitName, assertUnitPattern } from './types.js';
import type { ProjectRun, SysOps, UnitAction, UnitHealth, UnitState, UnitStatus } from './types.js';

/**
 * DevSysOps sandboxes every operation under `rootDir` instead of touching
 * the real system: files are written under `rootDir` + dest, and everything
 * else is a recorded no-op. Used in dev mode, and as the test double
 * anywhere else needs a `SysOps`.
 */
export class DevSysOps implements SysOps {
  /** Human-readable record of every call made, in order. */
  readonly calls: string[] = [];

  private crontabContent = '';

  /** Units started here, with when. Nothing really runs. */
  private readonly started = new Map<string, number>();

  constructor(private readonly rootDir: string) {}

  async installFile(dest: string, content: string): Promise<void> {
    const target = path.join(this.rootDir, dest);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    this.calls.push(`installFile ${dest} (${Buffer.byteLength(content, 'utf8')} bytes)`);
  }

  async removeFile(dest: string): Promise<void> {
    const target = path.join(this.rootDir, dest);
    fs.rmSync(target, { force: true });
    this.calls.push(`removeFile ${dest}`);
  }

  async nginxTest(): Promise<{ ok: boolean; output: string }> {
    this.calls.push('nginxTest');
    return { ok: true, output: 'syntax ok (dev)' };
  }

  async reloadNginx(): Promise<void> {
    this.calls.push('reloadNginx');
  }

  // `signal` (interface compliance with `SysOps`) is accepted but not acted on here: every
  // operation below is a synchronous, instant no-op with nothing to actually interrupt. Tests that
  // need a genuinely-abortable or genuinely-failing restart use a small subclass that overrides
  // `unitAction` (see e.g. `pipeline.test.ts`'s fixtures), not this base class.

  async reloadPhpFpm(version: string, signal?: AbortSignal): Promise<void> {
    void signal;
    this.calls.push(`reloadPhpFpm ${version}`);
  }

  async daemonReload(): Promise<void> {
    this.calls.push('daemonReload');
  }

  async unitAction(action: UnitAction, unit: string, signal?: AbortSignal): Promise<void> {
    void signal;
    assertUnitName(unit);
    this.calls.push(`unitAction ${action} ${unit}`);
    if (action === 'start' || action === 'restart') this.started.set(unit, Date.now());
    if (action === 'stop') this.started.delete(unit);
  }

  async unitStatus(unit: string): Promise<UnitStatus> {
    assertUnitName(unit);
    this.calls.push(`unitStatus ${unit}`);
    return 'unknown';
  }

  async unitHealth(unit: string): Promise<UnitHealth | null> {
    assertUnitName(unit);
    return null;
  }

  async unitStates(units: readonly string[]): Promise<Map<string, UnitState> | null> {
    return new Map(
      units.map((unit) => {
        assertReadableUnit(unit);
        const since = this.started.get(unit) ?? null;
        const up = since !== null || (SYSTEM_UNITS as readonly string[]).includes(unit);
        return [
          unit,
          { active: up ? 'active' : 'inactive', sub: up ? 'running' : 'dead', restarts: 0, activeSince: since, inactiveSince: null, memBytes: null, cpuNanos: null },
        ];
      }),
    );
  }

  /** Really runs it, in the release's folder, and closes nothing off: dev mode is one's own machine. */
  async projectRun(run: ProjectRun, opts: { signal: AbortSignal; onOutput: (text: string) => void }): Promise<{ exitCode: number }> {
    assertProjectRun(run);
    this.calls.push(`projectRun ${run.slug} ${run.runtime} ${run.release} ${run.sharedWritable ? 'rw' : 'ro'}`);
    const subprocess = execa('bash', ['-c', run.command], {
      cwd: path.join(run.appDir, run.release),
      cancelSignal: opts.signal,
      all: true,
      buffer: false,
      reject: false,
      stdin: 'ignore',
      killDescendants: true,
      forceKillAfterDelay: 1000,
    });
    subprocess.all.on('data', (chunk: Buffer) => {
      opts.onOutput(chunk.toString('utf8'));
    });
    const { exitCode } = await subprocess;
    return { exitCode: exitCode ?? 143 };
  }

  async systemUnitStatus(unit: string): Promise<UnitStatus> {
    assertSystemUnit(unit);
    this.calls.push(`systemUnitStatus ${unit}`);
    return 'unknown';
  }

  async journalTail(unit: string, lines: number): Promise<string> {
    assertUnitPattern(unit);
    this.calls.push(`journalTail ${unit} ${lines}`);
    return '';
  }

  async syncPgAdminServers(payload: string): Promise<void> {
    this.calls.push(`syncPgAdminServers (${Buffer.byteLength(payload, 'utf8')} bytes)`);
  }

  /** Names of the certificates "issued" here, with their end. */
  readonly certs = new Map<string, number>();

  async issueWildcardCert(domain: string, email: string, cloudflareToken: string): Promise<void> {
    void cloudflareToken;
    assertDomainName(domain);
    this.calls.push(`issueWildcardCert ${domain} ${email}`);
    this.certs.set(domain, Date.now() + 90 * 86_400_000);
  }

  async issueHostCert(host: string, email: string): Promise<void> {
    assertDomainName(host);
    this.calls.push(`issueHostCert ${host} ${email}`);
    this.certs.set(host, Date.now() + 90 * 86_400_000);
  }

  async removeCert(name: string): Promise<void> {
    assertDomainName(name);
    this.calls.push(`removeCert ${name}`);
    this.certs.delete(name);
  }

  async certExpiry(name: string): Promise<number | null> {
    return this.certs.get(name) ?? null;
  }

  async readCrontab(): Promise<string> {
    this.calls.push('readCrontab');
    return this.crontabContent;
  }

  async writeCrontab(content: string): Promise<void> {
    this.crontabContent = content;
    this.calls.push(`writeCrontab (${Buffer.byteLength(content, 'utf8')} bytes)`);
  }
}
