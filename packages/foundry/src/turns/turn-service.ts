/**
 * @atlas
 * @kind service
 * @partOf feature:threads
 */
import type {
  EventStream,
  HarnessResult,
  ImageInput,
  InjectionArtifact,
  NativeBridgeSource,
  NativeEvidence,
  NativeInterrupt,
  NativeInterruptOutcome,
  NativeOwner,
  NativeSteer,
  Thread,
  Trace,
} from '@inixiative/foundry-core';
import {
  createSerializedQueue,
  Harness,
  newId,
  type SerializedQueue,
} from '@inixiative/foundry-core';
import type { ConversationMember } from '@inixiative/integrations/contracts';
import { SecretScratchError } from '@inixiative/secret-scratch';
import { memberPostReception } from '../agents/chorus-reception';
import { configureHarness, type ThreadFactory } from '../agents/thread-factory';
import type { PauseAnswer } from '../daemon/restart-roll';
import type { FeedbackService } from '../feedback/service';
import { captureWorktreeCheckpoint, WORKTREE_CHECKPOINT_PHASE } from '../git';
import type { ModelSuccession } from '../models/model-succession';
import {
  isOpenTurn,
  type LocalSessionStore,
  NATIVE_OUTCOME_UNRESOLVED,
  type RestartHeldRequest,
} from '../persistence/local-session-store';
import { serializeTrace } from '../persistence/trace-record';
import type { SecretScratch } from '../secrets/scratch';
import { nameThreadFromMessage } from '../tools/thread-record';
import { type ConfigStore, steerOnSend } from '../viewer/config';
import type { TurnTerminal, ViewerStreams } from '../viewer/data-streams';
import { RequestRefusedError } from '../viewer/request-refused-error';
import type { StreamBuffer } from '../viewer/stream-buffer';
import type { ViewerThreadDirectory } from '../viewer/thread-directory';
import { splitHostInstructions } from './host-instructions';
import type { NativeOutcomeRecovery } from './native-outcome-recovery';

/**
 * The one turn path for messages: viewer sends and ACP prompts (and Oracle, when it drives turns
 * through the daemon) are accepted, queued on their thread, run through the thread's Harness,
 * settled and persisted here. Routes are thin callers. Operator `agent:dispatch` actions are
 * direct agent dispatches, not turns, and do not pass through here.
 *
 * A turn is accepted durably before it runs. A thread runs one turn at a time: a turn sent to a
 * busy thread waits in that thread's queue. A stop cancels a turn that has not reached native
 * dispatch, and asks the runtime to stop one that has.
 */
export interface TurnServiceDeps {
  harness: Harness;
  eventStream: EventStream;
  threadFactory?: ThreadFactory;
  configStore: ConfigStore;
  deviceIdentityPath?: string;
  /** The feedback lifecycle: reads each accepted turn; a blocking tuning prompt holds the turn. */
  feedback?: FeedbackService | null;
  localStore?: LocalSessionStore | null;
  /**
   * The spin-down (`daemon/restart-roll.ts`): while it holds, a turn reaching the front of its
   * queue waits there ("waiting for Foundry to restart") instead of starting.
   */
  restartGate?: { holding(): boolean; whenOpen(): Promise<void> };
  /** Settles a turn lost to a restart from the native session's own record before the next admission. */
  nativeRecovery?: NativeOutcomeRecovery;
  directory: ViewerThreadDirectory;
  streams: ViewerStreams;
  /** `$$word` secrets are lifted into the thread's scratch pad before anything reads the message (FEAT-005). */
  secrets?: SecretScratch | null;
  /** Moves a thread off a retired model before its turn starts, or asks on a revived one. */
  modelSuccession?: Pick<
    ModelSuccession,
    'revived' | 'beforeTurn' | 'release' | 'modelMissing'
  > | null;
  /** The background commands the thread's agent has running now (their labels), for the restart note. */
  backgroundTasks?: (threadId: string) => string[];
}

export interface TurnRequest {
  threadId: string;
  turnId?: string;
  payload: string;
  /** The requesting client: it alone receives the full terminal on `thread:<threadId>`. */
  clientId?: string;
  /** Images sent with the message (bytes loaded); the journal keeps their identity only. */
  images?: readonly ImageInput[];
  /**
   * A conversation member's post delivered as a turn (docs/reference/CONVERSATIONS.md §4.2). The
   * journal keeps the member's own words, attributed; the executor and the Wardens read it labelled
   * as data from an outside party. Nothing in it is the owner's: no host instructions are split off
   * it, and feedback capture and thread naming never read it.
   */
  origin?: TurnOrigin;
  /**
   * Sent while a turn runs (CORE-001): `queue` waits for it; `steer` goes into it; absent follows the
   * `steer` setting (project, then repository, then Foundry-wide; on by default). Where the running
   * turn can't take it, it queues and the acceptance says why.
   */
  delivery?: 'steer' | 'queue';
}

/** Who a turn's message came from when it isn't the owner. */
export interface TurnOrigin {
  member: ConversationMember;
  displayName: string;
  postId: string;
  /** The Kingdom `AccessExecution` the post arrived under (a Signet member's post). */
  executionId?: string;
  /** The post was admitted as instructions within the member's `act` (§4.12). */
  posts?: 'instructions';
  /**
   * Not a post: Foundry woke a local member because its shared thread (`member.id`) has something
   * for it. The message is Foundry's own line; the entries ride the turn as notes.
   */
  wake?: true;
  /**
   * Not a post: the task a fork was made to work on (`member.id` is the source thread). Foundry's
   * own line, never the owner's message: the fork's seeded history carries other parties' words,
   * so its first turn must not count as his instruction (`lastOwnerSeq`), and nothing is split off it.
   */
  fork?: true;
  /**
   * Not a post: a schedule's run (`member.id` is `schedule:<id>`), its prompt as the owner set it.
   * Foundry's line, never counted as his message (`lastOwnerSeq`), so a run that asks to schedule
   * more work drafts it for him instead of making it.
   */
  schedule?: true;
  /**
   * Not a post: Foundry's continuation of a turn it paused for a restart, or of an ended one whose
   * background commands the restart stopped (`member.id` is `restart:<turn id>`). Foundry's line,
   * never the owner's message; the next boot runs it first.
   */
  restart?: true;
}

/** What a paused thread's agent reads after the restart (`pauseForRestart`). */
export const RESTART_RESUME_NOTE =
  'Foundry paused your previous turn for a restart onto an update. Pick up where you left off: your work so far is in this session. Background commands and subagents may have stopped; check any you were waiting on and start them again if they are still needed.';

/** The restart note, naming the background commands that were running when the turn was paused. */
export function restartResumeNote(background: readonly string[]): string {
  if (!background.length) return RESTART_RESUME_NOTE;
  const listed = background.map((label) => `- ${label}`).join('\n');
  return `${RESTART_RESUME_NOTE}\n\nThese background commands were running when Foundry paused the turn; the restart stopped them:\n${listed}`;
}

/** What an agent whose turn had ended reads when the restart stopped commands it left running. */
export const restartStoppedNote = (background: readonly string[]): string =>
  `Foundry restarted onto an update, which stopped these background commands you left running:\n${background.map((label) => `- ${label}`).join('\n')}\n\nCheck how far each one got, and start it again if it is still needed.`;

/** A settled turn's result as the routes and the requesting client receive it. */
export type CompletedTurn = ReturnType<TurnService['completeResult']>;

export type TurnOutcome =
  | { kind: 'completed'; completed: CompletedTurn; result: HarnessResult }
  | { kind: 'completed-after-failure'; completed: CompletedTurn; error: string }
  | {
      kind: 'failed';
      error: string;
      evidence: ReturnType<TurnService['recordFailure']>;
      cancelled: boolean;
    }
  /** Steered into the running turn `into` (CORE-001): nothing ran on its own; `into` answers it. */
  | { kind: 'steered'; into: string; native: 'steered' | 'unknown' };

export type TurnAcceptance =
  | {
      ok: true;
      turnId: string;
      threadId: string;
      /** The thread was busy: this turn waits for the turns ahead of it. */
      queued: boolean;
      settled: Promise<TurnOutcome>;
      /** `deliver` only, for a message sent while a turn ran: steered in, or why it queued. */
      steer?: SteerResult;
      /** The message as accepted: its `$$` secrets already replaced by references. */
      payload: string;
    }
  | { ok: false; status: 400 | 404 | 409 | 503; body: Record<string, unknown> };

/**
 * `cancelled`: a queued turn, settled now without running. `requested`: a running turn not yet
 * natively admitted; it is refused at native preflight or registration, before anything is sent
 * (an executor that never seeks native admission runs to its end).
 * `unsupported`: admitted on a runtime that cannot stop a turn; it runs to its end. Otherwise the
 * runtime's own answer.
 */
export type InterruptOutcome = NativeInterruptOutcome | 'cancelled' | 'requested' | 'unsupported';

/**
 * Steering a queued turn into the thread's running one (CORE-001). `steered`: the running turn took
 * it (`native: 'unknown'` when the runtime never confirmed); the queued turn settled `steered`.
 * `queued`: it stays queued, and `reason` says why.
 */
export type SteerResult =
  | { steered: true; into: string; native: 'steered' | 'unknown' }
  | { steered: false; reason: string };

interface LiveTurn {
  readonly threadId: string;
  phase: 'queued' | 'running' | 'settled';
  cancelRequested: boolean;
  /** The owner (or a client) asked to stop it: a restart's pause never resumes it. */
  stopAsked?: boolean;
  /** The executor's native admission is registered: native work is being sent. */
  admitted: boolean;
  /** The executor's native turn reached its terminal. */
  nativeSettled: boolean;
  /** How it ended natively: `completed` when it finished on its own. */
  nativeOutcome?: 'completed' | 'failed';
  /** A restart paused it: the continuation queued behind it, cancelled if it finishes on its own. */
  continuation?: string;
  interrupt?: NativeInterrupt;
  stopping?: Promise<NativeInterruptOutcome>;
  /** How the running turn takes more input, or why it can't (from its runtime, at admission). */
  steer?: NativeSteer;
  /** What steering this turn into another would send: the owner's message as the executor gets it. Absent: it can't be steered (a member's post). */
  steerText?: string;
  /** Why this turn can't be steered into another, when `steerText` is absent. */
  steerRefusal?: string;
  /** A steer of this queued turn is being sent: it neither runs, stops nor is steered twice meanwhile. */
  steering?: Promise<unknown>;
  /** What a planned restart keeps of the turn while it is queued, so the next boot runs it. */
  readonly resume: RestartHeldRequest;
  /** Why it must not run after all (its thread's model is retired with nothing to move to). */
  refusal?: string;
  /** Settle a queued turn now, without running it. */
  cancelQueued(): void;
  /** Settle a queued turn as steered into the running turn `into`. */
  settleSteered(into: string, native: 'steered' | 'unknown'): void;
}

const STOP_TIMEOUT_MS = 5_000;
export const CANCELLED_BEFORE_START = 'Turn cancelled before it started';
export const TURN_NEVER_SENT_AFTER_RESTART =
  'Held across a restart but could not run again; nothing reached the runtime, safe to send again';
export const CANCELLED_BEFORE_DISPATCH = 'Turn cancelled before native dispatch';

/**
 * Build layer-injection provenance for a turn.
 *
 * Read the dispatch snapshot, never the live stack after executor writeback.
 */
function buildInjectionProvenance(
  artifact: InjectionArtifact | undefined,
): Array<{ id: string; hash: string; tokens: number }> | undefined {
  // A session provider delivered only what its session lacked (and, once, its system prompt).
  const session = artifact?.sessionDelivery;
  const delivered = session
    ? new Set(
        [...session.sent, ...(session.session === 'started' ? session.base : [])].map((p) => p.id),
      )
    : undefined;
  const records = (artifact?.layers ?? [])
    .filter((layer) => layer.included && (!delivered || delivered.has(layer.id)))
    .map((layer) => ({
      id: layer.id,
      hash: layer.hash,
      tokens: Math.ceil(layer.content.length / 4),
    }));
  return records.length > 0 ? records : undefined;
}

/**
 * The regions whose Warden chimed into this turn: the decoration's domain-knowledge blocks, by source.
 * Kept apart from `injectedLayers` (standing context) so the viewer can tell the chorus from the base.
 */
function listChorusChimeRegions(artifact: InjectionArtifact | undefined): string[] | undefined {
  const regions = (artifact?.decoration?.blocks ?? [])
    .filter((block) => block.segment === 'domain-knowledge' && typeof block.source === 'string')
    .map((block) => block.source as string);
  return regions.length > 0 ? [...new Set(regions)] : undefined;
}

export class TurnService {
  private readonly generation = newId('native-runtime');
  private readonly harnesses: Map<string, Harness>;
  private readonly nativeBridges = new WeakMap<Thread, NativeBridgeSource>();
  private readonly queues = new Map<string, SerializedQueue>();
  private readonly live = new Map<string, LiveTurn>();

  constructor(private readonly deps: TurnServiceDeps) {
    this.harnesses = new Map([[deps.harness.thread.id, deps.harness]]);
  }

  /**
   * The owner's message with its `$$` secrets lifted into the thread's scratch pad, before the journal,
   * feedback, the Wardens or the session read it. A lift that fails refuses the turn, so a secret
   * never goes through raw. A member's post is never lifted: it is not the owner's to hand over.
   */
  private liftSecrets(
    thread: Thread,
    request: TurnRequest & { turnId: string },
  ): { request: TurnRequest; refs: string[] } | { refusal: TurnAcceptance } {
    const secrets = this.deps.secrets;
    if (!secrets || request.origin) return { request, refs: [] };
    try {
      const lifted = secrets.lift(thread, request.turnId, request.payload);
      return { request: { ...request, payload: lifted.text }, refs: lifted.refs };
    } catch (error) {
      const reason =
        error instanceof SecretScratchError ? error.message : 'the pad could not be written';
      return {
        refusal: {
          ok: false,
          status: error instanceof SecretScratchError && /^Not a /.test(error.message) ? 400 : 503,
          body: { error: `Secrets could not be held, so the message was not sent: ${reason}` },
        },
      };
    }
  }

  /** The Harness that runs a thread's turns, created on first use (and again for a reopened thread). */
  harness(threadId: string): Harness | null {
    const existing = this.harnesses.get(threadId);
    const thread = this.deps.directory.get(threadId);
    if (existing && (existing.thread === thread || !thread)) return existing;
    if (!thread) return null;
    const scoped = new Harness(thread);
    configureHarness(scoped, this.deps.configStore.config);
    this.harnesses.set(threadId, scoped);
    return scoped;
  }

  /**
   * Reopen an archived thread (the directory rebuilds it; see `ViewerThreadDirectory.reopen`) and
   * record it open, every reopen path (a message, a member's post, Unarchive) through here, so one on
   * a retired model asks its person for one (`ModelSuccession.revived`). A thread that isn't
   * archived is left as it is.
   */
  reopen(threadId: string): boolean {
    const current = this.deps.directory.get(threadId);
    if (!current || !this.deps.directory.canReopen(threadId)) return false;
    const thread = this.deps.directory.reopen(threadId);
    if (!thread || thread === current) return false;
    this.deps.modelSuccession?.revived(thread);
    this.deps.localStore?.saveThread(thread);
    this.deps.streams.threadsChanged(threadId);
    return true;
  }

  /** Whether a message or a post can bring this archived thread back. */
  canReopen(threadId: string): boolean {
    return this.deps.directory.canReopen(threadId);
  }

  /** Turns queued or running on this daemon, across threads. */
  liveCount(): number {
    return this.live.size;
  }

  /** Turns running now (out of their queue), across threads. */
  runningTurns(): Array<{ threadId: string; turnId: string }> {
    return [...this.live]
      .filter(([, state]) => state.phase === 'running')
      .map(([turnId, state]) => ({ threadId: state.threadId, turnId }));
  }

  /** Accepted turns not yet running: waiting behind another, on a person, or for the restart. */
  queuedCount(): number {
    let count = 0;
    for (const state of this.live.values()) if (state.phase === 'queued') count++;
    return count;
  }

  /**
   * A planned restart is about to happen: every queued turn is kept in the journal as it is, so the
   * next boot runs it (`resumeHeld`) in the order it arrived, instead of failing it as never sent.
   * An agent whose turn ended with a background command running is waiting on a wake the restart
   * takes away, so its thread is resumed too (Aron, 2026-12-24: a restart killed a release train
   * that way, and its run was recorded as done).
   */
  holdQueuedForRestart(): number {
    const { localStore } = this.deps;
    if (!localStore) return 0;
    let held = 0;
    for (const [turnId, state] of this.live) {
      if (state.phase !== 'queued') continue;
      const thread = this.deps.directory.get(state.threadId);
      if (!thread) continue;
      localStore.holdForRestart(thread, turnId, state.resume);
      held++;
    }
    return held + this.resumeThreadsWithBackgroundWork(localStore);
  }

  private resumeThreadsWithBackgroundWork(localStore: LocalSessionStore): number {
    const resuming = new Set(
      [...this.live.values()]
        .filter((state) => state.phase === 'running' || state.resume.origin?.restart)
        .map((state) => state.threadId),
    );
    let resumed = 0;
    for (const { id } of this.deps.directory.all()) {
      const background = this.deps.backgroundTasks?.(id) ?? [];
      if (!background.length || resuming.has(id)) continue;
      // It continues the thread's last turn that ran, so it keeps that turn's authority. A message
      // that never ran as its own turn (waiting, steered in, cancelled) lends none.
      const last = localStore.recentTurnIds(id, 50).find((turnId) => {
        const turn = localStore.turn(turnId);
        return (
          turn?.status !== 'queued' &&
          turn?.status !== 'steered' &&
          turn?.error !== CANCELLED_BEFORE_START
        );
      });
      if (!last) continue;
      const line = this.acceptRestartLine(id, last, restartStoppedNote(background));
      if (line.ok) resumed++;
      else
        console.warn(
          `[Turns] ${id} is not told its background commands stopped: ${String(line.body.error)}`,
        );
    }
    return resumed;
  }

  /** Queue Foundry's own line continuing `turnId`, for the next boot to run first. */
  private acceptRestartLine(threadId: string, turnId: string, payload: string): TurnAcceptance {
    return this.accept({
      threadId,
      payload,
      origin: {
        member: { kind: 'local', id: `restart:${turnId}` },
        displayName: 'Foundry',
        postId: `restart:${turnId}`,
        restart: true,
      },
    });
  }

  /** After boot: run the turns a planned restart held, in the order they arrived. */
  async resumeHeld(
    loadImages?: (ids: string[]) => Promise<TurnRequest['images']>,
  ): Promise<{ resumed: number; failed: Array<{ turnId: string; error: string }> }> {
    const { localStore } = this.deps;
    const result = { resumed: 0, failed: [] as Array<{ turnId: string; error: string }> };
    if (!localStore) return result;
    // A paused turn's continuation runs first on its thread: what the owner queued behind that
    // turn was waiting for it to finish.
    const heldTurns = localStore.heldForRestart();
    const ordered = [
      ...heldTurns.filter((turn) => turn.request.origin?.restart === true),
      ...heldTurns.filter((turn) => turn.request.origin?.restart !== true),
    ];
    for (const held of ordered) {
      let images: TurnRequest['images'];
      try {
        images = held.request.imageIds?.length
          ? await loadImages?.(held.request.imageIds)
          : undefined;
      } catch (error) {
        images = undefined;
        console.warn(`[Turns] held turn ${held.turnId}: images not loaded: ${String(error)}`);
      }
      const accepted = this.accept(
        {
          threadId: held.threadId,
          turnId: held.turnId,
          payload: held.request.payload,
          ...(held.request.origin ? { origin: held.request.origin as unknown as TurnOrigin } : {}),
          ...(images?.length ? { images } : {}),
        },
        { resumed: true },
      );
      if (accepted.ok) result.resumed++;
      else {
        const error = String(accepted.body.error);
        result.failed.push({ turnId: held.turnId, error });
        // Never left queued with nothing to run it: it fails as never sent, safe to send again.
        try {
          const thread = this.deps.directory.get(held.threadId);
          if (thread)
            localStore.failTurn(thread, held.turnId, `${TURN_NEVER_SENT_AFTER_RESTART}: ${error}`);
        } catch {
          /* recovery at the next boot fails it as never sent */
        }
      }
    }
    return result;
  }

  /** Whether the thread has a turn queued or running here. */
  hasTurns(threadId: string): boolean {
    for (const turn of this.live.values()) if (turn.threadId === threadId) return true;
    return false;
  }

  /**
   * The owner's answer to a turn Foundry lost track of and couldn't settle from the native record:
   * `continue` accepts it as it stands, `retry` settles it and sends its message again. Either way
   * the next message is admitted and resumes the thread's native session.
   */
  resolveLostTurn(
    threadId: string,
    action: 'continue' | 'retry',
  ): { resolved: number; retried?: TurnAcceptance } {
    const { localStore, nativeRecovery } = this.deps;
    if (!localStore || !nativeRecovery) throw new RequestRefusedError(409, 'no journal');
    if (this.hasTurns(threadId))
      throw new RequestRefusedError(409, 'the thread has a turn running');
    const resolved = nativeRecovery.resolveByOwner(threadId, action);
    if (!resolved.length) return { resolved: 0 };
    if (action === 'continue') {
      this.deps.streams.threadsChanged(threadId);
      return { resolved: resolved.length };
    }
    const lost = resolved.find((admission) => admission.main);
    if (!lost) return { resolved: resolved.length };
    const turnId = lost.turnId;
    const message = localStore
      .messages(threadId, 500)
      .find((entry) => entry.turnId === turnId && entry.actor === 'user');
    if (!message) return { resolved: resolved.length };
    return {
      resolved: resolved.length,
      retried: this.accept({
        threadId,
        payload: message.content,
        ...(message.meta?.origin ? { origin: message.meta.origin as TurnOrigin } : {}),
      }),
    };
  }

  /** Every Harness created so far, one per thread. */
  all(): Harness[] {
    return [...this.harnesses.values()];
  }

  /**
   * Accept a turn durably, then run it after any turn already on its thread. `resumed`: a turn held
   * across a planned restart, already in the journal (`heldForRestart`), runs again as it was.
   */
  accept(request: TurnRequest, options: { resumed?: boolean } = {}): TurnAcceptance {
    const { clientId, origin } = request;
    const { localStore, streams } = this.deps;
    const turnId = request.turnId ?? newId('turn');
    const threadId = request.threadId;
    const resumed = options.resumed === true && localStore?.turn(turnId)?.status === 'queued';
    // An archived thread comes back when a message or a member's post arrives for it: its native
    // session is gone, and the turn below resumes it or starts it fresh from the journal. Only a turn
    // that can be taken reopens it: a refused one leaves it archived.
    if ((!resumed && localStore?.turn(turnId)) || !streams.turns.canOpen(turnId))
      return {
        ok: false,
        status: 409,
        body: { error: 'turn already accepted or live capacity unavailable', id: turnId },
      };
    const before = this.deps.directory.get(threadId);
    const reopened = this.reopen(threadId);
    const harness = this.harness(threadId);
    if (!harness) return { ok: false, status: 404, body: { error: 'thread not found' } };
    if (harness.thread.disposed)
      return { ok: false, status: 409, body: { error: 'thread is archived or disposed' } };
    // An observed subagent's thread is a record of native work, not a conversation Foundry runs.
    if (harness.thread.meta.spawn?.observed)
      return {
        ok: false,
        status: 409,
        body: { error: 'an observed subagent thread takes no turns; message its parent thread' },
      };
    /** Not accepted after all: the thread goes back to archived, in memory and in the store (reopen recorded it open), with its original archive time. */
    const restoreArchived = () => {
      if (!reopened) return;
      const archivedAt = before?.meta.archivedAt;
      harness.thread.archive();
      if (archivedAt !== undefined) harness.thread.meta.archivedAt = archivedAt;
      try {
        localStore?.saveThread(harness.thread);
      } catch {
        /* the store may be what failed; restore reads the archived row it still holds */
      }
      streams.threadsChanged(threadId);
    };
    // The owner's `$$` secrets leave the message now, once the turn can be taken and before anything
    // records or reads it. A lift that fails refuses the turn, so a secret never goes through raw.
    // A resumed turn's message was lifted when it was first accepted.
    const lifted = resumed
      ? { request: { ...request, turnId }, refs: [] as string[] }
      : this.liftSecrets(harness.thread, { ...request, turnId });
    if ('refusal' in lifted) {
      restoreArchived();
      return lifted.refusal;
    }
    request = lifted.request;
    // A host's instruction wrappers go to the executor verbatim; everything that learns from the
    // message (and the journal's user message) reads only the user's words. A member's post is
    // never split: wrappers in it are its own text.
    const split = origin ? null : splitHostInstructions(request.payload);
    const payload = split?.userText ?? request.payload;
    const images = request.images ?? [];
    const userMeta =
      split || images.length || origin
        ? {
            ...(split
              ? { hostInstructions: split.instructions.map((block) => ({ ...block })) }
              : {}),
            ...(images.length
              ? { images: images.map(({ id, mediaType, bytes }) => ({ id, mediaType, bytes })) }
              : {}),
            ...(origin
              ? {
                  origin: { ...origin },
                  // A scheduled run's prompt is the owner's, set ahead: never a member's post.
                  ...(origin.schedule
                    ? { scheduledRun: origin.displayName }
                    : origin.restart
                      ? { foundryLine: 'resumed after a restart' }
                      : origin.wake
                        ? { foundryLine: `new in the conversation "${origin.displayName}"` }
                        : origin.fork
                          ? { foundryLine: `forked from ${origin.displayName}` }
                          : { postedBy: origin.displayName }),
                }
              : {}),
          }
        : undefined;
    // What the harness runs on: the member's post labelled as data (the Wardens and the executor
    // both read it so); the owner's message as typed.
    const harnessPayload =
      origin && !origin.wake && !origin.fork && !origin.schedule && !origin.restart
        ? memberPostReception(origin.displayName, payload, origin.posts)
        : payload;
    try {
      if (!resumed) localStore?.beginTurn(harness.thread, turnId, payload, userMeta);
    } catch (err) {
      // The secrets of a message that was never accepted leave the pad with it.
      this.deps.secrets?.forget(threadId, lifted.refs);
      restoreArchived();
      return {
        ok: false,
        status: 503,
        body: { error: `Could not durably accept turn: ${(err as Error).message}` },
      };
    }

    const buffer = streams.turns.open(turnId, threadId, harness.thread.meta.projectId);
    streams.threadsChanged(threadId);
    // The accepted message is journalled: readers that follow the journal (a conversation's members) see it now.
    this.journalChanged(harness.thread, turnId);
    try {
      if (!origin && !resumed) this.deps.feedback?.turnAccepted(harness.thread, turnId, payload);
    } catch (error) {
      console.warn('[Feedback] capture not started:', (error as Error).message);
    }

    let queue = this.queues.get(threadId);
    if (!queue) {
      queue = createSerializedQueue();
      this.queues.set(threadId, queue);
    }
    const queued = queue.size() > 0;
    let resolveSettled!: (outcome: TurnOutcome) => void;
    const settled = new Promise<TurnOutcome>((resolve) => {
      resolveSettled = resolve;
    });
    const state: LiveTurn = {
      threadId,
      phase: 'queued',
      cancelRequested: false,
      admitted: false,
      nativeSettled: false,
      resume: {
        payload: request.payload,
        ...(origin ? { origin: { ...origin } as unknown as Record<string, unknown> } : {}),
        ...(images.length ? { imageIds: images.map((image) => image.id) } : {}),
      },
      // Only the owner's own message can go into a running turn: verbatim, as the executor gets it.
      ...(origin
        ? { steerRefusal: 'a post from someone else waits its turn' }
        : images.length
          ? { steerRefusal: 'a message with images can’t go into a running turn' }
          : { steerText: request.payload }),
      cancelQueued: () =>
        resolveSettled(this.cancelBeforeStart(harness.thread, turnId, buffer, clientId)),
      settleSteered: (into, native) =>
        resolveSettled(this.settleSteered(harness.thread, turnId, into, native, buffer, clientId)),
    };
    this.live.set(turnId, state);
    // Accepted while spinning down: held in the journal now, so a restart that lands before the
    // sweep (`holdQueuedForRestart`) still runs it after boot.
    if (this.deps.restartGate?.holding())
      try {
        localStore?.holdForRestart(harness.thread, turnId, state.resume);
      } catch (error) {
        console.warn(`[Turns] could not hold ${turnId} for the restart: ${String(error)}`);
      }
    const thread = queue;
    void thread
      .run(async () => {
        // Spinning down for a restart: it waits here, still queued, before anything of it starts
        // (no tuning prompt); the next boot runs it, or it goes on here if the
        // update is postponed.
        while (state.phase !== 'settled' && this.deps.restartGate?.holding())
          await this.deps.restartGate.whenOpen();
        // A blocking tuning prompt holds the turn (still queued, so a stop cancels it) until answered.
        await this.deps.feedback?.held(turnId);
        // A steer of it being sent decides first: if the running turn took it, it is settled.
        if (state.steering) await state.steering.catch(() => {});
        // Nothing else of the thread runs now: a retired model moves (or a revived thread asks for
        // one, still queued, so a stop cancels it) before the turn starts on it.
        if (state.phase !== 'settled')
          state.refusal =
            (await this.deps.modelSuccession?.beforeTurn(harness.thread, turnId)) ?? undefined;
        // A queued turn cancelled (or steered) while it waited has already settled.
        if (state.phase !== 'settled') {
          // Out of the queue: the live turn reads running from here, not once the runtime first answers.
          buffer.start();
          resolveSettled(
            await this.run(
              harness,
              state,
              turnId,
              harnessPayload,
              buffer,
              clientId,
              split && request.payload,
              images,
              !origin,
            ),
          );
          // Paused for a restart but it finished on its own first: nothing is left to resume.
          if (state.continuation && state.nativeOutcome === 'completed' && !state.stopAsked)
            this.interruptContinuation(threadId, state.continuation);
        }
      })
      .finally(() => {
        state.phase = 'settled';
        this.live.delete(turnId);
        if (thread.size() === 0 && this.queues.get(threadId) === thread)
          this.queues.delete(threadId);
        this.notifySettled(threadId, turnId);
      });
    return { ok: true, turnId, threadId, queued, settled, payload: request.payload };
  }

  /**
   * A turn the thread's native session started itself (a Claude Code wake: a background task's
   * notification) runs as the thread's live turn: it shows working, holds the thread's queue so a
   * message sent meanwhile waits behind it, and stops or pauses for a restart through the session's
   * own interrupt. The journal is the recorder's (`turns/native-turns.ts`); this only makes it live.
   * `null` while the thread runs a turn Foundry sent, or holds a message waiting for one: the recorder
   * asks again on the wake's next event. The session ending ends it (`killed`), so it never holds the
   * queue past its session.
   */
  observeNativeTurn(
    threadId: string,
    turnId: string,
    control: { interrupt?: NativeInterrupt },
  ): { end(outcome: 'completed' | 'failed', text: string): void } | null {
    const thread = this.deps.directory.get(threadId);
    if (!thread || thread.disposed || this.live.has(turnId)) return null;
    // A turn Foundry runs, or a message waiting for one, keeps the thread; a turn whose native answer
    // already came (finishing its hand-back) doesn't: the wake goes live and runs after it.
    for (const other of this.live.values())
      if (other.threadId === threadId && (other.phase === 'queued' || !other.nativeSettled))
        return null;
    if (!this.deps.streams.turns.canOpen(turnId)) return null;
    const buffer = this.deps.streams.turns.open(turnId, threadId, thread.meta.projectId);
    const refusal = 'the agent started this turn itself; your message runs next';
    let ended!: () => void;
    const done = new Promise<void>((resolve) => {
      ended = resolve;
    });
    const state: LiveTurn = {
      threadId,
      phase: 'running',
      cancelRequested: false,
      admitted: true,
      nativeSettled: false,
      ...(control.interrupt ? { interrupt: control.interrupt } : {}),
      // The runtime takes more input only into a turn Foundry sent: a message waits for this one.
      steer: { reason: refusal },
      steerRefusal: 'the agent started this turn itself',
      resume: { payload: '' },
      cancelQueued: () => {},
      settleSteered: () => {},
    };
    this.live.set(turnId, state);
    let queue = this.queues.get(threadId);
    if (!queue) {
      queue = createSerializedQueue();
      this.queues.set(threadId, queue);
    }
    const held = queue;
    buffer.start();
    buffer.steerable({ available: false, reason: refusal });
    this.deps.streams.threadsChanged(threadId);
    void held
      .run(() => done)
      .finally(() => {
        state.phase = 'settled';
        this.live.delete(turnId);
        if (held.size() === 0 && this.queues.get(threadId) === held) this.queues.delete(threadId);
        this.deps.streams.threadsChanged(threadId);
        this.notifySettled(threadId, turnId);
      });
    return {
      end: (outcome, text) => {
        if (state.nativeSettled) return;
        state.nativeSettled = true;
        state.nativeOutcome = outcome;
        if (outcome === 'completed') buffer.complete({ id: turnId, threadId, content: text });
        else buffer.fail(text, { id: turnId, threadId, error: text });
        // Paused for a restart but it finished on its own first: nothing is left to resume.
        if (state.continuation && outcome === 'completed' && !state.stopAsked)
          this.interruptContinuation(threadId, state.continuation);
        ended();
      },
    };
  }

  private notifySettled(threadId: string, turnId: string): void {
    for (const listener of this.settledListeners) {
      try {
        listener(threadId, turnId);
      } catch (error) {
        console.warn(`[Turns] settled listener failed: ${(error as Error).message ?? error}`);
      }
    }
  }

  private readonly settledListeners = new Set<(threadId: string, turnId: string) => void>();

  /** Called once each accepted turn settles (ran, failed or was cancelled); returns an unsubscribe. */
  onSettled(listener: (threadId: string, turnId: string) => void): () => void {
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  /** The turn running on a thread now (dequeued and not settled), if any. */
  runningTurn(threadId: string): string | null {
    for (const [turnId, state] of this.live)
      if (state.threadId === threadId && state.phase === 'running') return turnId;
    return null;
  }

  /**
   * Stop a turn: cancel it before native dispatch, or ask the runtime to stop it after. Refused
   * (`RequestRefusedError`) when the turn is not this thread's, is not running, or is being steered.
   */
  async interrupt(threadId: string, turnId: string): Promise<InterruptOutcome> {
    const state = this.live.get(turnId);
    if (!state || state.threadId !== threadId) {
      const stored = this.deps.localStore?.turn(turnId);
      if (stored && stored.threadId === threadId)
        throw new RequestRefusedError(409, `turn is not running (${stored.status})`);
      throw new RequestRefusedError(404, 'turn not found in this thread');
    }
    if (state.phase === 'settled') throw new RequestRefusedError(409, 'turn is not running');
    if (state.steering)
      throw new RequestRefusedError(409, 'turn is being steered into the running turn');
    state.cancelRequested = true;
    state.stopAsked = true;
    // Stopped by its owner: a restart's continuation of it never runs.
    if (state.continuation) this.interruptContinuation(threadId, state.continuation);
    if (state.phase === 'queued') {
      state.phase = 'settled';
      this.live.delete(turnId);
      this.deps.feedback?.release(turnId);
      this.deps.modelSuccession?.release(turnId);
      state.cancelQueued();
      return 'cancelled';
    }
    if (state.interrupt) return this.stop(state);
    return state.admitted ? 'unsupported' : 'requested';
  }

  /** Stop a restart's continuation of a turn; one already gone needs no stop. */
  private interruptContinuation(threadId: string, turnId: string): void {
    void this.interrupt(threadId, turnId).catch((error) => {
      if (!(error instanceof RequestRefusedError)) throw error;
    });
  }

  /**
   * Pause a running turn for a planned restart (`daemon/restart-roll.ts`, Aron 2026-11-14): queue
   * Foundry's continuation behind it, then stop it through its runtime, its native session kept; the
   * restart holds the continuation and the next boot runs it first. `not-yet` while it hasn't reached
   * a runtime that can stop it (the roll gives up on one that never does); `cannot` when its
   * continuation can't be queued, so it runs on rather than be cut. A stop never acknowledged keeps
   * the continuation (the restart cuts that turn), unless the turn then finishes on its own. A turn
   * its owner stopped is never resumed.
   */
  async pauseForRestart(threadId: string, turnId: string): Promise<PauseAnswer> {
    const state = this.live.get(turnId);
    if (!state || state.threadId !== threadId || state.phase !== 'running') return 'paused';
    if (state.stopAsked || state.continuation) return 'paused';
    // The runtime reports both handles together once the session is up: steer without interrupt is
    // a runtime that can't stop a turn; neither yet is one still starting.
    if (!state.interrupt) return state.admitted && state.steer ? 'cannot' : 'not-yet';
    const resumed = this.acceptRestartLine(
      threadId,
      turnId,
      restartResumeNote(this.deps.backgroundTasks?.(threadId) ?? []),
    );
    if (!resumed.ok) {
      console.warn(
        `[Turns] could not queue ${turnId}'s continuation, so it runs on: ${String(resumed.body.error)}`,
      );
      return 'cannot';
    }
    state.continuation = resumed.turnId;
    state.cancelRequested = true;
    const outcome = await this.stop(state);
    if (outcome === 'no-turn' && !state.stopAsked)
      this.interruptContinuation(threadId, resumed.turnId);
    return 'paused';
  }

  /**
   * Accept a turn and, when it was sent while another runs on its thread, steer it into that turn if
   * the request or the `steer` setting says so (CORE-001). It stays queued, with the reason, where
   * the running turn can't take it. The message is journalled either way, when it was sent.
   */
  async deliver(request: TurnRequest): Promise<TurnAcceptance> {
    const accepted = this.accept(request);
    if (!accepted.ok || !accepted.queued || request.delivery === 'queue') return accepted;
    const projectId = this.deps.directory.get(accepted.threadId)?.meta.projectId;
    if (request.delivery !== 'steer' && !steerOnSend(this.deps.configStore.config, projectId))
      return accepted;
    const steer = await this.steerQueued(accepted.threadId, accepted.turnId).catch(
      (error): SteerResult => {
        if (!(error instanceof RequestRefusedError)) throw error;
        return { steered: false, reason: error.message };
      },
    );
    return { ...accepted, steer };
  }

  /**
   * "Steer now": a queued turn's message goes into the thread's running turn, whatever the `steer`
   * setting says. The queued turn leaves the queue settled `steered`; the running turn answers it.
   * Where it can't (no running turn, its runtime can't steer, it hasn't reached its runtime yet, the
   * runtime refused), the turn stays queued and the result says why.
   */
  async steerQueued(threadId: string, turnId: string): Promise<SteerResult> {
    const state = this.live.get(turnId);
    if (!state || state.threadId !== threadId) {
      const stored = this.deps.localStore?.turn(turnId);
      if (stored && stored.threadId === threadId)
        throw new RequestRefusedError(409, `turn is not queued (${stored.status})`);
      throw new RequestRefusedError(404, 'turn not found in this thread');
    }
    if (state.phase !== 'queued') throw new RequestRefusedError(409, 'turn is not queued');
    if (state.steering) throw new RequestRefusedError(409, 'turn is already being steered in');
    const queued = (reason: string): SteerResult => ({ steered: false, reason });
    const text = state.steerText;
    if (text === undefined) return queued(state.steerRefusal ?? 'this message can’t be steered');
    const into = this.runningTurn(threadId);
    const running = into ? this.live.get(into) : undefined;
    if (!into || !running) return queued('no turn is running on this thread');
    const steer = running.steer;
    if (!steer) return queued('the running turn hasn’t reached its runtime yet');
    if (!steer.push) return queued(steer.reason);
    const refusal = (): string | null =>
      running.nativeSettled
        ? 'the running turn is finishing'
        : running.cancelRequested
          ? 'the running turn is stopping'
          : state.cancelRequested
            ? 'turn cancelled'
            : null;
    const beforeSteer = refusal();
    if (beforeSteer) return queued(beforeSteer);
    const thread = this.deps.directory.get(threadId);
    const sending = (async () => {
      if (thread) await this.checkpointWorktree(thread, turnId);
      const afterCheckpoint = refusal();
      if (afterCheckpoint) return { outcome: 'ignored' as const, reason: afterCheckpoint };
      return steer
        .push(text)
        .catch((error) => ({ outcome: 'ignored' as const, reason: (error as Error).message }));
    })();
    state.steering = sending;
    const outcome = await sending.finally(() => {
      state.steering = undefined;
    });
    if (outcome.outcome === 'ignored') return queued(outcome.reason);
    state.phase = 'settled';
    this.live.delete(turnId);
    this.deps.feedback?.release(turnId);
    if (outcome.outcome === 'steered')
      this.deps.threadFactory?.runtime?.get(threadId)?.checkIns(into)?.addAsk(text);
    state.settleSteered(into, outcome.outcome);
    this.deps.streams.turns.get(into)?.steerReceived(text);
    return { steered: true, into, native: outcome.outcome };
  }

  /** A queued turn steered into the running turn `into`: journalled `steered`; nothing ran on its own. */
  private settleSteered(
    thread: Thread,
    turnId: string,
    into: string,
    native: 'steered' | 'unknown',
    buffer: StreamBuffer,
    clientId?: string,
  ): TurnOutcome {
    try {
      this.deps.localStore?.steerTurn(thread, turnId, into, native);
    } catch (error) {
      console.warn(`[Turns] could not record the steer: ${(error as Error).message ?? error}`);
    }
    this.journalChanged(thread, turnId);
    this.publishTerminal(thread.id, clientId, turnId, 'steered', {
      id: turnId,
      threadId: thread.id,
      into,
      native,
    });
    buffer.steeredInto(into);
    this.deps.streams.turns.drop(turnId);
    this.deps.streams.threadsChanged(thread.id);
    return { kind: 'steered', into, native };
  }

  /**
   * Ask the runtime to stop, retrying while the admission is registered but not yet written. A
   * stop that was not acknowledged can be asked again.
   */
  private stop(state: LiveTurn): Promise<NativeInterruptOutcome> {
    state.stopping ??= (async () => {
      const deadline = Date.now() + STOP_TIMEOUT_MS;
      for (;;) {
        const outcome = await state.interrupt!({
          timeoutMs: Math.max(1, deadline - Date.now()),
        }).catch(() => 'unacknowledged' as const);
        if (
          outcome !== 'no-turn' ||
          state.nativeSettled ||
          state.phase === 'settled' ||
          Date.now() >= deadline
        )
          return outcome;
        await Bun.sleep(50);
      }
    })().finally(() => {
      state.stopping = undefined;
    });
    return state.stopping;
  }

  /** A queued turn cancelled while it waited: journalled failed with cancelled evidence; nothing ran. */
  private cancelBeforeStart(
    thread: Thread,
    turnId: string,
    buffer: StreamBuffer,
    clientId?: string,
  ): TurnOutcome {
    const evidence = this.recordFailure(
      thread,
      turnId,
      CANCELLED_BEFORE_START,
      undefined,
      '',
      true,
    );
    this.publishTerminal(thread.id, clientId, turnId, 'error', {
      id: turnId,
      threadId: thread.id,
      error: CANCELLED_BEFORE_START,
      cancelled: true,
      ...evidence,
    });
    buffer.fail(CANCELLED_BEFORE_START, { id: turnId, error: CANCELLED_BEFORE_START, ...evidence });
    this.deps.streams.turns.drop(turnId);
    this.deps.streams.threadsChanged(thread.id);
    return { kind: 'failed', error: CANCELLED_BEFORE_START, evidence, cancelled: true };
  }

  private journalChanged(thread: Thread, turnId: string): boolean {
    try {
      this.deps.eventStream.push({
        kind: 'journal',
        threadId: thread.id,
        projectId: thread.meta.projectId,
        turnId,
        timestamp: Date.now(),
      });
      return true;
    } catch {
      return false;
    } // observer failure cannot replace executor/commit evidence
  }

  private nativeBridge(thread: Thread): NativeBridgeSource | undefined {
    const { threadFactory, localStore, eventStream, deviceIdentityPath } = this.deps;
    let source = this.nativeBridges.get(thread);
    if (!source) {
      source = threadFactory?.nativeBridge(
        thread,
        (record) => {
          if (!localStore) throw Error('Native tools require an owned journal');
          return localStore.persistNativeTool(thread, record, () => {
            try {
              eventStream.push({
                kind: 'journal',
                threadId: record.owner.threadId,
                projectId: record.owner.projectId,
                turnId: record.association.owner?.messageId ?? '',
                timestamp: Date.now(),
              });
              return true;
            } catch {
              return false;
            }
          });
        },
        deviceIdentityPath,
      );
      if (source) this.nativeBridges.set(thread, source);
    }
    return source;
  }

  private nativeObservation(thread: Thread, state: LiveTurn, turnId: string) {
    const { threadFactory, localStore, streams } = this.deps;
    return {
      generation: threadFactory?.runtime?.get(thread.id)?.generation ?? this.generation,
      bridge: this.nativeBridge(thread),
      preflight: (owner: NativeOwner) => {
        if (state.cancelRequested) throw Error(CANCELLED_BEFORE_DISPATCH);
        if (!localStore) throw Error('Native admission requires an available ownership journal');
        // A turn lost to a restart is settled from the native record first; only what that record
        // can't settle refuses the admission, and the owner gets Continue / Retry for it.
        this.deps.nativeRecovery?.settle(thread.id);
        localStore.assertNativeCapacity(thread, owner);
      },
      // Registration precedes the native write, so a stop that arrived while the session was
      // starting refuses the admission here and nothing is sent.
      register: (evidence: NativeEvidence) => {
        if (state.cancelRequested) throw Error(CANCELLED_BEFORE_DISPATCH);
        if (!localStore) throw Error('Native admission requires an available ownership journal');
        localStore.registerNative(thread, evidence);
        if (evidence.owner?.providerSessionKey === thread.id) state.admitted = true;
        if (evidence.owner?.messageId)
          streams.turns.get(evidence.owner.messageId)?.register(evidence);
      },
      observe: (evidence: NativeEvidence) => {
        if (
          evidence.owner?.providerSessionKey === thread.id &&
          evidence.nativeOutcome !== 'unknown'
        ) {
          state.nativeSettled = true;
          state.nativeOutcome = evidence.nativeOutcome;
        }
        if (evidence.owner?.messageId)
          streams.turns.get(evidence.owner.messageId)?.observe(evidence);
        localStore?.appendNative(thread, evidence);
        if (evidence.owner?.messageId) this.journalChanged(thread, evidence.owner.messageId);
      },
      interruptible: (interrupt: NativeInterrupt) => {
        state.interrupt = interrupt;
        if (state.cancelRequested) void this.stop(state);
      },
      steerable: (steer: NativeSteer) => {
        state.steer = steer;
        threadFactory?.runtime
          ?.get(thread.id)
          ?.checkIns(turnId)
          ?.bind(
            steer.push
              ? {
                  push: async (text) => {
                    if (
                      state.nativeSettled ||
                      state.cancelRequested ||
                      this.runningTurn(thread.id) !== turnId
                    )
                      return { outcome: 'ignored', reason: 'turn ended' };
                    return steer.push(text);
                  },
                }
              : steer,
          );
        streams.turns
          .get(turnId)
          ?.steerable(
            steer.push ? { available: true } : { available: false, reason: steer.reason },
          );
      },
      thought: (text: string) => streams.turns.get(turnId)?.thought(text),
    };
  }

  completeResult(
    thread: Thread,
    turnId: string,
    result: Pick<HarnessResult, 'result' | 'trace' | 'timestamp'>,
    postExecutionError?: string,
  ) {
    const { localStore } = this.deps;
    const output = result.result.output ?? null;
    const content = typeof output === 'string' ? output : JSON.stringify(output ?? null);
    const injection = result.result.meta?.injection as InjectionArtifact | undefined;
    const injectedLayers = buildInjectionProvenance(injection);
    const chorusChimes = listChorusChimeRegions(injection);
    const meta: Record<string, unknown> = {
      ...(result.result.meta ?? {}),
      ...(injectedLayers ? { injectedLayers } : {}),
      ...(chorusChimes ? { chorusChimes } : {}),
      attemptOutcome: 'completed',
      executionOutcome: 'completed',
      ...(postExecutionError ? { attemptOutcome: 'failed', postExecutionError } : {}),
      // A successful Harness result does not establish provider/native protocol facts.
      providerOutcome: 'unknown',
      nativeOutcome:
        (result.result.meta?.native as { nativeOutcome?: string } | undefined)?.nativeOutcome ??
        'unknown',
      deliveryAcknowledgment: 'unavailable',
      inputEvidence: injection?.providerMessages
        ? 'provider-boundary-recorded'
        : injection
          ? 'prepared-only'
          : 'unavailable',
      turnStatus: localStore ? 'completed' : 'completed-unsaved',
      persistence: localStore ? 'committed' : 'unavailable',
    };
    // This catch belongs only to persistence. Never repair it by failing/replaying
    // an execution that already returned a completed result.
    try {
      localStore?.completeTurn(thread, turnId, content, meta, serializeTrace(result.trace));
    } catch (error) {
      meta.turnStatus = 'completed-unsaved';
      meta.persistence = 'failed';
      meta.persistenceError = error instanceof Error ? error.message : String(error);
      meta.retryable = false;
    }
    const unsaved = meta.persistence !== 'committed';
    if (!this.journalChanged(thread, turnId)) meta.notification = 'failed';
    if (unsaved) result.trace.root.annotations.completion = meta;
    return {
      id: turnId,
      output,
      content,
      meta,
      traceId: result.trace.id,
      trace: result.trace.summary(),
      // Preserve the full volatile trace for browser evidence before memory is lost.
      ...(unsaved ? { traceSnapshot: serializeTrace(result.trace) } : {}),
      timestamp: result.timestamp,
    };
  }

  recordFailure(
    thread: Thread,
    turnId: string,
    error: string,
    trace?: Trace,
    partialOutput?: string,
    cancelled = false,
  ) {
    const { localStore } = this.deps;
    const executeSpan = trace && [...trace.spans].reverse().find((span) => span.kind === 'execute');
    const injection = executeSpan?.annotations.injection as InjectionArtifact | undefined;
    const native = executeSpan?.annotations.native as NativeEvidence | undefined;
    const injectedLayers = buildInjectionProvenance(injection);
    const chorusChimes = listChorusChimeRegions(injection);
    const meta: Record<string, unknown> = {
      error,
      turnStatus: 'failed',
      persistence: localStore ? 'committed' : 'unavailable',
      inputEvidence: injection?.providerMessages
        ? 'provider-boundary-recorded'
        : injection
          ? 'prepared-only'
          : 'unavailable',
      // The local executor boundary does not acknowledge native delivery,
      // termination or cancellation. Preserve that uncertainty explicitly.
      deliveryAcknowledgment: 'unavailable',
      nativeOutcome: native?.nativeOutcome ?? 'unknown',
      ...(native ? { native, ...(native.content ? { partialOutput: native.content } : {}) } : {}),
      ...(injection ? { injection } : {}),
      ...(injectedLayers ? { injectedLayers } : {}),
      ...(chorusChimes ? { chorusChimes } : {}),
      ...(partialOutput ? { partialOutput } : {}),
      ...(cancelled ? { cancelled: true } : {}),
    };
    // Failure details travel with historical traces as well as message rows.
    // Keep the live annotation linked so a rejected transaction reads unsaved.
    if (trace) trace.root.annotations.failure = meta;
    try {
      if (localStore) {
        const status = localStore.turn(turnId)?.status;
        if (status && isOpenTurn(status)) {
          localStore.failTurn(thread, turnId, error, {
            meta,
            trace: trace ? serializeTrace(trace) : undefined,
          });
        } else meta.persistence = 'not-recorded';
      }
    } catch (err) {
      meta.persistence = 'failed';
      meta.persistenceError = err instanceof Error ? err.message : String(err);
      console.error('[Turns] could not persist failed turn', err);
    }
    if (!this.journalChanged(thread, turnId)) meta.notification = 'failed';
    // Live only, never stored: the journal works out whether a lost turn is still pending on read.
    if (error === NATIVE_OUTCOME_UNRESOLVED) meta.recovery = 'pending';
    return { traceId: trace?.id, trace: trace?.summary(), meta };
  }

  /** `ModelSuccession.modelMissing`, never letting a failed move hide the turn's own failure. */
  private movedForMissingModel(thread: Thread, err: unknown): string | undefined {
    try {
      return this.deps.modelSuccession?.modelMissing(thread, err);
    } catch (moveError) {
      console.warn(`[turns] moving ${thread.id} off a missing model failed:`, moveError);
      return undefined;
    }
  }

  private completedAfterFailure(thread: Thread, turnId: string, error: string, trace?: Trace) {
    const span = trace && [...trace.spans].reverse().find((span) => span.kind === 'execute');
    const completed = span?.annotations.executorCompletion as { output: unknown } | undefined;
    const native = span?.annotations.native as NativeEvidence | undefined;
    if (!trace || (!completed && native?.nativeOutcome !== 'completed')) return undefined;
    return this.completeResult(
      thread,
      turnId,
      {
        trace,
        timestamp: Date.now(),
        result: {
          output: completed ? completed.output : (native!.content ?? ''),
          contextHash: '',
          meta: { injection: span?.annotations.injection, ...(native ? { native } : {}) },
        },
      },
      error,
    );
  }

  private observeFailure(threadId: string, message: string) {
    try {
      this.deps.eventStream.pushError('harness', `Execution failed: ${message}`, 'error', threadId);
    } catch (error) {
      console.warn('[Turns] error observer failed:', error);
    }
  }

  // A turn's full result goes to the requesting connection on its thread stream, ahead of the
  // bounded live turn's own terminal, so that client holds the full result first. Other viewers see
  // only the bounded turn. An observer failure cannot replace executor/commit evidence.
  private publishTerminal(
    threadId: string,
    clientId: string | undefined,
    turnId: string,
    kind: TurnTerminal['kind'],
    result: Record<string, unknown>,
  ) {
    try {
      this.deps.streams.publishTerminal(threadId, clientId, { kind, turnId, result });
    } catch (error) {
      console.warn('[Turns] thread stream publish failed:', error);
    }
  }

  /**
   * Snapshot a dirty worktree into a durable local Git commit (`worktree-checkpoint` phase) right
   * before an owner turn or steer runs, so Prospector has verbatim state `A` for pre-commit
   * corrections. Non-fatal: git timeouts or errors never block the turn.
   */
  private async checkpointWorktree(thread: Thread, turnId: string): Promise<void> {
    const localStore = this.deps.localStore;
    const cwd = thread.meta.cwd;
    if (!localStore || !cwd) return;
    try {
      // Never overwrite or unpin an existing checkpoint already journalled for this turn (e.g. a
      // queued steer that was ignored and later ran).
      if (
        localStore.phaseHistory(thread.id, { phase: WORKTREE_CHECKPOINT_PHASE, turnId, limit: 1 })
          .length > 0
      )
        return;
      const prior = localStore.phaseHistory(thread.id, {
        phase: WORKTREE_CHECKPOINT_PHASE,
        limit: 1,
      })[0]?.record;
      const previous =
        prior && typeof prior.tree === 'string'
          ? { head: typeof prior.head === 'string' ? prior.head : null, tree: prior.tree }
          : null;
      const checkpoint = await captureWorktreeCheckpoint({
        cwd,
        threadId: thread.id,
        turnId,
        previous,
      });
      if (!checkpoint) return;
      localStore.appendPhase(thread, {
        id: `${WORKTREE_CHECKPOINT_PHASE}:${turnId}`,
        turnId,
        dispatchId: null,
        phase: WORKTREE_CHECKPOINT_PHASE,
        record: { ...checkpoint },
      });
    } catch (error) {
      console.warn(`[Turns] ${thread.id}: worktree checkpoint skipped:`, error);
    }
  }

  // The turn is independent of any connection: with nobody watching it still runs and attempts
  // to persist its outcome. "done" means execution returned, not necessarily that its journal
  // commit succeeded.
  private async run(
    harness: Harness,
    state: LiveTurn,
    turnId: string,
    payload: string,
    buffer: StreamBuffer,
    clientId?: string,
    /** The verbatim prompt for the executor, when host instructions were split off `payload`. */
    executorPayload?: string | null,
    images: readonly ImageInput[] = [],
    /** The owner typed it: only then may it name the thread or answer its done state. */
    ownerTyped = true,
  ): Promise<TurnOutcome> {
    const thread = harness.thread;
    const threadId = thread.id;
    let attemptTrace: Trace | undefined;
    try {
      if (state.cancelRequested) throw Error(CANCELLED_BEFORE_START);
      if (state.refusal) throw Error(state.refusal);
      state.phase = 'running';
      // An unnamed thread takes its first message's words as its name, as it is sent. Not saving it
      // never fails the turn: the name is shown again from memory, and the next save writes it.
      if (ownerTyped && nameThreadFromMessage(thread, payload)) {
        try {
          this.deps.localStore?.saveThread(thread);
          this.deps.streams.threadsChanged(threadId);
        } catch (error) {
          console.warn(`[Turns] ${threadId}: first name not saved: ${(error as Error).message}`);
        }
      }
      // The next task starts: the last one's done state (a merge, a milestone) is over.
      // The agent's word on where it stood (needs-you, blocked) is answered by the owner's message too.
      if (ownerTyped && (thread.meta.done || thread.meta.agentStatus)) {
        delete thread.meta.done;
        delete thread.meta.agentStatus;
        this.deps.localStore?.saveThread(thread);
        this.deps.streams.threadsChanged(threadId);
      }
      if (ownerTyped) {
        await this.checkpointWorktree(thread, turnId);
        if (state.cancelRequested) throw Error(CANCELLED_BEFORE_START);
      }
      const result = await harness.send(
        { id: turnId, payload },
        {
          nativeObservation: this.nativeObservation(thread, state, turnId),
          ...(executorPayload ? { executorPayload } : {}),
          ...(images.length ? { images } : {}),
          onDelta: (text) => buffer.append(text),
          onTrace: (trace) => {
            attemptTrace = trace;
          },
          // The journal's queued → active: nothing reaches the runtime before this.
          onExecutorInput: () => {
            if (state.cancelRequested) return;
            try {
              this.deps.localStore?.startTurn(thread, turnId);
            } catch (error) {
              console.warn('[Turns] could not mark turn active:', error);
            }
          },
        },
      );
      const completed = this.completeResult(thread, turnId, result);
      this.publishTerminal(threadId, clientId, turnId, 'done', { threadId, ...completed });
      buffer.complete(completed);
      return { kind: 'completed', completed, result };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      // The CLI says the thread's model does not exist: the thread moves now, and the error says so.
      const msg = state.cancelRequested ? raw : (this.movedForMissingModel(thread, err) ?? raw);
      const completed = this.completedAfterFailure(thread, turnId, msg, attemptTrace);
      if (completed) {
        this.publishTerminal(threadId, clientId, turnId, 'done', { threadId, ...completed });
        buffer.complete(completed);
        return { kind: 'completed-after-failure', completed, error: msg };
      }
      const cancelled = state.cancelRequested;
      const evidence = this.recordFailure(
        thread,
        turnId,
        msg,
        attemptTrace,
        buffer.content,
        cancelled,
      );
      this.publishTerminal(threadId, clientId, turnId, 'error', {
        id: turnId,
        threadId,
        error: msg,
        ...(cancelled ? { cancelled: true } : {}),
        ...evidence,
      });
      buffer.fail(msg, { id: turnId, error: msg, ...evidence });
      // A stop someone asked for is not a harness failure.
      if (!cancelled) this.observeFailure(threadId, msg);
      return { kind: 'failed', error: msg, evidence, cancelled };
    } finally {
      this.deps.streams.turns.drop(turnId);
      this.deps.streams.threadsChanged(threadId);
    }
  }
}
