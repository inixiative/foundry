/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { LiveViews } from './live-views';
import type { LocalMembers } from './local-members';
import { signetMember } from './member-keys';
import type { Mirror } from './mirror';
import { readable } from './readable';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';

/** Carries what a thread’s journal gained to everyone who hears it: local members, then live views. */
export class JournalPump {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly signets: SignetMembers,
    private readonly views: LiveViews,
    private readonly locals: LocalMembers,
    private readonly mirror: Mirror,
  ) {}

  /**
   * Push what each live view hasn't had yet, filtered to its permissions. The socket numbers appends
   * densely per view and skips what the snapshot covered, so pushing twice is harmless.
   */
  pump(threadId: string): void {
    this.mirror.mirror(threadId);
    const live = this.deps.subscriptions();
    // A subscribe the socket refused never reports `ended`: its cursor goes with it here.
    const ids = new Set(live.map((view) => view.subscriptionId));
    for (const id of this.views.cursors.keys()) if (!ids.has(id)) this.views.cursors.delete(id);
    const views = live.filter(
      (view) => view.threadId === threadId && this.views.cursors.has(view.subscriptionId),
    );
    if (!views.length) return;
    const from = Math.min(...views.map((view) => this.views.cursors.get(view.subscriptionId)!));
    const raw = this.deps.store.journalEntries(threadId, { after: from, limit: 10_000 });
    if (!raw.length) return;
    const owners = new Map(
      views.map((view) => [view.subscriptionId, this.signets.isOwnerSignet(view.signetId)]),
    );
    for (const row of raw)
      for (const view of views)
        if (row.seq > this.views.cursors.get(view.subscriptionId)!)
          for (const entry of readable(
            row,
            { member: signetMember(view.signetId), permissions: view.permissions },
            owners.get(view.subscriptionId)!,
          ))
            view.append(entry);
    const last = raw.at(-1)!.seq;
    for (const view of views) this.views.cursors.set(view.subscriptionId, last);
  }

  /**
   * A turn settled on a thread (`TurnService.onSettled`): a host's turn frees the live slot a
   * refused wake waited for; a member's turn lets what arrived during it wake it now.
   */
  turnSettled(threadId: string): void {
    this.pump(threadId);
    for (const host of this.locals.hostsOf(threadId)) this.mirror.wake(host, threadId);
  }
}
