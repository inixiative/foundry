/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { OpenHeld } from './open-prompt';
import type { ConversationServiceDeps } from './service-deps';
import { sameMember } from './view';

export const FLOOR_REQUEST_OPTIONS = [
  { id: 'give', label: 'Give it' },
  { id: 'not-now', label: 'Not now' },
] as const;

export const handKey = (threadId: string, member: ConversationMember) =>
  `${threadId}:${member.kind}:${member.id}`;

/** Raised hands (§4.8): each request for the conch, as an owner prompt while it stands. */
export class RaisedHands {
  /** A raised hand's open prompt, by `<threadId>:<member kind>:<member id>` (§4.8). */
  readonly hands = new Map<string, OpenHeld>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly giveConch: (threadId: string, to: ConversationMember | null) => void,
  ) {}

  /**
   * A raised hand is attention (§4.8): a Needs-you prompt beside the request the record keeps.
   * "Give it" runs the owner's own pass; "Not now" drops the request. Raised again at startup.
   */
  raiseHand(thread: Thread, request: { member: ConversationMember; displayName: string }): void {
    const queue = this.deps.queue;
    const key = handKey(thread.id, request.member);
    if (!queue || this.hands.has(key)) return;
    const controller = new AbortController();
    const ask = queue.prompt({
      kind: 'choice',
      threadId: thread.id,
      agentId: 'conversation',
      capability: 'conversation',
      message: `${request.displayName} asks for the conch.`,
      options: FLOOR_REQUEST_OPTIONS.map((option) => ({ ...option })),
      signal: controller.signal,
      meta: { structural: true, conversationFloorRequest: { member: request.member } },
    });
    const promptId = queue
      .pending()
      .find(
        (prompt) =>
          prompt.threadId === thread.id &&
          sameMember(
            (prompt.meta?.conversationFloorRequest as { member?: ConversationMember } | undefined)
              ?.member ?? null,
            request.member,
          ),
      )?.id;
    if (!promptId) return;
    const open: OpenHeld = { promptId, controller };
    this.hands.set(key, open);
    void ask
      .then((resolution) => {
        if (resolution.by !== 'human') return;
        if (resolution.action === 'give') this.giveConch(thread.id, request.member);
        else if (resolution.action === 'not-now') this.dropRequest(thread.id, request.member);
      })
      .catch((error: unknown) =>
        this.deps.log?.(`[Conversations] raised hand not settled: ${(error as Error).message}`),
      )
      .finally(() => {
        if (this.hands.get(key) === open) this.hands.delete(key);
      });
  }

  /** Withdraw the prompts of hands the record no longer holds (the conch moved, the mode changed). */
  settleHands(threadId: string): void {
    const thread = this.deps.thread(threadId);
    const requests =
      thread && this.rules.floorState(thread).mode === 'conch'
        ? this.threads.record(threadId).requests
        : [];
    for (const [key, open] of this.hands)
      if (
        key.startsWith(`${threadId}:`) &&
        !requests.some((request) => handKey(threadId, request.member) === key)
      ) {
        this.hands.delete(key);
        open.controller.abort();
      }
  }

  private dropRequest(threadId: string, member: ConversationMember): void {
    const thread = this.threads.requireThread(threadId);
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      record.requests = record.requests.filter((request) => !sameMember(request.member, member));
      this.threads.save(thread, record);
    });
    this.deps.changed?.(threadId);
  }
}
