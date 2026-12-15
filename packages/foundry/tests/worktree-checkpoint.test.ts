import './helpers/isolate-archive';
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContextStack,
  EventStream,
  Executor,
  Harness,
  InterventionLog,
  Thread,
} from '@inixiative/foundry-core';
import { captureThread } from '../src/archives/capture';
import { captureWorktreeCheckpoint, WORKTREE_CHECKPOINT_PHASE } from '../src/git';
import { createViewer } from '../src/viewer/server';
import { until } from './helpers/live-watch-fixture';

const ROOT = mkdtempSync(join(realpathSync(tmpdir()), 'foundry-wt-cp-test-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@local',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@local',
    },
  }).trim();

let repoSeq = 0;
function makeRepo(withCommit = true): string {
  const dir = join(ROOT, `repo-${++repoSeq}`);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  if (withCommit) {
    writeFileSync(join(dir, 'app.ts'), 'export const v = 1;\n');
    writeFileSync(join(dir, '.gitignore'), 'ignored.log\n');
    git(dir, 'add', 'app.ts', '.gitignore');
    git(dir, 'commit', '-m', 'init');
  }
  return dir;
}

describe('captureWorktreeCheckpoint', () => {
  test('returns null outside a git repo and on a clean worktree', async () => {
    const plain = join(ROOT, 'not-a-repo');
    mkdirSync(plain, { recursive: true });
    expect(
      await captureWorktreeCheckpoint({ cwd: plain, threadId: 't1', turnId: 'turn1' }),
    ).toBeNull();

    const repo = makeRepo();
    expect(
      await captureWorktreeCheckpoint({ cwd: repo, threadId: 't1', turnId: 'turn1' }),
    ).toBeNull();
  });

  test('captures tracked edits, staged additions, and untracked files into a durable commit without touching the real index', async () => {
    const repo = makeRepo();
    const head = git(repo, 'rev-parse', 'HEAD');

    // Stage one file, leave another modified unstaged, add an untracked file and an ignored file.
    writeFileSync(join(repo, 'staged.ts'), 'export const staged = true;\n');
    git(repo, 'add', 'staged.ts');
    writeFileSync(join(repo, 'app.ts'), 'export const v = 2;\n');
    writeFileSync(join(repo, 'fresh.ts'), 'export const fresh = 1;\n');
    writeFileSync(join(repo, 'ignored.log'), 'secret-log\n');

    const statusBefore = git(repo, 'status', '--porcelain');
    const cp = await captureWorktreeCheckpoint({
      cwd: repo,
      threadId: 'thread/1',
      turnId: 'turn-1',
    });
    expect(cp).not.toBeNull();
    if (!cp) throw Error('expected checkpoint');
    expect(cp.head).toBe(head);
    expect(cp.branch).toBe('main');
    expect(cp.ref).toBe('refs/foundry/checkpoints/thread_1/turn-1');

    // Real index and working tree status are completely unchanged!
    expect(git(repo, 'status', '--porcelain')).toBe(statusBefore);

    // Durable commit is reachable via its ref and contains all three non-ignored files (and NOT ignored.log).
    expect(git(repo, 'rev-parse', cp.ref)).toBe(cp.commit);
    expect(git(repo, 'rev-parse', `${cp.commit}^`)).toBe(head);
    expect(git(repo, 'show', `${cp.commit}:app.ts`)).toBe('export const v = 2;');
    expect(git(repo, 'show', `${cp.commit}:staged.ts`)).toBe('export const staged = true;');
    expect(git(repo, 'show', `${cp.commit}:fresh.ts`)).toBe('export const fresh = 1;');
    const files = git(repo, 'ls-tree', '--name-only', cp.commit).split('\n');
    expect(files).not.toContain('ignored.log');

    // Unchanged dirty state dedupes against previous checkpoint (returns null).
    expect(
      await captureWorktreeCheckpoint({
        cwd: repo,
        threadId: 'thread/1',
        turnId: 'turn-2',
        previous: { head: cp.head, tree: cp.tree },
      }),
    ).toBeNull();

    // Real file contents untouched.
    expect(readFileSync(join(repo, 'app.ts'), 'utf8')).toBe('export const v = 2;\n');
  });

  test('skips oversize untracked files, records skippedUntracked, and supports unborn HEAD', async () => {
    const repo = makeRepo(false);
    writeFileSync(join(repo, 'small.ts'), 'export const ok = 1;\n');
    writeFileSync(join(repo, 'huge.bin'), 'x'.repeat(2048));

    const cp = await captureWorktreeCheckpoint({
      cwd: repo,
      threadId: 't-unborn',
      turnId: 'turn-0',
      maxUntrackedBytes: 512,
    });
    expect(cp).not.toBeNull();
    expect(cp?.head).toBeNull();
    expect(cp?.skippedUntracked).toEqual(['huge.bin']);
    const files = git(repo, 'ls-tree', '--name-only', cp?.commit ?? '').split('\n');
    expect(files).toEqual(['small.ts']);
  });

  test('preserves staged renames (git mv) and captures full repo when cwd is a subdirectory', async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, 'pkg'), { recursive: true });
    writeFileSync(join(repo, 'pkg', 'a.ts'), 'export const a = 1;\n');
    git(repo, 'add', 'pkg/a.ts');
    git(repo, 'commit', '-m', 'add pkg/a');

    // Staged rename + subdir staged new file + repo-root untracked file.
    git(repo, 'mv', 'pkg/a.ts', 'pkg/b.ts');
    writeFileSync(join(repo, 'pkg', 'new.ts'), 'export const n = 2;\n');
    git(repo, 'add', 'pkg/new.ts');
    writeFileSync(join(repo, 'root-untracked.ts'), 'export const r = 3;\n');

    const cp = await captureWorktreeCheckpoint({
      cwd: join(repo, 'pkg'),
      threadId: 't-sub',
      turnId: 'turn-sub',
    });
    expect(cp).not.toBeNull();
    if (!cp) throw Error('expected checkpoint');
    expect(git(repo, 'show', `${cp.commit}:pkg/b.ts`)).toBe('export const a = 1;');
    expect(git(repo, 'show', `${cp.commit}:pkg/new.ts`)).toBe('export const n = 2;');
    expect(git(repo, 'show', `${cp.commit}:root-untracked.ts`)).toBe('export const r = 3;');
    const allFiles = git(repo, 'ls-tree', '-r', '--name-only', cp.commit).split('\n');
    expect(allFiles).not.toContain('pkg/a.ts');
  });

  test('TurnService journals worktree-checkpoint before turns and steers, dedupes unchanged trees, and captureThread exports it', async () => {
    const repo = makeRepo();
    const configDir = join(ROOT, `cfg-${++repoSeq}`);
    mkdirSync(configDir, { recursive: true });
    let releaseRunning: (() => void) | undefined;
    let runningReady = false;
    const main = new Thread('main', new ContextStack(), { cwd: repo });
    main.register(
      new Executor({
        id: 'worker',
        stack: main.stack,
        handler: async (_ctx, payload, meta) => {
          if (String(payload) === 'steerable-turn') {
            meta?.nativeObservation?.steerable?.({
              push: async () => ({ outcome: 'steered' }),
            });
            runningReady = true;
            await new Promise<void>((resolve) => {
              releaseRunning = resolve;
            });
          }
          return `ok:${payload}`;
        },
      }),
    );
    const harness = new Harness(main);
    harness.setDefaultExecutor('worker');
    const viewer = createViewer({
      harness,
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      configDir,
    });
    const post = (path: string, body: unknown) =>
      viewer.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    try {
      // Dirty the worktree before turn 1.
      writeFileSync(join(repo, 'app.ts'), 'export const v = 10;\n');
      const r1 = await post('/api/messages/send', {
        id: 'turn-a',
        threadId: 'main',
        message: 'first',
      });
      expect(r1.status).toBe(202);
      await until(() => viewer.localStore?.turn('turn-a')?.status === 'completed', 'turn-a done');

      const phases1 =
        viewer.localStore?.phaseHistory('main', { phase: WORKTREE_CHECKPOINT_PHASE }) ?? [];
      expect(phases1).toHaveLength(1);
      expect(phases1[0]?.turnId).toBe('turn-a');
      const cp1Commit = String(phases1[0]?.record.commit ?? '');
      expect(git(repo, 'show', `${cp1Commit}:app.ts`)).toBe('export const v = 10;');

      // Turn 2 with unchanged dirty tree must NOT write a duplicate checkpoint.
      const r2 = await post('/api/messages/send', {
        id: 'turn-b',
        threadId: 'main',
        message: 'second',
      });
      expect(r2.status).toBe(202);
      await until(() => viewer.localStore?.turn('turn-b')?.status === 'completed', 'turn-b done');
      const phases2 =
        viewer.localStore?.phaseHistory('main', { phase: WORKTREE_CHECKPOINT_PHASE }) ?? [];
      expect(phases2).toHaveLength(1);

      // Start a steerable turn, modify the worktree mid-turn, then steer -> must capture checkpoint for the steer!
      const r3 = await post('/api/messages/send', {
        id: 'turn-c',
        threadId: 'main',
        message: 'steerable-turn',
      });
      expect(r3.status).toBe(202);
      await until(() => runningReady, 'steerable turn ready');
      writeFileSync(join(repo, 'app.ts'), 'export const v = 20;\n');
      const rSteer = await post('/api/messages/send', {
        id: 'turn-steer',
        threadId: 'main',
        message: 'no, use v = 30 instead',
        delivery: 'steer',
      });
      expect(rSteer.status).toBe(202);
      expect((await rSteer.json()) as Record<string, unknown>).toMatchObject({
        steer: { steered: true },
      });
      releaseRunning?.();
      await until(() => viewer.localStore?.turn('turn-c')?.status === 'completed', 'turn-c done');

      const phases3 =
        viewer.localStore?.phaseHistory('main', { phase: WORKTREE_CHECKPOINT_PHASE }) ?? [];
      expect(phases3).toHaveLength(2);
      const latestPhase = phases3.at(-1);
      expect(latestPhase?.turnId).toBe('turn-steer');
      const steerCommit = String(latestPhase?.record.commit ?? '');
      expect(git(repo, 'show', `${steerCommit}:app.ts`)).toBe('export const v = 20;');

      // Archive snapshot exported by captureThread carries both worktree-checkpoint events verbatim.
      if (!viewer.localStore) throw Error('expected localStore');
      const snapshot = captureThread(
        viewer.localStore,
        '00000000-0000-4000-8000-000000000001',
        'main',
      );
      const archivedCheckpoints = snapshot.entries.filter(
        (e) => e.kind === 'event' && e.text.includes(`"phase":"${WORKTREE_CHECKPOINT_PHASE}"`),
      );
      expect(archivedCheckpoints).toHaveLength(2);
    } finally {
      releaseRunning?.();
      await viewer.analyticsReady.catch(() => {});
      viewer.localStore?.close();
    }
  });
});
