/**
 * @atlas
 * @kind type
 * @partOf feature:conversations
 */
import type { ActionQueue, EventStream, Thread } from '@inixiative/foundry-core';
import type { HostedSignet } from '@inixiative/signet';
import type { LocalSessionStore } from '../persistence/local-session-store';
import type { HeldThreadSubscription } from '../providers/kingdom-installation-connection';
import type { TurnAcceptance, TurnRequest } from '../turns/turn-service';
import type { ProjectSettingsConfig } from '../viewer/config';
import type { FoundryConversationSettings, HeldRecord } from './types';

export interface ConversationServiceDeps {
  store: LocalSessionStore;
  /** A thread this Foundry runs (restored threads included). */
  thread: (threadId: string) => Thread | undefined;
  /** Every thread this Foundry runs: the shares are marked over them. */
  threads: () => readonly Thread[];
  /**
   * Bring an archived thread back (TurnService.reopen): an admitted post revives it (§4.2). The
   * turn path reopens on its own; a note needs this.
   */
  reopen?: (threadId: string) => void;
  /** Whether `reopen` can bring this archived thread back; one that can't stays closed. */
  canReopen?: (threadId: string) => boolean;
  /** The one turn path; bound once the routes exist. */
  turns: () => {
    accept(request: TurnRequest): TurnAcceptance;
    interrupt(threadId: string, turnId: string): Promise<unknown>;
    /** The turn running on a thread now, if any (the plain-text control gate reads it). */
    runningTurn?(threadId: string): string | null;
  } | null;
  /** Owner prompts: held sends and posts wait here (the feedback service's pattern). */
  queue: ActionQueue | null;
  /** The machine's settings for a project (the cascade's personal layer). */
  project: (projectId: string) => ProjectSettingsConfig | undefined;
  /** This Foundry's own `conversations` setting: what a member of each audience starts with. */
  joining?: () => FoundryConversationSettings | undefined;
  /** Every Signet issued on this Foundry's integrations, as of the latest snapshot. */
  hosted: () => readonly HostedSignet[];
  /** Whether a paired Kingdom may list Signets `hosted` lacks: it hasn't answered, or not readably. */
  hostedUnread?: () => boolean;
  /** Every member view this host is pushing. */
  subscriptions: () => readonly HeldThreadSubscription[];
  /** Journal notices: a member-visible entry may have been written (owner and agent messages). */
  events?: EventStream;
  /** Deliver a released `post` through the held Signet it names (the joining side, `kingdom_post`). */
  deliverPost?: (record: HeldRecord) => Promise<{ executionId?: string; error?: string }>;
  /** The thread list changed for this thread (unread posts, a pause, a held item). */
  changed?: (threadId: string) => void;
  /** The thread's journal changed outside a turn (the viewer re-reads it). */
  journalChanged?: (thread: Thread) => void;
  /**
   * Make a fork: a new top-level thread cut at `atSeq` of the source, its first message `task`
   * (the viewer's fork, CORE-004's portable form). Bound once the routes exist.
   */
  fork?: () =>
    | ((
        sourceThreadId: string,
        options: { atSeq: number; name?: string; task?: string; confirmed?: boolean },
      ) => { threadId: string; name: string })
    | null;
  log?: (message: string) => void;
  /**
   * Whether the thread's worker answers each tool call before it runs (Claude), so a member's act
   * level can hold (§4.12). Codex and Muse can't, so they take no post from a member below `full`.
   */
  gatesEachCall?: (thread: Thread) => boolean;
}
