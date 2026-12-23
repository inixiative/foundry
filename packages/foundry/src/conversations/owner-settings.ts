/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { ConversationOutbound } from '@inixiative/integrations/contracts';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { JournalPump } from './journal-pump';
import { voiceTarget } from './local-member';
import type { MemberViews } from './member-views';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import {
  type ConversationControlRecord,
  type ConversationSettings,
  memberKey,
  type Voice,
} from './types';

/** What the owner sets on a conversation: its pause, its agents’ voices, and review of what leaves. */
export class OwnerSettings {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly memberViews: MemberViews,
    private readonly journal: JournalPump,
  ) {}

  /** The owner resumes a paused conversation: the depth count restarts here. */
  resume(threadId: string): void {
    const thread = this.threads.requireThread(threadId);
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      delete record.paused;
      record.resumedAtSeq = this.deps.store.journalSeq(thread.id);
      this.threads.save(thread, record);
    });
    this.deps.changed?.(threadId);
    this.journal.pump(threadId);
  }

  /** The owner pauses the conversation: members are refused until a resume. */
  pauseByOwner(threadId: string): void {
    const thread = this.threads.requireThread(threadId);
    this.deps.store.transaction(() =>
      this.rules.pause(thread, this.threads.record(thread.id), 'owner'),
    );
    this.deps.changed?.(threadId);
  }

  /**
   * The leader's marker (§4.9): `silent` keeps agents listening, `drafting` lets them propose; null
   * goes back to the cascade.
   */
  setAgents(threadId: string, mode: ConversationSettings['agents'] | null): void {
    const thread = this.threads.requireThread(threadId);
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      if (mode) record.settings.agents = mode;
      else delete record.settings.agents;
      this.threads.save(thread, record);
    });
    this.deps.changed?.(threadId);
  }

  /**
   * Set an agent's voice (§4.11 point 1): `host` is this thread's main agent, otherwise a local
   * member by name or thread id. Null goes back to the `agents` default.
   */
  setVoice(
    threadId: string,
    agent: string,
    voice: Voice | null,
    by: ConversationControlRecord['by'] = 'owner',
  ): string {
    const thread = this.threads.requireThread(threadId);
    let said = '';
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      const settings = this.rules.settings(thread, record);
      const { key, name } = voiceTarget(record, agent);
      const before = this.rules.voice(record, settings, key);
      record.voices = record.voices ?? {};
      if (voice) record.voices[key] = voice;
      else delete record.voices[key];
      const after = this.rules.voice(record, settings, key);
      this.threads.save(thread, record);
      this.threads.control(thread, { action: 'voice', target: name, before, after, by });
      said = `${name} is ${after} now.`;
    });
    this.deps.changed?.(threadId);
    this.journal.pump(threadId);
    return said;
  }

  /**
   * Whether the host's sends to a Signet member wait for the owner's review (§4.5): the host's own
   * setting per member, never the grant's. Null goes back to the joining default for its audience.
   */
  setOutbound(threadId: string, member: string, outbound: ConversationOutbound | null): string {
    const thread = this.threads.requireThread(threadId);
    const target = this.memberViews.findMember(threadId, member);
    if (target.member.kind !== 'signet' || target.ownerClient)
      throw Error(`Sends to ${target.displayName} always leave at once`);
    let said = '';
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      const key = memberKey(target.member);
      const before = this.signets.outbound(target.member.id, thread.id);
      record.outbound = record.outbound ?? {};
      if (outbound) record.outbound[key] = outbound;
      else delete record.outbound[key];
      this.threads.save(thread, record);
      const after = this.signets.outbound(target.member.id, thread.id);
      this.threads.control(thread, {
        action: 'outbound',
        target: target.displayName,
        before,
        after,
        by: 'owner',
      });
      said =
        after === 'auto'
          ? `Sends to ${target.displayName} leave at once now.`
          : `Sends to ${target.displayName} wait for your review now.`;
    });
    this.deps.changed?.(threadId);
    return said;
  }
}
