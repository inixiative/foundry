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
  request: (moment: string, evidence: CheckInEvidence) => Promise<PromptBlock[] | undefined>;
  warn: (message: string) => void;
};

const renderPointers = (notes: readonly PromptBlock[]) =>
  [
    'Foundry Warden pointers for this work. Follow the relevant documentation.',
    ...notes.map((n) => n.text),
  ].join('\n\n');

/** A check-in's answer as the agent that asked reads it. */
export const renderCheckIn = (notes: readonly PromptBlock[]): string =>
  notes.length ? renderPointers(notes) : 'No Warden pointed to additional documentation.';

const UNRECORDED_OPERATIONS: ReadonlySet<string> = new Set([
  'foundry_check_in',
  'secret_scratch',
  'secret_pipe',
]);

/**
 * Adds one call to the work a check-in tells the Wardens about, keeping the latest ones. It holds the
 * dimensions of the work, never file contents or raw tool results.
 */
export function recordWork(observations: ToolObservation[], o: ToolObservation): void {
  if (UNRECORDED_OPERATIONS.has(foundryOperation(o.tool) ?? o.tool)) return;
  const input: Record<string, unknown> = {};
  for (const key of ['file_path', 'path', 'pattern', 'description', 'query']) {
    const value = o.input[key];
    if (typeof value === 'string') input[key] = value.slice(0, 500);
  }
  observations.push({ tool: o.tool, filesAffected: o.filesAffected, input, ok: o.ok });
  if (observations.length > chorusDomainCountLimit) observations.shift();
}

// One live executor dispatch owns the native handle and the evidence since the last check-in.
// Nothing takes from the guard, which still sees the entire turn independently.
export class TurnCheckIns {
  private readonly asks: string[];
  private readonly observations: ToolObservation[] = [];
  private active = true;
  private readonly initialEpoch: number;
  private admitted = false;
  private steer?: NativeSteer;
  private uncertain: PromptBlock[] = [];
  private pendingArrival: PromptBlock[] = [];

  constructor(private readonly turn: CheckInTurn) {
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
    recordWork(this.observations, o);
  }

  /** The agent's own question, over what it has done since it last asked. */
  async pull(question: string): Promise<string | undefined> {
    if (!this.active) return;
    this.admit();
    const { thread, turnId, librarian } = this.turn;
    const epoch = librarian.ledgerEpoch;
    const observations = this.observations.splice(0);
    const doing = thread.meta.plan?.outcomes.filter((o) => o.status === 'doing') ?? [];
    const moment = [question, ...doing.map((o) => `In progress: ${o.text}`)].join('\n');
    const notes = await this.turn.request(moment, {
      sourceThreadId: thread.id,
      earlier: { messages: [...this.asks], dropped: 0 },
      activity: { turnId, observations },
    });
    if (!notes || !this.active || epoch !== librarian.ledgerEpoch) return;
    librarian.rememberChimes(notes, this.turn.dispatchId);
    return renderCheckIn(notes);
  }

  private async deliverNotes(fresh: readonly PromptBlock[], epoch: number): Promise<void> {
    const { librarian, settings } = this.turn;
    if (settings?.delivery !== 'next-turn' && this.steer?.push) {
      const result = await this.steer
        .push(renderPointers(fresh))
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
    this.steer = undefined;
    if (this.pendingArrival.length > 0) {
      this.turn.defer(this.pendingArrival.splice(0));
    }
  }
}
