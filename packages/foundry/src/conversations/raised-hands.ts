/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { OwnerPrompts } from './owner-prompts';
import type { ConversationServiceDeps } from './service-deps';
import { type ConversationRecord, memberKey } from './types';
import { sameMember } from './view';

const FLOOR_REQUEST_OPTIONS = [
  { id: 'give', label: 'Give it' },
  { id: 'not-now', label: 'Not now' },
] as const;

const handKey = (threadId: string, member: ConversationMember) =>
  `${threadId}:${memberKey(member)}`;

/** Raised hands (§4.8): each request for the conch, as an owner prompt while it stands. */
export class RaisedHands {
  readonly prompts: OwnerPrompts;

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly giveConch: (threadId: string, to: ConversationMember) => void,
  ) {
    this.prompts = new OwnerPrompts(deps, 'raised hand not settled');
  }

  /**
   * A raised hand is attention (§4.8): a Needs-you prompt beside the request the record keeps.
   * "Give it" runs the owner's own pass; "Not now" drops the request. Raised again at startup.
   */
  raiseHand(
    thread: Thread,
    { member, displayName }: { member: ConversationMember; displayName: string },
  ): void {
    this.prompts.ask(
      handKey(thread.id, member),
      thread,
      {
        message: `${displayName} asks for the conch.`,
        options: FLOOR_REQUEST_OPTIONS,
        meta: { conversationFloorRequest: { member } },
      },
      ({ action }) => {
        if (action === 'give') this.giveConch(thread.id, member);
        else if (action === 'not-now') this.dropRequest(thread.id, member);
      },
    );
  }

  /** Raise every standing request that has no prompt: at startup, and after a snapshot. */
  raiseStanding(thread: Thread): void {
    for (const request of this.standing(thread)) this.raiseHand(thread, request);
  }

  /** Withdraw the prompts of hands the record no longer holds (the conch moved, the mode changed). */
  settleHands(threadId: string): void {
    const thread = this.deps.thread(threadId);
    const standing = thread
      ? this.standing(thread).map((request) => handKey(threadId, request.member))
      : [];
    this.prompts.withdraw((key) => key.startsWith(`${threadId}:`) && !standing.includes(key));
  }

  /** The requests that stand: a request means something only while the floor is the conch. */
  private standing(thread: Thread): ConversationRecord['requests'] {
    const record = this.threads.record(thread.id);
    return this.rules.settings(thread, record).floor === 'conch' ? record.requests : [];
  }

  private dropRequest(threadId: string, member: ConversationMember): void {
    this.threads.change(this.threads.requireThread(threadId), (record) => {
      record.requests = record.requests.filter((request) => !sameMember(request.member, member));
    });
    this.deps.changed?.(threadId);
  }
}
