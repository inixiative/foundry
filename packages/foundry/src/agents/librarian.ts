/**
 * @atlas
 * @kind agent
 * @partOf feature:flow
 */
// ---------------------------------------------------------------------------
// Librarian — sole writer to the thread-state layer (FLOW.md)
//
// Consumes all signals from the signal bus, reconciles them into a coherent
// thread-state snapshot, and writes it to a ContextLayer. All middleware
// predicates read this layer to decide "should I run?" — zero LLM calls,
// zero dispatch log scanning.
//
// The Librarian is mostly a programmatic reducer:
// - Append-only for recentActivity (capped ring buffer)
// - Union for flags and inContext
// - LLM call only when signals genuinely conflict (rare)
// ---------------------------------------------------------------------------

import {
  ContextLayer,
  type ContextStack,
  callOutcomeLabel,
  computeHash,
  GUARD_CHECK_RESULTS,
  type PromptBlock,
  parseCallOutcome,
  type Signal,
  type SignalBus,
} from '@inixiative/foundry-core';
import { parseWardenPointer } from '../classify/pointer';

// A reworded explanation of the same target is already covered. Keep a whole sibling set
// together. Unstructured remarks only match verbatim, including their source.
function chimeKey(block: PromptBlock): string {
  const remarks = block.text
    .replace(/^The [^\n]+ Warden chimed in[^\n]*:\n/, '')
    .split('\n')
    .map((line) => line.replace(/^- /, ''));
  const p = parseWardenPointer(remarks);
  const target =
    p.relevant && !p.unparsed
      ? [p.shape, p.pointer, p.where, p.candidates?.map(({ name, where }) => [name, where])]
      : remarks;
  return computeHash(JSON.stringify([block.source, target]));
}

// ---------------------------------------------------------------------------
// Thread State shape — the materialized view (~200-500 tokens)
// ---------------------------------------------------------------------------

/**
 * Record of a layer injection — what the session has already seen.
 * Used by the FlowOrchestrator to compute deltas (only send what changed).
 */
export interface InjectedLayerRecord {
  /** Layer ID. */
  id: string;
  /** Content hash at injection time. If the layer's hash differs now, re-inject. */
  hash: string;
  /** Timestamp of injection. */
  injectedAt: number;
}

export interface ThreadState {
  /** Recent activity descriptions (ring buffer, max 10) */
  recentActivity: string[];
  /** Layer IDs currently in context (convenience — derived from injectedLayers). */
  inContext: string[];
  /**
   * Full injection ledger — tracks what the session has seen, with hashes.
   * Pre-message hooks diff against this to compute deltas.
   * Post-action hooks read this to understand the session's context window.
   */
  injectedLayers: InjectedLayerRecord[];
  /** Active flags (e.g., "security-concern-active", "cross-module") */
  flags: string[];
  /** Timestamp of last update */
  lastUpdated: number;
}

/** Fresh empty state — must be a function to avoid shared array references. */
function emptyState(): ThreadState {
  return {
    recentActivity: [],
    inContext: [],
    injectedLayers: [],
    flags: [],
    lastUpdated: 0,
  };
}

const MAX_RECENT_ACTIVITY = 10;

/** Render signal content for activity: strings as-is, objects as bounded JSON, never "[object Object]". */
function describeContent(content: unknown, max = 80): string {
  if (typeof content === 'string') return content.slice(0, max);
  if (content === undefined || content === null) return String(content);
  try {
    return JSON.stringify(content).slice(0, max);
  } catch {
    return String(content).slice(0, max);
  }
}

// ---------------------------------------------------------------------------
// Librarian
// ---------------------------------------------------------------------------

/** The Librarian's thread-state layer. The id is reserved: settings never define a layer with it. */
export const THREAD_STATE_LAYER_ID = 'thread-state';

export interface LibrarianConfig {
  /** The thread's signal bus to subscribe to. */
  signals: SignalBus;
  /** The thread's context stack (to read layer IDs). */
  stack: ContextStack;
  /** ID for the thread-state layer. Defaults to "thread-state". */
  layerId?: string;
  /** Whether the layer starts on the stack, where the executor's assembly reads it. Default true. */
  delivered?: boolean;
}

export class Librarian {
  private _state: ThreadState;
  private _layer: ContextLayer;
  private _stack: ContextStack;
  private _unsubscribe: (() => void) | null = null;

  constructor(config: LibrarianConfig) {
    this._state = { ...emptyState(), lastUpdated: Date.now() };
    this._stack = config.stack;

    // Create the thread-state layer — always warm
    const layerId = config.layerId ?? THREAD_STATE_LAYER_ID;
    this._layer = new ContextLayer({
      id: layerId,
      prompt:
        'Current thread state. Use this to determine what the thread is working on, what context is loaded, and what flags are active.',
      // Generated per-thread state, whatever id the configuration chose for it.
      segment: 'thread-knowledge',
      // It changes nearly every turn: sent with the turn, never held in a session's standing context.
      perTurn: true,
    });

    // Set initial content
    this._writeLayer();

    // Add to stack at position 0 (highest priority)
    if (config.delivered !== false) config.stack.addLayer(this._layer, 0);

    // Subscribe to ALL signals
    this._unsubscribe = config.signals.onAny((signal) => {
      this._reconcile(signal);
    });
  }

  /** Current thread state (read-only snapshot). */
  get state(): Readonly<ThreadState> {
    return this._state;
  }

  /** The thread-state layer. */
  get layer(): ContextLayer {
    return this._layer;
  }

  /**
   * Whether the executor's assembly reads thread-state: on the stack while something wraps the
   * thread (layers, decision roles, Wardens), off it for an unwrapped thread. The state is kept
   * either way; the Wardens read it from the layer, not the stack.
   */
  setDelivered(on: boolean): void {
    const present = this._stack.getLayer(this._layer.id) === this._layer;
    if (on && !present) this._stack.addLayer(this._layer, 0);
    else if (!on && present) this._stack.removeLayer(this._layer.id);
  }

  /** Stop listening to signals. */
  dispose(): void {
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
  }

  // -----------------------------------------------------------------------
  // Signal reconciliation — the core reducer
  // -----------------------------------------------------------------------

  private _reconcile(signal: Signal): void {
    const { kind, content, source } = signal;

    // Route signal to the appropriate reducer
    switch (kind) {
      case 'dispatch':
        this._handleDispatch(content as any);
        break;

      case 'tool_observation':
        if (source === 'flow-orchestrator') this._handleGuardObservation(content as any);
        // A subagent's own call belongs to its thread, not this thread's state.
        else if (!(content as { subagent?: unknown } | undefined)?.subagent)
          this._handleToolObservation(content as any);
        break;

      case 'context_loaded':
        this._handleContextLoaded(content as any);
        break;

      case 'context_evicted':
        this._handleContextEvicted(content as any);
        break;

      case 'security_concern':
        this._addFlag('security-concern-active');
        this._pushActivity(`Security: ${describeContent(content)}`);
        break;

      case 'correction':
        this._pushActivity(`Correction from ${source}: ${describeContent(content)}`);
        break;

      case 'guard_finding':
        this._pushActivity(`Advisory from ${source}: ${describeContent(content)}`);
        break;

      case 'architecture_observation':
        if (describeContent(content, 400).toLowerCase().includes('cross-module')) {
          this._addFlag('cross-module');
        }
        this._pushActivity(`Architecture: ${describeContent(content)}`);
        break;

      case 'warden_learning': {
        const data = content as
          | { domain?: string; decision?: string; revision?: number; reason?: string }
          | undefined;
        const rev = data?.revision !== undefined ? ` rev ${data.revision}` : '';
        const why = data?.reason ? ` (${String(data.reason).slice(0, 60)})` : '';
        this._pushActivity(
          `Learning (${data?.domain ?? '?'}): ${data?.decision ?? '?'}${rev}${why}`,
        );
        break;
      }

      default:
        // Unknown signal kinds just get logged as activity
        this._pushActivity(`[${kind}] ${describeContent(content)}`);
        break;
    }

    this._state.lastUpdated = Date.now();
    this._writeLayer();
  }

  // -----------------------------------------------------------------------
  // Per-signal-kind handlers
  // -----------------------------------------------------------------------

  private _handleDispatch(data: {
    agentId?: string;
    payload?: string;
    ok?: boolean;
    error?: string;
  }): void {
    if (!data) return;
    const target = data.agentId ?? 'agent';
    const on = data.payload ? ` on ${String(data.payload).slice(0, 50)}` : '';
    const desc =
      data.ok === false
        ? `Failed: ${target}${on} (${String(data.error ?? 'unknown error').slice(0, 80)})`
        : `Dispatched: ${target}${on}`;
    this._pushActivity(desc);
  }

  private _handleGuardObservation(data?: {
    guardOutcomes?: Array<{
      domain?: string;
      outcome?: unknown;
      findings?: number;
      noComment?: boolean;
    }>;
  }): void {
    if (!Array.isArray(data?.guardOutcomes)) {
      this._pushActivity('Guard review: outcome not recorded');
      return;
    }
    if (data.guardOutcomes.length === 0) {
      this._pushActivity('Guard review: no domains checked');
      return;
    }
    // Shared activity carries outcome metadata, not private guard inputs or error payloads.
    for (const outcome of data.guardOutcomes) {
      // Silence is not activity: a guard that answered NO_COMMENT adds nothing to the shared state.
      if (outcome?.noComment === true) continue;
      const domain = typeof outcome?.domain === 'string' ? outcome.domain.slice(0, 60) : 'unknown';
      const parsed = parseCallOutcome(outcome?.outcome, GUARD_CHECK_RESULTS);
      const status = parsed ? callOutcomeLabel(parsed) : 'outcome not recorded';
      const count =
        parsed?.status === 'answered' &&
        Number.isSafeInteger(outcome.findings) &&
        outcome.findings! >= 0
          ? `; ${outcome.findings} findings`
          : '';
      this._pushActivity(`Guard (${domain}): ${status}${count}`);
    }
  }

  private _handleToolObservation(data: {
    tool?: string;
    input?: any;
    inputSummary?: string;
    ok?: boolean;
    output?: any;
  }): void {
    if (!data) return;
    const tool = data.tool ?? 'unknown';
    let target = '';
    if (data.input?.file_path) target = ` ${data.input.file_path}`;
    else if (data.input?.command) target = ` ${String(data.input.command).slice(0, 60)}`;
    else if (data.input?.pattern) target = ` ${data.input.pattern}`;
    else if (typeof data.inputSummary === 'string') target = ` ${data.inputSummary.slice(0, 60)}`;
    const status = data.ok === false ? ' (failed)' : '';

    this._pushActivity(`${tool}${target}${status}`);
  }

  private _handleContextLoaded(data: { layerId?: string; hash?: string }): void {
    if (!data?.layerId) return;

    const record: InjectedLayerRecord = {
      id: data.layerId,
      hash: data.hash ?? '',
      injectedAt: Date.now(),
    };

    // Upsert — replace existing record for this layer (re-injection with new hash)
    const idx = this._state.injectedLayers.findIndex((r) => r.id === data.layerId);
    if (idx !== -1) {
      this._state.injectedLayers[idx] = record;
    } else {
      this._state.injectedLayers.push(record);
    }

    // Keep convenience array in sync
    this._state.inContext = this._state.injectedLayers.map((r) => r.id);
  }

  private _handleContextEvicted(data: { layerId?: string }): void {
    if (!data?.layerId) return;
    this._state.injectedLayers = this._state.injectedLayers.filter((r) => r.id !== data.layerId);
    this._state.inContext = this._state.injectedLayers.map((r) => r.id);
  }

  // Transient per executor context. Pointer identities never enter the agent's context layer.
  private readonly _deliveredPointers = new Map<string, string | undefined>();

  rememberChimes(blocks: readonly PromptBlock[], dispatchId?: string): void {
    for (const block of blocks) {
      if (block.segment !== 'domain-knowledge' || block.placement !== 'after-message') continue;
      const key = chimeKey(block);
      this._deliveredPointers.delete(key);
      this._deliveredPointers.set(key, dispatchId);
      if (this._deliveredPointers.size > 200) {
        const oldest = this._deliveredPointers.keys().next().value;
        if (oldest !== undefined) this._deliveredPointers.delete(oldest);
      }
    }
  }

  newChimes(blocks: readonly PromptBlock[], pending: readonly PromptBlock[]): PromptBlock[] {
    const seen = new Set([...this._deliveredPointers.keys(), ...pending.map(chimeKey)]);
    return blocks.filter((block) => {
      const key = chimeKey(block);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private _ledgerEpoch = 0;

  /** Advances each time the ledger is cleared, so a turn can tell its session was compacted while it ran. */
  get ledgerEpoch(): number {
    return this._ledgerEpoch;
  }

  /**
   * Clear the injection ledger — used when the session's context is reset
   * (e.g., Claude Code auto-compaction, Codex session restart). After a
   * reset the session no longer holds previously-injected layers, so the
   * next turn must re-inject from scratch.
   *
   * Returns the list of layer IDs that were cleared (for caller-side
   * invalidation reporting).
   */
  clearInjectionLedger(startedDispatch?: string): string[] {
    this._ledgerEpoch++;
    // The provider reports a fresh session at settlement. Keep only receipts already
    // earned by that first dispatch. A compaction preserves none.
    for (const [key, dispatch] of this._deliveredPointers)
      if (!startedDispatch || dispatch !== startedDispatch) this._deliveredPointers.delete(key);
    const cleared = this._state.injectedLayers.map((r) => r.id);
    this._state.injectedLayers = [];
    this._state.inContext = [];
    this._state.lastUpdated = Date.now();
    this._writeLayer();
    return cleared;
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  private _pushActivity(desc: string): void {
    this._state.recentActivity.push(desc);
    if (this._state.recentActivity.length > MAX_RECENT_ACTIVITY) {
      this._state.recentActivity.shift();
    }
  }

  private _addFlag(flag: string): void {
    if (!this._state.flags.includes(flag)) {
      this._state.flags.push(flag);
    }
  }

  /** Serialize state to JSON and write to the layer. */
  /**
   * The layer is what agents read: the delivery ledger (hashes) and the update time are
   * bookkeeping that would change the text on every commit, so they stay in `state` only.
   */
  private _writeLayer(): void {
    const { injectedLayers: _ledger, lastUpdated: _updated, ...visible } = this._state;
    this._layer.set(JSON.stringify(visible, null, 2));
  }
}
