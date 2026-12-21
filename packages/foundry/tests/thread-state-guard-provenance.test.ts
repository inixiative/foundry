import { expect, test } from 'bun:test';
import { ContextStack, SignalBus } from '@inixiative/foundry-core';
import { FlowOrchestrator } from '../src/agents/flow-orchestrator';
import { Librarian } from '../src/agents/librarian';
import { fakeChorus } from './helpers/fake-chorus';

async function observedState(failed: boolean) {
  const signals = new SignalBus();
  const stack = new ContextStack([]);
  const librarian = new Librarian({ stack, signals });
  const chorus = fakeChorus(['architecture']);
  // Escalated and not concluded in this answer: the check did not complete.
  if (failed) chorus.guard.architecture = 'pending';
  const flow = new FlowOrchestrator({ stack, signals, librarian, chorus: () => chorus.remote });
  const observation = {
    tool: 'Write',
    input: { file_path: 'src/architecture/contacts.ts' },
    output: 'Migration edited',
  };
  try {
    await signals.emit({
      id: 'original-tool-result',
      kind: 'tool_observation',
      source: 'thread:parent-state',
      content: { ...observation, ok: true, callId: 'original-call' },
      timestamp: 1,
    });
    const originalActivity = structuredClone(librarian.state.recentActivity);
    const report = await flow.postAction({ turnId: null, observations: [observation] });
    expect(report.outcomes[0]!.outcome.status).toBe(failed ? 'failed' : 'answered');
    return { originalActivity, activity: structuredClone(librarian.state.recentActivity) };
  } finally {
    flow.dispose();
    librarian.dispose();
  }
}

test('guard inspection does not invent a second execution of the observed tool', async () => {
  const { originalActivity, activity } = await observedState(false);
  expect(originalActivity).toHaveLength(1);
  expect(activity.filter((item) => item === originalActivity[0])).toHaveLength(1);
});

test('shared thread activity distinguishes a failed guard from a completed all-clear', async () => {
  const completed = await observedState(false);
  const failed = await observedState(true);
  expect(failed.activity).not.toEqual(completed.activity);
  // Silence is not activity: a NO_COMMENT all-clear adds no line to the shared state.
  expect(completed.activity).toEqual(completed.originalActivity);
});

test('legacy guard reports say unrecorded and never expose private inputs or errors', async () => {
  const signals = new SignalBus();
  const librarian = new Librarian({ stack: new ContextStack(), signals });
  try {
    await signals.emit({
      id: 'legacy-guard',
      kind: 'tool_observation',
      source: 'flow-orchestrator',
      content: {
        tool: 'Write',
        input: { file_path: 'PRIVATE_INPUT' },
        guardsRan: ['architecture'],
        findingsCount: 0,
      },
      timestamp: 1,
    });
    expect(librarian.state.recentActivity).toEqual(['Guard review: outcome not recorded']);
    await signals.emit({
      id: 'failed-guard',
      kind: 'tool_observation',
      source: 'flow-orchestrator',
      content: {
        guardOutcomes: [
          {
            domain: 'architecture',
            outcome: { status: 'failed', cause: 'provider-error' },
            error: 'PRIVATE_ERROR',
            request: 'PRIVATE_REQUEST',
          },
        ],
      },
      timestamp: 2,
    });
    expect(librarian.state.recentActivity.at(-1)).toBe(
      'Guard (architecture): failed:provider-error',
    );
    expect(librarian.layer.content).not.toContain('PRIVATE_');
  } finally {
    librarian.dispose();
  }
});

test('a guard report with no selected domains does not claim a check completed', async () => {
  const signals = new SignalBus();
  const librarian = new Librarian({ stack: new ContextStack(), signals });
  try {
    await signals.emit({
      id: 'no-guards',
      kind: 'tool_observation',
      source: 'flow-orchestrator',
      content: { guardOutcomes: [] },
      timestamp: 1,
    });
    expect(librarian.state.recentActivity).toEqual(['Guard review: no domains checked']);
  } finally {
    librarian.dispose();
  }
});
