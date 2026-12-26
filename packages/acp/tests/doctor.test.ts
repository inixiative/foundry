import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { daemonPlistPath, writeAcpLaunch } from '@inixiative/foundry/client';
import { writeHold } from '../../foundry/src/daemon/boot-record';
import { buildPlist } from '../../foundry/src/daemon/plist';
import { setupHosts, withFoundry } from '../src/setup-hosts';

const cli = resolve(import.meta.dir, '../src/cli.ts');
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const program = async (path: string, script: string) => {
  await Bun.write(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
};

/** A Mac's home folder where setup has run; `launchctl` answers for Foundry's LaunchAgent as `launchd` says. */
async function mac({ launchd = 'exit 0' } = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'foundry-doctor-')));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  await program(
    join(home, 'bin/claude'),
    `case "$1" in --version) echo 9.9.9;; *) echo '{"loggedIn":true,"authMethod":"claude.ai"}';; esac`,
  );
  await program(join(home, 'bin/launchctl'), launchd);
  const bun = join(home, '.bun/bin/bun');
  await program(bun, 'exit 1');
  const [t3] = setupHosts(home, {});
  await Bun.write(t3!.file, JSON.stringify(withFoundry({}, t3!.agents, t3!.entry([bun, cli]))));
  await Bun.write(
    daemonPlistPath(home),
    buildPlist({
      workingDirectory: join(home, '.foundry/home'),
      bunPath: process.execPath,
      logDir: join(home, 'Library/Logs/foundry'),
      port: 4500,
      pathEntries: [],
    }),
  );
  return { home, t3: t3!, log: join(home, 'Library/Logs/foundry/foundry.err.log') };
}

async function doctor(home: string) {
  const {
    BUN_INSTALL: _bun,
    FOUNDRY_ACP_LAUNCH: _launch,
    T3CODE_HOME: _t3,
    PASEO_HOME: _paseo,
    ...env
  } = process.env;
  const child = Bun.spawn([process.execPath, cli, 'doctor'], {
    cwd: home,
    env: { ...env, HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const [said, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const [versions, ...lines] = said.trimEnd().split('\n');
  expect(versions).toMatch(/^ {2}foundry-acp [\d.]+, installed nowhere, bun [\d.]+, macOS [\d.]+$/);
  return { said: lines, code };
}

/** A running daemon that answers a health question like this. */
function daemon(home: string, answer: () => Response) {
  const server = Bun.serve({
    port: 0,
    fetch: ({ url }) => (url.endsWith('/api/health') ? Response.json({ ok: true }) : answer()),
  });
  cleanup.push(() => server.stop(true));
  writeAcpLaunch(join(home, '.foundry/acp-launch.json'), { port: server.port! });
}
const daemonOf = (home: string, projects: unknown[]) =>
  daemon(home, () => Response.json({ ok: true, projects }));

const works = ['✓ Claude Code is signed in', '✓ T3 Code has Foundry'];
const asking = '  Asking the Chorus of each linked folder. This can take a few minutes.';
const running = [...works, '✓ Foundry is running', asking];
const app = {
  label: 'app',
  enabled: true,
  on: true,
  ok: true,
  host: { summary: "app's 3 Wardens are ready." },
};
/** The daemon's own working folder, which its first start adds as a project without Wardens. */
const ownFolder = { label: 'Foundry', enabled: false, on: false, ok: true, reason: 'it is off' };

describe.skipIf(process.platform !== 'darwin')('foundry-acp doctor', () => {
  test('says what works, and why a linked folder has no Wardens', async () => {
    const { home } = await mac();
    daemonOf(home, [ownFolder, app]);
    expect(await doctor(home)).toEqual({
      said: [...running, "✓ app's 3 Wardens are ready."],
      code: 0,
    });
    daemonOf(home, [
      app,
      {
        ...app,
        label: 'site',
        on: false,
        reason: 'Kingdom said no',
        fix: 'Run setup.',
        host: null,
      },
      { ...app, label: 'api', ok: false, host: { summary: 'no', reason: 'no model' } },
    ]);
    expect(await doctor(home)).toEqual({
      said: [
        ...running,
        "✓ app's 3 Wardens are ready.",
        '! site: Kingdom said no. Run setup.',
        '! api: no model',
      ],
      code: 1,
    });
    daemonOf(home, [ownFolder]);
    expect((await doctor(home)).said.at(-1)).toBe(
      '! No folder is linked to a Chorus. Run the setup command Kingdom shows.',
    );
  });

  test('a daemon that answers with an error or with something else is said plainly, its answer never shown', async () => {
    const { home } = await mac();
    for (const answer of [
      () => Response.json({ error: 'User:0193 asked' }, { status: 500 }),
      () => Response.json({ hello: 'world' }),
    ]) {
      daemon(home, answer);
      expect(await doctor(home)).toEqual({
        said: [...running, "! Foundry didn't say how its folders' Choruses are."],
        code: 1,
      });
    }
  });

  test('a Foundry that lost its Kingdom gives the reason it was refused with', async () => {
    const { home } = await mac();
    daemon(home, () =>
      Response.json({ error: "Kingdom (k.example) can't be reached" }, { status: 503 }),
    );
    expect((await doctor(home)).said.at(-1)).toBe("! Kingdom (k.example) can't be reached.");
  });

  test('an editor whose entry no longer starts this Foundry is a problem', async () => {
    const { home, t3 } = await mac();
    daemonOf(home, [app]);
    await Bun.write(
      t3.file,
      JSON.stringify(withFoundry({}, t3.agents, t3.entry(['/nowhere/bun', cli]))),
    );
    const { said, code } = await doctor(home);
    expect(said[1]).toBe(
      "! T3 Code doesn't have Foundry the way setup adds it. Run the setup command Kingdom shows.",
    );
    expect(said.at(-1)).toBe("✓ app's 3 Wardens are ready.");
    expect(code).toBe(1);
  });

  test('a Foundry that cannot start shows the error that ended it and nothing else of its log', async () => {
    const { home, log } = await mac();
    await Bun.write(
      log,
      "error: an older one\nENOENT: no such file or directory, open '/x'\n    path: 'what a person asked'\n\nBun v1.4.4 (macOS arm64)\n",
    );
    expect(await doctor(home)).toEqual({
      said: [
        ...works,
        "! Foundry is installed but isn't answering.",
        "  ENOENT: no such file or directory, open '/x'",
        `  No Foundry configuration at ${home}/.foundry/home/.foundry. Run setup first.`,
      ],
      code: 1,
    });
  });

  test('an error a run went on after is not given as the reason', async () => {
    const { home, log } = await mac();
    await Bun.write(log, 'error: what a run said long ago\nand went on\n');
    expect((await doctor(home)).said).not.toContain('  error: what a run said long ago');
  });

  test('a Foundry that is not started, or stopped on purpose, says so', async () => {
    const { home } = await mac({ launchd: 'exit 113' });
    expect((await doctor(home)).said.at(-1)).toStartWith('! Foundry is installed but not started.');
    writeHold(join(home, '.foundry/home/.foundry'), { reason: 'stopped', since: 0 });
    expect((await doctor(home)).said.at(-1)).toStartWith('! Foundry is installed but stopped.');
  });

  test('a Mac without Foundry or an editor setup knows says what to run', async () => {
    const { home, t3 } = await mac();
    await rm(t3.home, { recursive: true });
    await rm(daemonPlistPath(home));
    expect((await doctor(home)).said).toEqual([
      '✓ Claude Code is signed in',
      `  Your editor starts Foundry with this command: ${home}/.bun/bin/bun ${cli}`,
      "! Foundry isn't installed. Run the setup command Kingdom shows.",
    ]);
  });
});
