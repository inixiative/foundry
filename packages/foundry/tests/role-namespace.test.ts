/**
 * @atlas
 * @kind test
 * @partOf feature:composition
 */
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { roleDirectory } from '@inixiative/foundry-core';
import { roleFilePath } from '../src/feedback/apply';
import {
  ASSISTANT_ROLE,
  CODER_ROLE,
  FEEDBACK_ROLE,
  FORGE_MASTER_ROLE,
  MAIN_ROLE,
  threadRoles,
} from '../src/prompts/instruction-settings';
import {
  isIdName,
  isRoleId,
  namespaceOfRoleId,
  roleIdIn,
  roleIdProblem,
  roleNameIn,
  roleNamespace,
} from '../src/prompts/role-namespace';
import { type FoundryConfig, starterConfig, validateConfig } from '../src/viewer/config';
import { repositorySettingsProblem, resolveProjectView } from '../src/viewer/config-resolve';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const path = mkdtempSync(join(tmpdir(), 'role-namespace-'));
  dirs.push(path);
  return path;
}

function config(project: string): FoundryConfig {
  const c = starterConfig('central', 'central-model');
  c.layers = {};
  c.sources = {};
  c.projects.P = { id: 'P', path: project };
  return c;
}

test('a role id is built from a namespace and read back by it', () => {
  const id = roleIdIn(roleNamespace.thread, 'reviewer');
  expect(id).toBe('thread:reviewer');
  expect(roleNameIn(roleNamespace.thread, id)).toBe('reviewer');
  expect(roleNameIn(roleNamespace.thread, 'reviewer')).toBeUndefined();
  expect(roleNameIn(roleNamespace.scope, id)).toBeUndefined();
  expect(isRoleId(id)).toBe(true);
  expect(namespaceOfRoleId(id)).toBe(roleNamespace.thread);
  // A region is no role namespace: Foundry composes no Warden (R-2026-12-21-03).
  expect(isRoleId('region:lens-model')).toBe(false);
  // Every role id carries a namespace: a bare name, or an unknown prefix, is none.
  expect(isRoleId('main')).toBe(false);
  expect(isRoleId('nope:main')).toBe(false);
  expect(namespaceOfRoleId('main')).toBeUndefined();
  expect(namespaceOfRoleId('nope:main')).toBeUndefined();
  expect(roleIdProblem(id)).toBeUndefined();
  expect(roleIdProblem('coder')).toBe(
    '"coder" is a bare name; a role id carries its namespace: write "thread:coder" for a thread role, "agent:coder" for the agent "coder"',
  );
  expect(roleIdProblem('nope:main')).toContain('is not a role id');
  // The built-in roles each carry theirs.
  expect([MAIN_ROLE, CODER_ROLE, ASSISTANT_ROLE, FORGE_MASTER_ROLE, FEEDBACK_ROLE]).toEqual([
    'thread:main',
    'thread:coder',
    'thread:assistant',
    'scope:forge',
    'scope:feedback',
  ]);
  for (const role of [MAIN_ROLE, CODER_ROLE, ASSISTANT_ROLE, FORGE_MASTER_ROLE, FEEDBACK_ROLE])
    expect(isRoleId(role)).toBe(true);
  expect(isIdName('reviewer')).toBe(true);
  expect(isIdName(id)).toBe(false);
  for (const bad of ['thread:', ':lens', 'thread:../escape', 'thread:a/b', '../escape', ''])
    expect(isRoleId(bad)).toBe(false);
});

test("a namespaced role's files nest by namespace on every rung", () => {
  expect(roleDirectory('thread:reviewer')).toBe('thread/reviewer');
  expect(roleDirectory('main')).toBe('main');
  expect(roleDirectory(MAIN_ROLE)).toBe('thread/main');
  expect(roleDirectory(FEEDBACK_ROLE)).toBe('scope/feedback');
  expect(roleDirectory(roleIdIn(roleNamespace.agent, 'worker'))).toBe('agent/worker');
  const roots = { home: '/home/u', project: '/work/org/repo' };
  expect(roleFilePath('project', CODER_ROLE, 'instructions', roots)).toBe(
    '/work/org/repo/.foundry/roles/thread/coder/instructions.md',
  );
  expect(() => roleFilePath('project', 'main', 'instructions', roots)).toThrow(
    'Invalid role id: main',
  );
  expect(roleFilePath('project', 'thread:reviewer', 'instructions', roots)).toBe(
    '/work/org/repo/.foundry/roles/thread/reviewer/instructions.md',
  );
  expect(roleFilePath('computer', 'thread:reviewer', 'domainKnowledge', roots)).toBe(
    '/home/u/.foundry/roles/thread/reviewer/domainKnowledge.md',
  );
  expect(() => roleFilePath('project', 'thread:../escape', 'instructions', roots)).toThrow(
    'Invalid role id',
  );
});

test('only a thread role takes a thread field, and a role key must carry its namespace', () => {
  const agentRole = { ...starterConfig(), composition: { roles: { 'agent:x': { thread: {} } } } };
  expect(() => validateConfig(agentRole)).toThrow(
    'composition.roles.agent:x.thread: only a thread role takes "thread"',
  );
  const bare = {
    ...starterConfig(),
    composition: { roles: { coder: { audience: 'team' as const } } },
  };
  expect(() => validateConfig(bare)).toThrow('write "thread:coder"');
});

test("a user's thread role is offered beside the built-ins, and feedback routed to it nests under thread/", () => {
  const reviewer = roleIdIn(roleNamespace.thread, 'reviewer');
  const composition = { roles: { [reviewer]: { thread: { label: 'Reviewer' } } } };
  expect(() => validateConfig({ ...starterConfig(), composition })).not.toThrow();
  expect(threadRoles(composition).map((role) => role.id)).toEqual([
    CODER_ROLE,
    ASSISTANT_ROLE,
    FORGE_MASTER_ROLE,
    FEEDBACK_ROLE,
    reviewer,
  ]);
  const roots = { home: '/home/u', project: '/work/org/repo' };
  expect(roleFilePath('project-personal', reviewer, 'instructions', roots)).toBe(
    '/work/org/repo/.foundry/roles/thread/reviewer/instructions.local.md',
  );
});

test("a repository's project.json cannot write a namespaced agent id", () => {
  const path = project();
  mkdirSync(join(path, '.foundry'), { recursive: true });
  writeFileSync(
    join(path, '.foundry', 'project.json'),
    JSON.stringify({ agents: { 'thread:coder': { extends: 'executor' } } }),
  );
  const c = config(path);
  validateConfig(c);
  const view = resolveProjectView(c, 'P')!;
  // The file is refused whole and said so; nothing of it is applied.
  expect(repositorySettingsProblem(path)?.message).toContain(
    "agents.thread:coder: an agent's id is a bare name",
  );
  expect(view.config.agents['thread:coder']).toBeUndefined();
});

test("a bare name that is a built-in role's name is pointed at that role", () => {
  const c = config(project());
  c.composition = { roles: { feedback: { instructions: { exclude: ['global'] } } } };
  expect(() => validateConfig(c)).toThrow('write "scope:feedback"');
  c.composition = { roles: { main: { audience: 'personal_private' } } };
  expect(() => validateConfig(c)).toThrow('write "thread:main"');
});

test("a schedule's role is a thread role id: a bare one is refused when written", () => {
  const c = config(project());
  const schedule = {
    id: 'digest',
    name: 'Digest',
    prompt: 'Sum up',
    when: { every: '1h' },
    since: 1,
  };
  c.scheduler = { schedules: [{ ...schedule, role: 'coder' }] };
  expect(() => validateConfig(c)).toThrow('is a thread role id, thread:<name>');
  c.scheduler = { schedules: [{ ...schedule, role: 'scope:forge' }] };
  expect(() => validateConfig(c)).toThrow('is a thread role id, thread:<name>');
  c.scheduler = { schedules: [{ ...schedule, role: 'thread:coder' }] };
  expect(() => validateConfig(c)).not.toThrow();
});
