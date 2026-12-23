/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { Admission } from './admission';
import { boundedText } from './bounded-text';
import type { ConversationThreads } from './conversation-threads';
import type { JournalPump } from './journal-pump';
import type { MemberViews } from './member-views';
import { refusalText } from './refusal';
import { quotedName } from './roster';
import type { ConversationServiceDeps } from './service-deps';
import { type AsidePromotedRecord, type AsideRecord, memberKey } from './types';
import { sameMember } from './view';

/** Asides (ATTENTION-BOARD M6): person to person, out of the log until the owner promotes one. */
export class Asides {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly memberViews: MemberViews,
    private readonly journal: JournalPump,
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
    const thread = this.deps.thread(threadId);
    const closed = this.threads.closedReason(thread);
    if (closed || !thread) throw Error('This thread is not open');
    const key = memberKey(by.member);
    const outcome = this.deps.store.transaction(() => {
      const prior = this.deps.store
        .phasesOf(thread.id, 'aside', { key: 'postId', value: postId })
        .find((row) => (row.record as unknown as AsideRecord).memberKey === key);
      if (prior) return { journalSeq: this.deps.store.phaseSeq(prior.id) ?? 0, duplicate: true };
      const record: AsideRecord = {
        member: by.member,
        memberKey: key,
        displayName: by.displayName,
        postId,
        text: boundedText(text),
      };
      const id = newId('phase');
      this.deps.store.appendPhase(thread, {
        id,
        phase: 'aside',
        turnId: null,
        dispatchId: null,
        record: record as unknown as Record<string, unknown>,
      });
      return { journalSeq: this.deps.store.phaseSeq(id) ?? 0, duplicate: false };
    });
    if (!outcome.duplicate) {
      this.deps.journalChanged?.(thread);
      this.deps.changed?.(thread.id);
      this.journal.pump(thread.id);
    }
    return outcome;
  }

  /**
   * The owner promotes an aside into the log, once (M6): his own becomes his message (a turn, as if
   * he had typed it there); a member's becomes that member's post, admitted like any post, so the
   * floor and a pause still decide it.
   */
  promoteAside(threadId: string, asideId: string): string {
    const thread = this.threads.requireThread(threadId);
    const row = this.deps.store.phasesOf(threadId, 'aside').find((item) => item.id === asideId);
    if (!row) throw Error('No such aside in this thread');
    const done = this.deps.store
      .phasesOf(threadId, 'aside-promoted')
      .some((item) => item.record.asideId === asideId);
    if (done) throw Error('That aside was already promoted');
    const aside = row.record as unknown as AsideRecord;
    const promoted = (record: AsidePromotedRecord) =>
      this.deps.store.appendPhase(thread, {
        id: newId('phase'),
        phase: 'aside-promoted',
        turnId: null,
        dispatchId: null,
        record: record as unknown as Record<string, unknown>,
      });
    if (aside.member.kind === 'owner') {
      const turns = this.deps.turns();
      if (!turns) throw Error('Turns are not available');
      const accepted = turns.accept({ threadId, payload: aside.text });
      if (!accepted.ok) throw Error(String(accepted.body.error));
      promoted({ asideId, turnId: accepted.turnId });
      this.deps.changed?.(threadId);
      return 'Posted your aside to the thread.';
    }
    const permissions =
      this.memberViews.members(threadId).find((member) => sameMember(member.member, aside.member))
        ?.permissions ?? [];
    const outcome = this.admission.admitPost(thread, {
      member: aside.member,
      displayName: aside.displayName,
      postId: `aside:${asideId}`,
      text: aside.text,
      permissions,
    });
    if (!outcome.ok) throw Error(refusalText(outcome.refusal, outcome.message));
    promoted({ asideId, postSeq: outcome.result.journalSeq });
    this.deps.changed?.(threadId);
    return `Posted ${quotedName(aside.displayName)}'s aside to the thread.`;
  }

  /** The thread's asides, oldest first, each with whether it was promoted. */
  asides(threadId: string) {
    const promoted = new Set(
      this.deps.store.phasesOf(threadId, 'aside-promoted').map((row) => String(row.record.asideId)),
    );
    return this.deps.store.phasesOf(threadId, 'aside').map((row) => {
      const aside = row.record as unknown as AsideRecord;
      return {
        id: row.id,
        journalSeq: this.deps.store.phaseSeq(row.id) ?? 0,
        at: new Date(row.storedAt).toISOString(),
        member: { ...aside.member, name: aside.displayName },
        text: aside.text,
        promoted: promoted.has(row.id),
      };
    });
  }

  /** Others' asides since the owner last wrote in the thread: "N asides since your last post". */
  asidesSinceOwnerPost(threadId: string): number {
    const last = this.deps.store.lastOwnerSeq(threadId);
    return this.asides(threadId).filter(
      (aside) => aside.member.kind !== 'owner' && aside.journalSeq > last,
    ).length;
  }
}
