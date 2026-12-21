import type { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSessionStore } from '../src/persistence/local-session-store';
import { guardOutcomes } from '../src/viewer/ui/inspector-data.js';
import { durabilityFixture, isHandBack, untilSettled } from './phase-history-durability.test';

// Author coverage for the three boundary repairs (Fable, CORE-006 LI), beside the parent's protected contract.

const closes: Array<() => void> = [];
afterEach(() => {
  for (const close of closes.splice(0).reverse()) close();
});

test('appendPhase: exact replay with null correlations is idempotent; any contradicted association is refused and the original row is untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phase-identity-'));
  const store = new LocalSessionStore(join(dir, 'sessions.sqlite'));
  closes.push(() => store.close());
  const thread = { id: 'owned', meta: { projectId: 'P' } } as never;
  const loose = {
    id: 'loose-1',
    turnId: null,
    dispatchId: null,
    phase: 'guard-request' as const,
    record: { observation: { momentId: 'm' }, correlation: 'no-dispatch-id' },
  };
  store.appendPhase(thread, loose);
  store.appendPhase(thread, loose); // exact replay
  const original = store.phaseHistory('owned');
  expect(original).toHaveLength(1);
  expect(original[0]).toMatchObject({ id: 'loose-1', turnId: null, dispatchId: null });
  for (const contradiction of [
    { turnId: 'turn-1' },
    { dispatchId: 'dispatch-1' },
    { phase: 'guard-outcome' as const },
    { record: { observation: { momentId: 'other' } } },
  ]) {
    expect(() => store.appendPhase(thread, { ...loose, ...contradiction })).toThrow(
      'identity conflict',
    );
  }
  expect(() =>
    store.appendPhase({ id: 'other', meta: { projectId: 'P' } } as never, loose),
  ).toThrow('identity conflict');
  expect(store.phaseHistory('owned')).toEqual(original);
  expect(store.phaseHistory('owned', { uncorrelated: true })).toHaveLength(1);
});

test('guard join: missing and foreign references are labelled and never coalesced, an unanswered request stays pending under its own moment, and duplicate outcome rows are a recorded conflict', () => {
  const supplied = (text: string) => ({
    status: 'supplied',
    phase: 'guard',
    providerId: 'chorus',
    capturedAt: 1,
    messages: [{ role: 'user', content: text }],
  });
  const obs = (id: string, tool: string) => ({
    momentId: `sig-${id}`,
    tool,
    callId: `call-${id}`,
    dispatchId: 'd1',
  });
  const base = { threadId: 'owned', turnId: 'turn-1', dispatchId: 'd1' };
  const request = (id: string, observation: object, text: string) => ({
    ...base,
    id,
    phase: 'guard-request',
    record: { observation, correlation: 'live-dispatch', request: supplied(text) },
  });
  const outcome = (id: string, observation: object, requestRecord: string, findings = 0) => ({
    ...base,
    id,
    phase: 'guard-outcome',
    record: {
      observation,
      correlation: 'live-dispatch',
      status: 'reported',
      findings,
      requestRecord,
      outcomes: [
        {
          domain: 'architecture',
          outcome: { status: 'answered', result: findings ? 'findings' : 'all-clear' },
          findings,
        },
      ],
    },
  });
  const a = obs('a', 'Write'),
    b = obs('b', 'Edit'),
    c = obs('c', 'Bash');
  const rows = [
    request('req-a', a, 'A_INPUT'),
    request('req-b', b, 'B_INPUT'),
    outcome('out-a', a, 'req-b'), // references another moment's request
    outcome('out-a-dup', a, 'req-a', 3),
    outcome('out-c', c, 'req-gone'),
  ];
  const entries = guardOutcomes({ detail: { phases: rows } })!;
  const byCall = (id: string) => entries.find((e) => e.callId === id)!;
  expect(byCall('call-a')).toMatchObject({
    status: 'reported',
    conflict: 'duplicate-outcome',
    duplicates: ['out-a-dup'],
    findings: 0,
    reference: 'foreign',
    requestRecord: 'req-b',
    request: { state: 'not-recorded' },
  });
  expect(JSON.stringify(byCall('call-a'))).not.toContain('B_INPUT');
  expect(byCall('call-b')).toMatchObject({
    status: 'pending',
    outcomes: [],
    reference: 'unreferenced',
    requestRecord: 'req-b',
    request: { state: 'recorded', messages: [{ role: 'user', content: 'B_INPUT' }] },
  });
  expect(byCall('call-c')).toMatchObject({
    status: 'reported',
    reference: 'missing',
    requestRecord: 'req-gone',
    request: { state: 'not-recorded' },
  });
});

test('a configured phase-journal refusal at the guard boundary is not admitted: no guard call is sent, the failure is retained, the central turn completes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phase-refusal-'));
  const f = durabilityFixture(join(dir, 'sessions.sqlite'));
  closes.push(() => f.store.close());
  (
    f.store as unknown as { db: Database }
  ).db.exec(`CREATE TRIGGER refuse_guard_request BEFORE INSERT ON session_phase WHEN NEW.phase = 'guard-request'
    BEGIN SELECT RAISE(ABORT, 'CONTROLLED_GUARD_REQUEST_REFUSAL'); END`);
  const done = await f.turn('turn-1', 'Add preferred names');
  expect(done.ok).toBe(true); // the central turn is never blocked on guards or persistence
  await untilSettled(
    () =>
      f.store
        .phaseHistory(f.thread.id, { turnId: 'turn-1' })
        .some((r) => r.phase === 'guard-outcome'),
    'outcome row',
  );
  expect(f.chorus.sent.filter((c) => c.operation === 'chorus.guard')).toEqual([]);
  // The turn's reduced rows (spec A) are left out: these assertions are about the calls.
  const rows = f.store
    .phaseHistory(f.thread.id, { turnId: 'turn-1' })
    .filter((r) => r.phase !== 'middleware-reduced' && !isHandBack(r));
  expect(rows.map((r) => r.phase)).toEqual(['advice', 'guard-outcome']); // no request row could be written
  const outcome = rows[1]!.record as Record<string, unknown>;
  expect(outcome).toMatchObject({
    status: 'reported',
    outcomes: [],
    requestRecord: null,
    requestJournal: 'failed',
  });
  expect(outcome.unanswered).toMatchObject([
    {
      operation: 'chorus.guard',
      kind: 'not-sent',
      reason: expect.stringContaining('CONTROLLED_GUARD_REQUEST_REFUSAL'),
    },
  ]);
  const view = guardOutcomes({ detail: f.store.turnDetail(f.thread.id, 'turn-1') })!;
  expect(view[0]).toMatchObject({
    status: 'reported',
    reference: 'journal-failed',
    requestRecord: null,
    request: { state: 'not-recorded' },
  });
  const meta = f.store.turnDetail(f.thread.id, 'turn-1')!.messages.find((m) => m.actor === 'agent')!
    .meta as { phases: { guards: { journal: unknown; unanswered: unknown[] }[] } };
  expect(meta.phases.guards[0]!.journal).toEqual({ request: 'failed', outcome: 'durable' });
  expect(meta.phases.guards[0]!.unanswered).toHaveLength(1);
});

test("a configured journal refusal at plan seal is recorded as failed, the central turn still completes, and an absent journal is 'absent', not failed", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phase-seal-'));
  const f = durabilityFixture(join(dir, 'sessions.sqlite'));
  closes.push(() => f.store.close());
  (
    f.store as unknown as { db: Database }
  ).db.exec(`CREATE TRIGGER refuse_advice BEFORE INSERT ON session_phase WHEN NEW.phase = 'advice'
    BEGIN SELECT RAISE(ABORT, 'CONTROLLED_ADVICE_REFUSAL'); END`);
  expect((await f.turn('turn-1', 'Add preferred names')).ok).toBe(true);
  const meta = f.store.turnDetail(f.thread.id, 'turn-1')!.messages.find((m) => m.actor === 'agent')!
    .meta as { phases: { journal: unknown } };
  expect(meta.phases.journal).toEqual({ advice: 'failed' });
  expect(
    f.store
      .phaseHistory(f.thread.id, { turnId: 'turn-1' })
      .filter((r) => r.phase !== 'middleware-reduced' && !isHandBack(r))
      .map((r) => r.phase),
  ).not.toContain('advice');
  const g = durabilityFixture(join(dir, 'absent.sqlite'), { journal: false });
  closes.push(() => g.store.close());
  expect((await g.turn('turn-1', 'Add preferred names')).ok).toBe(true);
  const agentMeta = () =>
    g.store.turnDetail(g.thread.id, 'turn-1')?.messages.find((m) => m.actor === 'agent')?.meta as
      | {
          phases: {
            journal: unknown;
            guards: {
              status: string;
              journal: unknown;
              outcomes: { outcome: { status: string } }[];
            }[];
          };
        }
      | undefined;
  await untilSettled(
    () => (agentMeta()?.phases?.guards?.[0]?.status ?? 'pending') !== 'pending',
    'absent-journal guard settles',
  );
  const absent = agentMeta()!;
  expect(absent.phases.journal).toEqual({ advice: 'absent' });
  expect(absent.phases.guards[0]!.journal).toEqual({ request: 'absent', outcome: 'absent' });
  expect(absent.phases.guards[0]!.outcomes[0]!.outcome.status).toBe('answered');
});
