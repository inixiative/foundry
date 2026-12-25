import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContextStack,
  EventStream,
  Harness,
  InterventionLog,
  Thread,
} from '@inixiative/foundry-core';
import { $ } from 'bun';
import type { ChorusLinkState } from '../src/providers/chorus-links';
import { hostedChorusProject } from '../src/providers/hosted-chorus-project';
import type { ProjectSettingsConfig } from '../src/viewer/config';
import { startViewer } from '../src/viewer/server';
import { type MockKingdom, mockKingdom, reviewUrlFor } from './helpers/kingdom-installation';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const chorus = { shared: Bun.randomUUIDv7(), personal: Bun.randomUUIDv7() };
const kingdomProject = { shared: Bun.randomUUIDv7(), personal: Bun.randomUUIDv7() };
const organization = Bun.randomUUIDv7();
/** The owner setup asks for: whoever approves, as a member of the organization. */
const asked = `OrganizationUser::${organization}:`;
const approver = `OrganizationUser:${Bun.randomUUIDv7()}:${organization}:`;

const temporary = async (name: string) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), `foundry-${name}-`)));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

/** A Git checkout with one commit, as a friend's project folder. */
async function checkout() {
  const directory = await temporary('checkout');
  const commit = ['-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'one'];
  await $`git init -q ${directory}`;
  await $`git -C ${directory} ${commit} --allow-empty`;
  return directory;
}

async function setUp() {
  const kingdom = mockKingdom({
    choruses: {
      [chorus.shared]: kingdomProject.shared,
      [chorus.personal]: kingdomProject.personal,
    },
  });
  cleanup.push(() => kingdom.stop());
  const configDir = await temporary('chorus-links');
  const viewer = await startViewer({
    port: 0,
    configDir,
    localStore: null,
    harness: new Harness(new Thread('links', new ContextStack())),
    eventStream: new EventStream(),
    interventions: new InterventionLog(),
  });
  cleanup.push(() => viewer.server.stop(true));
  const url = `http://127.0.0.1:${viewer.server.port}/api/kingdom/chorus`;
  const send = (body: Record<string, unknown>) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: kingdom.url, owner: asked, chorusId: chorus.shared, ...body }),
    });
  const link = async (path: string, chorusId = chorus.shared) =>
    (await (await send({ path, chorusId })).json()) as ChorusLinkState;
  const stateOf = (path: string, chorusId = chorus.shared) =>
    fetch(`${url}?${new URLSearchParams({ path, chorusId })}`);
  const newThread = (cwd: string) =>
    fetch(new URL('/api/threads', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cwd }),
    });
  const settled = async (path: string, chorusId = chorus.shared) => {
    for (let tries = 0; tries < 300; tries++) {
      const state = (await (await stateOf(path, chorusId)).json()) as ChorusLinkState;
      if (state.state !== 'review') return state;
      await Bun.sleep(10);
    }
    throw Error('The link never settled');
  };
  const settings = async () =>
    JSON.parse(await readFile(join(configDir, 'settings.json'), 'utf8').catch(() => '{}')) as {
      projects?: Record<string, ProjectSettingsConfig>;
      kingdomIntegrations?: { signetId: string }[];
    };
  /** The project's Chorus as the daemon resolves it for a turn. */
  const served = async (projectId: string) =>
    hostedChorusProject(
      {
        config: (await settings()) as never,
        connections: viewer.kingdom,
        fetchSignets: async () => [],
      },
      projectId,
    );
  return { kingdom, send, link, stateOf, newThread, settled, settings, served };
}

/** Links a folder all the way, and says which project it became. */
async function linked(f: Awaited<ReturnType<typeof setUp>>, kingdom: MockKingdom, path: string) {
  await f.link(path);
  const { signetId } = kingdom.approve(approver);
  const state = await f.settled(path);
  if (state.state !== 'linked') throw Error(JSON.stringify(state));
  return { projectId: state.projectId, signetId };
}

test('an unpaired Foundry asks for that one Chorus, and approval links the folder and turns Wardens on', async () => {
  const f = await setUp(),
    path = await checkout();
  const review = await f.link(path);
  if (review.state !== 'review') throw Error(JSON.stringify(review));
  expect(review.review).toBe(reviewUrlFor(review.reviewCode!));
  expect(f.kingdom.requested()).toMatchObject({
    owner: { ownerModel: 'OrganizationUser', organization },
    resources: [
      {
        resourceModel: 'IntegrationResource',
        integrationResourceId: chorus.shared,
        operations: { full: true },
      },
    ],
  });
  expect((await f.settings()).projects ?? {}).toEqual({});
  // Running setup again while the review is open answers the same review.
  expect(await f.link(path)).toEqual(review);

  f.kingdom.approve(approver);
  const state = await f.settled(path);
  if (state.state !== 'linked') throw Error(JSON.stringify(state));
  const project = (await f.settings()).projects![state.projectId]!;
  expect(project).toMatchObject({
    path,
    chorus: { enabled: true },
    kingdomProject: { projectId: kingdomProject.shared, chorusId: chorus.shared },
  });
  expect(await f.served(state.projectId)).toMatchObject({
    kingdomProjectId: kingdomProject.shared,
  });
});

test('a second worktree and a repeated setup land on the project that exists, with nothing to approve', async () => {
  const f = await setUp(),
    path = await checkout();
  const { projectId } = await linked(f, f.kingdom, path);
  const worktree = join(await temporary('worktree'), 'feature');
  await $`git -C ${path} worktree add -q ${worktree}`;
  expect(await f.link(path)).toEqual({ state: 'linked', projectId });
  expect(await f.link(worktree)).toEqual({ state: 'linked', projectId });
  expect(Object.keys((await f.settings()).projects!)).toEqual([projectId]);
});

test("a second project's Chorus is one more grant on the same Signet; a denied one says so and can be asked again", async () => {
  const f = await setUp(),
    first = await linked(f, f.kingdom, await checkout()),
    path = await checkout();
  expect(await f.link(path, chorus.personal)).toMatchObject({ state: 'review' });
  f.kingdom.answerChange('denied');
  expect(await f.settled(path, chorus.personal)).toEqual({
    state: 'failed',
    error: 'The request was declined in Kingdom.',
  });
  expect(await f.link(path, chorus.personal)).toMatchObject({ state: 'review' });
  f.kingdom.answerChange('approved');
  const state = await f.settled(path, chorus.personal);
  if (state.state !== 'linked') throw Error(JSON.stringify(state));
  const { projects, kingdomIntegrations } = await f.settings();
  expect(projects![state.projectId]).toMatchObject({
    path,
    kingdomProject: { projectId: kingdomProject.personal, chorusId: chorus.personal },
  });
  expect(kingdomIntegrations!.map(({ signetId }) => signetId)).toEqual([first.signetId]);
  // The first project keeps its own Chorus.
  expect(await f.served(first.projectId)).toMatchObject({
    kingdomProjectId: kingdomProject.shared,
  });
});

test('setup run again with another Chorus moves the folder to it, and to nothing else', async () => {
  const f = await setUp(),
    path = await checkout();
  const { projectId } = await linked(f, f.kingdom, path);
  expect(await f.link(path, chorus.personal)).toMatchObject({ state: 'review' });
  // Until a person approves, the folder keeps the Chorus it has.
  expect(await f.served(projectId)).toMatchObject({ chorusId: chorus.shared });
  f.kingdom.answerChange('approved');
  expect(await f.settled(path, chorus.personal)).toEqual({ state: 'linked', projectId });
  expect(Object.keys((await f.settings()).projects!)).toEqual([projectId]);
  expect(await f.served(projectId)).toMatchObject({
    chorusId: chorus.personal,
    kingdomProjectId: kingdomProject.personal,
  });
});

test('an ask that Kingdom itself canceled ends, and can be made again', async () => {
  const f = await setUp();
  await linked(f, f.kingdom, await checkout());
  const path = await checkout();
  await f.link(path, chorus.personal);
  f.kingdom.answerChange('canceled');
  expect(await f.settled(path, chorus.personal)).toMatchObject({ state: 'failed' });
  expect(await f.link(path, chorus.personal)).toMatchObject({ state: 'review' });
});

test('asking for another folder withdraws the open ask', async () => {
  const f = await setUp(),
    { projectId } = await linked(f, f.kingdom, await checkout()),
    path = await checkout();
  await f.link(path, chorus.personal);
  const other = await checkout();
  await f.link(other, chorus.personal);
  expect(f.kingdom.canceled).toHaveLength(1);
  // The first terminal is still asking after its own folder.
  const replaced = await f.stateOf(path, chorus.personal);
  expect(replaced.status).toBe(404);
  expect(await replaced.json()).toEqual({
    error: 'Another setup replaced this one, or Foundry restarted. Run the command again.',
  });
  f.kingdom.answerChange('approved');
  await f.settled(other, chorus.personal);
  const linkedPaths = Object.values((await f.settings()).projects!).map((project) => project.path);
  expect(linkedPaths).toHaveLength(2);
  expect(linkedPaths).not.toContain(path);
  expect(Object.keys((await f.settings()).projects!)).toContain(projectId);
});

test('a Foundry whose Signet was removed in Kingdom is paired again, and its project comes back', async () => {
  const f = await setUp(),
    path = await checkout(),
    { projectId, signetId } = await linked(f, f.kingdom, path);
  f.kingdom.list(signetId, false);
  expect(await f.served(projectId)).toMatchObject({ fix: expect.any(String) });
  const thread = await f.newThread(path);
  expect(thread.status).toBe(503);
  expect(((await thread.json()) as { error: string }).error).toContain(
    'no longer lets this Foundry run. Open the project in Kingdom and run its editor setup command again',
  );
  expect(await f.link(path)).toMatchObject({ state: 'review', reviewCode: expect.any(String) });
  f.kingdom.approve(approver);
  expect(await f.settled(path)).toEqual({ state: 'linked', projectId });
  expect(await f.served(projectId)).toMatchObject({ kingdomProjectId: kingdomProject.shared });
});

test('a Foundry that Kingdom disconnected is paired again, and its project comes back', async () => {
  const f = await setUp(),
    path = await checkout(),
    { projectId } = await linked(f, f.kingdom, path);
  f.kingdom.revokeInstallations();
  while (!('fix' in (await f.served(projectId)))) await Bun.sleep(10);
  expect(await f.served(projectId)).toMatchObject({
    reason: expect.stringContaining('disconnected this Foundry'),
  });
  expect(await f.link(path)).toMatchObject({ state: 'review', reviewCode: expect.any(String) });
  f.kingdom.approve(approver);
  expect(await f.settled(path)).toEqual({ state: 'linked', projectId });
  expect(await f.served(projectId)).toMatchObject({ kingdomProjectId: kingdomProject.shared });
  expect((await f.settings()).kingdomIntegrations).toHaveLength(1);
});

test('a declined pairing says so and links nothing', async () => {
  const f = await setUp(),
    path = await checkout();
  await f.link(path);
  f.kingdom.decline();
  expect(await f.settled(path)).toMatchObject({
    state: 'failed',
    error: expect.stringContaining('declined'),
  });
  expect((await f.settings()).projects ?? {}).toEqual({});
});

test('a folder that is not there, or a Chorus that is not an id, is refused in words', async () => {
  const f = await setUp();
  const missing = await f.send({ path: '/no/such/folder' });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toEqual({ error: 'There is no folder at /no/such/folder' });
  const unnamed = await f.send({ path: await checkout(), chorusId: 'mine' });
  expect(unnamed.status).toBe(400);
  expect(((await unnamed.json()) as { error: string }).error).toStartWith('chorusId: ');
  const insecure = await f.send({ path: await checkout(), url: 'http://kingdom.example' });
  expect(insecure.status).toBe(400);
  expect(await insecure.json()).toEqual({
    error: 'url: Use an HTTPS origin or loopback HTTP origin.',
  });
});

test("a Kingdom that doesn't answer is not called a refusal", async () => {
  const f = await setUp();
  const unreachable = await f.send({ path: await checkout(), url: 'http://127.0.0.1:9' });
  expect(unreachable.status).toBe(400);
  expect(await unreachable.json()).toEqual({
    error:
      'Kingdom did not answer, or refused the request. Check your internet connection and run the command again.',
  });
});
