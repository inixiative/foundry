/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { LocalMembers } from './local-members';
import { isOwnerClient, signetMember } from './member-keys';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { TurnTrace } from './turn-trace';
import { type MemberPlace, memberKey, type TurnActor } from './types';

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

const outsidePosts = (trace: TurnTrace) =>
  trace.posts.filter(({ post }) => post.member.kind === 'signet');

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
    const trace = new TurnTrace(this.deps.store, this.locals);
    trace.turn(threadId, turnId);
    const admitted = outsidePosts(trace).map(({ post }) => ({
      member: post.member,
      displayName: post.displayName,
      permissions: post.permissions ?? [],
    }));
    const held = this.places(trace).map((place) => this.heldNow(place));
    return narrowest([...admitted, ...held]).filter(
      (actor) => !this.signets.isOwnerSignet(actor.member.id),
    );
  }

  /**
   * The outside members whose words a post by this local member may carry: those its running turn took
   * in, and everyone in the conversations it hears. Kept with the post, since they may be gone by the
   * time a turn takes it in.
   */
  mayCarry(memberThreadId: string): MemberPlace[] {
    const trace = new TurnTrace(this.deps.store, this.locals);
    trace.localMember(memberThreadId);
    const running = this.deps.store.openTurn(memberThreadId);
    if (running) trace.turn(memberThreadId, running.id);
    return this.places(trace);
  }

  /** Each outside member a trace leads to, and where it is one, once. */
  private places(trace: TurnTrace): MemberPlace[] {
    const places = [
      ...outsidePosts(trace).map(({ threadId, post }) => ({ threadId, signetId: post.member.id })),
      ...trace.carried,
      ...[...trace.conversations].flatMap((threadId) => this.outsiders(threadId)),
    ];
    const byPlace = places.map((place) => [`${place.threadId}:${place.signetId}`, place] as const);
    return [...new Map(byPlace).values()];
  }

  /** Everyone but the owner that Kingdom lets into a conversation now. */
  private outsiders(threadId: string): MemberPlace[] {
    return this.deps
      .hosted()
      .filter((signet) => !isOwnerClient(signet) && this.signets.reach(signet, threadId))
      .map(({ signetId }) => ({ threadId, signetId }));
  }

  private heldNow({ threadId, signetId }: MemberPlace): TurnActor {
    return {
      member: signetMember(signetId),
      displayName: this.signets.posted(signetId, threadId).at(-1)?.displayName ?? 'a member',
      permissions: this.signets.memberPermissions(signetId, threadId),
    };
  }
}
