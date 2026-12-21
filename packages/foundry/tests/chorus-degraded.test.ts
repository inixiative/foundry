import { expect, test } from 'bun:test';
import type { ClassifyStageTrace } from '@inixiative/foundry-core';
import {
  chorusRetries,
  degradedGuards,
  degradedWardens,
  journalActivity,
  turnChorus,
} from '../src/agents/chorus-degraded';
import type { UnansweredChorusCall } from '../src/agents/chorus-moment';

// FEAT-008: a Warden the system kept quiet (timeout, error, never admitted) at Layer 1 or Layer 2.

const stage = (index: number, rest: Partial<ClassifyStageTrace> = {}): ClassifyStageTrace => ({
  stage: index,
  task: index === 0 ? 'recognise' : 'point',
  doc: 'knowledge.md',
  elapsedMs: 10,
  ...rest,
});

test('a Layer 1 timeout inside the stage run is a timeout at layer 1', () => {
  expect(
    degradedWardens([
      {
        domain: 'db',
        outcome: { status: 'failed', cause: 'timeout' },
        reason: 'stage 1 timed out',
        classified: {
          stages: [stage(0, { timedOut: true, error: 'no answer within 900ms' })],
        },
      },
    ]),
  ).toEqual([{ domain: 'db', kind: 'timeout', layer: 1, reason: 'no answer within 900ms' }]);
});

test('a provider error whose stage trace timed out still reads as a timeout at layer 1', () => {
  expect(
    degradedWardens([
      {
        domain: 'db',
        outcome: { status: 'failed', cause: 'provider-error' },
        reason: 'stage 1 failed',
        classified: {
          stages: [stage(0, { timedOut: true, error: 'no answer within 900ms' })],
        },
      },
    ]),
  ).toEqual([{ domain: 'db', kind: 'timeout', layer: 1, reason: 'no answer within 900ms' }]);
});

test('a failure with no stage reported is a timeout at an unknown layer', () => {
  expect(
    degradedWardens([
      {
        domain: 'db',
        outcome: { status: 'failed', cause: 'timeout' },
        reason: 'no answer within 8000ms',
      },
    ]),
  ).toEqual([{ domain: 'db', kind: 'timeout', layer: null, reason: 'no answer within 8000ms' }]);
});

test('a Layer 2 failure is said at layer 2', () => {
  expect(
    degradedWardens([
      {
        domain: 'locks',
        outcome: { status: 'failed', cause: 'timeout' },
        classified: {
          stages: [stage(0, { outcome: 'yes' }), stage(1, { timedOut: true, error: 'late' })],
        },
      },
    ]),
  ).toEqual([{ domain: 'locks', kind: 'timeout', layer: 2, reason: 'late' }]);
});

test('never admitted is not-started; real answers and a Warden that catches up are not degraded', () => {
  expect(
    degradedWardens([
      {
        domain: 'a',
        outcome: { status: 'not-sent', cause: 'not-admitted' },
        reason: 'deadline-queued',
      },
      { domain: 'b', outcome: { status: 'answered', result: 'no-comment' } },
      { domain: 'c', outcome: { status: 'answered', result: 'spoke' } },
      {
        domain: 'd',
        outcome: { status: 'not-sent', cause: 'not-held' },
        reason: 'no session held',
        catchesUp: true,
      },
      { domain: 'e', outcome: { status: 'answered', result: 'omitted-budget' }, reason: 'budget' },
    ]),
  ).toEqual([{ domain: 'a', kind: 'not-started', layer: null, reason: 'deadline-queued' }]);
});

test('guard: a check that failed or was skipped is degraded; an all clear and findings are not', () => {
  expect(
    degradedGuards([
      {
        domain: 'ok',
        outcome: { status: 'answered', result: 'all-clear' },
        noComment: true,
        findings: 0,
      },
      { domain: 'spoke', outcome: { status: 'answered', result: 'findings' }, findings: 1 },
      {
        domain: 'skipped',
        outcome: { status: 'not-sent', cause: 'not-held' },
        error: 'no session held for it',
      },
      {
        domain: 'escalated',
        outcome: { status: 'failed', cause: 'provider-error' },
        error: 'not concluded in this answer',
      },
    ]),
  ).toEqual([
    {
      domain: 'skipped',
      kind: 'not-started',
      layer: null,
      reason: 'no session held for it',
    },
    {
      domain: 'escalated',
      kind: 'error',
      layer: null,
      reason: 'not concluded in this answer',
    },
  ]);
});

const down = (domain: string) => ({
  domain,
  kind: 'timeout' as const,
  layer: 1,
  reason: 'late',
});

test('a turn: a retried or dismissed row is no longer open; a retry that failed again is', () => {
  expect(
    turnChorus([
      { id: 'a1', phase: 'advice', trigger: 'user-message', degraded: [down('db')] },
      { id: 'g1', phase: 'guard-outcome', degraded: [down('locks')] },
      { id: 'a2', phase: 'advice', trigger: 'user-message', retryOf: 'a1', degraded: [down('db')] },
      { id: 'd1', phase: 'chorus-dismiss', of: ['g1'] },
    ]),
  ).toEqual({
    notices: [
      {
        rowId: 'a1',
        trigger: 'user-message',
        degraded: [down('db')],
        unanswered: [],
        retriedBy: 'a2',
      },
      {
        rowId: 'g1',
        trigger: 'agent-action',
        degraded: [down('locks')],
        unanswered: [],
        retriedBy: null,
      },
      {
        rowId: 'a2',
        trigger: 'user-message',
        degraded: [down('db')],
        unanswered: [],
        retriedBy: null,
      },
    ],
    open: ['a2'],
  });
  expect(turnChorus([{ id: 'a1', phase: 'advice', trigger: 'user-message' }])).toBeUndefined();
});

test('retries: advice on its recorded moment, the guard on exactly its recorded calls', () => {
  const nativeHistory = [
    { kind: 'tool_use', callId: 'c1', toolName: 'Edit', toolInput: { file_path: 'a.ts' } },
    { kind: 'tool_result', callId: 'c1', toolOutput: 'ok' },
    { kind: 'tool_use', callId: 'c2', toolName: 'Read', toolInput: { file_path: 'b.ts' } },
  ] as never;
  const { retries, unavailable } = chorusRetries({
    turnId: 't1',
    nativeHistory,
    phases: [
      {
        id: 'a1',
        phase: 'advice',
        record: { trigger: 'user-message', moment: 'Fix the lock', degraded: [down('db')] },
      },
      {
        id: 'g1',
        phase: 'guard-outcome',
        record: {
          trigger: 'agent-action',
          activity: { turnId: 't1', calls: [{ tool: 'Edit', callId: 'c1', ok: true }] },
          degraded: [down('locks'), down('locks')],
        },
      },
      {
        id: 'b1',
        phase: 'advice',
        record: { trigger: 'subagent-spawn', degraded: [down('db')] },
      },
    ],
  });
  expect(retries).toEqual([
    {
      kind: 'advice',
      of: 'a1',
      turnId: 't1',
      trigger: 'user-message',
      moment: 'Fix the lock',
      domains: ['db'],
    },
    {
      kind: 'guard',
      of: 'g1',
      turnId: 't1',
      observations: [
        { tool: 'Edit', input: { file_path: 'a.ts' }, output: 'ok', callId: 'c1', ok: true },
      ],
      domains: ['locks'],
    },
  ]);
  expect(unavailable).toEqual([
    { rowId: 'b1', reason: 'the journal does not hold the moment it was asked on' },
  ]);
  expect(journalActivity({ activity: { calls: [{ callId: 'gone' }] } }, nativeHistory)).toEqual({
    unavailable: 'the journal does not hold call gone',
  });
  expect(
    journalActivity({ activity: { calls: [{ callId: 'c1' }], overflow: 3 } }, nativeHistory),
  ).toEqual({ unavailable: 'the row elided calls past its bound' });
});

test('a call that brought nothing back is one open notice, and Retry sends that call as it was', () => {
  const call: UnansweredChorusCall = {
    operation: 'chorus.advise',
    kind: 'not-sent',
    refusal: 'chorus_warming',
    reason: 'chorus_warming',
    request: {
      status: 'supplied',
      phase: 'advice',
      providerId: 'chorus',
      messages: [],
      capturedAt: 1,
    },
  };
  expect(
    turnChorus([{ id: 'a1', phase: 'advice', trigger: 'user-message', unanswered: [call] }]),
  ).toEqual({
    notices: [
      {
        rowId: 'a1',
        trigger: 'user-message',
        degraded: [],
        unanswered: [{ operation: 'chorus.advise', kind: 'not-sent', reason: 'chorus_warming' }],
        retriedBy: null,
      },
    ],
    open: ['a1'],
  });
  expect(
    chorusRetries({
      turnId: 't1',
      nativeHistory: [],
      phases: [
        { id: 'a1', phase: 'advice', record: { trigger: 'user-message', unanswered: [call] } },
      ],
    }),
  ).toEqual({
    retries: [{ kind: 'resend', of: 'a1', turnId: 't1', trigger: 'user-message', call }],
    unavailable: [],
  });
});
