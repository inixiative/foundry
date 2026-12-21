/**
 * @atlas
 * @kind transformer
 * @partOf feature:wardens
 */
import type {
  AdviceOutcome,
  ClassifyOutcome,
  ClassifyStageTrace,
  GuardCheckOutcome,
  ParticipantRequest,
} from '@inixiative/foundry-core';
import {
  type ChorusOperation,
  type ChorusStageTrace,
  type ChorusToolObservation,
  type ChorusWardenAdvice,
  chorusContextLimit,
  chorusDomainCountLimit,
  chorusEarlierMessagesSchema,
  chorusMomentLimit,
  chorusOperationTimeoutMs,
  chorusToolObservationSchema,
  type RelayedOperationInputOf,
} from '@inixiative/integrations/contracts';
import type { ChorusCallOutcome } from '@inixiative/integrations/providers/chorus/chorusCallOutcome';
import type { ChorusRemote } from '@inixiative/integrations/providers/chorus/chorusRemote';
import { z } from 'zod';
import { unansweredCallReason } from '../providers/unanswered-call-reason';
import type { ToolObservation, TurnActivity } from './tool-activity';
import type { EarlierMessages } from './warden-catch-up';
import { parseWardenPointer, type WardenPointer } from './warden-pointer';
import type { AdviceTrigger } from './warden-triggers';

type AdviceOperation =
  | 'chorus.advise'
  | 'chorus.brief'
  | 'chorus.consumed'
  | 'chorus.milestone'
  | 'chorus.handBack'
  | 'chorus.checkIn';

/** One Chorus operation per trigger point, so each is its own grant and meter (R-2026-11-18-20). */
const ADVICE_OPERATION: Record<AdviceTrigger, AdviceOperation> = {
  'user-message': 'chorus.advise',
  'subagent-spawn': 'chorus.brief',
  consumed: 'chorus.consumed',
  milestone: 'chorus.milestone',
  'hand-back': 'chorus.handBack',
  'check-in': 'chorus.checkIn',
};

/** The provider a Chorus call is journalled under. */
const PROVIDER_ID = 'chorus-remote';

const earlierSchema = z.toJSONSchema(chorusEarlierMessagesSchema).properties?.messages;
const EARLIER_MAX =
  (typeof earlierSchema === 'object' ? earlierSchema.maxItems : undefined) ??
  chorusDomainCountLimit;
const field = chorusToolObservationSchema.shape;
const OBSERVATION_LIMIT = {
  tool: field.tool.maxLength ?? chorusMomentLimit,
  filePath: field.filePath.unwrap().maxLength ?? chorusMomentLimit,
  summary: field.summary.maxLength ?? chorusMomentLimit,
  detail: field.detail.unwrap().maxLength ?? chorusMomentLimit,
};

const clip = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max));
const momentText = (text: string) => clip(text.trim() ? text : '(no text)', chorusMomentLimit);

/** What a check-in asks over: the turn's asks so far and its tool activity since the last check. */
export interface CheckInEvidence {
  readonly earlier: EarlierMessages;
  readonly activity: TurnActivity;
  readonly sourceThreadId: string;
}

/** A Warden's staged run as Chorus reported it, as the journal keeps it. */
export interface ClassifiedSummary {
  readonly outcome?: ClassifyOutcome;
  /** Whether the final reading reached the thread: a pointing stage's yes. */
  readonly delivered: boolean;
  readonly finalStage?: number;
  readonly stages: readonly ClassifyStageTrace[];
}

/** One Warden's answer, read off an answered advice call. */
export interface ChorusContribution {
  readonly domain: string;
  /** How its answer ended: answered (spoke, no comment, or omitted by the budget), failed, or not sent. */
  readonly outcome: AdviceOutcome;
  readonly reason?: string;
  readonly layers: string[];
  readonly snippets: string[];
  readonly confidence: number;
  /** The charter's pointer read off the snippets (`Look over here: …`). */
  readonly pointer?: WardenPointer;
  /** Its staged run, as Chorus reported it. */
  readonly classified?: ClassifiedSummary;
}

/** What a Warden finds in a turn's activity: always advisory, a pointer, never a verdict. */
export interface GuardFinding {
  /** The Warden that found it. */
  domain: string;
  severity: 'advisory';
  description: string;
  location?: string;
  pointer?: WardenPointer;
}

/** One Warden's guard check, read off an answered guard call. */
export interface ChorusGuardOutcome {
  readonly domain: string;
  readonly outcome: GuardCheckOutcome;
  readonly findings: number;
  /** What this domain said (its findings' descriptions), when it spoke. */
  readonly notes?: readonly string[];
  /** The check completed with nothing to add. */
  readonly noComment?: true;
  readonly error?: string;
}

/**
 * A chorus call that brought back no result: recorded once, on the call, never as a row per
 * Warden. Nothing ran (refused, unreachable, no token) is `not-sent`; no answer in time is
 * `timeout`; an answer off the contract is `error`.
 */
export interface UnansweredChorusCall {
  readonly operation: ChorusOperation;
  /** The Wardens the call named; absent when it asked the whole chorus. */
  readonly domains?: readonly string[];
  readonly kind: 'not-sent' | 'timeout' | 'error';
  /** The refusal code when Chorus or Kingdom refused it (`chorus_warming`, `unknown_project`, …). */
  readonly refusal?: string;
  readonly reason: string;
  /** The call exactly as it was sent, or why it was not. */
  readonly request: ParticipantRequest;
}

/** An advice call's outcome: the Wardens' answers, or the one record of a call that brought none. */
export type AdviceCall =
  | {
      readonly answered: true;
      readonly operation: AdviceOperation;
      readonly domains?: readonly string[];
      readonly rosterRevision: string;
      readonly request: ParticipantRequest;
      readonly contributions: readonly ChorusContribution[];
    }
  | { readonly answered: false; readonly unanswered: UnansweredChorusCall };

/** A guard call's outcome: each Warden's check, or the one record of a call that brought none. */
export type GuardCall =
  | {
      readonly answered: true;
      readonly rosterRevision: string;
      readonly request: ParticipantRequest;
      readonly outcomes: readonly ChorusGuardOutcome[];
      readonly findings: readonly GuardFinding[];
    }
  | { readonly answered: false; readonly unanswered: UnansweredChorusCall };

/** The call exactly as it leaves: one journalled request for every Warden it reaches. */
const sentRequest = (
  phase: 'advice' | 'guard',
  remote: ChorusRemote,
  operation: ChorusOperation,
  input: unknown,
): ParticipantRequest => ({
  status: 'supplied',
  phase,
  providerId: PROVIDER_ID,
  capturedAt: Date.now(),
  messages: [
    {
      role: 'user',
      content: JSON.stringify({ operation, projectId: remote.projectId, input }),
    },
  ],
});

/** The earlier messages as Chorus takes them: each within the moment limit, the newest that fit, the rest counted. */
function earlierInput(earlier: EarlierMessages | undefined) {
  if (!earlier || (!earlier.messages.length && !earlier.dropped)) return undefined;
  const kept = earlier.messages.filter((m) => m.trim()).map((m) => clip(m, chorusMomentLimit));
  const shown = kept.slice(-EARLIER_MAX);
  return chorusEarlierMessagesSchema.parse({
    messages: shown,
    dropped: earlier.dropped + (earlier.messages.length - shown.length),
  });
}

/** A call that brought back no result, in words, with the request it was sent as. */
function unansweredCall(
  operation: ChorusOperation,
  domains: readonly string[] | undefined,
  request: ParticipantRequest,
  outcome: Exclude<ChorusCallOutcome<ChorusOperation>, { readonly ok: true }>,
): UnansweredChorusCall {
  const named = domains ? { domains } : {};
  if ('refusal' in outcome)
    return {
      operation,
      ...named,
      kind: 'not-sent',
      refusal: outcome.refusal,
      reason: `Chorus refused: ${unansweredCallReason(outcome)}`.slice(0, 500),
      request,
    };
  const kind =
    outcome.failure === 'timeout'
      ? 'timeout'
      : outcome.failure === 'invalid_response'
        ? 'error'
        : 'not-sent';
  return {
    operation,
    ...named,
    kind,
    reason: unansweredCallReason(outcome).slice(0, 500),
    request,
  };
}

const stageTrace = (s: ChorusStageTrace, index: number): ClassifyStageTrace => ({
  stage: index,
  task: s.stage === 'recognise' ? 'recognise' : 'point',
  doc: s.stage,
  ...(s.model ? { model: s.model } : {}),
  ...(s.elapsedMs !== undefined ? { elapsedMs: s.elapsedMs } : {}),
  ...(s.outcome === 'yes' || s.outcome === 'no' || s.outcome === 'unsure'
    ? { outcome: s.outcome }
    : {}),
  ...(s.outcome === 'timeout' ? { timedOut: true as const } : {}),
  ...(s.outcome === 'error' ? { error: 'error' } : {}),
});

function classifiedOf(c: ChorusWardenAdvice): ClassifiedSummary | undefined {
  if (!c.stages?.length) return undefined;
  const stages = c.stages.map(stageTrace);
  const final = stages.findLastIndex((s) => s.outcome !== undefined);
  return {
    ...(final >= 0 ? { outcome: stages[final]!.outcome!, finalStage: final } : {}),
    delivered: c.outcome === 'spoke',
    stages,
  };
}

/** One Chorus contribution as the Warden's recorded answer. */
function contributionOf(c: ChorusWardenAdvice): ChorusContribution {
  const classified = classifiedOf(c);
  const base = { domain: c.domain, layers: [], snippets: [], confidence: 0 };
  const staged = classified ? { classified } : {};
  if (c.outcome === 'spoke') {
    const pointer = parseWardenPointer(c.snippets);
    return {
      ...base,
      outcome: { status: 'answered', result: 'spoke' },
      layers: [...c.layers],
      snippets: [...c.snippets],
      confidence: c.confidence,
      ...(pointer.relevant ? { pointer } : {}),
      ...staged,
    };
  }
  if (c.outcome === 'no-comment')
    return { ...base, outcome: { status: 'answered', result: 'no-comment' }, ...staged };
  if (c.outcome === 'failed')
    return {
      ...base,
      outcome: {
        status: 'failed',
        cause: c.stages?.some((s) => s.outcome === 'timeout') ? 'timeout' : 'provider-error',
      },
      reason: c.reason ?? 'Chorus reported the call failed',
      ...staged,
    };
  // A Warden the host holds no session for catches up on the next user message.
  return {
    ...base,
    outcome: { status: 'not-sent', cause: c.catchesUp ? 'not-held' : 'not-admitted' },
    reason: c.reason ?? 'Chorus did not send it',
    ...staged,
  };
}

/**
 * Ask the chorus at one moment: one `chorus.*` call for the trigger point, naming `domains` or the
 * whole chorus, with the user messages the asked Wardens missed (`earlier`, a user message only) or
 * a check-in's evidence.
 */
function advice(
  remote: ChorusRemote,
  moment: {
    readonly trigger: AdviceTrigger;
    readonly message: string;
    readonly threadState: string;
    readonly domains?: readonly string[];
    readonly earlier?: EarlierMessages;
    readonly checkIn?: CheckInEvidence;
  },
): Promise<AdviceCall> {
  const operation = ADVICE_OPERATION[moment.trigger];
  const check = moment.checkIn;
  const earlier = earlierInput(check ? check.earlier : moment.earlier);
  const input = {
    moment: momentText(moment.message),
    ...(check
      ? {
          sourceThreadId: check.sourceThreadId,
          observations: check.activity.observations.map(observationOf),
        }
      : {}),
    ...(moment.threadState ? { threadState: clip(moment.threadState, chorusContextLimit) } : {}),
    ...(moment.domains ? { domains: [...moment.domains] } : {}),
    deadlineMs: chorusOperationTimeoutMs[operation],
    ...(earlier ? { earlier } : {}),
  } as RelayedOperationInputOf<AdviceOperation>;
  return sendAdvice(remote, operation, input, moment.domains);
}

async function sendAdvice(
  remote: ChorusRemote,
  operation: AdviceOperation,
  input: RelayedOperationInputOf<AdviceOperation>,
  domains: readonly string[] | undefined,
): Promise<AdviceCall> {
  const request = sentRequest('advice', remote, operation, input);
  const outcome = await remote.call(operation, input);
  if (!outcome.ok)
    return { answered: false, unanswered: unansweredCall(operation, domains, request, outcome) };
  return {
    answered: true,
    operation,
    ...(domains ? { domains } : {}),
    rosterRevision: outcome.result.rosterRevision,
    request,
    contributions: outcome.result.contributions.map(contributionOf),
  };
}

/** The input a journalled call was sent with, read off its request; undefined when it is not held. */
function sentInput(call: UnansweredChorusCall): unknown {
  if (call.request.status !== 'supplied') return undefined;
  try {
    return (JSON.parse(String(call.request.messages[0]?.content ?? '')) as { input?: unknown })
      .input;
  } catch {
    return undefined;
  }
}

/**
 * The moment a journalled advice call carried and the earlier messages with it; an empty moment when
 * the journal does not hold it.
 */
function sentMomentAndEarlier(call: UnansweredChorusCall): {
  moment: string;
  earlier?: EarlierMessages;
} {
  const input = sentInput(call) as { moment?: unknown; earlier?: unknown } | undefined;
  const earlier = chorusEarlierMessagesSchema.safeParse(input?.earlier);
  return {
    moment: typeof input?.moment === 'string' ? input.moment : '',
    ...(earlier.success ? { earlier: earlier.data } : {}),
  };
}

/** A call that cannot be asked again: the journal does not hold what it was sent with. */
const missingFromJournal = (call: UnansweredChorusCall): UnansweredChorusCall => ({
  ...call,
  kind: 'not-sent',
  reason: 'the journal does not hold the call as it was sent',
});

/** Ask an advice call that brought back no result again, exactly as it was sent. */
async function resendAdvice(remote: ChorusRemote, call: UnansweredChorusCall): Promise<AdviceCall> {
  const input = sentInput(call);
  if (!input || call.operation === 'chorus.guard')
    return { answered: false, unanswered: missingFromJournal(call) };
  return sendAdvice(
    remote,
    call.operation as AdviceOperation,
    input as RelayedOperationInputOf<AdviceOperation>,
    call.domains,
  );
}

/** A guard call that brought back no result, as it was sent; undefined when the journal does not hold it. */
function sentGuardRequest(
  remote: ChorusRemote,
  call: UnansweredChorusCall,
): ReturnType<typeof guardRequest> | undefined {
  const input = sentInput(call) as RelayedOperationInputOf<'chorus.guard'> | undefined;
  if (!input || call.operation !== 'chorus.guard') return undefined;
  return { input, request: sentRequest('guard', remote, 'chorus.guard', input) };
}

/** One tool call as Chorus's guard reads it, each field within its contract limit. */
const observationOf = (o: ToolObservation, callIndex: number): ChorusToolObservation => {
  const file = o.filesAffected?.[0];
  return {
    callIndex,
    tool: clip(o.tool || 'tool', OBSERVATION_LIMIT.tool),
    ...(file ? { filePath: clip(file, OBSERVATION_LIMIT.filePath) } : {}),
    summary: clip(JSON.stringify(o.input ?? {}) || '{}', OBSERVATION_LIMIT.summary),
    ...(o.output ? { detail: clip(o.output, OBSERVATION_LIMIT.detail) } : {}),
  };
};

/** The guard call for a turn's activity, built and observed before it is sent. */
function guardRequest(
  remote: ChorusRemote,
  turn: {
    readonly activity: TurnActivity;
    readonly threadState: string;
    readonly domains?: readonly string[];
  },
) {
  const input: RelayedOperationInputOf<'chorus.guard'> = {
    observations: turn.activity.observations.slice(0, chorusDomainCountLimit).map(observationOf),
    ...(turn.threadState ? { threadState: clip(turn.threadState, chorusContextLimit) } : {}),
    ...(turn.domains ? { domains: [...turn.domains] } : {}),
    deadlineMs: chorusOperationTimeoutMs['chorus.guard'],
  };
  return { input, request: sentRequest('guard', remote, 'chorus.guard', input) };
}

/**
 * A turn's guard: one `chorus.guard` call. Each Warden's check comes from the answer: checked
 * (findings or all clear), skipped (no session held for it) or pending (escalated and not concluded
 * in this answer: no all clear exists for it).
 */
async function guard(
  remote: ChorusRemote,
  built: ReturnType<typeof guardRequest>,
  domains: readonly string[] | undefined,
): Promise<GuardCall> {
  const outcome = await remote.call('chorus.guard', built.input);
  if (!outcome.ok)
    return {
      answered: false,
      unanswered: unansweredCall('chorus.guard', domains, built.request, outcome),
    };
  const result = outcome.result;
  // A Warden's pointer is read over all its remarks and rides on its first finding.
  const pointers = new Map(
    [...new Set(result.findings.map((f) => f.domain))].map((domain) => [
      domain,
      parseWardenPointer(
        result.findings.filter((f) => f.domain === domain).map((f) => f.description),
      ),
    ]),
  );
  const findings: GuardFinding[] = result.findings.map((f, i) => {
    const pointer = pointers.get(f.domain);
    const first = result.findings.findIndex((other) => other.domain === f.domain) === i;
    return {
      domain: f.domain,
      severity: f.severity,
      description: f.description,
      ...(f.location ? { location: f.location } : {}),
      ...(first && pointer?.relevant ? { pointer } : {}),
    };
  });
  const checked = result.checkedDomains.map((domain): ChorusGuardOutcome => {
    const own = result.findings.filter((f) => f.domain === domain);
    return {
      domain,
      outcome: { status: 'answered', result: own.length ? 'findings' : 'all-clear' },
      findings: own.length,
      ...(own.length
        ? { notes: own.slice(0, 8).map((f) => f.description.slice(0, 500)) }
        : { noComment: true as const }),
    };
  });
  const skipped = result.skippedDomains.map(
    (domain): ChorusGuardOutcome => ({
      domain,
      outcome: { status: 'not-sent', cause: 'not-held' },
      findings: 0,
      error: 'Chorus skipped its check: no session held for it',
    }),
  );
  const pending = (result.pendingDomains ?? []).map(
    (domain): ChorusGuardOutcome => ({
      domain,
      outcome: { status: 'failed', cause: 'provider-error' },
      findings: 0,
      error: 'Chorus escalated its check and did not conclude it in this answer',
    }),
  );
  return {
    answered: true,
    rosterRevision: result.rosterRevision,
    request: built.request,
    outcomes: [...checked, ...skipped, ...pending],
    findings,
  };
}

/**
 * The hosted Chorus at each trigger point: a moment's advice and a turn's guard as one call each,
 * read back into what the thread delivers and the journal keeps. Foundry holds no Warden: domain
 * ids are learned only from answers.
 */
export const chorusMoment = {
  advice,
  resendAdvice,
  guardRequest,
  sentGuardRequest,
  guard,
  sentMomentAndEarlier,
  missingFromJournal,
};
