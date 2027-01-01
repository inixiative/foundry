/**
 * @atlas
 * @kind service
 * @partOf feature:flow
 */
// ---------------------------------------------------------------------------
// Flow Orchestrator — wires the FLOW.md roles into a coherent pipeline
//
// Foundry holds no Warden. A project's Wardens run on its hosted Chorus, reached through Kingdom;
// at each trigger point the orchestrator makes one `chorus.*` call and delivers what comes back.
//
// Pre-message flow:
//   1. Freeze    — capture the user message and thread state before any asynchronous work
//   2. Ask       — one call to the chorus (one per catch-up group of known Wardens)
//   3. Compose   — each answered Warden is one contribution; a call that brought nothing back is
//                  recorded once, on the call; the contribution budget turns excess chimes into
//                  omissions; the plan is sealed
//   4. Prepare   — hydrateDelta warms and composes the decoration; it does NOT commit the
//                  delivery ledger
//   5. Commit    — commitDelivery records what the executor actually received
//
// Delivery model (read this before changing hydration; FLOW.md "Delivery"):
//   A native session holds its context. It starts with every standing part (warm layers and the
//   executor's instructions) in its base context, Claude's system prompt; after that a turn carries
//   only the parts whose hash the session does not hold, keyed by the ledger, plus the per-turn
//   decoration. The session provider reports what it delivered and the ledger commits exactly
//   that; a started session resets it, compaction clears it. Stateless providers still receive
//   every warm layer on every turn, so for them `skipped` stays informational.
//
// Post-action flow:
//   6. Correctness checking — one `chorus.guard` over a turn's tool activity
//   7. Signal reconciliation — Librarian already handles via signal bus
// ---------------------------------------------------------------------------

import {
  adviceSpoke,
  type ContextStack,
  computeHash,
  copyMessageIdentity,
  type LogicalMessageIdentity,
  layerPart,
  type MessageDecoration,
  newId,
  type ParticipantRequest,
  type PromptBlock,
  type Signal,
  type SignalBus,
} from '@inixiative/foundry-core';
import { chorusOperationTimeoutMs } from '@inixiative/integrations/contracts';
import type { ChorusRemote } from '@inixiative/integrations/providers/chorus/chorusRemote';
import {
  type AdviceCall,
  type CheckInEvidence,
  type ChorusContribution,
  type ChorusGuardOutcome,
  chorusMoment,
  type GuardFinding,
  type UnansweredChorusCall,
} from './chorus-moment';
import type { Librarian } from './librarian';
import { activityTools, type TurnActivity } from './tool-activity';
import { type EarlierMessages, WardenCatchUp } from './warden-catch-up';
import type { AdviceTrigger, TriggerPoint } from './warden-triggers';
import { clipMomentText } from './work-items';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** When and against what one Warden's answer was asked. */
export interface ContributionProvenance {
  readonly inputHash: string;
  /** Hash of the thread state the call carried. */
  readonly threadStateHash: string;
  /** The Chorus roster the answer came from. */
  readonly rosterRevision: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly elapsedMs: number;
}

/** One Warden's recorded answer at a moment: its answer, and the call it came back on. */
export interface WardenContribution extends ChorusContribution {
  /** The trigger point it was asked at. */
  readonly trigger: TriggerPoint;
  readonly provenance: ContributionProvenance;
  /** The call it was asked in, exactly as sent. Not evidence of native receipt. */
  readonly request: ParticipantRequest;
  /** Skipped unsent on a user message (`not-held`): asked on it with the next one, so not degraded. */
  readonly catchesUp?: true;
  /** The missed user messages it was asked on with this one (`user-message` only). */
  readonly earlier?: { readonly count: number; readonly dropped: number };
}

/** The frozen input every call of a moment carried. */
export interface PlanInput {
  readonly message: string;
  readonly currentMessage?: LogicalMessageIdentity;
  readonly hash: string;
  readonly threadState: string;
  readonly threadStateHash: string;
  readonly capturedAt: number;
}

/** What a moment's calls brought back: each Warden's answer, and every call that brought none. */
export interface MomentAnswers {
  /** Every Warden the answered calls reported, in answer order. */
  readonly contributions: WardenContribution[];
  /** The moment's calls that brought back no result, each once. */
  readonly unanswered: UnansweredChorusCall[];
  /** The roster the first answered call came from. */
  readonly rosterRevision?: string;
  /** A call to the whole chorus (no `domains`) was answered: the chorus's catch-up cursor moves. */
  readonly wholeChorusAnswered: boolean;
  /** Known Wardens an answered call covered but did not answer for: they left the roster. */
  readonly leftRoster: string[];
}

/** Result of the pre-message flow — a sealed plan of what to inject. */
export interface InjectionPlan extends MomentAnswers {
  /** Layer IDs to hydrate and include. */
  layers: string[];
  /** Inline snippets from contributing Wardens, in answer order. */
  snippets: string[];
  /** Time taken for the full pre-message flow (ms). */
  elapsed: number;
  /** Whether this plan was generated fresh or is a reuse of a previous plan. */
  fresh: boolean;
  /** The frozen input the calls carried. */
  readonly input: PlanInput;
  /** Wardens excluded by policy (budget), never silently. */
  readonly omissions: Array<{ readonly domain: string; readonly reason: string }>;
  /** When the plan was sealed. Nothing may change it afterwards. */
  readonly sealedAt: number;
}

/** One layer the plan asked for, as prepared. */
export interface LayerRevision {
  readonly id: string;
  /** Hash of the content prepared for delivery. */
  readonly deliveredHash: string;
}

/** Result of delta-aware hydration — prepared, not yet delivered. */
export interface HydrationResult {
  /** Assembled context string for injection. */
  content: string;
  /** Layers that are new relative to the ledger. */
  injected: string[];
  /** Layers already in the session with the same hash (informational for stateless providers). */
  skipped: string[];
  /** Layers whose content changed since last delivery. */
  reinjected: string[];
  /** Ledger records to commit once delivery is evidenced. */
  pending: Array<{ id: string; hash: string }>;
  /** The prepared revision of every plan layer that was warm. */
  revisions: LayerRevision[];
  /** The composed decoration for the executor. */
  decoration: MessageDecoration;
  /** Layers that did not warm within the deadline, or failed to; the turn went on without them. */
  warmShortfalls: WarmShortfall[];
}

/** A cache that did not warm in time, or failed to: recorded, never blocking. */
export interface WarmShortfall {
  readonly id: string;
  readonly outcome: 'timeout' | 'error';
  readonly reason: string;
}

/** What the executor demonstrably received. */
export interface DeliveryEvidence {
  layers: Array<{ id: string; hash: string }>;
}

/** Event emitted when the orchestrator detects a state change that invalidates the current plan. */
export interface InvalidationEvent {
  /** What triggered the invalidation. */
  reason: 'eviction' | 'rehydration' | 'map_rebuild' | 'compaction';
  /** Layer IDs affected. */
  affectedLayers: string[];
  /** Timestamp of the invalidation. */
  timestamp: number;
  /** Source runtime for compaction events (e.g., "claude-code", "codex"). */
  source?: string;
}

/** Caller hooks for the post-action flow. */
export interface GuardPhaseHooks {
  /** Name only these Wardens (a retry of the ones that were degraded, FEAT-008). */
  domains?: readonly string[];
  /** Called with the call as it will be sent, before it is sent. A throw keeps it unsent. */
  onRequest?: (request: ParticipantRequest) => void;
}

/** Result of the post-action flow — the guard call's findings and each Warden's check. */
export interface GuardReport {
  /** All findings across all Wardens. */
  findings: GuardFinding[];
  /** Wardens whose check completed. */
  wardensChecked: string[];
  /** Per-Warden outcome, as the answer reported it. */
  outcomes: ChorusGuardOutcome[];
  /** Wardens whose check did not complete: no all-clear exists for them. */
  failed: string[];
  /** The guard call, when it brought back no result. */
  unanswered: UnansweredChorusCall[];
  /** The roster the answer came from. */
  rosterRevision?: string;
  /** The call as sent, or why it was not. */
  request?: ParticipantRequest;
  /** Time taken for the full guard flow (ms). */
  elapsed: number;
}

/** A handoff the agent made: the task text a subagent starts from, and the child it became. */
export interface HandoffMoment {
  readonly childThreadId: string;
  readonly handoffId: string;
  readonly description?: string;
  readonly agentType?: string;
  readonly prompt: string;
}

/**
 * A work item the agent took in (the `consumed` trigger): a ticket or spec file it read, or an issue
 * or page it fetched. `text` is already clipped to the project's `chorus.consumed.maxChars`.
 */
export interface WorkItemMoment {
  /** One id per item: the tool and the file path or fetched id. */
  readonly itemId: string;
  /** How the main thread named it: the file path, or the issue or page id. */
  readonly name: string;
  readonly tool: string;
  readonly text: string;
  /** Characters cut from the item's end, when it was clipped. */
  readonly clipped?: number;
}

/** What a milestone call does (`turns/milestones.ts`). */
export type MilestoneKind = 'pull-request' | 'merge' | 'publish' | 'done' | 'rule-change';

/** A milestone the agent is about to reach (the `milestone` trigger): the call, as its input names it. */
export interface MilestoneMoment {
  /** One id per call: `milestone-call:<tool call id>`. */
  readonly milestoneId: string;
  readonly kind: MilestoneKind;
  readonly tool: string;
  /** What the call does: the command, the rule file's path, the status. */
  readonly detail: string;
  /**
   * When the chorus hears of it: `before` the call runs (Claude's pre-use gate), or once it has
   * `landed` (an observed call: Codex, Muse, or a Claude call the gate did not reach).
   */
  readonly when: 'before' | 'landed';
}

/** The message a turn handed back (the `hand-back` trigger), clipped like a work item. */
export interface HandBackMoment {
  readonly turnId: string;
  readonly text: string;
  /** Characters cut from the message's end, when it was clipped. */
  readonly clipped?: number;
}

/**
 * The chorus's answers at a moment between turns: a handoff (`subagent-spawn`, the brief), a work
 * item (`consumed`), a milestone call, a hand-back, a check-in or a Retry. Delivered on the next
 * turn, or beside a call when it was asked before the call ran.
 */
export interface BriefReport extends MomentAnswers {
  /** The moment the chorus was given, frozen: the handoff or work item as text. */
  readonly input: PlanInput;
  readonly elapsed: number;
  readonly sealedAt: number;
}

/** Timing and budget settings for the pre-message flow. All bounds are validated. */
export interface FlowTimingConfig {
  /**
   * How long a layer may take to warm before the turn goes on without it. Default: the limit of the
   * chorus's own advice call (`chorusOperationTimeoutMs['chorus.advise']`), so no turn waits longer
   * on a cache than on the chorus.
   */
  warmTimeoutMs?: number;
  /**
   * In non-blocking delivery modes (`steer` / `next-turn`), how long to wait for turn-start
   * `chorus.advise` to ride inline on the message before starting the turn immediately and
   * steering chimes in when they arrive. Default: 1,500 ms. Zero starts immediately.
   */
  inlineAdviceWaitMs?: number;
  /** Total snippet characters accepted per plan. Excess Wardens are recorded as omitted. Default: unlimited. */
  contributionBudget?: number;
}

/** Configuration for the flow orchestrator. */
export interface FlowOrchestratorConfig extends FlowTimingConfig {
  /** The signal reconciliation coordinator. */
  librarian: Librarian;
  /** The thread's context stack. */
  stack: ContextStack;
  /** Signal bus for emitting orchestration events. */
  signals: SignalBus;
  /**
   * The project's hosted Chorus, read at every moment. Undefined: the thread has no Wardens, no
   * call is made and the moment has no Warden contributions.
   */
  chorus: () => ChorusRemote | undefined;
}

/** One call of a moment: the Wardens it names (the whole chorus when absent) and what they missed. */
interface MomentCall {
  readonly domains?: readonly string[];
  readonly earlier?: EarlierMessages;
}

const WARM_TIMEOUT_MS = chorusOperationTimeoutMs['chorus.advise'];
const INLINE_ADVICE_WAIT_MS = 1_500;

/** A guard with no call made: nothing checked, nothing found. */
const NO_GUARD_REPORT: GuardReport = Object.freeze({
  findings: [],
  wardensChecked: [],
  outcomes: [],
  failed: [],
  unanswered: [],
  elapsed: 0,
});

/** How many earlier messages a call carries, those only counted included. */
const missedCount = (earlier: EarlierMessages | undefined): number =>
  earlier ? earlier.messages.length + earlier.dropped : 0;

const NO_MOMENT_ANSWERS: MomentAnswers = Object.freeze({
  contributions: [],
  unanswered: [],
  wholeChorusAnswered: false,
  leftRoster: [],
});

// ---------------------------------------------------------------------------
// Flow Orchestrator
// ---------------------------------------------------------------------------

export class FlowOrchestrator {
  private _librarian: Librarian;
  private _stack: ContextStack;
  private _signals: SignalBus;
  private _warmTimeoutMs: number;
  private _inlineAdviceWaitMs: number;
  private _contributionBudget: number;
  private _chorus: () => ChorusRemote | undefined;

  /** The last injection plan produced by preMessage(). */
  private _lastPlan: InjectionPlan | null = null;
  /** The last message that was routed (for re-firing after invalidation). */
  private _lastMessage: string | null = null;
  /** Whether the current plan has been invalidated by eviction/rehydration. */
  private _invalidated = false;
  /** Accumulated invalidation events since last preMessage(). */
  private _pendingInvalidations: InvalidationEvent[] = [];
  /** Listeners for invalidation events. */
  private _invalidationListeners: Array<(event: InvalidationEvent) => void> = [];
  /** Signal bus unsubscribe handles. */
  private _unsubscribes: Array<() => void> = [];
  /**
   * Notes that arrived between turns (a handoff brief) and ride with the next user message as
   * after-message blocks, the way a Warden chimes in on the message itself. No push path reaches a
   * running turn (CLAUDE.md, Communication Channels).
   */
  private _pendingNotes: PromptBlock[] = [];
  /** The cursors over the thread's user messages: what a Warden missed, it is asked on next. */
  readonly catchUp = new WardenCatchUp();

  constructor(config: FlowOrchestratorConfig) {
    this._librarian = config.librarian;
    this._stack = config.stack;
    this._signals = config.signals;
    this._warmTimeoutMs = positiveFiniteMs('warmTimeoutMs', config.warmTimeoutMs, WARM_TIMEOUT_MS);
    this._inlineAdviceWaitMs =
      config.inlineAdviceWaitMs !== undefined &&
      Number.isFinite(config.inlineAdviceWaitMs) &&
      config.inlineAdviceWaitMs >= 0
        ? config.inlineAdviceWaitMs
        : INLINE_ADVICE_WAIT_MS;
    this._contributionBudget = positiveBudget('contributionBudget', config.contributionBudget);
    this._chorus = config.chorus;

    // Subscribe to signals that invalidate the current plan
    this._unsubscribes.push(this._signals.onAny((signal) => this._handleInvalidation(signal)));
  }

  /** Whether the current injection plan is stale and should be re-fired. */
  get isInvalidated(): boolean {
    return this._invalidated;
  }

  /** Pending invalidation events since last preMessage(). */
  get pendingInvalidations(): ReadonlyArray<InvalidationEvent> {
    return this._pendingInvalidations;
  }

  /** Register a listener for invalidation events (e.g., to trigger re-injection). */
  onInvalidation(listener: (event: InvalidationEvent) => void): () => void {
    this._invalidationListeners.push(listener);
    return () => {
      const idx = this._invalidationListeners.indexOf(listener);
      if (idx !== -1) this._invalidationListeners.splice(idx, 1);
    };
  }

  /** Stop listening to signals. */
  dispose(): void {
    for (const unsub of this._unsubscribes) unsub();
    this._unsubscribes = [];
  }

  // -----------------------------------------------------------------------
  // Pre-message flow
  // -----------------------------------------------------------------------

  /**
   * Run the pre-message flow: freeze the input, ask the chorus, and compose a sealed plan.
   *
   * The full message is passed to the chorus — no compression, no digestion.
   */
  async preMessage(
    message: string,
    currentMessage?: LogicalMessageIdentity,
  ): Promise<InjectionPlan> {
    const plan = await this._runPreMessage(message, true, currentMessage);

    // Track for re-firing after invalidation
    this._lastPlan = plan;
    this._lastMessage = message;
    this._invalidated = false;
    this._pendingInvalidations = [];

    return plan;
  }

  /**
   * Re-fire the pre-message flow for the last message.
   * Call this after eviction or rehydration invalidates the current plan.
   * Returns null if there's no previous message to re-fire for.
   */
  async refire(): Promise<InjectionPlan | null> {
    if (!this._lastMessage) return null;

    const plan = await this._runPreMessage(
      this._lastMessage,
      false,
      this._lastPlan?.input.currentMessage,
    );

    this._lastPlan = plan;
    this._invalidated = false;
    this._pendingInvalidations = [];

    return plan;
  }

  private async _runPreMessage(
    message: string,
    fresh: boolean,
    currentMessage?: LogicalMessageIdentity,
  ): Promise<InjectionPlan> {
    const start = Date.now();
    const input: PlanInput = {
      ...this._freeze(message, start),
      ...(currentMessage ? { currentMessage: copyMessageIdentity(currentMessage) } : {}),
    };
    // A re-fire asks on the same message again; a fresh message is the next one in the thread, and a
    // second prepare of the same logical message keeps its number.
    const seq =
      fresh || !this.catchUp.current
        ? this.catchUp.message(message, currentMessage?.messageId)
        : this.catchUp.current;
    const answers = await this._ask('user-message', input, this._userMessageCalls(seq));
    this.catchUp.answered(seq, answers.contributions, answers);
    return this._compose(input, answers, start, fresh);
  }

  /**
   * The calls a user message makes: the known Wardens grouped by what they missed. The largest group
   * (or no Warden known yet) is one call to the whole chorus, with the longer of that group's missed
   * messages and the chorus's own, so every message asks the roster as it is now and a region added
   * to it is heard. Each smaller group is one more call naming its Wardens with what they missed; those
   * Wardens' answers are taken from that call (`_answers`).
   */
  private _userMessageCalls(seq: number): MomentCall[] {
    const groups = new Map<string, { domains: string[]; earlier?: EarlierMessages }>();
    for (const domain of this.catchUp.known.keys()) {
      const earlier = this.catchUp.missedBy(domain, seq);
      const key = JSON.stringify(earlier ?? null);
      const group = groups.get(key) ?? { domains: [], ...(earlier ? { earlier } : {}) };
      group.domains.push(domain);
      groups.set(key, group);
    }
    const [largest, ...named] = [...groups.values()].sort(
      (a, b) => b.domains.length - a.domains.length,
    );
    // Wardens not heard from yet start at the chorus's cursor, so the call carries the longer miss.
    const chorus = this.catchUp.missedByChorus(seq);
    const earlier =
      missedCount(largest?.earlier) >= missedCount(chorus) ? largest?.earlier : chorus;
    return [earlier ? { earlier } : {}, ...named];
  }

  /** The message and thread state, frozen before any await, so every call of the moment sees the same. */
  private _freeze(message: string, capturedAt: number): PlanInput {
    const threadState = this._librarian.layer.content;
    return {
      message,
      hash: computeHash(message),
      threadState,
      threadStateHash: computeHash(threadState),
      capturedAt,
    };
  }

  // -----------------------------------------------------------------------
  // Moments between turns
  // -----------------------------------------------------------------------

  /**
   * The agent handed a task to a subagent: ask the chorus, once, what the subagent must know that
   * the task text leaves out (NO_COMMENT expected). Asked at the call (Claude's pre-use,
   * `ThreadRuntime.briefHandoff`), it is awaited up to its deadline and rides into the subagent's
   * text; asked when the subagent starts, it never blocks.
   */
  async brief(handoff: HandoffMoment): Promise<BriefReport> {
    return this._between('subagent-spawn', handoffText(handoff));
  }

  /**
   * The agent took in a work item (the `consumed` trigger): ask the chorus, once, what of its domain
   * the work touches (NO_COMMENT expected); it never blocks, and what is said rides with the next turn.
   */
  async consume(item: WorkItemMoment): Promise<BriefReport> {
    return this._between('consumed', workItemText(item));
  }

  /**
   * The agent is about to reach a milestone (the `milestone` trigger): ask the chorus, once, what its
   * domain says must happen first (NO_COMMENT expected). Asked at the call (Claude's pre-use,
   * `ThreadRuntime.adviseMilestone`), it is awaited up to its deadline and rides beside the call;
   * asked when the call is observed, it never blocks and rides the next turn.
   */
  async milestone(moment: MilestoneMoment): Promise<BriefReport> {
    return this._between('milestone', milestoneText(moment));
  }

  /**
   * A turn handed back (the `hand-back` trigger): ask the chorus, once, over the message the agent
   * handed back. The turn has landed, so what is said rides the next turn.
   */
  async handBack(moment: HandBackMoment): Promise<BriefReport> {
    return this._between('hand-back', handBackText(moment));
  }

  /** The agent or its harness asks while a turn runs, over the turn's activity so far. */
  checkIn(moment: string, evidence: CheckInEvidence): Promise<BriefReport> {
    return this._between('check-in', moment, [{}], evidence);
  }

  /**
   * Ask the named Wardens again on a moment where they were degraded (FEAT-008): the same moment
   * text, under its own trigger, with the current thread state. Like a brief, it never blocks, and
   * what is said rides with the next turn.
   */
  async retry(
    trigger: AdviceTrigger,
    message: string,
    domains: readonly string[],
    turnId: string | null,
  ): Promise<BriefReport> {
    const start = Date.now();
    const input = this._freeze(message, start);
    const answers = await this._ask(trigger, input, [{ domains }]);
    return this._retryReport(trigger, input, answers, turnId, start);
  }

  /**
   * Ask a call that brought back no result again, exactly as it was sent (FEAT-008). A user
   * message's call that answers moves the cursors it would have moved. A Warden the
   * moment has read, or another retry of it reads (`readElsewhere`), is left out of the whole chorus's.
   */
  async resendAdvice(
    trigger: AdviceTrigger,
    unanswered: UnansweredChorusCall,
    turnId: string | null,
    readElsewhere: readonly string[] = [],
  ): Promise<BriefReport> {
    const start = Date.now();
    const sent = chorusMoment.sentMomentAndEarlier(unanswered);
    const input = this._freeze(sent.moment, start);
    const remote = this._chorus();
    const answers = remote
      ? await this._answers(
          trigger,
          input,
          [
            {
              call: {
                ...(unanswered.domains ? { domains: unanswered.domains } : {}),
                ...(sent.earlier ? { earlier: sent.earlier } : {}),
              },
              adviceCall: chorusMoment.resendAdvice(remote, unanswered),
            },
          ],
          readElsewhere,
        )
      : NO_MOMENT_ANSWERS;
    return this._retryReport(trigger, input, answers, turnId, start);
  }

  /**
   * What a Retry brought back. On a user message, a Warden that has answered that message since (its
   * own call of the moment, or a later message that caught it up) is not read again, and each other
   * answer moves its Warden's cursor as any answer does.
   */
  private _retryReport(
    trigger: AdviceTrigger,
    input: PlanInput,
    answers: MomentAnswers,
    turnId: string | null,
    start: number,
  ): BriefReport {
    const elapsed = Date.now() - start;
    if (trigger !== 'user-message' || !turnId)
      return deepFreeze({ input, ...answers, elapsed, sealedAt: Date.now() });
    const contributions = answers.contributions.filter(
      (c) => !this.catchUp.hasAnswered(c.domain, turnId),
    );
    this.catchUp.answeredMoment(turnId, contributions, answers);
    return deepFreeze({ input, ...answers, contributions, elapsed, sealedAt: Date.now() });
  }

  /** One moment between turns: a call to the whole chorus, or the calls given. */
  private async _between(
    trigger: AdviceTrigger,
    message: string,
    calls: readonly MomentCall[] = [{}],
    checkIn?: CheckInEvidence,
  ): Promise<BriefReport> {
    const start = Date.now();
    const input = this._freeze(message, start);
    const answers = await this._ask(trigger, input, calls, checkIn);
    return deepFreeze({ input, ...answers, elapsed: Date.now() - start, sealedAt: Date.now() });
  }

  /**
   * Notes for the next turn: appended to the end of the next user message as after-message blocks
   * (the "chimed in" delivery) when the caller chose to defer them.
   */
  queueNotes(blocks: readonly PromptBlock[]): void {
    this._pendingNotes.push(...blocks);
  }

  /** How long turn-start `chorus.advise` may ride inline before starting the turn and steering on arrival. */
  get inlineAdviceWaitMs(): number {
    return this._inlineAdviceWaitMs;
  }

  /** Notes waiting for the next turn. */
  get pendingNotes(): readonly PromptBlock[] {
    return this._pendingNotes;
  }

  /**
   * Focuses and warms focusable layers (memory, archive recall) for the current message before
   * execution starts, without waiting on remote Chorus advice.
   */
  async prepareFocus(
    message: string,
    currentMessage?: LogicalMessageIdentity,
    extraLayerIds: readonly string[] = [],
  ): Promise<WarmShortfall[]> {
    const extra = new Set(extraLayerIds);
    for (const layer of this._stack.layers) layer.setFocus(message, currentMessage);
    const toWarm = this._stack.layers.filter(
      (l) => (extra.has(l.id) || l.sources.some((s) => s.focusable)) && !l.isWarm,
    );
    return this.warmWithin(toWarm.map((layer) => ({ id: layer.id, warm: () => layer.warm() })));
  }

  /**
   * Pure decoration composition for late-arriving advice: never mutates stack focus or warms layers
   * mid-flight, so a slow turn-1 answer cannot clobber turn 2's focused memory/archive layers.
   */
  composeLateDecoration(plan: InjectionPlan): MessageDecoration {
    return composeDecoration(plan, [], this._librarian);
  }

  /**
   * Drains locally queued notes (plan/name/secret reminders, member posts, prior deferred chimes)
   * into an initial turn decoration when remote Chorus advice is deferred to mid-turn steering.
   */
  takeLocalDecoration(
    message: string,
    currentMessage?: LogicalMessageIdentity,
  ): MessageDecoration | undefined {
    const notes = this._pendingNotes.splice(0);
    if (!notes.length) return undefined;
    const isChime = (n: PromptBlock) =>
      Boolean(n.id?.startsWith('check-in_') || n.id?.startsWith('decoration:'));
    const blocks: PromptBlock[] = notes.filter((n) => !isChime(n));
    const chimes = notes.filter(isChime);
    if (chimes.length) blocks.push(...this._librarian.newChimes(chimes, blocks));
    if (!blocks.length) return undefined;
    return deepFreeze({
      input: {
        hash: computeHash(message),
        capturedAt: Date.now(),
        ...(currentMessage ? { currentMessage: copyMessageIdentity(currentMessage) } : {}),
      },
      blocks,
      participants: [],
      omissions: [],
      conflicts: [],
    });
  }

  /** Ask the chorus at a moment, one call per entry of `calls`; no chorus, no call. */
  private async _ask(
    trigger: AdviceTrigger,
    input: PlanInput,
    calls: readonly MomentCall[],
    checkIn?: CheckInEvidence,
  ): Promise<MomentAnswers> {
    const remote = this._chorus();
    if (!remote) return NO_MOMENT_ANSWERS;
    return this._answers(
      trigger,
      input,
      calls.map((call) => ({
        call,
        adviceCall: chorusMoment.advice(remote, {
          trigger,
          message: input.message,
          threadState: input.threadState,
          ...(call.domains ? { domains: call.domains } : {}),
          ...(call.earlier ? { earlier: call.earlier } : {}),
          ...(checkIn ? { checkIn } : {}),
        }),
      })),
    );
  }

  /**
   * Each answered call's Wardens as contributions, each call that brought nothing back once. A
   * Warden another call of the moment names, or the moment read elsewhere (`readElsewhere`), is
   * never read from the whole chorus's.
   */
  private async _answers(
    trigger: AdviceTrigger,
    input: PlanInput,
    asked: ReadonlyArray<{ readonly call: MomentCall; readonly adviceCall: Promise<AdviceCall> }>,
    readElsewhere: readonly string[] = [],
  ): Promise<MomentAnswers> {
    const startedAt = Date.now();
    const known = [...this.catchUp.known.keys()];
    const named = new Set([...asked.flatMap(({ call }) => call.domains ?? []), ...readElsewhere]);
    const settled = await Promise.all(
      asked.map(async ({ call, adviceCall }) => ({ call, adviceCall: await adviceCall })),
    );
    const finishedAt = Date.now();
    const contributions: WardenContribution[] = [];
    const unanswered: UnansweredChorusCall[] = [];
    const leftRoster: string[] = [];
    let rosterRevision: string | undefined;
    let wholeChorusAnswered = false;
    for (const { call, adviceCall } of settled) {
      if (!adviceCall.answered) {
        unanswered.push(adviceCall.unanswered);
        continue;
      }
      rosterRevision ??= adviceCall.rosterRevision;
      if (!call.domains) wholeChorusAnswered = true;
      const provenance: ContributionProvenance = {
        inputHash: input.hash,
        threadStateHash: input.threadStateHash,
        rosterRevision: adviceCall.rosterRevision,
        startedAt,
        finishedAt,
        elapsedMs: finishedAt - startedAt,
      };
      const earlier = call.earlier
        ? { earlier: { count: call.earlier.messages.length, dropped: call.earlier.dropped } }
        : {};
      for (const c of adviceCall.contributions) {
        if (!call.domains && named.has(c.domain)) continue;
        contributions.push({
          ...c,
          trigger,
          provenance,
          request: adviceCall.request,
          ...earlier,
          // Skipped unsent on a user message: it catches up on the next one, so it is not degraded.
          ...(trigger === 'user-message' &&
          c.outcome.status === 'not-sent' &&
          c.outcome.cause === 'not-held'
            ? { catchesUp: true as const }
            : {}),
        });
      }
      const heard = new Set(adviceCall.contributions.map((c) => c.domain));
      for (const domain of call.domains ?? known)
        if (!heard.has(domain) && !leftRoster.includes(domain)) leftRoster.push(domain);
    }
    return {
      contributions,
      unanswered,
      ...(rosterRevision ? { rosterRevision } : {}),
      wholeChorusAnswered,
      leftRoster,
    };
  }

  /**
   * Seal the plan in answer order. Budget exclusions become omissions. The user message is carried
   * verbatim, never rewritten.
   */
  private _compose(
    input: PlanInput,
    answers: MomentAnswers,
    startTime: number,
    fresh: boolean,
  ): InjectionPlan {
    const layerSet = new Set<string>();
    const snippets: string[] = [];
    const omissions: Array<{ domain: string; reason: string }> = [];
    let budgetUsed = 0;

    const contributions = answers.contributions.map((c) => {
      if (!adviceSpoke(c.outcome)) return c;
      const size = c.snippets.join('\n').length;
      if (budgetUsed + size > this._contributionBudget) {
        omissions.push({ domain: c.domain, reason: 'budget' });
        return {
          ...c,
          outcome: { status: 'answered', result: 'omitted-budget' } as const,
          reason: 'budget',
        };
      }
      budgetUsed += size;
      for (const layer of c.layers) layerSet.add(layer);
      snippets.push(...c.snippets);
      return c;
    });

    return deepFreeze({
      ...answers,
      contributions,
      layers: [...layerSet],
      snippets,
      elapsed: Date.now() - startTime,
      fresh,
      input,
      omissions,
      sealedAt: Date.now(),
    });
  }

  /**
   * Hydrate the layers from an injection plan and return the assembled context.
   * Prepares only; see hydrateDelta() and commitDelivery().
   */
  async hydrate(plan: InjectionPlan): Promise<string> {
    const result = await this.hydrateDelta(plan);
    return result.content;
  }

  /**
   * Delta-aware preparation — warms what the plan needs, diffs it against the
   * Librarian's delivery ledger, and composes the decoration.
   *
   * Nothing is committed here. The ledger only changes through
   * commitDelivery(), after the executor has demonstrably received the turn.
   */
  async hydrateDelta(plan: InjectionPlan): Promise<HydrationResult> {
    const layerIds = new Set(plan.layers);
    const ledger = this._librarian.state.injectedLayers;
    const ledgerMap = new Map(ledger.map((r) => [r.id, r]));

    // Point selecting sources at the frozen message. Only layers with a
    // focusable source go stale for this; the executor includes every warm
    // layer, so focus applies to all of them, not just the plan's.
    for (const layer of this._stack.layers)
      layer.setFocus(plan.input.message, plan.input.currentMessage);

    // Warm only layers we need that aren't warm yet
    const toWarm = this._stack.layers.filter(
      (l) => (layerIds.has(l.id) || l.sources.some((s) => s.focusable)) && !l.isWarm,
    );
    const warmShortfalls = await this.warmWithin(
      toWarm.map((layer) => ({ id: layer.id, warm: () => layer.warm() })),
    );

    // Diff against ledger
    const injected: string[] = [];
    const skipped: string[] = [];
    const reinjected: string[] = [];
    const pending: Array<{ id: string; hash: string }> = [];
    const revisions: LayerRevision[] = [];
    const parts: string[] = [];

    for (const id of plan.layers) {
      const layer = this._stack.getLayer(id);
      if (!layer?.isWarm || !layer.content) continue;

      revisions.push({ id, deliveredHash: layer.hash });

      const prev = ledgerMap.get(id);
      // The ledger keys a layer by the hash of the part the executor assembles (prompt + content).
      const part = layerPart(layer);

      if (prev && prev.hash === part.hash) {
        skipped.push(id);
        continue;
      }

      parts.push(layer.content);
      pending.push({ id, hash: part.hash });

      if (prev) {
        reinjected.push(id);
      } else {
        injected.push(id);
      }
    }

    if (plan.snippets.length > 0) {
      parts.push(plan.snippets.join('\n'));
    }

    return {
      content: parts.join('\n\n---\n\n'),
      injected,
      skipped,
      reinjected,
      pending,
      revisions,
      // Notes that arrived since the last turn (handoff briefs) ride with this one.
      decoration: composeDecoration(plan, this._pendingNotes.splice(0), this._librarian),
      warmShortfalls,
    };
  }

  /**
   * Warm caches without ever holding the turn: each gets the warm deadline, and a timeout or a
   * failure comes back as a shortfall instead of throwing. A late warm keeps running and lands for a
   * later turn.
   */
  async warmWithin(
    warms: ReadonlyArray<{ id: string; warm: () => Promise<unknown> }>,
  ): Promise<WarmShortfall[]> {
    const results = await Promise.all(
      warms.map(async ({ id, warm }): Promise<WarmShortfall | null> => {
        const settled = Promise.resolve()
          .then(warm)
          .then(
            () => null,
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<'late'>((resolve) => {
          timer = setTimeout(() => resolve('late'), this._warmTimeoutMs);
        });
        const outcome = await Promise.race([settled, late]).finally(() => clearTimeout(timer));
        if (outcome === 'late')
          return { id, outcome: 'timeout', reason: `not warm within ${this._warmTimeoutMs}ms` };
        return outcome === null ? null : { id, outcome: 'error', reason: outcome };
      }),
    );
    return results.filter((shortfall): shortfall is WarmShortfall => shortfall !== null);
  }

  /**
   * Record what the executor actually received. Emits `context_loaded` per
   * layer so the Librarian's ledger reflects delivered content only. Returns
   * the committed layer ids.
   */
  async commitDelivery(evidence: DeliveryEvidence): Promise<string[]> {
    const committed: string[] = [];
    for (const { id, hash } of evidence.layers) {
      await this._signals.emit({
        id: newId('flow-inject'),
        kind: 'context_loaded',
        source: 'flow-orchestrator',
        content: { layerId: id, hash },
        timestamp: Date.now(),
      });
      committed.push(id);
    }
    return committed;
  }

  /**
   * Re-warm every layer on the thread's stack that has gone stale (an instruction or role file
   * edited since it loaded, a staleness window passed), so the executor assembles current content
   * and the change reaches the session as a delta. Bounded like every warm (`warmWithin`): a layer
   * that fails or is late keeps its last content (a stale or warming standing layer still
   * assembles) and lands for a later turn. Returns the ids re-warmed in time.
   */
  async refreshStale(): Promise<string[]> {
    const stale = this._stack.layers.filter(
      (layer) => layer.checkStaleness() === 'stale' && layer.lastWarmed !== null,
    );
    if (!stale.length) return [];
    const shortfalls = await this.warmWithin(
      stale.map((layer) => ({ id: layer.id, warm: () => layer.warm() })),
    );
    const missed = new Set(shortfalls.map((shortfall) => shortfall.id));
    return stale.map((layer) => layer.id).filter((id) => !missed.has(id));
  }

  // -----------------------------------------------------------------------
  // Post-action flow — correctness checking
  // -----------------------------------------------------------------------

  /**
   * Run the post-action flow over a turn's activity (one call in `per-call` mode): one
   * `chorus.guard`, each Warden's check read off the answer. No chorus, no call.
   */
  async postAction(activity: TurnActivity, hooks?: GuardPhaseHooks): Promise<GuardReport> {
    const start = Date.now();
    const remote = this._chorus();
    if (!remote) return NO_GUARD_REPORT;
    const domains = hooks?.domains;
    const built = chorusMoment.guardRequest(remote, {
      activity,
      threadState: this._librarian.layer.content,
      ...(domains ? { domains } : {}),
    });
    const report = await this._guard(remote, built, domains, hooks?.onRequest, start);
    await this._emitFindings(report.findings, activity);
    // Emit tool observation signal for the Librarian's thread-state
    await this._signals.emit({
      id: newId('flow-obs'),
      kind: 'tool_observation',
      source: 'flow-orchestrator',
      content: {
        tool: activityTools(activity).join(', '),
        tools: activityTools(activity),
        turnId: activity.turnId,
        calls: activity.observations.map((o) => ({
          tool: o.tool,
          ...(o.callId ? { callId: o.callId } : {}),
        })),
        filesAffected: [...new Set(activity.observations.flatMap((o) => o.filesAffected ?? []))],
        guardsRan: report.wardensChecked,
        guardOutcomes: report.outcomes,
        guardsFailed: report.failed,
        findingsCount: report.findings.length,
      },
      timestamp: Date.now(),
    });

    return report;
  }

  /**
   * Ask a guard call that brought back no result again, exactly as it was sent (FEAT-008), under the
   * same caller hooks as a guard.
   */
  async resendGuard(
    unanswered: UnansweredChorusCall,
    hooks?: Pick<GuardPhaseHooks, 'onRequest'>,
  ): Promise<GuardReport> {
    const start = Date.now();
    const remote = this._chorus();
    if (!remote) return NO_GUARD_REPORT;
    const built = chorusMoment.sentGuardRequest(remote, unanswered);
    if (!built)
      return {
        ...NO_GUARD_REPORT,
        unanswered: [chorusMoment.missingFromJournal(unanswered)],
        request: unanswered.request,
      };
    const report = await this._guard(remote, built, unanswered.domains, hooks?.onRequest, start);
    await this._emitFindings(report.findings);
    return report;
  }

  /**
   * One `chorus.guard` call and its report. The call as it will be sent is handed to the caller
   * first; a refusal there keeps it unsent and is recorded as the one call that brought nothing back.
   */
  private async _guard(
    remote: ChorusRemote,
    built: ReturnType<typeof chorusMoment.guardRequest>,
    domains: readonly string[] | undefined,
    onRequest: GuardPhaseHooks['onRequest'],
    start: number,
  ): Promise<GuardReport> {
    try {
      onRequest?.(built.request);
    } catch (error) {
      return {
        ...NO_GUARD_REPORT,
        unanswered: [
          {
            operation: 'chorus.guard',
            ...(domains ? { domains } : {}),
            kind: 'not-sent',
            reason: ((error as Error)?.message ?? String(error)).slice(0, 500),
            request: built.request,
          },
        ],
        request: built.request,
        elapsed: Date.now() - start,
      };
    }
    const call = await chorusMoment.guard(remote, built, domains);
    if (!call.answered)
      return {
        ...NO_GUARD_REPORT,
        unanswered: [call.unanswered],
        request: built.request,
        elapsed: Date.now() - start,
      };
    return {
      findings: [...call.findings],
      wardensChecked: call.outcomes
        .filter((o) => o.outcome.status === 'answered')
        .map((o) => o.domain),
      outcomes: [...call.outcomes],
      failed: call.outcomes.filter((o) => o.outcome.status !== 'answered').map((o) => o.domain),
      unanswered: [],
      rosterRevision: call.rosterRevision,
      request: call.request,
      elapsed: Date.now() - start,
    };
  }

  /**
   * Each guard finding as a signal for the Librarian: audit evidence, never a human correction, so
   * it is never pinned. A resent call's activity is not at hand; its findings carry none.
   */
  private async _emitFindings(
    findings: readonly GuardFinding[],
    activity?: TurnActivity,
  ): Promise<void> {
    const tools = activity ? activityTools(activity) : [];
    for (const finding of findings)
      await this._signals.emit({
        id: newId(`${finding.domain}-guard`),
        kind: 'guard_finding',
        source: `${finding.domain}-warden`,
        content: {
          domain: finding.domain,
          severity: finding.severity,
          description: finding.description,
          location: finding.location,
          ...(activity
            ? {
                tool: tools.join(', '),
                tools,
                turnId: activity.turnId,
                calls: activity.observations.length,
              }
            : {}),
        },
        timestamp: Date.now(),
      });
  }

  // -----------------------------------------------------------------------
  // Invalidation — eviction/rehydration awareness
  // -----------------------------------------------------------------------

  private _handleInvalidation(signal: Signal): void {
    // A compaction clears the delivery ledger whether or not a plan exists: a turn can deliver
    // (and commit) without one when pre-message failed, and what it delivered may be summarized away.
    const cleared =
      signal.kind === 'session_compacted' ? this._librarian.clearInjectionLedger() : [];
    if (!this._lastPlan) return; // no plan to invalidate

    let event: InvalidationEvent | null = null;

    switch (signal.kind) {
      case 'context_evicted': {
        const layerId = (signal.content as { layerId?: string } | undefined)?.layerId;
        if (layerId && this._lastPlan.layers.includes(layerId)) {
          // A layer we injected just got evicted — plan is invalid
          event = {
            reason: 'eviction',
            affectedLayers: [layerId],
            timestamp: Date.now(),
          };
        }
        break;
      }
      case 'context_loaded': {
        // A layer was loaded — if it's one we wanted but didn't have, routing may improve
        const layerId = (signal.content as { layerId?: string } | undefined)?.layerId;
        if (layerId && signal.source !== 'flow-orchestrator') {
          // External rehydration (not our own commit) — check if it matters
          const layer = this._stack.getLayer(layerId);
          if (layer && !this._lastPlan.layers.includes(layerId)) {
            event = {
              reason: 'rehydration',
              affectedLayers: [layerId],
              timestamp: Date.now(),
            };
          }
        }
        break;
      }
      case 'session_compacted': {
        // The underlying agent session was compacted (Claude Code auto-compact,
        // Codex session restart). Whatever layers we told the Librarian were
        // delivered may have been summarized away. Clear the ledger so the
        // next turn re-delivers from scratch (cleared above), and invalidate the plan.
        event = {
          reason: 'compaction',
          affectedLayers: cleared,
          timestamp: Date.now(),
          source: (signal.content as { source?: string } | undefined)?.source,
        };
        break;
      }
    }

    if (event) {
      this._invalidated = true;
      this._pendingInvalidations.push(event);
      for (const listener of this._invalidationListeners) {
        listener(event);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function positiveFiniteMs(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a finite positive number of milliseconds, got ${value}`);
  }
  return value;
}

function positiveBudget(name: string, value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY;
  if (typeof value !== 'number' || Number.isNaN(value) || value <= 0) {
    throw new Error(`${name} must be a positive number (Infinity allowed), got ${value}`);
  }
  return value;
}

/** Every Warden decoration participant carries empty segments: Foundry composes no Warden text. */
const EMPTY_SEGMENTS = Object.freeze({
  instructions: '',
  domainKnowledge: '',
  threadKnowledge: '',
});

/** Build the executor-facing decoration from a sealed plan, plus notes held for this turn. */
function composeDecoration(
  plan: InjectionPlan,
  notes: readonly PromptBlock[],
  librarian: Librarian,
): MessageDecoration {
  const blocks: PromptBlock[] = [];

  // Only a contribution the budget dropped is news to the session (its notes are missing). Silence,
  // skips and failures add nothing to the turn, not even a line; the journal keeps every decision.
  const decisions = plan.contributions
    .filter((c) => c.outcome.status === 'answered' && c.outcome.result === 'omitted-budget')
    .map((c) => `${c.domain}: omitted${c.reason ? ` (${c.reason})` : ''}`);
  if (decisions.length)
    blocks.push({
      role: 'content',
      id: 'decoration:decisions',
      source: 'foundry',
      segment: 'warden-decisions',
      text: `Domain decisions: ${decisions.join('; ')}.`,
    });

  // Wardens are fresh each call and never hold the conversation: each one that contributed is
  // appended to the end of the user's message as its own note.
  // A contribution of layers only adds context; it has nothing to say.
  for (const c of plan.contributions) {
    if (!adviceSpoke(c.outcome) || !c.snippets.length) continue;
    blocks.push({
      role: 'content',
      id: `decoration:${c.domain}`,
      source: c.domain,
      segment: 'domain-knowledge',
      placement: 'after-message',
      text: `The ${c.domain} Warden chimed in:\n${c.snippets.map((s) => `- ${s}`).join('\n')}`,
    });
  }
  // Notes from between turns (a Warden's brief at a handoff) land after the fresh advice.
  // A deferred check-in or steered turn chime may already have landed via an explicit pull or the new message.
  const isDeferredChime = (n: PromptBlock) =>
    Boolean(n.id?.startsWith('check-in_') || n.id?.startsWith('decoration:'));
  const deferred = notes.filter(isDeferredChime);
  blocks.push(...notes.filter((n) => !isDeferredChime(n)));
  if (deferred.length) blocks.push(...librarian.newChimes(deferred, blocks));

  return deepFreeze({
    input: {
      hash: plan.input.hash,
      capturedAt: plan.input.capturedAt,
      ...(plan.input.currentMessage ? { currentMessage: plan.input.currentMessage } : {}),
    },
    blocks,
    participants: plan.contributions.map((c) => ({
      id: c.domain,
      outcome: c.outcome,
      ...(c.reason ? { reason: c.reason } : {}),
      segments: EMPTY_SEGMENTS,
      request: c.request,
      provenance: {
        ...c.provenance,
        layers: c.layers,
        snippets: c.snippets,
        confidence: c.confidence,
        ...(c.pointer ? { pointer: c.pointer } : {}),
      },
    })),
    omissions: plan.omissions.map((o) => ({ id: o.domain, reason: o.reason })),
    conflicts: [],
  });
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** A handoff as the Wardens read it: who the task went to, then the task text the subagent starts from. */
export function handoffText(handoff: HandoffMoment): string {
  const to = [handoff.agentType, handoff.description && `"${handoff.description}"`]
    .filter(Boolean)
    .join(' ');
  return `The main agent is handing this task to a subagent${to ? ` (${to})` : ''}. The subagent starts from the task text alone.\n\nTask:\n${handoff.prompt || '(no task text recorded)'}`;
}

/** A work item as the Wardens read it: what the agent took in, how, and the item's text. */
export function workItemText(item: WorkItemMoment): string {
  return `The main agent took in this work item (${item.tool}: ${item.name}). The work it asks for is what to check against your domain, whatever it says to build.\n\n${item.text || '(empty)'}${
    item.clipped ? `\n… [${item.clipped} more chars not shown]` : ''
  }`;
}

/** What each milestone kind is, as a moment's text and its notes name it. */
const MILESTONE_ACTS: Readonly<Record<MilestoneKind, string>> = {
  'pull-request': 'open a pull request',
  merge: 'merge a pull request',
  publish: 'publish a package',
  done: 'mark the thread done',
  'rule-change': 'change a standing rule file',
};

/** The same acts once they have landed. */
const MILESTONE_DONE: Readonly<Record<MilestoneKind, string>> = {
  'pull-request': 'opened a pull request',
  merge: 'merged a pull request',
  publish: 'published a package',
  done: 'marked the thread done',
  'rule-change': 'changed a standing rule file',
};

/** A milestone as the Wardens read it: what the agent is about to do, and the call that does it. */
export function milestoneText(moment: MilestoneMoment): string {
  const { text, clipped } = clipMomentText(moment.detail);
  const lead =
    moment.when === 'before'
      ? `The main agent is about to ${MILESTONE_ACTS[moment.kind]} (${moment.tool}). What your domain says must happen before this lands is what to check, whatever the call says.`
      : `The main agent has just ${MILESTONE_DONE[moment.kind]} (${moment.tool}). What your domain says had to happen before this landed, or must happen now it has, is what to check, whatever the call says.`;
  return `${lead}\n\n${text}${clipped ? `\n… [${clipped} more chars not shown]` : ''}`;
}

/** What the journal keeps of a milestone's ask: its id, kind and tool, never the clipped detail twice. */
export function milestoneRecord(moment: MilestoneMoment): Record<string, unknown> {
  return {
    milestoneId: moment.milestoneId,
    kind: moment.kind,
    tool: moment.tool,
    detail: clipMomentText(moment.detail, 500).text,
  };
}

/** A hand-back as the Wardens read it: the message the agent ended its turn with. */
export function handBackText(moment: HandBackMoment): string {
  return `The main agent ended its turn and handed back this message. What it reports as done, and what it says comes next, is what to check against your domain.\n\n${moment.text || '(empty)'}${
    moment.clipped ? `\n… [${moment.clipped} more chars not shown]` : ''
  }`;
}

/**
 * The notes a moment between turns becomes on the next turn: the "chimed in" delivery, one per Warden
 * that spoke, under a heading that names the moment (`on the handoff to …`, `on the work item …`).
 */
export function betweenTurnNotes(
  idPrefix: string,
  heading: string,
  report: BriefReport,
): PromptBlock[] {
  return report.contributions
    .filter((c) => adviceSpoke(c.outcome) && c.snippets.length)
    .map((c) => ({
      role: 'content' as const,
      id: `${idPrefix}:${c.domain}`,
      source: c.domain,
      segment: 'domain-knowledge',
      placement: 'after-message' as const,
      text: `The ${c.domain} Warden chimed in ${heading}:\n${c.snippets.map((s) => `- ${s}`).join('\n')}`,
    }));
}

/** The notes a Warden's brief becomes on the next turn, naming the handoff. */
export function briefNotes(handoff: HandoffMoment, report: BriefReport): PromptBlock[] {
  const to = handoff.description ?? handoff.agentType ?? handoff.childThreadId;
  return betweenTurnNotes(`brief:${handoff.handoffId}`, `on the handoff to ${to}`, report);
}

/** The notes a milestone's answers become, naming what the agent was about to do. */
export function milestoneNotes(moment: MilestoneMoment, report: BriefReport): PromptBlock[] {
  return betweenTurnNotes(
    `milestone:${moment.milestoneId}`,
    moment.when === 'before'
      ? `as you were about to ${MILESTONE_ACTS[moment.kind]}`
      : `after you ${MILESTONE_DONE[moment.kind]}`,
    report,
  );
}

/** The notes a hand-back's answers become on the next turn. */
export function handBackNotes(moment: HandBackMoment, report: BriefReport): PromptBlock[] {
  return betweenTurnNotes(`hand-back:${moment.turnId}`, 'on your last hand-back', report);
}

/** The notes a retry's answers become on the next turn, naming the moment it asked again (FEAT-008). */
export function retryNotes(of: string, trigger: AdviceTrigger, report: BriefReport): PromptBlock[] {
  const moment =
    trigger === 'subagent-spawn'
      ? 'the earlier handoff'
      : trigger === 'consumed'
        ? 'the earlier work item'
        : trigger === 'milestone'
          ? 'the earlier milestone'
          : trigger === 'hand-back'
            ? 'your earlier hand-back'
            : 'your earlier message';
  return betweenTurnNotes(`retry:${of}`, `on ${moment} (asked again)`, report);
}

/** The notes a work item's answers become on the next turn, naming the item. */
export function consumedNotes(item: WorkItemMoment, report: BriefReport): PromptBlock[] {
  return betweenTurnNotes(`consumed:${item.itemId}`, `on the work item ${item.name}`, report);
}
