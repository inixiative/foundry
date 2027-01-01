import { afterEach, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import {
  ContextStack,
  Harness,
  type NativeOwner,
  type PromptBlock,
  Thread,
} from '@inixiative/foundry-core';
import { Librarian } from '../src/agents/librarian';
import { buildAgents, ThreadFactory } from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import { TurnCheckIns } from '../src/agents/turn-check-ins';
import { createFoundryMcp } from '../src/mcp/server';
import { type ChorusSettings, starterConfig, validateChorusSettings } from '../src/viewer/config';
import { fakeChorus } from './helpers/fake-chorus';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const note = (pointer: string, heading = 'on work in progress'): PromptBlock => ({
  id: 'test',
  role: 'content',
  segment: 'domain-knowledge',
  source: 'permissions',
  placement: 'after-message',
  text: `The permissions Warden chimed in ${heading}:\n- Look over here: ${pointer}`,
});
const read = { tool: 'Read', input: { file_path: 'inquiry.ts' }, output: 'sensitive file content' };

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(2);
  expect(predicate()).toBe(true);
}

function fixture(settings: ChorusSettings = {}, initial: PromptBlock[] = []) {
  const thread = new Thread('active', new ContextStack([]));
  const librarian = new Librarian({ signals: thread.signals, stack: thread.stack });
  const pending: PromptBlock[] = [];
  const calls: string[][] = [];
  const steered: string[] = [];
  let respond = async () => [note('inquiryPartyRule')];
  const checks = new TurnCheckIns({
    thread,
    turnId: 'turn',
    dispatchId: 'current',
    ask: 'Review inquiry',
    librarian,
    initial,
    settings,
    pending: () => pending,
    defer: (notes) => pending.push(...notes),
    request: async (_, evidence) => {
      calls.push(evidence.activity.observations.map((o) => o.tool));
      return respond();
    },
    warn: (message) => {
      throw Error(message);
    },
  });
  checks.bind({
    push: async (text) => {
      steered.push(text);
      return { outcome: 'steered' };
    },
  });
  cleanups.push(() => {
    checks.close();
    librarian.dispose();
    thread.dispose();
  });
  return {
    checks,
    librarian,
    pending,
    calls,
    steered,
    answer: (fn: typeof respond) => {
      respond = fn;
    },
  };
}

test('tool activity alone asks no Warden; a pull carries the work since the last one, never the check-in itself', async () => {
  const f = fixture();
  f.checks.observe(read);
  f.checks.observe({
    tool: 'mcp__foundry_01a2ced4f9fa713f9c5cabbee8aeff30__foundry_check_in',
    input: {},
  });
  await Bun.sleep(20);
  expect(f.calls).toEqual([]);
  expect(await f.checks.pull('Which rules cover membership?')).toContain('inquiryPartyRule');
  f.checks.observe({ tool: 'Grep', input: { pattern: 'membership' } });
  await f.checks.pull('And for writes?');
  expect(f.calls).toEqual([['Read'], ['Grep']]);
  expect(f.steered).toEqual([]);
});

test('a pull can revisit guidance and consumes only its own snapshot', async () => {
  const f = fixture({}, [note('inquiryPartyRule')]);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.answer(async () => {
    await blocked;
    return [note('inquiryPartyRule')];
  });
  f.checks.observe(read);
  const answer = f.checks.pull('Show that section again');
  f.checks.observe({ tool: 'Grep', input: {} });
  release();
  expect(await answer).toContain('inquiryPartyRule');
  await f.checks.pull('And the rest?');
  expect(f.calls).toEqual([['Read'], ['Grep']]);
  expect(f.steered).toEqual([]);
});

test('a pull can finish while a native steer awaits acknowledgement', async () => {
  const f = fixture();
  let release!: () => void;
  const ack = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sent = false;
  f.checks.bind({
    push: async () => {
      sent = true;
      await ack;
      return { outcome: 'steered' };
    },
  });
  f.checks.deliverArrival([note('inquiryPartyRule')]);
  await until(() => sent);
  f.checks.observe(read);
  f.answer(async () => [note('differentQuestion')]);
  try {
    expect(await f.checks.pull('What about membership?')).toContain('differentQuestion');
    expect(f.calls).toEqual([['Read']]);
  } finally {
    release();
  }
});

test('next-turn and ignored steer defer once, without claiming receipt', async () => {
  for (const delivery of ['next-turn', 'steer'] as const) {
    const f = fixture({ delivery });
    f.checks.bind({ push: async () => ({ outcome: 'ignored', reason: 'unsupported' }) });
    f.checks.deliverArrival([note('inquiryPartyRule')]);
    await until(() => f.pending.length === 1);
    expect(f.librarian.newChimes([note('inquiryPartyRule')], [])).toHaveLength(1);
    f.checks.deliverArrival([note('inquiryPartyRule')]);
    await Bun.sleep(5);
    expect(f.pending).toHaveLength(1);
  }
});

test('an uncertain native write is neither delivered nor requeued', async () => {
  const f = fixture();
  let attempts = 0;
  f.checks.bind({
    push: async () => {
      attempts++;
      return { outcome: 'unknown' };
    },
  });
  f.checks.deliverArrival([note('inquiryPartyRule')]);
  await until(() => attempts === 1);
  await Bun.sleep(5);
  f.checks.deliverArrival([note('inquiryPartyRule')]);
  await Bun.sleep(5);
  expect(attempts).toBe(1);
  expect(f.pending).toEqual([]);
  expect(f.librarian.newChimes([note('inquiryPartyRule')], [])).toHaveLength(1);
});

test('a fresh session keeps the first dispatch only, and the same Warden can point to another section', async () => {
  const f = fixture();
  f.librarian.rememberChimes([note('retired')], 'old');
  f.answer(async () => [note('membership (docs/roles.md#read) — read grants')]);
  await f.checks.pull('Which rules cover membership?');
  f.librarian.clearInjectionLedger('current');
  const other = note('membership (docs/roles.md#write) — write grants');
  expect(
    f.librarian.newChimes(
      [note('retired'), note('membership (docs/roles.md#read) — check again'), other],
      [],
    ),
  ).toEqual([note('retired'), other]);
});

test('the receipt ledger is bounded and local to one context', () => {
  const a = fixture(),
    b = fixture();
  a.librarian.rememberChimes(Array.from({ length: 201 }, (_, n) => note(`section${n}`)));
  const candidates = [note('section0'), note('section200')];
  expect(a.librarian.newChimes(candidates, [])).toEqual([note('section0')]);
  expect(b.librarian.newChimes(candidates, [])).toEqual(candidates);
});

test('no late reply reaches a replacement turn', async () => {
  const f = fixture();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.answer(async () => {
    await blocked;
    return [note('stale')];
  });
  const answer = f.checks.pull('Which rules cover membership?');
  await until(() => f.calls.length === 1);
  f.checks.close();
  release();
  expect(await answer).toBeUndefined();
  expect(f.pending).toEqual([]);
  expect(f.steered).toEqual([]);
});

test('settings reject bad delivery values and the removed timed check-in', () => {
  validateChorusSettings('chorus', { delivery: 'wait' });
  expect(() => validateChorusSettings('chorus', { delivery: 'late' })).toThrow();
  expect(() => validateChorusSettings('chorus', { checkIn: { intervalMs: 0 } })).toThrow();
});

// Real native MCP tool and dispatch, controlled executor and a fake hosted Chorus.
test('a pull is bound to its admission and sends the live evidence to chorus.checkIn', async () => {
  const resolve = createRequire(new URL('../package.json', import.meta.url)).resolve;
  const { Client } = await import(resolve('@modelcontextprotocol/sdk/client/index.js'));
  const { InMemoryTransport } = await import(resolve('@modelcontextprotocol/sdk/inMemory.js'));
  const chorus = fakeChorus(['permissions']);
  chorus.speakOn['chorus.checkIn'] = { permissions: ['Look over here: inquiryPartyRule'] };
  const requests = () =>
    chorus.sent.filter((call) => call.operation === 'chorus.checkIn').map((call) => call.input);
  const remote = chorus.remote;
  const config = starterConfig('controlled', 'controlled');
  config.projects = {
    P: {
      id: 'P',
      name: 'P',
      path: import.meta.dir,
      chorus: { vocabulary: 'A grant is a membership relation.' },
    } as (typeof config.projects)[string],
  };
  config.agents = {
    worker: {
      id: 'worker',
      kind: 'executor',
      provider: 'controlled',
      model: 'controlled',
      prompt: '',
      temperature: 0,
      enabled: true,
    },
  };
  const stack = new ContextStack([]);
  const provider = {
    id: 'controlled',
    async complete() {
      return { content: 'Done', model: 'controlled' };
    },
  };
  const runtime = new ThreadRuntimeManager({
    config,
    chorusRemote: () => remote,
    log() {},
    warn() {},
  });
  cleanups.push(() => runtime.disposeAll());
  const thread = new ThreadFactory({
    stack,
    runtime,
    agents: buildAgents(config, stack, { provider }),
  }).create('owner', { projectId: 'P' });
  const live = runtime.get(thread.id);
  if (!live) throw Error('missing runtime');
  const harness = new Harness(thread);
  harness.setDefaultExecutor('worker');
  let owner: NativeOwner | undefined;
  const { server } = createFoundryMcp({
    thread,
    runtime,
    captureOperation: () => ({
      id: 'operation',
      bridgeId: 'bridge',
      association: owner
        ? { kind: 'registered-admission-window', owner }
        : { kind: 'unassociated' },
    }),
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  cleanups.push(async () => {
    await client.close();
    await server.close();
  });
  const pull = async (toolUseId?: string) =>
    JSON.stringify(
      await client.callTool({
        name: 'foundry_check_in',
        arguments: { moment: 'Where is the membership rule?' },
        ...(toolUseId ? { _meta: { 'claudecode/toolUseId': toolUseId } } : {}),
      }),
    );
  expect(await pull()).toContain('active native turn');
  let reply = '',
    failed = '';
  expect(thread.stack.getLayer('foundry-tools')?.content).toContain(
    'A grant is a membership relation.',
  );
  let stale = '';
  thread.middleware.use('in-flight-test', async (ctx, next) => {
    if (!ctx.dispatchId) throw Error('missing dispatch');
    owner = {
      generation: live.generation,
      threadId: thread.id,
      projectId: 'P',
      dispatchId: ctx.dispatchId,
      messageId: ctx.messageId,
    };
    owner = { ...owner, dispatchId: 'earlier' };
    stale = await pull();
    owner = { ...owner, dispatchId: ctx.dispatchId };
    await thread.signals.emit({
      id: 'observed',
      kind: 'tool_observation',
      source: 'executor',
      timestamp: Date.now(),
      content: { ...read, dispatchId: ctx.dispatchId },
    });
    reply = await pull();
    chorus.refuseNext(1, 'chorus_unavailable');
    failed = await pull();
    return next();
  });
  await harness.send({ id: 'turn', payload: 'Check permissions' });
  expect(stale).toContain('No active Warden');
  expect(reply).toContain('inquiryPartyRule');
  expect(failed).toContain('could not answer');
  expect(await pull()).toContain('No active Warden');
  expect(requests()).toHaveLength(2);
  expect(requests()[0]).toMatchObject({
    sourceThreadId: thread.id,
    earlier: { messages: ['Check permissions'] },
    moment: 'Where is the membership rule?',
    observations: [{ tool: 'Read' }],
  });
  expect(requests()[0]!.domains).toBeUndefined();
  expect(JSON.stringify(requests())).not.toContain('sensitive file content');

  // A background subagent outlives the turn: its check-in is its own, over its own task and work.
  const guidance = await live.briefHandoff({
    callId: 'toolu_spawn',
    toolName: 'Agent',
    toolInput: { description: 'roles', prompt: 'Map the role checks.' },
    turnId: 'turn',
  });
  expect(guidance).toStartWith('Map the role checks.\n\n---\n\n');
  expect(guidance).toContain('# Checking in with the Wardens');
  expect(guidance).toContain('A grant is a membership relation.');
  await thread.signals.emit({
    id: 'spawned',
    kind: 'subagent_spawn',
    source: 'subagent:sub_roles',
    timestamp: Date.now(),
    content: {
      threadId: thread.id,
      childThreadId: 'sub_roles',
      parent: { id: thread.id, meta: thread.meta },
      parentTurnId: 'turn',
      handoffId: 'handoff:sub_roles',
      toolCallId: 'toolu_spawn',
      nativeTaskId: 'agent_roles',
      prompt: guidance,
    },
  });
  const from = { agentId: 'agent_roles', turnId: 'turn' };
  live.noteSubagentCall({ ...from, toolName: 'Grep', toolInput: { pattern: 'hasRole' } });
  live.noteSubagentCall({
    ...from,
    callId: 'toolu_ask',
    toolName: 'mcp__foundry_01a2ced4f9fa713f9c5cabbee8aeff30__foundry_check_in',
    toolInput: { moment: 'Where is the membership rule?' },
  });
  expect(await pull('toolu_unknown')).toContain('No active Warden');
  expect(requests()).toHaveLength(2);
  expect(await pull('toolu_ask')).toContain('inquiryPartyRule');
  expect(requests()[2]).toMatchObject({
    sourceThreadId: thread.id,
    earlier: { messages: ['Map the role checks.'] },
    observations: [{ tool: 'Grep' }],
  });
  expect(requests()[2]!.observations).toHaveLength(1);
});

test('deliverArrival holds chimes until steer binds, steers immediately once bound, and defers if closed first', async () => {
  const thread = new Thread('arrival', new ContextStack([]));
  const librarian = new Librarian({ signals: thread.signals, stack: thread.stack });
  const pending: PromptBlock[] = [];
  const steered: string[] = [];
  const checks = new TurnCheckIns({
    thread,
    turnId: 'turn',
    dispatchId: 'd1',
    ask: 'Edit soft delete',
    librarian,
    initial: [],
    pending: () => pending,
    defer: (notes) => pending.push(...notes),
    request: async () => [],
    warn: (m) => {
      throw Error(m);
    },
  });
  cleanups.push(() => {
    checks.close();
    librarian.dispose();
    thread.dispose();
  });

  // Chime arrives before bind(): held until steer handle binds.
  checks.deliverArrival([note('db.withDeleted', 'at the user message')]);
  expect(steered).toEqual([]);
  expect(pending).toEqual([]);
  checks.bind({
    push: async (text) => {
      steered.push(text);
      return { outcome: 'steered' };
    },
  });
  await until(() => steered.length === 1);
  expect(steered[0]).toContain('db.withDeleted');

  // Closing with an unbound arrival defers it to the next turn.
  const checks2 = new TurnCheckIns({
    thread,
    turnId: 'turn-2',
    dispatchId: 'd2',
    ask: 'Next',
    librarian,
    initial: [],
    pending: () => pending,
    defer: (notes) => pending.push(...notes),
    request: async () => [],
    warn: (m) => {
      throw Error(m);
    },
  });
  checks2.deliverArrival([note('softDeleteScopeExtension', 'at the user message')]);
  checks2.close();
  expect(pending.map((p) => p.text)).toEqual([expect.stringContaining('softDeleteScopeExtension')]);
});

test('slow turn-start chorus.advise does not block execution in steer mode and steers chimes in on arrival', async () => {
  let releaseAdvise!: () => void;
  const adviseBlocked = new Promise<void>((resolve) => {
    releaseAdvise = resolve;
  });
  const base = fakeChorus(['audit-soft-delete']);
  base.speak['audit-soft-delete'] = ['Use db.withDeleted(() => ...) for tombstones.'];
  base.before = async (op) => {
    if (op === 'chorus.advise') await adviseBlocked;
    return undefined;
  };
  const remote = base.remote;

  const config = starterConfig();
  config.projects = {
    P: {
      path: import.meta.dir,
      chorus: { enabled: true },
    } as (typeof config.projects)[string],
  };
  config.agents = {
    worker: {
      id: 'worker',
      kind: 'executor',
      provider: 'controlled',
      model: 'controlled',
      prompt: '',
      temperature: 0,
      enabled: true,
    },
  };
  const stack = new ContextStack([]);
  const steered: string[] = [];
  let releaseTurn!: () => void;
  const turnBlocked = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  let live!: ReturnType<ThreadRuntimeManager['get']>;
  const provider = {
    id: 'controlled',
    async complete() {
      // Unblock chorus.advise AFTER the executor has already started running!
      releaseAdvise();
      await turnBlocked;
      return { content: 'Done', model: 'controlled' };
    },
  };
  const runtime = new ThreadRuntimeManager({
    config,
    chorusRemote: () => remote,
    flow: { inlineAdviceWaitMs: 5 },
    log() {},
    warn() {},
  });
  const journaled: Array<{ phase: string; record: Record<string, unknown> }> = [];
  runtime.setPhaseJournal((_rt, entry) => {
    journaled.push({ phase: entry.phase, record: entry.record });
  });
  cleanups.push(() => runtime.disposeAll());
  const thread = new ThreadFactory({
    stack,
    runtime,
    agents: buildAgents(config, stack, { provider }),
  }).create('owner', { projectId: 'P' });
  live = runtime.get(thread.id);
  if (!live) throw Error('missing runtime');
  thread.middleware.use('bind-steer-test', async (ctx, next) => {
    if (ctx.messageId) {
      live?.checkIns(ctx.messageId)?.bind({
        push: async (text) => {
          steered.push(text);
          return { outcome: 'steered' };
        },
      });
    }
    return next();
  });
  const harness = new Harness(thread);
  harness.setDefaultExecutor('worker');

  const turnPromise = harness.send({ id: 'turn-slow', payload: 'Query deleted rows' });
  await until(() => steered.length === 1);
  expect(steered[0]).toContain('db.withDeleted');
  releaseTurn();
  await turnPromise;
  expect(journaled.some((entry) => entry.phase === 'advice' && entry.record.steered === true)).toBe(
    true,
  );
});
