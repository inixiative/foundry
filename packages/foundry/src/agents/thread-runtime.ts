/**
 * @atlas
 * @kind service
 * @partOf feature:threads
 */
import {
  CHORUS_RECEPTION,
  CHORUS_RECEPTION_VERSION,
  ContextLayer,
  type ContextStack,
  callOutcomeLabel,
  computeHash,
  type DeliveryRecord,
  type EventStream,
  type InjectionArtifact,
  inlineSource,
  type MessageDecoration,
  newId,
  normalizeScope,
  type OwnershipScope,
  type PromptBlock,
  type Signal,
  SignalBus,
  type Thread,
  type ThreadMeta,
} from '@inixiative/foundry-core';
import {
  type ConversationMember,
  chorusDomainCountLimit,
} from '@inixiative/integrations/contracts';
import type { ChorusRemote } from '@inixiative/integrations/providers/chorus/chorusRemote';
import { CONVERSATION_FLOOR_LAYER, CONVERSATION_ROSTER_LAYER } from '../conversations/roster';
import type { ConversationPhase, ConversationWrapper } from '../conversations/types';
import type { FeedbackPhase } from '../feedback/types';
import { workerHostsFoundryTools } from '../models/registry';
import { scopeOfRole } from '../prompts/instruction-settings';
import type { SessionAdapter } from '../providers/session-adapter';
import { hasWorkContent, needsNameCheck, needsPlan } from '../tools/thread-record';
import {
  briefedText,
  CHORUS_AT_CALL_DEADLINE_MS,
  type HandoffCall,
  handoffMoment,
  subagentAddress,
} from '../turns/handoff-brief';
import { milestoneOf } from '../turns/milestones';
import { blueprintDiagramsInPlansAndLoops, type FoundryConfig } from '../viewer/config';
import { resolveThreadView } from '../viewer/config-resolve';
import {
  type ChorusRetry,
  degradedField,
  degradedGuards,
  degradedWardens,
  unansweredWithoutRequest,
} from './chorus-degraded';
import type { CheckInEvidence, UnansweredChorusCall } from './chorus-moment';
import {
  CHORUS_CHECK_IN_NOTE,
  CHORUS_RECEPTION_LAYER,
  FOUNDRY_TOOLS_LAYER,
  FOUNDRY_TOOLS_NOTE_VERSION,
  foundryToolsNote,
  NAME_ASK_NOTE,
  NAME_CHECK_NOTE,
  planAskNote,
  STANDING_LAYERS,
  SUBAGENT_CHECK_IN_NOTE,
} from './chorus-reception';
import {
  type BriefReport,
  betweenTurnNotes,
  briefNotes,
  consumedNotes,
  FlowOrchestrator,
  type FlowTimingConfig,
  type GuardReport,
  type HandBackMoment,
  type HandoffMoment,
  type HydrationResult,
  handBackNotes,
  handBackText,
  handoffText,
  type InjectionPlan,
  type MomentAnswers,
  milestoneNotes,
  milestoneRecord,
  milestoneText,
  retryNotes,
  type WorkItemMoment,
  workItemText,
} from './flow-orchestrator';
import { Librarian } from './librarian';
import { SCOPE_BRIEF_LAYER, scopeBrief } from './scope-roles';
import { SubagentCheckIns } from './subagent-check-ins';
import { activityTools, type ToolObservation, type TurnActivity } from './tool-activity';
import { renderCheckIn, TurnCheckIns } from './turn-check-ins';
import {
  type AdviceTrigger,
  GUARDED_TOOLS,
  type GuardMode,
  type TriggerPoint,
} from './warden-triggers';
import { type ConsumedMatcher, clipMomentText, consumedMatcher, workItemOf } from './work-items';

// ---------------------------------------------------------------------------
// Session identity
// ---------------------------------------------------------------------------

/**
 * Native session id for an auxiliary role of a thread. The central executor keeps the bare thread
 * id; auxiliaries never share it, so their compaction and history never touch the central session.
 */
export function auxiliarySessionId(threadId: string, role: string): string {
  return `${threadId}:aux:${role}`;
}

/**
 * Whether settings give a thread anything Foundry composes or decides: a layer on its stack or a
 * hosted chorus. Without either the thread is unwrapped: no thread-state reaches its executor
 * (viewer/config.ts, defaultAgents).
 */
function wrapsThread(hasChorus: boolean, stack: ContextStack): boolean {
  return hasChorus || stack.layers.some((layer) => !STANDING_LAYERS.has(layer.id));
}

/** The calls held for one turn's guard: as many as one `chorus.guard` carries; later calls of the turn are counted, not held. */
const MAX_TURN_ACTIVITY = chorusDomainCountLimit;
/** Observed subagent turns whose activity is held for their guard, at most. */
const MAX_SUBAGENT_TURNS = 64;

/** A `tool_observation` signal's content, as the executor's tool loop, the native projector or an observed subagent emit it. */
interface ToolSignalContent {
  tool?: string;
  input?: Record<string, unknown>;
  /** The native projector's bounded JSON of the input (`ToolCallObservation`). */
  inputSummary?: string;
  output?: string;
  outputSummary?: string;
  ok?: boolean;
  filesAffected?: string[];
  dispatchId?: string;
  callId?: string;
  agentId?: string;
  /** An observed subagent's call: its guard rows go on the subagent's node. */
  subagent?: { node: { id: string; meta: ThreadMeta }; turnId: string | null };
  /** A call of a turn the session started itself (a Claude wake): guarded with that turn when it ends. */
  nativeTurn?: { turnId: string };
}

/** One observed call as the guard reads it: the native projector's summaries count as input and output. */
function toObservation(content: ToolSignalContent & { tool: string }): ToolObservation {
  let input = content.input;
  if (!input && typeof content.inputSummary === 'string') {
    try {
      const parsed: unknown = JSON.parse(content.inputSummary);
      input =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { summary: content.inputSummary };
    } catch {
      input = { summary: content.inputSummary };
    }
  }
  const output = content.output ?? content.outputSummary;
  return {
    tool: content.tool,
    input: input ?? {},
    ...(output !== undefined ? { output } : {}),
    ...(content.filesAffected ? { filesAffected: content.filesAffected } : {}),
    ...(typeof content.callId === 'string' ? { callId: content.callId } : {}),
    ...(typeof content.ok === 'boolean' ? { ok: content.ok } : {}),
  };
}

/** How a guard moment correlates to the thread's own turns. */
type GuardCorrelation =
  | 'live-dispatch'
  | 'dispatch-not-live'
  | 'no-dispatch-id'
  | 'subagent-turn'
  | 'subagent-call'
  | 'native-turn'
  | 'native-turn-call'
  | 'retry';

/** Who a guard moment belongs to: the identity its journal rows carry. */
interface GuardMomentOwner {
  /** Unique per moment: the signal id of a single call, or a fresh id for a turn's activity. */
  readonly momentId: string;
  readonly dispatchId: string | null;
  readonly correlation: GuardCorrelation;
  readonly agentId?: string;
  /** The live dispatch whose trace annotations the outcome is recorded on, when it is still live. */
  readonly live?: LiveDispatch;
  /** An observed subagent's node: its rows go there, under its own turn. */
  readonly node?: { id: string; meta: ThreadMeta };
  /** A retry (FEAT-008): name only these Wardens, or ask a call again as it was sent; and name the row. */
  readonly domains?: readonly string[];
  readonly resend?: UnansweredChorusCall;
  readonly retryOf?: string;
}

interface LiveDispatch {
  checks?: TurnCheckIns;
  annotations: Record<string, unknown>;
  guards: unknown[];
  messageId: string | null;
  /** The turn's tool activity so far (`guard: per-turn`): guarded once when the turn's tool activity ends. */
  activity: ToolObservation[];
  /** Calls past MAX_TURN_ACTIVITY: counted, not held. */
  overflow: number;
}

// ---------------------------------------------------------------------------
// Signal sinks
// ---------------------------------------------------------------------------

/**
 * A persistence subscriber. The runtime calls it with the owning thread and
 * project of every signal, so a sink can record ownership instead of pooling
 * every thread's captures into one shared log. Plain SignalHandlers fit too.
 */
export type SignalSink = (signal: Signal, owner: OwnershipScope) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface ThreadRuntimeDeps {
  /** A turn of a project with a hosted chorus touches its host; the turn never waits for it. */
  activateChorus?: (projectId: string) => void;
  /**
   * The project's hosted Chorus, read live at every moment: undefined when the project has no chorus
   * (not enabled, or no hosted Chorus serves it), and then the thread has no Wardens.
   */
  chorusRemote?: (projectId: string) => ChorusRemote | undefined;
  /** Runtime config; agent kinds decide which dispatches get pre-message routing. */
  config: FoundryConfig;
  /** How long a call waits for the chorus (a handoff's brief, a milestone's advice) before it runs without it (`CHORUS_AT_CALL_DEADLINE_MS`). */
  chorusAtCallDeadlineMs?: number;
  /** Unified event feed for the viewer. Optional in tests. */
  eventStream?: EventStream;
  /** Pre-message warm deadline and contribution budget. Validated by the orchestrator. */
  flow?: FlowTimingConfig;
  /** Persistence subscribers (file memory, postgres, muninn) attached to every thread's bus with that thread as owner. */
  signalSinks?: SignalSink[];
  /** Native session adapters, one per worker: a thread's worker's lifecycle signals bind to the thread bus. */
  sessionAdapters?: ReadonlyMap<string, SessionAdapter>;
  /**
   * The conversation wrapper (docs/reference/CONVERSATIONS.md §4.1): a conversation thread is always
   * wrapped, and the member notes admitted since the owner last spoke ride the agent's next turn, whoever opened it.
   */
  conversations?: ConversationWrapper;
  /** The secret scratch pad's reminder for a turn whose message held an unmarked secret (FEAT-005), taken once. */
  secretNote?: (messageId: string) => string | undefined;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

/** Everything a thread owns beyond its stack and agents. Disposed as a unit. */
export interface ThreadRuntime {
  readonly thread: Thread;
  readonly librarian: Librarian;
  readonly flowOrchestrator: FlowOrchestrator;
  readonly disposed: boolean;
  readonly generation: string;
  /** The project's hosted Chorus, read live; undefined when the thread has no Wardens. */
  chorus(): ChorusRemote | undefined;
  /** Apply edited settings from the next turn (the scope brief, the session briefing). */
  reconfigure(config: FoundryConfig): void;
  /**
   * Ask again what a turn's journalled chorus rows did not hear (FEAT-008), one Retry's whole plan:
   * an unanswered call exactly as it was sent, or the degraded Wardens of an answered one, named, on
   * the same moment. An advice row's chimes ride with the next turn, a guard row's findings take the
   * guard's path. Each is journalled as a row with `retryOf`. Null when nothing was started: a Retry
   * of the turn is still running (the next plan is read from what it journals), or no hosted Chorus
   * serves the thread now (no call, so no row, and the notice stays open).
   */
  retryChorus(retries: readonly ChorusRetry[]): Promise<void> | null;
  /**
   * The subagent-spawn trigger before the subagent starts (Aron, 2026-11-02: every turn that would get
   * injection calls the Wardens, subagents included): the chorus briefs the handoff a tool call is
   * about to make, and the text the subagent will read comes back with the chimes appended, as a main
   * thread's message carries them. A spawned subagent is also told how to check in, whether or not a
   * Warden spoke. A brief past its deadline rides the parent's next turn. Undefined when there is
   * nothing to add: no chorus, a withdrawn call, or a message no Warden spoke on.
   */
  briefHandoff(call: HandoffCall): Promise<string | undefined>;
  /**
   * The milestone trigger before the call runs (Claude's pre-use): the chorus is asked what its domain
   * says must happen before the milestone a tool call is about to reach, and what was said comes back
   * as context to ride beside the call. Undefined when the call is no milestone, no Warden spoke, the
   * thread has no chorus, or the advice missed its deadline (it then rides the next turn).
   */
  adviseMilestone(call: HandoffCall): Promise<string | undefined>;
  /** A native subagent's allowed call, before it runs: noted, with its one check-in reminder when due. */
  noteSubagentCall(call: HandoffCall): string | undefined;
  /** The check-in of the subagent that made this tool call; undefined when no subagent did. */
  subagentCheckIn(
    toolUseId: string | undefined,
  ): ((question: string) => Promise<string | undefined>) | undefined;
  /** Only the active executor's own admission can pull or bind a steering handle. */
  checkIns(turnId: string, dispatchId?: string): TurnCheckIns | undefined;
  dispose(): void;
}

/**
 * One immutable phase record for the owned journal: the exact input supplied at a call boundary
 * (advice, guard-request) or a later outcome row that references it (guard-outcome). Turn and
 * dispatch identity come from the live dispatch when known; otherwise they are null and the record
 * says so. Recording an input is not evidence of native receipt.
 */
export interface PhaseRecordInput {
  /** The tree node the row belongs to when it is not this thread: an observed subagent's guards. */
  readonly node?: { readonly id: string; readonly meta: ThreadMeta };
  readonly id: string;
  readonly turnId: string | null;
  readonly dispatchId: string | null;
  readonly phase:
    | 'advice'
    | 'guard-request'
    | 'guard-outcome'
    | 'gate-request'
    | 'gate-outcome'
    | 'middleware-reduced'
    | 'handoff'
    | 'handoff-return'
    | 'chorus-dismiss'
    /** A queued turn whose message went into the running turn (`record.into`, CORE-001). */
    | 'steered'
    /** A queued turn kept across a planned restart (spin-down), run again on boot (`record.request`). */
    | 'restart-hold'
    /** The thread moved to another worker here (`record`: WorkerSwitchRecord, turns/journal-history.ts). */
    | 'worker-switch'
    /** One version of an artifact the agent made (`set_artifact`, tools/thread-record.ts). */
    | 'artifact'
    /** A durable local Git commit of a dirty worktree captured right before an owner turn or steer (`git/worktree-checkpoint.ts`). */
    | 'worktree-checkpoint'
    | FeedbackPhase
    | ConversationPhase;
  readonly record: Record<string, unknown>;
}
export type PhaseJournal = (runtime: ThreadRuntime, record: PhaseRecordInput) => void;
/** Outcome of one phase journal write: durable, absent (no journal configured) or failed (configured journal refused). */
export type PhaseJournalOutcome = 'durable' | 'absent' | 'failed';

const FLOW_MIDDLEWARE_ID = 'flow-pre-message';

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

/**
 * Attaches the per-thread runtime (Librarian, FlowOrchestrator, event bridges, persistence sinks,
 * native session bindings) to threads and tears it down again. One manager per process; one runtime
 * per live thread id. Attach is idempotent for the same Thread object and rejects a different object
 * with a live id. Dispose is idempotent and also runs when the thread itself is archived.
 */
export class ThreadRuntimeManager {
  private _deps: ThreadRuntimeDeps;
  private _runtimes = new Map<string, ThreadRuntimeImpl>();
  private _stacks = new Map<string, ContextStack>();
  private _sinks = new Set<SignalSink>();
  private _sinkUnsubs = new Map<SignalSink, Map<string, () => void>>();
  private _phaseJournal?: PhaseJournal;
  private _restoreRuntime?: (runtime: ThreadRuntime) => void;

  /**
   * Durable phase records (advice, guard request/outcome, handoffs) for current AND future runtimes,
   * and what each newly attached runtime rebuilds from them (`restore`).
   */
  setPhaseJournal(journal: PhaseJournal, restore?: (runtime: ThreadRuntime) => void): () => void {
    if (this._phaseJournal) throw Error('Phase journal already attached');
    this._phaseJournal = journal;
    this._restoreRuntime = restore;
    return () => {
      if (this._phaseJournal !== journal) return;
      this._phaseJournal = undefined;
      this._restoreRuntime = undefined;
    };
  }

  constructor(deps: ThreadRuntimeDeps) {
    this._deps = deps;
    for (const sink of deps.signalSinks ?? []) this._sinks.add(sink);
  }

  get runtimes(): ReadonlyMap<string, ThreadRuntime> {
    return this._runtimes;
  }

  /** Live stacks keyed by thread id. Updated on attach and dispose; handed to in-process jobs. */
  get stacks(): Map<string, ContextStack> {
    return this._stacks;
  }

  get(threadId: string): ThreadRuntime | undefined {
    return this._runtimes.get(threadId);
  }

  /** The native adapter a worker runs on, when this Foundry has one. */
  sessionAdapter(worker: string | undefined): SessionAdapter | undefined {
    return worker ? this._deps.sessionAdapters?.get(worker) : undefined;
  }

  has(threadId: string): boolean {
    return this._runtimes.has(threadId);
  }

  /**
   * Wire a thread. Returns the existing runtime for the same Thread object;
   * throws if a different Thread object already holds this id live.
   */
  attach(thread: Thread, configuration?: FoundryConfig): ThreadRuntime {
    if (thread.disposed) {
      throw new Error(
        `Thread "${thread.id}" is disposed; restore by creating a new thread, not by reattaching this object`,
      );
    }
    const existing = this._runtimes.get(thread.id);
    if (existing && !existing.disposed) {
      if (existing.thread !== thread) {
        throw new Error(`Thread id "${thread.id}" is already live for a different Thread object`);
      }
      return existing;
    }

    const config = structuredClone(
      configuration ?? resolveThreadView(this._deps.config, thread.meta).config,
    );
    const runtime: ThreadRuntimeImpl = new ThreadRuntimeImpl(
      thread,
      { ...this._deps, config },
      () => {
        if (this._runtimes.get(thread.id) === runtime) this._runtimes.delete(thread.id);
        if (this._stacks.get(thread.id) === thread.stack) this._stacks.delete(thread.id);
        for (const perThread of this._sinkUnsubs.values()) perThread.delete(thread.id);
      },
      (record) => {
        if (!this._phaseJournal) return 'absent';
        this._phaseJournal(runtime, record);
        return 'durable';
      },
    );
    this._runtimes.set(thread.id, runtime);
    this._stacks.set(thread.id, thread.stack);
    for (const sink of this._sinks) this._subscribeSink(sink, runtime);
    this._restoreRuntime?.(runtime);
    // Once registered, so a listener can read the thread (its project) through the manager.
    this._deps.eventStream?.push({
      kind: 'session',
      event: { type: 'thread:added', threadId: thread.id, timestamp: Date.now() },
    });
    return runtime;
  }
  /**
   * Subscribe a persistence sink to every current and future thread. Each
   * call receives the emitting thread as owner. The returned function
   * detaches it from every thread it ever reached.
   */
  addSignalSink(handler: SignalSink): () => void {
    this._sinks.add(handler);
    for (const runtime of this._runtimes.values()) this._subscribeSink(handler, runtime);
    return () => {
      this._sinks.delete(handler);
      const perThread = this._sinkUnsubs.get(handler);
      if (perThread) {
        for (const unsub of perThread.values()) unsub();
        this._sinkUnsubs.delete(handler);
      }
    };
  }

  /** Settings changed: future threads attach with `config`; live threads take it on their next turn. */
  reconfigure(config: FoundryConfig): void {
    this._deps = { ...this._deps, config };
    for (const runtime of this._runtimes.values())
      runtime.reconfigure(structuredClone(resolveThreadView(config, runtime.thread.meta).config));
  }

  dispose(threadId: string): boolean {
    const runtime = this._runtimes.get(threadId);
    if (!runtime) return false;
    runtime.dispose();
    return true;
  }

  disposeAll(): void {
    for (const runtime of [...this._runtimes.values()]) runtime.dispose();
  }

  private _subscribeSink(handler: SignalSink, runtime: ThreadRuntimeImpl): void {
    let perThread = this._sinkUnsubs.get(handler);
    if (!perThread) {
      perThread = new Map();
      this._sinkUnsubs.set(handler, perThread);
    }
    if (perThread.has(runtime.thread.id)) return;
    perThread.set(runtime.thread.id, runtime.addSink(handler));
  }
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

class ThreadRuntimeImpl implements ThreadRuntime {
  readonly generation = newId('runtime');
  readonly thread: Thread;
  readonly librarian: Librarian;
  readonly flowOrchestrator: FlowOrchestrator;

  private _unsubs: Array<() => void> = [];
  private _disposed = false;
  /** The project's hosted Chorus, read live: whether this thread has Wardens, and where they run. */
  private readonly _chorus: () => ChorusRemote | undefined;
  private _eventStream: EventStream | undefined;
  private _onDisposed: () => void;
  /** Live dispatches by id, with the trace annotations that guard outcomes are recorded on. */
  private _liveDispatches = new Map<string, LiveDispatch>();
  /** An observed subagent turn's tool activity (`<node>:<turn>`), guarded once when its turn ends. */
  private _subagentActivity = new Map<
    string,
    {
      node: { id: string; meta: ThreadMeta };
      turnId: string | null;
      observations: ToolObservation[];
      overflow: number;
    }
  >();
  /** A turn the session started itself: its tool activity by turn id, guarded once when it ends. */
  private _nativeTurnActivity = new Map<
    string,
    { observations: ToolObservation[]; overflow: number }
  >();
  /** How often the guard fires (settings `guard`, default `per-turn`). */
  private readonly _guardMode: GuardMode;
  /** Handoff calls briefed before their subagent started: their `task_started` is not briefed again. */
  private readonly _briefedCalls = new Set<string>();
  private readonly _subagentCheckIns = new SubagentCheckIns();
  /** Milestone calls already advised at the call (pre-use): their observation is not asked again. */
  private readonly _advisedMilestones = new Set<string>();
  /**
   * This thread's own subagents as a SendMessage addresses them (native task id, or the name its Agent
   * call gave it). A SendMessage to anyone else (another session, a teammate) is not a subagent's turn:
   * that thread's own chorus advises it there.
   */
  private readonly _subagents = new Map<string, { id: string; meta: ThreadMeta } | undefined>();
  /** Subagents a SendMessage resumed, briefed at the call: their resumed task_started is skipped once. */
  private readonly _briefedResumes = new Set<string>();
  /** Whether the thread holds the reception charter now: it has a chorus and the setting keeps it. */
  private readonly _receptionOn: () => boolean;
  private readonly _vocabulary: () => string | undefined;
  private readonly _atCallDeadlineMs: number;
  /** The project's `consumed` trigger, when it is on (`chorus.consumed`). */
  private readonly _consumed: ConsumedMatcher | undefined;
  /** Work items already asked about in this thread, by id and content hash: asked once each. */
  private readonly _consumedItems = new Set<string>();
  private readonly _log: (line: string) => void;
  private readonly _warn: (line: string) => void;
  /** The settings a scope brief reads, kept current by `reconfigure`. */
  private _scopeConfig: FoundryConfig;
  /** Settings changed since the scope brief was last read. */
  private _scopeEdited = false;

  constructor(
    thread: Thread,
    deps: ThreadRuntimeDeps,
    onDisposed: () => void,
    /** "durable" when journalled, "absent" when no phase journal is configured; throws when a configured journal refuses. */
    private readonly _journalPhase: (record: PhaseRecordInput) => 'durable' | 'absent' = () =>
      'absent',
  ) {
    const log = deps.log ?? ((line) => console.log(line));
    const warn = deps.warn ?? ((line) => console.warn(line));
    this._log = log;
    this._warn = warn;
    this._scopeConfig = deps.config;
    this._guardMode = deps.config.guard ?? 'per-turn';
    this._atCallDeadlineMs = deps.chorusAtCallDeadlineMs ?? CHORUS_AT_CALL_DEADLINE_MS;
    const projectId = thread.meta.projectId as string | undefined;
    this._chorus = () => (projectId ? deps.chorusRemote?.(projectId) : undefined);
    const currentChorus = () =>
      projectId ? this._scopeConfig.projects?.[projectId]?.chorus : undefined;
    this._consumed = consumedMatcher(currentChorus()?.consumed);
    const { stack, signals } = thread;
    this.thread = thread;
    this._eventStream = deps.eventStream;
    this._onDisposed = onDisposed;

    // The shared factual thread record the Librarian reads: a transient projection of the thread's
    // bus, with no second history.
    const factualSignals = new SignalBus(0);
    this.librarian = new Librarian({
      signals: factualSignals,
      stack,
      delivered: wrapsThread(this.hasChorus(), stack),
    });
    this._unsubs.push(signals.onAny((signal) => factualSignals.emit(signal)));
    this._unsubs.push(() => factualSignals.clearHistory());

    // A thread with a chorus holds the reception charter once, as a standing layer: how the main
    // thread reads a pointer (`chorus.reception: false` leaves it out). Fixed text, so its inline
    // source re-warms it unchanged. Whether the chorus serves is read live, so a chorus granted
    // after the thread started adds it on the next turn; once added the layer stays.
    this._receptionOn = () => this.hasChorus() && currentChorus()?.reception !== false;
    this._vocabulary = () => currentChorus()?.vocabulary;
    const holdReception = () => {
      if (!this._receptionOn() || stack.getLayer(CHORUS_RECEPTION_LAYER)) return;
      const reception = new ContextLayer({
        id: CHORUS_RECEPTION_LAYER,
        owner: { threadId: thread.id, projectId },
        sources: [inlineSource(CHORUS_RECEPTION_VERSION, CHORUS_RECEPTION)],
      });
      reception.set(CHORUS_RECEPTION, 'foundry');
      stack.addLayer(reception);
    };
    holdReception();

    // Every thread holds the session briefing once, as a standing layer: how to work in Foundry and
    // when to call its tools (Aron, 2026-11-02: "Foundry should be on new sessions"). An unwrapped
    // thread (a fresh install) holds it too; it stays unwrapped otherwise: no decision calls, no other context.
    // A thread on a worker that cannot hold the tools (Muse Code) is never told about them.
    const readFoundryTools = () => {
      const chorus = this.hasChorus();
      const vocabulary = chorus ? this._vocabulary() : undefined;
      return (
        foundryToolsNote(blueprintDiagramsInPlansAndLoops(this._scopeConfig, projectId)) +
        (chorus ? CHORUS_CHECK_IN_NOTE : '') +
        (vocabulary?.trim() ? `\n\n## Project vocabulary\n${vocabulary.trim()}` : '')
      );
    };

    let toolsLayer: ContextLayer | undefined;
    if (workerHostsFoundryTools(thread.meta.worker)) {
      stack.removeLayer(FOUNDRY_TOOLS_LAYER);
      const initialToolsText = readFoundryTools();
      toolsLayer = new ContextLayer({
        id: FOUNDRY_TOOLS_LAYER,
        owner: { threadId: thread.id, projectId: thread.meta.projectId as string | undefined },
        sources: [
          {
            id: FOUNDRY_TOOLS_NOTE_VERSION,
            load: async () => readFoundryTools(),
            changed: () => toolsLayer?.content !== readFoundryTools(),
          },
        ],
      });
      toolsLayer.set(initialToolsText, 'foundry');
      stack.addLayer(toolsLayer);
    }
    const refreshFoundryTools = async () => {
      if (!toolsLayer) return;
      toolsLayer.checkStaleness();
      if (!toolsLayer.isWarm) await toolsLayer.warm();
    };

    // A thread in one of Foundry's own scopes (Forge Master, Feedback: its role) holds that scope's
    // brief the same way. The forge brief carries the configuration and the native CLIs, so it is
    // re-read when settings change (`reconfigure`) and sent again only when its text changed. A
    // rebuilt runtime (a worker switch, a resume) replaces the stack's old brief, never keeps it. The
    // Feedback brief names the inbox tools, so a worker that cannot hold them never gets it.
    const scope = scopeOfRole(thread.meta.role);
    stack.removeLayer(SCOPE_BRIEF_LAYER);
    let scopeLayer: ContextLayer | undefined;
    if (scope && (scope === 'forge' || workerHostsFoundryTools(thread.meta.worker))) {
      // A CLI lookup that fails leaves the CLIs out of the brief, never the turn.
      const nativeClis = async () =>
        (await import('../readiness'))
          .inspectNativeClis(this._scopeConfig)
          .then((found) => found.nativeClis)
          .catch(() => undefined);
      const read = async () =>
        scopeBrief(scope, this._scopeConfig, scope === 'forge' ? await nativeClis() : undefined);
      scopeLayer = new ContextLayer({
        id: SCOPE_BRIEF_LAYER,
        owner: { threadId: thread.id },
        sources: [
          {
            id: SCOPE_BRIEF_LAYER,
            load: read,
            changed: () => {
              const edited = this._scopeEdited;
              this._scopeEdited = false;
              return edited;
            },
          },
        ],
      });
      stack.addLayer(scopeLayer);
    }
    const refreshScope = async () => {
      if (!scopeLayer) return;
      scopeLayer.checkStaleness();
      if (!scopeLayer.isWarm) await scopeLayer.warm();
    };

    // A conversation thread holds its roster the same way: a standing layer, read through the
    // wrapper (who is in, what each member may do, in plain words, the floor). Its source reports a change
    // when the roster moves (a join, a leave, a revision, the conch), so the next turn re-warms it
    // and delivery sends it as the replacing version; an unchanged roster is not sent again.
    const conversations = deps.conversations;
    let rosterLayer: ContextLayer | undefined;
    let floorLayer: ContextLayer | undefined;
    const refreshRoster = async () => {
      if (!conversations) return;
      if (!rosterLayer) {
        if (conversations.roster(thread.id) === undefined) return;
        let loaded: string | undefined;
        rosterLayer = new ContextLayer({
          id: CONVERSATION_ROSTER_LAYER,
          owner: { threadId: thread.id, projectId: thread.meta.projectId as string | undefined },
          sources: [
            {
              id: CONVERSATION_ROSTER_LAYER,
              load: async () => {
                loaded = conversations.roster(thread.id, true) ?? '';
                return loaded;
              },
              changed: () => (conversations.roster(thread.id, true) ?? '') !== loaded,
            },
          ],
        });
        stack.addLayer(rosterLayer);
        // The floor moves with nearly every exchange: it rides each turn, never the standing context.
        floorLayer = new ContextLayer({
          id: CONVERSATION_FLOOR_LAYER,
          owner: { threadId: thread.id, projectId: thread.meta.projectId as string | undefined },
          perTurn: true,
        });
        stack.addLayer(floorLayer);
      }
      rosterLayer.checkStaleness();
      if (!rosterLayer.isWarm) await rosterLayer.warm();
      const floor = conversations.floorNow(thread.id) ?? '';
      if (floorLayer && floorLayer.content !== floor) floorLayer.set(floor, 'foundry');
    };

    this.flowOrchestrator = new FlowOrchestrator({
      librarian: this.librarian,
      stack,
      signals,
      ...deps.flow,
      chorus: this._chorus,
    });

    // Pre-message decoration: the chorus is asked on the frozen input; the sealed plan and composed
    // decoration reach the executor through dispatch annotations. The delivery ledger is committed
    // only after the executor demonstrably received the turn.
    const flow = this.flowOrchestrator;
    // When this thread was last asked to check its name: the ask is once per window, not every turn.
    let nameCheckedAt = 0;
    // On-demand layers named by a steered advice plan that arrived after its turn started; join the next dispatch.
    const pendingRequestedLayers = new Set<string>();
    const prepareLocal = async (
      message: string,
      identity: { messageId: string; threadId: string; projectId?: string } | undefined,
    ) => {
      // A turn of a project with a chorus touches its host; the turn never waits for it.
      if (projectId && this.hasChorus()) deps.activateChorus?.(projectId);

      // Member posts delivered as notes ride the agent's turn, labelled, after the fresh advice.
      const memberNotes = deps.conversations?.deliverNotes(thread.id, identity?.messageId) ?? [];
      if (memberNotes.length) flow.queueNotes(memberNotes);
      // New work on a thread with no plan: ask for one on this turn (the session briefing's item 2).
      if (needsPlan(thread.meta) && hasWorkContent(message))
        flow.queueNotes([
          {
            role: 'content',
            id: `plan-ask:${identity?.messageId ?? Date.now()}`,
            source: 'foundry',
            placement: 'after-message',
            text: planAskNote(
              blueprintDiagramsInPlansAndLoops(
                this._scopeConfig,
                thread.meta.projectId as string | undefined,
              ),
            ),
          },
        ]);
      // A name the agent did not give, or the agent's own 30 minutes on: ask it to name the thread on
      // this turn, never a turn of its own; only a worker holding Foundry's tools has rename_thread.
      if (
        workerHostsFoundryTools(thread.meta.worker) &&
        needsNameCheck(thread.meta, nameCheckedAt)
      ) {
        nameCheckedAt = Date.now();
        flow.queueNotes([
          {
            role: 'content',
            id: `name-check:${identity?.messageId ?? nameCheckedAt}`,
            source: 'foundry',
            placement: 'after-message',
            text: thread.meta.foundryName?.by === 'agent' ? NAME_CHECK_NOTE : NAME_ASK_NOTE,
          },
        ]);
      }
      // A secret the person sent without $$: the agent tells them, once, how to mark it next time.
      const secretNote = identity?.messageId ? deps.secretNote?.(identity.messageId) : undefined;
      if (secretNote)
        flow.queueNotes([
          {
            role: 'content',
            id: `secret-note:${identity?.messageId}`,
            source: 'foundry',
            placement: 'after-message',
            text: secretNote,
          },
        ]);
      await refreshRoster();
    };
    const startAdvice = async (
      message: string,
      identity: { messageId: string; threadId: string; projectId?: string } | undefined,
    ) => {
      let plan: InjectionPlan | undefined, failure: Error | undefined;
      try {
        plan = await flow.preMessage(message, identity);
      } catch (error) {
        failure = error as Error;
      }
      return { plan, failure };
    };
    const identityOf = (ctx: { messageId?: string; threadId?: string; projectId?: string }) =>
      ctx.messageId && ctx.threadId
        ? { messageId: ctx.messageId, threadId: ctx.threadId, projectId: ctx.projectId }
        : undefined;
    thread.middleware.use(FLOW_MIDDLEWARE_ID, async (ctx, next) => {
      const agentCfg = deps.config.agents[ctx.agentId];
      if (typeof ctx.payload !== 'string') return next();
      if (agentCfg?.kind !== 'executor') return next();

      // This dispatch is live from here until it returns: only a live
      // dispatch can receive tool evidence, so an arbitrary or stale id
      // never opens a bucket.
      const liveId = ctx.dispatchId;
      if (liveId)
        this._liveDispatches.set(liveId, {
          annotations: ctx.annotations as Record<string, unknown>,
          guards: [],
          messageId: ctx.messageId ?? null,
          activity: [],
          overflow: 0,
        });
      try {
        holdReception();
        await refreshFoundryTools();
        await refreshScope();
        // Nothing wraps an unwrapped thread (no layers or Wardens): the message reaches
        // the session as typed, with no plan and no thread-state; it holds only
        // Foundry's standing briefing. Settings that add a layer wrap it from the next turn.
        // A conversation thread is always wrapped, so a member's note reaches the session.
        const wrapped =
          this.hasChorus() ||
          stack.layers.some(
            (layer) => layer !== this.librarian.layer && !STANDING_LAYERS.has(layer.id),
          ) ||
          !!deps.conversations?.wraps(thread.id);
        this.librarian.setDelivered(wrapped);
        // Unwrapped, nothing prepares the turn, so the secret reminder rides the message itself, laid
        // out as a wrapped turn's notes are; wrapped, the preparation queued it.
        if (!wrapped && ctx.messageId) {
          const secretNote = deps.secretNote?.(ctx.messageId);
          if (secretNote) {
            const decoration: MessageDecoration = {
              input: { hash: computeHash(ctx.payload), capturedAt: Date.now() },
              blocks: [
                {
                  role: 'content',
                  id: `secret-note:${ctx.messageId}`,
                  source: 'foundry',
                  placement: 'after-message',
                  text: secretNote,
                },
              ],
              participants: [],
              omissions: [],
              conflicts: [],
            };
            ctx.annotations.decoration = decoration;
          }
        }
        const sealAdvice = (
          plan: InjectionPlan,
          warmShortfalls: readonly { id: string; outcome: string; reason: string }[],
          opts: {
            turnId: string | null;
            dispatchId: string | null;
            steered?: boolean;
            omittedLayers?: readonly string[];
          },
        ) => {
          const adviceJournal = this._journalAdvice({
            trigger: 'user-message',
            turnId: opts.turnId,
            dispatchId: opts.dispatchId,
            answers: plan,
            record: {
              inputHash: plan.input.hash,
              sealedAt: plan.sealedAt,
              ...(warmShortfalls.length ? { warm: { layers: warmShortfalls } } : {}),
              // The message the chorus was asked on, so what it did not hear can be asked again (FEAT-008).
              moment: plan.input.message,
              ...(opts.steered ? { steered: true } : {}),
              ...(opts.omittedLayers?.length ? { omittedLayers: opts.omittedLayers } : {}),
            },
          });
          const decided = plan.contributions
            .map((c) => `${c.domain}:${callOutcomeLabel(c.outcome)}`)
            .join(', ');
          log(
            `  [flow:${thread.id}] ${opts.steered ? 'steered advice' : 'decorated'}: ${decided || 'no domains'}${plan.unanswered.length ? ` (${plan.unanswered.length} call(s) not heard)` : ''} → ${plan.layers.length} layers, ${plan.snippets.length} snippets (${plan.elapsed}ms)`,
          );
          return adviceJournal;
        };

        let prepared: HydrationResult | undefined;
        let initialBlocks: readonly PromptBlock[] = [];
        let deferredAdvice: Promise<{ plan?: InjectionPlan; failure?: Error }> | undefined;
        if (wrapped) {
          const identity = identityOf(ctx);
          await prepareLocal(ctx.payload, identity);
          const advicePromise = startAdvice(ctx.payload, identity);
          const waitInline = currentChorus()?.delivery === 'wait' || !this.hasChorus();
          let settledInline: { plan?: InjectionPlan; failure?: Error } | 'late';
          if (waitInline) {
            settledInline = await advicePromise;
          } else if (flow.inlineAdviceWaitMs === 0) {
            settledInline = 'late';
          } else {
            let raceTimer: ReturnType<typeof setTimeout> | undefined;
            settledInline = await Promise.race([
              advicePromise,
              new Promise<'late'>((resolve) => {
                raceTimer = setTimeout(() => resolve('late'), flow.inlineAdviceWaitMs);
                raceTimer.unref();
              }),
            ]).finally(() => {
              if (raceTimer) clearTimeout(raceTimer);
            });
          }

          const carriedLayers = [...pendingRequestedLayers];
          pendingRequestedLayers.clear();
          for (const id of carriedLayers) ctx.requestLayer?.(id);

          if (settledInline === 'late') {
            deferredAdvice = advicePromise;
            // Focus and warm message-scoped sources (memory, archive recall) and any carried layers BEFORE
            // execution starts so selection ownership matches this turn and background advice never mutates the stack.
            await flow.prepareFocus(ctx.payload, identity, carriedLayers);
            const localDecoration = flow.takeLocalDecoration(ctx.payload, identity);
            if (localDecoration) {
              ctx.annotations.decoration = localDecoration;
              initialBlocks = localDecoration.blocks;
            }
          } else {
            try {
              const { plan: preparedPlan, failure } = settledInline;
              if (failure || !preparedPlan) throw failure ?? Error('pre-message produced no plan');
              const plan = preparedPlan;
              prepared = await flow.hydrateDelta(plan);
              if (carriedLayers.length)
                await flow.prepareFocus(ctx.payload, identity, carriedLayers);
              // The plan's layers are what the Wardens asked for: on-demand ones join this assembly.
              for (const id of plan.layers) ctx.requestLayer?.(id);
              ctx.annotations.injectionPlan = plan;
              ctx.annotations.decoration = prepared.decoration;
              initialBlocks = prepared.decoration.blocks;
              // Durable at seal, before the central call: the chorus's answers, and every call that
              // brought none, survive a failed or interrupted central turn. Journal failure is explicit.
              const adviceJournal = sealAdvice(plan, prepared.warmShortfalls, {
                turnId: ctx.messageId ?? null,
                dispatchId: ctx.dispatchId ?? null,
              });
              ctx.annotations.phaseJournal = { advice: adviceJournal };
            } catch (err) {
              warn(`  [flow:${thread.id}] pre-message failed: ${(err as Error).message}`);
            }
          }
        }

        // Whatever went stale since the last turn (an edited CLAUDE.md, MEMORY.md or role file, a
        // passed staleness window) re-warms before assembly, whether or not pre-message succeeded,
        // so the change reaches the session as a delta this turn.
        await flow.refreshStale();

        // The delivery ledger: what this thread's native session holds, so a session provider sends
        // only standing context the session lacks (Executor → SessionDelivery.held).
        ctx.annotations.heldLayers = Object.fromEntries(
          this.librarian.state.injectedLayers.map((record) => [record.id, record.hash]),
        );
        const ledgerEpoch = this.librarian.ledgerEpoch;
        const active = liveId ? this._liveDispatches.get(liveId) : undefined;
        if (liveId && active && this.hasChorus()) {
          active.checks = new TurnCheckIns({
            thread,
            turnId: active.messageId,
            dispatchId: liveId,
            ask: ctx.payload,
            settings: currentChorus(),
            librarian: this.librarian,
            initial: initialBlocks,
            pending: () => flow.pendingNotes,
            defer: (notes) => flow.queueNotes(notes),
            warn,
            request: (moment, evidence) => this._checkIn(moment, evidence),
          });
        }
        if (deferredAdvice) {
          const checks = active?.checks;
          const turnId = ctx.messageId ?? null;
          const dispatchId = ctx.dispatchId ?? null;
          void deferredAdvice
            .then(({ plan, failure }) => {
              if (this._disposed) return;
              if (failure || !plan) {
                warn(
                  `  [flow:${thread.id}] steered pre-message failed: ${(failure ?? Error('pre-message produced no plan')).message}`,
                );
                return;
              }
              const lateDecoration = flow.composeLateDecoration(plan);
              for (const id of plan.layers) pendingRequestedLayers.add(id);
              const adviceJournal = sealAdvice(plan, [], {
                turnId,
                dispatchId,
                steered: true,
                ...(plan.layers.length ? { omittedLayers: plan.layers } : {}),
              });
              ctx.annotations.phaseJournal = { advice: adviceJournal };
              if (lateDecoration.blocks.length) {
                if (checks) checks.deliverArrival(lateDecoration.blocks);
                else flow.queueNotes(lateDecoration.blocks);
              }
            })
            .catch((err: unknown) => {
              warn(`  [flow:${thread.id}] steered pre-message failed: ${(err as Error).message}`);
            });
        }
        const result = await next();
        active?.checks?.close();
        // The turn's tool activity has ended: the guard, once, over everything the turn did, in order.
        // Not awaited: Wardens comment, they never hold the hand-back (the pending entry is on the
        // dispatch's guards before the turn's meta is read below; the outcome reconciles it later).
        const landed = liveId ? this._liveDispatches.get(liveId) : undefined;
        const didWork = Boolean(landed && (landed.activity.length || landed.overflow));
        if (landed?.activity.length)
          void this._guardActivity(
            { turnId: landed.messageId, observations: landed.activity.splice(0) },
            {
              momentId: newId('guard'),
              dispatchId: liveId!,
              correlation: 'live-dispatch',
              agentId: ctx.agentId,
              live: landed,
            },
            landed.overflow,
          );
        // A turn that did work handed back: the chorus is asked over its message, never holding the
        // hand-back. A turn that only talked is not asked; its milestones were asked at the call.
        const handedBack = landed?.messageId ?? ctx.messageId;
        if (didWork && handedBack && wrapped) void this._handBack(handedBack, result.output);
        // Historical phase record carried on the turn's own result meta (the journalled agent message):
        // the guard entries recorded on this live dispatch under their observation identities. Entries still pending here stay pending in the
        // record unless they report before the journal serializes; none becomes an all-clear.
        const phases = () => {
          return {
            guards: liveId ? (this._liveDispatches.get(liveId)?.guards ?? []) : [],
            ...(ctx.annotations.phaseJournal ? { journal: ctx.annotations.phaseJournal } : {}),
          };
        };

        // Delivery evidence: the executor recorded its provider input and the
        // dispatch completed. Anything less (no artifact, thrown before send)
        // leaves the ledger untouched. The ledger records what was delivered.
        const artifact = result.meta?.injection as InjectionArtifact | undefined;
        const plan = ctx.annotations.injectionPlan as InjectionPlan | undefined;
        // A session provider reports what it delivered: a session that started holds its base
        // context and nothing from an earlier session; otherwise it now also holds what was sent.
        const session = artifact?.providerMessages ? artifact.sessionDelivery : undefined;
        const commitSession = async () => {
          if (!session) return undefined;
          // Compacted while the turn ran: what rode in its message may be summarized away. Only the
          // system prompt (base) is still held for certain.
          const compacted = this.librarian.ledgerEpoch !== ledgerEpoch;
          // A relaunch that resumed the ledger's own conversation keeps it (a Codex base is empty).
          if (session.session === 'started' && !session.ledgerKept)
            this.librarian.clearInjectionLedger(liveId);
          // One record per part: what was sent this turn supersedes the same part in the base.
          const parts = new Map(
            [
              ...(session.session === 'started' ? session.base : []),
              ...(compacted ? [] : session.sent),
            ].map((part) => [part.id, part] as const),
          );
          if (!compacted && artifact?.decoration)
            this.librarian.rememberChimes(artifact.decoration.blocks, liveId);
          return flow.commitDelivery({ layers: [...parts.values()] });
        };
        if (prepared && plan && artifact?.providerMessages && artifact.layers) {
          // What was delivered, per included layer, by the layer's own version mark at assembly. Foundry
          // assesses no cache (the hosted Chorus does), so nothing was assessed here and nothing drifts.
          const layers = artifact.layers
            .filter((l) => l.included)
            .map((l) => {
              const mark = l.version && l.version.hash === l.hash ? l.version : undefined;
              return {
                id: l.id,
                threadId: l.threadId,
                projectId: l.projectId,
                deliveredHash: l.hash,
                ...(mark ? { deliveredRevision: mark.revision } : {}),
                drift: false,
              };
            });
          const committed =
            (await commitSession()) ??
            // A stateless provider received every assembled part; the ledger keys parts by their own hash.
            (layers.length > 0
              ? await flow.commitDelivery({
                  layers: (artifact.standingParts ?? []).filter((part) =>
                    layers.some((l) => l.id === part.id),
                  ),
                })
              : []);
          const delivery: DeliveryRecord = {
            layers,
            committed,
            ...(session ? { session } : {}),
          };
          return { ...result, meta: { ...(result.meta ?? {}), delivery, phases: phases() } };
        }
        return {
          ...result,
          meta: {
            ...(result.meta ?? {}),
            delivery: {
              layers: [],
              committed: (await commitSession()) ?? [],
              ...(session ? { session } : {}),
            },
            phases: phases(),
          },
        };
      } finally {
        if (liveId) {
          this._liveDispatches.get(liveId)?.checks?.close();
          this._liveDispatches.delete(liveId);
        }
      }
    });

    // Post-action: the guard. One moment per turn over the turn's tool activity in call order
    // (`guard: "per-turn"`, the default), asked when the turn's tool activity ends (the flow middleware
    // above); or one moment per tool call (`guard: "per-call"`). An observed subagent's own turn is
    // guarded the same way, on its node, when its turn ends. Reads and other calls the guard's
    // triggers do not name (`GUARDED_TOOLS`) never enter a turn's moment.
    this._unsubs.push(
      signals.onAny(async (signal) => {
        if (signal.kind !== 'tool_observation') return;
        if (signal.source === 'flow-orchestrator') return;
        const content = signal.content as ToolSignalContent | undefined;
        if (!content?.tool) return;
        const observation = toObservation(content as ToolSignalContent & { tool: string });
        const dispatchId = typeof content.dispatchId === 'string' ? content.dispatchId : null;
        const live = dispatchId ? this._liveDispatches.get(dispatchId) : undefined;
        const agentId = typeof content.agentId === 'string' ? content.agentId : undefined;
        const node = content.subagent?.node;
        if (!node && !content.nativeTurn) live?.checks?.observe(observation);
        if (!GUARDED_TOOLS.has(content.tool)) return;
        if (this._guardMode === 'per-call') {
          // Correlation is the live dispatch's own turn id or nothing; never the latest turn or the tool
          // name. A subagent's call belongs to the subagent's own turn.
          await this._guardActivity(
            {
              turnId: content.subagent
                ? content.subagent.turnId
                : content.nativeTurn
                  ? content.nativeTurn.turnId
                  : (live?.messageId ?? null),
              observations: [observation],
            },
            {
              momentId: signal.id,
              dispatchId,
              correlation: content.subagent
                ? 'subagent-call'
                : content.nativeTurn
                  ? 'native-turn-call'
                  : live
                    ? 'live-dispatch'
                    : dispatchId
                      ? 'dispatch-not-live'
                      : 'no-dispatch-id',
              ...(agentId ? { agentId } : {}),
              ...(live ? { live } : {}),
              ...(node ? { node } : {}),
            },
          );
          return;
        }
        if (content.subagent) {
          const key = `${content.subagent.node.id}:${content.subagent.turnId ?? 'none'}`;
          let held = this._subagentActivity.get(key);
          if (!held) {
            if (this._subagentActivity.size >= MAX_SUBAGENT_TURNS) {
              const oldest = this._subagentActivity.keys().next().value;
              if (oldest !== undefined) this._subagentActivity.delete(oldest);
            }
            held = {
              node: content.subagent.node,
              turnId: content.subagent.turnId,
              observations: [],
              overflow: 0,
            };
            this._subagentActivity.set(key, held);
          }
          if (held.observations.length < MAX_TURN_ACTIVITY) held.observations.push(observation);
          else held.overflow++;
          return;
        }
        if (content.nativeTurn) {
          const key = content.nativeTurn.turnId;
          let held = this._nativeTurnActivity.get(key);
          if (!held) {
            if (this._nativeTurnActivity.size >= MAX_SUBAGENT_TURNS) {
              const oldest = this._nativeTurnActivity.keys().next().value;
              if (oldest !== undefined) this._nativeTurnActivity.delete(oldest);
            }
            held = { observations: [], overflow: 0 };
            this._nativeTurnActivity.set(key, held);
          }
          if (held.observations.length < MAX_TURN_ACTIVITY) held.observations.push(observation);
          else held.overflow++;
          return;
        }
        if (live) {
          if (live.activity.length < MAX_TURN_ACTIVITY) live.activity.push(observation);
          else live.overflow++;
          return;
        }
        // No live dispatch to hold it for: guarded now as its own moment, visibly uncorrelated.
        await this._guardActivity(
          { turnId: null, observations: [observation] },
          {
            momentId: signal.id,
            dispatchId,
            correlation: dispatchId ? 'dispatch-not-live' : 'no-dispatch-id',
            ...(agentId ? { agentId } : {}),
          },
        );
      }),
    );
    // An observed subagent's turn ended: its held activity is guarded once, on its node.
    this._unsubs.push(
      signals.on('subagent_turn', async (signal) => {
        const content = signal.content as
          | { node?: { id: string; meta: ThreadMeta }; turnId?: string | null }
          | undefined;
        if (!content?.node) return;
        const key = `${content.node.id}:${content.turnId ?? 'none'}`;
        const held = this._subagentActivity.get(key);
        this._subagentActivity.delete(key);
        if (!held?.observations.length) return;
        await this._guardActivity(
          { turnId: held.turnId, observations: held.observations },
          {
            momentId: signal.id,
            dispatchId: null,
            correlation: 'subagent-turn',
            agentId: 'subagent',
            node: held.node,
          },
          held.overflow,
        );
      }),
    );
    // A turn the session started itself ended (a Claude wake on a background task finishing): its
    // held activity is guarded once, and a wake that did work is handed back, as Foundry's own turns are.
    this._unsubs.push(
      signals.on('native_turn', async (signal) => {
        const content = signal.content as
          | { turnId?: string; text?: unknown; outcome?: string }
          | undefined;
        if (!content?.turnId) return;
        const held = this._nativeTurnActivity.get(content.turnId);
        this._nativeTurnActivity.delete(content.turnId);
        if (!held) return;
        if (held.observations.length)
          void this._guardActivity(
            { turnId: content.turnId, observations: held.observations },
            {
              momentId: signal.id,
              dispatchId: null,
              correlation: 'native-turn',
              agentId: 'native-turn',
            },
            held.overflow,
          );
        // Only a finished turn hands back; a stopped or failed one said nothing to weigh in on.
        if (content.outcome === 'completed') await this._handBack(content.turnId, content.text);
      }),
    );
    // The agent handed a task to a subagent: the chorus briefs the handoff (the subagent-spawn trigger).
    this._unsubs.push(
      signals.on('subagent_spawn', async (signal) => {
        const content = signal.content as
          | (HandoffMoment & {
              parent?: { id: string; meta: ThreadMeta };
              parentTurnId?: string | null;
              toolCallId?: string;
              nativeTaskId?: string;
            })
          | undefined;
        if (!content?.handoffId || !content.childThreadId) return;
        // The child's own node, so a call it makes later is journalled there.
        if (content.nativeTaskId)
          this._rememberSubagent(content.nativeTaskId, {
            id: content.childThreadId,
            meta: {
              ...(content.parent?.meta ?? this.thread.meta),
              parentThreadId: content.parent?.id ?? this.thread.id,
            },
          });
        if (content.nativeTaskId)
          this._subagentCheckIns.started(content.nativeTaskId, content.toolCallId, content.prompt);
        // Briefed at the call, before it ran: the chimes are already in what the subagent read.
        if (content.toolCallId && this._briefedCalls.delete(content.toolCallId)) return;
        if (
          content.nativeTaskId &&
          this._briefedResumes.delete(subagentAddress(content.nativeTaskId))
        )
          return;
        await this._briefHandoff(signal.id, content);
      }),
    );
    // A conversation member's post was admitted as a note: content the thread takes in, so the chorus
    // is asked between turns (the `consumed` moment, CONVERSATIONS.md §4.2), whether or not the
    // project's work-item trigger is on. What it says rides the next turn with the note.
    this._unsubs.push(
      signals.on('member_post', async (signal) => {
        const content = signal.content as
          | { postId?: string; member?: ConversationMember }
          | undefined;
        if (!content?.postId || !content.member || !this.hasChorus()) return;
        const post = deps.conversations?.notePost(thread.id, content.member, content.postId);
        if (!post) return;
        const item: WorkItemMoment = {
          itemId: `member-post:${content.member.kind}:${content.member.id}:${content.postId}`,
          name: `post from ${post.displayName}`,
          tool: 'conversation',
          text: post.text,
        };
        await this._askBetweenTurns({
          trigger: 'consumed',
          turnId: null,
          wraps: item.itemId,
          label: `member ${item.name}`,
          ask: (flow) => flow.consume(item),
          record: { memberPost: { postId: content.postId, chars: post.text.length } },
          notes: (report) => consumedNotes(item, report),
        });
      }),
    );
    // The main thread took in a work item: the chorus is asked what of its domain the work touches
    // (the consumed trigger, `chorus.consumed`, off by default). A subagent's reads are not asked: its
    // notes would reach the parent's next turn, never the subagent doing the work. On the catch-all
    // after the guard's collector, and not awaited, so the turn's activity is never held behind it.
    if (this._consumed)
      this._unsubs.push(
        signals.onAny((signal) => {
          if (signal.kind !== 'tool_observation' || !this.hasChorus()) return;
          if (signal.source === 'flow-orchestrator') return;
          const content = signal.content as ToolSignalContent | undefined;
          if (!content?.tool || content.subagent) return;
          const item = workItemOf(
            toObservation(content as ToolSignalContent & { tool: string }),
            this._consumed!,
            thread.meta.cwd,
          );
          // Asked once per item: a file by its path and whole content (chunked reads of it are one
          // item), a fetch by its tool and id.
          if (!item || this._consumedItems.has(item.key)) return;
          this._consumedItems.add(item.key);
          void this._consumeWorkItem(
            signal.id,
            item,
            content.nativeTurn?.turnId ??
              this._liveDispatches.get(content.dispatchId ?? '')?.messageId ??
              null,
          );
        }),
      );

    // A milestone call observed (Codex and Muse, which have no pre-use stage; or a Claude call the
    // gate did not reach): the chorus is asked once, and what is said rides the next turn. On the
    // catch-all, registered after the guard's collector, so the turn's activity is held first.
    this._unsubs.push(
      signals.onAny((signal) => {
        if (signal.kind !== 'tool_observation') return;
        if (signal.source === 'flow-orchestrator' || !this.hasChorus()) return;
        const content = signal.content as ToolSignalContent | undefined;
        if (!content?.tool) return;
        if (content.callId && this._advisedMilestones.delete(content.callId)) return;
        // A refused or failed call landed nothing: there is no milestone to ask about.
        if (content.ok === false) return;
        const observation = toObservation(content as ToolSignalContent & { tool: string });
        const moment = milestoneOf(
          {
            ...(content.callId ? { callId: content.callId } : {}),
            toolName: observation.tool,
            toolInput: observation.input ?? {},
          },
          'landed',
        );
        if (!moment) return;
        // Not awaited: the bus runs handlers in turn, and the guard's collector must not wait on the chorus.
        void this._askBetweenTurns({
          trigger: 'milestone',
          ...(content.subagent ? { node: content.subagent.node } : {}),
          turnId: content.subagent
            ? content.subagent.turnId
            : (content.nativeTurn?.turnId ??
              this._liveDispatches.get(content.dispatchId ?? '')?.messageId ??
              null),
          wraps: moment.milestoneId,
          label: `milestone ${moment.milestoneId}`,
          ask: (flow) => flow.milestone(moment),
          record: { milestone: { ...milestoneRecord(moment), signalId: signal.id } },
          notes: (report) => milestoneNotes(moment, report),
        });
      }),
    );

    // Native session bindings. The central session id is the thread id and binds straight to the
    // thread bus, so its compaction invalidates the ledger.
    const adapter = thread.meta.worker ? deps.sessionAdapters?.get(thread.meta.worker) : undefined;
    if (adapter?.bindSignals) this._unsubs.push(adapter.bindSignals(thread.id, signals));

    // Event bridge: every lifecycle and signal event carries this thread's id.
    const eventStream = deps.eventStream;
    if (eventStream) {
      const threadId = thread.id;
      this._unsubs.push(
        thread.lifecycle.on('layer:warm', async (event) => {
          eventStream.push({ kind: 'layer', threadId, event });
        }),
      );
      this._unsubs.push(
        thread.lifecycle.on('layer:stale', async (event) => {
          eventStream.push({ kind: 'layer', threadId, event });
        }),
      );
      this._unsubs.push(
        signals.onAny(async (signal) => {
          eventStream.push({ kind: 'signal', threadId, signal });
        }),
      );
    }

    // Archiving the thread tears down this runtime.
    this._unsubs.push(thread.onDispose(() => this.dispose()));

    thread.start();
  }

  get disposed(): boolean {
    return this._disposed;
  }

  /** The project's hosted Chorus, read live; undefined when the thread has no Wardens. */
  chorus(): ChorusRemote | undefined {
    return this._chorus();
  }

  /** Whether this thread has Wardens: its project's chorus is enabled and a hosted Chorus serves it. */
  hasChorus(): boolean {
    return this._chorus() !== undefined;
  }

  /**
   * The guard, over one moment: a turn's tool activity in call order, or one call. The call as it
   * will be sent is journalled before it is sent (one `guard-request` row; a refused journal keeps
   * it unsent); one `guard-outcome` row then records each Warden's check from the answer, or the
   * call that brought nothing back. Both go on the observed subagent's node when the moment is its
   * turn's. The outcome is also recorded on the live dispatch's trace annotations, first as pending,
   * then as reported; a dispatch that has already left the runtime has no live annotations, nothing
   * is guessed, and the report stays in the journal only.
   */
  private async _guardActivity(
    activity: TurnActivity,
    owner: GuardMomentOwner,
    overflow = 0,
  ): Promise<void> {
    if (this._disposed || !this.hasChorus()) return;
    const flow = this.flowOrchestrator;
    const { dispatchId, live, node, correlation } = owner;
    const turnId = activity.turnId;
    const single = activity.observations.length === 1 ? activity.observations[0] : undefined;
    // The moment's identity, carried by every row and trace entry about it: one call's own ids, or the
    // turn's. The viewer joins outcome and request rows on it.
    const observation = {
      momentId: owner.momentId,
      tool: activityTools(activity).join(', '),
      calls: activity.observations.length,
      ...(single?.callId ? { callId: single.callId } : {}),
      ...(dispatchId ? { dispatchId } : {}),
      ...(owner.agentId ? { agentId: owner.agentId } : {}),
      ...(turnId ? { turnId } : {}),
    };
    // What the moment wraps: a call, or a turn. Reduced entries carry it (spec A).
    const wraps =
      single?.callId && this._guardMode === 'per-call' ? single.callId : `turn:${turnId ?? 'none'}`;
    const calls = activity.observations.map((o) => ({
      tool: o.tool,
      ...(o.callId ? { callId: o.callId } : {}),
      ...(o.ok !== undefined ? { ok: o.ok } : {}),
    }));
    const entry: Record<string, unknown> = {
      observation,
      wraps,
      status: 'pending',
      startedAt: Date.now(),
      correlation,
    };
    if (live) {
      live.guards.push(entry);
      live.annotations.guards = live.guards;
    }
    // The call's request row, journalled when it is observed, before any answer; the outcome row
    // references it instead of repeating it.
    let requestRow: { id: string; journal: PhaseJournalOutcome } | undefined;
    const journalOutcome = (
      record: Record<string, unknown>,
      id = newId('phase'),
    ): PhaseJournalOutcome => {
      try {
        return this._journalPhase({
          ...(node ? { node } : {}),
          id,
          turnId,
          dispatchId,
          phase: 'guard-outcome',
          record,
        });
      } catch (error) {
        this._warn(
          `  [flow:${this.thread.id}] guard outcome journal failed: ${(error as Error)?.message ?? error}`,
        );
        return 'failed';
      }
    };
    const onRequest = (request: import('@inixiative/foundry-core').ParticipantRequest) => {
      const id = newId('phase');
      try {
        const journal = this._journalPhase({
          ...(node ? { node } : {}),
          id,
          turnId,
          dispatchId,
          phase: 'guard-request',
          record: {
            observation,
            wraps,
            correlation,
            ...(owner.domains ? { domains: owner.domains } : {}),
            requestedAt: request.status === 'supplied' ? request.capturedAt : Date.now(),
            request,
          },
        });
        requestRow = { id, journal };
      } catch (error) {
        // Configured persistence refused the supplied input: the guard call is not sent.
        requestRow = { id, journal: 'failed' };
        throw Error(
          `guard request journal failed; not sent: ${(error as Error)?.message ?? error}`,
        );
      }
    };
    try {
      const report: GuardReport = owner.resend
        ? await flow.resendGuard(owner.resend, { onRequest })
        : await flow.postAction(activity, {
            ...(owner.domains ? { domains: owner.domains } : {}),
            onRequest,
          });
      const outcomeJournal = journalOutcome({
        trigger: 'agent-action' satisfies TriggerPoint,
        mode: this._guardMode,
        observation,
        wraps,
        // The turn's activity the chorus was given, as identity: tool, call id and outcome per call.
        activity: { turnId, calls, ...(overflow ? { overflow } : {}) },
        correlation,
        status: 'reported',
        finishedAt: Date.now(),
        wardensChecked: report.wardensChecked,
        failed: report.failed,
        findings: report.findings.length,
        // What the Wardens said: a comment on the turn's actions (shown to hosts), never a block.
        notes: report.findings.slice(0, 16).map((finding) => ({
          severity: finding.severity,
          description: finding.description.slice(0, 500),
          ...(finding.location ? { location: finding.location.slice(0, 200) } : {}),
        })),
        elapsed: report.elapsed,
        requestRecord: requestRow?.journal === 'durable' ? requestRow.id : null,
        requestJournal: requestRow?.journal ?? 'not-recorded',
        ...(report.rosterRevision ? { rosterRevision: report.rosterRevision } : {}),
        ...degradedField(degradedGuards(report.outcomes), report.unanswered),
        ...(owner.retryOf ? { retryOf: owner.retryOf } : {}),
        outcomes: report.outcomes,
      });
      Object.assign(entry, {
        status: 'reported',
        finishedAt: Date.now(),
        wardensChecked: report.wardensChecked,
        outcomes: report.outcomes,
        failed: report.failed,
        unanswered: unansweredWithoutRequest(report.unanswered),
        findings: report.findings.length,
        elapsed: report.elapsed,
        journal: { request: requestRow?.journal ?? 'not-recorded', outcome: outcomeJournal },
      });
      if (report.findings.length > 0) {
        this._log(
          `  [flow:${this.thread.id}] guard: ${report.findings.length} advisory findings from ${report.wardensChecked.join(', ')} over ${activity.observations.length} call(s) (${report.elapsed}ms)`,
        );
      }
    } catch (err) {
      const error = String((err as Error)?.message ?? err).slice(0, 200);
      const outcomeJournal = journalOutcome({
        observation,
        wraps,
        activity: { turnId, calls },
        correlation,
        status: 'failed',
        finishedAt: Date.now(),
        error,
        ...(owner.retryOf ? { retryOf: owner.retryOf } : {}),
        requestRecord: requestRow?.journal === 'durable' ? requestRow.id : null,
        requestJournal: requestRow?.journal ?? 'not-recorded',
        outcomes: [],
      });
      Object.assign(entry, {
        status: 'failed',
        finishedAt: Date.now(),
        error,
        journal: { request: requestRow?.journal ?? 'not-recorded', outcome: outcomeJournal },
      });
      this._warn(`  [flow:${this.thread.id}] post-action failed: ${(err as Error).message}`);
    }
  }

  /**
   * The subagent-spawn trigger: the chorus briefs a handoff the agent made, on the parent's node; the
   * harness has already composed what the subagent received.
   */
  private async _briefHandoff(
    signalId: string,
    handoff: HandoffMoment & {
      parent?: { id: string; meta: ThreadMeta };
      parentTurnId?: string | null;
    },
  ): Promise<void> {
    const moment: HandoffMoment = {
      childThreadId: handoff.childThreadId,
      handoffId: handoff.handoffId,
      ...(handoff.description ? { description: handoff.description } : {}),
      ...(handoff.agentType ? { agentType: handoff.agentType } : {}),
      prompt: handoff.prompt ?? '',
    };
    await this._askBetweenTurns({
      trigger: 'subagent-spawn',
      // The parent's node: the thread itself, or the observed subagent that issued the spawn.
      node: handoff.parent,
      turnId: handoff.parentTurnId ?? null,
      wraps: handoff.handoffId,
      label: `handoff brief ${handoff.handoffId}`,
      ask: (flow) => flow.brief(moment),
      record: {
        handoff: {
          childThreadId: handoff.childThreadId,
          handoffId: handoff.handoffId,
          signalId,
          ...(handoff.description ? { description: handoff.description } : {}),
          ...(handoff.agentType ? { agentType: handoff.agentType } : {}),
        },
      },
      notes: (report) => briefNotes(moment, report),
    });
  }

  checkIns(turnId: string, dispatchId?: string): TurnCheckIns | undefined {
    if (this._disposed) return;
    const active = dispatchId
      ? this._liveDispatches.get(dispatchId)
      : [...this._liveDispatches.values()].find((d) => d.messageId === turnId);
    if (active?.messageId === turnId) return active.checks;
  }

  async briefHandoff(call: HandoffCall): Promise<string | undefined> {
    if (this._disposed || !this.hasChorus() || call.signal?.aborted) return undefined;
    const made = handoffMoment(call);
    if (!made) return undefined;
    const to = typeof call.toolInput.to === 'string' ? subagentAddress(call.toolInput.to) : '';
    if (made.field === 'message' && !this._subagents.has(to)) return undefined;
    const named = typeof call.toolInput.name === 'string' ? call.toolInput.name : undefined;
    if (made.field === 'prompt' && named) this._rememberSubagent(named);
    const { moment } = made;
    if (made.field === 'prompt') this._subagentCheckIns.handOff(call.callId, moment.prompt, named);
    else this._subagentCheckIns.addAsk(to, moment.prompt);
    // A call a subagent made is journalled on that subagent's node, as its other rows are.
    const node = call.agentId ? this._subagents.get(subagentAddress(call.agentId)) : undefined;
    let late = false;
    const asked = this._askBetweenTurns({
      trigger: 'subagent-spawn',
      ...(node ? { node } : {}),
      turnId: call.turnId,
      wraps: moment.handoffId,
      label: `handoff brief ${moment.handoffId}`,
      ask: (flow) => flow.brief(moment),
      record: {
        handoff: {
          handoffId: moment.handoffId,
          ...(call.callId ? { toolCallId: call.callId } : {}),
          tool: call.toolName,
          before: true,
          ...(call.agentId ? { fromSubagent: call.agentId } : {}),
          ...(moment.description ? { description: moment.description } : {}),
          ...(moment.agentType ? { agentType: moment.agentType } : {}),
        },
      },
      notes: (report) => briefNotes(moment, report),
      // Past the deadline, or withdrawn, the call did not take it: it rides the parent's next turn.
      deliver: () => (late ? 'next-turn' : 'return'),
    });
    const notes = await this._atCall(asked, call.signal);
    // The subagent's task_started comes next (a spawn's, or a resumed subagent's after a SendMessage):
    // mark the call so it is not briefed again there, also when the brief is late (it rides the
    // parent's next turn). A withdrawn call never ran: nothing waits for it.
    if (notes !== 'withdrawn' && notes) {
      if (call.callId) this._briefedCalls.add(call.callId);
      if (made.field === 'message') this._briefedResumes.add(to);
      if (this._briefedCalls.size > MAX_SUBAGENT_TURNS) this._briefedCalls.clear();
      if (this._briefedResumes.size > MAX_SUBAGENT_TURNS) this._briefedResumes.clear();
    }
    if (notes === 'late' || notes === 'withdrawn') {
      late = true;
      this._warn(
        `  [flow:${this.thread.id}] ${moment.handoffId}: ${notes === 'late' ? 'brief past its deadline' : 'call withdrawn'}; the handoff runs without it`,
      );
      if (notes === 'withdrawn') return undefined;
    }
    const chimes = Array.isArray(notes) ? notes : [];
    if (made.field === 'message' && !chimes.length) return undefined;
    return briefedText(moment.prompt, chimes, [
      ...(made.field === 'prompt' ? [this._subagentGuidance()] : []),
      ...(chimes.length && this._receptionOn() ? [CHORUS_RECEPTION] : []),
    ]);
  }

  /** How a subagent checks in, with the project's vocabulary its parent holds as standing context. */
  private _subagentGuidance(): string {
    const vocabulary = this._vocabulary()?.trim();
    return `${SUBAGENT_CHECK_IN_NOTE}${vocabulary ? `\n\n## Project vocabulary\n${vocabulary}` : ''}`;
  }

  noteSubagentCall(call: HandoffCall): string | undefined {
    if (this._disposed || !this.hasChorus()) return undefined;
    return this._subagentCheckIns.observe(call);
  }

  subagentCheckIn(
    toolUseId: string | undefined,
  ): ((question: string) => Promise<string | undefined>) | undefined {
    const call = toolUseId ? this._subagentCheckIns.call(toolUseId) : undefined;
    if (!call || this._disposed || !this.hasChorus()) return undefined;
    return async (question) => {
      const evidence = this._subagentCheckIns.evidence(call, this.thread.id);
      const notes = await this._checkIn(question, evidence, call.agentId);
      if (!notes) this._subagentCheckIns.unanswered(call, evidence);
      return notes && renderCheckIn(notes);
    };
  }

  /** The check-in trigger: what was said goes back to the agent that asked, journalled on its node. */
  private _checkIn(
    moment: string,
    evidence: CheckInEvidence,
    subagent?: string,
  ): Promise<PromptBlock[] | undefined> {
    const id = newId('check-in');
    const node = subagent ? this._subagents.get(subagentAddress(subagent)) : undefined;
    return this._askBetweenTurns({
      trigger: 'check-in',
      ...(node ? { node } : {}),
      turnId: evidence.activity.turnId,
      wraps: id,
      label: id,
      ask: (flow) => flow.checkIn(moment, evidence),
      record: {
        checkIn: {
          calls: evidence.activity.observations.length,
          ...(subagent ? { fromSubagent: subagent } : {}),
        },
      },
      notes: (report) => betweenTurnNotes(id, 'on work in progress', report),
      deliver: () => 'return',
    });
  }

  async adviseMilestone(call: HandoffCall): Promise<string | undefined> {
    if (this._disposed || !this.hasChorus() || call.signal?.aborted) return undefined;
    const moment = milestoneOf(call, 'before');
    if (!moment) return undefined;
    const node = call.agentId ? this._subagents.get(subagentAddress(call.agentId)) : undefined;
    let late = false;
    const asked = this._askBetweenTurns({
      trigger: 'milestone',
      ...(node ? { node } : {}),
      turnId: call.turnId,
      wraps: moment.milestoneId,
      label: `milestone ${moment.milestoneId}`,
      ask: (flow) => flow.milestone(moment),
      record: {
        milestone: {
          ...milestoneRecord(moment),
          ...(call.callId ? { toolCallId: call.callId } : {}),
          before: true,
          ...(call.agentId ? { fromSubagent: call.agentId } : {}),
        },
      },
      notes: (report) => milestoneNotes(moment, report),
      // Past the deadline, or withdrawn, the call did not take it: it rides the next turn.
      deliver: () => (late ? 'next-turn' : 'return'),
    });
    const notes = await this._atCall(asked, call.signal);
    // The ask runs to the end whatever the call does (late or withdrawn, it rides the next turn), so
    // the call's observation, if it comes, is not asked again.
    if (call.callId) {
      this._advisedMilestones.add(call.callId);
      if (this._advisedMilestones.size > MAX_SUBAGENT_TURNS) this._advisedMilestones.clear();
    }
    if (notes === 'late' || notes === 'withdrawn') {
      late = true;
      this._warn(
        `  [flow:${this.thread.id}] ${moment.milestoneId}: ${notes === 'late' ? 'advice past its deadline' : 'call withdrawn'}; the call runs without it`,
      );
      return undefined;
    }
    if (!notes?.length) return undefined;
    return [
      ...(this._receptionOn() ? [CHORUS_RECEPTION] : []),
      ...notes.map((note) => note.text),
    ].join('\n\n');
  }

  /**
   * The chorus asked at a call, raced against the at-call deadline and the call's withdrawal: what it
   * said, or `late` / `withdrawn` (the ask runs on and delivers to the next turn).
   */
  private async _atCall<T>(
    asked: Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T | 'late' | 'withdrawn'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    return Promise.race([
      asked,
      new Promise<'late' | 'withdrawn'>((resolve) => {
        timer = setTimeout(() => resolve('late'), this._atCallDeadlineMs);
        onAbort = () => resolve('withdrawn');
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]).finally(() => {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    });
  }

  /** The hand-back trigger: the chorus is asked over the message a turn handed back; it rides the next turn. */
  private async _handBack(turnId: string, output: unknown): Promise<void> {
    if (this._disposed || !this.hasChorus() || typeof output !== 'string') return;
    if (!output.trim()) return;
    const moment: HandBackMoment = { turnId, ...clipMomentText(output) };
    await this._askBetweenTurns({
      trigger: 'hand-back',
      turnId,
      wraps: `hand-back:${turnId}`,
      label: `hand-back ${turnId}`,
      ask: (flow) => flow.handBack(moment),
      record: {
        handBack: { chars: output.length, ...(moment.clipped ? { clipped: moment.clipped } : {}) },
      },
      notes: (report) => handBackNotes(moment, report),
    });
  }

  /** One of this thread's subagents, by every address a SendMessage may use (its name, its task id). */
  private _rememberSubagent(address: string, node?: { id: string; meta: ThreadMeta }): void {
    if (this._subagents.size >= MAX_SUBAGENT_TURNS * 4) this._subagents.clear();
    const key = subagentAddress(address);
    this._subagents.set(key, node ?? this._subagents.get(key));
  }

  /** The turns a Retry is running on now: the next Retry of one waits, since its plan is read from what this one journals (FEAT-008). */
  private _retryingTurns = new Set<string | null>();

  retryChorus(retries: readonly ChorusRetry[]): Promise<void> | null {
    const first = retries[0];
    if (!first || this._disposed || !this.hasChorus()) return null;
    const turnId = first.turnId;
    if (this._retryingTurns.has(turnId)) return null;
    this._retryingTurns.add(turnId);
    const runs = retries.map((retry) =>
      this._retry(retry).catch((error) =>
        this._warn(
          `  [flow:${this.thread.id}] retry of ${retry.of} failed: ${(error as Error)?.message ?? error}`,
        ),
      ),
    );
    return Promise.all(runs).then(() => {
      this._retryingTurns.delete(turnId);
    });
  }

  private _retry(retry: ChorusRetry): Promise<unknown> {
    const guardOwner = {
      momentId: newId('retry'),
      dispatchId: null,
      correlation: 'retry' as const,
      retryOf: retry.of,
    };
    if (retry.kind === 'guard')
      return this._guardActivity(
        { turnId: retry.turnId, observations: [...retry.observations] },
        { ...guardOwner, domains: retry.domains },
      );
    if (retry.kind === 'resend' && retry.trigger === 'agent-action')
      return this._guardActivity(
        { turnId: retry.turnId, observations: [...(retry.observations ?? [])] },
        { ...guardOwner, resend: retry.call },
      );
    if (retry.kind === 'resend') {
      const trigger = retry.trigger as AdviceTrigger;
      return this._askBetweenTurns({
        trigger,
        turnId: retry.turnId,
        wraps: `retry:${retry.of}`,
        label: `retry of ${retry.of}`,
        ask: (flow) => flow.resendAdvice(trigger, retry.call, retry.turnId, retry.readElsewhere),
        record: { retryOf: retry.of },
        notes: (report) => retryNotes(retry.of, trigger, report),
      });
    }
    return this._askBetweenTurns({
      trigger: retry.trigger,
      turnId: retry.turnId,
      wraps: `retry:${retry.of}`,
      label: `retry of ${retry.of}`,
      ask: (flow) => flow.retry(retry.trigger, retry.moment, retry.domains, retry.turnId),
      record: { retryOf: retry.of },
      notes: (report) => retryNotes(retry.of, retry.trigger, report),
    });
  }

  /** The consumed trigger: the chorus is asked about a work item the main thread took in. */
  private async _consumeWorkItem(
    signalId: string,
    item: WorkItemMoment,
    turnId: string | null,
  ): Promise<void> {
    await this._askBetweenTurns({
      trigger: 'consumed',
      turnId,
      wraps: item.itemId,
      label: `work item ${item.name}`,
      ask: (flow) => flow.consume(item),
      record: {
        workItem: {
          itemId: item.itemId,
          name: item.name,
          tool: item.tool,
          signalId,
          chars: item.text.length,
          ...(item.clipped ? { clipped: item.clipped } : {}),
        },
      },
      notes: (report) => consumedNotes(item, report),
    });
  }

  /**
   * One advice row: the chorus's answers at a moment (silence included, so the silence rate is
   * measurable), every call that brought none once, and what a user message's catch-up needs
   * (whether the whole chorus answered, and who left the roster).
   */
  private _journalAdvice(moment: {
    trigger: AdviceTrigger;
    node?: { id: string; meta: ThreadMeta };
    turnId: string | null;
    dispatchId: string | null;
    answers: MomentAnswers;
    record: Record<string, unknown>;
  }): PhaseJournalOutcome {
    const { answers } = moment;
    try {
      return this._journalPhase({
        ...(moment.node ? { node: moment.node } : {}),
        id: newId('phase'),
        turnId: moment.turnId,
        dispatchId: moment.dispatchId,
        phase: 'advice',
        record: {
          trigger: moment.trigger satisfies TriggerPoint,
          ...moment.record,
          participants: answers.contributions.map((c) => ({
            domain: c.domain,
            outcome: c.outcome,
            ...(c.reason ? { reason: c.reason } : {}),
            // What it chimed in with (empty for NO_COMMENT).
            snippets: c.snippets,
            request: c.request,
            ...(c.classified ? { classified: c.classified } : {}),
            ...(c.catchesUp ? { catchesUp: true } : {}),
            ...(c.earlier ? { earlier: c.earlier } : {}),
          })),
          ...(answers.rosterRevision ? { rosterRevision: answers.rosterRevision } : {}),
          ...(answers.wholeChorusAnswered ? { wholeChorusAnswered: true } : {}),
          ...(answers.leftRoster.length ? { leftRoster: answers.leftRoster } : {}),
          ...degradedField(degradedWardens(answers.contributions), answers.unanswered),
        },
      });
    } catch (error) {
      this._warn(
        `  [flow:${this.thread.id}] ${moment.trigger} advice journal failed: ${(error as Error)?.message ?? error}`,
      );
      return 'failed';
    }
  }

  /**
   * A moment between turns (a handoff, a work item): the chorus's answers are journalled as an
   * `advice` row wrapping the moment, and what was said is queued for the next turn or returned to
   * the active caller for delivery.
   */
  private async _askBetweenTurns(moment: {
    trigger: AdviceTrigger;
    node?: { id: string; meta: ThreadMeta };
    turnId: string | null;
    wraps: string;
    label: string;
    ask: (flow: FlowOrchestrator) => Promise<BriefReport>;
    record: Record<string, unknown>;
    notes: (report: BriefReport) => PromptBlock[];
    /** Where what was said goes: the next turn (default), or back to the caller. */
    deliver?: () => 'next-turn' | 'return';
  }): Promise<PromptBlock[] | undefined> {
    if (this._disposed) return undefined;
    const flow = this.flowOrchestrator;
    const node = moment.node && moment.node.id !== this.thread.id ? moment.node : undefined;
    let report: BriefReport;
    try {
      report = await moment.ask(flow);
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      this._warn(`  [flow:${this.thread.id}] ${moment.label} failed: ${message}`);
      try {
        this._journalPhase({
          ...(node ? { node } : {}),
          id: newId('phase'),
          turnId: moment.turnId,
          dispatchId: null,
          phase: 'advice',
          record: {
            trigger: moment.trigger,
            wraps: moment.wraps,
            ...moment.record,
            status: 'failed',
            error: message.slice(0, 300),
            participants: [],
          },
        });
      } catch (journal) {
        this._warn(
          `  [flow:${this.thread.id}] ${moment.label} journal failed: ${(journal as Error)?.message ?? journal}`,
        );
      }
      return undefined;
    }
    if (this._disposed) return undefined;
    this._journalAdvice({
      trigger: moment.trigger,
      ...(node ? { node } : {}),
      turnId: moment.turnId,
      dispatchId: null,
      answers: report,
      record: {
        wraps: moment.wraps,
        ...moment.record,
        // The moment as the chorus was given it, so what it did not hear can be asked again (FEAT-008).
        moment: report.input.message,
        inputHash: report.input.hash,
        sealedAt: report.sealedAt,
        elapsed: report.elapsed,
      },
    });
    if (
      moment.trigger === 'check-in' &&
      !report.contributions.some((c) => c.outcome.status === 'answered')
    )
      return undefined;
    const notes = moment.notes(report);
    const delivery = moment.deliver?.() ?? 'next-turn';
    if (notes.length) {
      if (delivery === 'next-turn') flow.queueNotes(notes);
      this._log(
        `  [flow:${this.thread.id}] ${moment.label}: ${notes.map((n) => n.source).join(', ')} chimed in (${report.elapsed}ms${delivery === 'return' ? ', returned to caller' : ''})`,
      );
    }
    return notes;
  }

  /** Subscribe a sink to this thread's bus; every signal is attributed to this thread. */
  addSink(handler: SignalSink): () => void {
    if (this._disposed) return () => {};
    const thread = this.thread;
    const unsub = thread.signals.onAny((signal) =>
      handler(signal, normalizeScope({ threadId: thread.id, projectId: thread.meta.projectId })),
    );
    this._unsubs.push(unsub);
    return () => {
      unsub();
      const idx = this._unsubs.indexOf(unsub);
      if (idx !== -1) this._unsubs.splice(idx, 1);
    };
  }

  reconfigure(config: FoundryConfig): void {
    if (this._disposed) return;
    this._scopeConfig = config;
    this._scopeEdited = true;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    for (const active of this._liveDispatches.values()) active.checks?.close();

    for (const unsub of this._unsubs) unsub();
    this._unsubs = [];

    this.thread.middleware.remove(FLOW_MIDDLEWARE_ID);

    this.flowOrchestrator.dispose();
    this.librarian.dispose();
    this.thread.stack.removeLayer(this.librarian.layer.id);
    this._liveDispatches.clear();

    this._eventStream?.push({
      kind: 'session',
      event: { type: 'thread:removed', threadId: this.thread.id, timestamp: Date.now() },
    });

    // Disposing the runtime closes the Thread object itself: it must never be
    // left as a runnable thread with no middleware or bridges.
    // Idempotent in both directions (thread.dispose() reaches here through
    // the disposer registered above; the flag stops the loop).
    this.thread.dispose();
    this._onDisposed();
  }
}
