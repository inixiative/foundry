/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type {
  ConversationMember,
  ConversationOutbound,
  ConversationPermission,
} from '@inixiative/integrations/contracts';
import { conversationPhasesOf } from './conversation-journal';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { LiveViews } from './live-views';
import { localMember, ownersClient, signetMember } from './member-keys';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type MemberPostRecord, memberKey, type Voice } from './types';
import { sameMember } from './view';

/** One member of a conversation as the owner sees it (the participants panel, §4.7). */
export interface ConversationMemberView {
  member: ConversationMember;
  displayName: string;
  /** Kingdom lists a Signet with a conversation row for this thread now; false: known only from its posts (revoked, or not yet in a snapshot). */
  listed: boolean;
  recipientModel?: string;
  /**
   * What it holds on this conversation now (signet `conversationPermissionSchema`): a Signet's from
   * the latest snapshot, none while it is unlisted or the snapshot is older than its last frame; a
   * local member's from its record.
   */
  permissions: ConversationPermission[];
  /** The host's own setting for sends to it (§4.5): the owner's choice, else its audience's default. */
  outbound: ConversationOutbound;
  /** The owner's own remote client (the recipient Kingdom marks `owner`): him, not another party. */
  ownerClient?: true;
  /**
   * It reaches this thread through a standing grant over this Foundry's conversations, not a row
   * naming this one: Kingdom let it in, and what it holds is what Kingdom sent on its latest frame.
   */
  standing?: true;
  revision?: number;
  limits?: { maxRequests: number | null; expiresAt: string | null };
  present: boolean;
  lastSeen: string | null;
  holdsConch: boolean;
  /** A local member's voice (§4.11 point 1). */
  voice?: Voice;
}

/** A member before what moves by the minute is read: its presence and the conch. */
type KnownMember = Omit<ConversationMemberView, 'present' | 'lastSeen' | 'holdsConch'>;

/** Who is in a conversation, Signets and local members alike, as the owner sees them. */
export class MemberViews {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly views: LiveViews,
  ) {}

  memberName(threadId: string, member: ConversationMember): string {
    const view = this.members(threadId).find((candidate) => sameMember(candidate.member, member));
    return view?.displayName ?? member.id;
  }

  /** Members of a thread: listed Signets holding its conversation, and anyone who has posted to it. */
  members(threadId: string): ConversationMemberView[] {
    const thread = this.deps.thread(threadId);
    const posts = conversationPhasesOf(this.deps.store, threadId, 'member-post');
    const known = new Map(
      [
        ...this.pastPosters(posts.map(({ record }) => record)),
        ...this.signetMembers(threadId),
        ...this.localMembers(threadId),
      ].map((view) => [memberKey(view.member), view]),
    );
    const lastPost = new Map(posts.map(({ record, storedAt }) => [record.memberKey, storedAt]));
    const viewing = new Set(this.views.on(threadId).map((view) => view.signetId));
    const holder = thread ? this.rules.floorState(thread).holder : null;
    return [...known].map(([key, view]) => {
      const { member } = view;
      const present =
        member.kind === 'local' ? !!this.deps.store.openTurn(member.id) : viewing.has(member.id);
      const last = Math.max(this.views.lastSeen(member, threadId), lastPost.get(key) ?? 0);
      const seenAt = present ? Date.now() : last;
      return {
        ...view,
        present,
        lastSeen: seenAt ? new Date(seenAt).toISOString() : null,
        holdsConch: sameMember(holder, member),
      };
    });
  }

  /** Known only from its posts, by the name on its first, a member holds nothing. */
  private pastPosters(posts: readonly MemberPostRecord[]): KnownMember[] {
    const first = new Map<string, MemberPostRecord>();
    for (const post of posts) if (!first.has(post.memberKey)) first.set(post.memberKey, post);
    return [...first.values()].map(({ member, displayName }) => ({
      member,
      displayName,
      listed: false,
      permissions: [],
      outbound: 'review',
    }));
  }

  private signetMembers(threadId: string): KnownMember[] {
    return this.deps.hosted().flatMap((signet) => {
      const { signetId, recipient, revision, maxRequests, expiresAt } = signet;
      const reach = this.signets.reach(signet, threadId);
      if (!reach) return [];
      return {
        member: signetMember(signetId),
        displayName: recipient.displayName,
        listed: true,
        recipientModel: recipient.recipientModel,
        permissions: this.signets.memberPermissions(signetId, threadId),
        outbound: this.signets.outbound(signetId, threadId),
        ...(ownersClient(signet) ? { ownerClient: true as const } : {}),
        ...(reach.standing ? { standing: true as const } : {}),
        revision,
        limits: { maxRequests, expiresAt },
      };
    });
  }

  private localMembers(threadId: string): KnownMember[] {
    const thread = this.deps.thread(threadId);
    const record = this.threads.record(threadId);
    return (record.locals ?? []).map((local) => {
      const member = localMember(local.threadId);
      return {
        member,
        displayName: local.displayName,
        listed: true,
        recipientModel: 'agent on this machine',
        permissions: [...local.permissions],
        outbound: 'auto',
        ...(thread
          ? {
              voice: this.rules.voice(
                record,
                this.rules.settings(thread, record),
                memberKey(member),
              ),
            }
          : {}),
      };
    });
  }

  /** A member named by its Signet id or its display name, among this thread's members. */
  findMember(threadId: string, name: string): ConversationMemberView {
    const members = this.members(threadId);
    const exact = members.find((member) => member.member.id === name);
    if (exact) return exact;
    const named = members.filter(
      (member) => member.displayName.toLowerCase() === name.trim().toLowerCase(),
    );
    if (named.length === 1) return named[0]!;
    if (named.length > 1)
      throw Error(
        `Several members are called ${name}; name one by its id (${named.map((m) => m.member.id).join(', ')})`,
      );
    throw Error(
      members.length
        ? `${name} is not a member of this conversation (members: ${members.map((m) => `${m.displayName} (${m.member.id})`).join(', ')})`
        : 'This thread has no conversation members',
    );
  }
}
