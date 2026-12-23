/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */

import { conversationPhasesOf } from './conversation-journal';
import type { LocalMembers } from './local-members';
import { signetMember } from './member-keys';
import { postKey } from './member-posts';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import type { MemberPostRecord, TurnActor } from './types';
import { sharedEntryKey } from './view';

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
    const { store } = this.deps;
    const delivered = new Set(
      conversationPhasesOf(store, threadId, 'member-post-delivered')
        .filter((row) => row.turnId === turnId)
        .map(({ record }) => postKey(record)),
    );
    const posts = conversationPhasesOf(store, threadId, 'member-post').map(({ record }) => record);
    // The posts this turn took in, each with what Kingdom admitted it under: the notes delivered to
    // it, then the post that opened it (the gate names the first actor that set its level).
    const taken = [
      ...posts.filter((post) => delivered.has(postKey(post))),
      ...posts.filter((post) => post.turnId === turnId),
    ];
    const actors = new Map<string, TurnActor>();
    const add = (hostThreadId: string, signetId: string, own?: readonly MemberPostRecord[]) => {
      if (actors.has(signetId) || this.signets.isOwnerSignet(signetId)) return;
      actors.set(signetId, this.actorOn(hostThreadId, signetId, own));
    };
    const relayedFrom = new Set<string>();
    for (const { member, memberKey } of taken) {
      if (member.kind === 'signet') {
        const own = taken.filter((post) => post.memberKey === memberKey);
        add(threadId, member.id, own);
      } else {
        relayedFrom.add(threadId);
        for (const host of this.locals.hostsOf(member.id)) relayedFrom.add(host);
      }
    }
    const heard = new Set(
      conversationPhasesOf(store, threadId, 'shared-entry-delivered')
        .filter((row) => row.turnId === turnId)
        .map(({ record }) => sharedEntryKey(record)),
    );
    for (const { record: entry } of conversationPhasesOf(store, threadId, 'shared-entry')) {
      if (!heard.has(sharedEntryKey(entry)) || entry.kind === 'owner') continue;
      if (!entry.hostTurnId) relayedFrom.add(entry.hostThreadId);
      else if (!seen.has(`${entry.hostThreadId}:${entry.hostTurnId}`))
        for (const actor of this.turnActors(entry.hostThreadId, entry.hostTurnId, seen))
          if (!actors.has(actor.member.id)) actors.set(actor.member.id, actor);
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
    // What it holds now can only narrow what its posts were admitted under: a member gone from the
    // thread holds nothing, and a permission dropped mid-turn, or a snapshot newer than its last
    // frame, takes effect at the next gate call.
    const now = this.signets.memberPermissions(signetId, threadId);
    const permissions = own?.length
      ? now.filter((permission) => own.every((taken) => taken.permissions?.includes(permission)))
      : now;
    return {
      member: signetMember(signetId),
      displayName: this.signets.posted(signetId, threadId).at(-1)?.displayName ?? 'a member',
      permissions,
    };
  }
}
