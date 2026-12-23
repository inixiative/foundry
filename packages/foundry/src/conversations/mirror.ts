/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { hostName } from './host-name';
import { localOf } from './local-member';
import type { MemberViews } from './member-views';
import { memberDelivery } from './membership';
import { readable } from './readable';
import { quotedName } from './roster';
import type { ConversationServiceDeps } from './service-deps';
import { type MemberPostRecord, memberKey, type SharedEntryRecord } from './types';
import { sameMember } from './view';

/** How a local member hears its host (§4.10): the log mirrored into its thread, and the turn that wakes it. */
export class Mirror {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly memberViews: MemberViews,
  ) {}

  /**
   * Mirror the host's log into each local member's own thread (`shared-entry` rows, §4.10): what it
   * may read through its permissions, keyed by host seq, never its own posts. Then wake who should speak.
   */
  mirror(hostThreadId: string): void {
    const record = this.threads.stored(hostThreadId);
    if (!record?.locals?.length) return;
    const host = this.deps.thread(hostThreadId);
    if (!host) return;
    const now = this.deps.store.journalSeq(host.id);
    let moved = false;
    for (const local of record.locals) {
      const member = this.deps.thread(local.threadId);
      const after = Math.max(local.fromSeq, local.mirroredSeq ?? 0);
      if (!member || after >= now) continue;
      const me: ConversationMember = { kind: 'local', id: local.threadId };
      const raw = this.deps.store.journalEntries(host.id, { after, limit: 10_000 });
      const rows: SharedEntryRecord[] = [];
      // A local member is the owner's own agent, so it reads as the owner does: the host agent's
      // answers too. Everyone in the shared thread hears the whole conversation (Aron, 2026-11-01).
      for (const row of raw)
        for (const entry of readable(row, { member: me, permissions: local.permissions }, true)) {
          // An aside is person to person, never shown to an agent (signet `threadEntrySchema`).
          if (entry.kind === 'aside') continue;
          if (entry.kind === 'post' && sameMember(entry.member, me)) continue;
          const addressed = entry.kind === 'send' && sameMember(entry.member, me);
          rows.push({
            hostThreadId: host.id,
            hostName: hostName(host),
            hostSeq: entry.journalSeq,
            speaker:
              entry.kind === 'owner'
                ? 'the owner'
                : entry.kind === 'agent'
                  ? 'the host agent'
                  : entry.kind === 'post' && row.source === 'phase'
                    ? String((row.record as unknown as MemberPostRecord).displayName ?? 'a member')
                    : addressed
                      ? 'the host agent, to you'
                      : `the host agent, to ${quotedName(this.memberViews.memberName(host.id, entry.member))}`,
            kind: entry.kind,
            addressed,
            text: entry.text,
            ...((entry.kind === 'agent' || entry.kind === 'send') &&
            (row.source === 'message' ? row.message.turnId : row.turnId)
              ? {
                  hostTurnId:
                    row.source === 'message' ? row.message.turnId : (row.turnId ?? undefined),
                }
              : {}),
          });
        }
      // The cursor moves past every row read, readable or not, so a long unreadable run never
      // stalls it (the same rule as `pump`).
      local.mirroredSeq = raw.length ? raw.at(-1)!.seq : now;
      moved = true;
      if (!rows.length) continue;
      this.deps.store.transaction(() => {
        for (const entry of rows)
          this.deps.store.appendPhase(member, {
            id: newId('phase'),
            phase: 'shared-entry',
            turnId: null,
            dispatchId: null,
            record: entry as unknown as Record<string, unknown>,
          });
      });
      this.deps.changed?.(member.id);
    }
    if (moved) this.threads.save(host, record);
    // Every pass, not only one that wrote rows: a wake refused earlier (the host's own turn held
    // the live slot, the floor, a pause) is taken up when the host next moves.
    for (const local of record.locals) this.wake(host.id, local.threadId);
  }

  /** Mirrored entries not yet delivered to a turn of this member thread, oldest first. */
  unheard(memberThreadId: string): SharedEntryRecord[] {
    const delivered = new Set(
      this.deps.store
        .phasesOf(memberThreadId, 'shared-entry-delivered')
        .map((row) => `${String(row.record.hostThreadId)}:${String(row.record.hostSeq)}`),
    );
    return this.deps.store
      .phasesOf(memberThreadId, 'shared-entry')
      .map((row) => row.record as unknown as SharedEntryRecord)
      .filter((entry) => !delivered.has(`${entry.hostThreadId}:${entry.hostSeq}`));
  }

  /**
   * Wake a local member for what its shared thread holds for it (§4.9 point 3, §4.11 point 2): a
   * send addressed to it always; anything else only while it speaks, its posts wake the host, and
   * the floor would admit a post from it now. Never while it runs a turn, is archived, or the
   * conversation is paused or at its depth bound. A woken turn that ends looks again.
   */
  wake(hostThreadId: string, memberThreadId: string): void {
    const turns = this.deps.turns();
    const host = this.deps.thread(hostThreadId);
    const member = this.deps.thread(memberThreadId);
    if (!turns || !host || !member || member.disposed || this.threads.closedReason(host)) return;
    const record = this.threads.record(host.id);
    const local = localOf(record, member.id);
    // Only what arrived since it was last woken for this thread: a wake never repeats itself, even
    // when a turn didn't take the notes in (stopped, failed, an unwrapped runtime).
    const woken = Math.max(local?.fromSeq ?? 0, local?.wokenSeq ?? 0);
    if (!local || (local.mirroredSeq ?? 0) <= woken) return;
    if (this.deps.store.openTurn(member.id)) return;
    const heard = this.unheard(member.id).filter(
      (entry) => entry.hostThreadId === host.id && entry.hostSeq > woken,
    );
    if (!heard.length) return;
    const settings = this.rules.settings(host, record);
    const me: ConversationMember = { kind: 'local', id: member.id };
    if (
      this.rules.paused(host.id, record) ||
      this.rules.depth(host.id, record) + 1 > settings.maxAgentTurns
    )
      return;
    const addressed = heard.some((entry) => entry.addressed);
    if (!addressed) {
      if (this.rules.voice(record, settings, memberKey(me)) !== 'speaking') return;
      if (memberDelivery(local.permissions) !== 'turn') return;
      const floor = this.rules.floorState(host);
      if (floor.mode === 'speak-when-spoken-to') return;
      if (floor.mode === 'conch' && !sameMember(floor.holder, me)) return;
    }
    const last = heard.at(-1)!.hostSeq;
    const accepted = turns.accept({
      threadId: member.id,
      payload: `New in the conversation ${quotedName(hostName(host))} (through entry ${last}); it rides this message. To say something there, call post_to_conversation; what you answer here stays in this thread.${addressed ? ' Something there was sent to you: answer it with post_to_conversation and inReplyTo set to its entry number.' : ''}`,
      origin: {
        member: { kind: 'local', id: host.id },
        displayName: hostName(host),
        postId: `wake:${host.id}:${last}`,
        wake: true,
      },
    });
    if (!accepted.ok) {
      this.deps.log?.(`[Conversations] local member not woken: ${String(accepted.body.error)}`);
      return;
    }
    const latest = this.threads.record(host.id);
    const marked = localOf(latest, member.id);
    if (marked) {
      marked.wokenSeq = last;
      this.threads.save(host, latest);
    }
  }
}
