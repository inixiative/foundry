/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { Thread } from '@inixiative/foundry-core';
import type { ThreadEntry } from '@inixiative/integrations/contracts';
import type { JournalEntry } from '../persistence/local-session-store';
import {
  appendConversationPhase,
  conversationPhasesOf,
  conversationRecordOf,
} from './conversation-journal';
import type { ConversationThreads } from './conversation-threads';
import { hostName } from './host-name';
import { localMember } from './member-keys';
import type { MemberViews } from './member-views';
import { quotedName } from './roster';
import type { ConversationServiceDeps } from './service-deps';
import type { LocalMemberRecord, SharedEntryRecord } from './types';
import { readable, sameMember, sharedEntryKey } from './view';

/** How a local member hears its host (§4.10): the host's log, mirrored into the member's own thread. */
export class Mirror {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly memberViews: MemberViews,
  ) {}

  /**
   * Mirror the host's log into each local member's own thread (`shared-entry` rows, §4.10): what it
   * may read through its permissions, keyed by host seq, never its own posts.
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
      const rows = this.deps.store.journalEntries(host.id, { after, limit: 10_000 });
      const entries = rows.flatMap((row) => this.sharedEntries(host, local, row));
      // The cursor moves past every row read, readable or not, so a long unreadable run never
      // stalls it (the same rule as a live view's push).
      local.mirroredSeq = rows.length ? rows.at(-1)!.seq : now;
      moved = true;
      if (!entries.length) continue;
      this.deps.store.transaction(() => {
        for (const entry of entries)
          appendConversationPhase(this.deps.store, member, 'shared-entry', entry);
      });
      this.deps.changed?.(member.id);
    }
    if (moved) this.threads.save(host, record);
  }

  /** Mirrored entries not yet delivered to a turn of this member thread, oldest first. */
  unheard(memberThreadId: string): SharedEntryRecord[] {
    const delivered = new Set(
      conversationPhasesOf(this.deps.store, memberThreadId, 'shared-entry-delivered').map(
        ({ record }) => sharedEntryKey(record),
      ),
    );
    return conversationPhasesOf(this.deps.store, memberThreadId, 'shared-entry')
      .map(({ record }) => record)
      .filter((entry) => !delivered.has(sharedEntryKey(entry)));
  }

  /**
   * One host journal row as this local member hears it. It is the owner's own agent, so it reads as
   * the owner does: the host agent's answers too. Everyone in the shared thread hears the whole
   * conversation (Aron, 2026-11-01).
   */
  private sharedEntries(
    host: Thread,
    local: LocalMemberRecord,
    row: JournalEntry,
  ): SharedEntryRecord[] {
    const me = localMember(local.threadId);
    const turnId = row.source === 'message' ? row.message.turnId : row.turnId;
    return readable(row, { member: me, permissions: local.permissions, owner: true }).flatMap(
      (entry) => {
        const mine = sameMember(entry.member, me);
        // An aside is person to person, never shown to an agent (signet `threadEntrySchema`).
        if (entry.kind === 'aside' || (entry.kind === 'post' && mine)) return [];
        const fromHost = entry.kind === 'agent' || entry.kind === 'send';
        return [
          {
            hostThreadId: host.id,
            hostName: hostName(host),
            hostSeq: entry.journalSeq,
            speaker: this.speaker(host.id, row, entry, mine),
            kind: entry.kind,
            addressed: entry.kind === 'send' && mine,
            text: entry.text,
            ...(fromHost && turnId ? { hostTurnId: turnId } : {}),
          },
        ];
      },
    );
  }

  private speaker(hostId: string, row: JournalEntry, entry: ThreadEntry, mine: boolean): string {
    if (entry.kind === 'owner') return 'the owner';
    if (entry.kind === 'agent') return 'the host agent';
    if (entry.kind === 'post')
      return conversationRecordOf(row, 'member-post')?.displayName ?? 'a member';
    if (mine) return 'the host agent, to you';
    return `the host agent, to ${quotedName(this.memberViews.memberName(hostId, entry.member!))}`;
  }
}
