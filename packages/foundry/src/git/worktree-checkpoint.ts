/**
 * @atlas
 * @kind helper
 * @partOf infrastructure:git
 */
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type GitRunResult, runGit } from './run-git';

/** Phase name under which dirty pre-turn checkpoints are journalled and archived. */
export const WORKTREE_CHECKPOINT_PHASE = 'worktree-checkpoint' as const;

const CHECKPOINT_TIMEOUT_MS = 2_000;
const DEFAULT_MAX_UNTRACKED_BYTES = 2 * 1024 * 1024;
const MAX_SKIPPED_RECORDED = 50;

/**
 * A durable, local Git commit capturing a thread's dirty working tree right before an owner turn
 * or steer (state `A` for Prospector replay). Pinned under `refs/foundry/checkpoints/<thread>/<turn>`
 * so `git gc --auto` does not prune it; machine-local until fetched or scanned-and-pushed to a mirror.
 */
export interface WorktreeCheckpoint {
  readonly head: string | null;
  readonly branch: string | null;
  readonly tree: string;
  readonly commit: string;
  readonly ref: string;
  /** Untracked non-ignored files omitted because they exceeded `maxUntrackedBytes`. */
  readonly skippedUntracked?: readonly string[];
}

export interface CaptureWorktreeCheckpointOptions {
  readonly cwd: string;
  readonly threadId: string;
  readonly turnId: string;
  /** Skip creating a duplicate commit/ref when `(head, tree)` matches the thread's prior checkpoint. */
  readonly previous?: { readonly head: string | null; readonly tree: string } | null;
  readonly maxUntrackedBytes?: number;
}

const COMMITTER_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Foundry',
  GIT_AUTHOR_EMAIL: 'foundry@local',
  GIT_COMMITTER_NAME: 'Foundry',
  GIT_COMMITTER_EMAIL: 'foundry@local',
};

const safeRefPart = (value: string) =>
  value
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[./-]+|[./-]+$/g, '') || 'unknown';

/**
 * Capture a dirty Git worktree as a reachable commit without mutating the real `.git/index`.
 *
 * Resolves the worktree root (`--show-toplevel`) first so subdirectory `cwd`s still capture the
 * full working tree, then builds a private temporary `GIT_INDEX_FILE` from `HEAD` (`read-tree`) +
 * tracked edits/deletions (`add -u`) + size-capped remaining non-ignored files (`ls-files -o`
 * against the temporary index, which covers untracked files, newly staged additions, and staged
 * renames alike). Returns `null` outside a git worktree, when clean, unchanged, or timed out.
 */
export async function captureWorktreeCheckpoint(
  options: CaptureWorktreeCheckpointOptions,
): Promise<WorktreeCheckpoint | null> {
  const maxUntrackedBytes = options.maxUntrackedBytes ?? DEFAULT_MAX_UNTRACKED_BYTES;
  const deadline = Date.now() + CHECKPOINT_TIMEOUT_MS;
  const expiredResult: GitRunResult = { ok: false, stdout: '', stderr: 'timeout' };

  const runAt = (
    cwd: string,
    args: readonly string[],
    extra: { readonly env?: Record<string, string | undefined>; readonly stdin?: string } = {},
  ): Promise<GitRunResult> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.resolve(expiredResult);
    return runGit(args, { cwd, timeoutMs: remaining, noOptionalLocks: true, ...extra });
  };

  // Resolves the worktree root and rejects non-git / bare directories in one call.
  const topRes = await runAt(options.cwd, ['rev-parse', '--show-toplevel']);
  const root = topRes.stdout.trim();
  if (!topRes.ok || !root) return null;

  const run = (
    args: readonly string[],
    extra?: { readonly env?: Record<string, string | undefined>; readonly stdin?: string },
  ) => runAt(root, args, extra);

  const status = await run(['status', '--porcelain=v1', '-z', '--ignore-submodules=dirty']);
  if (!status.ok || !status.stdout) return null;

  const [headRes, branchRes] = await Promise.all([
    run(['rev-parse', '--verify', 'HEAD']),
    run(['symbolic-ref', '--short', 'HEAD']),
  ]);
  const head = headRes.ok ? headRes.stdout.trim() : null;
  const branch = branchRes.ok ? branchRes.stdout.trim() : null;

  const tempDir = mkdtempSync(join(tmpdir(), 'foundry-wt-idx-'));
  const idxEnv = { GIT_INDEX_FILE: join(tempDir, 'index') };

  try {
    if (head) {
      if (!(await run(['read-tree', head], { env: idxEnv })).ok) return null;
      if (!(await run(['add', '-u'], { env: idxEnv })).ok) return null;
    }

    // Against `idxEnv`, `-o --exclude-standard` lists every non-ignored working-tree file not yet
    // in the temp index: untracked files, newly staged additions, intent-to-add, and staged renames.
    const extraRes = await run(['ls-files', '-o', '--exclude-standard', '-z'], { env: idxEnv });
    if (!extraRes.ok) return null;

    const toAdd: string[] = [];
    const skippedUntracked: string[] = [];
    for (const rel of extraRes.stdout.split('\0')) {
      if (!rel) continue;
      try {
        const stat = lstatSync(join(root, rel));
        if (stat.isDirectory()) continue;
        if (!stat.isSymbolicLink() && stat.size > maxUntrackedBytes) {
          if (skippedUntracked.length < MAX_SKIPPED_RECORDED) skippedUntracked.push(rel);
          continue;
        }
        toAdd.push(rel);
      } catch {
        /* disappeared between ls-files and lstat */
      }
    }

    if (toAdd.length) {
      const added = await run(['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        env: idxEnv,
        stdin: `${toAdd.join('\0')}\0`,
      });
      if (!added.ok) return null;
    }

    const treeRes = await run(['write-tree'], { env: idxEnv });
    const tree = treeRes.stdout.trim();
    if (!treeRes.ok || !tree) return null;

    if (options.previous && options.previous.head === head && options.previous.tree === tree)
      return null;

    const commitRes = await run(
      [
        'commit-tree',
        tree,
        ...(head ? ['-p', head] : []),
        '-m',
        `foundry worktree checkpoint ${options.turnId}`,
      ],
      { env: COMMITTER_ENV },
    );
    const commit = commitRes.stdout.trim();
    if (!commitRes.ok || !commit) return null;

    const ref = `refs/foundry/checkpoints/${safeRefPart(options.threadId)}/${safeRefPart(options.turnId)}`;
    if (!(await run(['update-ref', ref, commit])).ok) return null;

    return {
      head,
      branch,
      tree,
      commit,
      ref,
      ...(skippedUntracked.length ? { skippedUntracked } : {}),
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}
