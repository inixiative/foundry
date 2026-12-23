/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { HostedSignet } from '@inixiative/signet';
import { appendConversationPhase } from './conversation-journal';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { clearConch, leaveFloor } from './floor-rules';
import type { JournalPump } from './journal-pump';
import { signetMember } from './member-keys';
import type { MemberPosts } from './member-posts';
import { conversationHoldings } from './membership';
import type { RaisedHands } from './raised-hands';
import type { ConversationServiceDeps } from './service-deps';
import type { Shares } from './shares';
import type { SignetMembers } from './signet-members';
import { type MemberPostRecord, memberKey } from './types';

/** What a new Kingdom snapshot changes here: members revoked, threads shared or no longer shared. */
export class HostedChanges {
  /** What each Signet the previous snapshot listed held on this Foundry's conversations. */
  private held = new Map<string, ReturnType<typeof conversationHoldings>>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly posts: MemberPosts,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly shares: Shares,
    private readonly hands: RaisedHands,
    private readonly pump: JournalPump,
  ) {}

  /**
   * The snapshot's Signets changed. A member a previous snapshot listed and this one doesn't is
   * revoked: its queued turns and unread notes are cancelled (§5.7). One in `dropped`, which the
   * snapshot didn't say readably, is not gone.
   */
  hostedChanged(hosted: readonly HostedSignet[], dropped: ReadonlySet<string>): void {
    this.shares.markShared();
    this.cancelRevoked(hosted, dropped);
    const threadIds = this.deps.store.conversationThreads();
    for (const threadId of threadIds) this.reconcile(threadId);
    for (const threadId of threadIds) this.deps.changed?.(threadId);
  }

  private cancelRevoked(hosted: readonly HostedSignet[], dropped: ReadonlySet<string>): void {
    const held = new Map(hosted.map((signet) => [signet.signetId, conversationHoldings(signet)]));
    for (const [signetId, was] of this.held) {
      const is = held.get(signetId);
      if (!is && dropped.has(signetId)) held.set(signetId, was);
      else if (!is) this.cancelMember(signetId);
      else if (!is.scoped) {
        // Still listed, but no longer a member of a thread it was in (its row for it gone, and no
        // scope row left over this Foundry's conversations): cancelled there. A row replaced by a
        // scope row keeps its work.
        const before = was.scoped ? this.deps.store.conversationThreads() : [...was.face];
        const lost = new Set(before.filter((threadId) => !is.face.has(threadId)));
        if (lost.size) this.cancelMember(signetId, lost);
      }
    }
    this.held = held;
  }

  /**
   * After a snapshot: an unshared thread drops its share mark and the conch state the shared
   * default left (a cascade change no owner action settles), so a local member that waited may speak;
   * and hands follow the floor: withdrawn when it isn't the conch, raised again (a restart's
   * snapshot) when it is.
   */
  private reconcile(threadId: string): void {
    const thread = this.deps.thread(threadId);
    if (!thread) return;
    const record = this.threads.record(threadId);
    const unshared = record.sharedFromSeq !== undefined && !this.signets.isShared(threadId);
    if (unshared) {
      delete record.sharedFromSeq;
      delete record.standing;
    }
    const conchGone = this.rules.settings(thread, record).floor !== 'conch' && clearConch(record);
    if (unshared || conchGone) this.threads.save(thread, record);
    this.hands.settleHands(threadId);
    this.hands.raiseStanding(thread);
    if (unshared || conchGone) this.pump.pump(threadId);
  }

  /** A member revoked mid-conversation: its unread notes and queued turns are cancelled (§5.7). */
  private cancelMember(signetId: string, only?: ReadonlySet<string>): void {
    for (const threadId of this.deps.store.conversationThreads()) {
      const thread = this.deps.thread(threadId);
      if (!thread || (only && !only.has(threadId))) continue;
      this.leave(thread, signetMember(signetId));
      this.deps.changed?.(threadId);
    }
  }

  private leave(thread: Thread, gone: ConversationMember): void {
    const { store } = this.deps;
    const record = this.threads.record(thread.id);
    if (leaveFloor(record, gone)) {
      this.threads.save(thread, record);
      this.hands.settleHands(thread.id);
    }
    const theirs = (post: MemberPostRecord) => post.memberKey === memberKey(gone);
    // The notes first, at once: stopping a turn takes a moment, and a turn starting meanwhile would
    // take them in.
    for (const note of this.posts.pendingNotes(thread.id).filter(theirs))
      appendConversationPhase(store, thread, 'member-post-withdrawn', {
        postId: note.postId,
        memberKey: note.memberKey,
        reason: 'revoked',
      });
    for (const { post } of this.posts.posts(thread.id))
      if (theirs(post) && post.turnId && store.turn(post.turnId)?.status === 'queued')
        this.stopTurn(thread.id, post.turnId);
  }

  private stopTurn(threadId: string, turnId: string): void {
    this.deps
      .turns()
      ?.interrupt(threadId, turnId)
      .then(() => this.deps.changed?.(threadId))
      .catch((error: unknown) =>
        this.deps.log?.(
          `[Conversations] a revoked member's turn not stopped: ${(error as Error).message}`,
        ),
      );
  }
}
