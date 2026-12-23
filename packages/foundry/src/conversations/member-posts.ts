/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { ConversationMember } from '@inixiative/integrations/contracts';
import { memberPostReception } from '../agents/chorus-reception';
import {
  authoredPhase,
  conversationPhasesOf,
  orderedConversationPhases,
} from './conversation-journal';
import type { ConversationServiceDeps } from './service-deps';
import type { MemberPostRecord } from './types';

/** A post's identity: its id is its member's own, so it is unique only per member. */
export const postKey = (post: Pick<MemberPostRecord, 'memberKey' | 'postId'>) =>
  `${post.memberKey}:${post.postId}`;

/** Members' posts as the journal holds them, and which notes no turn has taken in yet. */
export class MemberPosts {
  constructor(private readonly deps: ConversationServiceDeps) {}

  /** One admitted post, labelled, for the Wardens' pass on it (ids travel on the bus, never text). */
  notePost(
    threadId: string,
    member: ConversationMember,
    postId: string,
  ): { displayName: string; text: string } | undefined {
    const post = authoredPhase(this.deps.store, threadId, 'member-post', member, postId)?.record;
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
      conversationPhasesOf(this.deps.store, threadId, phase).map(({ record }) => postKey(record)),
    );
  }

  /** Posts no longer waiting: delivered to a turn, or withdrawn. */
  settled(threadId: string): Set<string> {
    return new Set([
      ...this.marked(threadId, 'member-post-withdrawn'),
      ...this.marked(threadId, 'member-post-delivered'),
    ]);
  }

  /** Notes neither delivered to a turn nor withdrawn, written before journal seq `before`. */
  pendingNotes(threadId: string, before = Number.POSITIVE_INFINITY) {
    const settled = this.settled(threadId);
    return this.posts(threadId)
      .filter(
        ({ seq, post }) => post.delivery === 'note' && seq < before && !settled.has(postKey(post)),
      )
      .map(({ post }) => post);
  }

  /** Member posts after journal seq `after`, in order, each with its seq and when it was stored. */
  posts(threadId: string, after = 0) {
    return orderedConversationPhases(this.deps.store, threadId, 'member-post', after).map(
      ({ seq, storedAt, record }) => ({ seq, storedAt, post: record }),
    );
  }
}
