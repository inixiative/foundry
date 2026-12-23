/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { type ActionResolution, newId, type Thread } from '@inixiative/foundry-core';
import { boundedText } from './bounded-text';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { JournalPump } from './journal-pump';
import type { MemberViews } from './member-views';
import type { OpenHeld } from './open-prompt';
import type { ConversationServiceDeps } from './service-deps';
import {
  type HeldDeliveryRecord,
  type HeldRecord,
  type HeldResolutionRecord,
  OWNER_MEMBER,
} from './types';

export const HELD_OPTIONS = [
  { id: 'release', label: 'Release' },
  { id: 'edit', label: 'Edit, then release' },
  { id: 'withdraw', label: 'Withdraw' },
] as const;

/** What leaves a thread (§4.5): sends to members and posts elsewhere, held for the owner’s review. */
export class HeldItems {
  readonly open = new Map<string, OpenHeld>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly memberViews: MemberViews,
    private readonly journal: JournalPump,
  ) {}

  /**
   * `send_to_member`: the only thing addressed to a member, itself a main-thread entry (§4.5). The
   * host's outbound setting for the member is enforced here: `auto` writes a released send;
   * `review` writes a pending one and asks the owner. Returns at once.
   */
  send(threadId: string, member: string, text: string, report?: 'post' | 'notify'): string {
    const thread = this.deps.thread(threadId);
    if (!thread || this.threads.closedReason(thread)) throw Error('This thread is not open');
    const target = this.memberViews.findMember(threadId, member);
    // A commission is the one thing a listening agent may send: a person asked for the task (M7).
    const record = this.threads.record(thread.id);
    if (
      !report &&
      this.rules.voice(record, this.rules.settings(thread, record), 'host') === 'listening'
    )
      throw Error(
        'You are listening in this conversation until the owner lets you speak (set_voice, or conversations.agents)',
      );
    const body = boundedText(text);
    // The owner's own agents take what his agent sends them at once (Aron, 2026-11-01).
    const outbound = target.outbound;
    this.hold(thread, {
      kind: 'send',
      text: body,
      outbound,
      to: target.member,
      toName: target.displayName,
      ...(report
        ? {
            commission:
              outbound === 'auto'
                ? { report, expiresAt: this.commissionExpiry(thread) }
                : { report },
          }
        : {}),
    });
    if (target.member.kind === 'local') this.journal.pump(thread.id);
    return outbound === 'auto'
      ? `Sent to ${target.displayName}.`
      : `Held for the owner's review before it reaches ${target.displayName}; you'll see nothing back until it is released.`;
  }

  /**
   * `kingdom_post`, on the joining side: a post into a conversation this Foundry joined through a
   * Signet it holds. Held for this owner first (pending + prompt), always; delivered on release.
   */
  holdPost(
    threadId: string,
    post: { accessId: string; remoteThreadId: string; text: string; inReplyTo?: string },
  ): string {
    const thread = this.deps.thread(threadId);
    if (!thread || this.threads.closedReason(thread)) throw Error('This thread is not open');
    const record = this.threads.record(thread.id);
    if (this.rules.voice(record, this.rules.settings(thread, record), 'host') === 'listening')
      throw Error(
        'You are listening in this conversation until the owner lets you speak (set_voice, or conversations.agents)',
      );
    this.hold(thread, {
      kind: 'post',
      text: boundedText(post.text),
      outbound: 'review',
      accessId: post.accessId,
      remoteThreadId: post.remoteThreadId,
      postId: Bun.randomUUIDv7(),
      ...(post.inReplyTo ? { inReplyTo: post.inReplyTo } : {}),
    });
    return "Held for the owner's review; it is posted once released.";
  }

  /**
   * Answer a held item's open prompt, validated first (an option it offers; an edit carries text).
   * Only a valid answer settles the prompt (the feedback service's `submit`).
   */
  submitHeld(heldId: string, action: string, input?: string, surface?: string): void {
    const open = this.open.get(heldId);
    if (!open) throw Error('No open prompt for this held item');
    if (!HELD_OPTIONS.some((option) => option.id === action))
      throw Error(`${action} is not an answer this prompt offers`);
    if (action === 'edit') boundedText(input ?? '');
    if (surface) open.surface = surface;
    if (!this.deps.queue?.resolve(open.promptId, action, { by: 'human', input }))
      throw Error('The prompt was already answered');
  }

  /** A commission's report window, from now: set when the send is released, not drafted. */
  private commissionExpiry(thread: Thread): string {
    const hours = this.rules.settings(thread, this.threads.record(thread.id)).commissionHours;
    return new Date(Date.now() + hours * 3_600_000).toISOString();
  }

  heldPending(threadId: string): HeldRecord[] {
    const settled = new Set(
      this.deps.store
        .phasesOf(threadId, 'outbound-resolution')
        .map((row) => (row.record as unknown as HeldResolutionRecord).heldId),
    );
    return this.deps.store
      .phasesOf(threadId, 'outbound-held')
      .map((row) => row.record as unknown as HeldRecord)
      .filter((held) => held.status === 'pending' && !settled.has(held.heldId));
  }

  /** Write a held item as a main-thread entry; `auto` leaves now, `review` asks the owner (§4.5). */
  private hold(thread: Thread, item: Omit<HeldRecord, 'heldId' | 'status'>): void {
    const record: HeldRecord = {
      ...item,
      heldId: newId('held'),
      status: item.outbound === 'auto' ? 'released' : 'pending',
    };
    const phaseId = newId('phase');
    this.deps.store.transaction(() => {
      this.deps.store.appendPhase(thread, {
        id: phaseId,
        phase: 'outbound-held',
        turnId: this.deps.store.openTurn(thread.id)?.id ?? null,
        dispatchId: null,
        record: record as unknown as Record<string, unknown>,
      });
      if (record.status === 'released' && record.kind === 'send')
        this.invite(thread, record, this.deps.store.phaseSeq(phaseId)!);
    });
    this.deps.journalChanged?.(thread);
    if (record.status === 'pending') this.raise(thread, record);
    else if (record.kind === 'post') void this.deliver(thread, record, record.text);
    this.journal.pump(thread.id);
    this.deps.changed?.(thread.id);
  }

  /** A released send in `speak-when-spoken-to` invites its member to reply once; its id is the send's journal seq. */
  private invite(
    thread: Thread,
    held: HeldRecord,
    seq: number,
    commission = held.commission?.expiresAt
      ? { report: held.commission.report, expiresAt: held.commission.expiresAt }
      : undefined,
  ): void {
    if (held.kind !== 'send' || !held.to || held.to.kind === 'owner') return;
    const record = this.threads.record(thread.id);
    // A commission invites its report in every mode, until it expires (§4.9 point 8, M2); an
    // ordinary send invites a reply only under speak-when-spoken-to.
    if (!commission && this.rules.settings(thread, record).floor !== 'speak-when-spoken-to') return;
    record.invitations.push({
      id: String(seq),
      to: held.to,
      by: OWNER_MEMBER,
      standing: false,
      expiresAt: commission?.expiresAt ?? null,
      ...(commission ? { commission: commission.report } : {}),
    });
    this.threads.save(thread, record);
  }

  raise(thread: Thread, held: HeldRecord): void {
    const queue = this.deps.queue;
    if (!queue || this.open.has(held.heldId)) return;
    const controller = new AbortController();
    const ask = queue.prompt({
      kind: 'choice',
      threadId: thread.id,
      agentId: 'conversation',
      capability: 'conversation',
      message:
        held.kind === 'send'
          ? `${held.commission ? `Ask ${held.toName ?? held.to?.id} for a task (its report ${held.commission.report === 'post' ? 'posts to the thread' : 'notifies only you'})` : `Send to ${held.toName ?? held.to?.id}`}:\n${held.text}`
          : `Post to conversation thread ${held.remoteThreadId} (access ${held.accessId}):\n${held.text}`,
      options: HELD_OPTIONS.map((option) => ({ ...option })),
      signal: controller.signal,
      meta: {
        // Each item is the owner's own review: never answered by an "always" policy.
        structural: true,
        conversationHeld: {
          heldId: held.heldId,
          kind: held.kind,
          text: held.text,
          ...(held.to ? { to: held.to, toName: held.toName } : {}),
          ...(held.commission ? { commission: held.commission } : {}),
          ...(held.remoteThreadId
            ? { remoteThreadId: held.remoteThreadId, accessId: held.accessId }
            : {}),
        },
      },
    });
    // The queue registers a prompt before its first await, so it is findable now.
    const promptId = queue
      .pending()
      .find(
        (prompt) =>
          (prompt.meta?.conversationHeld as { heldId?: string } | undefined)?.heldId ===
          held.heldId,
      )?.id;
    if (!promptId) return;
    const open: OpenHeld = { promptId, controller };
    this.open.set(held.heldId, open);
    void ask
      .then((resolution) => this.answer(thread, held, resolution, open))
      .catch((error: unknown) =>
        this.deps.log?.(`[Conversations] held item not settled: ${(error as Error).message}`),
      )
      .finally(() => {
        if (this.open.get(held.heldId) === open) this.open.delete(held.heldId);
      });
  }

  /** Record an answer and carry it out: release (as written or edited) or withdraw. */
  private async answer(
    thread: Thread,
    held: HeldRecord,
    resolution: ActionResolution,
    open: OpenHeld,
  ): Promise<void> {
    // A withdrawn prompt (a stop, a shutdown) or a timeout is no answer: the item stays pending.
    if (resolution.by !== 'human') return;
    let text = held.text;
    if (resolution.action === 'edit') {
      try {
        text = boundedText(resolution.input ?? '');
      } catch {
        // An invalid edit from an unvalidated surface settles nothing: ask again.
        this.open.delete(held.heldId);
        this.raise(thread, held);
        return;
      }
    } else if (resolution.action !== 'release' && resolution.action !== 'withdraw') {
      // An answer this item doesn't offer (a surface that skipped validation) settles nothing.
      this.open.delete(held.heldId);
      this.raise(thread, held);
      return;
    }
    const action = resolution.action === 'withdraw' ? 'withdrawn' : 'released';
    const commission =
      held.commission && action === 'released'
        ? { report: held.commission.report, expiresAt: this.commissionExpiry(thread) }
        : undefined;
    const phaseId = newId('phase');
    this.deps.store.transaction(() => {
      this.deps.store.appendPhase(thread, {
        id: phaseId,
        phase: 'outbound-resolution',
        turnId: null,
        dispatchId: null,
        record: {
          heldId: held.heldId,
          kind: held.kind,
          ...(held.to ? { to: held.to, toName: held.toName } : {}),
          ...(commission ? { commission } : {}),
          action,
          text,
          by: resolution.by,
          ...(open.surface ? { surface: open.surface } : {}),
        } satisfies HeldResolutionRecord as unknown as Record<string, unknown>,
      });
      if (action === 'released' && held.kind === 'send')
        this.invite(thread, held, this.deps.store.phaseSeq(phaseId)!, commission);
    });
    this.deps.journalChanged?.(thread);
    if (action === 'released' && held.kind === 'post') await this.deliver(thread, held, text);
    this.journal.pump(thread.id);
    this.deps.changed?.(thread.id);
  }

  /** Post a released item through its held Signet; Kingdom's answer is journalled either way. */
  private async deliver(thread: Thread, held: HeldRecord, text: string): Promise<void> {
    let delivered: { executionId?: string; error?: string };
    try {
      delivered = this.deps.deliverPost
        ? await this.deps.deliverPost({ ...held, text })
        : { error: 'No Kingdom access is configured to post with' };
    } catch (error) {
      delivered = { error: (error as Error).message };
    }
    this.deps.store.appendPhase(thread, {
      id: newId('phase'),
      phase: 'outbound-delivered',
      turnId: null,
      dispatchId: null,
      record: {
        heldId: held.heldId,
        ...delivered,
      } satisfies HeldDeliveryRecord as unknown as Record<string, unknown>,
    });
    this.deps.journalChanged?.(thread);
  }
}
