// A project's remote Chorus, chosen from live settings (dev mode or hosted through Kingdom), against stand-in hosts.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chorusResourceKind } from '@inixiative/integrations/contracts';
import { chorusRemotes, type HostedProjectTarget } from '../src/providers/chorus-remotes';
import type { ProjectHostState } from '../src/providers/project-warden-hosts';

const CALL_ID = '00000000-0000-4000-8000-000000000001';
const SPOKE = {
  ok: true,
  result: {
    rosterRevision: 'r1',
    contributions: [
      {
        callId: CALL_ID,
        domain: 'convention',
        outcome: 'spoke',
        snippets: ['Use the repo helper.'],
        layers: [],
        confidence: 0.9,
      },
    ],
    elapsedMs: 5,
  },
};

interface Seen {
  path: string;
  auth: string | null;
  body: unknown;
}

/** A Chorus host stand-in: it knows every project but `gone`. */
let server: ReturnType<typeof Bun.serve>;
let url = '';
const seen: Seen[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { projectId: string; input: { moment?: string } };
      const path = new URL(req.url).pathname;
      seen.push({ path, auth: req.headers.get('authorization'), body });
      if (req.headers.get('authorization') !== 'Bearer devtoken')
        return Response.json({ error: 'unauthorized' }, { status: 401 });
      if (!path.startsWith('/operations/chorus.'))
        return Response.json({ error: 'unknown_operation' }, { status: 404 });
      if (path === '/operations/chorus.projectActivity' && body.projectId === 'gone')
        return Response.json({ ok: false, refusal: 'unknown_project' });
      if (path === '/operations/chorus.projectActivity')
        return Response.json({
          ok: true,
          result: {
            projectId: body.projectId,
            status: 'degraded',
            expectedWardens: 3,
            heldWardens: 2,
            wardensDown: ['security'],
            rosterRevision: 'r1',
          },
        });
      return Response.json(SPOKE);
    },
  });
  url = `http://localhost:${server.port}/`;
});

afterAll(() => server.stop(true));

describe('chorusRemotes', () => {
  test('off without dev or hosted link; dev mode wins over hosted; token read on every call; host state recorded', async () => {
    const setting = { current: undefined as { url: string; tokenKey: string } | undefined };
    const reads: string[] = [];
    const hosts: Array<[string, ProjectHostState]> = [];
    const remotes = chorusRemotes({
      devSetting: () => setting.current,
      readToken: async (name) => {
        reads.push(name);
        return 'devtoken';
      },
      onHost: (id, state) => hosts.push([id, state]),
    });
    expect(remotes.remote('p1')).toBeUndefined();
    setting.current = { url, tokenKey: 'CHORUS_DEV_TOKEN' };
    expect(remotes.remote('p1')).toBe(remotes.remote('p1')!);
    await remotes.activate('p1');
    await remotes.activate('p1');
    expect(reads).toEqual(['CHORUS_DEV_TOKEN', 'CHORUS_DEV_TOKEN']);
    expect(hosts[0]).toEqual([
      'p1',
      {
        status: 'serving',
        expected: 3,
        held: 2,
        failures: 0,
        wardensDown: ['security'],
        resets: {},
        generation: 1,
        remote: url,
      },
    ]);
    expect(Object.keys(remotes.snapshot())).toEqual(['p1']);
    setting.current = undefined;
    expect(remotes.snapshot()).toEqual({});
  });

  test('check reads status without touching, tells onHost only of news, and leaves never-activated or moved projects alone', async () => {
    const setting = {
      current: { url, tokenKey: 'CHORUS_DEV_TOKEN' } as { url: string; tokenKey: string },
    };
    const hosts: Array<[string, ProjectHostState]> = [];
    const remotes = chorusRemotes({
      devSetting: () => setting.current,
      readToken: async () => 'devtoken',
      onHost: (id, state) => hosts.push([id, state]),
    });
    const before = seen.length;
    await remotes.check('p1');
    expect(seen.length).toBe(before);
    await remotes.activate('p1');
    await remotes.check('p1');
    await remotes.check('p1');
    const asked = seen
      .slice(before)
      .map((s) => (s.body as { input: { activity: string } }).input.activity);
    expect(asked).toEqual(['touch', 'status', 'status']);
    // Same report three times: one onHost.
    expect(hosts.length).toBe(1);
    expect(remotes.snapshot().p1?.generation).toBe(1);
    // The project now points at another Chorus: its last state is not this one's, so no ask.
    setting.current = { url: 'http://127.0.0.1:1', tokenKey: 'CHORUS_DEV_TOKEN' };
    await remotes.check('p1');
    expect(seen.length).toBe(before + 3);
  });

  test('a project the remote Chorus does not know is failed; asking one never activated never adds it to the poll', async () => {
    const hosts: ProjectHostState[] = [];
    const remotes = chorusRemotes({
      devSetting: () => ({ url, tokenKey: 'CHORUS_DEV_TOKEN' }),
      readToken: async () => 'devtoken',
      onHost: (_id, state) => hosts.push(state),
    });
    await remotes.check('gone');
    expect(hosts).toEqual([]);
    await remotes.check('gone', true);
    expect(hosts).toEqual([
      expect.objectContaining({
        status: 'failed',
        reason: 'unknown_project',
        failures: 1,
        remote: url,
      }),
    ]);
    const before = seen.length;
    const stop = remotes.poll(20);
    await Bun.sleep(70);
    stop();
    expect(seen.length).toBe(before);
  });

  test('poll checks every activated project on its interval until stopped', async () => {
    const remotes = chorusRemotes({
      devSetting: () => ({ url, tokenKey: 'CHORUS_DEV_TOKEN' }),
      readToken: async () => 'devtoken',
    });
    await remotes.activate('p1');
    const before = seen.length;
    const stop = remotes.poll(20);
    await Bun.sleep(90);
    stop();
    const polled = seen.length - before;
    expect(polled).toBeGreaterThanOrEqual(2);
    await Bun.sleep(60);
    expect(seen.length - before).toBe(polled);
  });

  test('a host that cannot be reached is a failed host state, served by its URL', async () => {
    const closed = Bun.serve({ port: 0, fetch: () => new Response('') });
    const dead = `http://localhost:${closed.port}`;
    closed.stop(true);
    const hosts: ProjectHostState[] = [];
    const remotes = chorusRemotes({
      devSetting: () => ({ url: dead, tokenKey: 'CHORUS_DEV_TOKEN' }),
      readToken: async () => 'devtoken',
      onHost: (_id, state) => hosts.push(state),
    });
    await remotes.activate('p1');
    expect(hosts[0]).toMatchObject({ status: 'failed', failures: 1, remote: dead });
  });

  test('routes hosted projects through Kingdom when dev mode is off and invalidates cached grants', async () => {
    const kingdomProjectId = Bun.randomUUIDv7();
    const chorusIntegrationId = Bun.randomUUIDv7();
    const chorusResourceId = Bun.randomUUIDv7();
    const signetId = Bun.randomUUIDv7();
    let describeCalls = 0;
    const executeTimeouts: number[] = [];

    const fakeHandle: Awaited<ReturnType<HostedProjectTarget['fetchSignets']>>[number] = {
      signetId,
      describe: async () => {
        describeCalls += 1;
        return {
          signetId,
          name: 'Foundry Pair',
          expiresAt: null,
          lifecycle: 'ongoing',
          taskId: null,
          currentRevision: 1,
          remainingRequests: null,
          dropped: [],
          operations: [
            {
              key: 'chorus.projectActivity',
              name: 'Project activity',
              resources: [
                {
                  id: chorusResourceId,
                  name: 'Chorus',
                  kind: chorusResourceKind,
                  externalId: kingdomProjectId,
                  integrationId: chorusIntegrationId,
                  provider: 'chorus',
                },
              ],
            },
            {
              key: 'chorus.advise',
              name: 'Advise',
              resources: [
                {
                  id: chorusResourceId,
                  name: 'Chorus',
                  kind: chorusResourceKind,
                  externalId: kingdomProjectId,
                  integrationId: chorusIntegrationId,
                  provider: 'chorus',
                },
              ],
            },
          ],
        };
      },
      execute: async (request, opts) => {
        if (opts?.timeoutMs !== undefined) executeTimeouts.push(opts.timeoutMs);
        if (request.operation === 'chorus.projectActivity') {
          return {
            executionId: Bun.randomUUIDv7(),
            result: {
              projectId: kingdomProjectId,
              status: 'serving',
              expectedWardens: 2,
              heldWardens: 2,
              wardensDown: [],
            },
          };
        }
        return {
          executionId: Bun.randomUUIDv7(),
          result: { rosterRevision: 'rev-hosted-1', contributions: [], elapsedMs: 12 },
        };
      },
    };

    const hosts: Array<[string, ProjectHostState]> = [];
    const remotes = chorusRemotes({
      devSetting: () => undefined,
      readToken: async () => undefined,
      hostedProject: (localId) =>
        localId === 'my-app'
          ? {
              key: 'k1',
              endpoint: 'kingdom:api.kingdom.test',
              kingdomProjectId,
              fetchSignets: async () => [fakeHandle],
            }
          : undefined,
      onHost: (id, state) => hosts.push([id, state]),
    });

    await remotes.activate('my-app');
    const advise = await remotes.remote('my-app')!.call('chorus.advise', {
      moment: 'Check auth',
      deadlineMs: 7_000,
    });
    expect(advise).toEqual({
      ok: true,
      result: { rosterRevision: 'rev-hosted-1', contributions: [], elapsedMs: 12 },
    });
    // describe() is cached across both calls until invalidate() is called.
    expect(describeCalls).toBe(1);
    // Custom deadlineMs + 5s slack overrides SignetClient's default timeout.
    expect(executeTimeouts[1]).toBe(12_000);
    expect(hosts[0]?.[1]).toMatchObject({
      status: 'serving',
      expected: 2,
      held: 2,
      remote: 'kingdom:api.kingdom.test',
    });

    remotes.invalidate();
    await remotes.remote('my-app')!.call('chorus.advise', { moment: 'After snapshot' });
    expect(describeCalls).toBe(2);
  });
});
