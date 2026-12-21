import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type CompletionOpts,
  ContextStack,
  callOutcomeLabel,
  claudemdSource,
  FileMemory,
  Harness,
  type LLMMessage,
  type LLMProvider,
  roleDirectory,
} from '@inixiative/foundry-core';
import { PLAN_ASK_NOTE } from '../src/agents/chorus-reception';
import {
  buildAgents,
  buildLayers,
  createSourceResolver,
  ThreadFactory,
} from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import {
  ASSISTANT_ROLE,
  CODER_ROLE,
  MAIN_ROLE,
  type RoleComposition,
} from '../src/prompts/instruction-settings';
import {
  claudeProjectDirName,
  composeRoleView,
  compositionSource,
  forgetSharedRoleViews,
  instructionStackReport,
  threadCompositionSource,
} from '../src/prompts/instruction-stack';
import { type FoundryConfig, starterConfig } from '../src/viewer/config';
import { fakeChorus } from './helpers/fake-chorus';

/**
 * The composition view (docs/usage-and-context.md, "Composition view"): one ladder composes the
 * instructions and domain knowledge of every role.
 */

let root: string, home: string, claudeDir: string, org: string, repo: string;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'foundry-composition-view-')));
  home = join(root, 'home');
  claudeDir = join(home, '.claude');
  org = join(root, 'code', 'org');
  repo = join(org, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  // The machine's own instruction files never reach these tests.
  for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.CODEX_HOME = join(home, '.codex');
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
/** A namespaced role's files nest by namespace: `thread:main` is `roles/thread/main/`. */
const roleFile = (dir: string, role: string, slot: string, local = false) =>
  join(dir, '.foundry', 'roles', roleDirectory(role), `${slot}${local ? '.local' : ''}.md`);
/** A role beside the main thread's, to show each role's files and picks stay its own. */
const ROLE = 'thread:reviewer';

/** Aron's machine in miniature: computer personal, org, project, project personal. */
function ladderFiles() {
  write(join(claudeDir, 'CLAUDE.md'), '# Me\n\nPERSONAL_GLOBAL');
  write(join(org, 'CLAUDE.md'), '# Org\n\nORG_RULES');
  write(join(repo, 'CLAUDE.md'), '# Project\n\nPROJECT_RULES');
  write(join(repo, 'CLAUDE.local.md'), '# Mine\n\nPROJECT_PERSONAL');
}

const view = (role: string, picks: RoleComposition = {}) =>
  composeRoleView({ cwd: repo, harness: 'claude', home, role, picks });

test('every role composes from the same ladder; everything that applies is on, a role opts out', async () => {
  ladderFiles();
  const main = await view(MAIN_ROLE);
  const reviewer = await view(ROLE);
  for (const text of ['PERSONAL_GLOBAL', 'ORG_RULES', 'PROJECT_RULES', 'PROJECT_PERSONAL']) {
    expect(main.slots.instructions.text).toContain(text);
    expect(reviewer.slots.instructions.text).toContain(text);
  }
  // CLAUDE.md is instructions; a role's domain knowledge takes nothing it did not ask for.
  expect(reviewer.slots.domainKnowledge.text).toBe('');

  const optedOut = await view(ROLE, { instructions: { exclude: ['global', 'local'] } });
  expect(optedOut.slots.instructions.text).not.toContain('PERSONAL_GLOBAL');
  expect(optedOut.slots.instructions.text).not.toContain('PROJECT_PERSONAL');
  expect(optedOut.slots.instructions.text).toContain('ORG_RULES');
  expect(optedOut.slots.instructions.excluded.map((file) => file.level).sort()).toEqual([
    'global',
    'local',
  ]);
  expect(
    instructionStackReport(optedOut, 'instructions', 'personal_private').omitted.map(
      (entry) => entry.reason,
    ),
  ).toContain(`excluded from instructions by composition.roles.${ROLE}`);
  // Another role's opt-out is its own.
  expect((await view(MAIN_ROLE)).slots.instructions.text).toContain('PERSONAL_GLOBAL');
  expect((await view(ROLE, { instructions: false })).slots.instructions.text).toBe('');
});

test('role files are templated by role and slot at every rung, and stay with their role', async () => {
  write(
    join(home, '.foundry', 'roles', roleDirectory(ROLE), 'instructions.md'),
    'COMPUTER_REVIEWER_INSTRUCTIONS',
  );
  write(roleFile(org, ROLE, 'domainKnowledge'), 'ORG_REVIEWER_KNOWLEDGE');
  write(roleFile(repo, ROLE, 'instructions'), 'PROJECT_REVIEWER_INSTRUCTIONS');
  write(roleFile(repo, ROLE, 'domainKnowledge', true), 'PERSONAL_REVIEWER_KNOWLEDGE');
  write(roleFile(repo, MAIN_ROLE, 'instructions'), 'MAIN_ONLY_INSTRUCTIONS');
  const reviewer = await view(ROLE);
  expect(reviewer.slots.instructions.files.map((file) => [file.content, file.level])).toEqual([
    ['COMPUTER_REVIEWER_INSTRUCTIONS', 'global'],
    ['PROJECT_REVIEWER_INSTRUCTIONS', 'project'],
  ]);
  expect(reviewer.slots.domainKnowledge.files.map((file) => [file.content, file.level])).toEqual([
    ['ORG_REVIEWER_KNOWLEDGE', 'org'],
    ['PERSONAL_REVIEWER_KNOWLEDGE', 'local'],
  ]);
  expect(reviewer.slots.domainKnowledge.files.at(-1)!.tier).toBe('personal_private');
  const main = await view(MAIN_ROLE);
  expect(main.slots.instructions.text).toContain('MAIN_ONLY_INSTRUCTIONS');
  expect(main.slots.instructions.text).not.toContain('REVIEWER');
  expect(reviewer.slots.instructions.text).not.toContain('MAIN_ONLY');
});

test('a narrow role keeps its role files at every rung while picking which general files it reads', async () => {
  ladderFiles();
  write(roleFile(org, ROLE, 'instructions'), 'ORG_REVIEWER_INSTRUCTIONS');
  write(roleFile(repo, ROLE, 'instructions'), 'PROJECT_REVIEWER_INSTRUCTIONS');
  const narrow = await view(ROLE, { instructions: { general: ['global'] } });
  const text = narrow.slots.instructions.text;
  for (const kept of [
    'PERSONAL_GLOBAL',
    'ORG_REVIEWER_INSTRUCTIONS',
    'PROJECT_REVIEWER_INSTRUCTIONS',
  ])
    expect(text).toContain(kept);
  for (const dropped of ['ORG_RULES', 'PROJECT_RULES', 'PROJECT_PERSONAL'])
    expect(text).not.toContain(dropped);
  // `exclude`, by contrast, drops a node whole: its role files too.
  const excluded = await view(ROLE, { instructions: { exclude: ['org'] } });
  expect(excluded.slots.instructions.text).not.toContain('ORG_REVIEWER_INSTRUCTIONS');
  expect(excluded.slots.instructions.text).toContain('PROJECT_REVIEWER_INSTRUCTIONS');
});

test('a role reads a file once: one it pulls into domain knowledge leaves its instructions', async () => {
  ladderFiles();
  const reviewer = await view(ROLE, { domainKnowledge: { general: ['org', 'project'] } });
  expect(reviewer.slots.domainKnowledge.text).toContain('ORG_RULES');
  expect(reviewer.slots.domainKnowledge.text).toContain('PROJECT_RULES');
  expect(reviewer.slots.instructions.text).not.toContain('ORG_RULES');
  expect(reviewer.slots.instructions.text).not.toContain('PROJECT_RULES');
  expect(reviewer.slots.instructions.text).toContain('PERSONAL_GLOBAL');
  const report = instructionStackReport(reviewer, 'instructions', 'personal_private');
  expect(report.omitted.filter((entry) => entry.duplicateOf)).toEqual([
    expect.objectContaining({
      id: join(org, 'CLAUDE.md'),
      duplicateOf: `${join(org, 'CLAUDE.md')} (org, domainKnowledge)`,
    }),
    expect.objectContaining({
      id: join(repo, 'CLAUDE.md'),
      duplicateOf: `${join(repo, 'CLAUDE.md')} (project, domainKnowledge)`,
    }),
  ]);
  const included = instructionStackReport(reviewer, 'domainKnowledge', 'personal_private');
  expect(included.selected[0]!.reason).toContain(
    `[included in domainKnowledge by composition.roles.${ROLE}]`,
  );
  // The main thread is a separate role: its instructions keep every file.
  expect((await view(MAIN_ROLE)).slots.instructions.text).toContain('ORG_RULES');
});

test('a personal node never reaches a team audience, in either slot, even when opted in', async () => {
  ladderFiles();
  write(roleFile(repo, ROLE, 'domainKnowledge', true), 'PERSONAL_REVIEWER_KNOWLEDGE');
  write(
    join(home, '.foundry', 'roles', roleDirectory(ROLE), 'domainKnowledge.md'),
    'COMPUTER_PERSONAL',
  );
  const team = await view(ROLE, {
    audience: 'team',
    domainKnowledge: { general: ['org', 'project', 'local', 'global'] },
  });
  const all = `${team.slots.instructions.text}\n${team.slots.domainKnowledge.text}`;
  for (const text of [
    'PERSONAL_GLOBAL',
    'PROJECT_PERSONAL',
    'PERSONAL_REVIEWER_KNOWLEDGE',
    'COMPUTER_PERSONAL',
  ])
    expect(all).not.toContain(text);
  expect(all).toContain('ORG_RULES');
  expect(all).toContain('PROJECT_RULES');
  expect(
    instructionStackReport(team, 'domainKnowledge', 'team').omitted.map((entry) => entry.reason),
  ).toContain('not visible to team');
});

// ---------------------------------------------------------------------------
// Runtime: the main thread takes its slots from the view; the hosted Chorus's chimes ride the message.
// ---------------------------------------------------------------------------

function config(): FoundryConfig {
  const c = starterConfig('central', 'central-model');
  c.agents = {
    worker: {
      id: 'worker',
      kind: 'executor',
      prompt: '',
      provider: 'central',
      model: 'central-model',
      enabled: true,
    },
  };
  c.layers = {
    instructions: {
      id: 'instructions',
      prompt: 'Standing instructions.',
      sourceIds: ['instructions'],
      staleness: 60_000,
      enabled: true,
    },
  };
  c.sources = {
    instructions: { id: 'instructions', type: 'instructions', label: 'I', uri: '', enabled: true },
  };
  c.projects.P = { id: 'P', path: repo };
  return c;
}

function setup(
  c: FoundryConfig,
  advice: { snippets: string[]; layers?: string[] } = { snippets: [] },
) {
  const calls: Array<{ messages: LLMMessage[]; opts: CompletionOpts }> = [];
  const central: LLMProvider = {
    id: 'central',
    async complete(messages, opts = {}) {
      calls.push({ messages: structuredClone(messages), opts: { ...opts } });
      return { model: 'controlled', content: 'done' };
    },
  };
  const chorus = fakeChorus(['conventions']);
  if (advice.snippets.length || advice.layers?.length) {
    chorus.speak.conventions = advice.snippets;
    chorus.layers.conventions = advice.layers ?? [];
  }
  const providers = new Map([[central.id, central]]);
  const sourceResolver = createSourceResolver({ memory: new FileMemory(join(root, 'memory')) });
  const stack = new ContextStack(buildLayers(c, { sourceResolver }));
  const manager = new ThreadRuntimeManager({
    config: c,
    log() {},
    warn() {},
    chorusRemote: () => chorus.remote,
  });
  const deps = { provider: central, providers };
  const factory = new ThreadFactory({
    stack,
    agents: buildAgents(c, stack, deps),
    runtime: manager,
    configuration: { config: c, layers: { sourceResolver }, agents: deps },
  });
  const thread = factory.create('t', { projectId: 'P', cwd: repo });
  return {
    factory,
    thread,
    calls,
    last: () => calls.at(-1)!,
    close() {
      manager.disposeAll();
    },
  };
}

test("a Warden that chimes in is appended to the end of the user's message, not the context", async () => {
  const f = setup(config(), { snippets: ['Use the existing script runner.'] });
  try {
    await f.thread.dispatch('worker', 'Add a script', undefined, { messageId: 'm1' });
    const messages = f.last().messages;
    const user = messages.filter((m) => m.role === 'user').at(-1)!.content;
    expect(user).toStartWith('Add a script');
    // The Warden's chime, then Foundry's plan ask (a fresh thread with no plan).
    expect(user).toEndWith(
      `The conventions Warden chimed in:\n- Use the existing script runner.\n\n${PLAN_ASK_NOTE}`,
    );
    const system = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    // The context holds the reception charter (how to read a chime), never the chime itself.
    expect(system).toContain('# Chimes from the Warden chorus');
    expect(system).not.toContain('Use the existing script runner.');
  } finally {
    f.close();
  }
});

test('a home role file symlinked into the repository stays personal', async () => {
  write(
    join(home, '.foundry', 'roles', roleDirectory(MAIN_ROLE), 'instructions.md'),
    'HOME_ROLE_SECRET',
  );
  mkdirSync(join(repo, '.foundry', 'roles', roleDirectory(MAIN_ROLE)), { recursive: true });
  symlinkSync(
    join(home, '.foundry', 'roles', roleDirectory(MAIN_ROLE), 'instructions.md'),
    roleFile(repo, MAIN_ROLE, 'instructions'),
  );
  const team = await view(MAIN_ROLE, { audience: 'team' });
  expect(team.slots.instructions.text).not.toContain('HOME_ROLE_SECRET');
  expect((await view(MAIN_ROLE)).slots.instructions.text).toContain('HOME_ROLE_SECRET');
});

test('a slot the role does not receive is not composed, so dedupe never moves text into it', async () => {
  write(join(repo, 'CLAUDE.md'), '# Project\n\n## Rules\n\nKEEP_ME');
  write(roleFile(repo, MAIN_ROLE, 'domainKnowledge'), '# Project\n\n## Rules\n\nKEEP_ME');
  const c = config();
  // The main thread receives instructions only (its one instructions source).
  const source = compositionSource(c, 'main-instructions', MAIN_ROLE, 'instructions', [
    'instructions',
  ]).bind!({ threadId: 't', cwd: repo });
  expect(await source.load()).toContain('KEEP_ME');
  // A role receiving both slots reads it once, in domain knowledge.
  const both = await view(MAIN_ROLE);
  expect(both.slots.instructions.text).not.toContain('KEEP_ME');
  expect(both.slots.domainKnowledge.text).toContain('KEEP_ME');
});

test("the main thread's harness follows the thread's worker: Codex reads AGENTS.md, Claude CLAUDE.md, Muse neither", async () => {
  write(join(claudeDir, 'CLAUDE.md'), '# Me\n\nCLAUDE_GLOBAL');
  write(join(home, '.codex', 'AGENTS.md'), '# Me\n\nCODEX_GLOBAL');
  const c = starterConfig('claude-code', 'fable');
  const load = (worker: string) =>
    threadCompositionSource(c, 'main-instructions', 'instructions', ['instructions']).bind!({
      threadId: 't',
      cwd: repo,
      worker,
    }).load();
  const claude = await load('claude-code');
  expect(claude).toContain('CLAUDE_GLOBAL');
  expect(claude).not.toContain('CODEX_GLOBAL');
  const codex = await load('codex');
  expect(codex).toContain('CODEX_GLOBAL');
  expect(codex).not.toContain('CLAUDE_GLOBAL');
  const muse = await load('muse');
  expect(muse).not.toContain('CODEX_GLOBAL');
  expect(muse).not.toContain('CLAUDE_GLOBAL');
});

test('a thread role composes its general files per its own picks: coder takes the ladder, assistant only the computer level', async () => {
  ladderFiles();
  write(
    join(claudeDir, 'projects', claudeProjectDirName(repo), 'memory', 'MEMORY.md'),
    'AUTO_MEMORY',
  );
  const c = starterConfig('claude-code', 'fable');
  const load = (scope: { worker: string; role?: string }) =>
    threadCompositionSource(c, 'main-instructions', 'instructions', ['instructions']).bind!({
      threadId: 't',
      cwd: repo,
      ...scope,
    }).load();
  const coder = await load({ worker: 'claude-code' });
  for (const text of [
    'PERSONAL_GLOBAL',
    'ORG_RULES',
    'PROJECT_RULES',
    'PROJECT_PERSONAL',
    'AUTO_MEMORY',
  ])
    expect(coder).toContain(text);
  // Muse defaults to the assistant: no harness global file, no org, project, local or memory files.
  const assistant = await load({ worker: 'muse' });
  for (const text of [
    'PERSONAL_GLOBAL',
    'ORG_RULES',
    'PROJECT_RULES',
    'PROJECT_PERSONAL',
    'AUTO_MEMORY',
  ])
    expect(assistant).not.toContain(text);
  // A Claude Code thread given the assistant role keeps its harness's own global file, nothing of the repo.
  const claudeAssistant = await load({ worker: 'claude-code', role: ASSISTANT_ROLE });
  expect(claudeAssistant).toContain('PERSONAL_GLOBAL');
  expect(claudeAssistant).not.toContain('PROJECT_RULES');
  // A Muse thread given the coder role reads the repository like any coder.
  expect(await load({ worker: 'muse', role: CODER_ROLE })).toContain('PROJECT_RULES');
});

test("a thread role's role files compose over the shared base main's, base first, at each rung", async () => {
  write(roleFile(org, MAIN_ROLE, 'instructions'), 'ORG_MAIN');
  write(roleFile(org, ASSISTANT_ROLE, 'instructions'), 'ORG_ASSISTANT');
  write(roleFile(repo, MAIN_ROLE, 'instructions'), 'REPO_MAIN');
  write(roleFile(repo, ASSISTANT_ROLE, 'instructions'), 'REPO_ASSISTANT');
  write(roleFile(repo, CODER_ROLE, 'instructions'), 'REPO_CODER');
  const c = starterConfig('claude-code', 'fable');
  const source = threadCompositionSource(c, 'main-instructions', 'instructions', ['instructions']);
  const assistant = await source.bind!({ threadId: 't', cwd: repo, worker: 'muse' }).load();
  const order = ['ORG_MAIN', 'ORG_ASSISTANT', 'REPO_MAIN', 'REPO_ASSISTANT'].map((text) =>
    assistant.indexOf(text),
  );
  expect(order.every((at) => at >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(assistant).not.toContain('REPO_CODER');
  const coder = await source.bind!({ threadId: 't', cwd: repo, worker: 'codex' }).load();
  expect(coder).toContain('REPO_MAIN');
  expect(coder).toContain('REPO_CODER');
  expect(coder).not.toContain('ASSISTANT');
});

test("changing a bound thread's role re-composes its instructions on the next check", async () => {
  write(roleFile(repo, CODER_ROLE, 'instructions'), 'REPO_CODER');
  write(roleFile(repo, ASSISTANT_ROLE, 'instructions'), 'REPO_ASSISTANT');
  // Files written in the same millisecond as the read leave the view unfingerprinted (always changed).
  await Bun.sleep(10);
  const meta: { role?: string } = {};
  const source = threadCompositionSource(
    starterConfig('claude-code', 'fable'),
    'main-instructions',
    'instructions',
    ['instructions'],
  ).bind!({
    threadId: 't',
    cwd: repo,
    worker: 'claude-code',
    get role() {
      return meta.role;
    },
  });
  expect(await source.load()).toContain('REPO_CODER');
  expect(source.changed!()).toBe(false);
  meta.role = ASSISTANT_ROLE;
  expect(source.changed!()).toBe(true);
  const next = await source.load();
  expect(next).toContain('REPO_ASSISTANT');
  expect(next).not.toContain('REPO_CODER');
});

test("a thread's role change reaches its next turn: the factory binds the role to the instructions source", async () => {
  ladderFiles();
  const f = setup(config());
  try {
    await f.thread.dispatch('worker', 'First', undefined, { messageId: 'm1' });
    expect(JSON.stringify(f.last().messages)).toContain('PROJECT_RULES');
    f.thread.meta.role = ASSISTANT_ROLE;
    await f.thread.dispatch('worker', 'Second', undefined, { messageId: 'm2' });
    expect(JSON.stringify(f.last().messages)).not.toContain('PROJECT_RULES');
  } finally {
    f.close();
  }
});

test('a composition edit reaches the main thread on its next turn', async () => {
  ladderFiles();
  const c = config();
  const f = setup(c);
  try {
    await f.thread.dispatch('worker', 'First', undefined, { messageId: 'm1' });
    expect(JSON.stringify(f.last().messages)).toContain('PROJECT_RULES');
    const next = structuredClone(c);
    // The thread (no role chosen) composes as its worker's default role, coder.
    next.composition = { roles: { [CODER_ROLE]: { instructions: { exclude: ['project'] } } } };
    await f.factory.reconfigure(next);
    await f.thread.dispatch('worker', 'Second', undefined, { messageId: 'm2' });
    expect(JSON.stringify(f.last().messages)).not.toContain('PROJECT_RULES');
  } finally {
    f.close();
  }
});

test('an edited CLAUDE.md and a new MEMORY.md reach a running thread on the next turn', async () => {
  ladderFiles();
  const f = setup(config());
  try {
    await f.thread.dispatch('worker', 'First', undefined, { messageId: 'm1' });
    expect(JSON.stringify(f.last().messages)).toContain('PROJECT_RULES');
    // Nothing forgets the composition: the edits are found by the slot's own file check.
    write(join(repo, 'CLAUDE.md'), '# Project\n\nPROJECT_RULES_V2');
    write(
      join(claudeDir, 'projects', claudeProjectDirName(repo), 'memory', 'MEMORY.md'),
      'REMEMBERED_FACT',
    );
    await f.thread.dispatch('worker', 'Second', undefined, { messageId: 'm2' });
    const central = JSON.stringify(f.last().messages);
    expect(central).toContain('PROJECT_RULES_V2');
    expect(central).toContain('REMEMBERED_FACT');
  } finally {
    f.close();
  }
});

test("forgetting the shared role views refreshes the main thread's instructions slot", async () => {
  ladderFiles();
  const f = setup(config());
  try {
    await f.thread.dispatch('worker', 'First', undefined, { messageId: 'm1' });
    const layer = f.thread.stack.getLayer('instructions')!;
    expect(layer.checkStaleness()).toBe('warm');
    forgetSharedRoleViews();
    expect(layer.checkStaleness()).toBe('stale');
    // A stale standing layer keeps its last content in assembly until it re-warms.
    expect(f.thread.stack.assemble().text).toContain('PROJECT_RULES');
  } finally {
    f.close();
  }
});

test('an on-demand layer a Warden asks for reaches the executor; one nothing asks for, never does', async () => {
  ladderFiles();
  const c = config();
  c.layers.playbook = {
    id: 'playbook',
    prompt: 'On-demand playbook.',
    sourceIds: ['playbook'],
    staleness: 0,
    activation: 'on-demand',
    enabled: true,
  };
  c.sources.playbook = {
    id: 'playbook',
    type: 'inline',
    label: 'Playbook',
    uri: 'ON_DEMAND_PLAYBOOK',
    enabled: true,
  };
  // The turn path: a Harness applies each layer's activation (turn-service.ts).
  const send = async (f: ReturnType<typeof setup>) => {
    const harness = new Harness(f.thread);
    harness.setDefaultExecutor('worker');
    harness.loadModes(c.agents, c.layers);
    await harness.send({ id: 'm1', payload: 'First' });
    return JSON.stringify(f.last().messages);
  };
  const quiet = setup(c);
  try {
    expect(await send(quiet)).not.toContain('ON_DEMAND_PLAYBOOK');
  } finally {
    quiet.close();
  }
  const routed = setup(c, { snippets: [], layers: ['playbook'] });
  try {
    expect(await send(routed)).toContain('ON_DEMAND_PLAYBOOK');
  } finally {
    routed.close();
  }
});
