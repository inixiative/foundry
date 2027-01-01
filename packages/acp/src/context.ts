/**
 * @atlas
 * @kind service
 * @partOf feature:acp
 */
/**
 * The "Foundry: context" item: what the middleware decided for a turn, read from the turn's
 * sealed advice phase row on the `flow:<threadId>` stream. These rows are written
 * before the executor runs, so the host sees it before the agent's first output.
 */

import type { NoWardens } from '@inixiative/foundry/client';
import { ADVICE_RESULTS, recordedOutcomeLabel } from '@inixiative/foundry-core';

type Record_ = Record<string, unknown>;
const isRecord = (value: unknown): value is Record_ =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const outcomeLabel = (value: unknown) => recordedOutcomeLabel(value, ADVICE_RESULTS) ?? 'unknown';

export interface ContextSummary {
  readonly text: string;
  readonly participants: Array<{ domain: string; outcome: string; reason?: string }>;
  /** Wardens the system kept quiet (timed out, failed, not sent), as the row records them (FEAT-008). */
  readonly degraded: Record_[];
  /** The chorus calls that brought nothing back, why each did not. */
  readonly unanswered: Array<{ operation: string; kind: string; reason: string }>;
}

/** A row's `degraded` list, as recorded. */
export function degradedOf(record: unknown): Record_[] {
  return isRecord(record) && Array.isArray(record.degraded) ? record.degraded.filter(isRecord) : [];
}

/** A row's `unanswered` calls, without the request each was sent as. */
export function unansweredOf(record: unknown): ContextSummary['unanswered'] {
  const calls =
    isRecord(record) && Array.isArray(record.unanswered) ? record.unanswered.filter(isRecord) : [];
  return calls.map((call) => ({
    operation: String(call.operation),
    kind: String(call.kind),
    reason: String(call.reason),
  }));
}

/** "No Wardens in this thread: …": why, and what to do about it. */
export const noWardensLine = ({ reason, fix }: NoWardens) =>
  `No Wardens in this thread: ${reason}.${fix ? ` ${fix}` : ''}`;

/** Said when a message has waited longer than its Wardens take to answer: their Chorus stops when idle. */
export const wardensAwaitedLine =
  'Waiting for this project’s Wardens. After a quiet spell they can take a minute to start.';

/** "The Wardens were not heard: …" for each call that brought nothing back. */
export const unansweredLines = (unanswered: ContextSummary['unanswered']): string[] =>
  unanswered.map(
    ({ reason }) => `The Wardens were not heard: ${reason}. The turn went on without them.`,
  );

/** Why no Warden was heard on a turn; none when one was, or when none was asked. */
export const unheardLine = (summary: ContextSummary | null): string | undefined =>
  summary?.participants.length ? undefined : unansweredLines(summary?.unanswered ?? [])[0];

/** "Some Wardens went unheard …" in words: which Wardens went unheard, at which layer, and why. */
export function degradedLine(degraded: readonly Record_[]): string | null {
  if (!degraded.length) return null;
  const what = degraded.map((d) => {
    const layer = typeof d.layer === 'number' ? `Layer ${d.layer} ` : '';
    const kind =
      d.kind === 'timeout' ? 'timed out' : d.kind === 'not-started' ? 'not started' : 'failed';
    return `${String(d.domain)} (${layer}${kind})`;
  });
  return `Some Wardens went unheard; the turn went on without them: ${what.join(', ')}.`;
}

/** The summary for one flow-stream turn, or null while its advice row has not been recorded. */
export function contextSummary(turn: unknown): ContextSummary | null {
  if (!isRecord(turn) || !Array.isArray(turn.phases)) return null;
  const rows = turn.phases.filter(isRecord);
  // The sealed user-message advice row; retries (FEAT-008) and mid-turn check-ins/handoffs are separate rows.
  const advice = rows.find(
    (row) =>
      row.phase === 'advice' &&
      !(isRecord(row.record) && row.record.retryOf) &&
      (!isRecord(row.record) ||
        row.record.trigger === undefined ||
        row.record.trigger === 'user-message'),
  );
  if (!advice) return null;

  const participants = (
    isRecord(advice?.record) && Array.isArray(advice.record.participants)
      ? advice.record.participants
      : []
  )
    .filter(isRecord)
    .map((p) => ({
      domain: typeof p.domain === 'string' ? p.domain : 'unknown',
      outcome: outcomeLabel(p.outcome),
      ...(typeof p.reason === 'string' && p.reason ? { reason: p.reason } : {}),
    }));

  const lines: string[] = [];
  if (participants.length)
    lines.push(
      'Wardens:',
      ...participants.map((p) => `- ${p.domain}: ${p.outcome}${p.reason ? ` (${p.reason})` : ''}`),
    );
  const degraded = degradedOf(advice?.record);
  const line = degradedLine(degraded);
  if (line) lines.push(line);
  const unanswered = unansweredOf(advice?.record);
  lines.push(...unansweredLines(unanswered));
  return {
    text: lines.join('\n') || 'No advice recorded.',
    participants,
    degraded,
    unanswered,
  };
}
