/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { PromptBlock, Thread } from '@inixiative/foundry-core';
import { memberPostReception } from '../agents/chorus-reception';
import { appendConversationPhase } from './conversation-journal';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { stands } from './floor-rules';
import { hostName } from './host-name';
import type { LocalMembers } from './local-members';
import { localMember } from './member-keys';
import { type MemberPosts, postKey } from './member-posts';
import type { MemberViews } from './member-views';
import type { Mirror } from './mirror';
import { conversationFloor, conversationRoster, quotedName } from './roster';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type MemberPostRecord, memberKey, type SharedEntryRecord } from './types';
import { sharedEntryKey, sharedEntryText } from './view';

const noteBlock = (post: MemberPostRecord): PromptBlock => ({
  role: 'content',
  id: `member-post:${postKey(post)}`,
  source: `conversation:${post.memberKey}`,
  placement: 'after-message',
  text: memberPostReception(post.displayName, post.text, post.posts),
});

const heardBlock = (entry: SharedEntryRecord): PromptBlock => ({
  role: 'content',
  id: `shared-entry:${sharedEntryKey(entry)}`,
  source: `conversation:local:${entry.hostThreadId}`,
  placement: 'after-message',
  text: sharedEntryText(entry),
});

/** What the main agent is told of its conversation: the roster, the floor, and the notes a turn takes in. */
export class AgentContext {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly posts: MemberPosts,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly memberViews: MemberViews,
    private readonly locals: LocalMembers,
    private readonly mirror: Mirror,
  ) {}

  /**
   * A conversation thread is always wrapped: its notes and its roster must reach the executor
   * (§4.1). It is one once its wrapper has state, or as soon as a Signet holds its conversation (a
   * member joined and hasn't posted yet).
   */
  wraps(threadId: string): boolean {
    return (
      this.deps.store.conversation(threadId) !== undefined ||
      this.signets.hostedOn(threadId) ||
      this.locals.hostsOf(threadId).length > 0
    );
  }

  /**
   * The roster the main agent reads ("F1 follow-ups"): who is in, and what each member may do, in
   * plain words. Read on every turn of a conversation thread, so a join, a leave or a revision reaches the
   * next turn. `held`: the thread's context already carries a roster, so one is due even when no
   * member is left.
   */
  roster(threadId: string, held = false): string | undefined {
    if (!held && !this.wraps(threadId)) return undefined;
    const thread = this.deps.thread(threadId);
    if (!thread) return undefined;
    const record = this.threads.record(threadId);
    return conversationRoster(
      this.memberViews.members(threadId).map((member) => ({
        id: member.member.id,
        displayName: member.displayName,
        listed: member.listed,
        ...(member.recipientModel && member.member.kind !== 'local'
          ? { recipientModel: member.recipientModel }
          : {}),
        permissions: member.permissions,
        outbound: member.outbound,
        ...(member.standing ? { standing: true } : {}),
        ...(member.member.kind === 'signet' && !member.ownerClient ? { outside: true } : {}),
        ...(member.voice ? { local: { voice: member.voice } } : {}),
      })),
      this.memberships(threadId),
      this.rules.voice(record, this.rules.settings(thread, record), 'host'),
    );
  }

  /** The conversations a thread is a local member of: where, its voice there, and that floor now. */
  memberships(threadId: string) {
    return this.locals.hostsOf(threadId).flatMap((hostId) => {
      const host = this.deps.thread(hostId);
      if (!host) return [];
      const record = this.threads.record(hostId);
      return [
        {
          hostName: hostName(host),
          voice: this.rules.voice(
            record,
            this.rules.settings(host, record),
            memberKey(localMember(threadId)),
          ),
          floor: this.ownFloor(hostId) ?? '',
        },
      ];
    });
  }

  /** The floor now (mode, conch, reply invitations, a pause), for the turn being sent. */
  floorNow(threadId: string): string | undefined {
    const own =
      this.deps.store.conversation(threadId) !== undefined || this.signets.hostedOn(threadId)
        ? this.ownFloor(threadId)
        : undefined;
    const elsewhere = this.memberships(threadId).map(
      (membership) =>
        `In ${quotedName(membership.hostName)} (your voice: ${membership.voice}): ${membership.floor}`,
    );
    const lines = [...(own ? [own] : []), ...elsewhere];
    return lines.length ? lines.join('\n') : undefined;
  }

  private ownFloor(threadId: string): string | undefined {
    const thread = this.deps.thread(threadId);
    if (!thread) return undefined;
    const record = this.threads.record(threadId);
    const floor = this.rules.floorState(thread);
    const members = this.memberViews.members(threadId);
    const name = (id: string) =>
      members.find((member) => member.member.id === id)?.displayName ?? id;
    const invited = new Map<string, number>();
    for (const invitation of record.invitations)
      if (!invitation.standing && stands(invitation))
        invited.set(invitation.to.id, (invited.get(invitation.to.id) ?? 0) + 1);
    return conversationFloor({
      floor: floor.mode,
      conch: floor.holder ? { holder: name(floor.holder.id), expiresAt: floor.expiresAt } : null,
      invited: [...invited].map(([id, invitations]) => ({ displayName: name(id), invitations })),
      paused:
        this.rules.paused(threadId, record) && record.paused
          ? { reason: record.paused.reason }
          : null,
    });
  }

  /**
   * What rides the agent's next turn, whoever opened it (§4.2, §4.5, §4.10): every member note not yet
   * delivered or withdrawn and written before this turn's message, and what the threads it is a local
   * member of said since its last turn. Each is marked delivered to this turn, so one whose turn never
   * ran (stopped while queued, dropped at a restart) rides the next instead of reading as consumed.
   */
  deliverNotes(threadId: string, turnId: string | undefined): PromptBlock[] {
    if (!turnId || !this.wraps(threadId)) return [];
    const thread = this.deps.thread(threadId);
    const seq = this.deps.store.turnMessageSeq(turnId);
    if (!thread || seq === undefined) return [];
    const notes = this.posts.pendingNotes(threadId, seq);
    const heard = this.mirror.unheard(threadId);
    if (!notes.length && !heard.length) return [];
    this.markDelivered(thread, turnId, notes, heard);
    this.deps.changed?.(threadId);
    return [...notes.map(noteBlock), ...heard.map(heardBlock)];
  }

  private markDelivered(
    thread: Thread,
    turnId: string,
    notes: readonly MemberPostRecord[],
    heard: readonly SharedEntryRecord[],
  ): void {
    const { store } = this.deps;
    store.transaction(() => {
      for (const { postId, memberKey: key } of notes) {
        const delivered = { postId, memberKey: key };
        appendConversationPhase(store, thread, 'member-post-delivered', delivered, turnId);
      }
      for (const { hostThreadId, hostSeq } of heard) {
        const delivered = { hostThreadId, hostSeq };
        appendConversationPhase(store, thread, 'shared-entry-delivered', delivered, turnId);
      }
    });
  }
}
