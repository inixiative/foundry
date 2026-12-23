/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId, type Thread } from '@inixiative/foundry-core';
import {
  type ConversationMember,
  type ConversationPermission,
  conversationActLevel,
  type RelayedOperationOutcomeOf,
  type ThreadRefusal,
} from '@inixiative/integrations/contracts';
import { relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import { appendConversationPhase, authoredPhase } from './conversation-journal';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { takeFloor } from './floor-rules';
import type { JournalPump } from './journal-pump';
import { memberDelivery } from './membership';
import { namedSend } from './named-send';
import { Refusal } from './refusal';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type MemberPostRecord, memberKey } from './types';

/** One post as its member sent it. */
interface IncomingPost {
  member: ConversationMember;
  displayName: string;
  postId: string;
  text: string;
  permissions: readonly ConversationPermission[];
  inReplyTo?: string;
  executionId?: string;
  acceptedRevision?: number;
}

/** What the admission transaction decided; `admitted` is missing when the post was already here. */
type Decision = { refusal: ThreadRefusal } | { seq: number; admitted?: MemberPostRecord };

/** The one admission transaction (§4.2) every member’s post goes through, Signet or local. */
export class Admission {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly pump: JournalPump,
  ) {}

  /**
   * One post into an open thread, from any member (a Signet's frame, or a local member's answer): the
   * one admission transaction (§4.2), then the note or turn it becomes. `permissions` are the
   * member's on this conversation: the frame's, or a local member's record.
   */
  admitPost(thread: Thread, post: IncomingPost): RelayedOperationOutcomeOf<'thread.prompt'> {
    const outside = post.member.kind === 'signet' && !this.signets.isOwnerSignet(post.member.id);
    // A member whose word may not have the agent act freely needs a gate before every tool call
    // (§4.12); a worker without one never hears them, rather than failing at launch.
    if (
      outside &&
      conversationActLevel(post.permissions) !== 'full' &&
      this.deps.gatesEachCall?.(thread) === false
    )
      return relayedOperationRefusal(
        'failed',
        `This thread runs on ${thread.meta.worker ?? 'a worker'}, which cannot ask before each tool call, so it takes posts only from members who may have its agent act freely.`,
      );
    let decided: Decision;
    try {
      decided = this.deps.store.transaction(() => this.decide(thread, post, outside));
    } catch (error) {
      if (error instanceof Refusal) return relayedOperationRefusal(error.refusal, error.message);
      throw error;
    }
    if ('refusal' in decided) {
      this.deps.changed?.(thread.id);
      return relayedOperationRefusal(decided.refusal);
    }
    if (decided.admitted) this.announce(thread, decided.admitted);
    return relayedOperationResult({
      accepted: true as const,
      journalSeq: decided.seq,
      duplicate: !decided.admitted,
    });
  }

  /** Inside the admission transaction: refused, already here, or recorded (and its turn accepted). */
  private decide(thread: Thread, post: IncomingPost, outside: boolean): Decision {
    const prior = authoredPhase(
      this.deps.store,
      thread.id,
      'member-post',
      post.member,
      post.postId,
    );
    if (prior) return { seq: this.deps.store.phaseSeq(prior.id) ?? 0 };
    const record = this.threads.record(thread.id);
    const settings = this.rules.settings(thread, record);
    if (this.rules.paused(thread.id, record)) return { refusal: 'conversation_paused' };
    // A post that wakes the agent is two agent turns: the member's, and the agent's answer. A
    // post that would go past the bound is refused, and the conversation pauses.
    const depth = this.rules.depth(thread.id, record);
    // A listening host agent hears everything and is woken by nothing: a post is a note (§4.9
    // M7, §4.11 point 1).
    const hostListening = this.rules.voice(record, settings, 'host') === 'listening';
    const delivery = hostListening ? 'note' : memberDelivery(post.permissions);
    const after = depth + (delivery === 'turn' ? 2 : 1);
    if (after > settings.maxAgentTurns) {
      // At the bound the conversation pauses; a `turn` post with one turn left is refused
      // alone, so a note may still take that turn.
      if (depth >= settings.maxAgentTurns) this.rules.pause(thread, record, 'depth');
      return { refusal: 'conversation_paused' };
    }
    const floor = takeFloor(record, settings, post.member, post.inReplyTo);
    if (floor.refusal) {
      // A conch that lapsed at this admission is the host's now, refused or not.
      if (floor.changed) this.threads.save(thread, record);
      return { refusal: floor.refusal };
    }
    // A reply naming a notify commission whose invitation is gone (expired, already used) would
    // otherwise go public under talk; it never posts (round 5, M1).
    if (
      !floor.commission &&
      namedSend(this.deps.store, thread.id, post.inReplyTo, post.member)?.commission?.report ===
        'notify'
    )
      return { refusal: 'not_invited' };
    if (record.sharedFromSeq === undefined && outside)
      record.sharedFromSeq = this.deps.store.journalSeq(thread.id);
    const admitted: MemberPostRecord = {
      postId: post.postId,
      member: post.member,
      memberKey: memberKey(post.member),
      displayName: post.displayName,
      text: post.text,
      delivery,
      // People talking while the agents listen spend no agent turns; an agent's post always does.
      ...(hostListening && post.member.kind === 'signet' ? { silent: true } : {}),
      ...(floor.commission === 'notify' ? { notify: true } : {}),
      ...(outside && post.permissions.includes('agent.instruct')
        ? { posts: 'instructions' as const }
        : {}),
      ...(post.executionId ? { executionId: post.executionId } : {}),
      ...(post.acceptedRevision !== undefined ? { acceptedRevision: post.acceptedRevision } : {}),
      ...(post.member.kind === 'signet' ? { permissions: [...post.permissions] } : {}),
      ...(post.inReplyTo ? { inReplyTo: post.inReplyTo } : {}),
      ...(delivery === 'turn' ? { turnId: newId('turn') } : {}),
    };
    const { store } = this.deps;
    const seq = store.phaseSeq(appendConversationPhase(store, thread, 'member-post', admitted))!;
    if (after >= settings.maxAgentTurns) this.rules.pause(thread, record, 'depth');
    else this.threads.save(thread, record);
    if (admitted.turnId) this.startTurn(thread, admitted, admitted.turnId);
    return { seq, admitted };
  }

  /** Accept an admitted post on the thread's turn path; a turn not accepted takes the post back. */
  private startTurn(thread: Thread, post: MemberPostRecord, turnId: string): void {
    const turns = this.deps.turns();
    if (!turns) throw new Refusal('failed', 'This Foundry takes no turns now');
    const accepted = turns.accept({
      threadId: thread.id,
      turnId,
      payload: post.text,
      origin: {
        member: post.member,
        displayName: post.displayName,
        postId: post.postId,
        ...(post.posts ? { posts: post.posts } : {}),
        ...(post.executionId ? { executionId: post.executionId } : {}),
      },
    });
    if (!accepted.ok)
      // Closed was decided before; a 409 here is a busy host (live capacity), not a closed thread.
      throw new Refusal(
        accepted.status === 404 ? 'unknown_thread' : 'failed',
        String(accepted.body.error ?? 'The turn was not accepted'),
      );
  }

  /** What an admitted post sets off: its thread back from the archive, the pump, the Wardens' pass on a note. */
  private announce(thread: Thread, post: MemberPostRecord): void {
    // An archived thread is revived by an admitted post (a `turn` post was reopened by the turn
    // path already); from here on its live object is the one the runtime runs.
    if (thread.disposed) this.deps.reopen?.(thread.id);
    const live = this.deps.thread(thread.id) ?? thread;
    this.pump.pump(thread.id);
    this.deps.journalChanged?.(live);
    this.deps.changed?.(thread.id);
    // A note is content the thread takes in: the chorus is asked between turns (§4.2, the
    // `consumed` moment), and what it says rides the next turn with the note.
    if (post.delivery !== 'note' || live.disposed) return;
    void live.signals
      .emit({
        id: newId('sig-member-post'),
        kind: 'member_post',
        source: `conversation:${post.memberKey}`,
        // Ids only: the bus reaches the Librarian's thread-state, which must never carry member
        // text. The runtime reads the labelled post through the wrapper (`notePost`).
        content: { threadId: thread.id, member: post.member, postId: post.postId },
        timestamp: Date.now(),
      })
      .catch((error: unknown) =>
        this.deps.log?.(
          `[Conversations] Warden pass on a member note not started: ${(error as Error).message}`,
        ),
      );
  }
}
