import { expect, test } from 'bun:test';
import { contextSummary } from '../src/context';
import { guardComments } from '../src/guard';

// FEAT-008 in hosts: a degraded chorus is said in the "Foundry: context" item and as a guard comment.
// ACP has no action channel for Retry; the viewer has it.

const degraded = [{ domain: 'security', kind: 'timeout', layer: 1, reason: 'late' }];

test('the context item names the unheard Wardens and reads the sealed row, not a retry', () => {
  const summary = contextSummary({
    phases: [
      {
        phase: 'advice',
        record: {
          trigger: 'user-message',
          participants: [{ domain: 'security', outcome: { status: 'failed', cause: 'timeout' } }],
          degraded,
        },
      },
      {
        phase: 'advice',
        record: {
          trigger: 'user-message',
          retryOf: 'p1',
          participants: [{ domain: 'security', outcome: { status: 'answered', result: 'spoke' } }],
        },
      },
    ],
  })!;
  expect(summary.participants).toEqual([{ domain: 'security', outcome: 'failed:timeout' }]);
  expect(summary.degraded).toEqual(degraded);
  expect(summary.text).toContain(
    'Some Wardens went unheard; the turn went on without them: security (Layer 1 timed out).',
  );
});

test('a guard row with unheard Wardens becomes a comment even with no findings', () => {
  const [comment] = guardComments({
    phases: [
      {
        id: 'g1',
        phase: 'guard-outcome',
        record: {
          observation: { tool: 'Edit' },
          wardensChecked: ['security'],
          notes: [],
          degraded,
        },
      },
    ],
  });
  expect(comment!.text).toContain('security (Layer 1 timed out)');
  expect(comment!.meta.degraded).toEqual(degraded);
});

test('a chorus call that brought nothing back is said once, on the message and on the guard', () => {
  const unanswered = [
    { operation: 'chorus.advise', kind: 'not-sent', reason: 'Chorus refused: chorus_warming' },
  ];
  const record = { unanswered: [{ ...unanswered[0], request: { status: 'supplied' } }] };
  const summary = contextSummary({
    phases: [{ phase: 'advice', record: { trigger: 'user-message', participants: [], ...record } }],
  })!;
  expect(summary.text).toBe(
    'The Wardens were not heard: Chorus refused: chorus_warming. The turn went on without them. Retry is in the Foundry viewer.',
  );
  expect(summary.unanswered).toEqual(unanswered);
  const [comment] = guardComments({ phases: [{ id: 'g1', phase: 'guard-outcome', record }] });
  expect(comment!.text).toContain('The Wardens were not heard: Chorus refused: chorus_warming.');
  expect(comment!.meta.unanswered).toEqual(unanswered);
});
