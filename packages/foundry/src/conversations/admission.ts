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
import type { TurnRequest } from '../turns/turn-service';
import { appendConversationPhase, authoredPhase } from './conversation-journal';
import { agentTurns, type ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { takeFloor } from './floor-rules';
import type { JournalPump } from './journal-pump';
import { namedSend } from './named-send';
import { Refusal } from './refusal';
import type { ConversationServiceDeps } from './service-deps';
import { startTurn } from './start-turn';
import {
  type ConversationRecord,
  type ConversationSettings,
  type MemberPlace,
  type MemberPostRecord,
  memberKey,
} from './types';

/** One post as its member sent it. */
interface IncomingPost {
  member: ConversationMember;
  displayName: string;
  postId: string;
  text: string;
  /** Its member's on this conversation: the frame's, or a local member's record. */
  permissions: readonly ConversationPermission[];
  inReplyTo?: string;
  executionId?: string;
  acceptedRevision?: number;
  mayCarry?: MemberPlace[];
}

/** What the admission transaction decided; `admitted` is missing when the post was already here. */
type Decision = { refusal: ThreadRefusal } | { seq: number; admitted?: MemberPostRecord };

/** The post as the journal keeps it: who, what, how it arrives, and what it was admitted under. */
const postRecord = (
  post: IncomingPost,
  arrival: Pick<MemberPostRecord, 'delivery' | 'silent'>,
  commission: 'post' | 'notify' | undefined,
): MemberPostRecord => ({
  postId: post.postId,
  member: post.member,
  memberKey: memberKey(post.member),
  displayName: post.displayName,
  text: post.text,
  ...arrival,
  ...(commission === 'notify' ? { notify: true } : {}),
  ...(post.member.kind === 'signet' ? { permissions: [...post.permissions] } : {}),
  ...(post.member.kind === 'signet' && post.permissions.includes('agent.instruct')
    ? { posts: 'instructions' as const }
    : {}),
  ...(post.executionId ? { executionId: post.executionId } : {}),
  ...(post.acceptedRevision !== undefined ? { acceptedRevision: post.acceptedRevision } : {}),
  ...(post.inReplyTo ? { inReplyTo: post.inReplyTo } : {}),
  ...(post.mayCarry?.length ? { mayCarry: post.mayCarry } : {}),
  ...(arrival.delivery === 'turn' ? { turnId: newId('turn') } : {}),
});

const turnRequest = (threadId: string, post: MemberPostRecord, turnId: string): TurnRequest => ({
  threadId,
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

/**
 * The one admission transaction (§4.2) every member's post goes through, Signet or local. The owner
 * is no member: his words, from any machine, are his own turn.
 */
export class Admission {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly pump: JournalPump,
  ) {}

  /** One post into an open thread: decided in one transaction, then the note or turn it becomes. */
  admitPost(thread: Thread, post: IncomingPost): RelayedOperationOutcomeOf<'thread.prompt'> {
    let decided: Decision;
    try {
      decided = this.deps.store.transaction(() => this.decide(thread, post));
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
  private decide(thread: Thread, post: IncomingPost): Decision {
    const { store } = this.deps;
    const prior = authoredPhase(store, thread.id, 'member-post', post.member, post.postId);
    if (prior) return { seq: store.phaseSeq(prior.id) ?? 0 };
    this.requireGate(thread, post);
    const record = this.threads.record(thread.id);
    const settings = this.rules.settings(thread, record);
    const arrival = this.rules.arrival(record, settings, post.member, post.permissions);

    const depth = this.withinDepth(thread, record, settings, agentTurns(arrival));
    if (!depth) return { refusal: 'conversation_paused' };
    const floor = this.onFloor(thread, record, settings, post);
    if (floor.refusal) return { refusal: floor.refusal };

    if (post.member.kind === 'signet') record.sharedFromSeq ??= store.journalSeq(thread.id);
    const admitted = postRecord(post, arrival, floor.commission);
    const seq = store.phaseSeq(appendConversationPhase(store, thread, 'member-post', admitted))!;
    if (depth.reached) this.rules.pause(thread, record, 'depth');
    else this.threads.save(thread, record);
    // A turn not accepted throws, which takes the post back.
    if (admitted.turnId) startTurn(this.deps, turnRequest(thread.id, admitted, admitted.turnId));
    return { seq, admitted };
  }

  /**
   * A member whose word may not have the agent act freely needs a gate before every tool call
   * (§4.12); a worker without one never hears them, rather than failing at launch.
   */
  private requireGate(thread: Thread, { member, permissions }: IncomingPost): void {
    if (member.kind !== 'signet' || conversationActLevel(permissions) === 'full') return;
    if (this.deps.gatesEachCall?.(thread) !== false) return;
    throw new Refusal(
      'failed',
      `This thread runs on ${thread.meta.worker ?? 'a worker'}, which cannot ask before each tool call, so it takes posts only from members who may have its agent act freely.`,
    );
  }

  /**
   * Whether the post fits the bound (§4.4), and whether it reaches it, which pauses the conversation.
   * With one turn left a post that wakes the agent is refused alone, so a note may still take it.
   */
  private withinDepth(
    thread: Thread,
    record: ConversationRecord,
    settings: ConversationSettings,
    turns: number,
  ): { reached: boolean } | undefined {
    if (this.rules.paused(thread.id, record)) return undefined;
    if (!turns) return { reached: false };
    const depth = this.rules.depth(thread.id, record);
    const after = depth + turns;
    if (after <= settings.maxAgentTurns) return { reached: after === settings.maxAgentTurns };
    if (depth >= settings.maxAgentTurns) this.rules.pause(thread, record, 'depth');
    return undefined;
  }

  private onFloor(
    thread: Thread,
    record: ConversationRecord,
    settings: ConversationSettings,
    post: IncomingPost,
  ): Pick<ReturnType<typeof takeFloor>, 'refusal' | 'commission'> {
    const floor = takeFloor(record, settings, post.member, post.inReplyTo);
    if (floor.refusal) {
      // A conch that lapsed at this admission is the host's now, refused or not.
      if (floor.changed) this.threads.save(thread, record);
      return floor;
    }
    // A reply naming a notify commission whose invitation is gone (expired, already used) would
    // otherwise go public under talk; it never posts (round 5, M1).
    const named = namedSend(this.deps.store, thread.id, post.inReplyTo, post.member);
    if (!floor.commission && named?.commission?.report === 'notify')
      return { refusal: 'not_invited' };
    return floor;
  }

  /** What an admitted post sets off: its thread back from the archive, the pump, the Wardens' pass on a note. */
  private announce(thread: Thread, post: MemberPostRecord): void {
    // An archived thread is revived by an admitted post (a `turn` post was reopened by the turn
    // path already); from here on its live object is the one the runtime runs.
    if (thread.disposed) this.deps.reopen?.(thread.id);
    const live = this.threads.live(thread);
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
