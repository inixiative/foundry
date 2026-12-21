import { expect, test } from 'bun:test';
import { ContextStack, SignalBus } from '@inixiative/foundry-core';
import { chorusRetries } from '../src/agents/chorus-degraded';
import { FlowOrchestrator } from '../src/agents/flow-orchestrator';
import { Librarian } from '../src/agents/librarian';
import {
  type AnsweredCallCoverage,
  CATCH_UP_MAX_CHARS,
  CATCH_UP_MAX_MESSAGES,
  type CatchUpRow,
  WardenCatchUp,
} from '../src/agents/warden-catch-up';
import { fakeChorus } from './helpers/fake-chorus';

/** A call to the whole chorus answered: the chorus's own cursor moves. */
const whole: AnsweredCallCoverage = { wholeChorusAnswered: true, leftRoster: [] };
/** Calls that named Wardens, or brought nothing back: only answering Wardens move. */
const named: AnsweredCallCoverage = { wholeChorusAnswered: false, leftRoster: [] };
/** A `NO_COMMENT` from a call that carried `carried` earlier messages in words. */
const quiet = (domain = 'a', carried = 0) => [
  {
    domain,
    outcome: { status: 'answered', result: 'no-comment' } as const,
    ...(carried ? { earlier: { count: carried, dropped: 0 } } : {}),
  },
];

// ---------------------------------------------------------------------------
// The cursors
// ---------------------------------------------------------------------------

test('a Warden first seen starts at the chorus cursor; one that missed messages gets them, oldest first', () => {
  const c = new WardenCatchUp();
  const m1 = c.message('one');
  expect(c.missedBy('a', m1)).toBeUndefined();
  c.answered(m1, quiet(), whole);
  const m2 = c.message('two');
  c.answered(m2, [{ domain: 'a', outcome: { status: 'not-sent', cause: 'not-admitted' } }], whole);
  const m3 = c.message('three');
  c.answered(m3, [{ domain: 'a', outcome: { status: 'failed', cause: 'timeout' } }], whole);
  const m4 = c.message('four');
  // Not answered (not sent, timed out): a's cursor stays at m1.
  expect(c.missedBy('a', m4)).toEqual({ messages: ['two', 'three'], dropped: 0 });
  c.answered(m4, quiet('a', 2), whole);
  expect(c.missedBy('a', c.message('five'))).toBeUndefined();
  // A Warden added to the roster mid-thread starts at the chorus cursor: not handed the history.
  c.answered(
    c.current,
    [{ domain: 'b', outcome: { status: 'not-sent', cause: 'not-admitted' } }],
    whole,
  );
  expect(c.missedBy('b', c.message('six'))).toEqual({ messages: ['five'], dropped: 0 });
});

test('the chorus cursor: a first call that brings nothing back leaves the message for the next whole-chorus call', () => {
  const c = new WardenCatchUp();
  const m1 = c.message('one');
  // Nothing answered (chorus_warming): no Warden known, the chorus cursor stays before m1.
  c.answered(m1, [], named);
  const m2 = c.message('two');
  expect(c.known.size).toBe(0);
  expect(c.missedByChorus(m2)).toEqual({ messages: ['one'], dropped: 0 });
  // Answered with what it missed, the chorus moves to m2, and a Warden first seen there answered it.
  c.answered(m2, quiet('a', 1), whole);
  expect(c.missedByChorus(c.message('three'))).toBeUndefined();
  expect(c.known.get('a')).toBe(2);
});

test('catching up is capped by count and size, the rest counted; the current message is always whole', () => {
  const c = new WardenCatchUp();
  c.answered(c.message('start'), quiet(), whole);
  for (let i = 1; i <= 7; i++) c.message(`missed ${i}`);
  const now = c.message('now');
  expect(c.missedBy('a', now)).toEqual({
    messages: ['missed 4', 'missed 5', 'missed 6', 'missed 7'],
    dropped: 3,
  });
  expect(CATCH_UP_MAX_MESSAGES).toBe(5);
  const big = new WardenCatchUp();
  big.answered(big.message('start'), quiet(), whole);
  big.message('x'.repeat(CATCH_UP_MAX_CHARS / 2));
  big.message('y'.repeat(CATCH_UP_MAX_CHARS / 2));
  const current = big.message('z'.repeat(100));
  expect(big.missedBy('a', current)).toEqual({
    messages: ['y'.repeat(CATCH_UP_MAX_CHARS / 2)],
    dropped: 1,
  });
});

test('a NO_COMMENT counts as answered; a skip does not; cursors never move back; a Warden that left the roster is forgotten', () => {
  const c = new WardenCatchUp();
  c.answered(c.message('one'), [...quiet('a'), ...quiet('b')], whole);
  const m2 = c.message('two');
  c.answered(
    m2,
    [
      { domain: 'a', outcome: { status: 'answered', result: 'no-comment' } },
      { domain: 'b', outcome: { status: 'not-sent', cause: 'not-held' } },
    ],
    whole,
  );
  const m3 = c.message('three');
  expect(c.missedBy('a', m3)).toBeUndefined();
  expect(c.missedBy('b', m3)).toEqual({ messages: ['two'], dropped: 0 });
  c.answered(m3, quiet(), { wholeChorusAnswered: true, leftRoster: ['b'] });
  c.answered(m2, quiet(), whole);
  expect(c.missedBy('a', c.message('four'))).toBeUndefined();
  expect(c.known.has('b')).toBe(false);
});

test('a duplicate prepare of one message keeps its number; a Retry that answers moves the cursor', () => {
  const c = new WardenCatchUp();
  c.answered(c.message('one', 'msg-1'), quiet(), whole);
  const m2 = c.message('two', 'msg-2');
  expect(c.message('two', 'msg-2')).toBe(m2);
  c.answered(m2, [{ domain: 'a', outcome: { status: 'failed', cause: 'timeout' } }], whole);
  c.answeredMoment('msg-2', quiet(), named);
  expect(c.missedBy('a', c.message('three', 'msg-3'))).toBeUndefined();
});

test('a Retry answers the message of its own turn, not a later one with the same words', () => {
  const c = new WardenCatchUp();
  c.answered(c.message('continue', 'msg-1'), quiet(), whole);
  const failed = [{ domain: 'a', outcome: { status: 'failed', cause: 'timeout' } }] as const;
  c.answered(c.message('continue', 'msg-2'), failed, whole);
  c.answered(c.message('continue', 'msg-3'), failed, whole);
  c.answeredMoment('msg-2', quiet(), named);
  // Message 3 is still unheard by `a`: the next call carries it.
  expect(c.missedBy('a', c.message('four', 'msg-4'))).toEqual({
    messages: ['continue'],
    dropped: 0,
  });
});

test('an answer moves a cursor only when its call carried every message the Warden had missed', () => {
  const failed = [{ domain: 'a', outcome: { status: 'failed', cause: 'timeout' } }] as const;
  const c = new WardenCatchUp();
  c.answered(c.message('one', 'msg-1'), quiet(), whole);
  c.answered(c.message('two', 'msg-2'), failed, whole);
  const m3 = c.message('three', 'msg-3');
  c.answered(m3, failed, whole);
  // Asked again on message three alone, or with fewer earlier messages than it missed: not caught up.
  c.answeredMoment('msg-3', quiet(), named);
  c.answered(m3, [{ ...quiet()[0]!, earlier: { count: 0, dropped: 0 } }], named);
  expect(c.hasAnswered('a', 'msg-3')).toBe(false);
  expect(c.missedBy('a', c.message('four', 'msg-4'))).toEqual({
    messages: ['two', 'three'],
    dropped: 0,
  });
  // Messages the cap only counted were carried too.
  c.answered(c.current, [{ ...quiet()[0]!, earlier: { count: 1, dropped: 1 } }], named);
  expect(c.hasAnswered('a', 'msg-3')).toBe(true);
  expect(c.missedBy('a', c.message('five', 'msg-5'))).toBeUndefined();
});

test('restore rebuilds messages and cursors from the journalled advice rows', () => {
  const row = (id: string, turnId: string | null, record: Record<string, unknown>): CatchUpRow => ({
    id,
    turnId,
    record,
  });
  const earlier = { count: 1, dropped: 0 };
  const rows: CatchUpRow[] = [
    // The first call was refused: nothing answered, the chorus cursor stays.
    row('r0', 't0', { trigger: 'user-message', moment: 'zero', participants: [] }),
    row('r1', 't1', {
      trigger: 'user-message',
      moment: 'one',
      wholeChorusAnswered: true,
      // The call carried message zero, which the refused call left unanswered.
      participants: [
        { domain: 'a', outcome: { status: 'answered', result: 'no-comment' }, earlier },
        { domain: 'b', outcome: { status: 'answered', result: 'spoke' }, earlier },
        { domain: 'c', outcome: { status: 'answered', result: 'spoke' }, earlier },
      ],
    }),
    row('r2', 't2', {
      trigger: 'user-message',
      moment: 'two',
      wholeChorusAnswered: true,
      leftRoster: ['c'],
      participants: [
        { domain: 'a', outcome: { status: 'not-sent', cause: 'not-held' }, catchesUp: true },
        { domain: 'b', outcome: { status: 'failed', cause: 'timeout' } },
      ],
    }),
    // A brief or a consumed item is not a user message.
    row('r3', 't2', { trigger: 'subagent-spawn', moment: 'brief', participants: [] }),
    // b's Retry on message two answered it.
    row('r4', null, {
      trigger: 'user-message',
      retryOf: 'r2',
      participants: [{ domain: 'b', outcome: { status: 'answered', result: 'no-comment' } }],
    }),
    row('r5', 't3', {
      trigger: 'user-message',
      moment: 'three',
      participants: [{ domain: 'b', outcome: { status: 'failed', cause: 'provider-error' } }],
    }),
    row('r6', 't4', {
      trigger: 'user-message',
      moment: 'four',
      participants: [{ domain: 'b', outcome: { status: 'failed', cause: 'timeout' } }],
    }),
    // b's Retry on message four alone answered it, but b never heard message three: not caught up.
    row('r7', null, {
      trigger: 'user-message',
      retryOf: 'r6',
      participants: [{ domain: 'b', outcome: { status: 'answered', result: 'no-comment' } }],
    }),
  ];
  const c = new WardenCatchUp();
  c.restore(rows);
  expect(c.current).toBe(5);
  expect([...c.known.keys()]).toEqual(['a', 'b']);
  const now = c.message('five');
  expect(c.missedBy('a', now)).toEqual({ messages: ['two', 'three', 'four'], dropped: 0 });
  expect(c.missedBy('b', now)).toEqual({ messages: ['three', 'four'], dropped: 0 });
  // The chorus last answered whole at message two.
  expect(c.missedByChorus(now)).toEqual({ messages: ['three', 'four'], dropped: 0 });
});

// ---------------------------------------------------------------------------
// The orchestrator on a hosted Chorus
// ---------------------------------------------------------------------------

function orchestrator(roster: string[] = ['schema']) {
  const chorus = fakeChorus(roster);
  const signals = new SignalBus();
  const stack = new ContextStack([]);
  const librarian = new Librarian({ stack, signals });
  let serving = true;
  const flow = new FlowOrchestrator({
    librarian,
    stack,
    signals,
    chorus: () => (serving ? chorus.remote : undefined),
  });
  const advise = () => chorus.sent.filter((s) => s.operation === 'chorus.advise');
  return {
    chorus,
    flow,
    advise,
    stop: () => {
      serving = false;
    },
  };
}

test('each user message is one call to the whole chorus; the answer is the contributions, the chime word for word', async () => {
  const o = orchestrator(['schema', 'locks']);
  o.chorus.speak.schema = ['Look over here: false polymorphism (docs/schema.md) — owner arms'];
  const plan = await o.flow.preMessage('Add a polymorphic owner');
  expect(o.advise()).toHaveLength(1);
  expect(o.advise()[0]!.input.domains).toBeUndefined();
  expect(o.advise()[0]!.input.moment).toBe('Add a polymorphic owner');
  expect(plan.contributions.map((c) => [c.domain, c.outcome])).toEqual([
    ['schema', { status: 'answered', result: 'spoke' }],
    ['locks', { status: 'answered', result: 'no-comment' }],
  ]);
  expect(plan.rosterRevision).toBe('r1');
  expect(plan.wholeChorusAnswered).toBe(true);
  expect(plan.contributions[0]!.pointer).toMatchObject({ pointer: 'false polymorphism' });
  const { decoration } = await o.flow.hydrateDelta(plan);
  expect(decoration.blocks.map((b) => b.text)).toEqual([
    'The schema Warden chimed in:\n- Look over here: false polymorphism (docs/schema.md) — owner arms',
  ]);
  // Every participant carries empty segments: Foundry composes no Warden text.
  expect(decoration.participants[0]!.segments).toEqual({
    instructions: '',
    domainKnowledge: '',
    threadKnowledge: '',
  });
});

test('a first call refused while the chorus warms is one unanswered call; the next message carries it as earlier', async () => {
  const o = orchestrator();
  o.chorus.refuseNext(1);
  const first = await o.flow.preMessage('one');
  expect(first.contributions).toEqual([]);
  expect(first.unanswered).toHaveLength(1);
  expect(first.unanswered[0]).toMatchObject({
    operation: 'chorus.advise',
    kind: 'not-sent',
    refusal: 'chorus_warming',
  });
  expect(first.unanswered[0]!.domains).toBeUndefined();
  expect(first.unanswered[0]!.request).toMatchObject({
    status: 'supplied',
    providerId: 'chorus-remote',
  });
  await o.flow.preMessage('two');
  expect(o.advise()[1]!.input).toMatchObject({
    moment: 'two',
    earlier: { messages: ['one'], dropped: 0 },
  });
  expect(o.advise()[1]!.input.domains).toBeUndefined();
  // Both answered whole from here: the third message carries nothing earlier.
  await o.flow.preMessage('three');
  expect(o.advise()[2]!.input.earlier).toBeUndefined();
});

test('Wardens that missed different messages: the largest group is the whole-chorus call, each other group one call naming its Wardens', async () => {
  const o = orchestrator(['schema', 'queues', 'locks']);
  await o.flow.preMessage('one');
  o.chorus.speak.locks = { outcome: 'failed', reason: 'stage error' };
  await o.flow.preMessage('two');
  delete o.chorus.speak.locks;
  const plan = await o.flow.preMessage('three');
  const [whole, named] = o.advise().slice(2);
  expect(o.advise()).toHaveLength(4);
  expect(whole!.input.domains).toBeUndefined();
  expect(whole!.input.earlier).toBeUndefined();
  expect(named!.input.domains).toEqual(['locks']);
  expect(named!.input.earlier).toEqual({ messages: ['two'], dropped: 0 });
  // The named Warden is read from its own call, once, with what it was caught up on.
  expect(plan.contributions.map((c) => [c.domain, c.earlier])).toEqual([
    ['schema', undefined],
    ['queues', undefined],
    ['locks', { count: 1, dropped: 0 }],
  ]);
  // Caught up, the next message is one call to the whole chorus again.
  await o.flow.preMessage('four');
  expect(o.advise()).toHaveLength(5);
  expect(o.advise()[4]!.input.domains).toBeUndefined();
});

test('a region added while a Warden lags is heard on the next message', async () => {
  const o = orchestrator(['schema', 'locks']);
  await o.flow.preMessage('one');
  o.chorus.speak.locks = { outcome: 'failed', reason: 'stage error' };
  await o.flow.preMessage('two');
  o.chorus.roster = ['schema', 'locks', 'queues'];
  const plan = await o.flow.preMessage('three');
  expect(plan.contributions.map((c) => c.domain).sort()).toEqual(['locks', 'queues', 'schema']);
  expect([...o.flow.catchUp.known.keys()].sort()).toEqual(['locks', 'queues', 'schema']);
});

/** A moment where `locks` lags by one message, so message three is a whole call and a call naming it. */
async function laggingLocks() {
  const o = orchestrator(['schema', 'queues', 'locks']);
  const turn = (messageId: string) => ({ messageId, threadId: 't' });
  await o.flow.preMessage('one', turn('m1'));
  o.chorus.speak.locks = { outcome: 'failed', reason: 'stage error' };
  await o.flow.preMessage('two', turn('m2'));
  return { ...o, turn };
}

test('a Retry of the whole-chorus call does not read again a Warden its own call of that message answered', async () => {
  const o = await laggingLocks();
  o.chorus.speak.locks = ['Look over here: lock primitive (docs/locks.md) — use it'];
  o.chorus.refuseNext(1);
  const plan = await o.flow.preMessage('three', o.turn('m3'));
  expect(plan.contributions.map((c) => c.domain)).toEqual(['locks']);
  expect(plan.unanswered).toHaveLength(1);
  expect(plan.unanswered[0]!.domains).toBeUndefined();
  const report = await o.flow.resendAdvice('user-message', plan.unanswered[0]!, 'm3');
  // The chime rode message three; the Retry brings only the Wardens not heard on it.
  expect(report.contributions.map((c) => c.domain)).toEqual(['schema', 'queues']);
});

test('one Retry of a message whose two calls both went unanswered reads the lagging Warden once, from the call naming it', async () => {
  const o = await laggingLocks();
  o.chorus.speak.locks = ['Look over here: lock primitive (docs/locks.md) — use it'];
  o.chorus.refuseNext(2);
  const plan = await o.flow.preMessage('three', o.turn('m3'));
  expect(plan.contributions).toEqual([]);
  expect(plan.unanswered.map((call) => call.domains)).toEqual([undefined, ['locks']]);
  const { retries } = chorusRetries({
    turnId: 'm3',
    nativeHistory: [],
    phases: [
      {
        id: 'row3',
        phase: 'advice',
        record: { trigger: 'user-message', moment: 'three', unanswered: plan.unanswered },
      },
    ],
  });
  const reports = await Promise.all(
    retries.map((retry) => {
      if (retry.kind !== 'resend') throw Error('expected a resend');
      return o.flow.resendAdvice('user-message', retry.call, 'm3', retry.readElsewhere);
    }),
  );
  expect(reports.map((report) => report.contributions.map((c) => c.domain))).toEqual([
    ['schema', 'queues'],
    ['locks'],
  ]);
  // Its own call carried what it missed, so it is caught up.
  expect(o.flow.catchUp.known.get('locks')).toBe(3);
});

test('one Retry of an unanswered whole-chorus call beside a failed named Warden reads that Warden once', async () => {
  const o = await laggingLocks();
  o.chorus.refuseNext(1);
  const plan = await o.flow.preMessage('three', o.turn('m3'));
  expect(plan.contributions.map((c) => [c.domain, c.outcome.status])).toEqual([
    ['locks', 'failed'],
  ]);
  o.chorus.speak.locks = ['Look over here: lock primitive (docs/locks.md) — use it'];
  const { retries } = chorusRetries({
    turnId: 'm3',
    nativeHistory: [],
    phases: [
      {
        id: 'row3',
        phase: 'advice',
        record: {
          trigger: 'user-message',
          moment: 'three',
          unanswered: plan.unanswered,
          degraded: [{ domain: 'locks', kind: 'error', layer: null, reason: 'stage error' }],
        },
      },
    ],
  });
  expect(retries.map((retry) => retry.kind)).toEqual(['resend', 'advice']);
  const [resend, again] = retries;
  if (resend?.kind !== 'resend' || again?.kind !== 'advice') throw Error('unexpected retries');
  const [whole, named] = await Promise.all([
    o.flow.resendAdvice('user-message', resend.call, 'm3', resend.readElsewhere),
    o.flow.retry('user-message', again.moment, again.domains, 'm3'),
  ]);
  expect(whole.contributions.map((c) => c.domain)).toEqual(['schema', 'queues']);
  expect(named.contributions.map((c) => c.domain)).toEqual(['locks']);
});

test('a second Retry, after one whose two calls went unanswered again, reads the lagging Warden once', async () => {
  const o = await laggingLocks();
  o.chorus.speak.locks = ['Look over here: lock primitive (docs/locks.md) — use it'];
  o.chorus.refuseNext(2);
  const plan = await o.flow.preMessage('three', o.turn('m3'));
  const unansweredRow = (id: string, unanswered: readonly unknown[], retryOf?: string) => ({
    id,
    phase: 'advice',
    record: {
      trigger: 'user-message',
      moment: 'three',
      unanswered,
      ...(retryOf ? { retryOf } : {}),
    },
  });
  const phases = [unansweredRow('row3', plan.unanswered)];
  const resends = () =>
    chorusRetries({ turnId: 'm3', nativeHistory: [], phases }).retries.map((retry) => {
      if (retry.kind !== 'resend') throw Error('expected a resend');
      return retry;
    });

  // The first Retry: both calls go unanswered again, and each leaves a row of its own.
  o.chorus.refuseNext(2);
  const first = resends();
  const refused = await Promise.all(
    first.map((retry) =>
      o.flow.resendAdvice('user-message', retry.call, 'm3', retry.readElsewhere),
    ),
  );
  refused.forEach((report, i) => {
    phases.push(unansweredRow(`retry1-${i}`, report.unanswered, first[i]!.of));
  });

  // The second Retry: the whole chorus's row and the named call's row are the same moment's.
  const second = resends();
  expect(second.map((retry) => [retry.of, retry.readElsewhere])).toEqual([
    ['retry1-0', ['locks']],
    ['retry1-1', undefined],
  ]);
  const reports = await Promise.all(
    second.map((retry) =>
      o.flow.resendAdvice('user-message', retry.call, 'm3', retry.readElsewhere),
    ),
  );
  expect(reports.map((report) => report.contributions.map((c) => c.domain))).toEqual([
    ['schema', 'queues'],
    ['locks'],
  ]);
});

test('a second Retry, after the Warden asked again by name answered, does not read it again with the whole chorus', async () => {
  const o = await laggingLocks();
  o.chorus.refuseNext(1);
  const plan = await o.flow.preMessage('three', o.turn('m3'));
  const phases: Array<{ id: string; phase: string; record: Record<string, unknown> }> = [
    {
      id: 'row3',
      phase: 'advice',
      record: {
        trigger: 'user-message',
        moment: 'three',
        unanswered: plan.unanswered,
        degraded: [{ domain: 'locks', kind: 'error', layer: null, reason: 'stage error' }],
      },
    },
  ];
  const retries = () => chorusRetries({ turnId: 'm3', nativeHistory: [], phases }).retries;

  // The first Retry: the whole chorus's call is refused again; locks, asked by name, speaks.
  o.chorus.speak.locks = ['Look over here: lock primitive (docs/locks.md) — use it'];
  const [resend, again] = retries();
  if (resend?.kind !== 'resend' || again?.kind !== 'advice') throw Error('unexpected retries');
  o.chorus.refuseNext(1);
  const refused = await o.flow.resendAdvice(
    'user-message',
    resend.call,
    'm3',
    resend.readElsewhere,
  );
  const spoke = await o.flow.retry('user-message', again.moment, again.domains, 'm3');
  expect(spoke.contributions.map((c) => [c.domain, c.outcome.status])).toEqual([
    ['locks', 'answered'],
  ]);
  phases.push(
    {
      id: 'retry1-0',
      phase: 'advice',
      record: {
        trigger: 'user-message',
        moment: 'three',
        retryOf: 'row3',
        unanswered: refused.unanswered,
      },
    },
    {
      id: 'retry1-1',
      phase: 'advice',
      record: {
        trigger: 'user-message',
        moment: 'three',
        retryOf: 'row3',
        participants: spoke.contributions.map(({ domain, outcome, snippets }) => ({
          domain,
          outcome,
          snippets,
        })),
      },
    },
  );

  // The second Retry: only the whole chorus's row is open, and locks has already been read.
  const second = retries();
  expect(second.map((retry) => [retry.of, retry.kind === 'resend' && retry.readElsewhere])).toEqual(
    [['retry1-0', ['locks']]],
  );
  const [whole] = second;
  if (whole?.kind !== 'resend') throw Error('expected a resend');
  const report = await o.flow.resendAdvice('user-message', whole.call, 'm3', whole.readElsewhere);
  expect(report.contributions.map((c) => c.domain)).toEqual(['schema', 'queues']);
});

test('a Warden that left the roster at its own retry and came back is read by the next Retry of the whole chorus', async () => {
  const o = await laggingLocks();
  o.chorus.refuseNext(1);
  const plan = await o.flow.preMessage('three', o.turn('m3'));
  const phases: Array<{ id: string; phase: string; record: Record<string, unknown> }> = [
    {
      id: 'row3',
      phase: 'advice',
      record: {
        trigger: 'user-message',
        moment: 'three',
        unanswered: plan.unanswered,
        degraded: [{ domain: 'locks', kind: 'error', layer: null, reason: 'stage error' }],
      },
    },
  ];
  const retries = () => chorusRetries({ turnId: 'm3', nativeHistory: [], phases }).retries;

  // The first Retry: the whole chorus's call is refused again, and the Chorus no longer has locks.
  o.chorus.speak.locks = ['Look over here: lock primitive (docs/locks.md) — use it'];
  o.chorus.roster = ['schema', 'queues'];
  const [resend, again] = retries();
  if (resend?.kind !== 'resend' || again?.kind !== 'advice') throw Error('unexpected retries');
  o.chorus.refuseNext(1);
  const refused = await o.flow.resendAdvice(
    'user-message',
    resend.call,
    'm3',
    resend.readElsewhere,
  );
  const gone = await o.flow.retry('user-message', again.moment, again.domains, 'm3');
  expect(gone.contributions).toEqual([]);
  phases.push(
    {
      id: 'retry1-0',
      phase: 'advice',
      record: {
        trigger: 'user-message',
        moment: 'three',
        retryOf: 'row3',
        unanswered: refused.unanswered,
      },
    },
    {
      id: 'retry1-1',
      phase: 'advice',
      record: { trigger: 'user-message', moment: 'three', retryOf: 'row3', participants: [] },
    },
  );

  // The second Retry: locks is back and was never read at this moment, so the whole chorus reads it.
  o.chorus.roster = ['schema', 'queues', 'locks'];
  const second = retries();
  expect(second.map((retry) => [retry.of, retry.kind === 'resend' && retry.readElsewhere])).toEqual(
    [['retry1-0', undefined]],
  );
  const [whole] = second;
  if (whole?.kind !== 'resend') throw Error('expected a resend');
  const report = await o.flow.resendAdvice('user-message', whole.call, 'm3', whole.readElsewhere);
  expect(report.contributions.map((c) => c.domain)).toEqual(['schema', 'queues', 'locks']);
});

test('a Retry of a turn many messages back reads no Warden that later messages caught up', async () => {
  const o = orchestrator(['schema', 'locks']);
  const turn = (messageId: string) => ({ messageId, threadId: 't' });
  await o.flow.preMessage('one', turn('m1'));
  o.chorus.refuseNext(1);
  const plan = await o.flow.preMessage('two', turn('m2'));
  for (const n of [3, 4, 5, 6, 7, 8]) await o.flow.preMessage(`message ${n}`, turn(`m${n}`));
  const report = await o.flow.resendAdvice('user-message', plan.unanswered[0]!, 'm2');
  expect(report.contributions).toEqual([]);
  expect([...o.flow.catchUp.known]).toEqual([
    ['schema', 8],
    ['locks', 8],
  ]);
});

test('a Retry of the whole-chorus call never moves a Warden past a message it did not hear', async () => {
  const o = await laggingLocks();
  o.chorus.speak.locks = { outcome: 'not-sent', catchesUp: true };
  o.chorus.refuseNext(1);
  const plan = await o.flow.preMessage('three', o.turn('m3'));
  delete o.chorus.speak.locks;
  // The whole call carried no earlier message, and locks still misses message two.
  await o.flow.resendAdvice('user-message', plan.unanswered[0]!, 'm3');
  expect(o.flow.catchUp.known.get('locks')).toBe(1);
  const before = o.advise().length;
  await o.flow.preMessage('four', o.turn('m4'));
  const calls = o.advise().slice(before);
  expect(calls.map((c) => [c.input.domains, c.input.earlier])).toEqual([
    [undefined, undefined],
    [['locks'], { messages: ['two', 'three'], dropped: 0 }],
  ]);
  expect(o.flow.catchUp.known.get('locks')).toBe(4);
});

test('a Retry of one lagging Warden answers its message alone: the next message still carries what it missed', async () => {
  const o = await laggingLocks();
  await o.flow.preMessage('three', o.turn('m3'));
  delete o.chorus.speak.locks;
  await o.flow.retry('user-message', 'three', ['locks'], 'm3');
  expect(o.flow.catchUp.known.get('locks')).toBe(1);
  const before = o.advise().length;
  await o.flow.preMessage('four', o.turn('m4'));
  expect(o.advise().slice(before)[1]!.input).toMatchObject({
    domains: ['locks'],
    earlier: { messages: ['two', 'three'], dropped: 0 },
  });
});

test('a Warden that left the roster is forgotten, with no error row; one added appears in the next whole-chorus call', async () => {
  const o = orchestrator(['schema', 'locks']);
  await o.flow.preMessage('one');
  o.chorus.roster = ['schema', 'queues'];
  const plan = await o.flow.preMessage('two');
  expect(plan.contributions.map((c) => c.domain)).toEqual(['schema', 'queues']);
  expect(plan.leftRoster).toEqual(['locks']);
  expect(plan.unanswered).toEqual([]);
  expect([...o.flow.catchUp.known.keys()].sort()).toEqual(['queues', 'schema']);
});

test('no chorus serving: no call, no contributions, nothing recorded as unanswered', async () => {
  const o = orchestrator();
  o.stop();
  const plan = await o.flow.preMessage('one');
  expect(o.chorus.sent).toHaveLength(0);
  expect(plan.contributions).toEqual([]);
  expect(plan.unanswered).toEqual([]);
  const report = await o.flow.postAction({
    turnId: 't',
    observations: [{ tool: 'Write', input: { file_path: 'a.ts' } }],
  });
  expect(report).toMatchObject({ outcomes: [], unanswered: [], findings: [] });
  expect(o.chorus.sent).toHaveLength(0);
});

test('the guard: per-Warden outcomes come from checked, skipped and pending; findings carry their pointer', async () => {
  const o = orchestrator(['schema', 'locks', 'queues', 'cache']);
  o.chorus.guard = {
    schema: ['Look over here: false polymorphism (docs/schema.md) — owner arms'],
    locks: 'skipped',
    queues: 'pending',
  };
  const report = await o.flow.postAction({
    turnId: 't',
    observations: [{ tool: 'Edit', input: { file_path: 'schema.prisma' } }],
  });
  const guard = o.chorus.sent.find((s) => s.operation === 'chorus.guard')!;
  expect(guard.input.domains).toBeUndefined();
  expect(report.wardensChecked).toEqual(['schema', 'cache']);
  expect(report.failed).toEqual(['locks', 'queues']);
  expect(report.outcomes.map((o) => [o.domain, o.outcome])).toEqual([
    ['schema', { status: 'answered', result: 'findings' }],
    ['cache', { status: 'answered', result: 'all-clear' }],
    ['locks', { status: 'not-sent', cause: 'not-held' }],
    ['queues', { status: 'failed', cause: 'provider-error' }],
  ]);
  expect(report.findings[0]!.pointer).toMatchObject({ pointer: 'false polymorphism' });
});

test('a guard call refused is one unanswered call; asked again, it is sent exactly as it was', async () => {
  const o = orchestrator(['schema']);
  o.chorus.refuseNext(1, 'chorus_unavailable');
  const refused = await o.flow.postAction({
    turnId: 't',
    observations: [{ tool: 'Bash', input: { command: 'bun test' } }],
  });
  expect(refused.unanswered).toHaveLength(1);
  expect(refused.unanswered[0]).toMatchObject({ operation: 'chorus.guard', kind: 'not-sent' });
  const again = await o.flow.resendGuard(refused.unanswered[0]!);
  const guards = o.chorus.sent.filter((s) => s.operation === 'chorus.guard');
  expect(guards).toHaveLength(2);
  expect(guards[1]!.input).toEqual(guards[0]!.input);
  expect(again.wardensChecked).toEqual(['schema']);
});

test('a guard whose request the caller refuses is never sent, first time or asked again: one unanswered call', async () => {
  const o = orchestrator(['schema']);
  const onRequest = () => {
    throw Error('the journal is closed');
  };
  const first = await o.flow.postAction(
    { turnId: 't', observations: [{ tool: 'Bash', input: { command: 'bun test' } }] },
    { onRequest },
  );
  expect(first.unanswered).toEqual([
    {
      operation: 'chorus.guard',
      kind: 'not-sent',
      reason: 'the journal is closed',
      request: first.request!,
    },
  ]);
  const again = await o.flow.resendGuard(first.unanswered[0]!, { onRequest });
  // The same call with the same messages; only when it was captured differs.
  const sent = first.unanswered[0]!.request;
  if (sent.status !== 'supplied') throw Error('the first call recorded no request');
  expect(again.unanswered).toMatchObject([
    {
      operation: 'chorus.guard',
      kind: 'not-sent',
      reason: 'the journal is closed',
      request: { status: 'supplied', messages: sent.messages },
    },
  ]);
  expect(o.chorus.sent.filter((s) => s.operation === 'chorus.guard')).toHaveLength(0);
});
