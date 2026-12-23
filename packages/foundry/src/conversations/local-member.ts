/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import { type ConversationRecord, type LocalMemberRecord, memberKey } from './types';

export function localOf(
  record: ConversationRecord,
  memberThreadId: string,
): LocalMemberRecord | undefined {
  return record.locals?.find((local) => local.threadId === memberThreadId);
}

export function voiceTarget(
  record: ConversationRecord,
  agent: string,
): { key: string; name: string } {
  const wanted = agent.trim().toLowerCase();
  if (['host', 'you', 'main', 'main agent', 'the host'].includes(wanted))
    return { key: 'host', name: 'the host agent' };
  const local = (record.locals ?? []).filter(
    (item) => item.threadId === agent || item.displayName.toLowerCase() === wanted,
  );
  if (local.length === 1)
    return {
      key: memberKey({ kind: 'local', id: local[0]!.threadId }),
      name: local[0]!.displayName,
    };
  throw Error(
    local.length
      ? `Several agents are called ${agent}; name one by its thread id`
      : `${agent} is not an agent in this conversation (host${(record.locals ?? []).map((item) => `, ${item.displayName}`).join('')}); a remote member brings its own agent through its Signet`,
  );
}
