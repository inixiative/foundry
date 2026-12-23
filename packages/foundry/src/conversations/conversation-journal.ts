/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 * @uses primitive:journal
 */
import { newId, type Thread } from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type {
  JournalEntry,
  LocalSessionStore,
  StoredPhase,
} from '../persistence/local-session-store';
import { type ConversationPhase, type ConversationPhaseRecords, memberKey } from './types';

type OrderedPhase = ConversationPhase & Parameters<LocalSessionStore['orderedPhases']>[1];

/** One stored row of a conversation phase, its record typed by the phase that wrote it. */
export type ConversationPhaseRow<P extends ConversationPhase> = Omit<StoredPhase, 'record'> & {
  record: ConversationPhaseRecords[P];
};

/** Write one conversation row on a thread's journal, on `turnId` when it belongs to one; returns the row's id. */
export function appendConversationPhase<P extends ConversationPhase>(
  store: LocalSessionStore,
  thread: Thread,
  phase: P,
  record: ConversationPhaseRecords[P],
  turnId: string | null = null,
): string {
  const id = newId('phase');
  store.appendPhase(thread, { id, phase, turnId, dispatchId: null, record: { ...record } });
  return id;
}

/** One conversation phase's rows of a thread, oldest first; `match` as in `phasesOf`. */
export const conversationPhasesOf = <P extends ConversationPhase>(
  store: Pick<LocalSessionStore, 'phasesOf'>,
  threadId: string,
  phase: P,
  match?: { key: string; value: string },
) => store.phasesOf(threadId, phase, match) as unknown as ConversationPhaseRow<P>[];

/** An ordered phase's rows after journal seq `after`, oldest first, each with its seq. */
export const orderedConversationPhases = <P extends OrderedPhase>(
  store: LocalSessionStore,
  threadId: string,
  phase: P,
  after = 0,
) =>
  store.orderedPhases(threadId, phase, after) as unknown as Array<
    ConversationPhaseRow<P> & { seq: number }
  >;

/** Held items no answer has settled, of one thread or of every one, oldest first (§4.5). */
export const pendingHeldPhases = (store: LocalSessionStore, threadId?: string) =>
  store.pendingHeld(threadId) as unknown as ConversationPhaseRow<'outbound-held'>[];

/** A member's own row by the id it gave it: unique per author, so a retry finds the first (§4.2). */
export function authoredPhase<P extends 'member-post' | 'aside'>(
  store: LocalSessionStore,
  threadId: string,
  phase: P,
  member: ConversationMember,
  postId: string,
): ConversationPhaseRow<P> | undefined {
  return conversationPhasesOf(store, threadId, phase, { key: 'postId', value: postId }).find(
    (row) => row.record.memberKey === memberKey(member),
  );
}

/** The entry at one journal seq of a thread, if it holds one. */
export function journalEntryAt(
  store: LocalSessionStore,
  threadId: string,
  seq: number,
): JournalEntry | undefined {
  const [entry] = store.journalEntries(threadId, { after: seq - 1, limit: 1 });
  return entry?.seq === seq ? entry : undefined;
}

/** A journal entry's record when it is a row of this conversation phase. */
export const conversationRecordOf = <P extends ConversationPhase>(
  entry: JournalEntry,
  phase: P,
): ConversationPhaseRecords[P] | undefined =>
  entry.source === 'phase' && entry.phase === phase
    ? (entry.record as unknown as ConversationPhaseRecords[P])
    : undefined;
