/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { LocalSessionStore } from '../persistence/local-session-store';
import type { TurnOrigin } from '../turns/turn-service';
import {
  type ConversationPhaseRow,
  conversationPhaseRecordOf,
  conversationPhasesOf,
  journalEntryAt,
} from './conversation-journal';
import type { LocalMembers } from './local-members';
import { postKey } from './member-posts';
import {
  type ConversationPhase,
  type MemberPlace,
  type MemberPostRecord,
  memberKey,
  type SharedEntryRecord,
} from './types';
import { sharedEntryKey } from './view';

/** Where words came from (§4.12), followed back through the turns and the posts that relayed them. */
export class TurnTrace {
  readonly posts: Array<{ threadId: string; post: MemberPostRecord }> = [];
  /** Conversations some of the words were relayed from, by a member that hears all of them. */
  readonly conversations = new Set<string>();
  /** The outside members a relayed post may carry, as they were when it was posted. */
  readonly carried: MemberPlace[] = [];
  private readonly turns = new Set<string>();
  private readonly read = new Map<string, unknown>();

  constructor(
    private readonly store: LocalSessionStore,
    private readonly locals: LocalMembers,
  ) {}

  /** The words a turn took in. */
  turn(threadId: string, turnId: string): void {
    const turn = `${threadId}:${turnId}`;
    if (this.turns.has(turn)) return;
    this.turns.add(turn);
    for (const post of this.postsTakenIn(threadId, turnId)) this.post(threadId, post);
    for (const entry of this.entriesHeard(threadId, turnId)) this.entry(entry);
    // Foundry's continuation of a turn a restart paused carries that turn's actors, as it carries
    // its authority (`OwnerAuthority`).
    const paused = this.store.restartContinuationOf(turnId);
    if (paused !== undefined) this.turn(threadId, paused);
  }

  /** What a local member may say: it is the owner's agent, but it hears every conversation it is in. */
  localMember(memberThreadId: string): void {
    for (const host of this.locals.hostsOf(memberThreadId)) this.conversations.add(host);
  }

  private post(threadId: string, post: MemberPostRecord): void {
    this.posts.push({ threadId, post });
    if (post.member.kind !== 'local') return;
    this.conversations.add(threadId);
    this.localMember(post.member.id);
    this.carried.push(...(post.mayCarry ?? []));
  }

  /**
   * The host agent's words bring the actors of the host turn that said them; the owner's bring none.
   * A mirrored post brings its author and, naively, every outside member of that conversation.
   */
  private entry(entry: SharedEntryRecord): void {
    if (entry.kind === 'owner') return;
    if (entry.hostTurnId) {
      this.turn(entry.hostThreadId, entry.hostTurnId);
      return;
    }
    this.conversations.add(entry.hostThreadId);
    const row = journalEntryAt(this.store, entry.hostThreadId, entry.hostSeq);
    const post = row && conversationPhaseRecordOf(row, 'member-post');
    if (post) this.post(entry.hostThreadId, post);
  }

  /** The notes delivered to it, then the post that opened it: the gate names the first that set its level. */
  private postsTakenIn(threadId: string, turnId: string): MemberPostRecord[] {
    const posts = this.rows(threadId, 'member-post').map(({ record }) => record);
    const delivered = new Set(
      this.rows(threadId, 'member-post-delivered')
        .filter((row) => row.turnId === turnId)
        .map(({ record }) => postKey(record)),
    );
    // A lost turn sent again has a new id; its message still names the post that opened it.
    const origin = this.originOf(threadId, turnId);
    const opener =
      origin && postKey({ memberKey: memberKey(origin.member), postId: origin.postId });
    return [
      ...posts.filter((post) => delivered.has(postKey(post))),
      ...posts.filter((post) => post.turnId === turnId || postKey(post) === opener),
    ];
  }

  private originOf(threadId: string, turnId: string): TurnOrigin | undefined {
    const seq = this.store.turnMessageSeq(turnId);
    const row = seq === undefined ? undefined : journalEntryAt(this.store, threadId, seq);
    return row?.source === 'message'
      ? (row.message.meta?.origin as TurnOrigin | undefined)
      : undefined;
  }

  private entriesHeard(threadId: string, turnId: string): SharedEntryRecord[] {
    const heard = new Set(
      this.rows(threadId, 'shared-entry-delivered')
        .filter((row) => row.turnId === turnId)
        .map(({ record }) => sharedEntryKey(record)),
    );
    if (!heard.size) return [];
    return this.rows(threadId, 'shared-entry')
      .map(({ record }) => record)
      .filter((entry) => heard.has(sharedEntryKey(entry)));
  }

  /** A thread's rows of one phase, read once: a turn that heard a long conversation follows many of its turns. */
  private rows<P extends ConversationPhase>(threadId: string, phase: P): ConversationPhaseRow<P>[] {
    const key = `${threadId}:${phase}`;
    const rows = this.read.get(key) ?? conversationPhasesOf(this.store, threadId, phase);
    this.read.set(key, rows);
    return rows as ConversationPhaseRow<P>[];
  }
}
