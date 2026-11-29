import { describe, expect, test } from 'bun:test';
import { ContextStack, Thread } from '@inixiative/foundry-core';
import type { StoredTurn, UnsettledAdmission } from '../src/persistence/local-session-store';
import { makeScheduleRunThreads } from '../src/scheduler/run-threads';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const SCHEDULED = { scheduleId: 'digest', runId: `schedule:digest:${NOW}`, dueAt: NOW };
const UNSETTLED: UnsettledAdmission = {
  admissionId: 'adm',
  turnId: 'a',
  main: true,
  admittedAt: NOW,
};

type Journal = {
  turns: StoredTurn[];
  scheduled?: string[];
  continuations?: string[];
  unsettled?: number;
};

const runThreads = (journal: Journal, opts: { open?: boolean } = {}) => {
  const thread = new Thread('run-1', new ContextStack(), { description: '', cwd: '/tmp' });
  thread.meta.scheduledBy = SCHEDULED;
  const reads = makeScheduleRunThreads({
    threads: () => [thread],
    thread: (id) => (id === thread.id ? thread : undefined),
    store: {
      recentTurnIds: (_threadId, limit) =>
        journal.turns
          .map((turn) => turn.id)
          .reverse()
          .slice(0, limit),
      turn: (id) => journal.turns.find((turn) => turn.id === id),
      scheduledRunOf: (turnId) => (journal.scheduled?.includes(turnId) ? 'digest' : undefined),
      restartContinuationOf: (turnId) =>
        journal.continuations?.includes(turnId) ? 'paused-turn' : undefined,
      messages: () => [],
      unsettledAdmissions: () => Array.from({ length: journal.unsettled ?? 0 }, () => UNSETTLED),
    },
    threadOpen: () => opts.open ?? false,
    now: () => NOW,
  });
  return { thread, reads };
};

const turn = (
  id: string,
  status: StoredTurn['status'],
  endedAt = NOW - 2 * 60 * MIN,
): StoredTurn => ({
  id,
  threadId: 'run-1',
  status,
  startedAt: endedAt - MIN,
  endedAt,
});

describe('A run thread as the scheduler reads it', () => {
  test('a clean scheduled run asks nothing and is not watched', () => {
    const { reads } = runThreads({ turns: [turn('a', 'completed')], scheduled: ['a'] });
    expect(reads.runThread('run-1')).toEqual({ archived: false, watched: false });
  });

  test('a run whose last turn failed, was interrupted or was lost reads as failed', () => {
    for (const status of ['failed', 'interrupted'] as const) {
      const { reads } = runThreads({ turns: [turn('a', status)], scheduled: ['a'] });
      expect(reads.runThread('run-1')?.asking).toBe('failed');
    }
    const { reads } = runThreads({
      turns: [turn('a', 'completed')],
      scheduled: ['a'],
      unsettled: 1,
    });
    expect(reads.runThread('run-1')?.asking).toBe('failed');
  });

  test("the agent's own status wins over a broken turn, and its done text is the result", () => {
    const failed = runThreads({ turns: [turn('a', 'failed')], scheduled: ['a'] });
    failed.thread.meta.agentStatus = { state: 'needs-you', text: 'pick a branch', at: NOW };
    expect(failed.reads.runThread('run-1')).toMatchObject({
      asking: 'needs-you',
      statusText: 'pick a branch',
    });
    const done = runThreads({ turns: [turn('a', 'completed')], scheduled: ['a'] });
    done.thread.meta.done = { kind: 'milestone', text: '3 new issues triaged', at: NOW };
    expect(done.reads.runThread('run-1')?.statusText).toBe('3 new issues triaged');
  });

  test('a run open in a viewer is watched', () => {
    const { reads } = runThreads(
      { turns: [turn('a', 'completed')], scheduled: ['a'] },
      { open: true },
    );
    expect(reads.runThread('run-1')?.watched).toBe(true);
  });

  test("the owner's own turn engages the run, and keeps it watched for 30 minutes after it ends", () => {
    const recent = runThreads({
      turns: [turn('a', 'completed'), turn('b', 'completed', NOW - 10 * MIN)],
      scheduled: ['a'],
    });
    expect(recent.reads.runThread('run-1')).toMatchObject({ engaged: true, watched: true });
    const old = runThreads({
      turns: [turn('a', 'completed'), turn('b', 'completed', NOW - 31 * MIN)],
      scheduled: ['a'],
    });
    expect(old.reads.runThread('run-1')).toMatchObject({ engaged: true, watched: false });
  });

  test("a restart's continuation is not the owner's turn", () => {
    const { reads } = runThreads({
      turns: [turn('a', 'completed'), turn('b', 'completed', NOW - MIN)],
      scheduled: ['a'],
      continuations: ['b'],
    });
    const run = reads.runThread('run-1');
    expect(run?.engaged).toBeUndefined();
    expect(run?.watched).toBe(false);
  });
});
