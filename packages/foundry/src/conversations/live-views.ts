/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type {
  RelayedOperationOutcomeOf,
  RelayedOperationRequestFrame,
} from '@inixiative/integrations/contracts';
import type { ThreadSubscription } from '@inixiative/integrations/providers/foundry/threadHostExtension';
import { relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import { seenKey, signetMember } from './member-keys';
import { readable } from './readable';
import type { ConversationServiceDeps } from './service-deps';
import type { Shares } from './shares';
import type { SignetMembers } from './signet-members';
import { capView } from './view';

/** How many journal rows one read or snapshot looks at before it says there is more. */
export const RAW_READ = 5_000;

/** The read-off point (§4.7): a member’s read, and its live view with the cursor it was pushed through. */
export class LiveViews {
  /** Each live view's cursor: the journal seq it has been pushed through. */
  readonly cursors = new Map<string, number>();
  /** When each member was last seen on a thread (`<member key>@<threadId>`): a view opened or closed. */
  readonly seen = new Map<string, number>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly signets: SignetMembers,
    private readonly shares: Shares,
  ) {}

  /** `thread.read`: the member's view after `afterSeq`, oldest first, cut at the read cap (§4.7). */
  read(
    frame: RelayedOperationRequestFrame<'thread.read'>,
  ): RelayedOperationOutcomeOf<'thread.read'> {
    const thread = this.deps.thread(frame.threadId);
    if (!thread) return relayedOperationRefusal('unknown_thread');
    this.signets.noteRevision(frame.signetId, frame.acceptedRevision, thread.id, frame.permissions);
    this.seen.set(seenKey(signetMember(frame.signetId), thread.id), Date.now());
    const owner = this.signets.isOwnerSignet(frame.signetId);
    const after = Math.max(frame.input.afterSeq ?? 0, owner ? 0 : this.shares.sharedFrom(thread));
    const raw = this.deps.store.journalEntries(thread.id, { after, limit: RAW_READ });
    const reader = { member: signetMember(frame.signetId), permissions: frame.permissions };
    const entries = raw.flatMap((row) => readable(row, reader, owner));
    const more = raw.length === RAW_READ;
    return relayedOperationResult(
      capView(
        entries,
        more ? raw.at(-1)!.seq : this.deps.store.journalSeq(thread.id),
        'forward',
        more,
      ),
    );
  }

  /**
   * `thread.subscribe`: the member's live view, atomically. The socket registered the subscription
   * before this runs and holds what is pushed meanwhile; the view's `journalSeq` is where both start.
   */
  subscribe(
    frame: RelayedOperationRequestFrame<'thread.subscribe'>,
  ): RelayedOperationOutcomeOf<'thread.subscribe'> {
    const thread = this.deps.thread(frame.threadId);
    if (!thread) return relayedOperationRefusal('unknown_thread');
    this.signets.noteRevision(frame.signetId, frame.acceptedRevision, thread.id, frame.permissions);
    const journalSeq = this.deps.store.journalSeq(thread.id);
    const owner = this.signets.isOwnerSignet(frame.signetId);
    const from = owner ? 0 : this.shares.sharedFrom(thread);
    const raw = this.deps.store.journalEntries(thread.id, { newest: true, limit: RAW_READ });
    const reader = { member: signetMember(frame.signetId), permissions: frame.permissions };
    const entries = raw
      .filter((row) => row.seq > from)
      .flatMap((row) => readable(row, reader, owner));
    this.cursors.set(frame.requestId, journalSeq);
    this.seen.set(seenKey(signetMember(frame.signetId), thread.id), Date.now());
    this.deps.changed?.(thread.id);
    return relayedOperationResult(capView(entries, journalSeq, 'newest', raw.length === RAW_READ));
  }

  /** A member's view closed (left, lease lapsed, socket dropped): it stops being pushed. */
  ended(subscription: ThreadSubscription, _reason: string): void {
    this.cursors.delete(subscription.subscriptionId);
    this.seen.set(seenKey(signetMember(subscription.signetId), subscription.threadId), Date.now());
    this.deps.changed?.(subscription.threadId);
  }
}
