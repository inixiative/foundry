/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { TurnOrigin } from '../turns/turn-service';
import { conversationPhasesOf, conversationRecordOf, journalEntryAt } from './conversation-journal';
import type { LocalMembers } from './local-members';
import { signetMember } from './member-keys';
import { postKey } from './member-posts';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type MemberPostRecord, memberKey, type SharedEntryRecord, type TurnActor } from './types';
import { sharedEntryKey } from './view';

/** Where a turn's words came from, followed back through the turns that relayed them. */
interface TurnSources {
  turns: Set<string>;
  posts: Array<{ threadId: string; post: MemberPostRecord }>;
  /** Conversations some of its words were relayed from, by a member that hears all of them. */
  conversations: Set<string>;
}

/** One actor per member, holding only what every mention of it allows. */
function narrowest(actors: readonly TurnActor[]): TurnActor[] {
  const byMember = new Map<string, TurnActor>();
  for (const actor of actors) {
    const key = memberKey(actor.member);
    const known = byMember.get(key);
    const permissions = known
      ? known.permissions.filter((permission) => actor.permissions.includes(permission))
      : actor.permissions;
    byMember.set(key, { ...(known ?? actor), permissions });
  }
  return [...byMember.values()];
}

/** The other parties whose words a turn took in (§4.12), for the tool gate. */
export class TurnActors {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly signets: SignetMembers,
    private readonly locals: LocalMembers,
  ) {}

  /**
   * The outside members whose words a turn took in (§4.12), each with what every one of its posts was
   * admitted under and it still holds now. Read on every gate call, so a revocation or a narrower
   * revision mid-turn makes the next call ask: a member gone from the thread stays, holding nothing.
   * The owner's own remote client is him.
   */
  turnActors(threadId: string, turnId: string): TurnActor[] {
    const sources: TurnSources = { turns: new Set(), posts: [], conversations: new Set() };
    this.trace(threadId, turnId, sources);
    const authors = sources.posts.filter(({ post }) => post.member.kind === 'signet');
    const admitted = authors.map(({ post }) => ({
      member: post.member,
      displayName: post.displayName,
      permissions: post.permissions ?? [],
    }));
    const places = new Map(
      [
        ...authors.map(({ threadId: on, post }) => ({ on, signetId: post.member.id })),
        ...[...sources.conversations].flatMap((on) => this.reaching(on)),
      ].map((place) => [`${place.on}:${place.signetId}`, place]),
    );
    const held = [...places.values()].map(({ on, signetId }) => this.heldNow(on, signetId));
    return narrowest([...admitted, ...held]).filter(
      (actor) => !this.signets.isOwnerSignet(actor.member.id),
    );
  }

  private trace(threadId: string, turnId: string, sources: TurnSources): void {
    const turn = `${threadId}:${turnId}`;
    if (sources.turns.has(turn)) return;
    sources.turns.add(turn);
    for (const post of this.postsTakenIn(threadId, turnId)) this.tracePost(threadId, post, sources);
    for (const entry of this.entriesHeard(threadId, turnId)) this.traceEntry(entry, sources);
    // Foundry's continuation of a turn a restart paused carries that turn's actors, as it carries
    // its authority (`OwnerAuthority`).
    const paused = this.deps.store.restartContinuationOf(turnId);
    if (paused !== undefined) this.trace(threadId, paused, sources);
  }

  /** A local member is the owner's agent, but its words may be anyone's in the conversations it is in. */
  private tracePost(threadId: string, post: MemberPostRecord, sources: TurnSources): void {
    sources.posts.push({ threadId, post });
    if (post.member.kind !== 'local') return;
    for (const on of [threadId, ...this.locals.hostsOf(post.member.id)])
      sources.conversations.add(on);
  }

  /**
   * The host agent's words bring the actors of the host turn that said them; the owner's bring none.
   * A mirrored post brings its author and, naively, every outside member of that conversation.
   */
  private traceEntry(entry: SharedEntryRecord, sources: TurnSources): void {
    if (entry.kind === 'owner') return;
    if (entry.hostTurnId) {
      this.trace(entry.hostThreadId, entry.hostTurnId, sources);
      return;
    }
    sources.conversations.add(entry.hostThreadId);
    const row = journalEntryAt(this.deps.store, entry.hostThreadId, entry.hostSeq);
    const post = row && conversationRecordOf(row, 'member-post');
    if (post) this.tracePost(entry.hostThreadId, post, sources);
  }

  /** The notes delivered to it, then the post that opened it: the gate names the first that set its level. */
  private postsTakenIn(threadId: string, turnId: string): MemberPostRecord[] {
    const { store } = this.deps;
    const posts = conversationPhasesOf(store, threadId, 'member-post').map(({ record }) => record);
    const delivered = new Set(
      conversationPhasesOf(store, threadId, 'member-post-delivered')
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
    const seq = this.deps.store.turnMessageSeq(turnId);
    const row = seq === undefined ? undefined : journalEntryAt(this.deps.store, threadId, seq);
    return row?.source === 'message'
      ? (row.message.meta?.origin as TurnOrigin | undefined)
      : undefined;
  }

  private entriesHeard(threadId: string, turnId: string): SharedEntryRecord[] {
    const { store } = this.deps;
    const heard = new Set(
      conversationPhasesOf(store, threadId, 'shared-entry-delivered')
        .filter((row) => row.turnId === turnId)
        .map(({ record }) => sharedEntryKey(record)),
    );
    return conversationPhasesOf(store, threadId, 'shared-entry')
      .map(({ record }) => record)
      .filter((entry) => heard.has(sharedEntryKey(entry)));
  }

  /** Every listed Signet that reaches a conversation now. */
  private reaching(on: string): Array<{ on: string; signetId: string }> {
    return this.deps
      .hosted()
      .filter((signet) => this.signets.reach(signet, on))
      .map(({ signetId }) => ({ on, signetId }));
  }

  private heldNow(threadId: string, signetId: string): TurnActor {
    return {
      member: signetMember(signetId),
      displayName: this.signets.posted(signetId, threadId).at(-1)?.displayName ?? 'a member',
      permissions: this.signets.memberPermissions(signetId, threadId),
    };
  }
}
