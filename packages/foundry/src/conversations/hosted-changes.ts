/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { HostedSignet } from '@inixiative/signet';
import { UNKNOWN_HOSTED } from '../providers/kingdom-installation-connection';
import { appendConversationPhase } from './conversation-journal';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { clearConch, leaveFloor } from './floor-rules';
import { signetMember } from './member-keys';
import { type MemberPosts, postKey } from './member-posts';
import { conversationHoldings } from './membership';
import type { RaisedHands } from './raised-hands';
import type { ConversationServiceDeps } from './service-deps';
import type { Shares } from './shares';
import type { SignetMembers } from './signet-members';
import { memberKey } from './types';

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
  ) {}

  /**
   * The snapshot's Signets changed. A member a previous snapshot listed and this one doesn't is
   * revoked: its queued turns and unread notes are cancelled (§5.7). One this
   * package couldn't read is not gone; a missing list says nothing.
   */
  hostedChanged(hosted: readonly HostedSignet[], dropped: ReadonlySet<string>): void {
    if (dropped.has(UNKNOWN_HOSTED)) return;
    this.shares.markShared();
    const held = new Map(hosted.map((signet) => [signet.signetId, conversationHoldings(signet)]));
    for (const [signetId, was] of this.held) {
      const is = held.get(signetId);
      if (dropped.has(signetId)) held.set(signetId, was);
      else if (!is) void this.cancelMember(signetId);
      else if (!is.scoped) {
        // Still listed, but no longer a member of a thread it was in (its row for it gone, and no
        // scope row left over this Foundry's conversations): cancelled there. A row replaced by a
        // scope row keeps its work.
        const before = was.scoped ? this.deps.store.conversationThreads() : [...was.face];
        const lost = new Set(before.filter((threadId) => !is.face.has(threadId)));
        if (lost.size) void this.cancelMember(signetId, lost);
      }
    }
    this.held = held;
    const threadIds = this.deps.store.conversationThreads();
    for (const threadId of threadIds) this.reconcile(threadId);
    for (const threadId of threadIds) this.deps.changed?.(threadId);
  }

  /**
   * After a snapshot: an unshared thread drops its share mark and the conch state the shared
   * default left (a cascade change no owner action settles), and hands follow the floor: withdrawn
   * when it isn't the conch, raised again (a restart's snapshot) when it is.
   */
  private reconcile(threadId: string): void {
    const thread = this.deps.thread(threadId);
    if (!thread) return;
    const record = this.threads.record(threadId);
    const unshared = record.sharedFromSeq !== undefined && !this.signets.isShared(threadId);
    if (unshared) delete record.sharedFromSeq;
    const conchGone = this.rules.settings(thread, record).floor !== 'conch' && clearConch(record);
    if (unshared || conchGone) this.threads.save(thread, record);
    this.hands.settleHands(threadId);
    this.hands.raiseStanding(thread);
  }

  /** A member revoked mid-conversation: its queued turns and unread notes are cancelled (§5.7). */
  private async cancelMember(signetId: string, only?: ReadonlySet<string>): Promise<void> {
    const gone = signetMember(signetId);
    for (const threadId of this.deps.store.conversationThreads()) {
      const thread = this.deps.thread(threadId);
      if (!thread || (only && !only.has(threadId))) continue;
      const settled = this.posts.settled(threadId);
      const record = this.threads.record(threadId);
      if (leaveFloor(record, gone)) {
        this.threads.save(thread, record);
        this.hands.settleHands(threadId);
      }
      for (const { post } of this.posts.posts(threadId)) {
        if (post.memberKey !== memberKey(gone)) continue;
        if (post.turnId) {
          if (this.deps.store.turn(post.turnId)?.status === 'queued')
            await this.deps
              .turns()
              ?.interrupt(threadId, post.turnId)
              .catch(() => undefined);
        } else if (!settled.has(postKey(post)))
          appendConversationPhase(this.deps.store, thread, 'member-post-withdrawn', {
            postId: post.postId,
            memberKey: post.memberKey,
            reason: 'revoked',
          });
      }
      this.deps.changed?.(threadId);
    }
  }
}
