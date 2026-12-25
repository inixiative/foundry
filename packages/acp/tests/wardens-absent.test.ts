import { afterEach, expect, jest, test } from 'bun:test';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type {
  LiveActivity,
  MessageWardens,
  StreamBufferSnapshot,
} from '@inixiative/foundry/client';
import type { FoundryConfig } from '../../foundry/src/viewer/config';
import { liveWatchFixture } from '../../foundry/tests/helpers/live-watch-fixture';
import { TurnProjection } from '../src/turn';
import { serveDaemon, spawnFoundryAcp, until } from './helpers/acp-host';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

const kingdom = 'https://kingdom.example';
/** Links the fixture's project to a Kingdom project, its Wardens on or off. */
const linked = (enabled: boolean) => (config: FoundryConfig) => {
  config.kingdomIntegrations = [
    {
      url: kingdom,
      owner: `Organization::${Bun.randomUUIDv7()}:`,
      integrationId: Bun.randomUUIDv7(),
      signetId: Bun.randomUUIDv7(),
    },
  ];
  Object.assign(config.projects.P!, {
    chorus: { enabled },
    kingdomProject: { kingdom, projectId: Bun.randomUUIDv7() },
  });
};

/** A thread prompted through foundry-acp; each turn answers "done". */
async function thread(configure?: (config: FoundryConfig) => void) {
  await mkdir(resolve('.foundry/qa'), { recursive: true });
  const dir = await mkdtemp(resolve('.foundry/qa/wardens-absent-'));
  const f = await liveWatchFixture(dir, { ...(configure ? { configure } : {}) });
  cleanup.push(() => f.close());
  const daemon = serveDaemon(f.viewer);
  cleanup.push(() => daemon.stop());
  const host = spawnFoundryAcp(daemon.launchPath);
  cleanup.push(() => host.close());
  await host.agent.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    clientInfo: { name: 'Zed', version: 'dev' },
  });
  const { sessionId } = await host.agent.request('session/new', {
    cwd: join(dir, 'P'),
    mcpServers: [],
  });
  return {
    updates: () => host.updates(sessionId),
    async say(text: string) {
      const before = f.attempts.length;
      const seen = host.updates(sessionId).length;
      const prompt = host.agent.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      await until(
        () => f.attempts[before]?.native.dispatch === 'attempted',
        `turn "${text}" dispatched`,
      );
      f.attempts[before]!.finish(false, 'done');
      await prompt;
      return host.updates(sessionId).slice(seen);
    },
  };
}

const spoken = (updates: SessionUpdate[]) =>
  updates.flatMap((update) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
      ? [update.content.text]
      : [],
  );
const contextItem = (updates: SessionUpdate[]) =>
  updates.find((update) => update.sessionUpdate === 'tool_call_update');

const absent = 'No Wardens in this thread: this viewer is not connected to a running Foundry.';

test('a thread without its Wardens says why before the answer, once, and in every turn’s context item', async () => {
  const t = await thread(linked(true));
  const first = await t.say('first');
  expect(spoken(first)).toEqual([`${absent}\n\n`, 'done']);
  expect(contextItem(first)).toMatchObject({
    title: 'Foundry: no Wardens',
    content: [{ content: { text: absent } }],
  });
  const second = await t.say('second');
  expect(spoken(second)).toEqual(['done']);
  expect(contextItem(second)).toMatchObject({ title: 'Foundry: no Wardens' });
});

test('a project whose Wardens were switched off, or that never had any, is not told about them', async () => {
  const off = await thread(linked(false));
  expect(spoken(await off.say('hello'))).toEqual(['done']);
  const never = await thread();
  expect(spoken(await never.say('hello'))).toEqual(['done']);
});

/** One turn's sealed advice row, as the daemon streams it before the agent speaks. */
function asked(record: Record<string, unknown>) {
  const told: Array<string | undefined> = [];
  const updates: SessionUpdate[] = [];
  const turn = new TurnProjection(
    't',
    'th',
    (update) => updates.push(update),
    undefined,
    undefined,
    (line) => told.push(line),
  );
  turn.flowTurn({
    turnId: 't',
    phases: [{ phase: 'advice', record: { trigger: 'user-message', participants: [], ...record } }],
  });
  return { told, item: contextItem(updates) };
}

test('a message no Warden answered says why; one a Warden answered clears it; one nobody was asked says nothing', () => {
  const unheard = asked({
    unanswered: [{ operation: 'chorus.advise', kind: 'timeout', reason: 'it took too long' }],
  });
  const line = 'The Wardens were not heard: it took too long. The turn went on without them.';
  expect(unheard.told).toEqual([line]);
  expect(unheard.item).toMatchObject({ title: 'Foundry: Wardens not heard' });
  const heard = asked({
    participants: [{ domain: 'security', outcome: { status: 'answered', result: 'silent' } }],
  });
  expect(heard.told).toEqual([undefined]);
  expect(heard.item).not.toHaveProperty('title');
  expect(asked({}).told).toEqual([]);
});

const row = (kind: LiveActivity['kind']) =>
  ({ id: kind, kind, admissionId: '', text: 'x' }) as LiveActivity;

test('a message its Wardens keep waiting says so once; any other one does not', () => {
  jest.useFakeTimers();
  cleanup.push(() => void jest.useRealTimers());
  const advice = { turnId: 't', phases: [{ phase: 'advice', record: { participants: [] } }] };
  const waited = (
    early: (turn: TurnProjection) => void = () => {},
    wardens: MessageWardens | undefined = 'asked',
    status: 'queued' | 'running' = 'running',
  ) => {
    const updates: SessionUpdate[] = [];
    const turn = new TurnProjection('t', 'th', (update) => updates.push(update));
    turn.snapshot({ messageId: 't', status, activity: [] } as unknown as StreamBufferSnapshot);
    turn.accept(wardens);
    early(turn);
    jest.advanceTimersByTime(60_000);
    turn.flowTurn(advice);
    return spoken(updates);
  };
  const line =
    'Waiting for this project’s Wardens. After a quiet spell they can take a minute to start.\n\n';
  expect(waited()).toEqual([line]);
  expect(waited((turn) => turn.activity(row('steer')))).toEqual([line]);
  expect(waited((turn) => turn.flowTurn(advice))).toEqual([]);
  expect(waited((turn) => turn.activity(row('thought')))).toEqual([]);
  expect(
    waited((turn) => {
      turn.cancelRequested = true;
    }),
  ).toEqual([]);
  expect(waited(undefined, 'asked', 'queued')).toEqual([]);
  expect(waited(undefined, { reason: 'switched off' })).toEqual([]);
});

test('a message steered into a turn is not shown as a tool', () => {
  const updates: SessionUpdate[] = [];
  new TurnProjection('t', 'th', (update) => updates.push(update)).activity(row('steer'));
  expect(updates).toEqual([]);
});
