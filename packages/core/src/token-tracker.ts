/**
 * @atlas
 * @kind service
 * @partOf feature:usage
 */
import { sumTokenCounts, type TokenCounts, totalTokenCount } from './token-counts';

// ---------------------------------------------------------------------------
// Token & Cost Tracking
// ---------------------------------------------------------------------------

/**
 * Accumulated token usage with estimated cost.
 */
export interface TokenUsage extends TokenCounts {
  readonly input: number;
  readonly output: number;
  readonly total: number;
  readonly estimatedCost: number;
}

/**
 * What a usage entry or window reading is for, beyond the built-in dimensions: e.g. a replay's
 * `fixtureId`, `arm`, `runId` and `role`. Filters match on these keys exactly.
 */
export type UsageAttribution = Readonly<Record<string, string>>;

/**
 * A single recorded usage entry — one LLM call (for a native session, one turn).
 */
export interface UsageEntry {
  readonly timestamp: number;
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  readonly agentId?: string;
  readonly threadId?: string;
  readonly spanId?: string;
  /**
   * The subscription login the call ran on, by a non-secret id: a Kingdom Integration id, or a
   * local label (`local`, `setup-token:<sha256 prefix>`). Never the credential itself.
   */
  readonly integrationId?: string;
  readonly attribution?: UsageAttribution;
  readonly tokens: Readonly<TokenCounts>;
  readonly cost: number;
  /** False means cost is an unpriced subtotal, not a zero-price acknowledgment. */
  readonly costKnown?: boolean;
  readonly cached?: boolean;
}

/**
 * One reading of a subscription login's usage windows (percent used per window id, e.g.
 * `five_hour`), taken over the provider's control channel, not a model call. A window covers the
 * whole login, so its growth between two readings is an upper bound on what the calls between them
 * spent.
 */
/** One usage window in a reading. */
export interface UsageWindow {
  /** 0–100. */
  readonly usedPercent: number;
  /** When the window resets (epoch ms); a different value in a later reading means it reset. */
  readonly resetsAt?: number;
  readonly windowMinutes?: number;
}

export interface WindowReading {
  /** When the provider observed it (epoch ms). */
  readonly timestamp: number;
  readonly provider: string;
  readonly integrationId?: string;
  /** Where in the work it was taken, e.g. `before`, `after`, `gate`. */
  readonly phase: string;
  /** How it was read, e.g. `session` (the work's own session) or `probe` (a separate one). */
  readonly source: string;
  readonly windows: Readonly<Record<string, UsageWindow>>;
  /** The provider reports ordinary usage blocked. Absent means not reported. */
  readonly blocked?: boolean;
  /** The provider's reason label when a limit is reached. */
  readonly reachedType?: string;
  readonly plan?: string;
  readonly attribution?: UsageAttribution;
}

/**
 * Selects entries and readings: every given field must match, and every given attribution key.
 * Window readings carry no model, effort, agent, thread or span, so only `provider`,
 * `integrationId` and `attribution` select them.
 */
export interface UsageFilter {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly agentId?: string;
  readonly threadId?: string;
  readonly spanId?: string;
  readonly integrationId?: string;
  readonly attribution?: UsageAttribution;
}

/** The usage a filter selects: its calls, their totals and the window readings, as recorded. */
export interface UsageRecord {
  readonly calls: number;
  readonly totals: TokenUsage;
  readonly entries: ReadonlyArray<UsageEntry>;
  readonly windowReadings: ReadonlyArray<WindowReading>;
}

/** Two readings of one reset time this far apart are different windows (reset times jitter). */
const RESET_TOLERANCE_MS = 60_000;

/**
 * Growth per window id present in both readings, in percentage points (2 decimals). A window
 * whose reset time moved between the readings reset in between: its growth is unknown, so it is
 * listed under `reset` instead of `delta`.
 */
export function windowDelta(
  before: WindowReading['windows'],
  after: WindowReading['windows'],
): { delta: Record<string, number>; reset: string[] } {
  const delta: Record<string, number> = {};
  const reset: string[] = [];
  for (const [id, a] of Object.entries(after)) {
    const b = before[id];
    if (!b) continue;
    if (
      b.resetsAt !== undefined &&
      a.resetsAt !== undefined &&
      Math.abs(a.resetsAt - b.resetsAt) > RESET_TOLERANCE_MS
    )
      reset.push(id);
    else delta[id] = Number((a.usedPercent - b.usedPercent).toFixed(2));
  }
  return { delta, reset };
}

const attributionMatches = (
  attribution: UsageAttribution | undefined,
  want: UsageAttribution | undefined,
): boolean => !want || Object.entries(want).every(([key, value]) => attribution?.[key] === value);

/**
 * Per-model pricing: cost in dollars per 1 million tokens.
 */
export interface ModelPricing {
  readonly inputPer1M: number;
  readonly outputPer1M: number;
  /** Cache reads; default a tenth of input. */
  readonly cacheReadPer1M?: number;
  /** Cache writes (5-minute); default 1.25x input. */
  readonly cacheWritePer1M?: number;
}

/**
 * Nested cost table: provider -> model -> pricing.
 */
export interface CostTable {
  readonly [provider: string]: {
    readonly [model: string]: ModelPricing;
  };
}

/**
 * Budget enforcement configuration.
 */
export interface BudgetConfig {
  /** Maximum total tokens (input + output + cache reads/writes) before budget is exceeded. */
  readonly maxTokens?: number;
  /** Maximum cost in dollars before budget is exceeded. */
  readonly maxCost?: number;
  /** Percentage (0-1) of budget at which to emit a warning. Default 0.8. */
  readonly warnAt?: number;
  /** Percentage (0-1) of budget at which to throw / halt. Default 1.0. */
  readonly haltAt?: number;
}

/**
 * Current budget status snapshot.
 */
export interface BudgetStatus {
  readonly usedTokens: number;
  readonly usedCost: number;
  readonly limitTokens: number | undefined;
  readonly limitCost: number | undefined;
  readonly percentage: number;
  readonly warning: boolean;
  readonly exceeded: boolean;
}

/**
 * Breakdown row used inside UsageSummary.
 */
export interface UsageBreakdown extends TokenCounts {
  readonly key: string;
  readonly input: number;
  readonly output: number;
  readonly total: number;
  readonly cost: number;
  readonly calls: number;
}

/**
 * Full summary across all dimensions.
 */
export interface UsageSummary {
  /** Disjoint input/output/cache totals; tags live on recent entries. */
  readonly tokens: Readonly<TokenCounts>;
  readonly totalInput: number;
  readonly totalOutput: number;
  readonly totalTokens: number;
  readonly totalCost: number;
  readonly totalCalls: number;
  readonly byProvider: ReadonlyArray<UsageBreakdown>;
  readonly byModel: ReadonlyArray<UsageBreakdown>;
  readonly byAgent: ReadonlyArray<UsageBreakdown>;
  readonly byThread: ReadonlyArray<UsageBreakdown>;
  readonly budget: BudgetStatus;
}

// ---------------------------------------------------------------------------
// Default cost table. Anthropic: first-party API list prices per 1M tokens, as published at
// https://platform.claude.com/docs/en/about-claude/pricing (read 2026-11-11; the 5.6
// models, 2026-12-29; cache writes are the 5-minute rate, 1.25x input). Haiku 5.5 is its rate up to
// 100K-token prompts.
// ---------------------------------------------------------------------------

export const DEFAULT_COST_TABLE: CostTable = {
  anthropic: {
    'claude-fable-5-2': { inputPer1M: 8, outputPer1M: 40, cacheReadPer1M: 0.2 },
    'claude-fable-5-1': { inputPer1M: 10, outputPer1M: 50, cacheReadPer1M: 0.25 },
    'claude-fable-5': { inputPer1M: 10, outputPer1M: 50 },
    'claude-opus-5-6': { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2 },
    'claude-opus-5-5': { inputPer1M: 4, outputPer1M: 20, cacheReadPer1M: 0.2 },
    'claude-opus-5': { inputPer1M: 5, outputPer1M: 25 },
    'claude-opus-4-8': { inputPer1M: 5, outputPer1M: 25 },
    'claude-sonnet-5-6': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1 },
    'claude-sonnet-5-5': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1 },
    'claude-sonnet-5': { inputPer1M: 2, outputPer1M: 10 },
    'claude-haiku-5-5': { inputPer1M: 0.1, outputPer1M: 0.5 },
    'claude-haiku-4-5': { inputPer1M: 1, outputPer1M: 5 },
    'claude-opus-4-7': { inputPer1M: 5, outputPer1M: 25 },
    'claude-opus-4-6': { inputPer1M: 5, outputPer1M: 25 },
    'claude-sonnet-4-6': { inputPer1M: 3, outputPer1M: 15 },
    'claude-haiku-4-5-20251001': { inputPer1M: 1, outputPer1M: 5 },
  },
  openai: {
    'gpt-5.4': { inputPer1M: 2.5, outputPer1M: 15 },
    'gpt-5.4-mini': { inputPer1M: 0.75, outputPer1M: 4.5 },
    'gpt-5.3-codex': { inputPer1M: 1.75, outputPer1M: 14 },
    'o4-mini': { inputPer1M: 1.1, outputPer1M: 4.4 }, // retired Feb 2026 — kept for historical cost tracking
  },
  gemini: {
    // Standard Paid Tier list rates at https://ai.google.dev/gemini-api/docs/pricing (read 2026-11-20).
    // Intro rates active through 2026-11-30 for 4 Argon ($4/$20/$0.20 after) and 2026-12-31 for
    // 3.8/3.6 Flash ($1.50/$7.50/$0.15 after). Output rates include thinking tokens.
    'gemini-4-argon': { inputPer1M: 2, outputPer1M: 10, cacheReadPer1M: 0.1 },
    'gemini-3.8-flash': { inputPer1M: 0.75, outputPer1M: 3.75, cacheReadPer1M: 0.075 },
    'gemini-3.6-flash': { inputPer1M: 0.75, outputPer1M: 3.75, cacheReadPer1M: 0.075 },
    'gemini-3.5-flash-lite': { inputPer1M: 0.3, outputPer1M: 2.5, cacheReadPer1M: 0.03 },
    'gemini-3.1-pro-preview': { inputPer1M: 2, outputPer1M: 12 },
    'gemini-3-flash-preview': { inputPer1M: 0.5, outputPer1M: 3 },
    'gemini-3.1-flash-lite-preview': { inputPer1M: 0.25, outputPer1M: 1.5 },
  },
  meta: {
    // The -contributor ids are the same models, ~21x cheaper because Meta trains
    // on the traffic. Tracking both makes the saving show up next to what bought it.
    'muse-spark-1.3': { inputPer1M: 1.25, outputPer1M: 4.25 },
    'muse-spark-1.3-contributor': { inputPer1M: 0.1, outputPer1M: 0.2 },
    'muse-spark-1.2': { inputPer1M: 1.25, outputPer1M: 4.25 },
    'muse-spark-1.2-contributor': { inputPer1M: 0.1, outputPer1M: 0.2 },
    'muse-spark-1.1': { inputPer1M: 1.25, outputPer1M: 4.25 },
  },
};

/**
 * A model's price: its own provider's row, else the same model id under any provider. A Claude
 * model run through the Claude Code login (provider `claude-code` or a decision host) is priced at
 * its API list price: an API-equivalent cost, not what a subscription bills.
 */
export function modelPricing(
  table: CostTable,
  provider: string,
  model: string,
): ModelPricing | undefined {
  const own = table[provider]?.[model];
  if (own) return own;
  for (const rows of Object.values(table)) if (rows[model]) return rows[model];
  return undefined;
}

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------

/** Heuristic patterns that indicate source code rather than prose. */
const CODE_SIGNALS =
  /[{}();=]|=>|function\s|import\s|export\s|const\s|let\s|var\s|class\s|def\s|return\s/;

/**
 * Estimate the number of tokens in `text` without a full tokenizer.
 *
 * Strategy:
 * - Detect whether the text is predominantly code or natural language.
 * - For code, use ~0.4 tokens per character (code is denser).
 * - For prose, use ~0.75 tokens per whitespace-delimited word.
 * - Falls back gracefully for empty / tiny strings.
 *
 * This is intentionally fast — no WASM, no external deps — but
 * meaningfully more accurate than the naive `Math.ceil(len / 4)`.
 */
export function estimateTokens(text: string, _model?: string): number {
  if (!text) return 0;

  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;

  // Sample up to the first 2000 chars for the code-detection heuristic
  const sample = trimmed.slice(0, 2000);
  const isCode = CODE_SIGNALS.test(sample);

  if (isCode) {
    // Code: roughly 0.4 tokens per character
    return Math.max(1, Math.ceil(trimmed.length * 0.4));
  }

  // Prose: roughly 0.75 tokens per word
  const words = trimmed.split(/\s+/).length;
  return Math.max(1, Math.ceil(words * 0.75));
}

// ---------------------------------------------------------------------------
// TokenTracker
// ---------------------------------------------------------------------------

type EventHandler = (status: BudgetStatus) => void;

export class TokenTracker {
  private readonly _entries: UsageEntry[] = [];
  private readonly _windowReadings: WindowReading[] = [];
  private readonly _costTable: CostTable;
  private readonly _budget: BudgetConfig;
  private readonly _warningHandlers: EventHandler[] = [];
  private readonly _exceededHandlers: EventHandler[] = [];

  /** Tracks whether a warning has already been emitted for this budget cycle. */
  private _warningEmitted = false;

  constructor(opts?: { costTable?: CostTable; budget?: BudgetConfig }) {
    this._costTable = opts?.costTable ?? DEFAULT_COST_TABLE;
    this._budget = opts?.budget ?? {};
  }

  // -----------------------------------------------------------------------
  // Recording
  // -----------------------------------------------------------------------

  /**
   * Record a token usage entry. Automatically computes cost from the cost
   * table and timestamps the entry. Returns the full entry.
   *
   * Throws if budget.haltAt is exceeded (when configured).
   */
  record(entry: Omit<UsageEntry, 'timestamp' | 'cost'>): UsageEntry {
    const pricing = modelPricing(this._costTable, entry.provider, entry.model);
    const cost = pricing ? this._computeCost(pricing, entry.tokens, entry.cached) : 0;

    const full: UsageEntry = {
      ...entry,
      timestamp: Date.now(),
      cost,
      costKnown: !!pricing,
    };

    this._entries.push(full);
    this._checkBudget();
    return full;
  }

  /**
   * Record a reading of a login's usage windows. It spends nothing, so no budget is checked.
   * `timestamp` defaults to now.
   */
  recordWindows(reading: Omit<WindowReading, 'timestamp'> & { timestamp?: number }): WindowReading {
    const full: WindowReading = { ...reading, timestamp: reading.timestamp ?? Date.now() };
    this._windowReadings.push(full);
    return full;
  }

  // -----------------------------------------------------------------------
  // Queries
  // -----------------------------------------------------------------------

  /** Every entry the filter selects, in recording order. */
  entries(filter: UsageFilter = {}): ReadonlyArray<UsageEntry> {
    return this._entries.filter(
      (e) =>
        (filter.provider === undefined || e.provider === filter.provider) &&
        (filter.model === undefined || e.model === filter.model) &&
        (filter.effort === undefined || e.effort === filter.effort) &&
        (filter.agentId === undefined || e.agentId === filter.agentId) &&
        (filter.threadId === undefined || e.threadId === filter.threadId) &&
        (filter.spanId === undefined || e.spanId === filter.spanId) &&
        (filter.integrationId === undefined || e.integrationId === filter.integrationId) &&
        attributionMatches(e.attribution, filter.attribution),
    );
  }

  /** Every window reading the filter selects (by provider, integrationId and attribution). */
  windowReadings(filter: UsageFilter = {}): ReadonlyArray<WindowReading> {
    return this._windowReadings.filter(
      (r) =>
        (filter.provider === undefined || r.provider === filter.provider) &&
        (filter.integrationId === undefined || r.integrationId === filter.integrationId) &&
        attributionMatches(r.attribution, filter.attribution),
    );
  }

  /** The calls, totals and window readings a filter selects, as one record. */
  usageRecord(filter: UsageFilter = {}): UsageRecord {
    const entries = this.entries(filter);
    return {
      calls: entries.length,
      totals: this._aggregate(entries),
      entries,
      windowReadings: this.windowReadings(filter),
    };
  }

  get totalTokens(): TokenUsage {
    return this._aggregate(this._entries);
  }

  byProvider(provider: string): TokenUsage {
    return this._aggregate(this._entries.filter((e) => e.provider === provider));
  }

  byModel(model: string): TokenUsage {
    return this._aggregate(this._entries.filter((e) => e.model === model));
  }

  byAgent(agentId: string): TokenUsage {
    return this._aggregate(this._entries.filter((e) => e.agentId === agentId));
  }

  byThread(threadId: string): TokenUsage {
    return this._aggregate(this._entries.filter((e) => e.threadId === threadId));
  }

  // -----------------------------------------------------------------------
  // Budget
  // -----------------------------------------------------------------------

  get budgetStatus(): BudgetStatus {
    return this._buildBudgetStatus();
  }

  // -----------------------------------------------------------------------
  // History & summary
  // -----------------------------------------------------------------------

  /** Return the most recent entries (default 50). */
  recent(limit = 50): ReadonlyArray<UsageEntry> {
    return this._entries.slice(-limit);
  }

  /** Full usage summary across all dimensions. */
  summary(): UsageSummary {
    const tokens = sumTokenCounts(this._entries.map((e) => e.tokens));
    return {
      tokens,
      totalInput: tokens.input,
      totalOutput: tokens.output,
      totalTokens: totalTokenCount(tokens),
      totalCost: this._entries.reduce((s, e) => s + e.cost, 0),
      totalCalls: this._entries.length,
      byProvider: this._groupBy('provider'),
      byModel: this._groupBy('model'),
      byAgent: this._groupBy('agentId'),
      byThread: this._groupBy('threadId'),
      budget: this._buildBudgetStatus(),
    };
  }

  /** Clear all recorded entries and window readings, and reset warning state. */
  reset(): void {
    this._entries.length = 0;
    this._windowReadings.length = 0;
    this._warningEmitted = false;
  }

  // -----------------------------------------------------------------------
  // Events
  // -----------------------------------------------------------------------

  /** Subscribe to budget warnings. Returns an unsubscribe function. */
  onWarning(handler: EventHandler): () => void {
    this._warningHandlers.push(handler);
    return () => {
      const idx = this._warningHandlers.indexOf(handler);
      if (idx !== -1) this._warningHandlers.splice(idx, 1);
    };
  }

  /** Subscribe to budget exceeded events. Returns an unsubscribe function. */
  onExceeded(handler: EventHandler): () => void {
    this._exceededHandlers.push(handler);
    return () => {
      const idx = this._exceededHandlers.indexOf(handler);
      if (idx !== -1) this._exceededHandlers.splice(idx, 1);
    };
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  private _computeCost(pricing: ModelPricing, tokens: TokenCounts, cached?: boolean): number {
    // `cached` marks a whole call served from a provider cache that reports no split.
    const input = cached ? tokens.input * 0.1 : tokens.input;
    const perToken = (count: number | undefined, per1M: number) =>
      ((count ?? 0) / 1_000_000) * per1M;
    return (
      perToken(input, pricing.inputPer1M) +
      perToken(tokens.output, pricing.outputPer1M) +
      perToken(tokens.cacheRead, pricing.cacheReadPer1M ?? pricing.inputPer1M * 0.1) +
      perToken(tokens.cacheWrite, pricing.cacheWritePer1M ?? pricing.inputPer1M * 1.25)
    );
  }

  private _aggregate(entries: ReadonlyArray<UsageEntry>): TokenUsage {
    const tokens = sumTokenCounts(entries.map((e) => e.tokens));
    return {
      ...tokens,
      total: totalTokenCount(tokens),
      estimatedCost: entries.reduce((sum, e) => sum + e.cost, 0),
    };
  }

  private _groupBy(field: 'provider' | 'model' | 'agentId' | 'threadId'): UsageBreakdown[] {
    const groups = new Map<string, UsageEntry[]>();
    for (const entry of this._entries) {
      const key = entry[field];
      if (key == null) continue;
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
    }
    return [...groups].map(([key, entries]) => {
      const { estimatedCost, ...tokens } = this._aggregate(entries);
      return { key, ...tokens, cost: estimatedCost, calls: entries.length };
    });
  }

  private _buildBudgetStatus(): BudgetStatus {
    const usedTokens = totalTokenCount(sumTokenCounts(this._entries.map((e) => e.tokens)));
    const usedCost = this._entries.reduce((s, e) => s + e.cost, 0);

    const limitTokens = this._budget.maxTokens;
    const limitCost = this._budget.maxCost;

    // Calculate percentage based on whichever limit is closer to being hit
    let percentage = 0;
    if (limitTokens != null && limitTokens > 0) {
      percentage = Math.max(percentage, usedTokens / limitTokens);
    }
    if (limitCost != null && limitCost > 0) {
      percentage = Math.max(percentage, usedCost / limitCost);
    }

    const warnAt = this._budget.warnAt ?? 0.8;
    const haltAt = this._budget.haltAt ?? 1.0;

    return {
      usedTokens,
      usedCost,
      limitTokens,
      limitCost,
      percentage,
      warning: percentage >= warnAt,
      exceeded: percentage >= haltAt,
    };
  }

  private _checkBudget(): void {
    const status = this._buildBudgetStatus();

    if (status.warning && !this._warningEmitted) {
      this._warningEmitted = true;
      for (const handler of [...this._warningHandlers]) {
        try {
          handler(status);
        } catch {
          // Don't let one bad handler break recording
        }
      }
    }

    if (status.exceeded) {
      for (const handler of [...this._exceededHandlers]) {
        try {
          handler(status);
        } catch {
          // Don't let one bad handler break recording
        }
      }
      throw new BudgetExceededError(status);
    }
  }
}

/**
 * Thrown when token/cost budget is exceeded (at haltAt threshold).
 */
export class BudgetExceededError extends Error {
  readonly status: BudgetStatus;

  constructor(status: BudgetStatus) {
    const parts: string[] = [];
    if (status.limitTokens != null) {
      parts.push(`${status.usedTokens}/${status.limitTokens} tokens`);
    }
    if (status.limitCost != null) {
      parts.push(`$${status.usedCost.toFixed(4)}/$${status.limitCost.toFixed(2)}`);
    }
    super(`Budget exceeded: ${parts.join(', ')} (${(status.percentage * 100).toFixed(1)}%)`);
    this.name = 'BudgetExceededError';
    this.status = status;
  }
}
