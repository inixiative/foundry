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

/** What the host agent is called besides `host`; a member's own name comes before these. */
const HOST_ALIASES = ['you', 'main', 'main agent', 'the host'];

export function voiceTarget(
  record: ConversationRecord,
  agent: string,
): { key: string; name: string } {
  const wanted = agent.trim().toLowerCase();
  const host = { key: 'host', name: 'the host agent' };
  if (wanted === 'host') return host;
  const local = (record.locals ?? []).filter(
    (item) => item.threadId === agent || item.displayName.toLowerCase() === wanted,
  );
  if (local.length === 1)
    return {
      key: memberKey({ kind: 'local', id: local[0]!.threadId }),
      name: local[0]!.displayName,
    };
  if (!local.length && HOST_ALIASES.includes(wanted)) return host;
  throw Error(
    local.length
      ? `Several agents are called ${agent}; name one by its thread id`
      : `${agent} is not an agent in this conversation (host${(record.locals ?? []).map((item) => `, ${item.displayName}`).join('')}); a remote member brings its own agent through its Signet`,
  );
}
