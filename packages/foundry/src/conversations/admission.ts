/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId, type Thread } from '@inixiative/foundry-core';
import {
  type ConversationMember,
  type ConversationPermission,
  conversationActLevel,
  type RelayedOperationOutcomeOf,
  type ThreadEntry,
  type ThreadRefusal,
} from '@inixiative/integrations/contracts';
import { relayedOperationRefusal, relayedOperationResult } from '@inixiative/signet';
import { boundedText } from './bounded-text';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { takeFloor } from './floor-rules';
import { hostName } from './host-name';
import type { JournalPump } from './journal-pump';
import { localOf } from './local-member';
import type { LocalMembers } from './local-members';
import { memberDelivery } from './membership';
import { Refusal, refusalText } from './refusal';
import type { ConversationServiceDeps } from './service-deps';
import type { SignetMembers } from './signet-members';
import { type MemberPostRecord, memberKey } from './types';
import { sameMember, threadEntryOf } from './view';

/** The one admission transaction (§4.2) every member’s post goes through, Signet or local. */
export class Admission {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly signets: SignetMembers,
    private readonly rules: ConversationRules,
    private readonly locals: LocalMembers,
    private readonly journal: JournalPump,
  ) {}

  /**
   * One post into an open thread, from any member (a Signet's frame, or a local member's answer): the
   * one admission transaction (§4.2), then the note or turn it becomes. `permissions` are the
   * member's on this conversation: the frame's, or a local member's record.
   */
  admitPost(
    thread: Thread,
    post: {
      member: ConversationMember;
      displayName: string;
      postId: string;
      text: string;
      permissions: readonly ConversationPermission[];
      inReplyTo?: string;
      executionId?: string;
      acceptedRevision?: number;
    },
  ): RelayedOperationOutcomeOf<'thread.prompt'> {
    const me = post.member;
    const key = memberKey(me);
    const outside = me.kind === 'signet' && !this.signets.isOwnerSignet(me.id);
    // A member whose word may not have the agent act freely needs a gate before every tool call
    // (§4.12); a worker without one never hears them, rather than failing at launch.
    if (
      outside &&
      conversationActLevel(post.permissions) !== 'full' &&
      this.deps.gatesEachCall?.(thread) === false
    )
      return relayedOperationRefusal(
        'failed',
        `This thread runs on ${thread.meta.worker ?? 'a worker'}, which cannot ask before each tool call, so it takes posts only from members who may have its agent act freely.`,
      );
    let outcome:
      | { kind: 'refused'; refusal: ThreadRefusal; message?: string }
      | { kind: 'duplicate'; seq: number }
      | { kind: 'admitted'; seq: number; post: MemberPostRecord };
    try {
      outcome = this.deps.store.transaction(() => {
        const prior = this.deps.store
          .phasesOf(thread.id, 'member-post', { key: 'postId', value: post.postId })
          .find((row) => (row.record as unknown as MemberPostRecord).memberKey === key);
        if (prior)
          return { kind: 'duplicate' as const, seq: this.deps.store.phaseSeq(prior.id) ?? 0 };
        const record = this.threads.record(thread.id);
        const settings = this.rules.settings(thread, record);
        if (this.rules.paused(thread.id, record))
          return { kind: 'refused' as const, refusal: 'conversation_paused' as const };
        // A post that wakes the agent is two agent turns: the member's, and the agent's answer. A
        // post that would go past the bound is refused, and the conversation pauses.
        const depth = this.rules.depth(thread.id, record);
        // A listening host agent hears everything and is woken by nothing: a post is a note (§4.9
        // M7, §4.11 point 1).
        const hostListening = this.rules.voice(record, settings, 'host') === 'listening';
        const delivery = hostListening ? 'note' : memberDelivery(post.permissions);
        const cost = delivery === 'turn' ? 2 : 1;
        if (depth + cost > settings.maxAgentTurns) {
          // At the bound the conversation pauses; a `turn` post with one turn left is refused
          // alone, so a note may still take that turn.
          if (depth >= settings.maxAgentTurns) this.rules.pause(thread, record, 'depth');
          return { kind: 'refused' as const, refusal: 'conversation_paused' as const };
        }
        const floor = takeFloor(record, settings, me, post.inReplyTo);
        // A reply naming a notify commission whose invitation is gone (expired, already used) would
        // otherwise go public under talk; it never posts (round 5, M1).
        if (
          !floor.refusal &&
          !floor.commission &&
          post.inReplyTo &&
          this.commissionNamed(thread.id, post.inReplyTo, me)?.report === 'notify'
        )
          return { kind: 'refused' as const, refusal: 'not_invited' as const };
        if (floor.refusal) {
          // A conch that lapsed at this admission is the host's now, refused or not.
          if (floor.changed) this.threads.save(thread, record);
          return { kind: 'refused' as const, refusal: floor.refusal };
        }
        if (record.sharedFromSeq === undefined && outside)
          record.sharedFromSeq = this.deps.store.journalSeq(thread.id);
        const phaseId = newId('phase');
        const turnId = delivery === 'turn' ? newId('turn') : undefined;
        const row: MemberPostRecord = {
          postId: post.postId,
          member: me,
          memberKey: key,
          displayName: post.displayName,
          text: post.text,
          delivery,
          // People talking while the agents listen spend no agent turns; an agent's post always does.
          ...(hostListening && me.kind === 'signet' ? { silent: true } : {}),
          ...(floor.commission === 'notify' ? { notify: true } : {}),
          ...(outside && post.permissions.includes('agent.instruct')
            ? { posts: 'instructions' as const }
            : {}),
          ...(post.executionId ? { executionId: post.executionId } : {}),
          ...(post.acceptedRevision !== undefined
            ? { acceptedRevision: post.acceptedRevision, permissions: [...post.permissions] }
            : {}),
          ...(post.inReplyTo ? { inReplyTo: post.inReplyTo } : {}),
          ...(turnId ? { turnId } : {}),
        };
        this.deps.store.appendPhase(thread, {
          id: phaseId,
          phase: 'member-post',
          turnId: null,
          dispatchId: null,
          record: row as unknown as Record<string, unknown>,
        });
        const seq = this.deps.store.phaseSeq(phaseId)!;
        if (depth + cost >= settings.maxAgentTurns) this.rules.pause(thread, record, 'depth');
        else this.threads.save(thread, record);
        if (turnId) {
          const turns = this.deps.turns();
          if (!turns) throw new Refusal('failed', 'This Foundry takes no turns now');
          const accepted = turns.accept({
            threadId: thread.id,
            turnId,
            payload: post.text,
            origin: {
              member: me,
              displayName: post.displayName,
              postId: post.postId,
              ...(row.posts ? { posts: row.posts } : {}),
              ...(post.executionId ? { executionId: post.executionId } : {}),
            },
          });
          if (!accepted.ok)
            // Closed was decided above; a 409 here is a busy host (live capacity), not a closed thread.
            throw new Refusal(
              accepted.status === 404 ? 'unknown_thread' : 'failed',
              String(accepted.body.error ?? 'The turn was not accepted'),
            );
        }
        return { kind: 'admitted' as const, seq, post: row };
      });
    } catch (error) {
      if (error instanceof Refusal) return relayedOperationRefusal(error.refusal, error.message);
      throw error;
    }
    if (outcome.kind === 'refused') {
      this.deps.changed?.(thread.id);
      return relayedOperationRefusal(outcome.refusal, outcome.message);
    }
    if (outcome.kind === 'duplicate')
      return relayedOperationResult({
        accepted: true as const,
        journalSeq: outcome.seq,
        duplicate: true,
      });
    // An archived thread is revived by an admitted post (a `turn` post was reopened by the turn
    // path already); from here on its live object is the one the runtime runs.
    if (thread.disposed) this.deps.reopen?.(thread.id);
    const live = this.deps.thread(thread.id) ?? thread;
    this.journal.pump(thread.id);
    this.deps.journalChanged?.(live);
    this.deps.changed?.(thread.id);
    // A note is content the thread takes in: the chorus is asked between turns (§4.2, the
    // `consumed` moment), and what it says rides the next turn with the note.
    if (outcome.post.delivery === 'note' && !live.disposed)
      void live.signals
        .emit({
          id: newId('sig-member-post'),
          kind: 'member_post',
          source: `conversation:${key}`,
          // Ids only: the bus reaches the Librarian's thread-state, which must never carry member
          // text. The runtime reads the labelled post through the wrapper (`notePost`).
          content: { threadId: thread.id, member: me, postId: outcome.post.postId },
          timestamp: Date.now(),
        })
        .catch((error: unknown) =>
          this.deps.log?.(
            `[Conversations] Warden pass on a member note not started: ${(error as Error).message}`,
          ),
        );
    return relayedOperationResult({
      accepted: true as const,
      journalSeq: outcome.seq,
      duplicate: false,
    });
  }

  /**
   * A local member's agent posts into the conversation it is in (the joining side's `kingdom_post`,
   * in-process). The owner's own agents' drafts post without his release (Aron, 2026-11-01); the
   * floor, the depth bound and a pause still decide at admission. Its answers in its own thread
   * never leave it.
   */
  postFromLocal(
    memberThreadId: string,
    text: string,
    options: { conversation?: string; inReplyTo?: string } = {},
  ): string {
    const hosts = this.locals.hostsOf(memberThreadId);
    if (!hosts.length) throw Error('This thread is not a member of any conversation');
    const named = options.conversation
      ? hosts.filter(
          (id) =>
            id === options.conversation ||
            localOf(this.threads.record(id), memberThreadId)?.displayName ===
              options.conversation ||
            (this.deps.thread(id) && hostName(this.deps.thread(id)!) === options.conversation),
        )
      : hosts;
    if (named.length !== 1)
      throw Error(
        named.length
          ? `This thread is a member of several conversations; name one (${hosts.join(', ')})`
          : `Not a member of ${options.conversation}`,
      );
    const host = this.threads.requireThread(named[0]!);
    const closed = this.threads.closedReason(host);
    if (closed) throw Error('That conversation is closed');
    const record = this.threads.record(host.id);
    const local = localOf(record, memberThreadId)!;
    const me: ConversationMember = { kind: 'local', id: memberThreadId };
    // A listening agent speaks only to answer what it was asked (a send to it).
    if (
      this.rules.voice(record, this.rules.settings(host, record), memberKey(me)) === 'listening' &&
      !(options.inReplyTo && this.sendNamed(host.id, options.inReplyTo, me))
    )
      throw Error(
        `You are listening in ${hostName(host)}; the owner can let you speak. You may still answer something sent to you (inReplyTo).`,
      );
    const outcome = this.admitPost(host, {
      member: me,
      displayName: local.displayName,
      postId: newId('post'),
      text: boundedText(text),
      permissions: local.permissions,
      ...(options.inReplyTo ? { inReplyTo: options.inReplyTo } : {}),
    });
    if (!outcome.ok) throw Error(refusalText(outcome.refusal, outcome.message));
    return `Posted to ${hostName(host)}.`;
  }

  /** The commission a reply names, read from the send's own journal row (not its invitation). */
  private commissionNamed(
    threadId: string,
    inReplyTo: string,
    me: ConversationMember,
  ): ThreadEntry['commission'] {
    return this.sendNamed(threadId, inReplyTo, me)?.commission;
  }

  /** The send a reply names (by its journal seq), when it was addressed to this member. */
  private sendNamed(threadId: string, seqText: string, me: ConversationMember) {
    const seq = Number(seqText);
    if (!Number.isInteger(seq) || seq < 1) return undefined;
    const [row] = this.deps.store.journalEntries(threadId, { after: seq - 1, limit: 1 });
    const entry = row && row.seq === seq ? threadEntryOf(row) : null;
    return entry?.kind === 'send' && sameMember(entry.member, me) ? entry : undefined;
  }
}
