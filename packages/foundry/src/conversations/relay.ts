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
import { Refusal } from './refusal';
import type { ConversationServiceDeps } from './service-deps';
import type { MemberFrame, SignetMembers } from './signet-members';
import { startTurn } from './start-turn';
import { OWNER_AUTHOR } from './types';

type Refused = ReturnType<typeof relayedOperationRefusal<ThreadRefusal>>;

const accepted = (recorded: { journalSeq: number; duplicate: boolean }) =>
  relayedOperationResult({ accepted: true as const, ...recorded });

/** The host Kingdom's relayed `operation.request` frames reach over the Installation socket. */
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
      const { input } = frame;
      if (!input.text.trim())
        return relayedOperationRefusal('invalid_request' as const, 'The text is empty');
      const owner = this.signets.isOwnerSignet(frame.signetId);
      const by = owner
        ? OWNER_AUTHOR
        : { member: signetMember(frame.signetId), displayName: frame.member.displayName };
      // A person's aside (M6): out of the log, to every person and no agent; not admitted as a post.
      if (input.aside) return accepted(this.asides.aside(thread.id, by, input.text, input.postId));
      if (owner) return accepted(this.ownerTurn(thread, input));
      return this.admission.admitPost(thread, {
        ...by,
        postId: input.postId,
        text: input.text,
        permissions: frame.permissions,
        ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
        executionId: frame.requestId,
        acceptedRevision: frame.acceptedRevision,
      });
    });
  }

  /** The owner, from another machine: a turn like one he types here, once per `postId`. */
  private ownerTurn(thread: Thread, input: { postId: string; text: string }) {
    const { store } = this.deps;
    const turnId = `turn_${input.postId}`;
    const duplicate = store.turn(turnId)?.threadId === thread.id;
    if (!duplicate) startTurn(this.deps, { threadId: thread.id, turnId, payload: input.text });
    return { journalSeq: store.turnMessageSeq(turnId) ?? 0, duplicate };
  }

  /** What a member may still do on a closed thread: read it, and answer a prompt it holds. */
  private onThread<O>(frame: MemberFrame, act: (thread: Thread) => O): O | Refused {
    const thread = this.deps.thread(frame.threadId);
    if (!thread || this.threads.closedReason(thread) === 'unknown_thread')
      return relayedOperationRefusal('unknown_thread' as const);
    this.signets.rememberFrame(frame);
    try {
      return act(thread);
    } catch (error) {
      if (error instanceof Refusal) return relayedOperationRefusal(error.refusal, error.message);
      throw error;
    }
  }

  private onOpenThread<O>(frame: MemberFrame, act: (thread: Thread) => O): O | Refused {
    const closed = this.threads.closedReason(this.deps.thread(frame.threadId));
    return closed ? relayedOperationRefusal(closed) : this.onThread(frame, act);
  }

  /**
   * `prompt.resolve`: the owner's remote client answers a held prompt of this thread: a tool-gate
   * ask, or a held send, which is validated the way the viewer's answer is. Any grant may carry the
   * call, so who asks is checked here.
   */
  private resolvePrompt(
    frame: RelayedOperationRequestFrame<'prompt.resolve'>,
  ): RelayedOperationOutcomeOf<'prompt.resolve'> {
    const { promptId, answer } = frame.input;
    const invalid = (message: string) => relayedOperationRefusal('invalid_request', message);
    if (!this.signets.isOwnerSignet(frame.signetId))
      return invalid("Only the owner answers this Foundry's prompts");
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
