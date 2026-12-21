/**
 * @atlas
 * @kind transformer
 * @partOf feature:threadTree, integration:archive
 */
/**
 * Spec A (docs/THREAD-TREE.md): each middleware call of a turn becomes one small entry — its state
 * and its result, never the message it was sent. Raw middleware rows stay in the journal under a
 * retention setting; Archive only ever gets these.
 */
import {
  ADVICE_RESULTS,
  GUARD_CHECK_RESULTS,
  recordedOutcomeLabel,
} from '@inixiative/foundry-core';

/** Phase rows that carry a middleware call's full input, reduced at the end of their turn. */
export const RAW_MIDDLEWARE_PHASES = ['advice', 'guard-request', 'guard-outcome'] as const;

/** One Warden's answer on a chorus row: the id its reduced entry carries. */
export const wardenCallId = (rowId: string, domain: string): string => `${rowId}:${domain}`;

export const REDUCED_PHASE = 'middleware-reduced';

export interface ReducedMiddleware {
  /** Stable per entry: `<source row id>:<domain>`, or `<source row id>:unanswered:<n>` for a call that brought nothing back. */
  readonly callId: string;
  /** The Warden's domain; `chorus` for a call that brought nothing back. */
  readonly role: string;
  readonly trigger: string;
  /** What it was asked about: `turn:<id>` for a message or a turn's actions, a tool call id (`guard: per-call`), `handoff:<child>` for a brief. */
  readonly wraps: string;
  /** How it ended: a Warden's `callOutcomeLabel` (`answered:spoke`, `failed:timeout`), or the unanswered call's kind. */
  readonly outcome: string;
  readonly reason?: string;
  /** What it said: snippets or notes; null when it had nothing to add. */
  readonly result: unknown;
  /** The Chorus roster the answer came from; no composed text. */
  readonly state: Record<string, unknown>;
  /** The model of the layer that gave its reading, when Chorus named one. */
  readonly served?: { readonly model: string };
  readonly at: number;
  /** The raw rows this entry reduces: retention deletes a raw row only when an entry names it. */
  readonly sources: readonly string[];
}

interface PhaseRow {
  readonly id: string;
  readonly turnId: string | null;
  readonly phase: string;
  readonly record: Record<string, unknown>;
  readonly storedAt: number;
}

type Rec = Record<string, unknown>;
const obj = (value: unknown): Rec | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : undefined;
const outcomeLabel = (value: unknown, results: readonly string[]) =>
  recordedOutcomeLabel(value, results) ?? 'unknown';
const served = (classified: unknown) => {
  const run = obj(classified);
  const stage =
    Array.isArray(run?.stages) && typeof run.finalStage === 'number'
      ? obj(run.stages[run.finalStage])
      : undefined;
  return typeof stage?.model === 'string' ? { served: { model: stage.model } } : {};
};

/** A row's calls that brought nothing back, one entry each, so retention can reduce the row. */
function unansweredEntries(
  row: PhaseRow,
  trigger: string,
  wraps: string,
  sources: readonly string[],
): ReducedMiddleware[] {
  const calls = Array.isArray(row.record.unanswered) ? (row.record.unanswered as Rec[]) : [];
  return calls.map((call, index) => ({
    callId: `${row.id}:unanswered:${index}`,
    role: 'chorus',
    trigger,
    wraps,
    outcome: `unanswered:${String(call.kind)}`,
    ...(typeof call.reason === 'string' ? { reason: call.reason } : {}),
    result: null,
    state: {
      operation: call.operation,
      ...(Array.isArray(call.domains) ? { domains: call.domains } : {}),
    },
    at: row.storedAt,
    sources,
  }));
}

/** One turn's middleware rows as reduced entries, in row order. Rows of other phases are ignored. */
export function reduceMiddleware(rows: readonly PhaseRow[]): ReducedMiddleware[] {
  const requests = new Map(rows.filter((r) => r.phase === 'guard-request').map((r) => [r.id, r]));
  const out: ReducedMiddleware[] = [];
  for (const row of rows) {
    const r = row.record;
    // A row says what it wraps (a handoff, a call, a turn); one that does not wraps its turn.
    const wraps = typeof r.wraps === 'string' ? r.wraps : `turn:${row.turnId ?? 'none'}`;
    const roster = typeof r.rosterRevision === 'string' ? { rosterRevision: r.rosterRevision } : {};
    if (row.phase === 'advice') {
      const trigger = String(r.trigger ?? 'user-message');
      for (const p of (r.participants as Rec[] | undefined) ?? []) {
        const snippets = Array.isArray(p.snippets) ? (p.snippets as string[]) : [];
        out.push({
          callId: wardenCallId(row.id, String(p.domain)),
          role: String(p.domain),
          trigger,
          wraps,
          outcome: outcomeLabel(p.outcome, ADVICE_RESULTS),
          ...(typeof p.reason === 'string' ? { reason: p.reason } : {}),
          result: snippets.length ? snippets : null,
          state: roster,
          ...served(p.classified),
          at: row.storedAt,
          sources: [row.id],
        });
      }
      out.push(...unansweredEntries(row, trigger, wraps, [row.id]));
      continue;
    }
    if (row.phase === 'guard-outcome') {
      const trigger = String(r.trigger ?? 'agent-action');
      const requestRow =
        typeof r.requestRecord === 'string' ? requests.get(r.requestRecord) : undefined;
      const sources = requestRow ? [row.id, requestRow.id] : [row.id];
      for (const o of (r.outcomes as Rec[] | undefined) ?? []) {
        const notes = Array.isArray(o.notes) ? o.notes : [];
        out.push({
          callId: wardenCallId(row.id, String(o.domain)),
          role: String(o.domain),
          trigger,
          wraps,
          outcome: outcomeLabel(o.outcome, GUARD_CHECK_RESULTS),
          ...(typeof o.error === 'string' ? { reason: o.error } : {}),
          result: notes.length ? notes : null,
          state: roster,
          at: row.storedAt,
          sources,
        });
      }
      out.push(...unansweredEntries(row, trigger, wraps, sources));
    }
    // A guard request is reduced with its outcome; a request whose outcome never came stays raw.
  }
  return out;
}
