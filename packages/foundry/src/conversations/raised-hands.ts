/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { Floor } from './floor';
import { OwnerPrompts } from './owner-prompts';
import type { ConversationServiceDeps } from './service-deps';
import { type ConversationRecord, memberKey } from './types';
import { sameMember } from './view';

const FLOOR_REQUEST_OPTIONS = [
  { id: 'give', label: 'Give it' },
  { id: 'not-now', label: 'Not now' },
] as const;

type FloorRequest = ConversationRecord['requests'][number];

const handKey = (threadId: string, member: ConversationMember) =>
  `${threadId}:${memberKey(member)}`;

/** Raised hands (§4.10): each request for the conch, as an owner prompt while it stands. */
export class RaisedHands {
  readonly prompts: OwnerPrompts;

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly floor: () => Pick<Floor, 'giveConch' | 'requireCanHold'>,
  ) {
    this.prompts = new OwnerPrompts(deps, 'raised hand not settled');
  }

  /**
   * The prompts follow the requests the record keeps: one raised for each that stands (at startup
   * too), and withdrawn once it doesn't (the conch moved, the mode changed).
   */
  matchPromptsToRequests(thread: Thread): void {
    const standing = this.standing(thread);
    const kept = new Set(standing.map(({ member }) => handKey(thread.id, member)));
    this.prompts.withdrawExcept(thread.id, kept);
    for (const request of standing) this.raise(thread, request);
  }

  /**
   * A raised hand is attention (§4.10): a Needs-you prompt beside the request. "Give it" runs the
   * owner's own pass; "Not now" drops the request.
   */
  private raise(thread: Thread, { member, displayName }: FloorRequest): void {
    this.prompts.ask(
      handKey(thread.id, member),
      thread,
      {
        message: `${displayName} asks for the conch.`,
        options: FLOOR_REQUEST_OPTIONS,
        check: ({ action }) => {
          if (action === 'give') this.floor().requireCanHold(thread, member);
        },
        meta: { conversationFloorRequest: { member } },
      },
      ({ action }) => {
        if (action === 'give') this.floor().giveConch(thread.id, member);
        else this.dropRequest(thread.id, member);
      },
    );
  }

  /** The requests that stand: a request means something only while the floor is the conch. */
  private standing(thread: Thread): FloorRequest[] {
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
