/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */

import { conversationPhasesOf } from './conversation-journal';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';

/** Whether the turn running on a thread is the owner’s own word (§4.11 point 4). */
export class OwnerAuthority {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly signets: SignetMembers,
  ) {}

  /**
   * Whether the turn running on this thread is the owner's own instruction (§4.11 point 4): he typed
   * the message that opened it, and it took in no other party's words (notes ride every turn, B1).
   * His own remote client's posts are his.
   */
  ownerInstructed(threadId: string): boolean {
    const turnId = this.deps.turns()?.runningTurn?.(threadId);
    return turnId ? this.instructedByOwner(threadId, turnId) : false;
  }

  /**
   * Whether the running turn is the owner's word, his own message or a schedule he set (its prompt
   * is his, set ahead), with no other party's words in it. Wider than `ownerInstructed`: for what he
   * has already granted to all of Foundry (keychain entries), never for a new decision.
   */
  ownerSet(threadId: string): boolean {
    const turnId = this.deps.turns()?.runningTurn?.(threadId);
    return turnId ? this.instructedByOwner(threadId, turnId, 0, true) : false;
  }

  /**
   * One turn's owner authority. Foundry's continuation of a turn a restart paused carries the paused
   * turn's: it resumes his instruction, so it is his only if that turn was (Aron, 2026-11-14).
   */
  private instructedByOwner(
    threadId: string,
    turnId: string,
    depth = 0,
    scheduled = false,
  ): boolean {
    const paused = this.deps.store.restartContinuationOf(turnId);
    if (paused !== undefined) {
      if (depth >= 8 || !this.instructedByOwner(threadId, paused, depth + 1, scheduled))
        return false;
    } else if (!(scheduled && this.deps.store.scheduledRunOf(turnId) !== undefined)) {
      const seq = this.deps.store.turnMessageSeq(turnId);
      if (seq === undefined || this.deps.store.lastOwnerSeq(threadId, seq) !== seq) return false;
    }
    const { store } = this.deps;
    const foreign = conversationPhasesOf(store, threadId, 'member-post-delivered')
      .filter((row) => row.turnId === turnId)
      .some(({ record }) => !this.signets.isOwnerKey(record.memberKey));
    const mirrored = conversationPhasesOf(store, threadId, 'shared-entry-delivered').some(
      (row) => row.turnId === turnId,
    );
    return !foreign && !mirrored;
  }
}
