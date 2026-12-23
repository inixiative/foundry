/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { type ActionResolution, newId, type Thread } from '@inixiative/foundry-core';
import { boundedText } from './bounded-text';
import {
  appendConversationPhase,
  conversationPhasesOf,
  pendingHeldPhases,
} from './conversation-journal';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import type { JournalPump } from './journal-pump';
import type { MemberViews } from './member-views';
import { OwnerPrompts } from './owner-prompts';
import type { ConversationServiceDeps } from './service-deps';
import { type HeldRecord, OWNER_MEMBER } from './types';

const HELD_OPTIONS = [
  { id: 'release', label: 'Release' },
  { id: 'edit', label: 'Edit, then release' },
  { id: 'withdraw', label: 'Withdraw' },
] as const;

/** The text an answer releases: an edit's own (which throws without one), else as written. */
const releasedText = (written: string, { action, input }: { action: string; input?: string }) =>
  action === 'edit' ? boundedText(input ?? '') : written;

/** An unsettled item as it would leave: `cutOff` once released, when no answer from Kingdom was recorded. */
type Unsettled = HeldRecord & { cutOff?: true };

function describeHeld({ kind, to, toName, commission, ...held }: Unsettled): string {
  if (kind === 'post') {
    const again = 'A restart cut this off; if it did arrive, it is not posted twice. ';
    const post = `Post to conversation thread ${held.remoteThreadId} (access ${held.accessId})`;
    return held.cutOff ? `${again}${post}` : post;
  }
  const name = toName ?? to?.id;
  if (!commission) return `Send to ${name}`;
  const report = commission.report === 'post' ? 'posts to the thread' : 'notifies only you';
  return `Ask ${name} for a task (its report ${report})`;
}

/** The owner's prompt for a held item: what would leave, and to whom. */
function heldPrompt(held: Unsettled) {
  const { heldId, kind, text, to, toName, commission, accessId, remoteThreadId } = held;
  return {
    message: `${describeHeld(held)}:\n${text}`,
    options: HELD_OPTIONS,
    check: (answer: { action: string; input?: string }) => void releasedText(text, answer),
    meta: {
      conversationHeld: {
        heldId,
        kind,
        text,
        ...(to ? { to, toName } : {}),
        ...(commission ? { commission } : {}),
        ...(remoteThreadId ? { remoteThreadId, accessId } : {}),
      },
    },
  };
}

/** What leaves a thread (§4.5): sends to members and posts elsewhere, held for the owner's review. */
export class HeldItems {
  readonly prompts: OwnerPrompts;
  /** Released posts Kingdom hasn't answered yet: unsettled in the journal, but no longer held. */
  private readonly leaving = new Set<string>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly memberViews: MemberViews,
    private readonly pump: JournalPump,
  ) {
    this.prompts = new OwnerPrompts(deps, 'held item not settled');
  }

  /**
   * `send_to_member`: the only thing addressed to a member, itself a main-thread entry (§4.5). The
   * host's outbound setting for the member is enforced here: `auto` writes a released send;
   * `review` writes a pending one and asks the owner. Returns at once.
   */
  send(threadId: string, member: string, text: string, report?: 'post' | 'notify'): string {
    const thread = this.threads.requireOpen(threadId);
    const { member: to, displayName, outbound } = this.memberViews.findMember(threadId, member);
    // A commission is the one thing a listening agent may send: a person asked for the task (M7).
    if (!report) this.requireSpeaking(thread);
    const now = outbound === 'auto';
    const commission = report && {
      report,
      // A reviewed one's window opens when the owner releases it.
      ...(now ? { expiresAt: this.commissionExpiry(thread) } : {}),
    };
    this.hold(thread, {
      kind: 'send',
      text: boundedText(text),
      outbound,
      to,
      toName: displayName,
      ...(commission ? { commission } : {}),
    });
    return now
      ? `Sent to ${displayName}.`
      : `Held for the owner's review before it reaches ${displayName}; you'll see nothing back until it is released.`;
  }

  /**
   * `kingdom_post`, on the joining side: a post into a conversation this Foundry joined through a
   * Signet it holds. Held for this owner first (pending + prompt), always; delivered on release.
   */
  holdPost(
    threadId: string,
    post: { accessId: string; remoteThreadId: string; text: string; inReplyTo?: string },
  ): string {
    const thread = this.threads.requireOpen(threadId);
    this.requireSpeaking(thread);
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
    this.prompts.submit(heldId, { action, input }, surface);
  }

  /** What waits for the owner, oldest first. */
  heldPending(threadId: string): HeldRecord[] {
    return pendingHeldPhases(this.deps.store, threadId)
      .map(({ record }) => record)
      .filter(({ heldId }) => !this.leaving.has(heldId));
  }

  /** Raise every unsettled item's prompt again: at startup, it survives in the journal (§4.5). */
  raisePending(): void {
    const { store } = this.deps;
    for (const { threadId, record } of pendingHeldPhases(store)) {
      const thread = this.deps.thread(threadId);
      if (!thread) continue;
      const match = { key: 'heldId', value: record.heldId };
      const released = conversationPhasesOf(store, threadId, 'outbound-resolution', match).at(-1);
      this.raise(
        thread,
        released ? { ...record, text: released.record.text, cutOff: true } : record,
      );
    }
  }

  private requireSpeaking(thread: Thread): void {
    const record = this.threads.record(thread.id);
    if (this.rules.voice(record, this.rules.settings(thread, record), 'host') === 'listening')
      throw Error(
        'You are listening in this conversation until the owner lets you speak (set_voice, or conversations.agents)',
      );
  }

  /** A commission's report window, from now: set when the send is released, not drafted. */
  private commissionExpiry(thread: Thread): string {
    const hours = this.rules.settings(thread, this.threads.record(thread.id)).commissionHours;
    return new Date(Date.now() + hours * 3_600_000).toISOString();
  }

  /** Write a held item as a main-thread entry; `auto` leaves now, `review` asks the owner (§4.5). */
  private hold(thread: Thread, item: Omit<HeldRecord, 'heldId' | 'status'>): void {
    const record: HeldRecord = {
      ...item,
      heldId: newId('held'),
      status: item.outbound === 'auto' ? 'released' : 'pending',
    };
    this.deps.store.transaction(() => {
      const turnId = this.deps.store.openTurn(thread.id)?.id;
      const rowId = appendConversationPhase(
        this.deps.store,
        thread,
        'outbound-held',
        record,
        turnId,
      );
      if (record.status === 'released') this.invite(thread, record, rowId, record.commission);
    });
    this.deps.journalChanged?.(thread);
    if (record.status === 'pending') this.raise(thread, record);
    this.pump.pump(thread.id);
    this.deps.changed?.(thread.id);
  }

  /** A released send in `speak-when-spoken-to` invites its member to reply once; its id is the send's journal seq. */
  private invite(
    thread: Thread,
    held: HeldRecord,
    rowId: string,
    commission: HeldRecord['commission'],
  ): void {
    // A post elsewhere is addressed to no member here.
    if (!held.to) return;
    const record = this.threads.record(thread.id);
    // A commission invites its report in every mode, until it expires (§4.9 point 8, M2); an
    // ordinary send invites a reply only under speak-when-spoken-to.
    if (!commission && this.rules.settings(thread, record).floor !== 'speak-when-spoken-to') return;
    record.invitations.push({
      id: String(this.deps.store.phaseSeq(rowId)!),
      to: held.to,
      by: OWNER_MEMBER,
      standing: false,
      expiresAt: commission?.expiresAt ?? null,
      ...(commission ? { commission: commission.report } : {}),
    });
    this.threads.save(thread, record);
  }

  private raise(thread: Thread, held: Unsettled): void {
    this.prompts.ask(held.heldId, thread, heldPrompt(held), (resolution, surface) =>
      this.answer(this.threads.live(thread), held, resolution, surface),
    );
  }

  /** Record an answer and carry it out: release (as written or edited) or withdraw. */
  private async answer(
    thread: Thread,
    held: HeldRecord,
    resolution: ActionResolution,
    surface: string | undefined,
  ): Promise<void> {
    const text = releasedText(held.text, resolution);
    const action = resolution.action === 'withdraw' ? 'withdrawn' : 'released';
    const commission =
      held.commission && action === 'released'
        ? { report: held.commission.report, expiresAt: this.commissionExpiry(thread) }
        : undefined;
    this.deps.store.transaction(() => {
      const rowId = appendConversationPhase(this.deps.store, thread, 'outbound-resolution', {
        heldId: held.heldId,
        kind: held.kind,
        ...(held.to ? { to: held.to, toName: held.toName } : {}),
        ...(commission ? { commission } : {}),
        action,
        text,
        by: resolution.by,
        ...(surface ? { surface } : {}),
      });
      if (action === 'released') this.invite(thread, held, rowId, commission);
    });
    this.deps.journalChanged?.(thread);
    if (action === 'released' && held.kind === 'post')
      await this.deliver(thread, { ...held, text });
    this.pump.pump(thread.id);
    this.deps.changed?.(thread.id);
  }

  /** Post a released item through its held Signet; Kingdom's answer is journalled either way. */
  private async deliver(thread: Thread, held: HeldRecord): Promise<void> {
    let delivered: { executionId?: string; error?: string };
    this.leaving.add(held.heldId);
    try {
      delivered = this.deps.deliverPost
        ? await this.deps.deliverPost(held)
        : { error: 'No Kingdom access is configured to post with' };
    } catch (error) {
      delivered = { error: (error as Error).message };
    }
    const live = this.threads.live(thread);
    appendConversationPhase(this.deps.store, live, 'outbound-delivered', {
      heldId: held.heldId,
      ...delivered,
    });
    this.leaving.delete(held.heldId);
    this.deps.journalChanged?.(live);
  }
}
