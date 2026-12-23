/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { LocalSessionStore } from '../persistence/local-session-store';
import { journalEntryAt } from './conversation-journal';
import { sameMember, threadEntryOf } from './view';

/** The send a reply names (by its journal seq), when it was addressed to this member. */
export function namedSend(
  store: LocalSessionStore,
  threadId: string,
  inReplyTo: string | undefined,
  me: ConversationMember,
) {
  const seq = Number(inReplyTo);
  if (!Number.isInteger(seq) || seq < 1) return undefined;
  const row = journalEntryAt(store, threadId, seq);
  const entry = row && threadEntryOf(row);
  return entry?.kind === 'send' && sameMember(entry.member, me) ? entry : undefined;
}
