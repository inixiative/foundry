import { expect, test } from 'bun:test';
import { chorusNotice, lastDegraded, wardenLine } from '../src/viewer/ui/chorus-health.js';
import { mergeMessageHistory } from '../src/viewer/ui/conversation-state.js';

// FEAT-008, the viewer side: what the thread says about a degraded chorus, and that the turn's chorus
// health always comes from the journal, so a retry or dismissal reaches a tab that already holds the turn.

const timeout = { domain: 'security', kind: 'timeout', layer: 1, reason: 'late' };
const confirm = { domain: 'locks', kind: 'timeout', layer: 2, reason: 'late' };

test('an open notice names each Warden, its layer and the moment; the turn went on without them', () => {
  expect(wardenLine(timeout)).toBe('security (Layer 1 timed out)');
  expect(wardenLine(confirm)).toBe('locks (Layer 2 timed out)');
  expect(
    chorusNotice({
      notices: [
        {
          rowId: 'a',
          trigger: 'user-message',
          degraded: [timeout],
          unanswered: [],
          retriedBy: null,
        },
        {
          rowId: 'g',
          trigger: 'agent-action',
          degraded: [confirm],
          unanswered: [],
          retriedBy: null,
        },
      ],
      open: ['a', 'g'],
    }),
  ).toEqual({
    state: 'open',
    line: '2 Wardens went unheard',
    text: "Some Wardens went unheard on this turn: on the message security (Layer 1 timed out); on the turn's actions locks (Layer 2 timed out). The turn went on without them.",
  });
});

test('a call that brought nothing back is one line, never a count of Wardens', () => {
  const unanswered = [{ operation: 'chorus.advise', kind: 'not-sent', reason: 'chorus_warming' }];
  expect(
    chorusNotice({
      notices: [{ rowId: 'a', trigger: 'user-message', degraded: [], unanswered, retriedBy: null }],
      open: ['a'],
    }),
  ).toEqual({
    state: 'open',
    line: 'the Wardens were not heard: chorus_warming',
    text: 'Some Wardens went unheard on this turn: on the message the Wardens were not heard: chorus_warming. The turn went on without them.',
  });
});

test('asked again, dismissed or never degraded shows nothing', () => {
  const retried = {
    notices: [
      { rowId: 'a', trigger: 'user-message', degraded: [timeout], unanswered: [], retriedBy: 'b' },
    ],
    open: [],
  };
  expect(chorusNotice(retried)).toBeNull();
  expect(
    chorusNotice({
      notices: [
        {
          rowId: 'a',
          trigger: 'user-message',
          degraded: [timeout],
          unanswered: [],
          retriedBy: null,
        },
      ],
      open: [],
    }),
  ).toBeNull();
  expect(chorusNotice(undefined)).toBeNull();
});

test('the strip shows the newest degraded turn while it is open; clean turns carry no chorus', () => {
  const open = {
    notices: [{ rowId: 'a', trigger: 'user-message', degraded: [timeout], unanswered: [] }],
    open: ['a'],
  };
  const messages = [
    { actor: 'agent', turnId: 't1', chorus: open },
    { actor: 'user', turnId: 't2' },
    { actor: 'agent', turnId: 't2' },
  ];
  expect(lastDegraded(messages)?.turnId).toBe('t1');
  expect(
    lastDegraded([
      ...messages,
      {
        actor: 'agent',
        turnId: 't3',
        chorus: {
          notices: [{ rowId: 'c', trigger: 'user-message', degraded: [timeout], unanswered: [] }],
          open: [],
        },
      },
    ]),
  ).toBeNull();
});

test('a run of degraded turns is advised once: only its first shows; a clean turn starts a new run', () => {
  const open = (rowId: string) => ({
    notices: [{ rowId, trigger: 'user-message', degraded: [timeout], unanswered: [] }],
    open: [rowId],
  });
  const first = { actor: 'agent', turnId: 't1', chorus: open('a') };
  const second = { actor: 'agent', turnId: 't2', chorus: open('b') };
  expect(lastDegraded([first])?.turnId).toBe('t1');
  expect(lastDegraded([first, { actor: 'user', turnId: 't2' }, second])).toBeNull();
  const dismissed = { ...first, chorus: { ...open('a'), open: [] } };
  expect(lastDegraded([dismissed, { actor: 'user', turnId: 't2' }, second])).toBeNull();
  expect(
    lastDegraded([
      first,
      { actor: 'agent', turnId: 'clean' },
      { actor: 'user', turnId: 't2' },
      second,
    ])?.turnId,
  ).toBe('t2');
});

test("a turn's chorus is the journal's: a later index row replaces what this tab's own response held", () => {
  const open = { notices: [{ rowId: 'a', degraded: [timeout], unanswered: [] }], open: ['a'] };
  const local = [
    {
      actor: 'agent',
      turnId: 't',
      id: 'r',
      content: 'done',
      terminalSource: 'response',
      chorus: open,
    },
  ];
  const resolved = {
    notices: [{ rowId: 'a', degraded: [timeout], unanswered: [], retriedBy: 'b' }],
    open: [],
  };
  const merged = mergeMessageHistory(local, [
    { actor: 'agent', turnId: 't', id: 'r', content: 'done', chorus: resolved },
  ]);
  expect(merged[0].chorus).toEqual(resolved);
});
