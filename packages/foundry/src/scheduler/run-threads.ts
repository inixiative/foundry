/**
 * @atlas
 * @kind service
 * @partOf feature:scheduler
 */
import type { ActionQueue, Thread } from '@inixiative/foundry-core';
import type { LocalSessionStore } from '../persistence/local-session-store';
import type { SchedulerDeps } from './scheduler';
import type { ScheduleRunThread } from './types';

/** How long after the owner's own turn in a run ended it still counts as in front of him. */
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
    | 'recentTurnIds'
    | 'turn'
    | 'scheduledRunOf'
    | 'restartContinuationOf'
    | 'messages'
    | 'unsettledAdmissions'
  >;
  queue?: Pick<ActionQueue, 'pendingCount'>;
  /** Is this thread open in a viewer right now? */
  threadOpen?: (threadId: string) => boolean;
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
      // A turn that ended without finishing (failed, interrupted, or accepted and lost to a
      // restart) is a run that went wrong, not a clean one.
      const broke =
        lastTurn?.status === 'failed' ||
        lastTurn?.status === 'interrupted' ||
        deps.store.unsettledAdmissions(threadId).length > 0;
      const asking = deps.queue?.pendingCount(threadId)
        ? 'prompt'
        : (status?.state ?? (broke ? 'failed' : undefined));
      const statusText = status?.text ?? thread.meta.done?.text;
      // The owner's own turn: neither the schedule's prompt nor a restart's continuation.
      const ownerTurn =
        !!lastTurnId &&
        !deps.store.scheduledRunOf(lastTurnId) &&
        !deps.store.restartContinuationOf(lastTurnId);
      const ownerTurnEnded = ownerTurn ? (lastTurn?.endedAt ?? lastTurn?.startedAt) : undefined;
      return {
        archived: archived(thread),
        ...(asking ? { asking } : {}),
        ...(statusText ? { statusText } : {}),
        ...(ownerTurn ? { engaged: true } : {}),
        watched:
          (deps.threadOpen?.(threadId) ?? false) ||
          (ownerTurnEnded !== undefined &&
            (deps.now?.() ?? Date.now()) - ownerTurnEnded < RUN_WATCH_MS),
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
