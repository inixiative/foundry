/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { PromptBlock } from '@inixiative/foundry-core';
import type {
  ConversationMember,
  ConversationOutbound,
  RelayedOperationOutcomeOf,
  RelayedOperationRequestFrame,
} from '@inixiative/integrations/contracts';
import type { ThreadHostExtensionOptions } from '@inixiative/integrations/providers/foundry/threadHostExtension';
import type { HostedSignet } from '@inixiative/signet';
import { conversationParts } from './conversation-parts';
import type { ConversationMemberView } from './member-views';
import type { ConversationServiceDeps } from './service-deps';
import type {
  AgentControl,
  ConversationSettings,
  ConversationWrapper,
  TurnActor,
  Voice,
} from './types';

/**
 * The conversation wrapper of a main thread (docs/reference/CONVERSATIONS.md §4): the one post-in
 * point (`thread.prompt`), the one read-off point (`thread.read`, `thread.subscribe`), the floor,
 * held sends, and the notes and turns a post becomes on the thread's existing paths. It is also the
 * host Kingdom's relayed `operation.request` frames reach over the Installation socket. Admission trusts the
 * frame: Kingdom's admission is the membership check.
 */
export class ConversationService implements ConversationWrapper {
  private readonly parts: ReturnType<typeof conversationParts>;
  private readonly unsubscribe: (() => void) | undefined;

  constructor(private readonly deps: ConversationServiceDeps) {
    this.parts = conversationParts(deps);
    this.unsubscribe = deps.events?.subscribe((event) => {
      // A local member's own thread moved (its turn ended): what waited for it may wake it now.
      if (event.kind === 'journal' && 'threadId' in event && event.threadId)
        this.turnSettled(event.threadId);
    });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.parts.held.prompts.withdrawAll();
    this.parts.hands.prompts.withdrawAll();
    this.parts.controls.prompts.withdrawAll();
  }

  /** At startup: held items and raised hands ask the owner again, and local members catch up. */
  raisePending(): void {
    this.parts.held.raisePending();
    for (const threadId of this.deps.store.conversationThreads()) {
      // A restart: mirror what local members missed, and wake who should answer.
      this.pump(threadId);
      const thread = this.deps.thread(threadId);
      if (thread) this.parts.hands.settle(thread);
    }
  }

  // Kingdom's socket

  host(): ThreadHostExtensionOptions {
    return this.parts.relay.host();
  }

  admit(
    frame: RelayedOperationRequestFrame<'thread.prompt'>,
  ): RelayedOperationOutcomeOf<'thread.prompt'> {
    return this.parts.relay.admit(frame);
  }

  read(
    frame: RelayedOperationRequestFrame<'thread.read'>,
  ): RelayedOperationOutcomeOf<'thread.read'> {
    return this.parts.relay.read(frame);
  }

  hostedChanged(hosted: readonly HostedSignet[], dropped: ReadonlySet<string>): void {
    this.parts.hostedChanges.hostedChanged(hosted, dropped);
  }

  // The thread's runtime

  wraps(threadId: string): boolean {
    return this.parts.context.wraps(threadId);
  }

  roster(threadId: string, held = false): string | undefined {
    return this.parts.context.roster(threadId, held);
  }

  floorNow(threadId: string): string | undefined {
    return this.parts.context.floorNow(threadId);
  }

  deliverNotes(threadId: string, turnId: string | undefined): PromptBlock[] {
    return this.parts.context.deliverNotes(threadId, turnId);
  }

  notePost(
    threadId: string,
    member: ConversationMember,
    postId: string,
  ): { displayName: string; text: string } | undefined {
    return this.parts.posts.notePost(threadId, member, postId);
  }

  pump(threadId: string): void {
    this.parts.pump.pump(threadId);
  }

  turnSettled(threadId: string): void {
    this.parts.pump.turnSettled(threadId);
  }

  ownerInstructed(threadId: string): boolean {
    return this.parts.authority.ownerInstructed(threadId);
  }

  ownerSet(threadId: string): boolean {
    return this.parts.authority.ownerSet(threadId);
  }

  turnActors(threadId: string, turnId: string): TurnActor[] {
    return this.parts.actors.turnActors(threadId, turnId);
  }

  // The main agent's tools

  send(threadId: string, member: string, text: string, report?: 'post' | 'notify'): string {
    return this.parts.held.send(threadId, member, text, report);
  }

  passConch(threadId: string, member: string | null): string {
    return this.parts.floor.passConch(threadId, member);
  }

  holdPost(
    threadId: string,
    post: { accessId: string; remoteThreadId: string; text: string; inReplyTo?: string },
  ): string {
    return this.parts.held.holdPost(threadId, post);
  }

  postFromLocal(
    memberThreadId: string,
    text: string,
    options: { conversation?: string; inReplyTo?: string } = {},
  ): string {
    return this.parts.localPosts.post(memberThreadId, text, options);
  }

  agentControl(threadId: string, control: AgentControl): string {
    return this.parts.controls.agentControl(threadId, control);
  }

  fork(threadId: string, options: { name?: string; task?: string } = {}): string {
    return this.parts.controls.fork(threadId, options);
  }

  // The owner, from the viewer

  submitHeld(heldId: string, action: string, input?: string, surface?: string): void {
    this.parts.held.submitHeld(heldId, action, input, surface);
  }

  setFloor(threadId: string, mode: ConversationSettings['floor'] | null): void {
    this.parts.floor.setFloor(threadId, mode);
  }

  giveConch(threadId: string, to: ConversationMember | null): void {
    this.parts.floor.giveConch(threadId, to);
  }

  resume(threadId: string): void {
    this.parts.settings.resume(threadId);
  }

  pauseByOwner(threadId: string): void {
    this.parts.settings.pauseByOwner(threadId);
  }

  setAgents(threadId: string, mode: ConversationSettings['agents'] | null): void {
    this.parts.settings.setAgents(threadId, mode);
  }

  setVoice(threadId: string, agent: string, voice: Voice | null): string {
    return this.parts.settings.setVoice(threadId, agent, voice);
  }

  setOutbound(threadId: string, member: string, outbound: ConversationOutbound | null): string {
    return this.parts.settings.setOutbound(threadId, member, outbound);
  }

  shareHistory(threadId: string): void {
    this.parts.shares.shareHistory(threadId);
  }

  joinLocal(hostThreadId: string, memberThreadId: string, displayName?: string): void {
    this.parts.locals.joinLocal(hostThreadId, memberThreadId, displayName);
  }

  leaveLocal(hostThreadId: string, memberThreadId: string): void {
    this.parts.locals.leaveLocal(hostThreadId, memberThreadId);
  }

  hostsOf(memberThreadId: string): string[] {
    return this.parts.locals.hostsOf(memberThreadId);
  }

  aside(
    threadId: string,
    by: { member: ConversationMember; displayName: string },
    text: string,
    postId?: string,
  ): { journalSeq: number; duplicate: boolean } {
    return this.parts.asides.aside(threadId, by, text, postId);
  }

  promoteAside(threadId: string, asideId: string): string {
    return this.parts.asides.promoteAside(threadId, asideId);
  }

  members(threadId: string): ConversationMemberView[] {
    return this.parts.memberViews.members(threadId);
  }

  summary(threadId: string) {
    return this.parts.participants.summary(threadId);
  }

  view(threadId: string) {
    return this.parts.participants.view(threadId);
  }
}
