// Retry (FEAT-008): what the chorus did not hear on a turn is shown on the turn and asked again: an
// unanswered call exactly as it was sent, or the degraded Wardens of an answered one, named.

import { afterEach, expect, test } from 'bun:test';
import { ContextLayer, ContextStack, EventStream, Harness } from '@inixiative/foundry-core';
import { chorusRetries } from '../src/agents/chorus-degraded';
import { buildAgents, ThreadFactory } from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import { LocalSessionStore } from '../src/persistence/local-session-store';
import { PhasePersistence } from '../src/persistence/phase-persistence';
import { serializeTrace } from '../src/persistence/trace-record';
import { type FoundryConfig, starterConfig } from '../src/viewer/config';
import { fakeChorus } from './helpers/fake-chorus';

const closes: Array<() => void> = [];
afterEach(() => {
  for (const close of closes.splice(0).reverse()) close();
});
async function until(predicate: () => boolean, label: string, ms = 2000) {
  const end = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > end) throw Error(`deadline: ${label}`);
    await Bun.sleep(2);
  }
}

interface Call {
  tool: string;
  input: Record<string, unknown>;
  output?: string;
}

const CHIME = 'Snapshots are column-only: use pickColumns (fb_7).';

function fixture(opts: { guard?: FoundryConfig['guard']; brief?: string } = {}) {
  const config = starterConfig('controlled', 'controlled');
  if (opts.guard) config.guard = opts.guard;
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
  config.projects = {
    P: {
      id: 'P',
      path: import.meta.dir,
      chorus: { enabled: true },
    } as FoundryConfig['projects'][string],
  };
  const layer = new ContextLayer({ id: 'architecture', segment: 'domain-knowledge' });
  layer.set('Snapshots are column-only: use pickColumns.');
  const stack = new ContextStack([layer]);
  const events = new EventStream();
  const chorus = fakeChorus(['architecture']);
  chorus.speak.architecture = [CHIME];
  let served = true;
  const manager = new ThreadRuntimeManager({
    config,
    log() {},
    warn() {},
    eventStream: events,
    chorusRemote: () => (served ? chorus.remote : undefined),
  });
  const central: string[] = [];
  const factory = new ThreadFactory({
    stack,
    runtime: manager,
    agents: buildAgents(config, stack, {
      provider: {
        id: 'central',
        async complete(messages) {
          central.push(messages.find((m) => m.role === 'user')?.content ?? '');
          return { model: 'central', content: 'COMPLETED' };
        },
      },
    }),
  });
  const store = new LocalSessionStore(':memory:');
  new PhasePersistence(manager, store, events, []);
  const thread = factory.create('per-turn', { projectId: 'P' });
  const runtime = manager.get(thread.id)!;
  closes.push(() => {
    manager.disposeAll();
    store.close();
  });
  const harness = new Harness(thread);
  harness.setDefaultExecutor('worker');
  let tools = 0;
  // The executor's tool calls of a turn, observed on the live dispatch as the native projector emits them.
  let script: Call[] = [];
  thread.middleware.use('test-tool-observations', async (ctx, next) => {
    for (const call of script) {
      tools++;
      void thread.signals.emit({
        id: `sig-tool-${tools}`,
        kind: 'tool_observation',
        source: `thread:${thread.id}`,
        timestamp: Date.now(),
        content: {
          threadId: thread.id,
          dispatchId: ctx.dispatchId,
          agentId: 'worker',
          tool: call.tool,
          callId: `call-${tools}`,
          // The native projector hands bounded JSON, not the object: the guard reads it as the input.
          inputSummary: JSON.stringify(call.input),
          ...(call.output !== undefined ? { outputSummary: call.output } : {}),
          ok: true,
        },
      });
    }
    return next();
  });
  const turn = async (turnId: string, message: string, calls: Call[] = []) => {
    script = calls;
    store.beginTurn(thread, turnId, message);
    const sent = await harness.send({ id: turnId, payload: message });
    store.completeTurn(
      thread,
      turnId,
      String(sent.result.output ?? ''),
      { ...(sent.result.meta ?? {}) },
      serializeTrace(sent.trace),
    );
    return sent;
  };
  const rows = (turnId?: string, nodeId = thread.id) =>
    store
      .phaseHistory(nodeId, turnId ? { turnId } : undefined)
      .filter((r) => r.phase !== 'middleware-reduced');
  return {
    manager,
    thread,
    runtime,
    store,
    chorus,
    /** Kingdom's next snapshot drops the grant: no hosted Chorus serves the project any more. */
    stopServing: () => {
      served = false;
    },
    calls: (operation: string) => chorus.sent.filter((s) => s.operation === operation),
    central,
    turn,
    rows,
  };
}

test('a failed Warden on the message is degraded, shown on the turn, and Retry asks it again, named, for the next turn', async () => {
  const f = fixture();
  f.chorus.speak.architecture = { outcome: 'failed', reason: 'stage error' };
  await f.turn('turn-1', 'Snapshot the audit rows');
  const sealed = f.rows('turn-1').find((r) => r.phase === 'advice')!;
  expect(sealed.record).toMatchObject({
    trigger: 'user-message',
    moment: 'Snapshot the audit rows',
    wholeChorusAnswered: true,
    rosterRevision: 'r1',
    participants: [
      { domain: 'architecture', outcome: { status: 'failed', cause: 'provider-error' } },
    ],
    degraded: [{ domain: 'architecture', kind: 'error', layer: null }],
  });
  expect(sealed.record.unanswered).toBeUndefined();
  // The turn went on without it: nothing it would have said reached the session.
  expect(f.central.at(-1)).not.toContain('chimed in');
  const agent = f.store.messageIndex(f.thread.id).messages.find((m) => m.actor === 'agent')!;
  expect(agent.chorus).toMatchObject({
    open: [sealed.id],
    notices: [{ rowId: sealed.id, trigger: 'user-message', unanswered: [], retriedBy: null }],
  });

  f.chorus.speak.architecture = [CHIME];
  const detail = f.store.turnDetail(f.thread.id, 'turn-1')!;
  const { retries } = chorusRetries({
    turnId: 'turn-1',
    phases: detail.phases,
    nativeHistory: detail.nativeHistory,
  });
  expect(retries).toEqual([
    {
      kind: 'advice',
      of: sealed.id,
      turnId: 'turn-1',
      trigger: 'user-message',
      moment: 'Snapshot the audit rows',
      domains: ['architecture'],
    },
  ]);
  const run = f.runtime.retryChorus(retries)!;
  // A second Retry of the turn while the first runs is refused.
  expect(f.runtime.retryChorus(retries)).toBeNull();
  await run;
  const asked = f.calls('chorus.advise');
  expect(asked).toHaveLength(2);
  expect(asked[1]!.input).toMatchObject({
    moment: 'Snapshot the audit rows',
    domains: ['architecture'],
  });
  const retry = f.rows('turn-1').find((r) => r.phase === 'advice' && r.record.retryOf)!;
  expect(retry.record).toMatchObject({
    trigger: 'user-message',
    retryOf: sealed.id,
    participants: [{ domain: 'architecture', outcome: { status: 'answered', result: 'spoke' } }],
  });
  expect(retry.record.degraded).toBeUndefined();
  const after = f.store.messageIndex(f.thread.id).messages.find((m) => m.actor === 'agent')!;
  expect(after.chorus).toMatchObject({ open: [], notices: [{ retriedBy: retry.id }] });
  // The chime rides with the next turn, like a handoff brief.
  const notes = f.runtime.flowOrchestrator.pendingNotes;
  expect(notes).toHaveLength(1);
  expect(notes[0]!.text).toBe(
    `The architecture Warden chimed in on your earlier message (asked again):\n- ${CHIME}`,
  );
  await f.turn('turn-2', 'Carry on');
  expect(f.central.at(-1)).toContain(
    'The architecture Warden chimed in on your earlier message (asked again):',
  );
});

test('a call that brought nothing back is one entry on the row and one line on the turn; Retry asks it again as it was sent', async () => {
  const f = fixture();
  f.chorus.refuseNext(1, 'chorus_unavailable');
  await f.turn('turn-1', 'Snapshot the audit rows');
  const sealed = f.rows('turn-1').find((r) => r.phase === 'advice')!;
  expect(sealed.record.participants).toEqual([]);
  expect(sealed.record.degraded).toBeUndefined();
  expect(sealed.record.unanswered).toHaveLength(1);
  expect((sealed.record.unanswered as any[])[0]).toMatchObject({
    operation: 'chorus.advise',
    kind: 'not-sent',
    refusal: 'chorus_unavailable',
  });
  const agent = f.store.messageIndex(f.thread.id).messages.find((m) => m.actor === 'agent')!;
  expect(agent.chorus).toMatchObject({
    open: [sealed.id],
    notices: [
      {
        rowId: sealed.id,
        degraded: [],
        unanswered: [{ operation: 'chorus.advise', kind: 'not-sent' }],
      },
    ],
  });
  const detail = f.store.turnDetail(f.thread.id, 'turn-1')!;
  const { retries } = chorusRetries({
    turnId: 'turn-1',
    phases: detail.phases,
    nativeHistory: detail.nativeHistory,
  });
  expect(retries).toHaveLength(1);
  expect(retries[0]).toMatchObject({ kind: 'resend', of: sealed.id, trigger: 'user-message' });
  await f.runtime.retryChorus(retries);
  const asked = f.calls('chorus.advise');
  // The same input, the thread state of then included; this time it answered.
  expect(asked[1]!.input).toEqual(asked[0]!.input);
  const retry = f.rows('turn-1').find((r) => r.phase === 'advice' && r.record.retryOf)!;
  expect(retry.record).toMatchObject({
    retryOf: sealed.id,
    wholeChorusAnswered: true,
    participants: [{ domain: 'architecture', outcome: { status: 'answered', result: 'spoke' } }],
  });
  // Answered as a whole, the next message carries nothing missed.
  await f.turn('turn-2', 'Carry on');
  expect(f.calls('chorus.advise').at(-1)!.input.earlier).toBeUndefined();
});

test('a second Retry of a turn while its first still runs asks nothing, so the Warden the first is reading is read once', async () => {
  const f = fixture();
  f.chorus.roster = ['a', 'b', 'c'];
  // a lags one message behind b and c; then both calls of message three bring nothing back.
  await f.turn('turn-1', 'one');
  f.chorus.speak.a = { outcome: 'not-sent', catchesUp: true };
  await f.turn('turn-2', 'two');
  f.chorus.speak.a = ['Use the lock primitive.'];
  f.chorus.refuseNext(2);
  await f.turn('turn-3', 'three');
  const advice = () => f.rows('turn-3').filter((r) => r.phase === 'advice');
  const plan = () => {
    const detail = f.store.turnDetail(f.thread.id, 'turn-3')!;
    return chorusRetries({
      turnId: 'turn-3',
      phases: detail.phases,
      nativeHistory: detail.nativeHistory,
    }).retries;
  };
  expect(plan()).toHaveLength(2);

  // The first Retry: the whole chorus's call is refused at once, a's own is still being answered.
  let answerA!: () => void;
  const held = new Promise<void>((resolve) => {
    answerA = resolve;
  });
  f.chorus.before = async () => {
    const domains = f.chorus.sent.at(-1)!.input.domains as string[] | undefined;
    if (domains?.includes('a')) await held;
    return undefined;
  };
  f.chorus.refuseNext(1);
  const first = f.runtime.retryChorus(plan())!;
  await until(() => advice().length === 2, "the whole chorus's resend journalled");
  // The journal now reads as a asked again and never read; it is being read.
  const sent = f.calls('chorus.advise').length;
  expect(f.runtime.retryChorus(plan())).toBeNull();
  expect(f.calls('chorus.advise')).toHaveLength(sent);
  answerA();
  await first;

  // Settled, the next Retry asks the whole chorus without reading a again.
  await f.runtime.retryChorus(plan());
  expect(plan()).toEqual([]);
  await f.turn('turn-4', 'four');
  const delivered = f.central.at(-1)!.match(/The a Warden chimed in on your earlier message/g);
  expect(delivered).toHaveLength(1);
});

test('Retry while no hosted Chorus serves the project asks nothing and leaves the notice open', async () => {
  const f = fixture();
  f.chorus.refuseNext(1, 'unknown_project');
  await f.turn('turn-1', 'Snapshot the audit rows');
  const sealed = f.rows('turn-1').find((r) => r.phase === 'advice')!;
  const detail = f.store.turnDetail(f.thread.id, 'turn-1')!;
  const { retries } = chorusRetries({
    turnId: 'turn-1',
    phases: detail.phases,
    nativeHistory: detail.nativeHistory,
  });
  f.stopServing();
  expect(f.runtime.retryChorus(retries)).toBeNull();
  expect(f.calls('chorus.advise')).toHaveLength(1);
  expect(f.rows('turn-1').some((r) => r.record.retryOf)).toBe(false);
  const agent = f.store.messageIndex(f.thread.id).messages.find((m) => m.actor === 'agent')!;
  expect(agent.chorus).toMatchObject({ open: [sealed.id], notices: [{ retriedBy: null }] });
});

test('a guard call that brought nothing back is asked again as sent, and the retry row names the same calls', async () => {
  const f = fixture();
  f.chorus.before = (operation) =>
    operation === 'chorus.guard'
      ? { ok: false, failure: 'unreachable', message: 'CONTROLLED_UNREACHABLE' }
      : undefined;
  await f.turn('turn-1', 'Edit the schema', [
    { tool: 'Edit', input: { file_path: 'schema.prisma', old_string: 'a', new_string: 'b' } },
  ]);
  await until(() => f.rows('turn-1').some((r) => r.phase === 'guard-outcome'), 'guard outcome');
  const outcome = f.rows('turn-1').find((r) => r.phase === 'guard-outcome')!;
  expect(outcome.record.unanswered).toHaveLength(1);
  delete f.chorus.before;
  // The journal holds the turn's calls only once its native history is recorded; a resend without
  // them still asks, and with them its rows name the calls.
  const { retries } = chorusRetries({
    turnId: 'turn-1',
    phases: f.rows('turn-1'),
    nativeHistory: [
      {
        schema: 1,
        nativeOutcome: 'completed',
        kind: 'tool_use',
        callId: 'call-1',
        toolName: 'Edit',
        toolInput: { file_path: 'schema.prisma' },
      },
      {
        schema: 1,
        nativeOutcome: 'completed',
        kind: 'tool_result',
        callId: 'call-1',
        toolOutput: 'ok',
      },
    ],
  });
  expect(retries).toHaveLength(1);
  expect(retries[0]).toMatchObject({
    kind: 'resend',
    trigger: 'agent-action',
    observations: [{ tool: 'Edit', callId: 'call-1' }],
  });
  await f.runtime.retryChorus(retries);
  const guards = f.calls('chorus.guard');
  expect(guards[1]!.input).toEqual(guards[0]!.input);
  const retried = f.rows('turn-1').filter((r) => r.phase === 'guard-outcome')[1]!;
  expect(retried.record).toMatchObject({
    retryOf: outcome.id,
    status: 'reported',
    wardensChecked: ['architecture'],
    activity: { calls: [{ tool: 'Edit', callId: 'call-1' }] },
  });
});

test('a guard that did not conclude is degraded; Retry guards the same calls naming only that Warden', async () => {
  const f = fixture();
  f.chorus.guard.architecture = 'pending';
  await f.turn('turn-1', 'Edit the schema', [
    { tool: 'Edit', input: { file_path: 'schema.prisma', old_string: 'a', new_string: 'b' } },
  ]);
  await until(() => f.rows('turn-1').some((r) => r.phase === 'guard-outcome'), 'guard outcome');
  const outcome = f.rows('turn-1').find((r) => r.phase === 'guard-outcome')!;
  expect(outcome.record).toMatchObject({
    failed: ['architecture'],
    degraded: [{ domain: 'architecture', kind: 'error', layer: null }],
  });
  delete f.chorus.guard.architecture;
  await f.runtime.retryChorus([
    {
      kind: 'guard',
      of: outcome.id,
      turnId: 'turn-1',
      observations: [
        { tool: 'Edit', input: { file_path: 'schema.prisma' }, callId: 'call-1', ok: true },
      ],
      domains: ['architecture'],
    },
  ]);
  expect(f.calls('chorus.guard').at(-1)!.input.domains).toEqual(['architecture']);
  const retried = f.rows('turn-1').filter((r) => r.phase === 'guard-outcome')[1]!;
  expect(retried.record).toMatchObject({
    retryOf: outcome.id,
    correlation: 'retry',
    status: 'reported',
    wardensChecked: ['architecture'],
    failed: [],
  });
  expect(retried.record.degraded).toBeUndefined();
});

test('a dismissed notice is no longer open', async () => {
  const f = fixture();
  f.chorus.speak.architecture = { outcome: 'failed' };
  await f.turn('turn-1', 'Snapshot the audit rows');
  const sealed = f.rows('turn-1').find((r) => r.phase === 'advice')!;
  f.store.appendPhase(f.thread, {
    id: 'phase-dismiss',
    turnId: 'turn-1',
    dispatchId: null,
    phase: 'chorus-dismiss',
    record: { of: [sealed.id] },
  });
  const agent = f.store.messageIndex(f.thread.id).messages.find((m) => m.actor === 'agent')!;
  expect(agent.chorus).toMatchObject({ open: [], notices: [{ rowId: sealed.id }] });
});
