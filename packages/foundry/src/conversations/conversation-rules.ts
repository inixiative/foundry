/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type {
  ConversationMember,
  ConversationPermission,
} from '@inixiative/integrations/contracts';
import type { ConversationThreads } from './conversation-threads';
import { conchOf } from './floor-rules';
import type { MemberPosts } from './member-posts';
import { memberDelivery } from './membership';
import type { ConversationServiceDeps } from './service-deps';
import { resolveConversationSettings } from './settings';
import type { SignetMembers } from './signet-members';
import type { ConversationRecord, ConversationSettings, MemberPostRecord, Voice } from './types';

type Arrival = Pick<MemberPostRecord, 'delivery' | 'silent'>;

/** The agent turns a post spends (§4.4): its member's, and the agent's answer when it wakes it. */
export function agentTurns({ delivery, silent }: Arrival): number {
  if (silent) return 0;
  return delivery === 'turn' ? 2 : 1;
}

/** The rules in effect on a thread now: its settings, floor, voices, pause and depth. */
export class ConversationRules {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly posts: MemberPosts,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
  ) {}

  /**
   * What a post by this member becomes here (§4.2, §4.4). A listening host agent hears everything and
   * is woken by nothing, so a post is a note (§4.9 M7); people talking meanwhile spend no agent
   * turns, while an agent's post always does.
   */
  arrival(
    record: ConversationRecord,
    settings: ConversationSettings,
    member: ConversationMember,
    permissions: readonly ConversationPermission[],
  ): Arrival {
    const listening = this.voice(record, settings, 'host') === 'listening';
    return {
      delivery: listening ? 'note' : memberDelivery(permissions),
      ...(listening && member.kind === 'signet' ? { silent: true as const } : {}),
    };
  }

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
   * Agent turns since the owner last spoke (or resumed), from the journal (§4.4).
   */
  depth(threadId: string, record: ConversationRecord): number {
    const from = Math.max(this.deps.store.lastOwnerSeq(threadId), record.resumedAtSeq ?? 0);
    return this.posts
      .posts(threadId, from)
      .reduce((count, { post }) => count + agentTurns(post), 0);
  }

  floorState(thread: Thread) {
    const record = this.threads.record(thread.id);
    const settings = this.settings(thread, record);
    const conch = settings.floor === 'conch' ? conchOf(record) : undefined;
    return {
      mode: settings.floor,
      holder: conch?.to ?? null,
      expiresAt: conch?.expiresAt ?? null,
    };
  }
}
