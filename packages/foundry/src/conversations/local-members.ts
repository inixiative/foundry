/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { type Thread, threadTitle } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { ConversationThreads } from './conversation-threads';
import { localOf } from './local-member';
import type { RaisedHands } from './raised-hands';
import type { ConversationServiceDeps } from './service-deps';
import { DEFAULT_LOCAL_PERMISSIONS, memberKey } from './types';
import { sameMember } from './view';

/** Local members (§4.11): the owner’s own threads that take part in another of his threads. */
export class LocalMembers {
  /** Member thread → the threads it is a local member of; rebuilt lazily, dropped on a join or leave. */
  private memberIndex: Map<string, string[]> | null = null;

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly hands: RaisedHands,
  ) {}

  /**
   * The owner brings another of his threads in as a member (his Codex, a second Claude). It must be
   * in the same project, so no log crosses into another tenancy, and must not already reach this
   * thread through its own members (no cycle).
   */
  joinLocal(hostThreadId: string, memberThreadId: string, displayName?: string): void {
    const host = this.threads.requireThread(hostThreadId);
    const member = this.deps.thread(memberThreadId);
    if (!member) throw Error('The member thread was not found');
    if (member.id === host.id) throw Error('A thread cannot join its own conversation');
    if (member.meta.spawn?.observed) throw Error('An observed subagent thread cannot be a member');
    if ((member.meta.projectId ?? null) !== (host.meta.projectId ?? null))
      throw Error('A local member must be a thread of the same project');
    if (this.reaches(member.id, host.id) || this.ancestorOf(member.id, host))
      throw Error('That thread already takes part in this conversation through its own members');
    const name =
      displayName?.replace(/\s+/g, ' ').trim().slice(0, 200) ||
      threadTitle(member.meta)?.text ||
      member.id;
    this.deps.store.transaction(() => {
      const record = this.threads.record(host.id);
      record.locals = record.locals ?? [];
      if (localOf(record, member.id)) throw Error(`${name} is already a member`);
      record.locals.push({
        threadId: member.id,
        displayName: name,
        permissions: [...DEFAULT_LOCAL_PERMISSIONS],
        joinedAt: new Date().toISOString(),
        fromSeq: this.deps.store.journalSeq(host.id),
      });
      this.threads.save(host, record);
      this.threads.control(host, {
        action: 'join',
        target: name,
        before: null,
        after: 'member',
        by: 'owner',
      });
    });
    this.memberIndex = null;
    this.deps.changed?.(host.id);
    this.deps.changed?.(member.id);
  }

  /** The owner lets a local member go: it stops hearing the thread; its posts stay in the log. */
  leaveLocal(hostThreadId: string, memberThreadId: string): void {
    const host = this.threads.requireThread(hostThreadId);
    const gone: ConversationMember = { kind: 'local', id: memberThreadId };
    this.deps.store.transaction(() => {
      const record = this.threads.record(host.id);
      const local = localOf(record, memberThreadId);
      if (!local) throw Error('Not a member of this conversation');
      record.locals = (record.locals ?? []).filter((item) => item !== local);
      record.requests = record.requests.filter((request) => !sameMember(request.member, gone));
      record.invitations = record.invitations.filter((item) => !sameMember(item.to, gone));
      if (record.voices) delete record.voices[memberKey(gone)];
      this.threads.save(host, record);
      this.threads.control(host, {
        action: 'leave',
        target: local.displayName,
        before: 'member',
        after: null,
        by: 'owner',
      });
    });
    this.memberIndex = null;
    this.hands.settleHands(host.id);
    this.deps.changed?.(host.id);
    this.deps.changed?.(memberThreadId);
  }

  /** The threads this one is a local member of. */
  hostsOf(memberThreadId: string): string[] {
    if (!this.memberIndex) {
      const index = new Map<string, string[]>();
      for (const host of this.deps.store.conversationThreads())
        for (const local of this.threads.record(host).locals ?? [])
          index.set(local.threadId, [...(index.get(local.threadId) ?? []), host]);
      this.memberIndex = index;
    }
    return this.memberIndex.get(memberThreadId) ?? [];
  }

  /** Whether `from` reaches `to` through local memberships (a join that would close a cycle). */
  private reaches(from: string, to: string, seen = new Set<string>()): boolean {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (this.threads.stored(from)?.locals ?? []).some((local) =>
      this.reaches(local.threadId, to, seen),
    );
  }

  private ancestorOf(candidate: string, thread: Thread): boolean {
    let parent = thread.meta.parentThreadId;
    for (let hops = 0; parent && hops < 100; hops++) {
      if (parent === candidate) return true;
      parent = this.deps.thread(parent)?.meta.parentThreadId;
    }
    return false;
  }
}
