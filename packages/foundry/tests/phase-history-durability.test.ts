import { afterEach, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextLayer, ContextStack, EventStream, Harness } from '@inixiative/foundry-core';
import { buildAgents, ThreadFactory } from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import { LocalSessionStore, type StoredPhase } from '../src/persistence/local-session-store';
import { PhasePersistence } from '../src/persistence/phase-persistence';
import { serializeTrace } from '../src/persistence/trace-record';
import { starterConfig } from '../src/viewer/config';
import { guardOutcomes, wardenParticipants } from '../src/viewer/ui/inspector-data.js';
import { type FakeChorus, fakeChorus } from './helpers/fake-chorus';

// Pending and late phase durability (Fable, CORE-006 LI). Real runtime, factory, Harness, orchestrator
// and a file-backed SQLite journal; a fake hosted Chorus answers. No model, browser or subprocess.

const closes: Array<() => void> = [];
afterEach(() => {
  for (const close of closes.splice(0).reverse()) close();
});
function gate() {
  let resolve!: () => void;
  const promise = new Promise<undefined>((res) => {
    resolve = () => res(undefined);
  });
  return { promise, resolve };
}
async function until(predicate: () => boolean, label: string, ms = 1500) {
  const end = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() > end) throw Error(`deadline: ${label}`);
    await Bun.sleep(2);
  }
}

function fixture(
  path: string,
  opts: { chorus?: FakeChorus; central?: () => string; journal?: boolean } = {},
) {
  const config = starterConfig('controlled', 'controlled');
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
  const layer = new ContextLayer({ id: 'architecture', segment: 'domain-knowledge' });
  layer.set('DOMAIN_BEFORE: existing readers keep working.');
  const stack = new ContextStack([layer]);
  const events = new EventStream();
  const chorus = opts.chorus ?? fakeChorus(['architecture']);
  chorus.speak.architecture ??= ['Keep legacy readers'];
  chorus.layers.architecture ??= ['architecture'];
  const manager = new ThreadRuntimeManager({
    config,
    log() {},
    warn() {},
    eventStream: events,
    chorusRemote: () => chorus.remote,
  });
  const factory = new ThreadFactory({
    stack,
    runtime: manager,
    agents: buildAgents(config, stack, {
      provider: {
        id: 'central',
        async complete() {
          return {
            model: 'central',
            content: (opts.central ?? (() => 'COMPLETED_CENTRAL_OUTPUT'))(),
          };
        },
      },
    }),
  });
  const store = new LocalSessionStore(path);
  if (opts.journal !== false) new PhasePersistence(manager, store, events, []);
  const thread = factory.create('durability', { projectId: 'P', cwd: tmpdir() });
  const runtime = manager.get(thread.id)!;
  closes.push(() => {
    manager.disposeAll();
  });
  const harness = new Harness(thread);
  harness.setDefaultExecutor('worker');
  let tools = 0;
  const observe = (dispatchId: string | undefined) =>
    thread.signals.emit({
      id: `sig-tool-${++tools}`,
      kind: 'tool_observation',
      source: `thread:${thread.id}`,
      timestamp: Date.now(),
      content: {
        threadId: thread.id,
        dispatchId,
        agentId: 'worker',
        tool: 'Write',
        callId: `call-${tools}`,
        input: { file_path: 'contacts.ts' },
        ok: true,
        output: 'Changed schema',
      },
    });
  // A real tool observation on the live dispatch, not awaited: central work is never delayed by guards.
  thread.middleware.use('test-tool-observation', async (ctx, next) => {
    void observe(ctx.dispatchId);
    return next();
  });
  const turn = async (turnId: string, message: string) => {
    store.beginTurn(thread, turnId, message);
    try {
      const sent = await harness.send({
        id: turnId,
        payload: message,
        timestamp: Date.now(),
      } as never);
      store.completeTurn(
        thread,
        turnId,
        String(sent.result.output ?? ''),
        { ...(sent.result.meta ?? {}) },
        serializeTrace(sent.trace),
      );
      return { ok: true as const, sent };
    } catch (error) {
      store.failTurn(thread, turnId, String((error as Error)?.message ?? error));
      return { ok: false as const, error };
    }
  };
  return { manager, thread, runtime, store, layer, chorus, turn, observe, events };
}

/** The hand-back advice a working turn gets, not awaited: these tests are about the guard's rows. */
function isHandBack(row: StoredPhase): boolean {
  return row.phase === 'advice' && row.record.trigger === 'hand-back';
}

const callRows = (f: ReturnType<typeof fixture>, turnId: string) =>
  f.store
    .phaseHistory(f.thread.id, { turnId })
    .filter((r) => r.phase !== 'middleware-reduced' && !isHandBack(r));

const guardCall = (f: ReturnType<typeof fixture>) =>
  f.chorus.sent.filter((c) => c.operation === 'chorus.guard');

export { fixture as durabilityFixture, isHandBack, until as untilSettled };

test("a held guard's exact request is durable before its answer; the late outcome references it after the turn is journalled", async () => {
  const held = gate();
  const chorus = fakeChorus(['architecture']);
  chorus.before = (operation) => (operation === 'chorus.guard' ? held.promise : undefined);
  const dir = await mkdtemp(join(tmpdir(), 'phase-durability-'));
  const path = join(dir, 'sessions.sqlite');
  const f = fixture(path, { chorus });
  closes.push(() => {
    held.resolve();
    f.store.close();
  });
  expect((await f.turn('turn-1', 'Add preferred names')).ok).toBe(true);
  await until(
    () => callRows(f, 'turn-1').some((r) => r.phase === 'guard-request'),
    'guard request journalled',
  );
  // Journalled while the guard call is still held: advice and the guard request, no outcome.
  const before = callRows(f, 'turn-1');
  expect(before.map((r) => r.phase)).toEqual(['advice', 'guard-request']);
  const request = before[1]!;
  expect(request.dispatchId).toBeTruthy();
  expect(request.record).toMatchObject({
    correlation: 'live-dispatch',
    observation: { tool: 'Write', callId: 'call-1', agentId: 'worker', calls: 1, turnId: 'turn-1' },
    wraps: 'turn:turn-1',
  });
  // One call per moment, recorded exactly as it left.
  expect(guardCall(f)).toHaveLength(1);
  const sent = JSON.parse(
    (request.record.request as { messages: { content: string }[] }).messages[0]!.content,
  );
  expect(sent).toEqual({
    operation: 'chorus.guard',
    projectId: 'P',
    input: guardCall(f)[0]!.input,
  });
  // The completed turn's own meta says the guard is pending; nothing anywhere says all-clear.
  const detail = f.store.turnDetail(f.thread.id, 'turn-1')!;
  const pending = guardOutcomes({ detail })!;
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({
    source: 'journal',
    status: 'pending',
    correlation: 'live-dispatch',
    tool: 'Write',
    callId: 'call-1',
    failed: [],
    findings: null,
    outcomes: [],
    reference: 'unreferenced',
    requestRecord: request.id,
    request: { state: 'recorded', phase: 'guard' },
  });
  const agent = detail.messages.find((m) => m.actor === 'agent')!.meta as {
    phases: { guards: { status: string }[]; journal: unknown };
  };
  expect(agent.phases.guards[0]!.status).toBe('pending');
  expect(agent.phases.journal).toEqual({ advice: 'durable' });
  // Late answer: the outcome row references the original request; the request row is unchanged.
  held.resolve();
  await until(
    () => callRows(f, 'turn-1').some((r) => r.phase === 'guard-outcome'),
    'guard outcome journalled',
  );
  const after = callRows(f, 'turn-1');
  expect(after.map((r) => r.phase)).toEqual(['advice', 'guard-request', 'guard-outcome']);
  expect(after[1]).toEqual(request);
  expect(after[2]!.record).toMatchObject({
    status: 'reported',
    correlation: 'live-dispatch',
    failed: [],
    findings: 0,
    requestRecord: request.id,
    requestJournal: 'durable',
    rosterRevision: 'r1',
    outcomes: [{ domain: 'architecture', outcome: { status: 'answered', result: 'all-clear' } }],
  });
  f.store.close();
  const reopened = new LocalSessionStore(path);
  closes.push(() => reopened.close());
  const settled = guardOutcomes({ detail: reopened.turnDetail(f.thread.id, 'turn-1') })!;
  expect(settled[0]).toMatchObject({
    status: 'reported',
    failed: [],
    findings: 0,
    reference: 'resolved',
    request: { state: 'recorded' },
  });
  expect(settled[0]!.outcomes[0]).toMatchObject({
    domain: 'architecture',
    outcome: { status: 'answered', result: 'all-clear' },
  });
});

test('findings are recorded per Warden; a call that brought nothing back is recorded once, on the call', async () => {
  const chorus = fakeChorus(['architecture']);
  chorus.guard.architecture = ['Add a migration test'];
  const dir = await mkdtemp(join(tmpdir(), 'phase-durability-'));
  const f = fixture(join(dir, 'sessions.sqlite'), { chorus });
  closes.push(() => f.store.close());
  expect((await f.turn('turn-1', 'Add preferred names')).ok).toBe(true);
  await until(() => callRows(f, 'turn-1').some((r) => r.phase === 'guard-outcome'), 'outcome 1');
  const one = guardOutcomes({ detail: f.store.turnDetail(f.thread.id, 'turn-1') })!;
  expect(one[0]).toMatchObject({ status: 'reported', failed: [], findings: 1, unanswered: [] });
  expect(one[0]!.outcomes[0]).toMatchObject({
    domain: 'architecture',
    outcome: { status: 'answered', result: 'findings' },
    findings: 1,
  });
  chorus.before = (operation) =>
    operation === 'chorus.guard'
      ? { ok: false, failure: 'unreachable', message: 'CONTROLLED_UNREACHABLE' }
      : undefined;
  expect((await f.turn('turn-2', 'Rename column')).ok).toBe(true);
  await until(() => callRows(f, 'turn-2').some((r) => r.phase === 'guard-outcome'), 'outcome 2');
  const two = guardOutcomes({ detail: f.store.turnDetail(f.thread.id, 'turn-2') })!;
  expect(two[0]).toMatchObject({
    status: 'reported',
    failed: [],
    findings: 0,
    outcomes: [],
    reference: 'resolved',
  });
  expect(two[0]!.unanswered).toEqual([
    { kind: 'not-sent', reason: expect.stringContaining('CONTROLLED_UNREACHABLE') },
  ]);
});

test('a failed central turn retains the sealed advice with each Warden and the call it came from; the inspector reads it without an artifact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phase-durability-'));
  const f = fixture(join(dir, 'sessions.sqlite'), {
    central: () => {
      throw Error('CONTROLLED_EXECUTOR_FAILURE');
    },
  });
  closes.push(() => f.store.close());
  expect((await f.turn('turn-1', 'Add preferred names')).ok).toBe(false);
  await until(() => callRows(f, 'turn-1').length >= 1, 'sealed rows');
  const detail = f.store.turnDetail(f.thread.id, 'turn-1')!;
  expect(detail.turn.status).toBe('failed');
  expect(detail.injection).toBeNull();
  expect(detail.phases[0]!.phase).toBe('advice');
  const advice = detail.phases[0]!.record as {
    participants: Record<string, unknown>[];
    rosterRevision: string;
  };
  expect(advice.rosterRevision).toBe('r1');
  expect(advice.participants[0]).toMatchObject({
    domain: 'architecture',
    outcome: { status: 'answered', result: 'spoke' },
    snippets: ['Keep legacy readers'],
    request: { status: 'supplied', phase: 'advice' },
  });
  const participants = wardenParticipants(detail.injection, detail.phases)!;
  expect(participants.participants[0]).toMatchObject({
    id: 'architecture',
    outcome: { status: 'answered', result: 'spoke' },
    snippets: ['Keep legacy readers'],
    request: { state: 'recorded', phase: 'advice' },
  });
});

test('an observation whose dispatch is no longer live stays explicitly uncorrelated; journal appends are idempotent; a fresh journal reads empty phases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phase-durability-'));
  const f = fixture(join(dir, 'sessions.sqlite'));
  closes.push(() => f.store.close());
  expect((await f.turn('turn-1', 'Add preferred names')).ok).toBe(true);
  await until(() => callRows(f, 'turn-1').some((r) => r.phase === 'guard-outcome'), 'outcome 1');
  await f.observe('dispatch-gone'); // emitted after the dispatch left the runtime
  await until(
    () =>
      f.store
        .phaseHistory(f.thread.id, { uncorrelated: true })
        .some((r) => r.phase === 'guard-outcome'),
    'uncorrelated outcome',
  );
  const loose = f.store.phaseHistory(f.thread.id, { uncorrelated: true });
  expect(loose.map((r) => r.phase)).toEqual(['guard-request', 'guard-outcome']);
  expect(
    loose.every(
      (r) =>
        r.turnId === null &&
        r.dispatchId === 'dispatch-gone' &&
        r.record.correlation === 'dispatch-not-live',
    ),
  ).toBe(true);
  expect(callRows(f, 'turn-1').map((r) => r.phase)).toEqual([
    'advice',
    'guard-request',
    'guard-outcome',
  ]);
  expect(f.store.phaseHistory(f.thread.id, { dispatchId: 'dispatch-gone' })).toHaveLength(2);
  const row = loose[0]!;
  const again = {
    id: row.id,
    turnId: row.turnId,
    dispatchId: row.dispatchId,
    phase: row.phase as 'guard-request',
  };
  f.store.appendPhase(f.thread, { ...again, record: row.record }); // same bytes: no-op
  expect(() => f.store.appendPhase(f.thread, { ...again, record: { changed: true } })).toThrow(
    'identity conflict',
  );
  const fresh = new LocalSessionStore(join(dir, 'fresh.sqlite'));
  closes.push(() => fresh.close());
  const legacy = { id: 'legacy', meta: { projectId: 'P' } } as never;
  fresh.beginTurn(legacy, 'old-turn', 'old');
  fresh.failTurn(legacy, 'old-turn', 'older record');
  const read = fresh.turnDetail('legacy', 'old-turn')!;
  expect(read.phases).toEqual([]);
  expect(guardOutcomes({ detail: read })).toBeNull();
});
