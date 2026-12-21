/**
 * @atlas
 * @kind service
 * @partOf primitive:journal
 */
import type { EventStream, Thread } from '@inixiative/foundry-core';
import type { ThreadRuntime, ThreadRuntimeManager } from '../agents/thread-runtime';
import type { LocalSessionStore } from './local-session-store';

/**
 * Connects every runtime's phase records (advice, guard request and outcome, handoffs, gates) to the
 * local journal, and rebuilds each thread's catch-up cursors from its advice rows when its runtime
 * attaches. A record the journal refuses is reported and thrown back to the runtime, which records
 * the failure; the thread keeps working.
 */
export class PhasePersistence {
  private readonly detach: () => void;

  constructor(
    manager: ThreadRuntimeManager,
    store: LocalSessionStore,
    events: EventStream,
    threads: Thread[],
  ) {
    const notify = (runtime: ThreadRuntime, turnId: string | null, outcome: 'durable' | 'failed') =>
      events.push({
        kind: 'journal',
        threadId: runtime.thread.id,
        projectId: runtime.thread.meta.projectId,
        turnId,
        scope: 'phase',
        outcome,
        timestamp: Date.now(),
      });
    const restore = (runtime: ThreadRuntime) => {
      // why: a catch-up cursor that can't be rebuilt only costs a missed delta, never the thread.
      try {
        runtime.flowOrchestrator.catchUp.restore(
          store.phaseHistory(runtime.thread.id, { phase: 'advice', limit: 5000 }),
        );
      } catch (error) {
        events.pushError(
          `catch-up:${runtime.thread.id}`,
          `Warden catch-up not restored: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    this.detach = manager.setPhaseJournal((runtime, { node, ...record }) => {
      try {
        store.appendPhase(node ?? runtime.thread, record);
      } catch (error) {
        notify(runtime, record.turnId, 'failed');
        events.pushError(
          `phase:${runtime.thread.id}`,
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      }
      notify(runtime, record.turnId, 'durable');
    }, restore);
    for (const thread of threads) {
      const runtime = manager.get(thread.id);
      if (runtime && !runtime.disposed) restore(runtime);
    }
    store.onClose(this.detach);
  }
}
