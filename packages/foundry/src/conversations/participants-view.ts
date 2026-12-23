/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { AgentContext } from './agent-context';
import type { Asides } from './asides';
import { conversationPhasesOf } from './conversation-journal';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { HeldItems } from './held-items';
import { hostName } from './host-name';
import { type MemberPosts, postKey } from './member-posts';
import type { MemberViews } from './member-views';
import type { ConversationServiceDeps } from './service-deps';

/** A conversation as the viewer shows it: the sessions list's summary and the participants panel. */
export class ParticipantsView {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly posts: MemberPosts,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly memberViews: MemberViews,
    private readonly held: HeldItems,
    private readonly asides: Asides,
    private readonly agentContext: AgentContext,
  ) {}

  /** What the sessions list shows for a conversation thread: derived from the journal, no new state. */
  summary(threadId: string) {
    const record = this.threads.stored(threadId);
    if (!record) return undefined;
    const members = this.memberViews.members(threadId);
    const signets = members.filter(
      (member) => member.listed && member.member.kind === 'signet' && !member.ownerClient,
    );
    return {
      unread: this.posts.pendingNotes(threadId).length,
      paused: this.rules.paused(threadId, record),
      held: this.held.heldPending(threadId).length,
      // Parties off this machine other than the owner: what makes a thread shared (D5).
      members: signets.length,
      // The owner's own agents in the thread (Codex, a second Claude): members, never "shared".
      localMembers: (record.locals ?? []).length,
      // Which of them speak, and members who bring their own agent (`member.agent`): the viewer's agent count.
      speakingLocals: members.filter((member) => member.voice === 'speaking').length,
      memberAgents: signets.filter((member) => member.permissions.includes('member.agent')).length,
      // The viewer's aside view and its "N asides since your last post" line (M6).
      ...this.asides.asides(threadId),
    };
  }

  /** The participants panel (§4.7): members and what they may do, the floor, posts, held items. */
  view(threadId: string) {
    const thread = this.threads.requireThread(threadId);
    const record = this.threads.record(threadId);
    const { settings, floorFrom } = this.rules.resolved(thread, record);
    return {
      threadId,
      name: hostName(thread),
      projectId: thread.meta.projectId ?? null,
      conversation: this.agentContext.wraps(threadId),
      settings,
      floorFrom,
      // The mode the thread would have without its own override.
      inherited: this.rules.resolved(thread, {
        ...record,
        settings: { ...record.settings, floor: undefined },
      }).settings.floor,
      floor: this.rules.floorState(thread),
      requests: settings.floor === 'conch' ? record.requests : [],
      paused: this.rules.paused(threadId, record) ? (record.paused ?? null) : null,
      depth: { count: this.rules.depth(threadId, record), max: settings.maxAgentTurns },
      hostVoice: this.rules.voice(record, settings, 'host'),
      members: this.memberViews.members(threadId),
      // Conversations this thread is itself a local member of, and its voice in each.
      memberOf: this.agentContext
        .memberships(threadId)
        .map(({ hostName, voice }) => ({ hostName, voice })),
      // Plain-text controls carried out here, newest last (§4.11 point 4).
      controls: conversationPhasesOf(this.deps.store, threadId, 'conversation-control').map(
        ({ storedAt, record }) => ({ at: new Date(storedAt).toISOString(), ...record }),
      ),
      posts: this.postViews(threadId),
      ...this.asides.asides(threadId),
      held: this.held.heldPending(threadId).map((held) => ({
        ...held,
        promptId: this.held.prompts.promptId(held.heldId) ?? null,
      })),
    };
  }

  private postViews(threadId: string) {
    const withdrawn = this.posts.marked(threadId, 'member-post-withdrawn');
    const delivered = this.posts.marked(threadId, 'member-post-delivered');
    return this.posts.posts(threadId).map(({ seq, storedAt, post }) => {
      const key = postKey(post);
      return {
        journalSeq: seq,
        at: new Date(storedAt).toISOString(),
        member: post.member,
        displayName: post.displayName,
        text: post.text,
        delivery: post.delivery,
        unread: post.delivery === 'note' && !delivered.has(key) && !withdrawn.has(key),
        withdrawn: withdrawn.has(key),
      };
    });
  }
}
