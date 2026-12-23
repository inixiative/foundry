/**
 * @atlas
 * @kind transformer
 * @partOf feature:conversations
 */
import type {
  ConversationMember,
  ConversationPermission,
  ThreadEntry,
} from '@inixiative/integrations/contracts';
import type { JournalEntry } from '../persistence/local-session-store';
import type { MemberPostRecord } from './types';
import { sameMember, threadEntryOf, visibleTo } from './view';

/**
 * One journal row as this reader may see it (§4.9): its permissions first, then the per-reader rules.
 * The host agent's own messages are the owner's private side, so only an owner recipient (a grant
 * with `prompt.resolve`) reads them (M8). A report against a `notify` commission reaches only its
 * author and the owner (M1).
 */
export function readable(
  row: JournalEntry,
  reader: { member: ConversationMember; permissions: readonly ConversationPermission[] },
  owner: boolean,
): ThreadEntry[] {
  const entry = threadEntryOf(row);
  if (!entry || !visibleTo(entry, reader)) return [];
  if (entry.kind === 'agent' && !owner) return [];
  if (
    entry.kind === 'post' &&
    row.source !== 'message' &&
    (row.record as unknown as MemberPostRecord).notify &&
    !owner &&
    !sameMember(entry.member, reader.member)
  )
    return [];
  return [entry];
}
