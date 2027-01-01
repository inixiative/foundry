import { expect, test } from 'bun:test';
import { SUBAGENT_CHECK_IN_REMINDER } from '../src/agents/chorus-reception';
import { SubagentCheckIns } from '../src/agents/subagent-check-ins';

const CHECK_IN = 'mcp__foundry_01a2ced4f9fa713f9c5cabbee8aeff30__foundry_check_in';
const call = (agentId: string | undefined, toolName: string, toolInput = {}, callId?: string) => ({
  ...(agentId ? { agentId } : {}),
  ...(callId ? { callId } : {}),
  toolName,
  toolInput,
  turnId: 'turn',
});
const edit = (agentId?: string) => call(agentId, 'Edit', { file_path: 'a.ts', new_string: 'x' });

test('a subagent that edits without checking in is reminded once; the main thread never is', () => {
  const s = new SubagentCheckIns();
  expect(s.observe(edit())).toBeUndefined();
  expect(s.observe(call('one', 'Read', { file_path: 'a.ts' }))).toBeUndefined();
  expect(s.observe(edit('one'))).toBe(SUBAGENT_CHECK_IN_REMINDER);
  expect(s.observe(edit('one'))).toBeUndefined();
  expect(s.observe(edit('two'))).toBe(SUBAGENT_CHECK_IN_REMINDER);
});

test('a subagent that checked in first is not reminded', () => {
  const s = new SubagentCheckIns();
  s.observe(call('one', CHECK_IN, { moment: 'm' }, 'toolu_1'));
  expect(s.observe(edit('one'))).toBeUndefined();
});

test('each check-in is over its own subagent: its task as handed over, and its work once', () => {
  const s = new SubagentCheckIns();
  s.handOff('spawn_1', 'Audit the routes.', 'Auditor');
  s.handOff('spawn_2', 'Map the jobs.');
  s.started('one', 'spawn_1', 'Audit the routes. [with guidance]');
  s.started('two', 'spawn_2', 'Map the jobs. [with guidance]');
  s.addAsk('auditor', 'And the webhooks.');
  s.observe(call('one', 'Read', { file_path: 'routes.ts' }));
  s.observe(call('two', 'Grep', { pattern: 'enqueue' }));
  s.observe(call('one', CHECK_IN, { moment: 'm' }, 'toolu_1'));
  const one = s.call('toolu_1')!;
  expect(one).toEqual({ agentId: 'one', turnId: 'turn' });
  const evidence = s.evidence(one, 'parent');
  expect(evidence).toMatchObject({
    sourceThreadId: 'parent',
    earlier: { messages: ['Audit the routes.', 'And the webhooks.'] },
    activity: { turnId: 'turn' },
  });
  expect(evidence.activity.observations.map((o) => o.tool)).toEqual(['Read']);
  expect(s.evidence(one, 'parent').activity.observations).toEqual([]);
});

test('a check-in no Warden answered leaves its activity for the next one, in order', () => {
  const s = new SubagentCheckIns();
  s.observe(call('one', 'Read', { file_path: 'a.ts' }));
  s.observe(call('one', CHECK_IN, { moment: 'm' }, 'toolu_1'));
  const failed = s.evidence(s.call('toolu_1')!, 'parent');
  s.observe(call('one', 'Grep', { pattern: 'b' }));
  s.unanswered(s.call('toolu_1')!, failed);
  const next = s.evidence(s.call('toolu_1')!, 'parent');
  expect(next.activity.observations.map((o) => o.tool)).toEqual(['Read', 'Grep']);
});

test('work seen before its spawn is reported is kept; a resumed subagent keeps its first task', () => {
  const s = new SubagentCheckIns();
  s.observe(call('one', 'Read', { file_path: 'a.ts' }));
  s.started('one', undefined, 'First task.');
  s.started('one', undefined, 'Resumed text.');
  s.observe(call('one', CHECK_IN, { moment: 'm' }, 'toolu_1'));
  const evidence = s.evidence(s.call('toolu_1')!, 'parent');
  expect(evidence.earlier.messages).toEqual(['First task.']);
  expect(evidence.activity.observations).toHaveLength(1);
});

test('file contents never enter what the Wardens are told', () => {
  const s = new SubagentCheckIns();
  s.observe(call('one', 'Write', { file_path: 'a.ts', content: 'SECRET BODY' }));
  s.observe(call('one', CHECK_IN, { moment: 'm' }, 'toolu_1'));
  const evidence = s.evidence(s.call('toolu_1')!, 'parent');
  expect(evidence.activity.observations[0]!.filesAffected).toEqual(['a.ts']);
  expect(JSON.stringify(evidence)).not.toContain('SECRET BODY');
});
