/**
 * @atlas
 * @kind service
 * @partOf feature:scheduler
 */
import type { ActionQueue, Thread } from '@inixiative/foundry-core';
import type { LocalSessionStore } from '../persistence/local-session-store';
import type { SchedulerDeps } from './scheduler';
import type { ScheduleRunThread } from './types';

/** How long after the owner wrote in a run, or looked at its answer, it counts as in front of him. */
const RUN_WATCH_MS = 30 * 60_000;

/** A run's reply as the schedule's latest result: long enough to read, short enough to list. */
const REPLY_CHARS = 500;

/**
 * The scheduler's reads of its runs' threads (`SchedulerDeps.openRunThreads`, `runThread`,
 * `runReply`), over the viewer's thread directory, the journal and the prompt queue.
 */
export function makeScheduleRunThreads(deps: {
  threads(): Thread[];
  thread(id: string): Thread | undefined;
  store: Pick<
    LocalSessionStore,
    'recentTurnIds' | 'turn' | 'scheduledRunOf' | 'restartContinuationOf' | 'messages'
  >;
  queue?: Pick<ActionQueue, 'pendingCount'>;
  now?: () => number;
}): Pick<SchedulerDeps, 'openRunThreads' | 'runThread' | 'runReply'> {
  const archived = (thread: Thread) => thread.disposed || thread.meta.status === 'archived';
  return {
    openRunThreads: () =>
      deps.threads().flatMap((thread) => {
        const scheduleId = thread.meta.scheduledBy?.scheduleId;
        if (!scheduleId || thread.meta.parentThreadId || archived(thread)) return [];
        return [{ threadId: thread.id, scheduleId }];
      }),
    runThread: (threadId): ScheduleRunThread | undefined => {
      const thread = deps.thread(threadId);
      if (!thread) return undefined;
      const lastTurnId = deps.store.recentTurnIds(threadId, 1)[0];
      const lastTurn = lastTurnId ? deps.store.turn(lastTurnId) : undefined;
      const status = thread.meta.agentStatus;
      const asking = deps.queue?.pendingCount(threadId)
        ? 'prompt'
        : (status?.state ?? (lastTurn?.status === 'failed' ? 'failed' : undefined));
      // The owner's own turn: neither the schedule's prompt nor a restart's continuation.
      const ownerTurn =
        lastTurnId &&
        !deps.store.scheduledRunOf(lastTurnId) &&
        !deps.store.restartContinuationOf(lastTurnId);
      const lookedAt = Math.max(
        thread.meta.seenAt ?? 0,
        ownerTurn ? (lastTurn?.endedAt ?? lastTurn?.startedAt ?? 0) : 0,
      );
      return {
        archived: archived(thread),
        ...(asking ? { asking } : {}),
        ...(status?.text ? { statusText: status.text } : {}),
        watched: (deps.now?.() ?? Date.now()) - lookedAt < RUN_WATCH_MS,
      };
    },
    runReply: (threadId) => {
      const last = deps.store.messages(threadId, 1)[0];
      if (last?.actor !== 'agent' || last.kind !== 'text') return undefined;
      const text = last.content.trim();
      return text.length > REPLY_CHARS ? `${text.slice(0, REPLY_CHARS - 1)}…` : text || undefined;
    },
  };
}
