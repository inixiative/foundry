import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileMemory } from '@inixiative/foundry-core';
import { createSourceResolver } from '../src/agents/thread-factory';
import { starterConfig } from '../src/viewer/config';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('a relative docs source reads the thread’s own project, never the daemon’s directory', async () => {
  const root = await tempDir('foundry-docs-scope-');
  const projects: Record<string, string> = {};
  for (const id of ['P', 'Q']) {
    projects[id] = join(root, id);
    await mkdir(join(projects[id]!, 'docs'), { recursive: true });
    await writeFile(join(projects[id]!, 'docs', 'guide.md'), `# DOCS_${id}\n\n## Section ${id}\n`);
  }
  const loose = join(root, 'loose');
  await mkdir(join(loose, 'docs'), { recursive: true });
  await writeFile(join(loose, 'docs', 'notes.md'), '# DOCS_LOOSE\n');
  const bare = join(root, 'bare');
  await mkdir(bare, { recursive: true });
  const c = starterConfig('central', 'central-model');
  c.sources = {
    'docs-src': { id: 'docs-src', label: 'Docs', type: 'markdown', uri: 'docs/', enabled: true },
  };
  c.projects = {
    P: { id: 'P', path: projects.P! },
    Q: { id: 'Q', path: projects.Q! },
    Bare: { id: 'Bare', path: bare },
  };
  const source = createSourceResolver({ memory: new FileMemory(join(root, 'memory')) })(
    'docs-src',
    c,
  )!;
  // The test runs in the Foundry checkout, whose own docs/ exists: an unbound source never reads it.
  expect(await source.load()).toBe('');
  const p = await source.bind!({ threadId: 'p', projectId: 'P', cwd: loose }).load();
  expect(p).toContain('DOCS_P');
  expect(p).not.toContain('DOCS_Q');
  expect(p).not.toContain('DOCS_LOOSE');
  const q = await source.bind!({ threadId: 'q', projectId: 'Q' }).load();
  expect(q).toContain('DOCS_Q');
  expect(q).not.toContain('DOCS_P');
  // No project: the thread's working directory. A project without docs/: nothing.
  expect(await source.bind!({ threadId: 'l', cwd: loose }).load()).toContain('DOCS_LOOSE');
  expect(await source.bind!({ threadId: 'b', projectId: 'Bare' }).load()).toBe('');
});

test('feedback exposure finds a rule marker inside referenced composed input', async () => {
  const dir = await tempDir('foundry-journal-marker-');
  const { LocalSessionStore } = await import('../src/persistence/local-session-store');
  const store = new LocalSessionStore(join(dir, 'sessions.sqlite'));
  cleanup.push(() => store.close());
  const thread = {
    id: 't',
    meta: { description: '', tags: [], status: 'idle' as const, createdAt: 1, lastActiveAt: 1 },
  };
  const since = Date.now();
  const marker = '<!-- feedback:item-1 -->';
  const instructions = `# Rules\n${'Keep it simple. '.repeat(200)}\n## Applied\n${marker} Never pad.\n## More\n${'Other. '.repeat(200)}`;
  store.appendPhase(thread, {
    id: 'advice-1',
    turnId: 'turn-1',
    dispatchId: null,
    phase: 'advice',
    record: {
      participants: [
        {
          domain: 'conventions',
          segments: { instructions, domainKnowledge: '', threadKnowledge: '' },
        },
        {
          domain: 'docs',
          segments: { instructions: 'Docs.', domainKnowledge: '', threadKnowledge: '' },
        },
      ],
    },
  });
  expect(store.phasesContaining(marker, since).map((row) => row.roles)).toEqual([['conventions']]);
  expect(store.phasesContaining('<!-- feedback:absent -->', since)).toEqual([]);
});

test('feedback exposure after a rule is re-applied still finds composed input stored before it', async () => {
  const dir = await tempDir('foundry-journal-reapply-');
  const { LocalSessionStore } = await import('../src/persistence/local-session-store');
  const store = new LocalSessionStore(join(dir, 'sessions.sqlite'));
  cleanup.push(() => store.close());
  const thread = {
    id: 't',
    meta: { description: '', tags: [], status: 'idle' as const, createdAt: 1, lastActiveAt: 1 },
  };
  const marker = '<!-- feedback:item-2 -->';
  const instructions = `# Rules\n${'Keep it simple. '.repeat(200)}\n## Applied\n${marker} Never pad.\n`;
  const advice = (id: string) =>
    store.appendPhase(thread, {
      id,
      turnId: id,
      dispatchId: null,
      phase: 'advice',
      record: {
        participants: [
          {
            domain: 'conventions',
            segments: { instructions, domainKnowledge: '', threadKnowledge: '' },
          },
        ],
      },
    });
  advice('first-apply');
  // Reverted, then re-applied: the same composed text, already stored long before `since`.
  await Bun.sleep(5);
  const reapplied = Date.now() + 1;
  await Bun.sleep(5);
  advice('after-reapply');
  const rows = store.phasesContaining(marker, reapplied);
  expect(rows.map((row) => row.turnId)).toEqual(['after-reapply']);
});
