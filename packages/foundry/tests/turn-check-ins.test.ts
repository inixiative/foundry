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
    settings: { checkIn: { intervalMs: 8 }, ...settings },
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

test('automatic checks ignore idle time and tool recursion, deliver a new pointer once, and forget it on compaction', async () => {
  const f = fixture({}, [note('inquiryPartyRule', 'at the user message')]);
  f.checks.observe({ tool: 'foundry_check_in', input: {} });
  await Bun.sleep(17);
  expect(f.calls).toHaveLength(0);
  f.checks.observe(read);
  await until(() => f.calls.length === 1);
  expect(f.steered).toHaveLength(0);
  f.answer(async () => [note('memberRowActions')]);
  f.checks.observe({ tool: 'Grep', input: { pattern: 'membership' } });
  await until(() => f.steered.length === 1);
  expect(f.steered[0]).toContain('memberRowActions');
  f.checks.observe(read);
  await until(() => f.calls.length === 3);
  expect(f.steered).toHaveLength(1);
  f.librarian.clearInjectionLedger();
  f.checks.observe(read);
  await until(() => f.steered.length === 2);
  expect(f.calls).toEqual([['Read'], ['Grep'], ['Read'], ['Read']]);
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
  await Bun.sleep(20);
  expect(f.calls).toEqual([['Read']]);
  release();
  expect(await answer).toContain('inquiryPartyRule');
  await until(() => f.calls.length === 2);
  expect(f.calls[1]).toEqual(['Grep']);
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
  f.checks.observe(read);
  await until(() => sent);
  f.answer(async () => [note('differentQuestion')]);
  try {
    expect(await f.checks.pull('What about membership?')).toContain('differentQuestion');
    expect(f.calls).toEqual([['Read'], []]);
  } finally {
    release();
  }
});

test('next-turn and ignored steer defer once, without claiming receipt', async () => {
  for (const delivery of ['next-turn', 'steer'] as const) {
    const f = fixture({ delivery });
    f.checks.bind({ push: async () => ({ outcome: 'ignored', reason: 'unsupported' }) });
    f.checks.observe(read);
    await until(() => f.pending.length === 1);
    expect(f.librarian.newChimes([note('inquiryPartyRule')], [])).toHaveLength(1);
    f.checks.observe(read);
    await until(() => f.calls.length === 2);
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
  f.checks.observe(read);
  await until(() => f.calls.length === 1);
  f.checks.observe(read);
  await until(() => f.calls.length === 2);
  expect(attempts).toBe(1);
  expect(f.pending).toEqual([]);
  expect(f.librarian.newChimes([note('inquiryPartyRule')], [])).toHaveLength(1);
});

test('a fresh session keeps the first dispatch only, and the same Warden can point to another section', async () => {
  const f = fixture({ checkIn: { intervalMs: 0 } });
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

test('wait mode supplies context at the next supported pre-use gate', async () => {
  const f = fixture({ delivery: 'wait' });
  await f.checks.atCall('Read');
  f.checks.observe(read);
  await Bun.sleep(16);
  expect(f.calls).toEqual([]);
  expect(await f.checks.atCall('Edit')).toContain('inquiryPartyRule');
  expect(f.steered).toEqual([]);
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
  f.checks.observe(read);
  await until(() => f.calls.length === 1);
  f.checks.close();
  release();
  await Bun.sleep(12);
  expect(f.pending).toEqual([]);
  expect(f.steered).toEqual([]);
});

test('settings reject bad delivery values and allow pull-only mode', () => {
  validateChorusSettings('chorus', { delivery: 'wait', checkIn: { intervalMs: 0 } });
  expect(() => validateChorusSettings('chorus', { delivery: 'late' })).toThrow();
  expect(() => validateChorusSettings('chorus', { checkIn: { intervalMs: -1 } })).toThrow();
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
      chorus: { vocabulary: 'A grant is a membership relation.', checkIn: { intervalMs: 0 } },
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
  const pull = async () =>
    JSON.stringify(
      await client.callTool({
        name: 'foundry_check_in',
        arguments: { moment: 'Where is the membership rule?' },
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
});

test('default check-in interval is 0 (R-2026-12-18-06): no automatic timed check-in fires unless opted in', async () => {
  const thread = new Thread('no-timer', new ContextStack([]));
  const librarian = new Librarian({ signals: thread.signals, stack: thread.stack });
  const calls: string[] = [];
  const checks = new TurnCheckIns({
    thread,
    turnId: 'turn',
    dispatchId: 'current',
    ask: 'Inspect routes',
    librarian,
    initial: [],
    pending: () => [],
    defer: () => {},
    request: async (_, _e, caller) => {
      calls.push(caller);
      return [note('routeRule')];
    },
    warn: (m) => {
      throw Error(m);
    },
  });
  cleanups.push(() => {
    checks.close();
    librarian.dispose();
    thread.dispose();
  });
  checks.observe(read);
  await Bun.sleep(25);
  expect(calls).toEqual([]);
  // Explicit pull still works immediately.
  const pulled = await checks.pull('Which route helper?');
  expect(pulled).toContain('routeRule');
  expect(calls).toEqual(['agent']);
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
