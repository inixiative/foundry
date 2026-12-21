import { expect, test } from 'bun:test';
import { reconcileTargets, reconcileThreadMessages } from '../src/viewer/ui/conversation-state.js';
import { deliverySummary } from '../src/viewer/ui/inspector-data.js';

// The pure helpers the store and drawer use to show externally admitted work and to inspect what a
// historical turn delivered, without replaying work or rewriting prior inputs.

const user = (turnId: string, content: string, timestamp: number) => ({
  actor: 'user',
  turnId,
  content,
  timestamp,
});
const agent = (
  turnId: string,
  content: string,
  timestamp: number,
  extra: Record<string, unknown> = {},
) => ({
  actor: 'agent',
  turnId,
  content,
  timestamp,
  traceId: `trace-${turnId}`,
  meta: { persistence: 'committed', executionOutcome: 'completed' },
  ...extra,
});

test('externally admitted durable work is appended once and the array identity is stable when nothing changed', () => {
  const cache = [user('a', 'first', 1), agent('a', 'A', 2)];
  const server = [
    user('a', 'first', 1),
    agent('a', 'A', 2),
    user('b', 'external', 3),
    agent('b', 'B', 4),
  ];
  const next = reconcileThreadMessages(cache, server, 'main');
  expect(next.map((m: any) => m.content)).toEqual(['first', 'A', 'external', 'B']);
  expect(next.filter((m: any) => m.turnId === 'b')).toHaveLength(2);
  expect(reconcileThreadMessages(next, server, 'main')).toBe(next);
});

test('an in-progress stream owned by this tab is never replaced by a durable row for the same turn', () => {
  const cache = [
    user('a', 'first', 1),
    { actor: 'agent', turnId: 'a', content: 'partial', streaming: true, timestamp: 2 },
  ];
  const server = [user('a', 'first', 1), agent('a', 'COMPLETE', 3)];
  const next = reconcileThreadMessages(cache, server, 'main');
  expect(next.find((m: any) => m.actor === 'agent' && m.turnId === 'a')).toMatchObject({
    content: 'partial',
    streaming: true,
  });
  expect(next).toHaveLength(2);
});

test("a completed result that only reached this browser stays as browser-only evidence beside the journal's interrupted row", () => {
  const cache = [
    user('a', 'first', 1),
    agent('a', 'DONE-IN-TAB', 2, {
      meta: { executionOutcome: 'completed', persistence: 'failed' },
      storage: 'browser-only',
    }),
  ];
  const server = [
    user('a', 'first', 1),
    {
      actor: 'agent',
      turnId: 'a',
      content: 'interrupted',
      timestamp: 3,
      meta: { turnStatus: 'interrupted' },
    },
  ];
  const next = reconcileThreadMessages(cache, server, 'main');
  const kept = next.find((m: any) => m.actor === 'agent' && m.turnId === 'a');
  expect(kept.content).toBe('DONE-IN-TAB');
  expect(kept.storage).toBe('browser-only');
  expect(kept.journalRecord?.meta?.turnStatus).toBe('interrupted');
});

test("rows that name another thread are never written into this thread's cache", () => {
  const cache = [user('a', 'first', 1), agent('a', 'A', 2)];
  const server = [
    user('a', 'first', 1),
    agent('a', 'A', 2),
    { ...user('z', 'foreign', 9), threadId: 'other' },
  ];
  expect(reconcileThreadMessages(cache, server, 'main')).toBe(cache);
});

test('reconcile targets name the owning thread for completed work, and ignore token-level noise', () => {
  expect(
    reconcileTargets({
      kind: 'signal',
      threadId: 'main',
      signal: { kind: 'dispatch', content: { ok: true, messageId: 'm1' } },
    }),
  ).toEqual({ threadId: 'main' });
  expect(reconcileTargets({ kind: 'journal', threadId: 'main', scope: 'phase' })).toEqual({
    threadId: 'main',
  });
  expect(reconcileTargets({ kind: 'error', threadId: 'main', message: 'x' })).toEqual({
    threadId: 'main',
  });
  expect(
    reconcileTargets({ kind: 'signal', threadId: 'main', signal: { kind: 'context_loaded' } }),
  ).toBeNull();
  expect(
    reconcileTargets({ kind: 'session', event: { type: 'thread:added', threadId: 'b' } }),
  ).toBeNull();
  expect(reconcileTargets({ kind: 'signal', signal: { kind: 'dispatch' } })).toBeNull();
});

test('historical delivery metadata is read from the trace, else from the matching durable message, never from current state', () => {
  const layers = [{ id: 'conventions', deliveredHash: 'h1', drift: false }];
  const committed = ['conventions'];
  const delivery = { layers, committed };
  expect(deliverySummary({ id: 't' }, { traceId: 't', meta: { delivery } })).toEqual({
    source: 'message',
    layers: [{ id: 'conventions', deliveredHash: 'h1', deliveredRevision: null }],
    committed,
    provenance: 'recorded',
  });
  expect(
    deliverySummary({ id: 't', delivery: { layers: [], committed: [] } }, undefined),
  ).toMatchObject({ source: 'trace', provenance: 'unavailable' });
  expect(deliverySummary({ id: 't' }, { traceId: 't', meta: {} })).toBeNull();
  expect(deliverySummary({ id: 't' }, undefined)).toBeNull();
});
