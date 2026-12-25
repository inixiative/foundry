import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';
import { checkoutRepositories } from '../src/git/checkout-repositories';

const root = await mkdtemp(join(tmpdir(), 'checkout-repositories-'));
afterAll(() => rm(root, { recursive: true, force: true }));

test('names every remote of a checkout, however it is written, from any folder in it', async () => {
  const checkout = join(root, 'app');
  await $`git init -q ${checkout}`;
  expect(await checkoutRepositories(checkout)).toEqual([]);
  const remotes = {
    origin: 'git@github.com:Friend/App.git',
    fork: 'https://github.com/other/app',
    alias: 'ssh://git@github-work/team/app.git/',
    same: 'https://github.com/friend/app.git',
  };
  for (const [name, url] of Object.entries(remotes))
    await $`git -C ${checkout} remote add ${name} ${url}`;
  const inner = join(checkout, 'packages', 'web');
  await mkdir(inner, { recursive: true });
  expect(await checkoutRepositories(inner)).toEqual(['friend/app', 'other/app', 'team/app']);
});

test('a folder outside Git, and one that is not there, are no checkout', async () => {
  expect(await checkoutRepositories(root)).toBeUndefined();
  expect(await checkoutRepositories(join(root, 'missing'))).toBeUndefined();
});
