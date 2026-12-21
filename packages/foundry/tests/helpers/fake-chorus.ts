// A hosted Chorus for tests: a real `ChorusRemote` (`createChorusRemote`, so every input is checked
// against the contract) over a transport that records each call and answers from a roster. Each
// Warden answers NO_COMMENT unless `speak` names what it says; `refuseNext` refuses the next calls;
// `before` holds a call or answers it with a transport failure.

import type { ChorusOperation } from '@inixiative/integrations/contracts';
import type { ChorusCallOutcome } from '@inixiative/integrations/providers/chorus/chorusCallOutcome';
import type { ChorusFailure } from '@inixiative/integrations/providers/chorus/chorusFailure';
import type { ChorusRemote } from '@inixiative/integrations/providers/chorus/chorusRemote';
import type { ChorusTransport } from '@inixiative/integrations/providers/chorus/chorusTransport';
import { createChorusRemote } from '@inixiative/integrations/providers/chorus/services/createChorusRemote';

export interface SentCall {
  readonly operation: ChorusOperation;
  readonly input: Record<string, unknown>;
}

/** How one Warden answers an advice call: what it says (spoke), or how its call ended. */
export type WardenAnswer =
  | readonly string[]
  | {
      readonly outcome: 'failed' | 'not-sent';
      readonly catchesUp?: true;
      readonly reason?: string;
    };

export interface FakeChorus {
  readonly remote: ChorusRemote;
  readonly sent: SentCall[];
  /** The Wardens the host's roster names now. */
  roster: string[];
  /** What a Warden says on advice; absent, NO_COMMENT. */
  speak: Record<string, WardenAnswer>;
  /** What a Warden says at one trigger point's operation, over `speak`. */
  speakOn: Partial<Record<ChorusOperation, Record<string, WardenAnswer>>>;
  /** The layers a Warden that speaks asks for, by domain. */
  layers: Record<string, string[]>;
  /** The guard's answer per Warden: findings (checked), `skipped` or `pending`; absent, all clear. */
  guard: Record<string, readonly string[] | 'skipped' | 'pending'>;
  /** Refuse the next `n` calls with `refusal` (default `chorus_warming`). */
  refuseNext(n: number, refusal?: string): void;
  /** Awaited before a call is answered: hold an operation's answer, or answer it with a failure. */
  before?: (
    operation: ChorusOperation,
  ) => Promise<ChorusFailure | undefined> | ChorusFailure | undefined;
}

const CALL_ID = '00000000-0000-4000-8000-000000000001';

export function fakeChorus(roster: string[] = []): FakeChorus {
  const sent: SentCall[] = [];
  let refusals: string[] = [];
  const fake: Omit<FakeChorus, 'remote'> = {
    sent,
    roster,
    speak: {},
    speakOn: {},
    layers: {},
    guard: {},
    refuseNext(n, refusal = 'chorus_warming') {
      refusals = Array.from({ length: n }, () => refusal);
    },
  };
  const answer = (
    operation: ChorusOperation,
    input: Record<string, unknown>,
  ): ChorusCallOutcome<ChorusOperation> => {
    const refusal = refusals.shift();
    if (refusal)
      return { ok: false, refusal, message: 'not yet' } as ChorusCallOutcome<ChorusOperation>;
    const named = input.domains as string[] | undefined;
    const domains = (named ?? fake.roster).filter((d) => fake.roster.includes(d));
    if (operation === 'chorus.conventions')
      return {
        ok: true,
        result: {
          domain: String(input.domain),
          found: fake.roster.includes(String(input.domain)),
          title: `${String(input.domain)} conventions`,
          summary: `How ${String(input.domain)} is done here.`,
          rosterRevision: 'r1',
        },
      } as ChorusCallOutcome<ChorusOperation>;
    if (operation === 'chorus.projectActivity')
      return {
        ok: true,
        result: {
          projectId: 'P',
          status: 'serving',
          expectedWardens: fake.roster.length,
          heldWardens: fake.roster.length,
          wardensDown: [],
          rosterRevision: 'r1',
        },
      } as ChorusCallOutcome<ChorusOperation>;
    if (operation === 'chorus.guard') {
      const verdict = (d: string) => fake.guard[d];
      return {
        ok: true,
        result: {
          rosterRevision: 'r1',
          findings: domains.flatMap((d) => {
            const v = verdict(d);
            return Array.isArray(v)
              ? v.map((description) => ({ domain: d, severity: 'advisory', description }))
              : [];
          }),
          checkedDomains: domains.filter((d) => Array.isArray(verdict(d)) || !verdict(d)),
          skippedDomains: domains.filter((d) => verdict(d) === 'skipped'),
          ...(domains.some((d) => verdict(d) === 'pending')
            ? { pendingDomains: domains.filter((d) => verdict(d) === 'pending') }
            : {}),
          elapsedMs: 1,
        },
      } as ChorusCallOutcome<ChorusOperation>;
    }
    return {
      ok: true,
      result: {
        rosterRevision: 'r1',
        elapsedMs: 1,
        contributions: domains.map((domain) => {
          const said = (fake.speakOn[operation] ?? fake.speak)[domain];
          const base = { callId: CALL_ID, domain, layers: [], confidence: 0 };
          if (!said) return { ...base, outcome: 'no-comment', snippets: [] };
          if (Array.isArray(said))
            return {
              ...base,
              outcome: 'spoke',
              snippets: [...said],
              layers: [...(fake.layers[domain] ?? [])],
              confidence: 0.9,
            };
          const { outcome, catchesUp, reason } = said as Exclude<WardenAnswer, readonly string[]>;
          return {
            ...base,
            outcome,
            snippets: [],
            ...(catchesUp ? { catchesUp } : {}),
            ...(reason ? { reason } : {}),
          };
        }),
      },
    } as ChorusCallOutcome<ChorusOperation>;
  };
  const transport = (async (operation, call) => {
    const input = call.input as Record<string, unknown>;
    sent.push({ operation, input });
    const failure = await fake.before?.(operation);
    return failure ?? answer(operation, input);
  }) as ChorusTransport;
  const remote = createChorusRemote({ projectId: 'P', endpoint: 'kingdom:test', transport });
  return Object.assign(fake, { remote });
}
