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
} from '@inixiative/integrations/contracts';
import type { ThreadSubscription } from '@inixiative/integrations/providers/foundry/threadHostExtension';
import { relayedOperationResult } from '@inixiative/signet';
import { seenKey, signetMember } from './member-keys';
import type { ConversationServiceDeps } from './service-deps';
import type { Shares } from './shares';
import type { SignetMembers } from './signet-members';
import { capView, readableEntries, type ThreadReader } from './view';

/** How many journal rows one read or snapshot looks at before it says there is more. */
const RAW_READ = 5_000;

/** The read-off point (§4.7): a member's read, and its live view with the cursor it was pushed through. */
export class LiveViews {
  /** Each live view's cursor: the journal seq it has been pushed through. */
  private readonly cursors = new Map<string, number>();
  /** When each member was last seen on a thread (`<member key>@<threadId>`): a view opened or closed. */
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly signets: SignetMembers,
    private readonly shares: Shares,
  ) {}

  /** `thread.read`: the member's view after `afterSeq`, oldest first, cut at the read cap (§4.7). */
  read(
    thread: Thread,
    frame: RelayedOperationRequestFrame<'thread.read'>,
  ): RelayedOperationOutcomeOf<'thread.read'> {
    this.see(frame);
    const reader = this.reader(frame);
    const after = Math.max(
      frame.input.afterSeq ?? 0,
      reader.owner ? 0 : this.shares.ensureSharedFromSeq(thread),
    );
    const raw = this.deps.store.journalEntries(thread.id, { after, limit: RAW_READ });
    const entries = raw.flatMap((row) => readableEntries(row, reader));
    const more = raw.length === RAW_READ;
    const through = more ? raw.at(-1)!.seq : this.deps.store.journalSeq(thread.id);
    return relayedOperationResult(capView(entries, through, 'forward', more));
  }

  /**
   * `thread.subscribe`: the member's live view, atomically. The socket registered the subscription
   * before this runs and holds what is pushed meanwhile; the view's `journalSeq` is where both start.
   */
  subscribe(
    thread: Thread,
    frame: RelayedOperationRequestFrame<'thread.subscribe'>,
  ): RelayedOperationOutcomeOf<'thread.subscribe'> {
    const journalSeq = this.deps.store.journalSeq(thread.id);
    const reader = this.reader(frame);
    const from = reader.owner ? 0 : this.shares.ensureSharedFromSeq(thread);
    const raw = this.deps.store.journalEntries(thread.id, { newest: true, limit: RAW_READ });
    const entries = raw
      .filter((row) => row.seq > from)
      .flatMap((row) => readableEntries(row, reader));
    this.cursors.set(frame.requestId, journalSeq);
    this.see(frame);
    this.deps.changed?.(thread.id);
    return relayedOperationResult(capView(entries, journalSeq, 'newest', raw.length === RAW_READ));
  }

  /** A member's view closed (left, lease lapsed, socket dropped): it stops being pushed. */
  ended(subscription: ThreadSubscription): void {
    this.cursors.delete(subscription.subscriptionId);
    this.see(subscription);
    this.deps.changed?.(subscription.threadId);
  }

  /**
   * Push what each live view hasn't had yet, filtered to its permissions. The socket numbers appends
   * densely per view and skips what the snapshot covered, so pushing twice is harmless.
   */
  push(threadId: string): void {
    // A subscribe the socket refused never reports `ended`: its cursor goes with it here.
    const live = new Set(this.deps.subscriptions().map((view) => view.subscriptionId));
    for (const id of this.cursors.keys()) if (!live.has(id)) this.cursors.delete(id);
    const views = this.of(threadId);
    if (!views.length) return;
    const from = Math.min(...views.map((view) => this.cursors.get(view.subscriptionId)!));
    const raw = this.deps.store.journalEntries(threadId, { after: from, limit: 10_000 });
    if (!raw.length) return;
    const readers = views.map((view) => ({
      view,
      pushed: this.cursors.get(view.subscriptionId)!,
      reader: this.reader(view),
    }));
    for (const row of raw)
      for (const { view, pushed, reader } of readers)
        if (row.seq > pushed) for (const entry of readableEntries(row, reader)) view.append(entry);
    for (const view of views) this.cursors.set(view.subscriptionId, raw.at(-1)!.seq);
  }

  /** The live views of a thread. */
  of(threadId: string) {
    return this.deps
      .subscriptions()
      .filter((view) => view.threadId === threadId && this.cursors.has(view.subscriptionId));
  }

  /** When a member was last seen on a thread in this run: 0, never. */
  lastSeen(member: ConversationMember, threadId: string): number {
    return this.seen.get(seenKey(member, threadId)) ?? 0;
  }

  private see({ signetId, threadId }: { signetId: string; threadId: string }): void {
    this.seen.set(seenKey(signetMember(signetId), threadId), Date.now());
  }

  private reader(view: {
    signetId: string;
    permissions: ThreadReader['permissions'];
  }): ThreadReader {
    return {
      member: signetMember(view.signetId),
      permissions: view.permissions,
      owner: this.signets.isOwnerSignet(view.signetId),
    };
  }
}
