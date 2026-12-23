/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { LiveViews } from './live-views';
import type { LocalMembers } from './local-members';
import type { LocalWakes } from './local-wakes';
import type { Mirror } from './mirror';
import type { ConversationServiceDeps } from './service-deps';

/** What follows a change to a conversation: everyone it concerns hears of it. */
export class ConversationChanges {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly views: LiveViews,
    private readonly locals: LocalMembers,
    private readonly mirror: Mirror,
    private readonly wakes: LocalWakes,
  ) {}

  /** After any write that members may see, or that changes who may speak. */
  publish(threadId: string): void {
    this.deps.changed?.(threadId);
    this.catchUp(threadId);
  }

  /** Its members catch up: local ones hear what was said and may wake, live views are pushed it. */
  catchUp(threadId: string): void {
    this.mirror.mirror(threadId);
    this.wakes.wakeMembers(threadId);
    this.views.push(threadId);
  }

  /**
   * A turn settled on a thread (`TurnService.onSettled`), or its journal moved: a host's turn frees the
   * live slot a refused wake waited for; a member's turn lets what arrived during it wake it now.
   */
  turnSettled(threadId: string): void {
    this.catchUp(threadId);
    for (const host of this.locals.hostsOf(threadId)) this.wakes.wake(host, threadId);
  }
}
