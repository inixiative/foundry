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
import { Admission } from './admission';
import { AgentContext } from './agent-context';
import { AgentControls } from './agent-controls';
import { Asides } from './asides';
import { ConversationRules } from './conversation-rules';
import { ConversationThreads } from './conversation-threads';
import { Floor } from './floor';
import { HeldItems } from './held-items';
import { HostedChanges } from './hosted-changes';
import { JournalPump } from './journal-pump';
import { LiveViews } from './live-views';
import { LocalMembers } from './local-members';
import { MemberPosts } from './member-posts';
import { type ConversationMemberView, MemberViews } from './member-views';
import { Mirror } from './mirror';
import { OwnerAuthority } from './owner-authority';
import { OwnerSettings } from './owner-settings';
import { ParticipantsView } from './participants-view';
import { handKey, RaisedHands } from './raised-hands';
import { Relay } from './relay';
import type { ConversationServiceDeps } from './service-deps';
import { Shares } from './shares';
import { SignetMembers } from './signet-members';
import { TurnActors } from './turn-actors';
import type {
  ConversationSettings,
  ConversationWrapper,
  HeldRecord,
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
  private readonly posts: MemberPosts;
  private readonly threads: ConversationThreads;
  private readonly signets: SignetMembers;
  private readonly rules: ConversationRules;
  private readonly shares: Shares;
  private readonly views: LiveViews;
  private readonly memberViews: MemberViews;
  private readonly hands: RaisedHands;
  private readonly locals: LocalMembers;
  private readonly mirror: Mirror;
  private readonly journal: JournalPump;
  private readonly floor: Floor;
  private readonly held: HeldItems;
  private readonly admission: Admission;
  private readonly asides: Asides;
  private readonly ownerSettings: OwnerSettings;
  private readonly ownerAuthority: OwnerAuthority;
  private readonly actors: TurnActors;
  private readonly agentControls: AgentControls;
  private readonly agentContext: AgentContext;
  private readonly participants: ParticipantsView;
  private readonly hostedChanges: HostedChanges;
  private readonly relay: Relay;

  constructor(private readonly deps: ConversationServiceDeps) {
    this.posts = new MemberPosts(deps);
    this.threads = new ConversationThreads(deps);
    this.signets = new SignetMembers(deps, this.threads);
    this.rules = new ConversationRules(deps, this.posts, this.threads, this.signets);
    this.shares = new Shares(deps, this.threads, this.signets);
    this.views = new LiveViews(deps, this.signets, this.shares);
    this.memberViews = new MemberViews(deps, this.threads, this.signets, this.rules, this.views);
    this.hands = new RaisedHands(deps, this.threads, this.rules, (threadId, to) =>
      this.floor.giveConch(threadId, to),
    );
    this.locals = new LocalMembers(deps, this.threads, this.hands);
    this.mirror = new Mirror(deps, this.threads, this.rules, this.memberViews);
    this.journal = new JournalPump(deps, this.signets, this.views, this.locals, this.mirror);
    this.floor = new Floor(
      deps,
      this.threads,
      this.signets,
      this.rules,
      this.memberViews,
      this.hands,
      this.journal,
    );
    this.held = new HeldItems(deps, this.threads, this.rules, this.memberViews, this.journal);
    this.admission = new Admission(
      deps,
      this.threads,
      this.signets,
      this.rules,
      this.locals,
      this.journal,
    );
    this.asides = new Asides(deps, this.threads, this.memberViews, this.journal, this.admission);
    this.ownerSettings = new OwnerSettings(
      deps,
      this.threads,
      this.signets,
      this.rules,
      this.memberViews,
      this.journal,
    );
    this.ownerAuthority = new OwnerAuthority(deps, this.signets);
    this.actors = new TurnActors(deps, this.signets, this.locals);
    this.agentControls = new AgentControls(
      deps,
      this.threads,
      this.rules,
      this.memberViews,
      this.floor,
      this.ownerSettings,
      this.ownerAuthority,
    );
    this.agentContext = new AgentContext(
      deps,
      this.posts,
      this.threads,
      this.signets,
      this.rules,
      this.memberViews,
      this.locals,
      this.mirror,
    );
    this.participants = new ParticipantsView(
      deps,
      this.posts,
      this.threads,
      this.rules,
      this.memberViews,
      this.held,
      this.asides,
      this.agentContext,
    );
    this.hostedChanges = new HostedChanges(
      deps,
      this.posts,
      this.threads,
      this.signets,
      this.rules,
      this.shares,
      this.hands,
    );
    this.relay = new Relay(
      deps,
      this.threads,
      this.signets,
      this.views,
      this.floor,
      this.held,
      this.admission,
      this.asides,
    );
    this.unsubscribe = deps.events?.subscribe((event) => {
      if (event.kind === 'journal' && 'threadId' in event && event.threadId) {
        this.pump(event.threadId);
        // A local member's own thread moved (its turn ended): what waited for it may wake it now.
        for (const host of this.hostsOf(event.threadId)) this.mirror.wake(host, event.threadId);
      }
    });
  }

  private readonly unsubscribe: (() => void) | undefined;

  dispose(): void {
    this.unsubscribe?.();
    for (const open of this.held.open.values()) open.controller.abort();
    this.held.open.clear();
    for (const open of this.hands.hands.values()) open.controller.abort();
    this.hands.hands.clear();
  }

  /** Raise every held item's prompt again: at startup, a pending item survives in the journal (§4.5). */
  raisePending(): number {
    let raised = 0;
    for (const row of this.deps.store.pendingHeld()) {
      const thread = this.deps.thread(row.threadId);
      const record = row.record as unknown as HeldRecord;
      if (!thread || this.held.open.has(record.heldId)) continue;
      this.held.raise(thread, record);
      raised++;
    }
    for (const threadId of this.deps.store.conversationThreads()) {
      // A restart: mirror what local members missed, and wake who should answer.
      this.mirror.mirror(threadId);
      for (const local of this.threads.record(threadId).locals ?? [])
        this.mirror.wake(threadId, local.threadId);
      const thread = this.deps.thread(threadId);
      if (!thread || this.rules.floorState(thread).mode !== 'conch') continue;
      for (const request of this.threads.record(threadId).requests) {
        if (this.hands.hands.has(handKey(threadId, request.member))) continue;
        this.hands.raiseHand(thread, request);
        raised++;
      }
    }
    return raised;
  }

  // Kingdom's socket

  host(): ThreadHostExtensionOptions {
    return this.relay.host();
  }

  admit(
    frame: RelayedOperationRequestFrame<'thread.prompt'>,
  ): RelayedOperationOutcomeOf<'thread.prompt'> {
    return this.relay.admit(frame);
  }

  read(
    frame: RelayedOperationRequestFrame<'thread.read'>,
  ): RelayedOperationOutcomeOf<'thread.read'> {
    return this.views.read(frame);
  }

  hostedChanged(hosted: readonly HostedSignet[], dropped: ReadonlySet<string>): void {
    this.hostedChanges.hostedChanged(hosted, dropped);
  }

  // The thread's runtime

  wraps(threadId: string): boolean {
    return this.agentContext.wraps(threadId);
  }

  roster(threadId: string, held = false): string | undefined {
    return this.agentContext.roster(threadId, held);
  }

  floorNow(threadId: string): string | undefined {
    return this.agentContext.floorNow(threadId);
  }

  deliverNotes(threadId: string, turnId: string | undefined): PromptBlock[] {
    return this.agentContext.deliverNotes(threadId, turnId);
  }

  notePost(
    threadId: string,
    member: ConversationMember,
    postId: string,
  ): { displayName: string; text: string } | undefined {
    return this.posts.notePost(threadId, member, postId);
  }

  pump(threadId: string): void {
    this.journal.pump(threadId);
  }

  turnSettled(threadId: string): void {
    this.journal.turnSettled(threadId);
  }

  ownerInstructed(threadId: string): boolean {
    return this.ownerAuthority.ownerInstructed(threadId);
  }

  ownerSet(threadId: string): boolean {
    return this.ownerAuthority.ownerSet(threadId);
  }

  turnActors(threadId: string, turnId: string): TurnActor[] {
    return this.actors.turnActors(threadId, turnId);
  }

  // The main agent's tools

  send(threadId: string, member: string, text: string, report?: 'post' | 'notify'): string {
    return this.held.send(threadId, member, text, report);
  }

  passConch(threadId: string, member: string | null): string {
    return this.floor.passConch(threadId, member);
  }

  holdPost(
    threadId: string,
    post: { accessId: string; remoteThreadId: string; text: string; inReplyTo?: string },
  ): string {
    return this.held.holdPost(threadId, post);
  }

  postFromLocal(
    memberThreadId: string,
    text: string,
    options: { conversation?: string; inReplyTo?: string } = {},
  ): string {
    return this.admission.postFromLocal(memberThreadId, text, options);
  }

  agentControl(threadId: string, control: Parameters<AgentControls['agentControl']>[1]): string {
    return this.agentControls.agentControl(threadId, control);
  }

  fork(threadId: string, options: { name?: string; task?: string } = {}): string {
    return this.agentControls.fork(threadId, options);
  }

  // The owner, from the viewer

  submitHeld(heldId: string, action: string, input?: string, surface?: string): void {
    this.held.submitHeld(heldId, action, input, surface);
  }

  setFloor(threadId: string, mode: ConversationSettings['floor'] | null): void {
    this.floor.setFloor(threadId, mode);
  }

  giveConch(threadId: string, to: ConversationMember | null): void {
    this.floor.giveConch(threadId, to);
  }

  resume(threadId: string): void {
    this.ownerSettings.resume(threadId);
  }

  pauseByOwner(threadId: string): void {
    this.ownerSettings.pauseByOwner(threadId);
  }

  setAgents(threadId: string, mode: ConversationSettings['agents'] | null): void {
    this.ownerSettings.setAgents(threadId, mode);
  }

  setVoice(threadId: string, agent: string, voice: Voice | null): string {
    return this.ownerSettings.setVoice(threadId, agent, voice);
  }

  setOutbound(threadId: string, member: string, outbound: ConversationOutbound | null): string {
    return this.ownerSettings.setOutbound(threadId, member, outbound);
  }

  shareHistory(threadId: string): void {
    this.shares.shareHistory(threadId);
  }

  joinLocal(hostThreadId: string, memberThreadId: string, displayName?: string): void {
    this.locals.joinLocal(hostThreadId, memberThreadId, displayName);
  }

  leaveLocal(hostThreadId: string, memberThreadId: string): void {
    this.locals.leaveLocal(hostThreadId, memberThreadId);
  }

  hostsOf(memberThreadId: string): string[] {
    return this.locals.hostsOf(memberThreadId);
  }

  aside(
    threadId: string,
    by: { member: ConversationMember; displayName: string },
    text: string,
    postId?: string,
  ): { journalSeq: number; duplicate: boolean } {
    return this.asides.aside(threadId, by, text, postId);
  }

  promoteAside(threadId: string, asideId: string): string {
    return this.asides.promoteAside(threadId, asideId);
  }

  members(threadId: string): ConversationMemberView[] {
    return this.memberViews.members(threadId);
  }

  summary(threadId: string) {
    return this.participants.summary(threadId);
  }

  view(threadId: string) {
    return this.participants.view(threadId);
  }
}
