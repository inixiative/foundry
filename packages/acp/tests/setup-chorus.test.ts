import { afterEach, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChorusLinkState } from '@inixiative/foundry/client';
import { $ } from 'bun';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const temporary = async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'foundry-setup-')));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

/** Calls one of setup's steps as setup does, in a folder with nobody at the terminal; `open` only notes its address. */
async function step(call: string, cwd: string, { file = 'setup-chorus', claude = 'exit 1' } = {}) {
  const bin = await temporary();
  await Bun.write(join(bin, 'claude'), `#!/bin/sh\n${claude}\n`);
  await chmod(join(bin, 'claude'), 0o755);
  await Bun.write(join(bin, 'open'), `#!/bin/sh\necho "$1" > ${join(bin, 'opened')}\n`);
  await chmod(join(bin, 'open'), 0o755);
  const source = resolve(import.meta.dir, `../src/${file}.ts`);
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import * as setup from ${JSON.stringify(source)};
      try { const result = await setup.${call}; if (result) console.log(result); }
      catch (error) { console.log('stopped: ' + error.message); }`,
    ],
    {
      cwd,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  const said = (await new Response(child.stdout).text()).trim().split('\n');
  const opened = Bun.file(join(bin, 'opened'));
  return { said, opened: (await opened.exists()) ? (await opened.text()).trim() : undefined };
}

test("the project's folder is the current one when its remote matches; any other is never taken without a yes", async () => {
  const folder = await temporary();
  const find = (repositories: string[]) =>
    step(`projectFolder(${JSON.stringify(repositories)})`, folder);
  const stopped = "stopped: Open a terminal in the project's folder and run the command again.";
  expect((await find(['Friend/App'])).said).toEqual([
    `! ${folder} is not a Git checkout.`,
    stopped,
  ]);
  await $`git init -q ${folder}`;
  expect((await find([])).said).toEqual([folder]);
  await $`git -C ${folder} remote add origin git@github.com:friend/app.git`;
  expect((await find(['Friend/App'])).said).toEqual([folder]);
  expect((await find(['friend/other'])).said).toEqual([
    `! ${folder} is a checkout of friend/app, but this project in Kingdom is friend/other.`,
    stopped,
  ]);
});

/** A daemon whose link goes through these states, one an ask. */
function daemon(states: ChorusLinkState[], health: Record<string, unknown> = {}) {
  const asked: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === '/api/chorus-hosts/health')
        return Response.json({ projects: [{ projectId: searchParams.get('project'), ...health }] });
      if (request.method === 'POST') asked.push(await request.json());
      const state = states.shift();
      return state ? Response.json(state) : new Response('Not found', { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  return { endpoint: `http://127.0.0.1:${server.port}`, asked };
}
const review = 'https://kingdom.example/communications/inquiries/1';
const linking = async (states: ChorusLinkState[], health?: Record<string, unknown>) => {
  const folder = await temporary();
  await mkdir(join(folder, 'app'));
  const link = { path: join(folder, 'app'), chorusId: 'c', owner: 'User:::' };
  const { endpoint, asked } = daemon(states, health);
  const ran = await step(
    `linkChorus(${JSON.stringify(endpoint)}, ${JSON.stringify(link)})`,
    folder,
  );
  return { ...ran, asked, link };
};

test('linking opens the review in Kingdom, waits for it, and ends with what the Chorus answered', async () => {
  const { said, opened, asked, link } = await linking(
    [
      { state: 'review', review, reviewCode: 'ABCD-1234' },
      { state: 'review', review, reviewCode: 'ABCD-1234' },
      { state: 'linked', projectId: 'app' },
    ],
    { host: { status: 'serving', summary: 'Its Chorus is serving 3 Wardens' } },
  );
  expect(asked).toEqual([link]);
  expect(opened).toBe(review);
  expect(said).toContain(`  ${review}`);
  expect(said).toContain('  Check that Kingdom shows this code: ABCD-1234');
  expect(said.slice(-2)).toEqual([
    `✓ linked ${link.path} to its Chorus`,
    '✓ Its Chorus is serving 3 Wardens',
  ]);
});

test('a Chorus already granted needs no review, and one with no Wardens yet says so', async () => {
  const { said, opened, link } = await linking([{ state: 'linked', projectId: 'app' }], {
    host: { status: 'unavailable', summary: 'no', reason: 'this project has no Wardens yet' },
  });
  expect(opened).toBeUndefined();
  expect(said).toEqual([
    `✓ linked ${link.path} to its Chorus`,
    '! this project has no Wardens yet',
  ]);
});

test('a declined ask, and a Foundry too old to link, stop with the reason', async () => {
  const declined = await linking([
    { state: 'failed', error: 'The request was declined in Kingdom.' },
  ]);
  expect(declined.said).toEqual(['stopped: The request was declined in Kingdom.']);
  expect((await linking([])).said).toEqual([
    'stopped: The Foundry running here is too old for this. Add --reinstall to the command.',
  ]);
});

test('Claude Code on an API key is refused before anything is installed, as Foundry itself would', async () => {
  const signedIn = (authMethod: string) =>
    step('claudeProblem()', process.cwd(), {
      file: 'setup-claude',
      claude: `case "$1" in --version) echo 9.9.9;; *) echo '{"loggedIn":true,"authMethod":"${authMethod}"}';; esac`,
    });
  expect((await signedIn('claude.ai')).said).toEqual(['']);
  expect((await signedIn('api_key')).said[0]).toStartWith('Foundry runs on a Claude subscription');
});

test("a package's own claude, put first on PATH by bunx, is not taken for this Mac's", async () => {
  const folder = await temporary();
  const bins = join(folder, 'node_modules/.bin');
  await Bun.write(join(bins, 'claude'), '#!/bin/sh\necho 9.9.9\n');
  await chmod(join(bins, 'claude'), 0o755);
  const source = resolve(import.meta.dir, '../src/setup-path.ts');
  const { said } = await step(
    `claudeProblem((process.env.PATH = (await import(${JSON.stringify(source)})).withoutPackageBins(${JSON.stringify(`${bins}:`)} + process.env.PATH)))`,
    folder,
    {
      file: 'setup-claude',
      claude:
        'case "$1" in --version) echo 9.9.9;; *) echo \'{"loggedIn":true,"authMethod":"claude.ai"}\';; esac',
    },
  );
  expect(said).toEqual(['']);
});
