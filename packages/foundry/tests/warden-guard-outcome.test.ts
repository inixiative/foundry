import { afterEach, expect, test } from 'bun:test';
import { ContextStack, callOutcomeLabel, SignalBus } from '@inixiative/foundry-core';
import { FlowOrchestrator } from '../src/agents/flow-orchestrator';
import { Librarian } from '../src/agents/librarian';
import { fakeChorus } from './helpers/fake-chorus';

// The guard's outcome contract (CORE-006 LI) over the hosted Chorus: each Warden's check as the
// answer reports it. A Warden that checked has findings or an all-clear; one the host skipped was not
// sent; one Chorus escalated and did not conclude failed. Only a completed check is an all-clear.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});

function fixture(roster: string[]) {
  const signals = new SignalBus();
  const stack = new ContextStack([]);
  const librarian = new Librarian({ stack, signals });
  const chorus = fakeChorus(roster);
  const flow = new FlowOrchestrator({ stack, signals, librarian, chorus: () => chorus.remote });
  cleanups.push(() => {
    flow.dispose();
    librarian.dispose();
  });
  return { flow, chorus, signals };
}

const write = { turnId: 't1', observations: [{ tool: 'Write', input: { file_path: 'a.ts' } }] };

test("each Warden's check reads as the answer reported it; a failed or skipped check is never an all-clear", async () => {
  const { flow, chorus } = fixture(['quiet', 'found', 'skipped', 'escalated']);
  chorus.guard = { found: ['Add a migration test'], skipped: 'skipped', escalated: 'pending' };
  const report = await flow.postAction(write);
  expect(report.outcomes.map((o) => [o.domain, callOutcomeLabel(o.outcome), o.findings])).toEqual([
    ['quiet', 'answered:all-clear', 0],
    ['found', 'answered:findings', 1],
    ['skipped', 'not-sent:not-held', 0],
    ['escalated', 'failed:provider-error', 0],
  ]);
  expect(report.outcomes.find((o) => o.domain === 'quiet')!.noComment).toBe(true);
  expect(report.outcomes.find((o) => o.domain === 'found')!.notes).toEqual([
    'Add a migration test',
  ]);
  expect(report.wardensChecked).toEqual(['quiet', 'found']);
  expect(report.failed).toEqual(['skipped', 'escalated']);
  expect(report.findings).toEqual([
    { domain: 'found', severity: 'advisory', description: 'Add a migration test' },
  ]);
  expect(report.unanswered).toEqual([]);
  expect(report.rosterRevision).toBe('r1');
});

test('a refused guard call is recorded once on the call; no Warden reads as checked', async () => {
  const { flow, chorus } = fixture(['architecture']);
  chorus.refuseNext(1, 'chorus_warming');
  const report = await flow.postAction(write);
  expect(report.outcomes).toEqual([]);
  expect(report.wardensChecked).toEqual([]);
  expect(report.unanswered).toEqual([
    expect.objectContaining({
      operation: 'chorus.guard',
      kind: 'not-sent',
      refusal: 'chorus_warming',
    }),
  ]);
});

test("findings become signals for the Librarian; the call names only the moment's Wardens on a retry", async () => {
  const { flow, chorus, signals } = fixture(['architecture', 'testing']);
  chorus.guard = { testing: ['Cover the unhappy path'] };
  const seen: unknown[] = [];
  signals.onAny((signal) => {
    if (signal.kind !== 'tool_observation') seen.push(signal.kind);
  });
  const report = await flow.postAction(write, { domains: ['testing'] });
  expect(chorus.sent[0]!.input.domains).toEqual(['testing']);
  expect(report.outcomes.map((o) => o.domain)).toEqual(['testing']);
  expect(report.findings).toHaveLength(1);
  expect(seen.length).toBeGreaterThan(0);
});
