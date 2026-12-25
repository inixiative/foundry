import { afterEach, expect, test } from 'bun:test';
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { daemonPlistPath, writeAcpLaunch } from '@inixiative/foundry/client';
import { buildPlist } from '../../foundry/src/daemon/plist';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

/** A Mac's home folder with Claude Code signed in, T3 Code, and Foundry's LaunchAgent. */
async function mac(t3Settings: unknown) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'foundry-doctor-')));
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  const claude = join(home, 'bin/claude');
  await Bun.write(
    claude,
    `#!/bin/sh\ncase "$1" in --version) echo 9.9.9;; *) echo '{"loggedIn":true,"authMethod":"claude.ai"}';; esac\n`,
  );
  await chmod(claude, 0o755);
  await Bun.write(join(home, '.t3/userdata/settings.json'), JSON.stringify(t3Settings));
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
  return home;
}

async function doctor(home: string) {
  const { FOUNDRY_ACP_LAUNCH: _launch, T3CODE_HOME: _t3, PASEO_HOME: _paseo, ...env } = process.env;
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/cli.ts'), 'doctor'], {
    cwd: home,
    env: { ...env, HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  const [said, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { said: said.trimEnd().split('\n').slice(1), code };
}

const withFoundry = { providerInstances: { foundry: {} } };
const works = ['✓ Claude Code is signed in', '✓ T3 Code has Foundry', '✓ Foundry is running'];

/** A running daemon whose projects' Choruses stand like this. */
function daemon(home: string, projects: unknown[]) {
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true, projects }) });
  cleanup.push(() => server.stop(true));
  writeAcpLaunch(join(home, '.foundry/acp-launch.json'), { port: server.port! });
}

test.skipIf(process.platform !== 'darwin')(
  'the doctor says what works, and why a folder has no Wardens',
  async () => {
    const home = await mac(withFoundry);
    const answering = {
      label: 'app',
      on: true,
      ok: true,
      host: { summary: "app's 3 Wardens are ready" },
    };
    daemon(home, [answering]);
    expect(await doctor(home)).toEqual({
      said: [...works, "✓ app's 3 Wardens are ready"],
      code: 0,
    });
    daemon(home, [
      answering,
      {
        label: 'site',
        on: false,
        ok: true,
        reason: 'Kingdom disconnected this Foundry',
        fix: 'Run setup.',
      },
      {
        label: 'api',
        on: true,
        ok: false,
        host: { reason: 'No model capacity is configured for this project host.' },
      },
    ]);
    expect(await doctor(home)).toEqual({
      said: [
        ...works,
        "✓ app's 3 Wardens are ready",
        '! site: Kingdom disconnected this Foundry. Run setup.',
        '! api: No model capacity is configured for this project host.',
      ],
      code: 1,
    });
    daemon(home, []);
    expect((await doctor(home)).said.at(-1)).toBe(
      '! No folder is linked to a Chorus. Run the command Kingdom shows.',
    );
  },
);

test.skipIf(process.platform !== 'darwin')(
  'a Foundry that cannot start shows its last error and nothing else of its log',
  async () => {
    const home = await mac({});
    await Bun.write(
      join(home, 'Library/Logs/foundry/foundry.err.log'),
      'error: an older one\nerror: Failed to start server. Is port 4500 in use?\n  what a person asked\n',
    );
    const { said, code } = await doctor(home);
    expect(said).toEqual([
      '✓ Claude Code is signed in',
      "! T3 Code doesn't have Foundry.",
      "! Foundry is installed but isn't answering.",
      '  error: Failed to start server. Is port 4500 in use?',
      expect.stringContaining('No Foundry configuration'),
    ]);
    expect(code).toBe(1);
  },
);
