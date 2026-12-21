/**
 * @atlas
 * @kind service
 * @partOf feature:wardens
 */
import type {
  AdviceOutcome,
  ClassifyStageTrace,
  GuardCheckOutcome,
  NativeEvidence,
} from '@inixiative/foundry-core';
import type { ClassifiedSummary, UnansweredChorusCall } from './chorus-moment';
import type { ToolObservation } from './tool-activity';
import { rowAnswers } from './warden-catch-up';
import type { AdviceTrigger } from './warden-triggers';

/**
 * A Warden an answered call reported quiet through no answer of its own at one moment: its check
 * timed out, failed or was never started, at Layer 1 (`stages[0]`) or Layer 2 (`stages[1]`).
 * Wardens are a chorus, so the turn went on without it; this is what the thread shows and what Retry
 * asks again (FEAT-008). A call that brought back nothing is recorded once, on the call
 * (`UnansweredChorusCall`), never as a row per Warden.
 */
export interface DegradedWarden {
  readonly domain: string;
  readonly kind: 'timeout' | 'error' | 'not-started';
  /** 1-based layer that failed; null when the answer reported no stage. */
  readonly layer: number | null;
  readonly reason: string | null;
}

/** One Warden's recorded answer, as the advice rows journal it (and a guard outcome maps onto). */
export interface ChorusAnswer {
  readonly domain: string;
  readonly outcome: AdviceOutcome;
  readonly reason?: string;
  readonly classified?: Pick<ClassifiedSummary, 'stages'>;
  /** Not held warm on a user message: it catches up on the next one (warden-catch-up). */
  readonly catchesUp?: boolean;
}

const clip = (text: string | undefined) => (text ? text.slice(0, 300) : null);

/** The stage that failed: the last trace, when it carries an error or a timeout. */
function failedStage(stages: readonly ClassifyStageTrace[] | undefined) {
  const last = stages?.at(-1);
  return last && (last.timedOut || last.error) ? last : undefined;
}

/**
 * Whether one Warden's answer was degraded, and how. Undefined when it was a real answer or a skip
 * that catches up. A budget omission is not degraded: the Warden spoke and the composition policy
 * chose (it is in `omissions`), and asking again hits the same budget.
 */
function degradedAnswer(answer: ChorusAnswer): DegradedWarden | undefined {
  const { domain, outcome, classified } = answer;
  const failed = failedStage(classified?.stages);
  const layer = failed ? failed.stage + 1 : null;
  const reason = clip(failed?.error ?? answer.reason);
  if (outcome.status === 'failed')
    return outcome.cause === 'timeout'
      ? { domain, kind: 'timeout', layer, reason }
      : { domain, kind: failed?.timedOut ? 'timeout' : 'error', layer, reason };
  if (outcome.status === 'not-sent' && !(outcome.cause === 'not-held' && answer.catchesUp))
    return { domain, kind: 'not-started', layer, reason };
  return undefined;
}

/** The degraded Wardens of one advice row's participants. */
export function degradedWardens(answers: readonly ChorusAnswer[]): DegradedWarden[] {
  return answers.flatMap((answer) => {
    const degraded = degradedAnswer(answer);
    return degraded ? [degraded] : [];
  });
}

/** A guard outcome as the journal keeps it: how it ended. */
export interface GuardAnswer {
  readonly domain: string;
  readonly outcome: GuardCheckOutcome;
  readonly noComment?: boolean;
  readonly findings?: number;
  readonly error?: string;
}

/** The degraded Wardens of one guard over a moment: a check that failed or was not started. */
export function degradedGuards(outcomes: readonly GuardAnswer[]): DegradedWarden[] {
  return degradedWardens(
    outcomes.map((o) => ({
      domain: o.domain,
      outcome:
        o.outcome.status === 'answered'
          ? { status: 'answered', result: !o.noComment && o.findings ? 'spoke' : 'no-comment' }
          : o.outcome,
      ...(o.error ? { reason: o.error } : {}),
    })),
  );
}

/** The journal fields: present only when some Warden was degraded, or some call went unanswered. */
export const degradedField = (
  degraded: readonly DegradedWarden[],
  unanswered: readonly UnansweredChorusCall[] = [],
) => ({
  ...(degraded.length ? { degraded: [...degraded] } : {}),
  ...(unanswered.length ? { unanswered: [...unanswered] } : {}),
});

/**
 * One journalled row asked again (FEAT-008): an unanswered call exactly as it was sent, the
 * degraded Wardens of an advice row on its own moment, or of a guard row on the turn's tool activity
 * rebuilt from the journal.
 */
export type ChorusRetry =
  | {
      readonly kind: 'resend';
      /** The phase row being retried. */
      readonly of: string;
      readonly turnId: string | null;
      /** The row's trigger point; `agent-action` for a guard call. */
      readonly trigger: AdviceTrigger | 'agent-action';
      readonly call: UnansweredChorusCall;
      /** A whole-chorus call: the Wardens its moment has read or another open retry of it reads, left out of this one. */
      readonly readElsewhere?: readonly string[];
      /** A guard call's tool activity as the journal holds it, so the retry's rows name the same calls. */
      readonly observations?: readonly ToolObservation[];
    }
  | {
      readonly kind: 'advice';
      readonly of: string;
      readonly turnId: string | null;
      readonly trigger: AdviceTrigger;
      readonly moment: string;
      readonly domains: readonly string[];
    }
  | {
      readonly kind: 'guard';
      readonly of: string;
      readonly turnId: string | null;
      readonly observations: readonly ToolObservation[];
      readonly domains: readonly string[];
    };

/** A chorus row of one turn as the reader needs it: advice, guard outcome or a dismissal. */
export interface ChorusRow {
  readonly id: string;
  readonly phase: string;
  readonly trigger?: string;
  readonly degraded?: readonly DegradedWarden[];
  readonly unanswered?: readonly UnansweredChorusCall[];
  /** The Wardens whose answer the row holds (spoke or no comment): read at its moment. */
  readonly answered?: readonly string[];
  readonly retryOf?: string;
  /** `chorus-dismiss`: the rows it dismissed. */
  readonly of?: readonly string[];
}

/** Unanswered calls as the strip and a live turn say them: without the request. */
export const unansweredWithoutRequest = (
  calls: readonly UnansweredChorusCall[] = [],
): Pick<UnansweredChorusCall, 'operation' | 'kind' | 'reason'>[] =>
  calls.map(({ operation, kind, reason }) => ({ operation, kind, reason }));

/** One row's degraded Wardens and unanswered calls, and whether it was asked again. */
export interface ChorusNotice {
  readonly rowId: string;
  /** The row's trigger point (`user-message`, `subagent-spawn`, `consumed`, `milestone`, `hand-back`, `agent-action`). */
  readonly trigger: string;
  readonly degraded: readonly DegradedWarden[];
  /** The row's calls that brought back no result: one line each ("the Wardens were not heard"). */
  readonly unanswered: ReturnType<typeof unansweredWithoutRequest>;
  /** The row that asked again, when one did. */
  readonly retriedBy: string | null;
}

/** A turn's chorus health: every degraded row, the ones still open (not retried, not dismissed). */
export interface TurnChorus {
  readonly notices: readonly ChorusNotice[];
  /** Rows still degraded: neither asked again nor dismissed. What Retry asks. */
  readonly open: readonly string[];
}

export const CHORUS_PHASES = ['advice', 'guard-outcome', 'chorus-dismiss'] as const;

/** The chorus health of one turn from its rows, in journal order. Undefined when nothing was degraded. */
export function turnChorus(rows: readonly ChorusRow[]): TurnChorus | undefined {
  const retriedBy = new Map<string, string>();
  const dismissed = new Set<string>();
  for (const row of rows) {
    if (row.retryOf) retriedBy.set(row.retryOf, row.id);
    if (row.phase === 'chorus-dismiss') for (const id of row.of ?? []) dismissed.add(id);
  }
  const notices = rows
    .filter(
      (row) => row.phase !== 'chorus-dismiss' && (row.degraded?.length || row.unanswered?.length),
    )
    .map((row) => ({
      rowId: row.id,
      trigger: row.trigger ?? (row.phase === 'guard-outcome' ? 'agent-action' : 'user-message'),
      degraded: row.degraded ?? [],
      unanswered: unansweredWithoutRequest(row.unanswered),
      retriedBy: retriedBy.get(row.id) ?? null,
    }));
  if (!notices.length) return undefined;
  return {
    notices,
    open: notices.filter((n) => !n.retriedBy && !dismissed.has(n.rowId)).map((n) => n.rowId),
  };
}

/** A journalled phase row, decoded (`LocalSessionStore.phaseHistory`). */
interface PhaseRow {
  readonly id: string;
  readonly phase: string;
  readonly record: Record<string, unknown>;
}

/** The chorus rows of a turn's decoded phase rows. */
export function chorusRows(phases: readonly PhaseRow[]): ChorusRow[] {
  return phases
    .filter((p) => (CHORUS_PHASES as readonly string[]).includes(p.phase))
    .map((p) => ({
      id: p.id,
      phase: p.phase,
      ...(typeof p.record.trigger === 'string' ? { trigger: p.record.trigger } : {}),
      ...(Array.isArray(p.record.degraded)
        ? { degraded: p.record.degraded as DegradedWarden[] }
        : {}),
      ...(Array.isArray(p.record.unanswered)
        ? { unanswered: p.record.unanswered as UnansweredChorusCall[] }
        : {}),
      ...(p.phase === 'advice'
        ? {
            answered: rowAnswers(p.record.participants)
              .filter((answer) => answer.outcome.status === 'answered')
              .map((answer) => answer.domain),
          }
        : {}),
      ...(typeof p.record.retryOf === 'string' ? { retryOf: p.record.retryOf } : {}),
      ...(Array.isArray(p.record.of)
        ? { of: p.record.of.filter((id): id is string => typeof id === 'string') }
        : {}),
    }));
}

/** What a retry needs from the journal of one turn. */
export interface RetrySource {
  readonly turnId: string;
  readonly phases: readonly PhaseRow[];
  /** The turn's native history: its tool calls are the guard's moment. */
  readonly nativeHistory: readonly NativeEvidence[];
}

/**
 * The guard row's moment rebuilt from the journal: exactly the calls it recorded (`activity.calls`,
 * by call id, in its order), each with its journalled input and output. Refused, with why, when the
 * row elided calls or the journal no longer holds a call whole. `filesAffected` and the original
 * clipping are not journalled, so the moment is the same calls, not the same bytes.
 */
export function journalActivity(
  record: Record<string, unknown>,
  history: readonly NativeEvidence[],
): { observations: ToolObservation[] } | { unavailable: string } {
  const activity = record.activity as
    | { calls?: Array<{ tool?: unknown; callId?: unknown }>; overflow?: unknown }
    | undefined;
  const calls = Array.isArray(activity?.calls) ? activity.calls : [];
  if (!calls.length) return { unavailable: 'the row recorded no calls' };
  if (activity?.overflow) return { unavailable: 'the row elided calls past its bound' };
  const uses = new Map<string, NativeEvidence>();
  const results = new Map<string, NativeEvidence>();
  for (const e of history)
    if (e.callId)
      (e.kind === 'tool_result' ? results : e.kind === 'tool_use' ? uses : null)?.set(e.callId, e);
  const observations: ToolObservation[] = [];
  for (const call of calls) {
    const use = typeof call.callId === 'string' ? uses.get(call.callId) : undefined;
    if (!use?.toolName || use.toolInputOmitted)
      return { unavailable: `the journal does not hold call ${String(call.callId ?? call.tool)}` };
    const result = results.get(call.callId as string);
    if (result?.toolOutputOmitted)
      return { unavailable: `the journal omitted the output of call ${String(call.callId)}` };
    observations.push({
      tool: use.toolName,
      input: { ...(use.toolInput ?? {}) },
      ...(result?.toolOutput !== undefined ? { output: result.toolOutput } : {}),
      callId: call.callId as string,
      ...(result ? { ok: !result.toolError } : {}),
    });
  }
  return { observations };
}

/**
 * The retries Retry starts for a turn: for each open row, each unanswered call asked again as it was
 * sent, and one call naming its degraded Wardens on its own moment. A moment reads each Warden
 * once, so the whole chorus's call asked again leaves out (`readElsewhere`) every Warden the moment
 * has already read (an answer in any row that goes back to the same first row, closed ones
 * included) and every Warden another open row of it names, which that row's own retry reads. Names
 * in closed rows do not count: a Warden that left the roster at its retry and came back was never
 * read. A row whose moment the journal does not hold is reported, not guessed.
 */
export function chorusRetries(source: RetrySource): {
  retries: ChorusRetry[];
  unavailable: Array<{ rowId: string; reason: string }>;
} {
  const rows = chorusRows(source.phases);
  const health = turnChorus(rows);
  const retries: ChorusRetry[] = [];
  const unavailable: Array<{ rowId: string; reason: string }> = [];
  const retryOf = new Map(rows.flatMap((row) => (row.retryOf ? [[row.id, row.retryOf]] : [])));
  const firstRowOf = (rowId: string): string => {
    const earlier = retryOf.get(rowId);
    return earlier ? firstRowOf(earlier) : rowId;
  };
  const open = new Set(health?.open ?? []);
  const readElsewhere = new Map<string, Set<string>>();
  for (const row of rows) {
    const read = readElsewhere.get(firstRowOf(row.id)) ?? new Set<string>();
    for (const domain of row.answered ?? []) read.add(domain);
    if (open.has(row.id)) {
      for (const call of row.unanswered ?? [])
        for (const domain of call.domains ?? []) read.add(domain);
      for (const warden of row.degraded ?? []) read.add(warden.domain);
    }
    readElsewhere.set(firstRowOf(row.id), read);
  }
  for (const rowId of health?.open ?? []) {
    const notice = health!.notices.find((n) => n.rowId === rowId)!;
    const record = source.phases.find((p) => p.id === rowId)!.record;
    const trigger = notice.trigger as AdviceTrigger | 'agent-action';
    // A guard row's moment is the turn's calls, rebuilt from the journal.
    const activity =
      trigger === 'agent-action' ? journalActivity(record, source.nativeHistory) : undefined;
    const observations = activity && 'observations' in activity ? activity.observations : undefined;
    const unanswered = (record.unanswered ?? []) as UnansweredChorusCall[];
    const domains = [...new Set(notice.degraded.map((d) => d.domain))];
    const elsewhere = [...readElsewhere.get(firstRowOf(rowId))!];
    for (const call of unanswered)
      retries.push({
        kind: 'resend',
        of: rowId,
        turnId: source.turnId,
        trigger,
        call,
        ...(!call.domains && elsewhere.length ? { readElsewhere: elsewhere } : {}),
        ...(observations ? { observations } : {}),
      });
    if (!domains.length) continue;
    if (trigger === 'agent-action') {
      if (observations)
        retries.push({ kind: 'guard', of: rowId, turnId: source.turnId, observations, domains });
      else if (activity && 'unavailable' in activity)
        unavailable.push({ rowId, reason: activity.unavailable });
      continue;
    }
    const moment = typeof record.moment === 'string' ? record.moment : undefined;
    if (!moment) {
      unavailable.push({ rowId, reason: 'the journal does not hold the moment it was asked on' });
      continue;
    }
    retries.push({ kind: 'advice', of: rowId, turnId: source.turnId, trigger, moment, domains });
  }
  return { retries, unavailable };
}
