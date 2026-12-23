/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import { agentTurns, type ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { takeFloor } from './floor-rules';
import { hostName } from './host-name';
import { localOf } from './local-member';
import { localMember } from './member-keys';
import { memberDelivery } from './membership';
import type { Mirror } from './mirror';
import { quotedName } from './roster';
import type { ConversationServiceDeps } from './service-deps';
import {
  type ConversationRecord,
  type LocalMemberRecord,
  memberKey,
  type SharedEntryRecord,
} from './types';

/** The turn a local member's agent is woken with, for what its shared thread holds for it. */
function wakeMessage(host: Thread, last: number, addressed: boolean): string {
  const heard = `New in the conversation ${quotedName(hostName(host))} (through entry ${last}); it rides this message. To say something there, call post_to_conversation; what you answer here stays in this thread.`;
  return addressed
    ? `${heard} Something there was sent to you: answer it with post_to_conversation and inReplyTo set to its entry number.`
    : heard;
}

/** Waking local members (§4.9 point 3, §4.11 point 2): the turn that has one answer its shared thread. */
export class LocalWakes {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly mirror: Mirror,
  ) {}

  /**
   * Every pass, not only one that mirrored something: a wake refused earlier (the host's own turn
   * held the live slot, the floor, a pause) is taken up when the host next moves.
   */
  wakeMembers(hostThreadId: string): void {
    for (const local of this.threads.stored(hostThreadId)?.locals ?? [])
      this.wake(hostThreadId, local.threadId);
  }

  /**
   * Wake one local member for what it has not been woken for yet. Never while it runs a turn or is
   * archived. A woken turn that ends looks again.
   */
  wake(hostThreadId: string, memberThreadId: string): void {
    const turns = this.deps.turns();
    const host = this.deps.thread(hostThreadId);
    const member = this.deps.thread(memberThreadId);
    if (!turns || !host || !member || member.disposed || this.threads.closedReason(host)) return;
    const record = this.threads.record(host.id);
    const local = localOf(record, member.id);
    if (!local || this.deps.store.openTurn(member.id)) return;
    const heard = this.heardSinceWoken(host.id, local);
    if (!heard.length) return;
    const addressed = heard.some((entry) => entry.addressed);
    if (!this.mayWake(host, record, local, addressed)) return;
    const last = heard.at(-1)!.hostSeq;
    const accepted = turns.accept({
      threadId: member.id,
      payload: wakeMessage(host, last, addressed),
      origin: {
        member: localMember(host.id),
        displayName: hostName(host),
        postId: `wake:${host.id}:${last}`,
        wake: true,
      },
    });
    if (!accepted.ok) {
      this.deps.log?.(`[Conversations] local member not woken: ${String(accepted.body.error)}`);
      return;
    }
    this.threads.change(host, (latest) => {
      const woken = localOf(latest, member.id);
      if (woken) woken.wokenSeq = last;
    });
  }

  /**
   * What arrived since it was last woken for this thread: a wake never repeats itself, even when a
   * turn didn't take the notes in (stopped, failed, an unwrapped runtime).
   */
  private heardSinceWoken(hostThreadId: string, local: LocalMemberRecord): SharedEntryRecord[] {
    const woken = Math.max(local.fromSeq, local.wokenSeq ?? 0);
    if ((local.mirroredSeq ?? 0) <= woken) return [];
    return this.mirror
      .unheard(local.threadId)
      .filter((entry) => entry.hostThreadId === hostThreadId && entry.hostSeq > woken);
  }

  /**
   * Never while the conversation is paused or an answer would go past its depth bound. A send addressed to it always
   * wakes it; anything else only while it speaks, its posts wake the host, and the floor would
   * admit a post from it now.
   */
  private mayWake(
    host: Thread,
    record: ConversationRecord,
    local: LocalMemberRecord,
    addressed: boolean,
  ): boolean {
    const settings = this.rules.settings(host, record);
    const me = localMember(local.threadId);
    const answer = agentTurns(this.rules.arrival(record, settings, me, local.permissions));
    if (this.rules.paused(host.id, record)) return false;
    if (this.rules.depth(host.id, record) + answer > settings.maxAgentTurns) return false;
    if (addressed) return true;
    return (
      this.rules.voice(record, settings, memberKey(me)) === 'speaking' &&
      memberDelivery(local.permissions) === 'turn' &&
      !takeFloor(record, settings, me, undefined).refusal
    );
  }
}
