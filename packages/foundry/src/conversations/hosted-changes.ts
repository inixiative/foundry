/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId } from '@inixiative/foundry-core';
import type { HostedSignet } from '@inixiative/signet';
import { UNKNOWN_HOSTED } from '../providers/kingdom-installation-connection';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { signetMember } from './member-keys';
import { type MemberPosts, postKey } from './member-posts';
import { conversationHoldings } from './membership';
import { handKey, type RaisedHands } from './raised-hands';
import type { ConversationServiceDeps } from './service-deps';
import type { Shares } from './shares';
import type { SignetMembers } from './signet-members';
import { memberKey } from './types';
import { sameMember } from './view';

/** What a new Kingdom snapshot changes here: members revoked, threads shared or no longer shared. */
export class HostedChanges {
  /** What each listed Signet held on this Foundry's conversations at the previous snapshot. */
  private held: Map<string, { face: Set<string>; scoped: boolean }> | null = null;
  /** Which Signets the previous snapshot listed (null until one listed them). */
  private listed: Set<string> | null = null;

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
    this.shares.markShared(hosted);
    const now = new Set(hosted.map((signet) => signet.signetId));
    const before = this.listed;
    this.listed = new Set([...now, ...[...dropped].filter((id) => before?.has(id))]);
    if (before)
      for (const signetId of before)
        if (!now.has(signetId) && !dropped.has(signetId)) void this.cancelMember(signetId);
    // A Signet still listed that stopped being a member of a thread (its row for it gone, and no
    // scope row left over this Foundry's conversations) is cancelled there; a row replaced by a
    // scope row keeps its work.
    const held = new Map(hosted.map((signet) => [signet.signetId, conversationHoldings(signet)]));
    for (const [signetId, was] of this.held ?? []) {
      const is = held.get(signetId);
      if (!is || is.scoped) continue;
      const lost = new Set(
        was.scoped
          ? this.deps.store.conversationThreads().filter((threadId) => !is.face.has(threadId))
          : [...was.face].filter((threadId) => !is.face.has(threadId)),
      );
      if (lost.size) void this.cancelMember(signetId, lost);
    }
    for (const id of dropped) if (this.held?.has(id)) held.set(id, this.held.get(id)!);
    this.held = held;
    this.reconcileShares();
    for (const threadId of this.deps.store.conversationThreads()) this.deps.changed?.(threadId);
  }

  /**
   * After a snapshot: an unshared thread drops its share mark and the conch state the shared
   * default left (a cascade change no owner action settles), and hands follow the floor: withdrawn
   * when it isn't the conch, raised again (a restart's snapshot) when it is.
   */
  private reconcileShares(): void {
    for (const threadId of this.deps.store.conversationThreads()) {
      const thread = this.deps.thread(threadId);
      if (!thread) continue;
      const record = this.threads.record(threadId);
      let changed = false;
      if (!this.signets.isShared(threadId) && record.sharedFromSeq !== undefined) {
        delete record.sharedFromSeq;
        changed = true;
      }
      const conch = this.rules.floorState(thread).mode === 'conch';
      if (!conch && (record.requests.length || record.invitations.some((i) => i.standing))) {
        record.requests = [];
        record.invitations = record.invitations.filter((invitation) => !invitation.standing);
        changed = true;
      }
      if (changed) this.threads.save(thread, record);
      this.hands.settleHands(threadId);
      if (conch)
        for (const request of record.requests)
          if (!this.hands.hands.has(handKey(threadId, request.member)))
            this.hands.raiseHand(thread, request);
    }
  }

  /** A member revoked mid-conversation: its queued turns and unread notes are cancelled (§5.7). */
  private async cancelMember(signetId: string, only?: ReadonlySet<string>): Promise<void> {
    const turns = this.deps.turns();
    for (const threadId of this.deps.store.conversationThreads()) {
      if (only && !only.has(threadId)) continue;
      const thread = this.deps.thread(threadId);
      if (!thread) continue;
      const settled = new Set([
        ...this.posts.marked(threadId, 'member-post-withdrawn'),
        ...this.posts.marked(threadId, 'member-post-delivered'),
      ]);
      const record = this.threads.record(threadId);
      const gone = signetMember(signetId);
      if (
        record.requests.some((request) => sameMember(request.member, gone)) ||
        record.invitations.some((invitation) => sameMember(invitation.to, gone))
      ) {
        record.requests = record.requests.filter((request) => !sameMember(request.member, gone));
        record.invitations = record.invitations.filter(
          (invitation) => !sameMember(invitation.to, gone),
        );
        this.threads.save(thread, record);
        this.hands.settleHands(threadId);
      }
      for (const { post } of this.posts.posts(threadId)) {
        if (post.memberKey !== memberKey(gone)) continue;
        if (post.turnId) {
          if (this.deps.store.turn(post.turnId)?.status === 'queued')
            await turns?.interrupt(threadId, post.turnId).catch(() => undefined);
        } else if (!settled.has(postKey(post)))
          this.deps.store.appendPhase(thread, {
            id: newId('phase'),
            phase: 'member-post-withdrawn',
            turnId: null,
            dispatchId: null,
            record: { postId: post.postId, memberKey: post.memberKey, reason: 'revoked' },
          });
      }
      this.deps.changed?.(threadId);
    }
  }
}
