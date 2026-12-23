/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type {
  RelayedOperationOutcomeOf,
  RelayedOperationRequestFrame,
} from '@inixiative/integrations/contracts';
import type { ThreadHostExtensionOptions } from '@inixiative/integrations/providers/foundry/threadHostExtension';
import { relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import type { Admission } from './admission';
import type { Asides } from './asides';
import type { ConversationThreads } from './conversation-threads';
import type { Floor } from './floor';
import type { HeldItems } from './held-items';
import type { LiveViews } from './live-views';
import { FLOOR_REQUEST_OPTIONS } from './raised-hands';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';

/** The host Kingdom’s relayed `operation.request` frames reach over the Installation socket. */
export class Relay {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly views: LiveViews,
    private readonly floor: Floor,
    private readonly held: HeldItems,
    private readonly admission: Admission,
    private readonly asides: Asides,
  ) {}

  /** The handlers the Installation socket calls, one per relayed operation (signet 0.23 `operations`). */
  host(): ThreadHostExtensionOptions {
    return {
      handlers: {
        'thread.prompt': (frame) => this.admit(frame),
        'thread.read': (frame) => this.views.read(frame),
        'thread.floor': (frame) => this.floor.floor(frame),
        'prompt.resolve': (frame) => this.resolvePrompt(frame),
        'thread.subscribe': (frame) => this.views.subscribe(frame),
      },
      onSubscriptionEnded: (subscription, reason) => this.views.ended(subscription, reason),
    };
  }

  /**
   * The post-in point (§4.2). One synchronous transaction, no `await` inside: the thread is open,
   * the post is new, the conversation isn't paused, the depth bound holds, the floor admits it;
   * then the post is recorded and, for `turn`, accepted on the thread's turn path in the same
   * transaction. Floor and depth are judged here, at admission, never later.
   */
  admit(
    frame: RelayedOperationRequestFrame<'thread.prompt'>,
  ): RelayedOperationOutcomeOf<'thread.prompt'> {
    const { input, signetId, permissions } = frame;
    const thread = this.deps.thread(frame.threadId);
    const closed = this.threads.closedReason(thread);
    if (closed || !thread) return relayedOperationRefusal(closed ?? 'unknown_thread');
    this.signets.noteRevision(signetId, frame.acceptedRevision, thread.id, permissions);
    // A person's aside (M6): out of the log, to every person and no agent; not admitted as a post.
    if (input.aside) {
      const recorded = this.asides.aside(
        thread.id,
        { member: { kind: 'signet', id: signetId }, displayName: frame.member.displayName },
        input.text,
        input.postId,
      );
      return relayedOperationResult({ accepted: true as const, ...recorded });
    }
    return this.admission.admitPost(thread, {
      member: { kind: 'signet', id: signetId },
      displayName: frame.member.displayName,
      postId: input.postId,
      text: input.text,
      permissions,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      executionId: frame.requestId,
      acceptedRevision: frame.acceptedRevision,
    });
  }

  /**
   * `prompt.resolve`: the owner's remote client answers a held prompt of this thread: a tool-gate
   * ask, or a held send, which is validated the way the viewer's answer is.
   */
  resolvePrompt(
    frame: RelayedOperationRequestFrame<'prompt.resolve'>,
  ): RelayedOperationOutcomeOf<'prompt.resolve'> {
    const { threadId } = frame;
    const { promptId, answer } = frame.input;
    if (!this.deps.thread(threadId)) return relayedOperationRefusal('unknown_thread');
    this.signets.noteRevision(frame.signetId, frame.acceptedRevision, threadId, frame.permissions);
    const queue = this.deps.queue;
    const prompt = queue?.get(promptId);
    if (!queue || !prompt || prompt.status !== 'pending' || prompt.threadId !== threadId)
      return relayedOperationRefusal(
        'invalid_request',
        'No pending prompt with that id on this thread',
      );
    const held = (prompt.meta?.conversationHeld as { heldId?: string } | undefined)?.heldId;
    try {
      if (held) this.held.submitHeld(held, answer.action, answer.input, 'remote');
      else if (prompt.meta?.conversationFloorRequest) {
        if (!FLOOR_REQUEST_OPTIONS.some((option) => option.id === answer.action))
          return relayedOperationRefusal(
            'invalid_request',
            `${answer.action} is not an answer this prompt offers`,
          );
        if (!queue.resolve(promptId, answer.action, { by: 'human' }))
          return relayedOperationRefusal('invalid_request', 'The prompt was already answered');
      } else if (typeof prompt.meta?.toolName === 'string') {
        const allowed =
          prompt.kind === 'approval'
            ? ['approved', 'rejected']
            : (prompt.options ?? []).map((option) => option.id);
        if (!allowed.includes(answer.action))
          return relayedOperationRefusal(
            'invalid_request',
            `${answer.action} is not an answer this prompt offers`,
          );
        if (!queue.resolve(promptId, answer.action, { by: 'human', input: answer.input }))
          return relayedOperationRefusal('invalid_request', 'The prompt was already answered');
      } else
        return relayedOperationRefusal(
          'invalid_request',
          'Only a tool-call ask, a held send or a raised hand can be answered remotely',
        );
    } catch (error) {
      return relayedOperationRefusal('invalid_request', (error as Error).message);
    }
    return relayedOperationResult({ resolved: true as const });
  }
}
