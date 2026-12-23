/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId, type Thread } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { Admission } from './admission';
import { boundedText } from './bounded-text';
import {
  appendConversationPhase,
  authoredPhase,
  conversationPhasesOf,
  orderedConversationPhases,
} from './conversation-journal';
import type { ConversationThreads } from './conversation-threads';
import type { JournalPump } from './journal-pump';
import type { MemberViews } from './member-views';
import { refusalText } from './refusal';
import { quotedName } from './roster';
import type { ConversationServiceDeps } from './service-deps';
import { type AsideRecord, memberKey } from './types';
import { sameMember } from './view';

/** Asides (ATTENTION-BOARD M6): person to person, out of the log until the owner promotes one. */
export class Asides {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly memberViews: MemberViews,
    private readonly pump: JournalPump,
    private readonly admission: Admission,
  ) {}

  /**
   * An aside (ATTENTION-BOARD M6): person to person, out of the log. Recorded once per author and
   * `postId`, pushed to every person's live view, and to no agent: not floor-gated, paused or counted
   * in depth, and it starts no turn. The owner's comes from the viewer; a member's person sends one
   * through `thread.prompt` with `aside`.
   */
  aside(
    threadId: string,
    by: { member: ConversationMember; displayName: string },
    text: string,
    postId: string = newId('aside'),
  ): { journalSeq: number; duplicate: boolean } {
    const thread = this.threads.requireOpen(threadId);
    const { store } = this.deps;
    const outcome = store.transaction(() => {
      const prior = authoredPhase(store, thread.id, 'aside', by.member, postId);
      if (prior) return { journalSeq: store.phaseSeq(prior.id) ?? 0, duplicate: true };
      const id = appendConversationPhase(store, thread, 'aside', {
        member: by.member,
        memberKey: memberKey(by.member),
        displayName: by.displayName,
        postId,
        text: boundedText(text),
      });
      return { journalSeq: store.phaseSeq(id) ?? 0, duplicate: false };
    });
    if (!outcome.duplicate) {
      this.deps.journalChanged?.(thread);
      this.deps.changed?.(thread.id);
      this.pump.pump(thread.id);
    }
    return outcome;
  }

  /**
   * The owner promotes an aside into the log, once (M6): his own becomes his message (a turn, as if
   * he had typed it there); a member's becomes that member's post, admitted like any post, so the
   * floor and a pause still decide it.
   */
  promoteAside(threadId: string, asideId: string): string {
    const { store } = this.deps;
    const thread = this.threads.requireThread(threadId);
    const row = conversationPhasesOf(store, threadId, 'aside').find((item) => item.id === asideId);
    if (!row) throw Error('No such aside in this thread');
    const match = { key: 'asideId', value: asideId };
    if (conversationPhasesOf(store, threadId, 'aside-promoted', match).length)
      throw Error('That aside was already promoted');
    const aside = row.record;
    const own = aside.member.kind === 'owner';
    const became = own ? this.sayAsOwner(thread, aside) : this.postAsMember(thread, asideId, aside);
    appendConversationPhase(store, thread, 'aside-promoted', { asideId, ...became });
    this.deps.changed?.(threadId);
    return own
      ? 'Posted your aside to the thread.'
      : `Posted ${quotedName(aside.displayName)}'s aside to the thread.`;
  }

  private sayAsOwner(thread: Thread, aside: AsideRecord): { turnId: string } {
    const turns = this.deps.turns();
    if (!turns) throw Error('Turns are not available');
    const accepted = turns.accept({ threadId: thread.id, payload: aside.text });
    if (!accepted.ok) throw Error(String(accepted.body.error));
    return { turnId: accepted.turnId };
  }

  private postAsMember(thread: Thread, asideId: string, aside: AsideRecord): { postSeq: number } {
    const author = this.memberViews
      .members(thread.id)
      .find((member) => sameMember(member.member, aside.member));
    const outcome = this.admission.admitPost(thread, {
      member: aside.member,
      displayName: aside.displayName,
      postId: `aside:${asideId}`,
      text: aside.text,
      permissions: author?.permissions ?? [],
    });
    if (!outcome.ok) throw Error(refusalText(outcome.refusal, outcome.message));
    return { postSeq: outcome.result.journalSeq };
  }

  /**
   * The thread's asides, oldest first, each with whether it was promoted; and how many of them are
   * others', since the owner last wrote in the thread: "N asides since your last post".
   */
  asides(threadId: string) {
    const { store } = this.deps;
    const promoted = new Set(
      conversationPhasesOf(store, threadId, 'aside-promoted').map(({ record }) => record.asideId),
    );
    const asides = orderedConversationPhases(store, threadId, 'aside').map((row) => ({
      id: row.id,
      journalSeq: row.seq,
      at: new Date(row.storedAt).toISOString(),
      member: { ...row.record.member, name: row.record.displayName },
      text: row.record.text,
      promoted: promoted.has(row.id),
    }));
    const last = store.lastOwnerSeq(threadId);
    const asidesSinceYourPost = asides.filter(
      (aside) => aside.member.kind !== 'owner' && aside.journalSeq > last,
    ).length;
    return { asides, asidesSinceYourPost };
  }
}
