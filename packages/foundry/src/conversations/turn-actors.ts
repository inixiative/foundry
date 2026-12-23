/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { LocalMembers } from './local-members';
import { postKey } from './member-posts';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type MemberPostRecord, memberKey, type SharedEntryRecord, type TurnActor } from './types';

/** The other parties whose words a turn took in (§4.12), for the tool gate. */
export class TurnActors {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly signets: SignetMembers,
    private readonly locals: LocalMembers,
  ) {}

  /**
   * The other parties whose words a turn took in (§4.12), with their permissions now: the member whose post
   * opened it and every member whose note was delivered to it. The owner's own remote client is him.
   * His local members are his agents, but what they relay may carry other parties' words: the host
   * agent's words a local member heard bring the actors of the host turn that said them; naively, a
   * local member's post or a member's mirrored post brings every outside member of the conversations
   * it could have come from.
   */
  turnActors(threadId: string, turnId: string, seen = new Set<string>()): TurnActor[] {
    seen.add(`${threadId}:${turnId}`);
    const store = this.deps.store;
    const delivered = store
      .phasesOf(threadId, 'member-post-delivered')
      .filter((row) => row.turnId === turnId)
      .map((row) => postKey(row.record as { memberKey?: unknown; postId?: unknown }));
    const keys = new Set(
      store
        .phasesOf(threadId, 'member-post-delivered')
        .filter((row) => row.turnId === turnId)
        .map((row) => String(row.record.memberKey)),
    );
    const posts = store
      .phasesOf(threadId, 'member-post')
      .map((row) => row.record as unknown as MemberPostRecord);
    const opener = posts.find((post) => post.turnId === turnId);
    if (opener) keys.add(opener.memberKey);
    // The posts this turn took in, each with what Kingdom admitted it under.
    const taken = posts.filter((post) => post === opener || delivered.includes(postKey(post)));
    const actors = new Map<string, TurnActor>();
    const add = (hostThreadId: string, signetId: string, own?: readonly MemberPostRecord[]) => {
      if (actors.has(signetId) || this.signets.isOwnerSignet(signetId)) return;
      actors.set(signetId, this.actorOn(hostThreadId, signetId, own));
    };
    const relayedFrom = new Set<string>();
    for (const key of keys) {
      if (key.startsWith('signet:'))
        add(
          threadId,
          key.slice('signet:'.length),
          taken.filter((post) => post.memberKey === key),
        );
      else if (key.startsWith('local:')) {
        relayedFrom.add(threadId);
        for (const host of this.locals.hostsOf(key.slice('local:'.length))) relayedFrom.add(host);
      }
    }
    const heard = store
      .phasesOf(threadId, 'shared-entry-delivered')
      .filter((row) => row.turnId === turnId)
      .map((row) => row.record as { hostThreadId: string; hostSeq: number });
    if (heard.length) {
      const entries = store
        .phasesOf(threadId, 'shared-entry')
        .map((row) => row.record as unknown as SharedEntryRecord);
      for (const { hostThreadId, hostSeq } of heard) {
        const entry = entries.find(
          (candidate) => candidate.hostThreadId === hostThreadId && candidate.hostSeq === hostSeq,
        );
        if (entry?.kind === 'owner') continue;
        if (entry?.hostTurnId) {
          if (seen.has(`${hostThreadId}:${entry.hostTurnId}`)) continue;
          for (const actor of this.turnActors(hostThreadId, entry.hostTurnId, seen))
            if (!actors.has(actor.member.id)) actors.set(actor.member.id, actor);
        } else relayedFrom.add(hostThreadId);
      }
    }
    for (const host of relayedFrom)
      for (const signet of this.deps.hosted())
        if (this.signets.reach(signet, host)) add(host, signet.signetId);
    return [...actors.values()];
  }

  /**
   * One outside member of a conversation as an actor: their name there, and what Kingdom said they
   * hold. With `own`, the posts of theirs the turn took in: only what every one of those posts was
   * admitted under (the narrowest), and only what the member holds now on top. Without (their words
   * came relayed), what it holds now. Read on every gate call, so a revocation or a narrower revision
   * mid-turn makes the next call ask.
   */
  private actorOn(
    threadId: string,
    signetId: string,
    own?: readonly MemberPostRecord[],
  ): TurnActor {
    const key = memberKey({ kind: 'signet', id: signetId });
    const post = this.deps.store
      .phasesOf(threadId, 'member-post')
      .map((row) => row.record as unknown as MemberPostRecord)
      .findLast((candidate) => candidate.memberKey === key);
    const signet = this.deps.hosted().find((candidate) => candidate.signetId === signetId);
    // Revocation only ever makes it stricter: a member gone from the thread holds nothing now.
    const member = !!signet && this.signets.reach(signet, threadId) !== undefined;
    // What it holds now can only narrow what its posts were admitted under: a permission dropped
    // mid-turn, or a snapshot newer than its last frame, takes effect at the next gate call.
    const now = member ? this.signets.memberPermissions(signetId, threadId) : [];
    const permissions = own?.length
      ? now.filter((permission) => own.every((taken) => taken.permissions?.includes(permission)))
      : now;
    return {
      member: { kind: 'signet', id: signetId },
      displayName: post?.displayName ?? 'a member',
      permissions,
    };
  }
}
