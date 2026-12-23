/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type {
  ConversationOutbound,
  ConversationPermission,
  ThreadOperation,
} from '@inixiative/integrations/contracts';
import type { HostedSignet } from '@inixiative/signet';
import type { ConversationThreads } from './conversation-threads';
import { ownersClient, seenKey, signetMember } from './member-keys';
import { conversationRows, rowsPermit } from './membership';
import type { ConversationServiceDeps } from './service-deps';
import { joiningDefault, type MemberPostRecord, memberKey } from './types';

/** Which Signets are members of a thread and what each holds there, from Kingdom’s snapshot and frames. */
export class SignetMembers {
  /** The newest revision a frame from each member carried (frames are newer than snapshots, §4.5). */
  private readonly accepted = new Map<string, number>();
  /**
   * The latest frame Kingdom relayed from each member, per thread (`<member key>@<threadId>`): its
   * revision and the permissions it carried. A member there through a scope row holds these.
   */
  private readonly frames = new Map<
    string,
    { revision: number; permissions: ConversationPermission[] }
  >();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
  ) {}

  /**
   * What a Signet member holds on this conversation now, where no frame is in hand (the roster,
   * sends, the participants view, relayed actors): what Kingdom sent on its latest frame for the
   * thread. A stored grant row is what was granted, not what is held (a Signet issued from another
   * keeps its row when its parent loses a permission), so it never gates. None before a frame, when
   * the member is missing from the snapshot, or once the snapshot is newer than that frame (§4.5).
   */
  memberPermissions(signetId: string, threadId: string): ConversationPermission[] {
    const signet = this.deps.hosted().find((candidate) => candidate.signetId === signetId);
    if (!signet || signet.revision < this.acceptedRevision(signetId, threadId)) return [];
    return this.reach(signet, threadId)?.permissions ?? [];
  }

  /**
   * The one membership read (§4.1). A `conversation` resource row for this thread makes a listed
   * Signet a member (with `operations`, only when a row permits one of them). A scope row reaches
   * what Kingdom says it reaches, never what the host guesses: a Signet holding one is a member
   * through Kingdom's latest frame for this thread, until the snapshot shows a newer revision than
   * the frame's. Rows only say who is a member and which calls it may make (`prompt.resolve` for the
   * owner's client); what it holds is its latest frame's, under the same revision rule.
   */
  reach(
    signet: HostedSignet,
    threadId: string,
    operations?: readonly ThreadOperation[],
  ): { permissions: ConversationPermission[]; standing?: true } | undefined {
    const { face, scoped } = conversationRows(signet, threadId);
    const frame = this.latestFrame(signet.signetId, threadId);
    const held = frame && signet.revision <= frame.revision ? frame : undefined;
    if (face.length)
      return !operations || rowsPermit(face, operations)
        ? { permissions: held?.permissions ?? [] }
        : undefined;
    if (!scoped.length || !held) return undefined;
    if (operations && !rowsPermit(scoped, operations)) return undefined;
    return { permissions: held.permissions, standing: true };
  }

  /** Kingdom's latest frame from this Signet for this thread: this run's, or its last post's. */
  private latestFrame(
    signetId: string,
    threadId: string,
  ): { revision: number; permissions: ConversationPermission[] } | undefined {
    const live = this.frames.get(seenKey(signetMember(signetId), threadId));
    if (live) return live;
    const post = this.deps.store
      .phasesOf(threadId, 'member-post', {
        key: 'memberKey',
        value: memberKey(signetMember(signetId)),
      })
      .map((row) => row.record as unknown as MemberPostRecord)
      .filter((record) => record.acceptedRevision !== undefined && record.permissions)
      .at(-1);
    return post
      ? { revision: post.acceptedRevision!, permissions: [...post.permissions!] }
      : undefined;
  }

  /**
   * The host's own owner reaching his threads from another machine is not another party: it doesn't
   * share a thread, and his remote view isn't cut at the share. Kingdom says who he is (the
   * recipient's `audience` is `owner`); what a row permits never does, since recipients are never
   * restricted (`full` permits `prompt.resolve` to anyone). A Signet the snapshot doesn't list is
   * never the owner.
   */
  isOwnerSignet(signetId: string): boolean {
    const signet = this.deps.hosted().find((candidate) => candidate.signetId === signetId);
    return !!signet && ownersClient(signet);
  }

  /** Whether any listed Signet holds this thread's conversation. */
  hostedOn(threadId: string): boolean {
    return this.deps.hosted().some((signet) => this.reach(signet, threadId) !== undefined);
  }

  /** Shared: a listed Signet of someone other than the owner holds the conversation (§4.8, §4.9). */
  isShared(threadId: string): boolean {
    return this.deps
      .hosted()
      .some((signet) => !ownersClient(signet) && this.reach(signet, threadId) !== undefined);
  }

  /** A newer revision than the snapshot has: the member reads as holding nothing until it catches up. */
  noteRevision(
    signetId: string,
    revision: number,
    threadId: string,
    permissions: readonly ConversationPermission[],
  ): void {
    if ((this.accepted.get(signetId) ?? 0) < revision) this.accepted.set(signetId, revision);
    const key = seenKey(signetMember(signetId), threadId);
    if ((this.frames.get(key)?.revision ?? 0) <= revision)
      this.frames.set(key, { revision, permissions: [...permissions] });
  }

  /** The newest revision any frame from this member carried, kept in the journal across restarts. */
  private acceptedRevision(signetId: string, threadId: string): number {
    let revision = this.accepted.get(signetId) ?? 0;
    for (const row of this.deps.store.phasesOf(threadId, 'member-post', {
      key: 'memberKey',
      value: memberKey(signetMember(signetId)),
    }))
      revision = Math.max(
        revision,
        (row.record as unknown as MemberPostRecord).acceptedRevision ?? 0,
      );
    return revision;
  }

  /**
   * Whether the host's sends to a Signet member wait for review (§4.5), a host setting: the owner's
   * own client takes them at once; otherwise the owner's choice for the member, else the joining
   * default for its audience (Kingdom's `recipient.audience`), else `review` for a member the
   * snapshot doesn't list.
   */
  outbound(signetId: string, threadId: string): ConversationOutbound {
    const signet = this.deps.hosted().find((candidate) => candidate.signetId === signetId);
    // A member no longer listed on this thread is reviewed, whatever the owner set for it.
    if (!signet || !this.reach(signet, threadId)) return 'review';
    const audience = signet.recipient.audience;
    if (audience === 'owner') return 'auto';
    return (
      this.threads.record(threadId).outbound?.[memberKey(signetMember(signetId))] ??
      joiningDefault(this.deps.joining?.(), audience).outbound
    );
  }

  /**
   * A member the conch can pass to: one whose listed Signet may post to this conversation now (what
   * holding the conch is for), not a past poster.
   */
  isMember(threadId: string, signetId: string): boolean {
    return this.deps
      .hosted()
      .some(
        (signet) =>
          signet.signetId === signetId &&
          this.reach(signet, threadId, ['thread.prompt']) !== undefined,
      );
  }
}
