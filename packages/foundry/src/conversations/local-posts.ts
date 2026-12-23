/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import { newId, type Thread } from '@inixiative/foundry-core';
import type { Admission } from './admission';
import { boundedText } from './bounded-text';
import type { ConversationRules } from './conversation-rules';
import type { ConversationThreads } from './conversation-threads';
import { hostName } from './host-name';
import { localOf } from './local-member';
import type { LocalMembers } from './local-members';
import { localMember } from './member-keys';
import { namedSend } from './named-send';
import { refusalText } from './refusal';
import type { ConversationServiceDeps } from './service-deps';
import type { TurnActors } from './turn-actors';
import { memberKey } from './types';

/** What a local member's agent posts into the conversations it is in (its `post_to_conversation`). */
export class LocalPosts {
  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly threads: ConversationThreads,
    private readonly rules: ConversationRules,
    private readonly locals: LocalMembers,
    private readonly actors: TurnActors,
    private readonly admission: Admission,
  ) {}

  /**
   * The joining side's `kingdom_post`, in-process. The owner's own agents' drafts post without his
   * release (Aron, 2026-11-01); the floor, the depth bound and a pause still decide at admission.
   * Its answers in its own thread never leave it.
   */
  post(
    memberThreadId: string,
    text: string,
    options: { conversation?: string; inReplyTo?: string } = {},
  ): string {
    const host = this.conversation(memberThreadId, options.conversation);
    if (this.threads.closedReason(host)) throw Error('That conversation is closed');
    const record = this.threads.record(host.id);
    const local = localOf(record, memberThreadId)!;
    const me = localMember(memberThreadId);
    const voice = this.rules.voice(record, this.rules.settings(host, record), memberKey(me));
    // A listening agent speaks only to answer what it was asked (a send to it).
    if (voice === 'listening' && !namedSend(this.deps.store, host.id, options.inReplyTo, me))
      throw Error(
        `You are listening in ${hostName(host)}; the owner can let you speak. You may still answer something sent to you (inReplyTo).`,
      );
    const outcome = this.admission.admitPost(host, {
      member: me,
      displayName: local.displayName,
      postId: newId('post'),
      text: boundedText(text),
      permissions: local.permissions,
      mayCarry: this.actors.mayCarry(memberThreadId),
      ...(options.inReplyTo ? { inReplyTo: options.inReplyTo } : {}),
    });
    if (!outcome.ok) throw Error(refusalText(outcome.refusal, outcome.message));
    return `Posted to ${hostName(host)}.`;
  }

  /** The conversation it posts to: the only one it is in, or the one it names (its id, or a name). */
  private conversation(memberThreadId: string, name: string | undefined): Thread {
    const hosts = this.locals.hostsOf(memberThreadId);
    if (!hosts.length) throw Error('This thread is not a member of any conversation');
    const named = name
      ? hosts.filter((id) => {
          const host = this.deps.thread(id);
          const knownAs = localOf(this.threads.record(id), memberThreadId)?.displayName;
          return id === name || knownAs === name || (host && hostName(host) === name);
        })
      : hosts;
    if (!named.length) throw Error(`Not a member of ${name}`);
    if (named.length > 1)
      throw Error(
        `This thread is a member of several conversations; name one (${hosts.join(', ')})`,
      );
    return this.threads.requireThread(named[0]!);
  }
}
