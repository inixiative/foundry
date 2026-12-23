/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { ConversationMember } from '@inixiative/integrations/contracts';
import { memberPostReception } from '../agents/chorus-reception';
import type { ConversationServiceDeps } from './service-deps';
import { type MemberPostRecord, memberKey } from './types';

/** A post's identity: its id is its member's own, so it is unique only per member. */
export const postKey = (post: { memberKey?: unknown; postId?: unknown }) =>
  `${String(post.memberKey)}:${String(post.postId)}`;

/** Members’ posts as the journal holds them, and which notes no turn has taken in yet. */
export class MemberPosts {
  constructor(private readonly deps: ConversationServiceDeps) {}

  /** One admitted post, labelled, for the Wardens' pass on it (ids travel on the bus, never text). */
  notePost(
    threadId: string,
    member: ConversationMember,
    postId: string,
  ): { displayName: string; text: string } | undefined {
    const post = this.deps.store
      .phasesOf(threadId, 'member-post', { key: 'postId', value: postId })
      .map((row) => row.record as unknown as MemberPostRecord)
      .find((candidate) => candidate.memberKey === memberKey(member));
    return post
      ? {
          displayName: post.displayName,
          text: memberPostReception(post.displayName, post.text, post.posts),
        }
      : undefined;
  }

  /** Posts a `member-post-withdrawn` or `member-post-delivered` row settles, by `<member key>:postId`. */
  marked(threadId: string, phase: 'member-post-withdrawn' | 'member-post-delivered'): Set<string> {
    return new Set(
      this.deps.store
        .phasesOf(threadId, phase)
        .map((row) => postKey(row.record as { memberKey?: unknown; postId?: unknown })),
    );
  }

  /** Notes neither delivered to a turn nor withdrawn, written before journal seq `before`. */
  pendingNotes(threadId: string, before = Number.POSITIVE_INFINITY) {
    const settled = new Set([
      ...this.marked(threadId, 'member-post-withdrawn'),
      ...this.marked(threadId, 'member-post-delivered'),
    ]);
    return this.posts(threadId)
      .filter(
        ({ seq, post }) => post.delivery === 'note' && seq < before && !settled.has(postKey(post)),
      )
      .map(({ post }) => post);
  }

  /** Member posts after journal seq `after`, in order, each with its seq and when it was stored. */
  posts(threadId: string, after = 0) {
    return this.deps.store.orderedPhases(threadId, 'member-post', after).map((row) => ({
      seq: row.seq,
      storedAt: row.storedAt,
      post: row.record as unknown as MemberPostRecord,
    }));
  }
}
