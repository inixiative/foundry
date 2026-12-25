import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stableBun } from '../src/setup';
import { addToHost, setupHosts, withFoundry } from '../src/setup-hosts';
import { withoutBunxFolders } from '../src/setup-path';

const command = ['/opt/homebrew/bin/bun', '/x/foundry-acp/src/cli.ts'];
const homes: string[] = [];
const { PATH, BUN_INSTALL } = process.env;
afterEach(async () => {
  Object.assign(process.env, { PATH, BUN_INSTALL });
  if (BUN_INSTALL === undefined) delete process.env.BUN_INSTALL;
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function hosts() {
  const home = await mkdtemp(join(tmpdir(), 'foundry-hosts-'));
  homes.push(home);
  const [t3, paseo] = setupHosts(home, {});
  await mkdir(t3!.home, { recursive: true });
  await mkdir(paseo!.home, { recursive: true });
  return { t3: t3!, paseo: paseo! };
}

describe('adding Foundry to an editor', () => {
  test('T3 Code gets a provider that starts foundry-acp, beside what it has, and the old settings are kept', async () => {
    const { t3 } = await hosts();
    const before = { idleCompaction: true, providerInstances: { codex: { driver: 'codex' } } };
    await Bun.write(t3.file, JSON.stringify(before));
    expect(await addToHost(t3, command, true)).toBe(true);
    expect(await Bun.file(t3.file).json()).toEqual({
      idleCompaction: true,
      providerInstances: {
        codex: { driver: 'codex' },
        foundry: {
          driver: 'acpRegistry',
          displayName: 'Foundry',
          enabled: true,
          config: { source: 'local', commandPath: command[0], commandArgs: [command[1]] },
        },
      },
    });
    const copy = (await readdir(t3.home)).find((name) => name.startsWith('settings.json.bak-'))!;
    expect(await Bun.file(join(t3.home, copy)).json()).toEqual(before);
    // A second run finds it there and writes nothing.
    expect(await addToHost(t3, command, false)).toBe(true);
    expect(await readdir(t3.home)).toHaveLength(2);
  });

  test('Paseo starts from no settings at all', async () => {
    const { paseo } = await hosts();
    expect(await addToHost(paseo, command, true)).toBe(true);
    expect(await Bun.file(paseo.file).json()).toEqual({
      agents: { providers: { foundry: { extends: 'acp', label: 'Foundry', command } } },
    });
    // It can come to hold secrets, so only its owner reads it.
    expect((await stat(paseo.file)).mode & 0o777).toBe(0o600);
  });

  test('nothing is written without a yes, or over settings it cannot read', async () => {
    const { t3, paseo } = await hosts();
    expect(await addToHost(paseo, command, false)).toBe(false);
    expect(await Bun.file(paseo.file).exists()).toBe(false);
    await Bun.write(t3.file, '{ "providerInstances": // mine\n {} }');
    await expect(addToHost(t3, command, true)).rejects.toThrow('not valid JSON');
    expect(() => withFoundry({ providerInstances: [] }, ['providerInstances'], {})).toThrow(
      'by hand',
    );
  });
});

test('the bun written into launchd and the editors is not the one bunx keeps in a temporary folder', async () => {
  const home = await mkdtemp(join(tmpdir(), 'foundry-bun-'));
  homes.push(home);
  const [temporary, installed] = [join(home, 'bun-node-501-x'), join(home, 'bin')];
  for (const directory of [temporary, installed]) {
    await mkdir(directory);
    await Bun.write(join(directory, 'bun'), '#!/bin/sh\n');
    await chmod(join(directory, 'bun'), 0o755);
  }
  process.env.BUN_INSTALL = join(home, 'none');
  process.env.PATH = withoutBunxFolders(`${temporary}:${installed}`);
  expect(stableBun()).toBe(join(installed, 'bun'));
});
