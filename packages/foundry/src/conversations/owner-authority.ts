/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */

import { conversationPhasesOf } from './conversation-journal';
import type { ConversationServiceDeps } from './service-deps';

/** A turn paused by more restarts than this is nobody's instruction any more. */
const MAX_RESTARTS = 8;

/** Whether the turn running on a thread is the owner's own word (§4.11 point 4). */
export class OwnerAuthority {
  constructor(private readonly deps: ConversationServiceDeps) {}

  /**
   * Whether the turn running on this thread is the owner's own instruction (§4.11 point 4): he typed
   * the message that opened it, here or from another machine, and it took in no other party's words
   * (notes ride every turn, B1).
   */
  ownerInstructed(threadId: string): boolean {
    const turnId = this.deps.turns()?.runningTurn?.(threadId);
    return (
      !!turnId && this.fromOwner(threadId, turnId, (turn) => this.typedByOwner(threadId, turn))
    );
  }

  /**
   * Whether the running turn is the owner's word, his own message or a schedule he set (its prompt
   * is his, set ahead), with no other party's words in it. Wider than `ownerInstructed`: for what he
   * has already granted to all of Foundry (keychain entries), never for a new decision.
   */
  ownerSet(threadId: string): boolean {
    const turnId = this.deps.turns()?.runningTurn?.(threadId);
    return (
      !!turnId &&
      this.fromOwner(
        threadId,
        turnId,
        (turn) =>
          this.deps.store.scheduledRunOf(turn) !== undefined || this.typedByOwner(threadId, turn),
      )
    );
  }

  /**
   * Whether a turn is his, `opened` by him, with nobody else's words in it. Foundry's continuation of
   * a turn a restart paused carries the paused turn's authority: it resumes his instruction, so it is
   * his only if that turn was (Aron, 2026-11-14).
   */
  private fromOwner(
    threadId: string,
    turnId: string,
    opened: (turnId: string) => boolean,
  ): boolean {
    let turn = turnId;
    for (let restarts = 0; restarts <= MAX_RESTARTS; restarts++) {
      if (this.tookInOthers(threadId, turn)) return false;
      const paused = this.deps.store.restartContinuationOf(turn);
      if (paused === undefined) return opened(turn);
      turn = paused;
    }
    return false;
  }

  private typedByOwner(threadId: string, turnId: string): boolean {
    const seq = this.deps.store.turnMessageSeq(turnId);
    return seq !== undefined && this.deps.store.lastOwnerSeq(threadId, seq) === seq;
  }

  private tookInOthers(threadId: string, turnId: string): boolean {
    return (['member-post-delivered', 'shared-entry-delivered'] as const).some((phase) =>
      conversationPhasesOf(this.deps.store, threadId, phase).some((row) => row.turnId === turnId),
    );
  }
}
