// A project's hosted Chorus, chosen from live settings and reached through Kingdom, against a stand-in Signet client.

import { describe, expect, test } from 'bun:test';
import { chorusResourceKind } from '@inixiative/integrations/contracts';
import {
  type ChorusHostState,
  chorusRemotes,
  type HostedProjectTarget,
  projectChorusStatus,
} from '../src/providers/chorus-remotes';

type SignetClient = Awaited<ReturnType<HostedProjectTarget['fetchSignets']>>[number];

/** A Kingdom that relays one project's Chorus; `down` fails every relayed call. */
function kingdom(key = 'k1') {
  const kingdomProjectId = Bun.randomUUIDv7();
  const signetId = Bun.randomUUIDv7();
  const resources = [
    {
      id: Bun.randomUUIDv7(),
      name: 'Chorus',
      kind: chorusResourceKind,
      externalId: kingdomProjectId,
      integrationId: Bun.randomUUIDv7(),
      provider: 'chorus' as const,
    },
  ];
  const seen: Array<{ operation: string; input: unknown }> = [];
  const state = { describes: 0, down: false, status: 'degraded' as 'degraded' | 'closed' };
  const client: SignetClient = {
    signetId,
    describe: async () => {
      state.describes += 1;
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
          { key: 'chorus.projectActivity', name: 'Project activity', resources },
          { key: 'chorus.advise', name: 'Advise', resources },
        ],
      };
    },
    execute: async (request) => {
      seen.push({ operation: request.operation, input: request.input });
      if (state.down) throw Error('ECONNREFUSED');
      return {
        executionId: Bun.randomUUIDv7(),
        result:
          request.operation === 'chorus.projectActivity'
            ? state.status === 'closed'
              ? {
                  projectId: kingdomProjectId,
                  status: 'closed',
                  expectedWardens: 0,
                  heldWardens: 0,
                  wardensDown: [],
                }
              : {
                  projectId: kingdomProjectId,
                  status: 'degraded',
                  expectedWardens: 3,
                  heldWardens: 2,
                  wardensDown: ['security'],
                  rosterRevision: 'r1',
                }
            : { rosterRevision: 'rev-hosted-1', contributions: [], elapsedMs: 12 },
      };
    },
  };
  const target: HostedProjectTarget = {
    key,
    endpoint: `kingdom:${key}.test`,
    kingdomProjectId,
    fetchSignets: async () => [client],
  };
  const activities = () =>
    seen
      .filter((call) => call.operation === 'chorus.projectActivity')
      .map((call) => (call.input as { activity: string }).activity);
  return { target, state, activities, resources, seen };
}

const unlinked = { reason: 'the project is not linked to a Kingdom project' };

describe('chorusRemotes', () => {
  test('a project has a remote only while its settings reach a hosted Chorus, and says why when none serves', async () => {
    const k = kingdom();
    const live = { linked: false };
    const hosts: Array<[string, ChorusHostState]> = [];
    const remotes = chorusRemotes({
      hostedProject: () => (live.linked ? k.target : unlinked),
      onHost: (id, state) => hosts.push([id, state]),
    });
    expect(remotes.remote('p1')).toBeUndefined();
    expect(remotes.remoteOrReason('p1')).toEqual(unlinked);
    await remotes.activate('p1');
    expect(hosts).toEqual([]);
    live.linked = true;
    expect(remotes.remote('p1')).toBe(remotes.remote('p1')!);
    await remotes.activate('p1');
    expect(hosts).toEqual([
      [
        'p1',
        {
          status: 'serving',
          expected: 3,
          held: 2,
          wardensDown: ['security'],
          rosterRevision: 'r1',
          remote: 'kingdom:k1.test',
        },
      ],
    ]);
    expect(Object.keys(remotes.snapshot())).toEqual(['p1']);
    live.linked = false;
    expect(remotes.snapshot()).toEqual({});
  });

  test('a project with several Choruses asks the one it was linked to', async () => {
    const k = kingdom();
    const linked = { ...k.resources[0]!, id: Bun.randomUUIDv7(), name: 'Another Chorus' };
    k.resources.push(linked);
    const asked = async (target: HostedProjectTarget) => {
      await chorusRemotes({ hostedProject: () => target }).activate('p1');
      return (k.seen.at(-1)!.input as { resourceId: string }).resourceId;
    };
    expect(await asked({ ...k.target, chorusId: linked.id })).toBe(linked.id);
    expect(await asked(k.target)).toBe(k.resources[0]!.id);
  });

  test('check reads status without touching, tells onHost only of news, and leaves never-activated or moved projects alone', async () => {
    const first = kingdom('k1'),
      second = kingdom('k2');
    const live = { target: first.target };
    const hosts: ChorusHostState[] = [];
    const remotes = chorusRemotes({
      hostedProject: () => live.target,
      onHost: (_id, state) => hosts.push(state),
    });
    await remotes.check('p1');
    expect(first.activities()).toEqual([]);
    await remotes.activate('p1');
    await remotes.check('p1');
    await remotes.check('p1');
    expect(first.activities()).toEqual(['touch', 'status', 'status']);
    // Same report three times: one onHost.
    expect(hosts).toHaveLength(1);
    // The project now reaches another Chorus: its last state is not this one's, so no ask.
    live.target = second.target;
    await remotes.check('p1');
    expect([...first.activities(), ...second.activities()]).toHaveLength(3);
  });

  test('a Chorus that cannot be reached is a failed host; asking one never activated never adds it to the poll', async () => {
    const k = kingdom();
    k.state.down = true;
    const hosts: ChorusHostState[] = [];
    const remotes = chorusRemotes({
      hostedProject: () => k.target,
      onHost: (_id, state) => hosts.push(state),
    });
    await remotes.check('p1');
    expect(hosts).toEqual([]);
    await remotes.check('p1', true);
    expect(hosts).toEqual([
      expect.objectContaining({ status: 'failed', remote: 'kingdom:k1.test' }),
    ]);
    const before = k.activities().length;
    const stop = remotes.poll(20);
    await Bun.sleep(70);
    stop();
    expect(k.activities()).toHaveLength(before);
  });

  test('a closed status stops background polling until activate runs again', async () => {
    const k = kingdom();
    const hosts: ChorusHostState[] = [];
    const remotes = chorusRemotes({
      hostedProject: () => k.target,
      onHost: (_id, state) => hosts.push(state),
    });
    await remotes.activate('p1');
    k.state.status = 'closed';
    await remotes.check('p1');
    expect(hosts.at(-1)).toMatchObject({ status: 'closed', expected: 0, held: 0 });
    const before = k.activities().length;
    const stop = remotes.poll(20);
    await Bun.sleep(70);
    stop();
    expect(k.activities()).toHaveLength(before);
    k.state.status = 'degraded';
    await remotes.activate('p1');
    await remotes.check('p1');
    expect(k.activities().slice(before)).toEqual(['touch', 'status']);
  });

  test('a stale closed status landing after activate neither overwrites state nor stops polling', async () => {
    const k = kingdom();
    let releaseStaleStatus!: () => void;
    let holdNextStatus = false;
    const baseFetchSignets = k.target.fetchSignets;
    const wrappedTarget: HostedProjectTarget = {
      ...k.target,
      fetchSignets: async () => {
        const [client] = await baseFetchSignets();
        return [
          {
            ...client!,
            execute: async (request) => {
              const activity = (request.input as { activity?: string }).activity;
              if (
                request.operation === 'chorus.projectActivity' &&
                activity === 'status' &&
                holdNextStatus
              ) {
                holdNextStatus = false;
                await new Promise<void>((resolve) => {
                  releaseStaleStatus = resolve;
                });
                k.seen.push({ operation: request.operation, input: request.input });
                return {
                  executionId: Bun.randomUUIDv7(),
                  result: {
                    projectId: k.target.kingdomProjectId,
                    status: 'closed',
                    expectedWardens: 0,
                    heldWardens: 0,
                    wardensDown: [],
                  },
                };
              }
              return client!.execute(request);
            },
          },
        ];
      },
    };
    const remotes = chorusRemotes({ hostedProject: () => wrappedTarget });
    await remotes.activate('p1');
    holdNextStatus = true;
    const staleStatus = remotes.check('p1');
    await Bun.sleep(10);
    await remotes.activate('p1');
    releaseStaleStatus();
    await staleStatus;
    expect(remotes.snapshot().p1?.status).toBe('serving');
    const before = k.activities().length;
    await remotes.check('p1');
    expect(k.activities()).toHaveLength(before + 1);
  });

  test('poll checks every activated project on its interval until stopped', async () => {
    const k = kingdom();
    const remotes = chorusRemotes({ hostedProject: () => k.target });
    await remotes.activate('p1');
    const stop = remotes.poll(20);
    await Bun.sleep(90);
    stop();
    const polled = k.activities().length - 1;
    expect(polled).toBeGreaterThanOrEqual(2);
    await Bun.sleep(60);
    expect(k.activities()).toHaveLength(polled + 1);
  });

  test('grants are described once and cached until Kingdom pushes a new snapshot', async () => {
    const k = kingdom();
    const remotes = chorusRemotes({ hostedProject: () => k.target });
    await remotes.activate('p1');
    expect(
      await remotes
        .remote('p1')!
        .call('chorus.advise', { moment: 'Check auth', deadlineMs: 7_000 }),
    ).toEqual({
      ok: true,
      result: { rosterRevision: 'rev-hosted-1', contributions: [], elapsedMs: 12 },
    });
    expect(k.state.describes).toBe(1);
    remotes.invalidate();
    await remotes.remote('p1')!.call('chorus.advise', { moment: 'After snapshot' });
    expect(k.state.describes).toBe(2);
  });
});

test('a project the Chorus serves is on; one it does not is off with the reason', () => {
  const remote = chorusRemotes({ hostedProject: () => kingdom().target }).remote('p1')!;
  expect(projectChorusStatus(true, { remote })).toEqual({
    on: true,
    enabled: true,
    remote: 'kingdom:k1.test',
  });
  expect(projectChorusStatus(true, unlinked)).toEqual({ on: false, enabled: true, ...unlinked });
});

test('a project that stops being served is no longer asked, polled or shown', async () => {
  const k = kingdom();
  let served = true;
  const remotes = chorusRemotes({ hostedProject: () => (served ? k.target : unlinked) });
  await remotes.activate('p1');
  expect(Object.keys(remotes.snapshot())).toEqual(['p1']);
  served = false;
  await remotes.check('p1');
  await remotes.check('p1', true);
  expect(k.activities()).toEqual(['touch']);
  expect(remotes.snapshot()).toEqual({});
});
