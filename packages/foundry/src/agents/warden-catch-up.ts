/**
 * @atlas
 * @kind service
 * @partOf feature:wardens
 */
import { ADVICE_RESULTS, type AdviceOutcome, parseCallOutcome } from '@inixiative/foundry-core';

/** A Warden catching up is asked on at most this many user messages at once, the current one included. */
export const CATCH_UP_MAX_MESSAGES = 5;
/** And on at most about 4k tokens of them; the current message is always sent whole. */
export const CATCH_UP_MAX_CHARS = 16_000;

/** User messages a Warden missed, oldest first, and how many older ones the cap left out. */
export interface EarlierMessages {
  readonly messages: readonly string[];
  readonly dropped: number;
}

/** One journalled advice row, as `restore` reads it (`advice` phase, oldest first). */
export interface CatchUpRow {
  readonly id: string;
  readonly turnId: string | null;
  readonly record: Readonly<Record<string, unknown>>;
}

/** One Warden's answer at a moment, as the orchestrator or the journal records it. */
export interface CatchUpAnswer {
  readonly domain: string;
  readonly outcome: AdviceOutcome;
  /** The earlier user messages its call carried: how many in words, how many only counted. */
  readonly earlier?: { readonly count: number; readonly dropped: number };
}

/** What a moment's calls settled beyond each Warden's own answer. */
export interface AnsweredCallCoverage {
  /** A call sent to the whole chorus (no `domains`) was answered. */
  readonly wholeChorusAnswered: boolean;
  /** Known Wardens an answered call covered but did not answer for: they left the roster. */
  readonly leftRoster: readonly string[];
}

/**
 * Whether this answer counts as answering the message: a chime or `NO_COMMENT`. A chime the budget
 * left out did not reach the thread, so it is asked again.
 */
export const answeredMessage = ({ outcome }: CatchUpAnswer): boolean =>
  outcome.status === 'answered' && outcome.result !== 'omitted-budget';

/**
 * The cursors over a thread's user messages (Aron: "wardens should try and inject in the delta of
 * messages after their last injection"), the only place Foundry remembers domain ids, and only those
 * the hosted Chorus answered for. Each known Warden's cursor is the last user message it answered;
 * one more cursor is the chorus's as a whole, for Wardens not known yet: it starts just before the
 * first message asked and moves when a call to the whole chorus is answered. A Warden first seen in
 * an answer starts at the chorus's cursor. An answer moves its Warden's cursor only when its call
 * carried every message since that cursor, so a call sent with less (a Retry, a call built for other
 * Wardens) never skips one. Cursors only move forward. Rebuilt from the journal on restore.
 */
export class WardenCatchUp {
  /** The newest user messages' words, numbered from 1: what a call can carry as missed. */
  private _messages: { readonly seq: number; readonly text: string }[] = [];
  /** Every user message's number by its message id, so a duplicate prepare or a Retry finds its own. */
  private readonly _seqOfKey = new Map<string, number>();
  private _lastSeq = 0;
  private readonly _answered = new Map<string, number>();
  /** The whole chorus's cursor; undefined until the first message is asked. */
  private _chorus: number | undefined;

  /** Record the user message the chorus is asked on now and return its number. `key` is its message id. */
  message(text: string, key?: string): number {
    const known = key ? this._seqOfKey.get(key) : undefined;
    if (known !== undefined) return known;
    const seq = ++this._lastSeq;
    if (key) this._seqOfKey.set(key, seq);
    this._messages = [...this._messages, { seq, text }].slice(-CATCH_UP_MAX_MESSAGES);
    if (this._chorus === undefined) this._chorus = seq - 1;
    return seq;
  }

  /** The current message's number (a re-fire asks on it again); 0 before any. */
  get current(): number {
    return this._lastSeq;
  }

  /** The Wardens the chorus has answered for in this thread, each with its cursor. */
  get known(): ReadonlyMap<string, number> {
    return this._answered;
  }

  /** What the chorus as a whole missed before message `seq`: what a call to the whole chorus carries. */
  missedByChorus(seq: number): EarlierMessages | undefined {
    return this._missedSince(this._chorus ?? seq - 1, seq);
  }

  /** What a known Warden missed before message `seq`. */
  missedBy(domain: string, seq: number): EarlierMessages | undefined {
    const after = this._answered.get(domain);
    return after === undefined ? undefined : this._missedSince(after, seq);
  }

  /**
   * The messages after `after` and before `seq` that fit `CATCH_UP_MAX_MESSAGES` (the current one
   * included) and `CATCH_UP_MAX_CHARS`, oldest first, and how many older ones were left out.
   */
  private _missedSince(after: number, seq: number): EarlierMessages | undefined {
    const missed = seq - 1 - after;
    if (missed <= 0) return undefined;
    let chars = this._messages.find((m) => m.seq === seq)?.text.length ?? 0;
    const messages: string[] = [];
    for (const m of [...this._messages].reverse()) {
      if (m.seq >= seq || m.seq <= after) continue;
      if (
        messages.length + 1 >= CATCH_UP_MAX_MESSAGES ||
        chars + m.text.length > CATCH_UP_MAX_CHARS
      )
        break;
      chars += m.text.length;
      messages.unshift(m.text);
    }
    return { messages, dropped: missed - messages.length };
  }

  /**
   * The answers at message `seq`: a Warden seen for the first time starts at the chorus's cursor,
   * each that answered a call carrying all it had missed moves its cursor there (never back), a
   * Warden that left the roster is forgotten, and an answered call to the whole chorus moves the
   * chorus's cursor.
   */
  answered(seq: number, answers: readonly CatchUpAnswer[], coverage: AnsweredCallCoverage): void {
    for (const answer of answers) {
      const cursor =
        this._answered.get(answer.domain) ?? Math.min(this._chorus ?? seq - 1, seq - 1);
      const carried = answer.earlier ? answer.earlier.count + answer.earlier.dropped : 0;
      const caughtUp = answeredMessage(answer) && cursor >= seq - 1 - carried;
      this._answered.set(answer.domain, caughtUp ? Math.max(cursor, seq) : cursor);
    }
    for (const domain of coverage.leftRoster) this._answered.delete(domain);
    if (coverage.wholeChorusAnswered) this._chorus = Math.max(this._chorus ?? seq, seq);
  }

  /** A Retry on a user message answered: the message with that id is the one it answered. */
  answeredMoment(
    key: string,
    answers: readonly CatchUpAnswer[],
    coverage: AnsweredCallCoverage,
  ): void {
    const seq = this._seqOfKey.get(key);
    if (seq !== undefined) this.answered(seq, answers, coverage);
  }

  /** Whether the Warden has answered the message with that id, on it or on a later one. */
  hasAnswered(domain: string, key: string): boolean {
    const seq = this._seqOfKey.get(key);
    return seq !== undefined && (this._answered.get(domain) ?? 0) >= seq;
  }

  /**
   * Rebuild from the thread's journalled advice rows, oldest first: each user-message row (one per
   * turn) is a message, its answers move cursors, and a Retry row answers the message of the row it
   * retried. Rows of other triggers are ignored.
   */
  restore(rows: readonly CatchUpRow[]): void {
    const seqOfRow = new Map<string, number>();
    for (const row of rows) {
      const record = row.record;
      if (record.trigger !== 'user-message') continue;
      const retryOf = typeof record.retryOf === 'string' ? record.retryOf : undefined;
      const turnId = row.turnId ?? undefined;
      const seq = retryOf
        ? seqOfRow.get(retryOf)
        : ((turnId ? this._seqOfKey.get(turnId) : undefined) ??
          (typeof record.moment === 'string' ? this.message(record.moment, turnId) : undefined));
      if (seq === undefined) continue;
      seqOfRow.set(row.id, seq);
      this.answered(seq, rowAnswers(record.participants), {
        wholeChorusAnswered: record.wholeChorusAnswered === true,
        leftRoster: Array.isArray(record.leftRoster)
          ? record.leftRoster.filter((d): d is string => typeof d === 'string')
          : [],
      });
    }
  }
}

/** An advice row's journalled participants, decoded; one that does not parse is left out. */
export function rowAnswers(value: unknown): CatchUpAnswer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((p) => {
    const outcome = parseCallOutcome(p?.outcome, ADVICE_RESULTS);
    if (!p || typeof p.domain !== 'string' || !outcome) return [];
    const earlier =
      typeof p.earlier?.count === 'number' && typeof p.earlier?.dropped === 'number'
        ? { earlier: { count: p.earlier.count, dropped: p.earlier.dropped } }
        : {};
    return [{ domain: p.domain, outcome, ...earlier }];
  });
}
