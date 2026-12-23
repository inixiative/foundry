/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type {
  ConversationMember,
  RelayedOperationOutcomeOf,
  RelayedOperationRequestFrame,
  ThreadRefusal,
} from '@inixiative/integrations/contracts';
import { relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { clearConch, conchOf, dropLapsed, moveConch } from './floor-rules';
import type { JournalPump } from './journal-pump';
import { localOf } from './local-member';
import { signetMember } from './member-keys';
import type { MemberViews } from './member-views';
import type { RaisedHands } from './raised-hands';
import { Refusal } from './refusal';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type ConversationRecord, type ConversationSettings, OWNER_MEMBER } from './types';
import { sameMember } from './view';

/** Who may speak (§4.3): the floor’s mode, and the conch as members, the owner and his agent move it. */
export class Floor {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly memberViews: MemberViews,
    private readonly hands: RaisedHands,
    private readonly pump: JournalPump,
  ) {}

  /** `thread.floor`: ask for the conch, pass it, or release it, decided in one transaction (§4.3). */
  floor(
    thread: Thread,
    frame: RelayedOperationRequestFrame<'thread.floor'>,
  ): RelayedOperationOutcomeOf<'thread.floor'> {
    const me = signetMember(frame.signetId);
    let refusal: ThreadRefusal | null;
    try {
      refusal = this.deps.store.transaction(() => this.act(thread, me, frame));
    } catch (error) {
      if (error instanceof Refusal) return relayedOperationRefusal(error.refusal, error.message);
      throw error;
    }
    const floor = this.rules.floorState(thread);
    if (!refusal && frame.input.floor.action === 'request' && floor.mode === 'conch')
      this.hands.raiseHand(thread, { member: me, displayName: frame.member.displayName });
    this.hands.settleHands(thread.id);
    this.deps.changed?.(thread.id);
    return refusal ? relayedOperationRefusal(refusal) : relayedOperationResult(floor);
  }

  /** One member's floor action, decided in one transaction: null when it stands, else its refusal (§4.3). */
  private act(
    thread: Thread,
    me: ConversationMember,
    frame: RelayedOperationRequestFrame<'thread.floor'>,
  ): ThreadRefusal | null {
    const { floor: asked } = frame.input;
    const record = this.threads.record(thread.id);
    const settings = this.rules.settings(thread, record);
    if (dropLapsed(record)) this.threads.save(thread, record);
    if (settings.floor !== 'conch') return asked.action === 'request' ? null : 'floor_denied';
    if (asked.action === 'request') {
      if (record.requests.some((request) => sameMember(request.member, me))) return null;
      const { displayName } = frame.member;
      record.requests.push({ member: me, displayName, at: new Date().toISOString() });
    } else if (asked.action === 'take') {
      // A member holding `member.take` takes the conch without being given it (§4.9).
      if (!frame.permissions.includes('member.take')) return 'floor_denied';
      moveConch(record, settings, me, me);
    } else {
      if (!sameMember(conchOf(record)?.to ?? null, me)) return 'floor_denied';
      const to = asked.action === 'pass' && asked.to.kind !== 'owner' ? asked.to : null;
      if (to) this.requireMember(thread, record, to);
      moveConch(record, settings, to, me);
    }
    this.threads.save(thread, record);
    return null;
  }

  /** The conch goes only to a member of this conversation. */
  private requireMember(thread: Thread, record: ConversationRecord, to: ConversationMember): void {
    const member =
      to.kind === 'signet' ? this.signets.isMember(thread.id, to.id) : !!localOf(record, to.id);
    if (!member)
      throw new Refusal(
        'invalid_request',
        'The conch can pass only to a member of this conversation',
      );
  }

  /** `pass_conch`: the main agent passes the conch, only when `conch.agentMayPass` (§4.3). */
  passConch(threadId: string, member: string | null): string {
    const thread = this.threads.requireOpen(threadId);
    const settings = this.rules.settings(thread, this.threads.record(thread.id));
    if (settings.floor !== 'conch') throw Error('This conversation does not use the conch');
    if (!settings.conch.agentMayPass)
      throw Error(
        'The owner has not let the agent pass the conch (conversations.conch.agentMayPass)',
      );
    const to = member === null ? null : this.memberViews.findMember(threadId, member);
    this.giveConch(thread.id, to?.member ?? null);
    return to ? `The conch is with ${to.displayName}.` : 'The conch is with the host.';
  }

  /** Set the thread's floor mode (its own override, the last step of the cascade). */
  setFloor(threadId: string, mode: ConversationSettings['floor'] | null): void {
    const thread = this.threads.requireThread(threadId);
    this.threads.change(thread, (record) => {
      if (mode) record.settings.floor = mode;
      else delete record.settings.floor;
      const { floor } = this.rules.settings(thread, record);
      if (floor !== 'conch') clearConch(record);
      // Reply invitations belong to the mode that made them; a commission outlives a mode change (M3).
      if (floor !== 'speak-when-spoken-to')
        record.invitations = record.invitations.filter(
          (invitation) => invitation.standing || invitation.commission,
        );
    });
    this.hands.settleHands(threadId);
    this.deps.changed?.(threadId);
    this.pump.pump(threadId);
  }

  /** The owner gives the conch to a member, or takes it back (null: the host holds it). */
  giveConch(threadId: string, to: ConversationMember | null): void {
    const thread = this.threads.requireThread(threadId);
    this.threads.change(thread, (record) => {
      const settings = this.rules.settings(thread, record);
      if (settings.floor !== 'conch') throw Error('This conversation does not use the conch');
      if (to) this.requireMember(thread, record, to);
      dropLapsed(record);
      moveConch(record, settings, to, OWNER_MEMBER);
    });
    this.hands.settleHands(threadId);
    this.deps.changed?.(threadId);
    this.pump.pump(threadId);
  }
}
