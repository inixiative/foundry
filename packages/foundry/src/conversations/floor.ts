/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type {
  ConversationMember,
  RelayedOperationOutcomeOf,
  RelayedOperationRequestFrame,
  ThreadRefusal,
} from '@inixiative/integrations/contracts';
import { relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { dropLapsedConch, moveConch } from './floor-rules';
import type { JournalPump } from './journal-pump';
import { localOf } from './local-member';
import type { MemberViews } from './member-views';
import type { RaisedHands } from './raised-hands';
import { Refusal } from './refusal';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type ConversationSettings, OWNER_MEMBER } from './types';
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
    private readonly journal: JournalPump,
  ) {}

  /** `thread.floor`: ask for the conch, pass it, or release it, decided in one transaction (§4.3). */
  floor(
    frame: RelayedOperationRequestFrame<'thread.floor'>,
  ): RelayedOperationOutcomeOf<'thread.floor'> {
    const thread = this.deps.thread(frame.threadId);
    const closed = this.threads.closedReason(thread);
    if (closed || !thread) return relayedOperationRefusal(closed ?? 'unknown_thread');
    this.signets.noteRevision(frame.signetId, frame.acceptedRevision, thread.id, frame.permissions);
    const me: ConversationMember = { kind: 'signet', id: frame.signetId };
    const action = frame.input.floor;
    let outcome: ThreadRefusal | null;
    try {
      outcome = this.deps.store.transaction(() => {
        const record = this.threads.record(thread.id);
        const settings = this.rules.settings(thread, record);
        const lapsed = dropLapsedConch(record);
        if (settings.floor !== 'conch') {
          if (lapsed) this.threads.save(thread, record);
          return action.action === 'request' ? null : ('floor_denied' as const);
        }
        const conch = record.invitations.find((invitation) => invitation.standing);
        if (action.action === 'request') {
          if (!record.requests.some((request) => sameMember(request.member, me)))
            record.requests.push({
              member: me,
              displayName: frame.member.displayName,
              at: new Date().toISOString(),
            });
          this.threads.save(thread, record);
          return null;
        }
        // A member holding `member.take` takes the conch without being given it (§4.9).
        if (action.action === 'take') {
          if (!frame.permissions.includes('member.take')) {
            if (lapsed) this.threads.save(thread, record);
            return 'floor_denied' as const;
          }
          moveConch(record, settings, me, me);
          this.threads.save(thread, record);
          return null;
        }
        if (!conch || !sameMember(conch.to, me)) {
          if (lapsed) this.threads.save(thread, record);
          return 'floor_denied' as const;
        }
        if (action.action === 'release') moveConch(record, settings, null, me);
        else {
          if (
            (action.to.kind === 'signet' && !this.signets.isMember(thread.id, action.to.id)) ||
            (action.to.kind === 'local' && !localOf(record, action.to.id))
          )
            throw new Refusal(
              'invalid_request',
              'The conch can pass only to a member of this conversation',
            );
          moveConch(record, settings, action.to.kind === 'owner' ? null : action.to, me);
        }
        this.threads.save(thread, record);
        return null;
      });
    } catch (error) {
      if (error instanceof Refusal) return relayedOperationRefusal(error.refusal, error.message);
      throw error;
    }
    if (!outcome && action.action === 'request' && this.rules.floorState(thread).mode === 'conch')
      this.hands.raiseHand(thread, { member: me, displayName: frame.member.displayName });
    this.hands.settleHands(thread.id);
    this.deps.changed?.(thread.id);
    if (outcome) return relayedOperationRefusal(outcome);
    return relayedOperationResult(this.rules.floorState(thread));
  }

  /** `pass_conch`: the main agent passes the conch, only when `conch.agentMayPass` (§4.3). */
  passConch(threadId: string, member: string | null): string {
    const thread = this.deps.thread(threadId);
    if (!thread || this.threads.closedReason(thread)) throw Error('This thread is not open');
    const record = this.threads.record(thread.id);
    const settings = this.rules.settings(thread, record);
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
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      if (mode) record.settings.floor = mode;
      else delete record.settings.floor;
      const floor = this.rules.settings(thread, record).floor;
      if (floor !== 'conch') {
        record.invitations = record.invitations.filter((invitation) => !invitation.standing);
        record.requests = [];
      }
      // Reply invitations belong to the mode that made them; a commission outlives a mode change (M3).
      if (floor !== 'speak-when-spoken-to')
        record.invitations = record.invitations.filter(
          (invitation) => invitation.standing || invitation.commission,
        );
      this.threads.save(thread, record);
    });
    this.hands.settleHands(threadId);
    this.deps.changed?.(threadId);
    this.journal.pump(threadId);
  }

  /** The owner gives the conch to a member, or takes it back (null: the host holds it). */
  giveConch(threadId: string, to: ConversationMember | null): void {
    const thread = this.threads.requireThread(threadId);
    this.deps.store.transaction(() => {
      const record = this.threads.record(thread.id);
      const settings = this.rules.settings(thread, record);
      if (settings.floor !== 'conch') throw Error('This conversation does not use the conch');
      if (
        (to?.kind === 'signet' && !this.signets.isMember(thread.id, to.id)) ||
        (to?.kind === 'local' && !localOf(record, to.id))
      )
        throw Error('The conch can pass only to a member of this conversation');
      dropLapsedConch(record);
      moveConch(record, settings, to && to.kind !== 'owner' ? to : null, OWNER_MEMBER);
      this.threads.save(thread, record);
    });
    this.hands.settleHands(threadId);
    this.deps.changed?.(threadId);
    this.journal.pump(threadId);
  }
}
