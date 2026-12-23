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
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { LiveViews } from './live-views';
import { ownersClient, seenKey, signetMember } from './member-keys';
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
  /** The owner's own remote client (a row that reaches `prompt.resolve`): him, not another party. */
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

/** Who is in a conversation, Signets and local members alike, as the owner sees them. */
export class MemberViews {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly views: LiveViews,
  ) {}

  memberName(threadId: string, member: ConversationMember | null): string {
    if (!member || member.kind === 'owner') return 'the owner';
    return (
      this.members(threadId).find((view) => sameMember(view.member, member))?.displayName ??
      member.id
    );
  }

  /** Members of a thread: listed Signets holding its conversation, and anyone who has posted to it. */
  members(threadId: string): ConversationMemberView[] {
    const views = new Map<string, ConversationMemberView>();
    const present = new Set(
      this.deps
        .subscriptions()
        .filter((view) => view.threadId === threadId && this.views.cursors.has(view.subscriptionId))
        .map((view) => memberKey(signetMember(view.signetId))),
    );
    const record = this.threads.stored(threadId);
    const now = Date.now();
    const holder = record?.invitations.find(
      (invitation) =>
        invitation.standing && (!invitation.expiresAt || Date.parse(invitation.expiresAt) > now),
    )?.to;
    const lastPost = new Map<string, number>();
    for (const row of this.deps.store.phasesOf(threadId, 'member-post')) {
      const post = row.record as unknown as MemberPostRecord;
      lastPost.set(post.memberKey, row.storedAt);
      if (!views.has(post.memberKey))
        views.set(post.memberKey, {
          member: post.member,
          displayName: post.displayName,
          listed: false,
          permissions: [],
          outbound: 'review',
          present: false,
          lastSeen: null,
          holdsConch: false,
        });
    }
    for (const signet of this.deps.hosted()) {
      const reach = this.signets.reach(signet, threadId);
      if (!reach) continue;
      const member = signetMember(signet.signetId);
      views.set(memberKey(member), {
        member,
        displayName: signet.recipient.displayName,
        listed: true,
        recipientModel: signet.recipient.recipientModel,
        permissions: [],
        outbound: 'review',
        ...(ownersClient(signet) ? { ownerClient: true as const } : {}),
        ...(reach.standing ? { standing: true as const } : {}),
        revision: signet.revision,
        limits: {
          maxRequests: signet.maxRequests,
          expiresAt: signet.expiresAt,
        },
        present: false,
        lastSeen: null,
        holdsConch: false,
      });
    }
    const thread = this.deps.thread(threadId);
    for (const local of record?.locals ?? []) {
      const member: ConversationMember = { kind: 'local', id: local.threadId };
      views.set(memberKey(member), {
        member,
        displayName: local.displayName,
        listed: true,
        recipientModel: 'agent on this machine',
        permissions: [...local.permissions],
        outbound: 'auto',
        present: false,
        lastSeen: null,
        holdsConch: false,
        ...(thread && record
          ? {
              voice: this.rules.voice(
                record,
                this.rules.settings(thread, record),
                memberKey(member),
              ),
            }
          : {}),
      });
    }
    for (const [key, view] of views) {
      if (view.member.kind === 'signet') {
        view.outbound = this.signets.outbound(view.member.id, threadId);
        view.permissions = this.signets.memberPermissions(view.member.id, threadId);
      }
      if (view.member.kind === 'local') view.present = !!this.deps.store.openTurn(view.member.id);
      if (view.member.kind !== 'local') view.present = present.has(key);
      const last = Math.max(
        this.views.seen.get(seenKey(view.member, threadId)) ?? 0,
        lastPost.get(key) ?? 0,
      );
      view.lastSeen = view.present
        ? new Date().toISOString()
        : last
          ? new Date(last).toISOString()
          : null;
      view.holdsConch = sameMember(holder ?? null, view.member);
    }
    return [...views.values()];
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
