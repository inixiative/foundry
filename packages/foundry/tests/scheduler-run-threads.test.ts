import { afterEach, describe, expect, test } from 'bun:test';
import { ContextStack, Thread } from '@inixiative/foundry-core';
import { LocalSessionStore } from '../src/persistence/local-session-store';
import { makeScheduleRunThreads } from '../src/scheduler/run-threads';

const MIN = 60_000;
const stores: LocalSessionStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function runThreads(open = false) {
  const store = new LocalSessionStore(':memory:');
  stores.push(store);
  const thread = new Thread('run-1', new ContextStack(), { description: '', cwd: '/tmp' });
  const dueAt = Date.now();
  thread.meta.scheduledBy = { scheduleId: 'digest', runId: `schedule:digest:${dueAt}`, dueAt };
  store.beginTurn(thread, 'a', 'run digest', {
    origin: { schedule: true, member: { id: 'schedule:digest' } },
  });
  let now = dueAt;
  const reads = makeScheduleRunThreads({
    threads: () => [thread],
    thread: (id) => (id === thread.id ? thread : undefined),
    store,
    threadOpen: () => open,
    now: () => now,
  });
  const complete = (id: string) => {
    store.completeTurn(
      thread,
      id,
      'done',
      {},
      {
        id: `trace-${id}`,
        messageId: id,
        startedAt: dueAt,
        root: {},
        spans: [],
        summary: { id: `trace-${id}` },
      },
    );
  };
  const read = (at = Date.now()) => {
    now = at;
    return reads.runThread(thread.id);
  };
  return { thread, store, complete, read };
}

describe('A run thread as the scheduler reads it', () => {
  test('a clean scheduled run asks nothing and is not watched', () => {
    const { complete, read } = runThreads();
    complete('a');
    expect(read()).toEqual({ archived: false, watched: false });
  });

  test('a run whose last turn failed, was interrupted or was lost reads as failed', () => {
    const failed = runThreads();
    failed.store.failTurn(failed.thread, 'a', 'error');
    expect(failed.read()?.asking).toBe('failed');
    const interrupted = runThreads();
    interrupted.complete('a');
    interrupted.store.startObservedTurn(interrupted.thread, 'b', 'wake', 'job');
    interrupted.store.recoverInterrupted();
    expect(interrupted.store.turn('b')?.status).toBe('interrupted');
    expect(interrupted.read()?.asking).toBe('failed');
    const lost = runThreads();
    lost.complete('a');
    lost.store.unsettledAdmissions = () => [
      { admissionId: 'adm', turnId: 'a', main: true, admittedAt: Date.now() },
    ];
    expect(lost.read()?.asking).toBe('failed');
  });

  test("the agent's own status wins over a broken turn, and its done text is the result", () => {
    const failed = runThreads();
    failed.store.failTurn(failed.thread, 'a', 'error');
    failed.thread.meta.agentStatus = { state: 'needs-you', text: 'pick a branch', at: Date.now() };
    expect(failed.read()).toMatchObject({ asking: 'needs-you', statusText: 'pick a branch' });
    const done = runThreads();
    done.complete('a');
    done.thread.meta.done = { kind: 'milestone', text: '3 new issues triaged', at: Date.now() };
    expect(done.read()?.statusText).toBe('3 new issues triaged');
  });

  test('a run open in a viewer is watched', () => {
    const { complete, read } = runThreads(true);
    complete('a');
    expect(read()?.watched).toBe(true);
  });

  test("the owner's own turn engages the run and keeps it watched for 30 minutes", () => {
    const { store, thread, complete, read } = runThreads();
    complete('a');
    store.beginTurn(thread, 'b', 'check the branch');
    complete('b');
    const ended = store.turn('b')!.endedAt!;
    expect(read(ended + 30 * MIN - 1)).toMatchObject({ engaged: true, watched: true });
    expect(read(ended + 30 * MIN)).toMatchObject({ engaged: true, watched: false });
  });

  for (const replied of [false, true]) {
    test(`a wake, restart or member post preserves owner engagement (${replied}) without renewing the watch`, () => {
      const { store, thread, complete, read } = runThreads();
      complete('a');
      if (replied) {
        store.beginTurn(thread, 'b', 'check the branch');
        complete('b');
      }
      store.startObservedTurn(thread, 'c', 'background job finished', 'job');
      store.endObservedTurn(thread, 'c', 'failed', 'failed');
      const expected = { archived: false, watched: false, ...(replied ? { engaged: true } : {}) };
      expect(read()).toEqual({ ...expected, asking: 'failed' });
      thread.meta.agentStatus = { state: 'needs-you', text: 'pick a branch', at: Date.now() };
      store.beginTurn(thread, 'd', 'continue', {
        origin: { restart: true, member: { id: 'restart:c' } },
      });
      complete('d');
      expect(read()).toEqual({ ...expected, asking: 'needs-you', statusText: 'pick a branch' });
      store.beginTurn(thread, 'e', 'reply from a member', { origin: { member: { id: 'peer' } } });
      complete('e');
      expect(read()).toEqual({ ...expected, asking: 'needs-you', statusText: 'pick a branch' });
      store.beginTurn(thread, 'f', 'use main');
      complete('f');
      expect(read()).toMatchObject({ engaged: true, watched: true });
    });
  }
});
