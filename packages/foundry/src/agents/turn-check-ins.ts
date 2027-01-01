/**
 * @atlas
 * @kind service
 * @partOf feature:wardens
 */
import type { NativeSteer, PromptBlock, Thread } from '@inixiative/foundry-core';
import { chorusDomainCountLimit } from '@inixiative/integrations/contracts';
import { foundryOperation } from '../turns/tool-gate';
import type { ChorusSettings } from '../viewer/config';
import type { CheckInEvidence } from './chorus-moment';
import type { Librarian } from './librarian';
import type { ToolObservation } from './tool-activity';

type CheckInTurn = {
  thread: Thread;
  turnId: string | null;
  dispatchId: string;
  ask: string;
  settings?: ChorusSettings;
  librarian: Librarian;
  initial: readonly PromptBlock[];
  pending: () => readonly PromptBlock[];
  defer: (notes: readonly PromptBlock[]) => void;
  request: (
    moment: string,
    evidence: CheckInEvidence,
    caller: 'agent' | 'interval',
  ) => Promise<PromptBlock[] | undefined>;
  warn: (message: string) => void;
};

const render = (notes: readonly PromptBlock[]) =>
  [
    'Foundry Warden pointers for this work. Follow the relevant documentation.',
    ...notes.map((n) => n.text),
  ].join('\n\n');

// One live executor dispatch owns the clock, the native handle and the evidence since the
// last check. Nothing takes from the guard, which still sees the entire turn independently.
export class TurnCheckIns {
  private readonly interval: number;
  private readonly asks: string[];
  private observations: ToolObservation[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight = 0;
  private active = true;
  private lastCheck = Date.now();
  private preUse = false;
  private readonly initialEpoch: number;
  private admitted = false;
  private steer?: NativeSteer;
  private uncertain: PromptBlock[] = [];
  private pendingArrival: PromptBlock[] = [];

  constructor(private readonly turn: CheckInTurn) {
    // R-2026-12-18-06: fixed 2-minute timed check-ins are off by default; keep agent-initiated pulls unless opted in.
    this.interval = turn.settings?.checkIn?.intervalMs ?? 0;
    this.asks = [turn.ask];
    this.initialEpoch = turn.librarian.ledgerEpoch;
  }

  bind(steer: NativeSteer): void {
    this.steer = steer;
    if (this.active && this.pendingArrival.length > 0) {
      const arriving = this.pendingArrival.splice(0);
      void this.deliverNotes(arriving, this.turn.librarian.ledgerEpoch).catch((error) =>
        this.turn.warn(`Warden steer failed: ${String(error)}`),
      );
    }
  }

  /**
   * Delivers turn-start `chorus.advise` chimes that arrived after the turn already began running
   * (`delivery: "steer"` default): steers immediately when a steer handle is bound, holds until
   * `bind()` if the executor is still spinning up, or defers to the next turn if closed or `next-turn`.
   */
  deliverArrival(notes: readonly PromptBlock[]): void {
    const fresh = this.turn.librarian.newChimes(notes, [
      ...this.turn.initial,
      ...this.turn.pending(),
      ...this.uncertain,
      ...this.pendingArrival,
    ]);
    if (!fresh.length) return;
    if (!this.active) {
      this.turn.defer(fresh);
      return;
    }
    if (!this.steer && this.turn.settings?.delivery !== 'next-turn') {
      this.pendingArrival.push(...fresh);
      return;
    }
    void this.deliverNotes(fresh, this.turn.librarian.ledgerEpoch).catch((error) =>
      this.turn.warn(`Warden steer failed: ${String(error)}`),
    );
  }

  addAsk(text: string): void {
    this.asks.push(text);
  }

  // A tool call proves the executor received the initial turn. Preparing it alone does not.
  private admit(): void {
    if (this.admitted || this.initialEpoch !== this.turn.librarian.ledgerEpoch) return;
    this.admitted = true;
    this.turn.librarian.rememberChimes(this.turn.initial, this.turn.dispatchId);
  }

  observe(o: ToolObservation): void {
    if (!this.active) return;
    this.admit();
    const operation = foundryOperation(o.tool) ?? o.tool;
    if (
      operation === 'foundry_check_in' ||
      operation === 'secret_scratch' ||
      operation === 'secret_pipe'
    )
      return;
    // Keep the dimensions of the work, never file contents or raw tool results.
    const input: Record<string, unknown> = {};
    for (const key of ['file_path', 'path', 'pattern', 'description', 'query']) {
      const value = o.input[key];
      if (typeof value === 'string') input[key] = value.slice(0, 500);
    }
    this.observations.push({ tool: o.tool, filesAffected: o.filesAffected, input, ok: o.ok });
    if (this.observations.length > chorusDomainCountLimit) this.observations.shift();
    this.schedule();
  }

  private schedule(): void {
    if (!this.active || !this.interval || this.timer || this.inFlight || !this.observations.length)
      return;
    if (this.preUse && this.turn.settings?.delivery === 'wait') return;
    const delay = Math.max(0, this.interval - (Date.now() - this.lastCheck));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run().catch((error) => this.turn.warn(`Warden check-in failed: ${String(error)}`));
    }, delay);
    this.timer.unref();
  }

  // On workers with a pre-use gate, wait mode asks at the first allowed call due for a
  // check. Other workers receive a steer or a deferred note. Never delay an explicit pull.
  async atCall(tool: string, signal?: AbortSignal): Promise<string | undefined> {
    if (this.turn.settings?.delivery !== 'wait' || !this.active || !this.interval) return;
    this.preUse = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (
      this.inFlight ||
      !this.observations.length ||
      signal?.aborted ||
      Date.now() - this.lastCheck < this.interval ||
      (foundryOperation(tool) ?? tool) === 'foundry_check_in'
    )
      return;
    return this.run(undefined, { signal });
  }

  async pull(moment: string): Promise<string | undefined> {
    // A native steer may be waiting for the executor to finish its tool call. A pull
    // must be able to answer that call independently. Each request takes its own snapshot.
    if (!this.active) return;
    this.admit();
    return this.run(moment);
  }

  private async run(
    question?: string,
    gate?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.inFlight++;
    try {
      return await this.check(question, gate);
    } finally {
      this.inFlight--;
      this.lastCheck = Date.now();
      this.schedule();
    }
  }

  private async check(
    question?: string,
    gate?: { signal?: AbortSignal },
  ): Promise<string | undefined> {
    const { thread, turnId, librarian } = this.turn;
    const epoch = librarian.ledgerEpoch;
    const observations = this.observations.splice(0);
    const plan = thread.meta.plan;
    const moment = [
      question ??
        'Which existing systems or patterns does this new activity touch? Point to the relevant documentation for the work in scope.',
      ...(plan
        ? plan.outcomes.filter((o) => o.status === 'doing').map((o) => `In progress: ${o.text}`)
        : []),
    ].join('\n');
    const notes = await this.turn.request(
      moment,
      {
        sourceThreadId: thread.id,
        earlier: { messages: [...this.asks], dropped: 0 },
        activity: { turnId, observations },
      },
      question ? 'agent' : 'interval',
    );
    if (!this.active || epoch !== librarian.ledgerEpoch) return;
    if (!notes) return;
    const fresh = question
      ? notes
      : librarian.newChimes(notes, [
          ...this.turn.pending(),
          ...this.uncertain,
          ...this.pendingArrival,
        ]);
    if (!fresh.length)
      return question ? 'No Warden pointed to additional documentation.' : undefined;
    if (question || (gate && !gate.signal?.aborted)) {
      librarian.rememberChimes(fresh, this.turn.dispatchId);
      return render(fresh);
    }
    await this.deliverNotes(fresh, epoch, gate?.signal?.aborted);
  }

  private async deliverNotes(
    fresh: readonly PromptBlock[],
    epoch: number,
    aborted?: boolean,
  ): Promise<void> {
    const { librarian, settings } = this.turn;
    if (settings?.delivery !== 'next-turn' && this.steer?.push && !aborted) {
      const result = await this.steer
        .push(render(fresh))
        .catch(() => ({ outcome: 'unknown' as const }));
      if (result.outcome === 'ignored') {
        this.turn.defer(fresh);
        return;
      }
      if (epoch !== librarian.ledgerEpoch) return;
      if (result.outcome === 'steered') librarian.rememberChimes(fresh, this.turn.dispatchId);
      // An uncertain write must not be sent again, and never counts as delivered.
      if (result.outcome === 'unknown')
        this.uncertain = [...this.uncertain, ...fresh].slice(-chorusDomainCountLimit);
      return;
    }
    this.turn.defer(fresh);
  }

  close(): void {
    this.active = false;
    clearTimeout(this.timer);
    this.steer = undefined;
    if (this.pendingArrival.length > 0) {
      this.turn.defer(this.pendingArrival.splice(0));
    }
  }
}
