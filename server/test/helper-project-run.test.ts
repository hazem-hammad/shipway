/**
 * `shipway-sysops project-run`, with a systemd-run that only prints what it was asked. What systemd does
 * with it can only be seen on a real server; what is asked of it, and what is refused, can be seen here.
 */
import { execaSync } from 'execa';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { tmpDataDir } from './helpers.js';

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../setup/shipway-sysops');
const RELEASE = 'releases/20260101_120000';
let dir: string;
let apps: string;

function run(args: string[], command = 'echo hi') {
  return execaSync('bash', [path.join(dir, 'helper'), 'project-run', ...args], { input: command, reject: false, env: { PATH: `${dir}/bin:${process.env.PATH!}` } });
}

beforeAll(() => {
  dir = fs.realpathSync(tmpDataDir());
  apps = path.join(dir, 'apps');
  const source = fs.readFileSync(HELPER, 'utf8');
  const local = source.replace(/^readonly APPS_DIR=.*$/m, `readonly APPS_DIR=${apps}`);
  expect(local).not.toBe(source);
  fs.writeFileSync(path.join(dir, 'helper'), local);
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'systemd-run'), '#!/bin/bash\nprintf "%s\\n" "$@"\necho "COMMAND<$SHIPWAY_COMMAND>"\n', { mode: 0o755 });
  for (const folder of [`shop/${RELEASE}`, 'shop/shared', `other/${RELEASE}`, 'other/shared']) fs.mkdirSync(path.join(apps, folder), { recursive: true });
  fs.symlinkSync(path.join(apps, 'shop', RELEASE), path.join(apps, 'shop', 'current'));
  fs.symlinkSync(path.join(apps, 'other'), path.join(apps, 'linked'));
  fs.symlinkSync('/etc', path.join(apps, 'other', 'current'));
});

describe('project-run', () => {
  it('opens this project only, and gives up root before the command starts', () => {
    const { stdout, exitCode } = run(['shop', 'node:22', 'a1', 'current', 'rw']);
    expect(exitCode).toBe(0);
    const args = stdout.split('\n');
    expect(args).toContain('--unit=shipway-run-shop-a1');
    expect(args).toContain('TemporaryFileSystem=/var/deploy:ro');
    expect(args.filter((arg) => arg.startsWith('BindPaths=') || arg.startsWith('BindReadOnlyPaths='))).toEqual([`BindPaths=${apps}/shop/${RELEASE}`, `BindPaths=${apps}/shop/shared`]);
    expect(args).toContain('ProtectSystem=strict');
    expect(args.indexOf('/usr/bin/setpriv')).toBeGreaterThan(args.indexOf('/usr/bin/unshare'));
    expect(args).toEqual(expect.arrayContaining(['--reuid=deployer', '--clear-groups', '--no-new-privs', '--bounding-set=-all']));
    expect(stdout).not.toContain('EnvironmentFile');
  });

  it('keeps the command out of the arguments, which every user can see', () => {
    const { stdout } = run(['shop', 'node:22', 'a1', RELEASE, 'ro'], 'echo top-secret');
    const [args, command] = stdout.split('COMMAND<');
    expect(args).not.toContain('top-secret');
    expect(args).toContain(`BindReadOnlyPaths=${apps}/shop/shared`);
    expect(command).toContain('export PATH=/opt/node/22/bin:');
    expect(command).toContain('echo top-secret');
  });

  it('refuses anything that is not a release of the project', () => {
    for (const args of [
      ['../etc', 'none', 'a1', 'current', 'rw'],
      ['shop', 'none; id', 'a1', 'current', 'rw'],
      ['shop', 'none', 'A/1', 'current', 'rw'],
      ['shop', 'none', 'a1', 'releases/../../other', 'rw'],
      ['shop', 'none', 'a1', 'releases/20990101_000000', 'rw'],
      ['shop', 'none', 'a1', 'current', 'rx'],
      ['linked', 'none', 'a1', RELEASE, 'rw'],
      ['other', 'none', 'a1', 'current', 'rw'],
      ['shop', 'none', 'a1', 'current'],
    ]) {
      const { exitCode, stdout } = run(args);
      expect(exitCode, args.join(' ')).toBe(2);
      expect(stdout).not.toContain('--unit');
    }
  });
});
