/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { LiveViews } from './live-views';
import type { LocalMembers } from './local-members';
import type { LocalWakes } from './local-wakes';
import type { Mirror } from './mirror';

/** What follows when a thread's journal moves: local members hear it and wake, live views get it. */
export class JournalPump {
  constructor(
    private readonly views: LiveViews,
    private readonly locals: LocalMembers,
    private readonly mirror: Mirror,
    private readonly wakes: LocalWakes,
  ) {}

  pump(threadId: string): void {
    this.mirror.mirror(threadId);
    this.wakes.wakeMembers(threadId);
    this.views.push(threadId);
  }

  /**
   * A turn settled on a thread (`TurnService.onSettled`), or its journal moved: a host's turn frees the
   * live slot a refused wake waited for; a member's turn lets what arrived during it wake it now.
   */
  turnSettled(threadId: string): void {
    this.pump(threadId);
    for (const host of this.locals.hostsOf(threadId)) this.wakes.wake(host, threadId);
  }
}
