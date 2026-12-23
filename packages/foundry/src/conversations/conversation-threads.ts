/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId, type Thread } from '@inixiative/foundry-core';
import type { ThreadRefusal } from '@inixiative/integrations/contracts';
import type { ConversationServiceDeps } from './service-deps';
import {
  type ConversationControlRecord,
  type ConversationRecord,
  emptyConversation,
  localMemberRecordSchema,
} from './types';

/** The threads this Foundry runs, and each one’s stored conversation record. */
export class ConversationThreads {
  private readonly droppedLocals = new Set<string>();
  private readonly warn = (message: string) => (this.deps.log ?? console.warn)(message);

  constructor(private readonly deps: ConversationServiceDeps) {}

  /** A control row on the host thread: who changed what, shown in the view and reversible. */
  control(thread: Thread, row: ConversationControlRecord): void {
    this.deps.store.appendPhase(thread, {
      id: newId('phase'),
      phase: 'conversation-control',
      turnId: this.deps.store.openTurn(thread.id)?.id ?? null,
      dispatchId: null,
      record: row as unknown as Record<string, unknown>,
    });
  }

  requireThread(threadId: string): Thread {
    const thread = this.deps.thread(threadId);
    if (!thread) throw Error('Thread not found');
    return thread;
  }

  closedReason(thread: Thread | undefined): ThreadRefusal | null {
    // An observed subagent's thread is a record of native work, not a conversation anyone joins.
    if (!thread || thread.meta.spawn?.observed) return 'unknown_thread';
    // An archived thread is not closed to its members: an admitted post brings it back (§4.2,
    // Aron 2026-10-20), when it can be rebuilt. One that can't, or one disposed otherwise (its
    // project removed), is closed.
    if (thread.disposed && !(thread.meta.status === 'archived' && this.deps.canReopen?.(thread.id)))
      return 'thread_closed';
    return null;
  }

  record(threadId: string): ConversationRecord {
    return this.stored(threadId) ?? emptyConversation();
  }

  /**
   * A thread's stored conversation record, its local members read on the way: one stored in another
   * shape (before signet 0.18 they carried `terms`) is dropped, logged once, and must be joined again.
   */
  stored(threadId: string): ConversationRecord | undefined {
    const record = this.deps.store.conversation<ConversationRecord>(threadId);
    if (!record?.locals?.length) return record;
    const locals = record.locals.filter((local) => {
      if (localMemberRecordSchema.safeParse(local).success) return true;
      const name = String((local as { displayName?: unknown }).displayName ?? local.threadId);
      const key = `${threadId}:${String(local.threadId)}`;
      if (!this.droppedLocals.has(key)) {
        this.droppedLocals.add(key);
        this.warn(
          `[conversations] thread ${threadId}: local member ${name} is stored in an older shape and was dropped; join it again`,
        );
      }
      return false;
    });
    return locals.length === record.locals.length ? record : { ...record, locals };
  }

  save(thread: Thread, record: ConversationRecord): void {
    this.deps.store.saveConversation(thread, record);
  }
}
