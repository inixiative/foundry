/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { ActionPrompt, Thread } from '@inixiative/foundry-core';
import type {
  RelayedOperationOutcomeOf,
  RelayedOperationRequestFrame,
  ThreadRefusal,
} from '@inixiative/integrations/contracts';
import type { ThreadHostExtensionOptions } from '@inixiative/integrations/providers/foundry/threadHostExtension';
import { relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import type { Admission } from './admission';
import type { Asides } from './asides';
import type { ConversationThreads } from './conversation-threads';
import type { Floor } from './floor';
import type { HeldItems } from './held-items';
import type { LiveViews } from './live-views';
import { signetMember } from './member-keys';
import type { ConversationServiceDeps } from './service-deps';
import type { MemberFrame, SignetMembers } from './signet-members';

type Refused = ReturnType<typeof relayedOperationRefusal<ThreadRefusal>>;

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
        'thread.read': (frame) => this.read(frame),
        'thread.floor': (frame) =>
          this.onOpenThread(frame, (thread) => this.floor.floor(thread, frame)),
        'prompt.resolve': (frame) => this.onThread(frame, () => this.resolvePrompt(frame)),
        'thread.subscribe': (frame) =>
          this.onThread(frame, (thread) => this.views.subscribe(thread, frame)),
      },
      onSubscriptionEnded: (subscription) => this.views.ended(subscription),
    };
  }

  read(
    frame: RelayedOperationRequestFrame<'thread.read'>,
  ): RelayedOperationOutcomeOf<'thread.read'> {
    return this.onThread(frame, (thread) => this.views.read(thread, frame));
  }

  /**
   * The post-in point (§4.2): one synchronous transaction, no `await` inside. Floor and depth are
   * judged here, at admission, never later.
   */
  admit(
    frame: RelayedOperationRequestFrame<'thread.prompt'>,
  ): RelayedOperationOutcomeOf<'thread.prompt'> {
    return this.onOpenThread(frame, (thread) => {
      const { input, permissions } = frame;
      const member = signetMember(frame.signetId);
      const { displayName } = frame.member;
      // A person's aside (M6): out of the log, to every person and no agent; not admitted as a post.
      if (input.aside) {
        const by = { member, displayName };
        const recorded = this.asides.aside(thread.id, by, input.text, input.postId);
        return relayedOperationResult({ accepted: true as const, ...recorded });
      }
      return this.admission.admitPost(thread, {
        member,
        displayName,
        postId: input.postId,
        text: input.text,
        permissions,
        ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
        executionId: frame.requestId,
        acceptedRevision: frame.acceptedRevision,
      });
    });
  }

  /** What a member may still do on a closed thread: read it, and answer a prompt it holds. */
  private onThread<O>(frame: MemberFrame, act: (thread: Thread) => O): O | Refused {
    const thread = this.deps.thread(frame.threadId);
    if (!thread) return relayedOperationRefusal('unknown_thread' as const);
    this.signets.noteFrame(frame);
    return act(thread);
  }

  private onOpenThread<O>(frame: MemberFrame, act: (thread: Thread) => O): O | Refused {
    const closed = this.threads.closedReason(this.deps.thread(frame.threadId));
    return closed ? relayedOperationRefusal(closed) : this.onThread(frame, act);
  }

  /**
   * `prompt.resolve`: the owner's remote client answers a held prompt of this thread: a tool-gate
   * ask, or a held send, which is validated the way the viewer's answer is.
   */
  private resolvePrompt(
    frame: RelayedOperationRequestFrame<'prompt.resolve'>,
  ): RelayedOperationOutcomeOf<'prompt.resolve'> {
    const { promptId, answer } = frame.input;
    const invalid = (message: string) => relayedOperationRefusal('invalid_request', message);
    const queue = this.deps.queue;
    const prompt = queue?.get(promptId);
    if (!queue || prompt?.status !== 'pending' || prompt.threadId !== frame.threadId)
      return invalid('No pending prompt with that id on this thread');
    const meta = prompt.meta ?? {};
    const held = (meta.conversationHeld as { heldId?: string } | undefined)?.heldId;
    if (!held && !meta.conversationFloorRequest && typeof meta.toolName !== 'string')
      return invalid('Only a tool-call ask, a held send or a raised hand can be answered remotely');
    try {
      if (held) this.held.submitHeld(held, answer.action, answer.input, 'remote');
      else if (!offeredBy(prompt).includes(answer.action))
        return invalid(`${answer.action} is not an answer this prompt offers`);
      else queue.resolve(promptId, answer.action, { by: 'human', input: answer.input });
    } catch (error) {
      return invalid((error as Error).message);
    }
    return relayedOperationResult({ resolved: true as const });
  }
}

const offeredBy = (prompt: ActionPrompt) =>
  prompt.kind === 'approval'
    ? ['approved', 'rejected']
    : (prompt.options ?? []).map((option) => option.id);
