import type { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSessionStore } from '../src/persistence/local-session-store';
import { guardOutcomes } from '../src/viewer/ui/inspector-data.js';

test('phase idempotency includes immutable turn, dispatch and phase associations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'phase-identity-contract-'));
  const store = new LocalSessionStore(join(dir, 'sessions.sqlite'));
  const thread = {
    id: 'owned',
    meta: {
      projectId: 'P',
      description: 'Phase identity contract',
      tags: [],
      status: 'idle' as const,
      createdAt: 1,
      lastActiveAt: 1,
    },
  };
  const row = {
    id: 'request-original',
    turnId: 'turn-1',
    dispatchId: 'dispatch-1',
    phase: 'guard-request' as const,
    record: { domain: 'architecture' },
  };
  try {
    store.appendPhase(thread, row);
    const original = store.phaseHistory(thread.id);
    expect(() => store.appendPhase(thread, row)).not.toThrow();
    const accepted: string[] = [];
    for (const [field, value] of [
      ['turnId', 'turn-2'],
      ['dispatchId', 'dispatch-2'],
      ['phase', 'guard-outcome'],
    ] as const) {
      try {
        store.appendPhase(thread, { ...row, [field]: value });
        accepted.push(field);
      } catch {}
    }
    expect(accepted).toEqual([]);
    expect(store.phaseHistory(thread.id)).toEqual(original);
  } finally {
    store.close();
  }
});

test('guard history joins the outcome to the request it references, never another of the same moment', () => {
  const observation = {
    momentId: 'original-signal',
    tool: 'Write',
    callId: 'call-1',
    dispatchId: 'dispatch-1',
  };
  const association = { threadId: 'owned', turnId: 'turn-1', dispatchId: 'dispatch-1' };
  const request = (id: string, text: string) => ({
    ...association,
    id,
    phase: 'guard-request',
    record: {
      observation,
      correlation: 'live-dispatch',
      request: {
        status: 'supplied',
        phase: 'guard',
        providerId: 'controlled',
        capturedAt: 1,
        messages: [{ role: 'system', content: text }],
      },
    },
  });
  const outcome = {
    ...association,
    id: 'outcome-1',
    phase: 'guard-outcome',
    record: {
      observation,
      correlation: 'live-dispatch',
      status: 'reported',
      requestRecord: 'request-1',
      outcomes: [
        {
          domain: 'architecture',
          outcome: { status: 'answered', result: 'all-clear' },
          findings: 0,
        },
      ],
    },
  };
  const actual = guardOutcomes({
    detail: {
      phases: [
        request('request-1', 'ORIGINAL_REQUEST'),
        request('request-2', 'SECOND_REQUEST'),
        outcome,
      ],
    },
  });
  // Joined only through the outcome's own reference, never to the latest request of the moment.
  expect(actual).toHaveLength(1);
  expect(actual![0]).toMatchObject({
    status: 'reported',
    reference: 'resolved',
    requestRecord: 'request-1',
    outcomes: [{ domain: 'architecture', outcome: { status: 'answered', result: 'all-clear' } }],
  });
  expect(actual![0]!.request.messages[0].content).toBe('ORIGINAL_REQUEST');
});
