/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type { HostedSignet } from '@inixiative/signet';
import type { ConversationThreads } from './conversation-threads';
import { ownersClient } from './member-keys';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';

/** Where members’ reads of a thread start: from its share, unless the owner shares the history. */
export class Shares {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
  ) {}

  /** The owner shares what was said before the share: members read the whole journal (§4.9, B3). */
  shareHistory(threadId: string): void {
    const thread = this.threads.requireThread(threadId);
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      record.sharedFromSeq = 0;
      this.threads.save(thread, record);
    });
    this.deps.changed?.(threadId);
  }

  /** Where members' reads start (§4.9, B3). A thread read before its share was marked starts now. */
  sharedFrom(thread: Thread): number {
    const record = this.threads.record(thread.id);
    if (record.sharedFromSeq !== undefined) return record.sharedFromSeq;
    record.sharedFromSeq = this.deps.store.journalSeq(thread.id);
    this.threads.save(thread, record);
    return record.sharedFromSeq;
  }

  /** Mark the share on every thread a listed non-owner Signet holds now: members read from here on. */
  markShared(hosted: readonly HostedSignet[]): void {
    if (!hosted.length) return;
    for (const thread of this.deps.threads())
      if (
        this.threads.record(thread.id).sharedFromSeq === undefined &&
        hosted.some(
          (signet) => !ownersClient(signet) && this.signets.reach(signet, thread.id) !== undefined,
        )
      )
        this.sharedFrom(thread);
  }
}
