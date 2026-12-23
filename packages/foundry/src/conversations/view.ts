/**
 * @atlas
 * @kind transformer
 * @partOf feature:conversations
 */
import {
  type ConversationMember,
  type ConversationPermission,
  type ThreadEntry,
  type ThreadViewResult,
  threadTextLimit,
} from '@inixiative/integrations/contracts';
import { memberPostReception } from '../agents/chorus-reception';
import type { JournalEntry } from '../persistence/local-session-store';
import { conversationPhaseRecordOf } from './conversation-journal';
import { memberReads } from './membership';
import { quotedName } from './roster';
import type { HeldRecord, HeldResolutionRecord, SharedEntryRecord } from './types';

/**
 * The read-off point (docs/reference/CONVERSATIONS.md §4.7): a member reads a view of the main
 * thread's journal, set by its permissions, and nothing else. These functions are that view. Only five things can ever be an
 * entry: what the owner typed, the main agent's answers, members' posts, released sends and asides
 * (people only: every agent path skips them). Tool
 * calls, Warden rows, composed context and held sends are not entries, so no view can show them.
 */

/** One journal entry as a member would see it, before any view: null when no member ever sees it. */
export function threadEntryOf(entry: JournalEntry): ThreadEntry | null {
  if (entry.source === 'message') {
    const { message } = entry;
    const meta = message.meta ?? {};
    // A member's post that opened a turn is shown once, as its post row; observed subagent runs
    // and failed turns are never part of the conversation.
    if (meta.origin !== undefined || meta.observed !== undefined || message.kind !== 'text')
      return null;
    return {
      journalSeq: entry.seq,
      at: new Date(message.timestamp).toISOString(),
      kind: message.actor === 'user' ? 'owner' : 'agent',
      member: null,
      text: clip(message.content),
    };
  }
  const row = { journalSeq: entry.seq, at: new Date(entry.storedAt).toISOString() };
  const post = conversationPhaseRecordOf(entry, 'member-post');
  if (post) return { ...row, kind: 'post', member: post.member, text: clip(post.text) };
  const aside = conversationPhaseRecordOf(entry, 'aside');
  if (aside) return { ...row, kind: 'aside', member: aside.member, text: clip(aside.text) };
  const send = releasedSend(entry);
  if (!send?.to) return null;
  const { report, expiresAt } = send.commission ?? {};
  return {
    ...row,
    kind: 'send',
    member: send.to,
    ...(report && expiresAt ? { commission: { report, expiresAt } } : {}),
    text: clip(send.text),
  };
}

/** A send as it left, once it is readable: written released (`auto`), or released by the owner. */
export function releasedSend(entry: JournalEntry): HeldRecord | HeldResolutionRecord | undefined {
  const held = conversationPhaseRecordOf(entry, 'outbound-held');
  const answer = conversationPhaseRecordOf(entry, 'outbound-resolution');
  const left = held?.status === 'released' ? held : answer?.action === 'released' ? answer : null;
  return left?.kind === 'send' ? left : undefined;
}

/** Who reads the journal: what it holds there, and whether it is the owner (or his own agent). */
export interface ThreadReader {
  member: ConversationMember;
  permissions: readonly ConversationPermission[];
  owner: boolean;
}

/**
 * One journal row as this reader may see it (§4.10): its permissions first, then the per-reader rules.
 * The host agent's own messages are the owner's private side, so only his own client (the recipient
 * Kingdom marks `owner`) reads them (M8). A report against a `notify` commission reaches only its
 * author and the owner (M1).
 */
export function readableEntries(row: JournalEntry, reader: ThreadReader): ThreadEntry[] {
  const entry = threadEntryOf(row);
  if (!entry || !visibleTo(entry, reader)) return [];
  if (reader.owner) return [entry];
  if (entry.kind === 'agent') return [];
  const notify = conversationPhaseRecordOf(row, 'member-post')?.notify;
  return notify && !sameMember(entry.member, reader.member) ? [] : [entry];
}

/**
 * Whether a member with these permissions sees an entry. Without `member.log`: its posts and the
 * sends addressed to it. With it: every entry; the wrapper narrows it further per reader (the host agent's own messages
 * only for the owner, a `notify` report only for its author and the owner).
 */
export function visibleTo(
  entry: ThreadEntry,
  view: { member: ConversationMember; permissions: readonly ConversationPermission[] },
): boolean {
  if (memberReads(view.permissions) === 'thread') return true;
  // An aside goes to every person in the thread, whatever they sit in on (no DMs, Aron 11-01).
  if (entry.kind === 'aside') return true;
  return (entry.kind === 'post' || entry.kind === 'send') && sameMember(entry.member, view.member);
}

export const sameMember = (a: ConversationMember | null, b: ConversationMember | null) =>
  !!a && !!b && a.kind === b.kind && a.id === b.id;

const clip = (text: string) =>
  text.length > threadTextLimit ? `${text.slice(0, threadTextLimit - 1)}…` : text;

/**
 * A view cut at the 16,000-character read cap (§4.7), at least one entry. `forward`: oldest first
 * from the cursor, so a reader continues after the last entry; `newest`: the newest that fit, for a
 * live snapshot. `journalSeq` is where the view was taken: the thread's seq now, or the last entry
 * when a forward read was cut.
 */
export function capView(
  entries: readonly ThreadEntry[],
  journalSeq: number,
  direction: 'forward' | 'newest',
  more = false,
): ThreadViewResult {
  const ordered = direction === 'newest' ? [...entries].reverse() : [...entries];
  const kept: ThreadEntry[] = [];
  let chars = 0;
  for (const entry of ordered) {
    if (kept.length && (chars + entry.text.length > threadTextLimit || kept.length >= 1000)) break;
    kept.push(entry);
    chars += entry.text.length;
  }
  const truncated = more || kept.length < entries.length;
  if (direction === 'newest') kept.reverse();
  return {
    journalSeq:
      direction === 'forward' && truncated && kept.length ? kept.at(-1)!.journalSeq : journalSeq,
    entries: kept,
    truncated,
  };
}

/** A mirrored entry's identity in the member's thread: the host thread, and its journal seq there. */
export const sharedEntryKey = (entry: Pick<SharedEntryRecord, 'hostThreadId' | 'hostSeq'>) =>
  `${entry.hostThreadId}:${entry.hostSeq}`;

/** A mirrored entry as the member's agent reads it: the owner's words as his, anyone else's as data. */
export function sharedEntryText(entry: SharedEntryRecord): string {
  const where = `In the conversation ${quotedName(entry.hostName)} (entry ${entry.hostSeq})`;
  if (entry.kind === 'owner') return `${where}, the owner said:\n${entry.text}`;
  if (entry.kind === 'agent') return `${where}, the host agent answered:\n${entry.text}`;
  if (entry.kind === 'send')
    return `${where}, ${entry.speaker}${entry.addressed ? ' (reply with post_to_conversation, inReplyTo ' + entry.hostSeq + ')' : ''}:\n${entry.text}`;
  return `${where}:\n${memberPostReception(entry.speaker, entry.text)}`;
}
