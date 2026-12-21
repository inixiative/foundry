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
