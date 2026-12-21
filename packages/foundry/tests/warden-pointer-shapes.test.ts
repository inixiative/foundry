import { expect, test } from 'bun:test';
import { ContextStack, SignalBus } from '@inixiative/foundry-core';
import { FlowOrchestrator } from '../src/agents/flow-orchestrator';
import { Librarian } from '../src/agents/librarian';
import {
  CHOOSE_ONE_CAVEAT,
  MAX_POINTER_NAMES,
  parseWardenPointer,
} from '../src/agents/warden-pointer';
import { fakeChorus } from './helpers/fake-chorus';

// The classifier contract (Aron, 2026-10-17): a Warden judges only relevance and likelihood. Its
// remarks are a ranked pointer, a choose-one sibling set, or a class, at most three names, each with
// where it is written and one line that tells it apart. Nothing it returns says whether to use anything.

const LOCK =
  'Look over here: createLock (CONCURRENCY.md § Distributed Lock) — exclusion across instances.';
const QUEUE =
  'Less likely: makeSerializedQueue (QUEUES.md § Serialized) — ordering, not exclusion.';
const ROW =
  'Less likely: db.findForUpdate (CONCURRENCY.md § Row locks) — one row, inside a transaction.';

test('a ranked pointer: the top name with its why, then the less likely ones with what tells them apart', () => {
  expect(parseWardenPointer([LOCK, QUEUE, ROW])).toEqual({
    relevant: true,
    shape: 'ranked',
    pointer: 'createLock',
    where: 'CONCURRENCY.md § Distributed Lock',
    why: 'exclusion across instances.',
    level: 'exact',
    candidates: [
      {
        name: 'makeSerializedQueue',
        where: 'QUEUES.md § Serialized',
        note: 'ordering, not exclusion.',
      },
      {
        name: 'db.findForUpdate',
        where: 'CONCURRENCY.md § Row locks',
        note: 'one row, inside a transaction.',
      },
    ],
  });
  // A name past three is counted, never kept or silently dropped; so is a remark that fits no line.
  const over = parseWardenPointer([
    LOCK,
    QUEUE,
    ROW,
    'Less likely: claimLane (LANES.md) — supersede.',
  ]);
  expect(over.candidates).toHaveLength(MAX_POINTER_NAMES - 1);
  expect(over.unparsed).toBe(1);
  expect(parseWardenPointer([LOCK, 'Use it instead of SET NX.']).unparsed).toBe(1);
  // "Less likely" before the top line: the shape opens at the first pointer line, the stray is counted.
  expect(parseWardenPointer([QUEUE, LOCK])).toMatchObject({ pointer: 'createLock', unparsed: 1 });
  // Parentheses inside the location, a dash in the name's note, a hyphen as the separator.
  expect(
    parseWardenPointer(
      'Look over here: claimLane (CONCURRENCY.md, Supersede Lanes (claimLane / watchLane)) - latest wins',
    ),
  ).toMatchObject({
    pointer: 'claimLane',
    where: 'CONCURRENCY.md, Supersede Lanes (claimLane / watchLane)',
    why: 'latest wins',
  });
  // A name written as a call keeps its parentheses; the location is the next group.
  expect(
    parseWardenPointer('Look over here: db.findForUpdate() (DATABASE.md § Row Locks) — one row'),
  ).toMatchObject({
    pointer: 'db.findForUpdate()',
    where: 'DATABASE.md § Row Locks',
    why: 'one row',
  });
  expect(parseWardenPointer('Look over here: createLock — exclusion')).toMatchObject({
    pointer: 'createLock',
    why: 'exclusion',
  });
});

test('a choose-one set: the fixed caveat, then each sibling with its distinction, on the candidates rung', () => {
  const set = [
    `Choose one: ${CHOOSE_ONE_CAVEAT}`,
    'createLock (CONCURRENCY.md § Distributed Lock) — exclusion across instances',
    'makeSerializedQueue (QUEUES.md § Serialized) — ordering of jobs',
    'db.findForUpdate (CONCURRENCY.md § Row locks) — one row in a transaction',
  ];
  expect(parseWardenPointer(set)).toEqual({
    relevant: true,
    shape: 'choose-one',
    pointer: 'createLock, makeSerializedQueue, db.findForUpdate',
    level: 'candidates',
    candidates: [
      {
        name: 'createLock',
        where: 'CONCURRENCY.md § Distributed Lock',
        note: 'exclusion across instances',
      },
      { name: 'makeSerializedQueue', where: 'QUEUES.md § Serialized', note: 'ordering of jobs' },
      {
        name: 'db.findForUpdate',
        where: 'CONCURRENCY.md § Row locks',
        note: 'one row in a transaction',
      },
    ],
  });
  // Capped at three, the excess counted; a header with no members is relevant with no level.
  const four = parseWardenPointer([...set, 'claimLane (LANES.md) — latest wins']);
  expect(four.candidates).toHaveLength(3);
  expect(four.unparsed).toBe(1);
  expect(parseWardenPointer(`Choose one: ${CHOOSE_ONE_CAVEAT}`)).toEqual({
    relevant: true,
    shape: 'choose-one',
    candidates: [],
  });
});

test('the class rung and non-pointers', () => {
  expect(
    parseWardenPointer('Look over here: the primitives listed under locks (CONCURRENCY.md)'),
  ).toMatchObject({ shape: 'ranked', level: 'class' });
  expect(parseWardenPointer('Use createLock instead of SET NX.')).toEqual({ relevant: false });
  expect(parseWardenPointer([])).toEqual({ relevant: false });
});

test('no field of the parsed pointer is a verdict', () => {
  const fields = new Set<string>();
  for (const remarks of [
    [LOCK, QUEUE],
    [`Choose one: ${CHOOSE_ONE_CAVEAT}`, 'a (x) — y', 'b (z) — w'],
  ])
    for (const key of Object.keys(parseWardenPointer(remarks))) fields.add(key);
  expect([...fields].sort()).toEqual(
    ['candidates', 'level', 'pointer', 'relevant', 'shape', 'where', 'why'].sort(),
  );
});

test("a Warden's pointer is read over all its remarks, in the chorus's advice and in its guard", async () => {
  const signals = new SignalBus(0);
  const stack = new ContextStack([]);
  const librarian = new Librarian({ stack, signals });
  const chorus = fakeChorus(['concurrency-locks']);
  const flow = new FlowOrchestrator({ stack, signals, librarian, chorus: () => chorus.remote });
  try {
    chorus.speak['concurrency-locks'] = [LOCK, QUEUE];
    const plan = await flow.preMessage("Add a new lock table; don't use createLock");
    expect(plan.contributions[0]!.pointer).toMatchObject({
      shape: 'ranked',
      pointer: 'createLock',
      candidates: [{ name: 'makeSerializedQueue' }],
    });
    chorus.guard['concurrency-locks'] = [
      `Choose one: ${CHOOSE_ONE_CAVEAT}`,
      'createLock (CONCURRENCY.md) — exclusion',
    ];
    const guarded = await flow.postAction({
      turnId: 't1',
      observations: [{ tool: 'Write', input: { text: 'SET NX' } }],
    });
    expect(guarded.outcomes[0]!.outcome.status).toBe('answered');
    expect(guarded.findings[0]!.pointer).toMatchObject({
      shape: 'choose-one',
      level: 'candidates',
    });
    expect(guarded.findings[1]!.pointer).toBeUndefined();
  } finally {
    flow.dispose();
    librarian.dispose();
  }
});
