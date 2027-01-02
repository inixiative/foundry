/**
 * @atlas
 * @kind test
 * @partOf feature:daemon
 */
import './helpers/isolate-archive';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { activeAcpCliPath, supervised } from '../src/client/daemon';
import { buildFoundryDaemonDefinition } from '../src/daemon/install';
import { npmReleaseSource } from '../src/daemon/release-source';
import { DEFAULT_AUTO_UPDATE, readAutoUpdate, readState } from '../src/daemon/release-state';
import {
  recordBoot,
  rejectCandidate,
  releaseDir,
  selectRelease,
  stageUpdate,
} from '../src/daemon/update';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const tempDir = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

describe('readAutoUpdate default (R-2027-01-01-02)', () => {
  test('defaults to apply when settings are absent or autoUpdate is unset, and honors opt-out', async () => {
    expect(DEFAULT_AUTO_UPDATE).toBe('apply');
    const config = await tempDir('foundry-auto-default-');
    expect(await readAutoUpdate(config)).toBe('apply');

    await Bun.write(join(config, 'settings.json'), JSON.stringify({ daemon: {} }));
    expect(await readAutoUpdate(config)).toBe('apply');

    await Bun.write(
      join(config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'off' } }),
    );
    expect(await readAutoUpdate(config)).toBe('off');

    await Bun.write(
      join(config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'check' } }),
    );
    expect(await readAutoUpdate(config)).toBe('check');

    await Bun.write(join(config, 'settings.json'), 'not json');
    expect(await readAutoUpdate(config)).toBe('apply');
  });

  test('prefers unified ~/.inixiative/daemon/config.json when present and fails closed on malformed config', async () => {
    const config = await tempDir('foundry-auto-unified-');
    const daemonHomeDir = await tempDir('foundry-daemon-home-');
    const prevDaemonHome = process.env.INIXIATIVE_DAEMON_HOME;
    process.env.INIXIATIVE_DAEMON_HOME = daemonHomeDir;
    try {
      await Bun.write(
        join(config, 'settings.json'),
        JSON.stringify({ daemon: { autoUpdate: 'apply' } }),
      );
      // Unified config.json overrides .foundry/settings.json when present
      await Bun.write(
        join(daemonHomeDir, 'config.json'),
        JSON.stringify({
          version: 1,
          autoUpdate: 'apply',
          services: { foundry: { autoUpdate: 'off' } },
        }),
      );
      expect(await readAutoUpdate(config)).toBe('off');

      // Malformed config.json fails closed to 'off'
      await Bun.write(join(daemonHomeDir, 'config.json'), '{bad json');
      expect(await readAutoUpdate(config)).toBe('off');
    } finally {
      if (prevDaemonHome === undefined) delete process.env.INIXIATIVE_DAEMON_HOME;
      else process.env.INIXIATIVE_DAEMON_HOME = prevDaemonHome;
    }
  });
});

describe('npmReleaseSource and activeAcpCliPath', () => {
  const makeFixture = async (initialVersion = '0.1.22') => {
    const root = await tempDir('foundry-npm-update-');
    const config = join(root, '.foundry');
    const installedFoundryDir = join(root, 'global', '@inixiative', 'foundry');
    const installedAcpDir = join(root, 'global', '@inixiative', 'foundry-acp');
    await mkdir(join(installedFoundryDir, 'src', 'daemon'), { recursive: true });
    await mkdir(join(installedAcpDir, 'src'), { recursive: true });
    await Bun.write(join(installedFoundryDir, 'src', 'start.ts'), '// installed start\n');
    await Bun.write(join(installedFoundryDir, 'src', 'daemon', 'watch.ts'), '// installed watch\n');
    await Bun.write(join(installedAcpDir, 'src', 'cli.ts'), '// installed acp\n');

    let latest = initialVersion;
    const installedSpecs: string[] = [];
    const buildSource = (installedVersion: string, opts: { offline?: boolean } = {}) =>
      npmReleaseSource({
        installedVersion,
        installedFoundryDir,
        installedAcpDir,
        fetchLatest: async () => {
          if (opts.offline) throw new Error('registry offline');
          return latest;
        },
        installPackage: async (spec, stagingDir) => {
          if (opts.offline) throw new Error('offline install');
          installedSpecs.push(spec);
          const fDir = join(stagingDir, 'node_modules', '@inixiative', 'foundry', 'src');
          const aDir = join(stagingDir, 'node_modules', '@inixiative', 'foundry-acp', 'src');
          await mkdir(join(fDir, 'daemon'), { recursive: true });
          await mkdir(aDir, { recursive: true });
          await Bun.write(join(fDir, 'start.ts'), `// ${spec}\n`);
          await Bun.write(join(fDir, 'daemon', 'watch.ts'), `// ${spec}\n`);
          await Bun.write(join(aDir, 'cli.ts'), `// ${spec}\n`);
        },
      });
    return {
      config,
      source: buildSource(initialVersion),
      buildSource,
      installedFoundryDir,
      installedSpecs,
      setLatest: (v: string) => {
        latest = v;
      },
    };
  };

  test('first boot uses installed fallback without network install, then auto-updates and delegates ACP CLI', async () => {
    const f = await makeFixture('0.1.22');
    const first = await selectRelease(f.source, f.config);
    expect(first).toEqual({ sha: '0.1.22', dir: f.installedFoundryDir, trial: false });
    expect(f.installedSpecs).toEqual([]);
    expect(await activeAcpCliPath(f.config)).toBeUndefined();

    f.setLatest('0.1.23');
    expect(await stageUpdate(f.source, f.config)).toEqual({ action: 'staged', target: '0.1.23' });
    expect(f.installedSpecs).toEqual(['@inixiative/foundry-acp@0.1.23']);

    const trial = await selectRelease(f.source, f.config);
    expect(trial).toEqual({ sha: '0.1.23', dir: releaseDir(f.config, '0.1.23'), trial: true });
    expect(await activeAcpCliPath(f.config)).toBeUndefined();

    await recordBoot(f.config, trial);
    expect(await readState(f.config)).toEqual({ stable: '0.1.23', previous: '0.1.22', failed: [] });
    expect(await activeAcpCliPath(f.config)).toBe(
      join(
        releaseDir(f.config, '0.1.23'),
        'node_modules',
        '@inixiative',
        'foundry-acp',
        'src',
        'cli.ts',
      ),
    );
  });

  test('upgrading global package moves stable forward even with autoUpdate off or offline', async () => {
    const f = await makeFixture('0.1.22');
    await selectRelease(f.source, f.config);
    await Bun.write(
      join(f.config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'off' } }),
    );
    const upgradedOff = f.buildSource('0.1.25', { offline: true });
    expect(await stageUpdate(upgradedOff, f.config)).toEqual({ action: 'none' });
    const booted = await selectRelease(upgradedOff, f.config);
    expect(booted).toEqual({ sha: '0.1.25', dir: f.installedFoundryDir, trial: false });
    expect((await readState(f.config)).stable).toBe('0.1.25');
    expect(f.installedSpecs).toEqual([]);

    // Even after a materialized auto-update (0.1.26), a newer global install (0.1.28) wins.
    await Bun.write(
      join(f.config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'apply' } }),
    );
    f.setLatest('0.1.26');
    const online = f.buildSource('0.1.25');
    await stageUpdate(online, f.config);
    await recordBoot(f.config, await selectRelease(online, f.config));
    expect((await readState(f.config)).stable).toBe('0.1.26');

    const newerGlobal = f.buildSource('0.1.28', { offline: true });
    const reseeded = await selectRelease(newerGlobal, f.config);
    expect(reseeded).toEqual({ sha: '0.1.28', dir: f.installedFoundryDir, trial: false });
    expect((await readState(f.config)).stable).toBe('0.1.28');
  });

  test('rolls back to stable on candidate rejection and skips failed version', async () => {
    const f = await makeFixture('0.1.22');
    await selectRelease(f.source, f.config);
    f.setLatest('0.1.24');
    await stageUpdate(f.source, f.config);
    await selectRelease(f.source, f.config);
    await rejectCandidate(f.config, '0.1.24');

    expect(await readState(f.config)).toEqual({ stable: '0.1.22', failed: ['0.1.24'] });
    expect(existsSync(releaseDir(f.config, '0.1.24'))).toBe(false);
    expect(await stageUpdate(f.source, f.config)).toEqual({
      action: 'skipped',
      target: '0.1.24',
      detail: 'it failed to boot before',
    });
    expect((await selectRelease(f.source, f.config)).sha).toBe('0.1.22');
  });

  test('honors autoUpdate off/check and rejects malformed versions', async () => {
    const f = await makeFixture('0.1.22');
    await selectRelease(f.source, f.config);
    f.setLatest('0.1.25');

    await Bun.write(
      join(f.config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'off' } }),
    );
    expect(await stageUpdate(f.source, f.config)).toEqual({ action: 'none' });

    await Bun.write(
      join(f.config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'check' } }),
    );
    expect(await stageUpdate(f.source, f.config)).toEqual({ action: 'reported', target: '0.1.25' });

    await Bun.write(
      join(f.config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'apply' } }),
    );
    f.setLatest('../evil');
    const bad = await stageUpdate(f.source, f.config);
    expect(bad.action).toBe('failed');
    expect(bad.detail).toContain('invalid npm version');
  });

  test('prunes old npm releases keeping only stable and previous', async () => {
    const f = await makeFixture('0.1.22');
    await selectRelease(f.source, f.config);
    for (const next of ['0.1.23', '0.1.24', '0.1.25']) {
      f.setLatest(next);
      await stageUpdate(f.source, f.config);
      await recordBoot(f.config, await selectRelease(f.source, f.config));
    }
    expect((await readdir(join(f.config, 'releases'))).sort()).toEqual(
      ['0.1.24', '0.1.25', 'state.json'].sort(),
    );
  });

  test('refuses npm downgrades when installed version is ahead of latest and preserves atomic temp files on prune', async () => {
    const f = await makeFixture('0.1.25');
    await Bun.write(
      join(f.config, 'settings.json'),
      JSON.stringify({ daemon: { autoUpdate: 'apply' } }),
    );
    await selectRelease(f.source, f.config);
    f.setLatest('0.1.24');

    const res = await stageUpdate(f.source, f.config);
    expect(res.action).toBe('none');
    expect(res.detail).toContain('0.1.25');
    expect((await readState(f.config)).candidate).toBeUndefined();

    // Concurrent atomic temp files survive prune during a newer update stage.
    const tmpFile = join(f.config, 'releases', 'state.json.12345.abc.tmp');
    await Bun.write(tmpFile, '{}');
    f.setLatest('0.1.26');
    const staged = await stageUpdate(f.source, f.config);
    expect(staged.action).toBe('staged');
    expect(existsSync(tmpFile)).toBe(true);
  });

  test('buildFoundryDaemonDefinition always supplies a runnable installedFallback for checkout and npm installs', () => {
    const repoRoot = resolve(import.meta.dir, '../../..');
    const checkoutDef = buildFoundryDaemonDefinition({
      workingDirectory: repoRoot,
      port: 4500,
      pathEntries: ['/usr/bin'],
    });
    expect(checkoutDef.installedFallback).toEqual({ id: 'local', dir: repoRoot });
    expect(existsSync(join(checkoutDef.installedFallback!.dir, checkoutDef.units[0]!.entry))).toBe(
      true,
    );

    const foundryPkgDir = resolve(import.meta.dir, '..');
    const npmDef = buildFoundryDaemonDefinition({
      workingDirectory: '/tmp/foundry-home',
      program: ['/bun', 'run', join(foundryPkgDir, 'src', 'daemon', 'supervisor.ts')],
      port: 4500,
      pathEntries: ['/usr/bin'],
    });
    expect(npmDef.installedFallback?.dir).toBe(foundryPkgDir);
    expect(existsSync(join(npmDef.installedFallback!.dir, npmDef.units[0]!.entry))).toBe(true);
  });
});

test('foundry-acp CLI delegates to active stable release and forwards stdout and exit code', async () => {
  const config = await tempDir('foundry-acp-delegate-');
  const release = join(config, 'releases', '0.9.9');
  const cliTarget = join(release, 'node_modules', '@inixiative', 'foundry-acp', 'src', 'cli.ts');
  await mkdir(join(release, 'node_modules', '@inixiative', 'foundry-acp', 'src'), {
    recursive: true,
  });
  await Bun.write(join(release, '.release-ready'), '0.9.9');
  await Bun.write(
    join(config, 'releases', 'state.json'),
    JSON.stringify({ stable: '0.9.9', failed: [] }),
  );
  await Bun.write(
    cliTarget,
    'console.log(`delegated:${process.env.FOUNDRY_ACP_DELEGATED}:${process.argv.slice(2).join(",")}`);\nprocess.exit(42);\n',
  );

  const acpCli = resolve(import.meta.dir, '../../acp/src/cli.ts');
  const child = Bun.spawn([process.execPath, acpCli, 'doctor'], {
    env: { ...process.env, FOUNDRY_ACP_CONFIG_DIR: config, FOUNDRY_ACP_DELEGATED: '' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(stdout.trim()).toBe('delegated:1:doctor');
  expect(code).toBe(42);
});

test('supervised recognizes both checkout and packaged supervisor entrypoints', () => {
  expect(
    supervised({
      plistPath: '/p',
      readable: true,
      workingDirectory: '/repo',
      program: ['/bun', 'run', '/repo/scripts/daemon/supervisor.ts'],
    }),
  ).toBe(true);
  expect(
    supervised({
      plistPath: '/p',
      readable: true,
      workingDirectory: '/home/.foundry/home',
      program: ['/bun', 'run', '/global/@inixiative/foundry/src/daemon/supervisor.ts'],
    }),
  ).toBe(true);
  expect(
    supervised({
      plistPath: '/p',
      readable: true,
      workingDirectory: '/home/.foundry/home',
      program: ['/bun', 'run', '/global/@inixiative/foundry/src/start.ts'],
    }),
  ).toBe(false);
});
