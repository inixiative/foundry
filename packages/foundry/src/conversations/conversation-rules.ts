/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type { ConversationThreads } from './conversation-threads';
import type { MemberPosts } from './member-posts';
import type { ConversationServiceDeps } from './service-deps';
import { resolveConversationSettings } from './settings';
import type { SignetMembers } from './signet-members';
import type { ConversationRecord, ConversationSettings, Voice } from './types';

/** The rules in effect on a thread now: its settings, floor, voices, pause and depth. */
export class ConversationRules {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly posts: MemberPosts,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
  ) {}

  /** An agent's voice: the owner's setting for it, else the thread's `agents` default (§4.11). */
  voice(record: ConversationRecord, settings: ConversationSettings, key: string): Voice {
    return record.voices?.[key] ?? (settings.agents === 'silent' ? 'listening' : 'speaking');
  }

  resolved(thread: Thread, record: ConversationRecord) {
    const projectId = thread.meta.projectId;
    return resolveConversationSettings(
      projectId ? this.deps.project(projectId) : undefined,
      record.settings,
      this.signets.isShared(thread.id),
    );
  }

  settings(thread: Thread, record: ConversationRecord): ConversationSettings {
    return this.resolved(thread, record).settings;
  }

  /** In effect: an owner pause until a resume; a depth pause until the owner's next message or a resume. */
  paused(threadId: string, record: ConversationRecord): boolean {
    const paused = record.paused;
    if (!paused) return false;
    if (paused.reason === 'owner') return true;
    return this.deps.store.lastOwnerSeq(threadId) < paused.atSeq;
  }

  pause(thread: Thread, record: ConversationRecord, reason: 'depth' | 'owner'): void {
    record.paused = {
      reason,
      at: new Date().toISOString(),
      atSeq: this.deps.store.journalSeq(thread.id),
    };
    this.threads.save(thread, record);
  }

  /**
   * Agent turns since the owner last spoke (or resumed), from the journal (§4.4): each member post
   * counts one, and a post that wakes the agent counts its answer too.
   */
  depth(threadId: string, record: ConversationRecord): number {
    const from = Math.max(this.deps.store.lastOwnerSeq(threadId), record.resumedAtSeq ?? 0);
    // People talking while the agents listen spend no agent turns (§4.9: silent until a marker).
    return this.posts
      .posts(threadId, from)
      .reduce((count, { post }) => count + (post.silent ? 0 : post.delivery === 'turn' ? 2 : 1), 0);
  }

  floorState(thread: Thread) {
    const record = this.threads.record(thread.id);
    const settings = this.settings(thread, record);
    const now = Date.now();
    const conch =
      settings.floor === 'conch'
        ? record.invitations.find(
            (invitation) =>
              invitation.standing &&
              (!invitation.expiresAt || Date.parse(invitation.expiresAt) > now),
          )
        : undefined;
    return {
      mode: settings.floor,
      holder: conch?.to ?? null,
      expiresAt: conch?.expiresAt ?? null,
    };
  }
}
