import { expect, test } from 'bun:test';
import { guardOutcomes, participantRequest } from '../src/viewer/ui/inspector-data.js';

// Inspector projections for the historical phase record (Fable, CORE-006 LI). Recorded fields only;
// absence is labelled; nothing is recomputed from current source, cache or protocol.

const supplied = {
  status: 'supplied',
  phase: 'guard',
  providerId: 'controlled-provider',
  capturedAt: 7,
  messages: [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'U' },
  ],
};

test('guards: per-observation status with per-Warden outcomes; pending and failed checks are never an all-clear; absent record is null', () => {
  const trace = {
    root: {
      annotations: {
        guards: [
          {
            observation: {
              momentId: 's1',
              tool: 'Write',
              callId: 'c1',
              dispatchId: 'd1',
              agentId: 'worker',
            },
            status: 'reported',
            wardensChecked: ['architecture', 'testing'],
            failed: ['testing'],
            findings: 1,
            outcomes: [
              {
                domain: 'architecture',
                outcome: { status: 'answered', result: 'findings' },
                findings: 1,
              },
              {
                domain: 'testing',
                outcome: { status: 'failed', cause: 'provider-error' },
                findings: 0,
                error: 'CONTROLLED_REFUSAL',
              },
            ],
          },
          { observation: { momentId: 's2', tool: 'Bash' }, status: 'pending' },
          {
            observation: { momentId: 's3', tool: 'Edit', callId: 'c3' },
            status: 'failed',
            error: 'post-action threw',
          },
          {
            observation: { momentId: 's4', tool: 'Write' },
            status: 'reported',
            outcomes: [],
            unanswered: [{ operation: 'chorus.guard', kind: 'timeout', reason: 'no answer' }],
          },
        ],
      },
    },
  };
  const guards = guardOutcomes(trace)!;
  expect(guards).toHaveLength(4);
  // A call that brought nothing back is said once, on the moment.
  expect(guards[3]).toMatchObject({
    outcomes: [],
    unanswered: [{ kind: 'timeout', reason: 'no answer' }],
  });
  expect(guards[0]).toMatchObject({
    tool: 'Write',
    callId: 'c1',
    dispatchId: 'd1',
    agentId: 'worker',
    status: 'reported',
    failed: ['testing'],
    findings: 1,
  });
  expect(guards[0]!.outcomes[0]).toEqual({
    domain: 'architecture',
    outcome: { status: 'answered', result: 'findings' },
    findings: 1,
    error: null,
  });
  expect(guards[0]!.outcomes[1]).toMatchObject({
    domain: 'testing',
    outcome: { status: 'failed', cause: 'provider-error' },
    findings: 0,
    error: 'CONTROLLED_REFUSAL',
  });
  expect(guards[1]).toMatchObject({
    tool: 'Bash',
    callId: null,
    status: 'pending',
    outcomes: [],
    failed: [],
    findings: null,
  });
  expect(guards[2]).toMatchObject({
    tool: 'Edit',
    status: 'failed',
    error: 'post-action threw',
    outcomes: [],
  });
  expect(guardOutcomes({ root: { annotations: {} } })).toBeNull();
  expect(guardOutcomes(undefined)).toBeNull();
  expect(guardOutcomes({ root: { annotations: { guards: [] } } })).toEqual([]);
});

test('a recorded request reads back whole; malformed messages are not read as evidence', () => {
  expect(participantRequest(supplied)).toEqual({
    state: 'recorded',
    phase: 'guard',
    providerId: 'controlled-provider',
    capturedAt: 7,
    messages: supplied.messages,
  });
  expect(participantRequest({ status: 'supplied', messages: 'not-an-array' })).toEqual({
    state: 'not-recorded',
  });
  expect(
    participantRequest({
      ...supplied,
      messages: [{ role: 'user', content: 'x' }, { role: 'user' }],
    }).messages,
  ).toEqual([{ role: 'user', content: 'x' }]);
});
